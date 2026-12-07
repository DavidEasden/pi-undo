use crate::file_batch::{ParentDirectory, assert_parent_bindings, open_parent};
use crate::small_objects::{data_sync, full_sync, local_apfs, unchanged};
use crate::{Pack, decode_pack, parent_paths, read_variant, safe_artifact, safe_path};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fs::{File, Metadata};
use std::io::{self, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const MAX_TARGETS: usize = 128;
const MAX_PARENTS: usize = 64;
const MAX_PACK_BYTES: u64 = 8 * 1024 * 1024;

#[cfg(test)]
mod tests;

struct BoundTarget<'a> {
    parent: Arc<ParentDirectory>,
    original: &'a OsStr,
    marker: &'a OsStr,
    file: File,
    observed: Metadata,
    expected: &'a [u8],
}

impl BoundTarget<'_> {
    fn assert_names(&self) -> Result<(), String> {
        for name in [self.original, self.marker] {
            let stat = self
                .parent
                .directory
                .stat(name)
                .map_err(|e| e.to_string())?;
            if stat.st_mode & libc::S_IFMT != libc::S_IFREG
                || stat.st_dev as u64 != self.observed.dev()
                || stat.st_ino as u64 != self.observed.ino()
            {
                return Err("收尾时目标文件与隔离材料的绑定变化".into());
            }
        }
        Ok(())
    }
}

// 本步骤不创建、移动或清理任何名字。已安装的 inode 和它们的父目录都送到同一设备，
// 完整刷新设备后，再从持有的 inode 读回正文并重新核对两个名字；其他事务阶段仍各自刷盘。
fn sync_targets(
    workspace: &Path,
    root: &Arc<ParentDirectory>,
    pack: &Pack,
    device: u64,
    exact_modes: bool,
    sync: impl Fn(&File) -> io::Result<()>,
    flush: impl Fn(&File) -> io::Result<()>,
) -> Result<bool, String> {
    if pack.entries.is_empty() || pack.entries.len() > MAX_TARGETS {
        return Ok(false);
    }
    let mut parents = BTreeMap::new();
    let mut directories = BTreeMap::<PathBuf, Arc<ParentDirectory>>::new();
    let mut targets = Vec::with_capacity(pack.entries.len());
    let mut reserved = BTreeSet::new();
    for (path, entry) in &pack.entries {
        let Some(marker) = &entry.target_artifact else {
            return Ok(false);
        };
        let variant = entry
            .target_fingerprint
            .as_ref()
            .and_then(|id| entry.variants.get(id))
            .ok_or("收尾包缺少目标指纹")?;
        if variant.kind != "file" {
            return Ok(false);
        }
        safe_path(workspace, path)?;
        safe_artifact(workspace, path, marker, "target")?;
        if !reserved.insert(path) || !reserved.insert(marker) {
            return Err("收尾路径或隔离材料重复".into());
        }
        let required = parent_paths(path);
        if parents.len()
            + required
                .iter()
                .filter(|dir| !parents.contains_key(*dir))
                .count()
            > MAX_PARENTS
        {
            return Ok(false);
        }
        let parent = open_parent(root, path, &mut parents)?;
        let original = Path::new(path).file_name().ok_or("缺少目标名字")?;
        let marker = Path::new(marker).file_name().ok_or("缺少隔离名字")?;
        let file = parent
            .directory
            .open_file(marker, libc::O_RDONLY | libc::O_NONBLOCK, 0)
            .map_err(|e| e.to_string())?;
        let observed = file.metadata().map_err(|e| e.to_string())?;
        if observed.dev() != device
            || parent
                .directory
                .file
                .metadata()
                .map_err(|e| e.to_string())?
                .dev()
                != device
        {
            return Ok(false);
        }
        let expected = read_variant(pack, variant)?;
        let mode = if exact_modes {
            observed.mode() & 0o7777
        } else if observed.mode() & 0o111 == 0 {
            0o644
        } else {
            0o755
        };
        if !observed.is_file()
            || observed.ino() == 0
            || observed.nlink() < 2
            || variant.mode != Some(mode)
            || observed.len() != expected.len() as u64
        {
            return Err("收尾时目标文件类型、长度或权限不匹配".into());
        }
        directories
            .entry(Path::new(path).parent().unwrap().into())
            .or_insert_with(|| Arc::clone(&parent));
        let target = BoundTarget {
            parent,
            original,
            marker,
            file,
            observed,
            expected,
        };
        target.assert_names()?;
        targets.push(target);
    }
    assert_parent_bindings(root, &parents)?;
    for t in &targets {
        sync(&t.file).map_err(|e| e.to_string())?;
    }
    for dir in directories.values() {
        sync(&dir.directory.file).map_err(|e| e.to_string())?;
    }
    if let Err(e) = flush(&targets[0].file) {
        if matches!(
            e.raw_os_error(),
            Some(libc::ENOTSUP | libc::EINVAL | libc::ENOTTY | libc::ENOSYS)
        ) {
            return Ok(false);
        }
        return Err(e.to_string());
    }
    let mut bytes = Vec::new();
    for t in &targets {
        bytes.clear();
        (&t.file)
            .take(t.expected.len() as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes != t.expected
            || !unchanged(&t.observed, &t.file.metadata().map_err(|e| e.to_string())?)
        {
            return Err("收尾刷盘后读回目标文件不匹配".into());
        }
        t.assert_names()?;
    }
    assert_parent_bindings(root, &parents)?;
    Ok(true)
}

pub(crate) fn run(mut args: impl Iterator<Item = String>) -> Result<(), String> {
    let workspace = PathBuf::from(args.next().ok_or("缺少工作区")?);
    let path = PathBuf::from(args.next().ok_or("缺少恢复包")?);
    let op_id = args.next().ok_or("缺少恢复包身份")?;
    let plan = args.next().ok_or("缺少计划摘要")?;
    let checksum = args.next().ok_or("缺少恢复包摘要")?;
    let device: u64 = args
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or("工作区设备号无效")?;
    let inode: u64 = args
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or("工作区 inode 无效")?;
    let exact = match args.next().as_deref() {
        Some("exact") => true,
        Some("git") => false,
        _ => return Err("权限模式无效".into()),
    };
    if args.next().is_some() {
        return Err("多余的收尾参数".into());
    }
    let root = ParentDirectory::root(&workspace)?;
    let observed = root.directory.file.metadata().map_err(|e| e.to_string())?;
    if inode == 0 || device != observed.dev() || inode != observed.ino() {
        return Err("收尾工作区身份已变化".into());
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let pack_meta = file.metadata().map_err(|e| e.to_string())?;
    if !pack_meta.is_file() {
        return Err("收尾恢复包不是普通文件".into());
    }
    if pack_meta.len() <= MAX_PACK_BYTES
        && local_apfs(&root.directory.file).map_err(|e| e.to_string())?
    {
        let mut bytes = Vec::with_capacity(pack_meta.len() as usize);
        file.take(MAX_PACK_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 != pack_meta.len() {
            return Err("收尾恢复包读取期间长度变化".into());
        }
        let pack = decode_pack(bytes, &op_id, &plan, &checksum)?;
        if sync_targets(
            &workspace, &root, &pack, device, exact, data_sync, full_sync,
        )? {
            println!(r#"{{"ok":true,"processed":{}}}"#, pack.entries.len());
            return Ok(());
        }
    }
    println!(r#"{{"ok":true,"unsupported":true,"processed":0}}"#);
    Ok(())
}
