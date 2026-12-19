use crate::directory::Directory;
use crate::file_batch::{ParentDirectory, open_parent};
use crate::small_objects::{data_sync, hex, local_apfs, named_meta, unchanged};
use std::collections::BTreeMap;
use std::ffi::{CString, OsStr};
use std::fs::{self, File, Metadata};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};

const MIN_BYTES: u64 = 16 * 1024;
const READ: i32 = libc::O_RDONLY | libc::O_NONBLOCK;

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

// 克隆对端删除后 EF_MAY_SHARE_BLOCKS 可能仍置位。只接受独占字节覆盖逻辑大小、
// 且等于已分配字节的文件；部分共享、稀疏和无法确认的文件不能作为节省量。
pub(crate) fn private_data(file: &File) -> io::Result<bool> {
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: 0,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: libc::ATTR_CMNEXT_PRIVATESIZE,
    };
    let mut buf = [0u8; 12];
    let rc = unsafe {
        libc::fgetattrlist(
            file.as_raw_fd(),
            (&raw mut attrs).cast(),
            buf.as_mut_ptr().cast(),
            buf.len(),
            libc::FSOPT_ATTR_CMN_EXTENDED,
        )
    };
    let meta = file.metadata()?;
    let private = u64::from_ne_bytes(buf[4..].try_into().unwrap());
    Ok(rc == 0
        && u32::from_ne_bytes(buf[..4].try_into().unwrap()) == 12
        && private >= meta.len()
        && meta.blocks().checked_mul(512) == Some(private))
}

// 克隆 ID 只用于判断是否已共享和确定单向合并顺序，不是内容证明。
fn clone_id(file: &File) -> io::Result<u64> {
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: libc::ATTR_CMN_EXTENDED_SECURITY,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: libc::ATTR_CMNEXT_CLONEID,
    };
    // 4 字节长度、8 字节 ACL 引用、8 字节克隆 ID。非空 ACL 不参与替换。
    let mut result = [0u8; 20];
    let status = unsafe {
        libc::fgetattrlist(
            file.as_raw_fd(),
            (&raw mut attrs).cast(),
            result.as_mut_ptr().cast(),
            result.len(),
            libc::FSOPT_ATTR_CMN_EXTENDED,
        )
    };
    let id = u64::from_ne_bytes(result[12..].try_into().unwrap());
    if status != 0
        || u32::from_ne_bytes(result[..4].try_into().unwrap()) != 20
        || result[8..12] != [0; 4]
        || id == 0
    {
        return Err(invalid("文件系统没有可核验的克隆 ID"));
    }
    Ok(id)
}

fn regular(dir: &Directory, name: &str, device: u64, minimum: u64) -> io::Result<(File, Metadata)> {
    let entry = dir.stat(OsStr::new(name))?;
    if entry.st_mode & libc::S_IFMT != libc::S_IFREG
        || entry.st_size < minimum as i64
        || entry.st_flags != 0
    {
        return Err(invalid("对象条目不适合去重"));
    }
    let file = dir.open_file(OsStr::new(name), READ, 0)?;
    let m = file.metadata()?;
    if !m.is_file()
        || m.ino() != entry.st_ino
        || m.nlink() != 1
        || m.dev() != device
        || m.len() < minimum
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o7022 != 0
        || unsafe { libc::flistxattr(file.as_raw_fd(), std::ptr::null_mut(), 0, 0) } != 0
    {
        return Err(invalid("不是单链接的私有普通对象"));
    }
    Ok((file, m))
}

fn identical(left: &File, right: &File, size: u64) -> io::Result<bool> {
    let mut a = vec![0; 128 * 1024];
    let mut b = vec![0; a.len()];
    let mut offset = 0;
    while offset < size {
        let n = (size - offset).min(a.len() as u64) as usize;
        left.read_exact_at(&mut a[..n], offset)?;
        right.read_exact_at(&mut b[..n], offset)?;
        if a[..n] != b[..n] {
            return Ok(false);
        }
        offset += n as u64;
    }
    Ok(true)
}

fn bound(parent: &ParentDirectory, name: &str, original: &Metadata) -> io::Result<()> {
    parent.assert_bound().map_err(io::Error::other)?;
    if !unchanged(original, &named_meta(&parent.directory, name)?) {
        return Err(invalid("去重期间私有对象已变化"));
    }
    Ok(())
}

