use std::ffi::{CString, OsString};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

/// 每次调用只执行一次系统操作。只有系统明确表示不支持时才允许调用方改用日志方案。
pub fn run(command: &str, mut args: impl Iterator<Item = OsString>) -> Result<(), String> {
    let path = |arg: Option<OsString>| {
        let value = arg.ok_or("缺少目录")?;
        if !Path::new(&value).is_absolute() {
            return Err("目录必须为绝对路径");
        }
        CString::new(value.as_bytes()).map_err(|_| "目录路径无效")
    };
    let a = path(args.next())?;
    let b = path(args.next())?;
    if args.next().is_some() || a == b {
        return Err("目录参数无效".into());
    }
    let result = match command {
        #[cfg(target_os = "macos")]
        "--clone-directory-v1" => unsafe {
            // sys/clonefile.h 的 CLONE_NOFOLLOW 尚未由 libc 导出。
            const CLONE_NOFOLLOW: u32 = 0x0001;
            libc::clonefile(a.as_ptr(), b.as_ptr(), CLONE_NOFOLLOW)
        },
        #[cfg(target_os = "macos")]
        "--exchange-directories-v1" => unsafe {
            libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP)
        },
        #[cfg(target_os = "linux")]
        "--exchange-directories-v1" => unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                a.as_ptr(),
                libc::AT_FDCWD,
                b.as_ptr(),
                libc::RENAME_EXCHANGE,
            )
        },
        _ => return Err("未知目录操作".into()),
    };
    if result == 0 {
        println!("ok");
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if matches!(
        error.raw_os_error(),
        Some(libc::ENOSYS | libc::EOPNOTSUPP | libc::EINVAL)
    ) {
        println!("unsupported");
        return Ok(());
    }
    Err(error.to_string())
}
