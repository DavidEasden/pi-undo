use crate::file_batch::ParentDirectory;
use crate::small_objects::{
    checked_file, data_sync, full_sync, hex, local_apfs, named_meta, unchanged,
};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

fn staged_name(name: &str) -> bool {
    let parts: Vec<_> = name.split('.').collect();
    matches!(parts[..], ["", shard, "json", pid, salt, "tmp"] if hex(shard, 64) && !pid.is_empty()
        && pid.len() <= 20 && pid.bytes().all(|c| c.is_ascii_digit()) && hex(salt, 16))
}

// 只刷同一个私有版本索引目录里尚未 rename 的文件；这里没有权限发布版本头。
pub(crate) fn run(mut args: impl Iterator<Item = String>) -> Result<(), String> {
    let path = args.next().ok_or("缺少版本分片目录")?;
    let path = Path::new(&path);
    if !path.is_absolute() || path.file_name() != Some(OsStr::new("file-versions-v1")) {
        return Err("不是私有版本索引目录".into());
    }
    let device: u64 = args
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or("版本目录设备号无效")?;
    let ino: u64 = args
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or("版本目录 inode 无效")?;
    let parent = ParentDirectory::root(path)?;
    let dir = &parent.directory;
    let meta = dir.file.metadata().map_err(|e| e.to_string())?;
    if meta.dev() != device || meta.ino() != ino || ino == 0 {
        return Err("版本索引目录绑定变化".into());
    }
    let unsupported = || println!(r#"{{"ok":true,"processed":0,"unsupported":true}}"#);
    if !local_apfs(&dir.file).map_err(|e| e.to_string())? {
        unsupported();
        return Ok(());
    }
    let mut names = HashSet::new();
    let mut held = Vec::new();
    let mut remaining = 4 * 1024 * 1024;
    while let Some(name) = args.next() {
        let digest = args.next().ok_or("缺少版本临时文件内容摘要")?;
        let mode: u32 = args
            .next()
            .and_then(|v| v.parse().ok())
            .ok_or("缺少版本文件权限")?;
        if held.len() >= 64
            || !staged_name(&name)
            || !names.insert(name.clone())
            || !hex(&digest, 64)
            || mode > 0o7777
        {
            return Err("版本临时文件批次无效".into());
        }
        let initial = named_meta(dir, &name).map_err(|e| e.to_string())?;
        if !initial.is_file()
            || initial.dev() != device
            || initial.nlink() != 1
            || initial.mode() & 0o7777 != mode
        {
            return Err("版本临时文件类型或绑定无效".into());
        }
        if initial.len() > remaining {
            unsupported();
            return Ok(());
        }
        let (file, before) = checked_file(dir, &name, &digest, device, remaining, false)
            .map_err(|e| e.to_string())?;
        if !unchanged(&initial, &before) {
            return Err("版本临时文件读取期间发生变化".into());
        }
        remaining -= before.len();
        held.push((name, file, before));
    }
    if held.is_empty() {
        return Err("不能刷空分片批次".into());
    }
    for (_, f, _) in &held {
        data_sync(f).map_err(|e| e.to_string())?;
    }
    if let Err(e) = full_sync(&held[0].1) {
        if matches!(
            e.raw_os_error(),
            Some(libc::ENOTSUP | libc::EINVAL | libc::ENOTTY | libc::ENOSYS)
        ) {
            unsupported();
            return Ok(());
        }
        return Err(e.to_string());
    }
    for (name, _, before) in &held {
        if !unchanged(before, &named_meta(dir, name).map_err(|e| e.to_string())?) {
            return Err("版本临时文件在刷盘后被替换".into());
        }
    }
    parent.assert_bound()?;
    println!(r#"{{"ok":true,"processed":{}}}"#, held.len());
    Ok(())
}
