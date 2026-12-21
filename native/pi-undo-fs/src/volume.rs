//! 只识别本地固定卷。目录挂载点不能通过盘符推断文件系统。
use std::fs::OpenOptions;
use std::io;
use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
use std::path::Path;
use std::ptr::null_mut;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_BACKUP_SEMANTICS, GetDriveTypeW, GetVolumeInformationByHandleW, GetVolumePathNameW,
};
use windows_sys::Win32::System::SystemServices::{
    FILE_SUPPORTS_BLOCK_REFCOUNTING, FILE_SUPPORTS_HARD_LINKS,
};
use windows_sys::Win32::System::WindowsProgramming::DRIVE_FIXED;

fn local_root(path: &Path) -> io::Result<Vec<u16>> {
    let name: Vec<u16> = path
        .canonicalize()?
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut root = vec![0; 32768];
    if unsafe { GetVolumePathNameW(name.as_ptr(), root.as_mut_ptr(), root.len() as u32) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
        return Err(io::Error::other("不属于本地固定卷"));
    }
    Ok(root)
}

fn stage_path(stage: &Path, object: &Path) -> io::Result<()> {
    let shard = stage
        .parent()
        .ok_or_else(|| io::Error::other("缺少暂存目录"))?
        .canonicalize()?;
    let pool = shard
        .parent()
        .ok_or_else(|| io::Error::other("缺少对象池"))?;
    let sessions = pool
        .parent()
        .ok_or_else(|| io::Error::other("缺少会话目录"))?;
    if pool.file_name() != Some(".pi-undo-cas-v1".as_ref())
        || sessions.file_name() != Some("sessions".as_ref())
        || !stage
            .file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with(".stage-"))
        || !object.symlink_metadata()?.is_file()
        || !object.canonicalize()?.starts_with(sessions)
    {
        return Err(io::Error::other("共享路径无效"));
    }
    Ok(())
}

