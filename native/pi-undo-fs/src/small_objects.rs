use crate::directory::Directory;
use crate::file_batch::ParentDirectory;
use crate::sha256;
use std::collections::HashSet;
use std::ffi::{CStr, CString, OsStr};
use std::fs::{File, Metadata};
use std::io::{self, Read};
use std::mem::MaybeUninit;
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

const MAX_COUNT: usize = 128;
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const READ_FLAGS: i32 = libc::O_RDONLY | libc::O_NONBLOCK;

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub(crate) fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn digest(name: &str) -> io::Result<&str> {
    let parts: Vec<_> = name.split('.').collect();
    if let ["", id, pid, salt, "tmp"] = parts[..]
        && hex(id, 64)
        && !pid.is_empty()
        && pid.len() <= 20
        && pid.bytes().all(|b| b.is_ascii_digit())
        && hex(salt, 16)
    {
        return Ok(id);
    }
    Err(invalid("私有对象临时名无效"))
}

pub(crate) fn local_apfs(file: &File) -> io::Result<bool> {
    let mut info = MaybeUninit::<libc::statfs>::uninit();
    if unsafe { libc::fstatfs(file.as_raw_fd(), info.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    Ok(info.f_flags & libc::MNT_LOCAL as u32 != 0
        && unsafe { CStr::from_ptr(info.f_fstypename.as_ptr()) }.to_bytes() == b"apfs")
}

pub(crate) fn data_sync(file: &File) -> io::Result<()> {
    if unsafe { libc::fsync(file.as_raw_fd()) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

pub(crate) fn full_sync(file: &File) -> io::Result<()> {
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_FULLFSYNC, 0) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn same_content(a: &Metadata, b: &Metadata) -> bool {
    a.dev() == b.dev()
        && a.ino() == b.ino()
        && a.mode() == b.mode()
        && a.len() == b.len()
        && a.mtime() == b.mtime()
        && a.mtime_nsec() == b.mtime_nsec()
}

pub(crate) fn unchanged(a: &Metadata, b: &Metadata) -> bool {
    same_content(a, b)
        && a.nlink() == b.nlink()
        && a.ctime() == b.ctime()
        && a.ctime_nsec() == b.ctime_nsec()
}

pub(crate) fn checked_file(
    dir: &Directory,
    name: &str,
    id: &str,
    device: u64,
    remaining: u64,
    staged: bool,
) -> io::Result<(File, Metadata)> {
    let file = dir.open_file(OsStr::new(name), READ_FLAGS, 0)?;
    let before = file.metadata()?;
    if !before.is_file()
        || before.dev() != device
        || before.len() > remaining
        || (staged && (before.nlink() != 1 || before.mode() & 0o7777 != 0o600))
    {
        return Err(invalid("私有对象类型、设备、长度或权限不匹配"));
    }
    let mut bytes = Vec::with_capacity(before.len() as usize);
    (&file).take(before.len() + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != before.len()
        || sha256(&bytes) != id
        || !unchanged(&before, &file.metadata()?)
    {
        return Err(invalid("私有对象内容不匹配或读取期间发生变化"));
    }
    Ok((file, before))
}

pub(crate) fn named_meta(dir: &Directory, name: &str) -> io::Result<Metadata> {
    dir.open_file(OsStr::new(name), READ_FLAGS, 0)?.metadata()
}

// 只操作已打开的私有目录；先把每个 inode 送到同一设备，再将该设备先前的写入一次刷到介质。
// macOS fcntl(2) 明确给出这一 F_FULLFSYNC 保证；F_BARRIERFSYNC 仅排序，不能替代它。
fn publish(
    parent: &ParentDirectory,
    names: &[String],
    device: u64,
    sync_inode: impl Fn(&File) -> io::Result<()>,
    flush_device: impl Fn(&File) -> io::Result<()>,
) -> io::Result<bool> {
    if names.is_empty() || names.len() > MAX_COUNT {
        return Err(invalid("私有对象批次数量无效"));
    }
    let dir = &parent.directory;
    let mut objects = Vec::with_capacity(names.len());
    let mut ids = HashSet::new();
    let mut remaining = MAX_BYTES;
    for name in names {
        let id = digest(name)?;
        if !ids.insert(id) {
            return Err(invalid("私有对象批次摘要重复"));
        }
        let (file, metadata) = checked_file(dir, name, id, device, remaining, true)?;
        remaining -= metadata.len();
        sync_inode(&file)?;
        objects.push((name, id, file, metadata));
    }
    if let Err(err) = flush_device(&objects[0].2) {
        if matches!(
            err.raw_os_error(),
            Some(libc::EINVAL | libc::ENOTSUP | libc::ENOTTY | libc::ENOSYS)
        ) {
            return Ok(false);
        }
        return Err(err);
    }
    parent.assert_bound().map_err(io::Error::other)?;
    for (name, id, _held, before) in &objects {
        if !unchanged(before, &named_meta(dir, name)?) {
            return Err(invalid("私有对象在刷盘后被替换"));
        }
        let source = CString::new(name.as_str())?;
        let target = CString::new(*id)?;
        let fd = dir.file.as_raw_fd();
        if unsafe { libc::linkat(fd, source.as_ptr(), fd, target.as_ptr(), 0) } == 0 {
            // link 改变了 ctime 和硬链接数，但不能改变 inode、权限或内容。
            let (_, installed) = checked_file(dir, id, id, device, before.len(), false)?;
            if !same_content(before, &installed) {
                return Err(invalid("发布后的对象绑定不匹配"));
            }
        } else {
            let err = io::Error::last_os_error();
            if err.kind() != io::ErrorKind::AlreadyExists {
                return Err(err);
            }
            // 竞争者的 inode 不在刚才的批次里；不能覆盖，也不能替它推断已耐久。
            let (other, meta) = checked_file(dir, id, id, device, before.len(), false)?;
            flush_device(&other)?;
            if !unchanged(&meta, &named_meta(dir, id)?) {
                return Err(invalid("已存在的对象绑定变化"));
            }
        }
    }
    // 名字在第一个屏障之后才创建。先同步绑定目录，再刷同一设备，成功回执才证明这批名字耐久。
    // 一旦开始 link，后续错误直接上报；不能返回「不支持」后假装本批从未发布。
    sync_inode(&dir.file)?;
    flush_device(&objects[0].2)?;
    parent.assert_bound().map_err(io::Error::other)?;
    Ok(true)
}

pub(crate) fn run(mut args: impl Iterator<Item = String>) -> Result<(), String> {
    let path = args.next().ok_or("缺少私有对象目录")?;
    let dev: u64 = args
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or("私有目录设备号无效")?;
    let ino: u64 = args
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or("私有目录 inode 无效")?;
    let names: Vec<_> = args.collect();
    let path = Path::new(&path);
    if path.file_name() != Some(OsStr::new("blobs"))
        || !path.is_absolute()
        || !path
            .parent()
            .and_then(Path::file_name)
            .and_then(OsStr::to_str)
            .is_some_and(|id| hex(id, 64))
        || !path
            .ancestors()
            .nth(2)
            .is_some_and(|p| p.ends_with("files-v1/stores"))
    {
        return Err("不是 files-v1 私有对象目录".into());
    }
    let parent = ParentDirectory::root(path)?;
    let meta = parent
        .directory
        .file
        .metadata()
        .map_err(|e| e.to_string())?;
    if ino == 0 || dev != meta.dev() || ino != meta.ino() {
        return Err("私有对象目录已替换".into());
    }
    if !local_apfs(&parent.directory.file).map_err(|e| e.to_string())?
        || !publish(&parent, &names, dev, data_sync, full_sync).map_err(|e| e.to_string())?
    {
        println!(r#"{{"ok":true,"processed":0,"unsupported":true}}"#);
    } else {
        println!(r#"{{"ok":true,"processed":{}}}"#, names.len());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::path::PathBuf;
    use std::sync::Arc;

    struct Store(PathBuf, Arc<ParentDirectory>, u64);
    impl Store {
        fn new() -> Self {
            let root = crate::tests::fixture();
            let parent = ParentDirectory::root(&root).unwrap();
            let device = parent.directory.file.metadata().unwrap().dev();
            Self(root, parent, device)
        }
        fn stage(&self, bytes: &[u8], salt: u64) -> String {
            let name = format!(".{}.1.{salt:016x}.tmp", sha256(bytes));
            fs::write(self.0.join(&name), bytes).unwrap();
            fs::set_permissions(self.0.join(&name), fs::Permissions::from_mode(0o600)).unwrap();
            name
        }
    }
    impl Drop for Store {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn contents_precede_names_and_names_precede_receipt() {
        let s = Store::new();
        let names = [s.stage(b"a", 0), s.stage(b"b", 0)];
        let final_a = s.0.join(sha256(b"a"));
        let trace = RefCell::new(Vec::new());
        assert!(
            publish(
                &s.1,
                &names,
                s.2,
                |file| {
                    trace.borrow_mut().push(if file.metadata()?.is_dir() {
                        "目录"
                    } else {
                        "文件"
                    });
                    Ok(())
                },
                |_| {
                    trace.borrow_mut().push(if final_a.exists() {
                        "名字屏障"
                    } else {
                        "内容屏障"
                    });
                    Ok(())
                }
            )
            .unwrap()
        );
        assert_eq!(
            *trace.borrow(),
            ["文件", "文件", "内容屏障", "目录", "名字屏障"]
        );
        assert_eq!(fs::read(final_a).unwrap(), b"a");
        assert_eq!(fs::read(s.0.join(sha256(b"b"))).unwrap(), b"b");
    }

    #[test]
    fn only_unsupported_before_any_link_allows_fallback() {
        let s = Store::new();
        let names = [s.stage(b"a", 0)];
        let dest = s.0.join(sha256(b"a"));
        for err in [libc::EIO, libc::ENOTSUP] {
            assert!(
                publish(
                    &s.1,
                    &names,
                    s.2,
                    |_| Err(io::Error::from_raw_os_error(err)),
                    |_| panic!()
                )
                .is_err()
            );
            let result = publish(
                &s.1,
                &names,
                s.2,
                |_| Ok(()),
                |_| Err(io::Error::from_raw_os_error(err)),
            );
            if err == libc::ENOTSUP {
                assert!(!result.unwrap());
            } else {
                assert!(result.is_err());
            }
            assert!(!dest.exists());
        }
        assert!(
            publish(
                &s.1,
                &names,
                s.2,
                |_| Ok(()),
                |_| {
                    if dest.exists() {
                        Err(io::Error::from_raw_os_error(libc::ENOTSUP))
                    } else {
                        Ok(())
                    }
                }
            )
            .is_err()
        );
        assert_eq!(fs::read(dest).unwrap(), b"a");
    }

    #[test]
    fn existing_object_is_never_overwritten_and_partial_batch_is_retryable() {
        let s = Store::new();
        let a = s.0.join(sha256(b"a"));
        let b = s.0.join(sha256(b"b"));
        fs::write(&b, b"X").unwrap();
        let names = [s.stage(b"a", 0), s.stage(b"b", 0)];
        assert!(publish(&s.1, &names, s.2, |_| Ok(()), |_| Ok(())).is_err());
        let ino = fs::metadata(&a).unwrap().ino();
        assert_eq!(fs::read(&a).unwrap(), b"a");
        assert_eq!(fs::read(&b).unwrap(), b"X");
        fs::remove_file(&b).unwrap();
        // 模拟新进程重试：上次的临时名仍在，碰到已发布对象必须核对并同步竞争者的 inode。
        let competitor = Cell::new(false);
        assert!(
            publish(
                &s.1,
                &[s.stage(b"a", 1), s.stage(b"b", 1)],
                s.2,
                |_| Ok(()),
                |file| {
                    if file.metadata()?.ino() == ino {
                        competitor.set(true);
                    }
                    Ok(())
                }
            )
            .unwrap()
        );
        assert!(competitor.get());
        assert_eq!(fs::metadata(&a).unwrap().ino(), ino);
        assert_eq!(fs::read(b).unwrap(), b"b");
    }

    #[test]
    fn rejects_unbound_digest_duplicate_link_and_excess_input_before_publish() {
        let s = Store::new();
        let a = s.stage(b"a", 0);
        let attempt = |names: &[String]| publish(&s.1, names, s.2, |_| Ok(()), |_| Ok(()));
        assert!(attempt(&[a.clone(), a.clone()]).is_err());
        assert!(attempt(&vec![a.clone(); MAX_COUNT + 1]).is_err());
        assert!(attempt(&[format!("../{a}")]).is_err());
        assert!(attempt(&[s.stage(&vec![1; MAX_BYTES as usize + 1], 0)]).is_err());
        fs::write(s.0.join(&a), b"X").unwrap();
        assert!(attempt(std::slice::from_ref(&a)).is_err());
        fs::remove_file(s.0.join(&a)).unwrap();
        fs::write(s.0.join("other"), b"a").unwrap();
        symlink(s.0.join("other"), s.0.join(&a)).unwrap();
        assert!(attempt(std::slice::from_ref(&a)).is_err());
        fs::remove_file(s.0.join(&a)).unwrap();
        fs::hard_link(s.0.join("other"), s.0.join(&a)).unwrap();
        assert!(attempt(std::slice::from_ref(&a)).is_err());
        assert!(!s.0.join(sha256(b"a")).exists());
    }

    #[test]
    fn replacement_during_flush_is_not_published() {
        let s = Store::new();
        let name = s.stage(b"a", 0);
        assert!(
            publish(
                &s.1,
                std::slice::from_ref(&name),
                s.2,
                |_| Ok(()),
                |_| {
                    fs::rename(s.0.join(&name), s.0.join("moved"))?;
                    fs::write(s.0.join(&name), b"x")
                }
            )
            .is_err()
        );
        assert!(!s.0.join(sha256(b"a")).exists());
        let replaced = s.0.join("blobs");
        fs::create_dir(&replaced).unwrap();
        let parent = ParentDirectory::root(&replaced).unwrap();
        let name = s.stage(b"b", 1);
        fs::rename(s.0.join(&name), replaced.join(&name)).unwrap();
        assert!(
            publish(
                &parent,
                &[name],
                s.2,
                |_| Ok(()),
                |_| {
                    fs::rename(&replaced, s.0.join("old"))?;
                    fs::create_dir(&replaced)
                }
            )
            .is_err()
        );
        assert!(fs::read_dir(&replaced).unwrap().next().is_none());
        assert!(!s.0.join("old").join(sha256(b"b")).exists());
    }
}