struct Stage<'a> {
    base: &'a ParentDirectory,
    name: String,
}

// 对端只读，不依赖对端的锁或存活。先克隆到本库，再逐字节比对克隆与本库原件。
// 最后一步前失败时原件仍在；不把源文件的硬链接或跨库路径发布到快照中。
fn replace(
    target: &ParentDirectory,
    name: &str,
    original: &File,
    before: &Metadata,
    source: &File,
    source_id: u64,
    stage: &Stage,
) -> io::Result<()> {
    let dir = &stage.base.directory;
    let fd = dir.file.as_raw_fd();
    let tmp = CString::new(stage.name.as_str())?;
    let leaf = CString::new(name)?;
    if unsafe { libc::fclonefileat(source.as_raw_fd(), fd, tmp.as_ptr(), 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let install = || -> io::Result<()> {
        let (copy, staged) = regular(dir, &stage.name, before.dev(), before.len())?;
        if staged.mode() != before.mode()
            || staged.gid() != before.gid()
            || staged.len() != before.len()
            || staged.ino() == before.ino()
            || clone_id(&copy)? != source_id
            || !identical(&copy, original, before.len())?
        {
            return Err(invalid("克隆与原件不一致"));
        }
        data_sync(&copy)?;
        bound(stage.base, &stage.name, &staged)?;
        bound(target, name, before)?;
        if unsafe {
            libc::renameat(
                fd,
                tmp.as_ptr(),
                target.directory.file.as_raw_fd(),
                leaf.as_ptr(),
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    if let Err(error) = install() {
        unsafe { libc::unlinkat(fd, tmp.as_ptr(), 0) };
        return Err(error);
    }
    Ok(())
}

fn children(dir: &Path, accept: impl Fn(&str) -> bool) -> Vec<PathBuf> {
    if fs::canonicalize(dir).as_deref().ok() != Some(dir) {
        return vec![];
    }
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|item| {
            item.file_type().is_ok_and(|t| t.is_dir())
                && item.file_name().to_str().is_some_and(&accept)
        })
        .map(|item| item.path())
        .collect()
}

fn is_id(name: &str) -> bool {
    hex(name, 64)
}

fn session_name(name: &str) -> bool {
    name.starts_with("--") && name.ends_with("--")
}

fn private_root(path: &Path) -> Result<&Path, String> {
    let files = path.ends_with("blobs");
    let ancestor = |n| path.ancestors().nth(n).ok_or("对象库路径无效");
    let store = ancestor(if files { 1 } else { 4 })?;
    let private = ancestor(if files { 4 } else { 6 })?;
    if !private.ends_with(".pi-undo")
        || !store.file_name().and_then(OsStr::to_str).is_some_and(is_id)
        || (files && !ancestor(2)?.ends_with("files-v1/stores"))
        || (!files
            && (!path.ends_with("git/objects")
                || !ancestor(3)?.ends_with("roots")
                || !ancestor(2)?
                    .file_name()
                    .and_then(OsStr::to_str)
                    .is_some_and(is_id)
                || !ancestor(5)?.ends_with("stores")))
    {
        return Err("不是私有对象目录".into());
    }
    Ok(private)
}

// 与会话枚举保持一致：只承认时间戳和 UUID 组成的直接分叉目录。
fn fork_child(child: &Path) -> bool {
    let mut parts = child.iter();
    let Some(name) = parts.next().and_then(OsStr::to_str) else {
        return false;
    };
    let pattern = b"dddd-dd-ddTdd-dd-dd-dddZ_hhhhhhhh-hhhh-hhhh-hhhh-hhhhhhhhhhhh";
    parts.as_path() == Path::new("forks")
        && name.len() == pattern.len()
        && name
            .bytes()
            .zip(pattern)
            .all(|(b, &expected)| match expected {
                b'd' => b.is_ascii_digit(),
                b'h' => b.is_ascii_hexdigit(),
                _ => b == expected,
            })
}

// 只接受本轮显式指定的单个 Git 对端。不遍历子代理的上级目录寻找其他库。
fn pool_member(path: &Path, sessions: &Path, physical: bool) -> Result<(), String> {
    let private = private_root(path)?;
    let relative = private
        .parent()
        .and_then(|p| p.strip_prefix(sessions).ok())
        .ok_or("对象库不在会话根内")?;
    let mut parts = relative.iter();
    let top = parts.next().and_then(OsStr::to_str).ok_or("缺少会话名")?;
    let child = parts.as_path();
    if !path.ends_with("git/objects")
        || !sessions.ends_with("sessions")
        || !sessions.is_absolute()
        || !session_name(top)
        || child.iter().any(|n| n == ".pi-undo")
        || (!child.as_os_str().is_empty()
            && !(physical && fork_child(child))
            && !child
                .file_name()
                .and_then(OsStr::to_str)
                .and_then(|s| s.strip_prefix("run-"))
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())))
        || fs::canonicalize(path).as_deref().ok() != Some(path)
    {
        return Err("精简池对象库路径无效".into());
    }
    Ok(())
}

/// 仅在 Pi 默认会话布局中读取平级私有库。自定义会话目录绝不向上搜索。
fn peers(path: &Path, siblings: bool) -> Result<Vec<PathBuf>, String> {
    let files = path.ends_with("blobs");
    let private = private_root(path)?;
    let session = private.parent().ok_or("缺少会话目录")?;
    let mut roots = vec![private.to_owned()];
    if siblings
        && session
            .file_name()
            .and_then(OsStr::to_str)
            .is_some_and(session_name)
        && let Some(parent) = session.parent().filter(|dir| dir.ends_with("sessions"))
    {
        roots.extend(
            children(parent, session_name)
                .into_iter()
                .filter(|p| p != session)
                .map(|p| p.join(".pi-undo")),
        );
    }
    let mut result = Vec::new();
    for root in roots {
        if files {
            result.extend(
                children(&root.join("files-v1/stores"), is_id)
                    .into_iter()
                    .map(|s| s.join("blobs")),
            );
        } else {
            for s in children(&root.join("stores"), is_id) {
                result.extend(
                    children(&s.join("roots"), is_id)
                        .into_iter()
                        .map(|r| r.join("git/objects")),
                );
            }
        }
    }
    result.retain(|p| p != path && fs::canonicalize(p).as_ref().ok() == Some(p));
    result.sort();
    Ok(result)
}

fn share(
    target: &ParentDirectory,
    peers: &[PathBuf],
    shard: &str,
    name: &str,
    device: u64,
    stage: Option<&Stage>,
    directed: bool,
    small_pack: bool,
) -> io::Result<(u64, u64)> {
    // 仅物理优化允许共享小包。普通去重仍在打开小文件之前就跳过。
    let minimum = if small_pack { 1 } else { MIN_BYTES };
    let (original, before) = regular(&target.directory, name, device, minimum)?;
    if directed && !private_data(&original)? {
        return Ok((0, 0));
    }
    let mut lowest = clone_id(&original)?;
    let mut selected = None;
    for base in peers {
        let dir = if shard.is_empty() {
            base.clone()
        } else {
            base.join(shard)
        };
        let path = dir.join(name);
        if !fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == before.len()) {
            continue;
        }
        let Ok(parent) = ParentDirectory::root(&dir) else {
            continue;
        };
        let Ok((source, meta)) = regular(&parent.directory, name, device, minimum) else {
            continue;
        };
        if meta.len() != before.len() || meta.mode() != before.mode() || meta.gid() != before.gid()
        {
            continue;
        }
        let Ok(id) = clone_id(&source) else { continue };
        // 定向池已核验唯一来源；普通去重仍按克隆 ID 排序。
        if id < lowest || (directed && id != lowest) {
            lowest = id;
            selected = Some((source, meta));
        }
    }
    let Some((source, meta)) = selected else {
        return Ok((0, 0));
    };
    if let Some(stage) = stage {
        replace(target, name, &original, &before, &source, lowest, stage)?;
    } else {
        if !identical(&source, &original, before.len())? || !unchanged(&meta, &source.metadata()?) {
            return Ok((0, 0));
        }
        bound(target, name, &before)?;
    }
    Ok((before.len(), before.blocks() * 512))
}

pub(crate) fn run(mut args: impl Iterator<Item = String>, command: &str) -> Result<(), String> {
    let path = PathBuf::from(args.next().ok_or("缺少目标目录")?);
    let dev: u64 = args
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or("设备号无效")?;
    let ino: u64 = args
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or("目录 inode 无效")?;
    let apply = match args.next().as_deref() {
        Some("apply") => true,
        Some("preview") => false,
        _ => return Err("无效的去重参数".into()),
    };
    let mode = args.next().ok_or("缺少去重范围")?;
    let physical = command == "--dedup-pool-v2";
    let pool = physical || command == "--dedup-pool-v1";
    let packs = if pool {
        match mode.as_str() {
            "pack" => true,
            "loose" => false,
            _ => return Err("精简池对象类型无效".into()),
        }
    } else {
        command == "--dedup-packs-v1"
    };
    let salt = args
        .next()
        .filter(|s| hex(s, 32))
        .ok_or("去重暂存标识无效")?;
    let target = ParentDirectory::root(&path)?;
    let stage = apply.then(|| Stage {
        base: &target,
        name: format!(".pi-undo-cow-{salt}"),
    });
    let root = &target.directory;
    let m = root.file.metadata().map_err(|e| e.to_string())?;
    if ino == 0 || ino != m.ino() || dev != m.dev() {
        return Err("私有对象目录已替换".into());
    }
    if !local_apfs(&root.file).map_err(|e| e.to_string())? {
        println!(r#"{{"ok":true,"unsupported":true}}"#);
        return Ok(());
    }
    let files = path.ends_with("blobs");
    let mut sources = if pool {
        let sessions = PathBuf::from(args.next().ok_or("缺少会话根目录")?);
        let peer = PathBuf::from(args.next().ok_or("缺少精简池来源库")?);
        pool_member(&path, &sessions, physical)?;
        pool_member(&peer, &sessions, physical)?;
        if path == peer {
            return Err("精简池不能引用自身".into());
        }
        vec![peer]
    } else {
        peers(&path, mode == "siblings")?
    };
    if packs && !pool {
        if files {
            return Err("文件后端不支持 Git 整包去重".into());
        }
        let peer = PathBuf::from(args.next().ok_or("缺少整包来源库")?);
        sources.retain(|p| p == &peer);
    }
    let mut wanted: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for id in args {
        if packs {
            if !hex(&id, 40) {
                return Err("包 ID 无效".into());
            }
            wanted
                .entry("pack".into())
                .or_default()
                .push(format!("pack-{id}.pack"));
            continue;
        }
        if !hex(&id, 64) && (files || !hex(&id, 40)) {
            return Err("对象 ID 无效".into());
        }
        let (shard, name) = id.split_at(if files { 0 } else { 2 });
        wanted
            .entry(shard.to_owned())
            .or_default()
            .push(name.to_owned());
    }
    if (packs || pool) && wanted.is_empty() {
        return Err("缺少待核验的对象".into());
    }
    let mut count = 0u64;
    let mut bytes = 0u64;
    let mut allocated = 0u64;
    if !sources.is_empty() {
        if wanted.is_empty() {
            if files {
                wanted.insert(String::new(), vec![]);
            } else {
                for (name, _) in root.entries().map_err(|e| e.to_string())? {
                    if hex(&name, 2) {
                        wanted.insert(name, vec![]);
                    }
                }
            }
        }
        for (shard, mut names) in wanted {
            let previous = count;
            let dir = if files {
                target.clone()
            } else {
                let Ok(dir) =
                    open_parent(&target, &format!("{shard}/object"), &mut BTreeMap::new())
                else {
                    continue;
                };
                dir
            };
            if names.is_empty() {
                names = dir
                    .directory
                    .entries()
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .map(|(n, _)| n)
                    .filter(|n| {
                        if files {
                            hex(n, 64)
                        } else {
                            hex(n, 38) || hex(n, 62)
                        }
                    })
                    .collect();
            }
            for name in names {
                // 竞争、缺失、权限或字节不匹配时不借用；目录绑定变化则中止整次维护。
                if let Ok((size, blocks)) = share(
                    &dir,
                    &sources,
                    &shard,
                    &name,
                    dev,
                    stage.as_ref(),
                    packs || pool,
                    physical && packs,
                ) && size > 0
                {
                    count += 1;
                    bytes += size;
                    allocated += blocks;
                }
            }
            if apply && count > previous {
                data_sync(&dir.directory.file).map_err(|e| e.to_string())?;
            }
            dir.assert_bound()?;
        }
    }
    if apply && !files && count > 0 {
        data_sync(&root.file).map_err(|e| e.to_string())?;
    }
    target.assert_bound()?;
    if physical {
        println!(r#"{{"ok":true,"count":{count},"bytes":{bytes},"allocated":{allocated}}}"#);
    } else {
        println!(r#"{{"ok":true,"count":{count},"bytes":{bytes}}}"#);
    }
    Ok(())
}