/// 不以 chmod 后删除目标模拟替换，避免解除其他硬链接名的只读属性。
pub fn replace(stage: &Path, target: &Path) -> io::Result<()> {
    use std::mem::{offset_of, size_of};
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_OPEN_REPARSE_POINT, FILE_RENAME_INFO, FileRenameInfoEx,
        SetFileInformationByHandle,
    };
    use windows_sys::Win32::System::WindowsProgramming::{
        FILE_RENAME_FLAG_POSIX_SEMANTICS, FILE_RENAME_FLAG_REPLACE_IF_EXISTS,
    };
    stage_path(stage, target)?;
    if !stage.symlink_metadata()?.is_file() {
        return Err(io::Error::other("暂存对象无效"));
    }
    let file = OpenOptions::new()
        .access_mode(DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(stage)?;
    let name: Vec<u16> = target.canonicalize()?.as_os_str().encode_wide().collect();
    let bytes = name.len() * size_of::<u16>();
    let size = size_of::<FILE_RENAME_INFO>() + bytes;
    // 以 usize 对齐可变长结构；复制范围位于已分配的尾部空间内。
    let mut buf = vec![0usize; size.div_ceil(size_of::<usize>())];
    let info = buf.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    const IGNORE_READONLY_ATTRIBUTE: u32 = 0x40;
    let ok = unsafe {
        (*info).Anonymous.Flags = FILE_RENAME_FLAG_REPLACE_IF_EXISTS
            | FILE_RENAME_FLAG_POSIX_SEMANTICS
            | IGNORE_READONLY_ATTRIBUTE;
        (*info).FileNameLength = bytes as u32;
        let dst = info
            .cast::<u8>()
            .add(offset_of!(FILE_RENAME_INFO, FileName));
        std::ptr::copy_nonoverlapping(name.as_ptr().cast::<u8>(), dst, bytes);
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileRenameInfoEx,
            info.cast(),
            size as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// 每个请求在卷簇边界结束；最后不足一簇的字节独立复制，不能读入源文件尾部以外的数据。
pub fn clone_extents(source: &Path, stage: &Path) -> io::Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, GetDiskFreeSpaceW,
    };
    use windows_sys::Win32::System::IO::DeviceIoControl;
    use windows_sys::Win32::System::Ioctl::{
        DUPLICATE_EXTENTS_DATA, FSCTL_DUPLICATE_EXTENTS_TO_FILE,
    };

    stage_path(stage, source)?;
    let root = local_root(source)?;
    let (mut sectors, mut bytes, mut free, mut total) = (0, 0, 0, 0);
    if unsafe {
        GetDiskFreeSpaceW(
            root.as_ptr(),
            &mut sectors,
            &mut bytes,
            &mut free,
            &mut total,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let block = u64::from(sectors) * u64::from(bytes);
    if !block.is_power_of_two() || !(512..=65536).contains(&block) {
        return Err(io::Error::other("卷簇大小无效"));
    }
    let mut src = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(source)?;
    let meta = src.metadata()?;
    if !meta.is_file() || meta.len() < block || meta.len() > i64::MAX as u64 {
        return Err(io::Error::other("没有可共享的区间"));
    }
    let mut dst = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(stage)?;
    let result = (|| -> io::Result<()> {
        let end = meta.len() / block * block;
        dst.set_len(meta.len())?;
        let mut offset = 0;
        while offset < end {
            // 单次请求小于 4 GiB；跨卷、不支持或过滤驱动拒绝时整份暂存作废。
            let count = (end - offset).min(1 << 30);
            let request = DUPLICATE_EXTENTS_DATA {
                FileHandle: src.as_raw_handle(),
                SourceFileOffset: offset as i64,
                TargetFileOffset: offset as i64,
                ByteCount: count as i64,
            };
            let mut returned = 0;
            if unsafe {
                DeviceIoControl(
                    dst.as_raw_handle(),
                    FSCTL_DUPLICATE_EXTENTS_TO_FILE,
                    std::ptr::from_ref(&request).cast(),
                    std::mem::size_of_val(&request) as u32,
                    null_mut(),
                    0,
                    &mut returned,
                    null_mut(),
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            offset += count;
        }
        if end != meta.len() {
            src.seek(SeekFrom::Start(end))?;
            dst.seek(SeekFrom::Start(end))?;
            let tail = meta.len() - end;
            if io::copy(&mut src.take(tail), &mut dst)? != tail {
                return Err(io::Error::other("源对象被截断"));
            }
        }
        dst.sync_all()?;
        dst.set_permissions(meta.permissions())
    })();
    drop(dst);
    if result.is_err() {
        let _ = std::fs::remove_file(stage);
    }
    result
}

/// 仅查询已有的 USN 日志，不启动日志、不提权、不读取文件名。任何写入都会使本次提示失效。
pub fn journal(path: &Path) -> io::Result<()> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Storage::FileSystem::GetVolumeNameForVolumeMountPointW;
    use windows_sys::Win32::System::IO::DeviceIoControl;
    use windows_sys::Win32::System::Ioctl::{FSCTL_QUERY_USN_JOURNAL, USN_JOURNAL_DATA_V0};
    let root = local_root(path)?;
    let mut name = [0u16; 64];
    if unsafe {
        GetVolumeNameForVolumeMountPointW(root.as_ptr(), name.as_mut_ptr(), name.len() as u32)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let end = name.iter().position(|&v| v == 0).unwrap_or(name.len());
    let guid = name[..end]
        .strip_suffix(&[b'\\' as u16])
        .ok_or_else(|| io::Error::other("卷名异常"))?;
    let volume = OpenOptions::new()
        .access_mode(0)
        .open(OsString::from_wide(guid))?;
    let mut state = USN_JOURNAL_DATA_V0::default();
    let size = std::mem::size_of_val(&state) as u32;
    let mut returned = 0;
    if unsafe {
        DeviceIoControl(
            volume.as_raw_handle(),
            FSCTL_QUERY_USN_JOURNAL,
            std::ptr::null(),
            0,
            std::ptr::from_mut(&mut state).cast(),
            size,
            &mut returned,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if returned < size
        || state.UsnJournalID == 0
        || state.NextUsn <= 0
        || state.NextUsn < state.LowestValidUsn
    {
        return Err(io::Error::other("卷日志不可用"));
    }
    println!(
        "{}:{:016x}:{:016x}",
        String::from_utf16_lossy(guid),
        state.UsnJournalID,
        state.NextUsn
    );
    Ok(())
}

pub fn describe(path: &Path) -> io::Result<()> {
    local_root(path)?;
    let dir = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    let mut name = [0u16; 64];
    let mut flags = 0;
    if unsafe {
        GetVolumeInformationByHandleW(
            dir.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            name.as_mut_ptr(),
            name.len() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let end = name.iter().position(|c| *c == 0).unwrap_or(name.len());
    println!(
        "{}",
        serde_json::json!({
            "name": String::from_utf16_lossy(&name[..end]),
            "links": flags & FILE_SUPPORTS_HARD_LINKS != 0,
            "clone": flags & FILE_SUPPORTS_BLOCK_REFCOUNTING != 0,
        })
    );
    Ok(())
}
