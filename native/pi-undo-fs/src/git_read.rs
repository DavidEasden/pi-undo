use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::process::{Command, Stdio};

const ROOTS: usize = 32;
const WORKERS: usize = 12;
const INDEX_BYTES: usize = 4 * 1024 * 1024;
const REPLY_BYTES: usize = 16 * 1024;

// 子进程继承助手的受监督进程组和调用方清理过的 Git 环境。超限也先关闭管道并 wait。
fn read_git(root: &Path, args: &[&str], limit: usize) -> Option<(i32, Vec<u8>)> {
    let mut child = Command::new("git")
        .args(["-c", "core.fsmonitor=false", "-C"])
        .arg(root)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut bytes = Vec::new();
    let read = child
        .stdout
        .take()
        .unwrap()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes);
    let status = child.wait().ok()?.code()?;
    (read.is_ok() && bytes.len() <= limit).then_some((status, bytes))
}

fn directory_id(path: &Path) -> Option<(u64, u64)> {
    let info = fs::symlink_metadata(path).ok()?;
    (info.is_dir() && info.ino() != 0).then(|| (info.dev(), info.ino()))
}

fn read_root(workspace: &Path, path: &str, kind: &str) -> Option<Vec<String>> {
    let root = if path == "." {
        workspace.to_owned()
    } else {
        workspace.join(path)
    };
    let marker = root.join(".git");
    let binding = (directory_id(&root)?, directory_id(&marker)?);
    if fs::canonicalize(&root).ok()? != root {
        return None;
    }
    let values = if kind == "identity" {
        let (code, bytes) = read_git(
            &root,
            &[
                "rev-parse",
                "--show-toplevel",
                "--git-dir",
                "--git-common-dir",
                "HEAD",
            ],
            REPLY_BYTES,
        )?;
        let lines: Vec<_> = std::str::from_utf8(&bytes)
            .ok()?
            .strip_suffix('\n')?
            .split('\n')
            .collect();
        if code != 0
            || lines.len() != 4
            || Path::new(lines[0]) != root
            || lines[1] != ".git"
            || lines[2] != ".git"
            || !matches!(lines[3].len(), 40 | 64)
            || !lines[3]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        let (code, bytes) = read_git(
            &root,
            &["config", "--get", "remote.origin.url"],
            REPLY_BYTES,
        )?;
        let remote = match code {
            0 => String::from_utf8(bytes).ok()?,
            1 if bytes.is_empty() => String::new(),
            _ => return None,
        };
        vec![lines[3].into(), remote]
    } else {
        let (code, bytes) = read_git(&root, &["ls-files", "--stage", "-z"], INDEX_BYTES)?;
        if code != 0 || (!bytes.is_empty() && bytes.last() != Some(&0)) {
            return None;
        }
        // Git 已解析真实 index（含 split/sparse）；只压缩传输，不读或缓存二进制 index。
        let mut links = Vec::new();
        for record in bytes.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            if record.starts_with(b"160000 ") {
                if links.len() + record.len() + 1 > REPLY_BYTES {
                    return None;
                }
                links.extend_from_slice(record);
                links.push(0);
            } else if ![b"100644 ", b"100755 ", b"120000 "]
                .iter()
                .any(|mode| record.starts_with(*mode))
            {
                return None;
            }
        }
        vec![String::from_utf8(links).ok()?]
    };
    if fs::canonicalize(&root).ok()? != root
        || binding != (directory_id(&root)?, directory_id(&marker)?)
    {
        return None;
    }
    Some(values)
}

pub(crate) fn run(mut args: impl Iterator<Item = String>) -> Result<(), String> {
    let kind = args.next().ok_or("缺少 Git 读取类型")?;
    let base = args.next().ok_or("缺少工作区目录")?;
    let workspace = Path::new(&base);
    let roots: Vec<_> = args.collect();
    let mut seen = HashSet::new();
    if !matches!(kind.as_str(), "identity" | "gitlinks")
        || !workspace.is_absolute()
        || fs::canonicalize(workspace).map_err(|e| e.to_string())? != workspace
        || !(1..=ROOTS).contains(&roots.len())
        || roots.iter().map(String::len).sum::<usize>() > 32 * 1024
        || roots.iter().any(|r| {
            !seen.insert(r)
                || (r != "."
                    && r.split('/').any(|p| {
                        p.is_empty() || matches!(p, "." | "..") || p.eq_ignore_ascii_case(".git")
                    }))
        })
    {
        return Err("Git 读取批次无效".into());
    }
    let before = directory_id(workspace).ok_or("工作区目录无效")?;
    let mut rows = Vec::new();
    let kind = kind.as_str();
    // 只并行只读 Git，不放大写入、目录枚举和对象正文的内存预算。
    let workers = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(1)
        .min(WORKERS);
    for chunk in roots.chunks(workers) {
        let results = std::thread::scope(|scope| {
            let work: Vec<_> = chunk
                .iter()
                .map(|path| scope.spawn(move || (path, read_root(workspace, path, kind))))
                .collect();
            work.into_iter()
                .map(|w| w.join().map_err(|_| "Git 读取线程意外退出"))
                .collect::<Result<Vec<_>, _>>()
        })?;
        rows.extend(results);
    }
    if fs::canonicalize(workspace).map_err(|e| e.to_string())? != workspace
        || directory_id(workspace) != Some(before)
    {
        return Err("批读期间工作区绑定变化".into());
    }
    println!(
        "{}",
        serde_json::json!({"ok": true, "kind": kind, "rows": rows})
    );
    Ok(())
}
