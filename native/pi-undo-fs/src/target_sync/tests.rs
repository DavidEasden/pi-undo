use super::*;
use crate::{PackVariant, PackedOperation};
use std::cell::RefCell;
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};

struct Fixture {
    root: PathBuf,
    parent: Arc<ParentDirectory>,
    pack: Pack,
    device: u64,
}

impl Fixture {
    fn two() -> Self {
        let root = crate::tests::fixture();
        fs::create_dir(root.join("sub")).unwrap();
        let parent = ParentDirectory::root(&root).unwrap();
        let device = parent.directory.file.metadata().unwrap().dev();
        let mut entries = BTreeMap::new();
        for (i, name) in ["a", "sub/b"].into_iter().enumerate() {
            let p = Path::new(name);
            let marker = p
                .parent()
                .unwrap()
                .join(format!(".pi-undo-q2-{i:032x}-target"));
            fs::write(root.join(p), b"x").unwrap();
            fs::set_permissions(root.join(p), fs::Permissions::from_mode(0o644)).unwrap();
            fs::hard_link(root.join(p), root.join(&marker)).unwrap();
            let v = PackVariant {
                kind: "file".into(),
                fingerprint: "f".into(),
                mode: Some(0o644),
                offset: Some(0),
                length: Some(1),
                data_checksum: Some(crate::sha256(b"x")),
            };
            entries.insert(
                name.into(),
                PackedOperation {
                    source_artifact: String::new(),
                    target_artifact: Some(marker.to_str().unwrap().into()),
                    source_fingerprint: String::new(),
                    target_fingerprint: Some("f".into()),
                    variants: BTreeMap::from([("f".into(), v)]),
                },
            );
        }
        Self {
            root,
            parent,
            device,
            pack: Pack {
                entries,
                bytes: b"x".to_vec(),
                payload_start: 0,
            },
        }
    }

    fn run(
        &self,
        exact: bool,
        sync: impl Fn(&File) -> io::Result<()>,
        flush: impl Fn(&File) -> io::Result<()>,
    ) -> Result<bool, String> {
        sync_targets(
            &self.root,
            &self.parent,
            &self.pack,
            self.device,
            exact,
            sync,
            flush,
        )
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}

#[test]
fn all_files_and_parents_precede_the_full_flush() {
    let f = Fixture::two();
    let trace = RefCell::new(vec![]);
    assert!(
        f.run(
            true,
            |fd| {
                trace.borrow_mut().push(if fd.metadata()?.is_dir() {
                    "目录"
                } else {
                    "文件"
                });
                Ok(())
            },
            |_| {
                trace.borrow_mut().push("屏障");
                Ok(())
            }
        )
        .unwrap()
    );
    assert_eq!(*trace.borrow(), ["文件", "文件", "目录", "目录", "屏障"]);
    assert!(
        f.run(
            true,
            |_| Err(io::Error::from_raw_os_error(libc::EIO)),
            |_| panic!()
        )
        .is_err()
    );
    assert!(
        f.run(
            true,
            |_| Ok(()),
            |_| Err(io::Error::from_raw_os_error(libc::EIO))
        )
        .is_err()
    );
    assert!(
        !f.run(
            true,
            |_| Ok(()),
            |_| Err(io::Error::from_raw_os_error(libc::ENOTSUP))
        )
        .unwrap()
    );
    assert_eq!(fs::metadata(f.root.join("a")).unwrap().nlink(), 2);
}

#[test]
fn on_disk_bytes_exact_modes_and_markers_are_required() {
    let f = Fixture::two();
    let a = f.root.join("a");
    fs::set_permissions(&a, fs::Permissions::from_mode(0o600)).unwrap();
    assert!(f.run(true, |_| panic!(), |_| panic!()).is_err());
    assert!(f.run(false, |_| Ok(()), |_| Ok(())).unwrap());
    fs::write(&a, b"y").unwrap();
    assert!(f.run(false, |_| Ok(()), |_| Ok(())).is_err());
    let marker = f
        .root
        .join(f.pack.entries["a"].target_artifact.as_ref().unwrap());
    fs::remove_file(&marker).unwrap();
    symlink(&a, &marker).unwrap();
    assert!(f.run(false, |_| panic!(), |_| panic!()).is_err());
}

#[test]
fn rechecks_both_names_content_and_parent_after_flush() {
    for change in ["正文", "原名", "标记", "父目录"] {
        let f = Fixture::two();
        let a = f.root.join("a");
        let swap = || -> io::Result<()> {
            match change {
                "正文" => fs::write(&a, b"y"),
                "原名" | "标记" => {
                    let p = if change == "原名" {
                        a.clone()
                    } else {
                        f.root
                            .join(f.pack.entries["a"].target_artifact.as_ref().unwrap())
                    };
                    fs::rename(&p, f.root.join("保留"))?;
                    fs::write(p, b"x")
                }
                _ => {
                    fs::rename(f.root.join("sub"), f.root.join("moved"))?;
                    fs::create_dir(f.root.join("sub"))
                }
            }
        };
        assert!(f.run(true, |_| Ok(()), |_| swap()).is_err(), "{change}");
    }
}
