use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const ROOTS: usize = 32;
const WORKERS: usize = 12;
const INDEX_BYTES: usize = 4 * 1024 * 1024;
// 限制每个检出的附加读取成本，较大索引仍直接交给 Git。
const PROOF_BYTES: u64 = 512 * 1024;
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

#[derive(PartialEq)]
enum Marker {
    Directory((u64, u64)),
    Worktree {
        git_dir: PathBuf,
        common_id: (u64, u64),
        git_id: (u64, u64),
        pointer: (u64, u64),
        backlink: (u64, u64),
    },
}

fn read_pointer(path: &Path) -> Option<(String, (u64, u64))> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let info = file.metadata().ok()?;
    if !info.is_file() || info.ino() == 0 || !(1..=4096).contains(&info.len()) {
        return None;
    }
    let mut text = String::new();
    file.take(info.len() + 1).read_to_string(&mut text).ok()?;
    if text.len() as u64 != info.len() || !text.ends_with('\n') {
        return None;
    }
    text.pop();
    Some((text, (info.dev(), info.ino())))
}

// 只加速标准绝对指针。相对指针、外仓、嵌套主仓和不完整的登记仍交回逐根探测。
fn marker(workspace: &Path, root: &Path, linked: bool) -> Option<Marker> {
    let path = root.join(".git");
    let info = fs::symlink_metadata(&path).ok()?;
    if info.is_dir() && info.ino() != 0 {
        return Some(Marker::Directory((info.dev(), info.ino())));
    }
    if !linked || !info.is_file() {
        return None;
    }
    let common = workspace.join(".git");
    let (text, pointer) = read_pointer(&path)?;
    let git_dir = PathBuf::from(text.strip_prefix("gitdir: ")?);
    if git_dir.parent()? != common.join("worktrees") || fs::canonicalize(&git_dir).ok()? != git_dir
    {
        return None;
    }
    let (back, backlink) = read_pointer(&git_dir.join("gitdir"))?;
    if back != path.to_str()? {
        return None;
    }
    Some(Marker::Worktree {
        common_id: directory_id(&common)?,
        git_id: directory_id(&git_dir)?,
        git_dir,
        pointer,
        backlink,
    })
}

// 即使只开启了 worktreeConfig，也必须逐处证明私有配置不存在；符号链接和读取错误均回退。
fn no_private_config(dir: &Path) -> bool {
    matches!(fs::symlink_metadata(dir.join("config.worktree")), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

// 只证明标准关联检出的独立索引没有变化，不解析索引项。扩展名误中普通路径时回退 Git。
fn index_proof(workspace: &Path, root_id: (u64, u64), binding: &Marker) -> Option<String> {
    use sha2::{Digest, Sha256};

    let Marker::Worktree {
        git_dir,
        common_id,
        pointer,
        backlink,
        ..
    } = binding
    else {
        return None;
    };
    let common = workspace.join(".git");
    let path = git_dir.join("index");
    let dir = fs::symlink_metadata(git_dir).ok()?;
    if !dir.is_dir()
        || !no_private_config(&common)
        || !no_private_config(git_dir)
        || read_pointer(&git_dir.join("commondir"))?.0 != "../.."
        || !matches!(fs::symlink_metadata(git_dir.join("index.lock")), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    {
        return None;
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)
        .ok()?;
    let before = file.metadata().ok()?;
    if !before.is_file() || before.ino() == 0 || !(32..=PROOF_BYTES).contains(&before.len()) {
        return None;
    }
    let mut bytes = Vec::with_capacity(before.len() as usize);
    file.take(before.len() + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != before.len()
        || &bytes[..7] != b"DIRC\0\0\0"
        || !matches!(bytes[7], 2..=4)
        || bytes.windows(5).any(|w| w == b"link\0" || w == b"sdir\0")
        || !crate::small_objects::unchanged(&before, &fs::symlink_metadata(path).ok()?)
        || !crate::small_objects::unchanged(&dir, &fs::symlink_metadata(git_dir).ok()?)
    {
        return None;
    }
    let config = fs::symlink_metadata(common.join("config")).ok()?;
    if !config.is_file() {
        return None;
    }
    let mut digest = Sha256::new();
    for (dev, ino) in [&root_id, common_id, pointer, backlink] {
        digest.update(dev.to_be_bytes());
        digest.update(ino.to_be_bytes());
    }
    for stat in [&dir, &config, &before] {
        digest.update(stat.dev().to_be_bytes());
        digest.update(stat.ino().to_be_bytes());
        digest.update(stat.mode().to_be_bytes());
        digest.update(stat.len().to_be_bytes());
        digest.update(stat.mtime().to_be_bytes());
        digest.update(stat.mtime_nsec().to_be_bytes());
        digest.update(stat.ctime().to_be_bytes());
        digest.update(stat.ctime_nsec().to_be_bytes());
    }
    digest.update(bytes);
    Some(hex::encode(digest.finalize()))
}

fn read_root(workspace: &Path, path: &str, kind: &str, v2: bool) -> Option<Vec<String>> {
    let root = if path == "." {
        workspace.to_owned()
    } else {
        workspace.join(path)
    };
    if fs::canonicalize(&root).ok()? != root {
        return None;
    }
    let linked = v2 && (path.starts_with(".worktree/") || path.starts_with(".worktrees/"));
    let root_id = directory_id(&root)?;
    let binding = marker(workspace, &root, linked)?;
    let values = if matches!(kind, "branches" | "branches-proof") {
        // 登记表提供提交号；这里从检出反查分支。只接受标准共享目录和直接指向本地分支的 HEAD。
        let Marker::Worktree { git_dir, .. } = &binding else {
            return None;
        };
        if !no_private_config(&workspace.join(".git"))
            || !no_private_config(git_dir)
            || read_pointer(&git_dir.join("commondir"))?.0 != "../.."
        {
            return None;
        }
        let (head, _) = read_pointer(&git_dir.join("HEAD"))?;
        let branch = head.strip_prefix("ref: refs/heads/")?;
        if branch.is_empty()
            || branch.bytes().any(|b| b <= 32 || b == 127)
            || branch.contains('\u{fffd}')
        {
            return None;
        }
        let mut fields = vec![branch.to_owned()];
        if kind == "branches-proof" {
            fields.extend(index_proof(workspace, root_id, &binding));
        }
        fields
    } else if kind == "identity" {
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
            || match &binding {
                Marker::Directory(_) => lines[1] != ".git" || lines[2] != ".git",
                Marker::Worktree { git_dir, .. } => {
                    lines[1] != git_dir.to_str()? || lines[2] != workspace.join(".git").to_str()?
                }
            }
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
        let mut fields = vec![lines[3].into(), remote];
        if matches!(binding, Marker::Worktree { .. }) {
            fields.push("worktree".into());
        }
        fields
    } else {
        let proof = if kind == "gitlinks-proof" {
            index_proof(workspace, root_id, &binding)
        } else {
            None
        };
        let (code, bytes) = read_git(&root, &["ls-files", "--stage", "-z"], INDEX_BYTES)?;
        if code != 0 || (!bytes.is_empty() && bytes.last() != Some(&0)) {
            return None;
        }
        // 索引项始终由 Git 解析（含 split/sparse），只传输 gitlink 记录。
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
        let mut fields = vec![String::from_utf8(links).ok()?];
        // 只为 Git 已确认无子模块的检出提供证明，且 Git 命令前后须为同一份完整索引。
        if fields[0].is_empty()
            && proof.is_some()
            && proof == index_proof(workspace, root_id, &binding)
        {
            fields.extend(proof);
        }
        fields
    };
    if fs::canonicalize(&root).ok()? != root
        || root_id != directory_id(&root)?
        || binding != marker(workspace, &root, linked)?
    {
        return None;
    }
    Some(values)
}

pub(crate) fn run(mut args: impl Iterator<Item = String>, v2: bool) -> Result<(), String> {
    let kind = args.next().ok_or("缺少 Git 读取类型")?;
    let base = args.next().ok_or("缺少工作区目录")?;
    let workspace = Path::new(&base);
    let roots: Vec<_> = args.collect();
    let mut seen = HashSet::new();
    if !(matches!(kind.as_str(), "identity" | "gitlinks")
        || (v2
            && matches!(
                kind.as_str(),
                "branches" | "branches-proof" | "gitlinks-proof"
            )))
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
                .map(|path| scope.spawn(move || (path, read_root(workspace, path, kind, v2))))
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
