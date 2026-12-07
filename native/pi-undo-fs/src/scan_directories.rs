use crate::directory::{Directory, same_directory};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    schema_version: u32,
    workspace_root: String,
    #[serde(default)]
    cache_path: Option<String>,
}

pub(crate) const CACHE_SCHEMA_VERSION: u32 = 3;
const RACY_DIRECTORY_WINDOW_NS: u128 = 2_000_000_000;
static NEXT_CACHE_WRITE: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirectoryCache {
    pub(crate) schema_version: u32,
    pub(crate) workspace_root: String,
    pub(crate) workspace_dev: u64,
    pub(crate) workspace_ino: u64,
    pub(crate) directories: BTreeMap<String, CachedDirectory>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CachedDirectory {
    pub(crate) dev: u64,
    pub(crate) ino: u64,
    pub(crate) mtime: i64,
    pub(crate) mtime_nsec: i64,
    pub(crate) ctime: i64,
    pub(crate) ctime_nsec: i64,
    pub(crate) has_git: bool,
    pub(crate) racy: bool,
    pub(crate) children: Vec<String>,
    /// 完整的直接叶子名；仓库标记或特殊项使该目录无法用于忽略证明。
    pub(crate) leaves: Option<Vec<String>>,
}

pub(crate) struct ScanState<'a> {
    pub(crate) previous: Option<&'a BTreeMap<String, CachedDirectory>>,
    pub(crate) next: BTreeMap<String, CachedDirectory>,
    pub(crate) reused_directories: usize,
}

const MAX_SCAN_WORKERS: usize = 16;

struct ScanWorkerPermit<'a>(&'a AtomicUsize);

impl Drop for ScanWorkerPermit<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn acquire_scan_worker(workers: &AtomicUsize) -> bool {
    workers
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |active| {
            (active < MAX_SCAN_WORKERS).then_some(active + 1)
        })
        .is_ok()
}

#[derive(Serialize)]
pub(crate) struct Repository {
    pub(crate) path: String,
    pub(crate) dev: String,
    pub(crate) ino: String,
}

#[derive(Serialize)]
pub(crate) struct Response {
    pub(crate) ok: bool,
    pub(crate) directories: usize,
    pub(crate) repositories: Vec<Repository>,
}

pub(crate) fn run(request_path: &Path) -> Result<(), String> {
    let request: Request = serde_json::from_slice(
        &fs::read(request_path).map_err(|error| format!("读取目录扫描请求失败：{error}"))?,
    )
    .map_err(|error| format!("解析目录扫描请求失败：{error}"))?;
    if request.schema_version != 1 && request.schema_version != 2 {
        return Err("目录扫描 schemaVersion 不受支持".into());
    }
    if request.schema_version == 2 && request.cache_path.is_none() {
        return Err("增量目录扫描缺少 cachePath".into());
    }
    let workspace = Path::new(&request.workspace_root);
    if fs::canonicalize(workspace).map_err(|error| error.to_string())? != workspace {
        return Err("workspaceRoot 必须是 canonical path".into());
    }
    let root = Directory::open(workspace).map_err(|error| error.to_string())?;
    let previous_cache = if request.schema_version == 2 {
        request
            .cache_path
            .as_deref()
            .and_then(|path| load_cache(Path::new(path), &root, workspace))
    } else {
        None
    };
    let mut scan_state = ScanState {
        previous: previous_cache.as_ref().map(|cache| &cache.directories),
        next: BTreeMap::new(),
        reused_directories: 0,
    };
    let mut response = Response {
        ok: true,
        directories: 0,
        repositories: Vec::new(),
    };
    match scan(&root, "", 0, &mut response, &mut scan_state) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::Unsupported => {
            println!("{{\"ok\":false,\"code\":\"depth_limit\"}}");
            return Ok(());
        }
        Err(error) => return Err(format!("目录扫描失败：{error}")),
    }
    if fs::canonicalize(workspace).map_err(|error| error.to_string())? != workspace
        || !same_directory(
            &fs::symlink_metadata(workspace).map_err(|error| error.to_string())?,
            &root.file.metadata().map_err(|error| error.to_string())?,
        )
    {
        return Err("目录扫描期间 workspace 身份发生变化".into());
    }
    if request.schema_version == 2 {
        // 全部目录都由非 racy 缓存复用时，新 cache 与旧 cache 完全相同，跳过重写。
        let unchanged = previous_cache.as_ref().is_some_and(|previous| {
            scan_state.reused_directories == response.directories
                && previous.directories.len() == scan_state.next.len()
        });
        if let Some(cache_path) = request.cache_path.as_deref().filter(|_| !unchanged) {
            if let Err(error) =
                write_cache(Path::new(cache_path), workspace, &root, scan_state.next)
            {
                eprintln!("写入目录扫描 cache 失败，忽略 cache：{error}");
            }
        }
    }
    println!(
        "{}",
        serde_json::to_string(&response).map_err(|error| error.to_string())?
    );
    Ok(())
}

pub(crate) fn scan(
    directory: &Directory,
    path: &str,
    depth: usize,
    response: &mut Response,
    state: &mut ScanState<'_>,
) -> std::io::Result<()> {
    let workers = AtomicUsize::new(0);
    scan_inner(directory, path, depth, response, state, &workers)
}

fn scan_inner(
    directory: &Directory,
    path: &str,
    depth: usize,
    response: &mut Response,
    state: &mut ScanState<'_>,
    workers: &AtomicUsize,
) -> std::io::Result<()> {
    if depth > 128 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "目录扫描深度超过限制",
        ));
    }
    let observed_at = SystemTime::now();
    let before = directory.file.metadata()?;
    if let Some(cached) = state.previous.and_then(|cache| cache.get(path)).cloned() {
        let mut reusable = metadata_matches(&cached, &before) && !cached.racy;
        // 复用路径只打开每个子目录一次：校验存在性时得到的句柄直接用于递归。
        let mut opened = Vec::with_capacity(if reusable { cached.children.len() } else { 0 });
        if reusable {
            for name in &cached.children {
                match directory.open_child(OsStr::new(name)) {
                    Ok(child) => opened.push(child),
                    Err(error)
                        if error.kind() == std::io::ErrorKind::NotFound
                            || error.kind() == std::io::ErrorKind::NotADirectory =>
                    {
                        reusable = false;
                        break;
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        if reusable {
            response.directories += 1;
            state.reused_directories += 1;
            if !path.is_empty() && cached.has_git {
                response.repositories.push(Repository {
                    path: path.into(),
                    dev: before.dev().to_string(),
                    ino: before.ino().to_string(),
                });
            }
            state.next.insert(path.into(), cached.clone());
            let children = cached
                .children
                .into_iter()
                .zip(opened)
                .map(|(name, child)| {
                    let child_path = if path.is_empty() {
                        name.clone()
                    } else {
                        format!("{path}/{name}")
                    };
                    (name, child, child_path)
                })
                .collect();
            scan_children(directory, depth, children, response, state, workers)?;
            let after = directory.file.metadata()?;
            assert_unchanged(path, &before, &after)?;
            return Ok(());
        }
    }

    let entries = directory.entries()?;
    response.directories += 1;
    let has_git = !path.is_empty()
        && entries
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case(".git"));
    if has_git {
        response.repositories.push(Repository {
            path: path.into(),
            dev: before.dev().to_string(),
            ino: before.ino().to_string(),
        });
    }
    let mut children = Vec::new();
    let mut leaves = Some(Vec::new());
    for (name, kind) in entries {
        if name.eq_ignore_ascii_case(".git") {
            leaves = None;
        }
        if name == ".git" {
            continue;
        }
        let name_os = OsStr::new(&name);
        let kind = entry_kind(directory, name_os, kind)?;
        if kind != libc::DT_DIR {
            record_leaf(&mut leaves, name, kind);
            continue;
        }
        let child = directory.open_child(name_os)?;
        let child_path = if path.is_empty() {
            name.clone()
        } else {
            format!("{path}/{name}")
        };
        children.push((name, child, child_path));
    }
    let child_names = children
        .iter()
        .map(|(name, _, _)| name.clone())
        .collect::<Vec<_>>();
    scan_children(directory, depth, children, response, state, workers)?;
    let after = directory.file.metadata()?;
    assert_unchanged(path, &before, &after)?;
    state.next.insert(
        path.into(),
        cached_directory(&after, has_git, child_names, leaves, observed_at),
    );
    Ok(())
}

fn scan_children(
    parent: &Directory,
    depth: usize,
    children: Vec<(String, Directory, String)>,
    response: &mut Response,
    state: &mut ScanState<'_>,
    workers: &AtomicUsize,
) -> std::io::Result<()> {
    const MIN_PARALLEL_FANOUT: usize = 8;
    let previous = state.previous;
    if children.len() < MIN_PARALLEL_FANOUT {
        for (name, child, child_path) in children {
            scan_child_into(
                parent, name, child, child_path, depth, response, state, workers,
            )?;
        }
        return Ok(());
    }

    let batch_size = children.len().div_ceil(MAX_SCAN_WORKERS);
    let mut batches = Vec::new();
    let mut batch = Vec::with_capacity(batch_size);
    for child in children {
        batch.push(child);
        if batch.len() == batch_size {
            batches.push(std::mem::replace(
                &mut batch,
                Vec::with_capacity(batch_size),
            ));
        }
    }
    if !batch.is_empty() {
        batches.push(batch);
    }

    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for batch in batches {
            if acquire_scan_worker(workers) {
                handles.push(scope.spawn(move || {
                    let _permit = ScanWorkerPermit(workers);
                    scan_child_batch(parent, batch, depth, previous, workers)
                }));
            } else {
                let (child_response, child_state) =
                    scan_child_batch(parent, batch, depth, previous, workers)?;
                merge_scan_result(response, state, child_response, child_state);
            }
        }
        for handle in handles {
            let result = handle
                .join()
                .map_err(|_| std::io::Error::other("目录扫描 worker 异常退出"))??;
            merge_scan_result(response, state, result.0, result.1);
        }
        Ok(())
    })
}

fn scan_child_batch<'a>(
    parent: &Directory,
    children: Vec<(String, Directory, String)>,
    depth: usize,
    previous: Option<&'a BTreeMap<String, CachedDirectory>>,
    workers: &AtomicUsize,
) -> std::io::Result<(Response, ScanState<'a>)> {
    let mut response = Response {
        ok: true,
        directories: 0,
        repositories: Vec::new(),
    };
    let mut state = ScanState {
        previous,
        next: BTreeMap::new(),
        reused_directories: 0,
    };
    for (name, child, child_path) in children {
        scan_child_into(
            parent,
            name,
            child,
            child_path,
            depth,
            &mut response,
            &mut state,
            workers,
        )?;
    }
    Ok((response, state))
}

fn scan_child_into(
    parent: &Directory,
    name: String,
    child: Directory,
    child_path: String,
    depth: usize,
    response: &mut Response,
    state: &mut ScanState<'_>,
    workers: &AtomicUsize,
) -> std::io::Result<()> {
    scan_inner(&child, &child_path, depth + 1, response, state, workers)?;
    parent.assert_child(OsStr::new(&name), &child)?;
    Ok(())
}

fn merge_scan_result(
    response: &mut Response,
    state: &mut ScanState<'_>,
    child_response: Response,
    child_state: ScanState<'_>,
) {
    response.directories += child_response.directories;
    response.repositories.extend(child_response.repositories);
    state.reused_directories += child_state.reused_directories;
    state.next.extend(child_state.next);
}

pub(crate) fn scan_changed(
    root: &Directory,
    changed: &HashSet<String>,
    previous: &BTreeMap<String, CachedDirectory>,
    file_entries_only: bool,
    allow_racy_reuse: bool,
) -> std::io::Result<(
    Response,
    BTreeMap<String, CachedDirectory>,
    HashSet<String>,
    usize,
)> {
    let mut response = Response {
        ok: true,
        directories: 0,
        repositories: Vec::new(),
    };
    let mut next = BTreeMap::new();
    let mut removed = HashSet::new();
    let mut reused = 0;
    scan_changed_inner(
        root,
        "",
        0,
        changed,
        previous,
        &mut response,
        &mut next,
        &mut removed,
        &mut reused,
        file_entries_only,
        allow_racy_reuse,
    )?;
    Ok((response, next, removed, reused))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LocalScanRelation {
    Unchanged,
    Ancestor,
    Changed,
}

fn local_scan_relation(path: &str, changed: &HashSet<String>) -> LocalScanRelation {
    if changed.contains(path) {
        return LocalScanRelation::Changed;
    }
    let prefix = if path.is_empty() {
        String::new()
    } else {
        format!("{path}/")
    };
    if changed
        .iter()
        .any(|candidate| candidate.starts_with(&prefix))
    {
        LocalScanRelation::Ancestor
    } else {
        LocalScanRelation::Unchanged
    }
}

fn scan_changed_inner(
    directory: &Directory,
    path: &str,
    depth: usize,
    changed: &HashSet<String>,
    previous: &BTreeMap<String, CachedDirectory>,
    response: &mut Response,
    next: &mut BTreeMap<String, CachedDirectory>,
    removed: &mut HashSet<String>,
    reused: &mut usize,
    file_entries_only: bool,
    allow_racy_reuse: bool,
) -> std::io::Result<()> {
    if depth > 128 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "目录扫描深度超过限制",
        ));
    }
    let cached = previous.get(path);
    match local_scan_relation(path, changed) {
        LocalScanRelation::Unchanged => {
            if let Some(count) = validate_cached_subtree(
                path, previous, file_entries_only.then_some(directory), allow_racy_reuse,
            )? {
                *reused += count;
                return Ok(());
            }
        }
        LocalScanRelation::Ancestor => {
            if let Some(cached) = cached.filter(|entry| !entry.racy || file_entries_only || allow_racy_reuse) {
                return scan_cached_ancestor(
                    directory, path, depth, cached, changed, previous, response, next, removed,
                    reused, file_entries_only, allow_racy_reuse,
                );
            }
        }
        LocalScanRelation::Changed => {}
    }

    let observed_at = SystemTime::now();
    let before = directory.file.metadata()?;
    let entries = directory.entries()?;
    response.directories += 1;
    let has_git = !path.is_empty()
        && entries
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case(".git"));
    if has_git {
        response.repositories.push(Repository {
            path: path.into(),
            dev: before.dev().to_string(),
            ino: before.ino().to_string(),
        });
    }
    let mut children = Vec::new();
    let mut leaves = Some(Vec::new());
    for (name, kind) in entries {
        if name.eq_ignore_ascii_case(".git") {
            leaves = None;
        }
        if name == ".git" {
            continue;
        }
        let name_os = OsStr::new(&name);
        let kind = entry_kind(directory, name_os, kind)?;
        if kind != libc::DT_DIR {
            record_leaf(&mut leaves, name, kind);
            continue;
        }
        let child_path = if path.is_empty() {
            name.clone()
        } else {
            format!("{path}/{name}")
        };
        if local_scan_relation(&child_path, changed) == LocalScanRelation::Unchanged
            && (allow_racy_reuse || !file_entries_only)
        {
            // 完整监听覆盖下直接复用近期子树；否则保留原有句柄核验或 racy 复核。
            if let Some(count) = validate_cached_subtree(&child_path, previous, None, allow_racy_reuse)? {
                *reused += count;
                children.push(name);
                continue;
            }
        }
        let child = directory.open_child(name_os)?;
        scan_changed_inner(
            &child,
            &child_path,
            depth + 1,
            changed,
            previous,
            response,
            next,
            removed,
            reused,
            file_entries_only,
            allow_racy_reuse,
        )?;
        directory.assert_child(name_os, &child)?;
        children.push(name);
    }
    if let Some(cached) = cached {
        let current_children = children.iter().cloned().collect::<HashSet<_>>();
        for name in &cached.children {
            if !current_children.contains(name) {
                removed.insert(if path.is_empty() {
                    name.clone()
                } else {
                    format!("{path}/{name}")
                });
            }
        }
    }
    let after = directory.file.metadata()?;
    assert_unchanged(path, &before, &after)?;
    next.insert(
        path.into(),
        cached_directory(&after, has_git, children, leaves, observed_at),
    );
    Ok(())
}

fn scan_cached_ancestor(
    directory: &Directory,
    path: &str,
    depth: usize,
    cached: &CachedDirectory,
    changed: &HashSet<String>,
    previous: &BTreeMap<String, CachedDirectory>,
    response: &mut Response,
    next: &mut BTreeMap<String, CachedDirectory>,
    removed: &mut HashSet<String>,
    reused: &mut usize,
    file_entries_only: bool,
    allow_racy_reuse: bool,
) -> std::io::Result<()> {
    let observed_at = SystemTime::now();
    let before = directory.file.metadata()?;
    // 祖先仍需绑定缓存身份；发现漂移交由调用方完整重扫。
    if !metadata_matches(cached, &before) {
        return Err(std::io::Error::other("事件祖先的目录 cache 已漂移"));
    }
    response.directories += 1;
    if !path.is_empty() && cached.has_git {
        response.repositories.push(Repository {
            path: path.into(),
            dev: before.dev().to_string(),
            ino: before.ino().to_string(),
        });
    }
    for name in &cached.children {
        if !valid_child_name(name) {
            return Err(std::io::Error::other("目录 cache 子目录名无效"));
        }
        let child_path = if path.is_empty() {
            name.clone()
        } else {
            format!("{path}/{name}")
        };
        if local_scan_relation(&child_path, changed) == LocalScanRelation::Unchanged
            && (allow_racy_reuse || !file_entries_only)
        {
            if let Some(count) = validate_cached_subtree(&child_path, previous, None, allow_racy_reuse)? {
                *reused += count;
                continue;
            }
        }
        let child = directory.open_child(OsStr::new(name))?;
        scan_changed_inner(
            &child,
            &child_path,
            depth + 1,
            changed,
            previous,
            response,
            next,
            removed,
            reused,
            file_entries_only,
            allow_racy_reuse,
        )?;
        directory.assert_child(OsStr::new(name), &child)?;
    }
    let after = directory.file.metadata()?;
    assert_unchanged(path, &before, &after)?;
    next.insert(
        path.into(),
        cached_directory(&after, cached.has_git, cached.children.clone(), cached.leaves.clone(), observed_at),
    );
    Ok(())
}

fn validate_cached_subtree(
    path: &str,
    previous: &BTreeMap<String, CachedDirectory>,
    bound: Option<&Directory>,
    allow_racy_reuse: bool,
) -> std::io::Result<Option<usize>> {
    let Some(root) = previous.get(path) else {
        return Ok(None);
    };
    if let Some(directory) = bound {
        // 仅用于完整的普通文件事件批次：无事件子树先核验句柄身份和元数据。
        // 近期时间戳无法独自证明未变；这里同时依赖已持续监听的完整事件覆盖。
        return Ok(metadata_matches(root, &directory.file.metadata()?).then_some(1));
    }
    // 完整事件覆盖下可越过时间戳窗口；否则保留 racy 复核。
    if root.racy && !allow_racy_reuse { Ok(None) } else { Ok(Some(1)) }
}

pub(crate) fn assert_unchanged(
    path: &str,
    before: &std::fs::Metadata,
    after: &std::fs::Metadata,
) -> std::io::Result<()> {
    if before.dev() != after.dev()
        || before.ino() != after.ino()
        || before.mtime() != after.mtime()
        || before.mtime_nsec() != after.mtime_nsec()
        || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec()
    {
        return Err(std::io::Error::other(format!(
            "扫描期间目录发生变化：{path}"
        )));
    }
    Ok(())
}

pub(crate) fn cached_directory(
    metadata: &std::fs::Metadata,
    has_git: bool,
    children: Vec<String>,
    leaves: Option<Vec<String>>,
    observed_at: SystemTime,
) -> CachedDirectory {
    CachedDirectory {
        dev: metadata.dev(),
        ino: metadata.ino(),
        mtime: metadata.mtime(),
        mtime_nsec: metadata.mtime_nsec(),
        ctime: metadata.ctime(),
        ctime_nsec: metadata.ctime_nsec(),
        has_git,
        // 以枚举开始时刻判定；长子树扫描不能把同一时间戳窗口内的变化变成可信缓存。
        racy: directory_is_racy(metadata, observed_at),
        children,
        leaves,
    }
}

/// 未知 d_type 必须通过不跟随链接的 stat 确认，不能把特殊文件当成叶子。
fn entry_kind(directory: &Directory, name: &OsStr, kind: u8) -> std::io::Result<u8> {
    if kind != libc::DT_UNKNOWN {
        return Ok(kind);
    }
    Ok(match directory.stat(name)?.st_mode & libc::S_IFMT {
        libc::S_IFDIR => libc::DT_DIR,
        libc::S_IFREG => libc::DT_REG,
        libc::S_IFLNK => libc::DT_LNK,
        _ => libc::DT_UNKNOWN,
    })
}

fn record_leaf(leaves: &mut Option<Vec<String>>, name: String, kind: u8) {
    if kind == libc::DT_REG || kind == libc::DT_LNK {
        if let Some(leaves) = leaves {
            leaves.push(name);
        }
    } else {
        *leaves = None;
    }
}

/// 即使没有事件，也要复核所请求的子树。APFS 的近期时间戳不能独自证明目录项未变。
pub(crate) fn verify_leaf_subtree(
    workspace: &Path,
    directories: &BTreeMap<String, CachedDirectory>,
    roots: &[String],
) -> Result<(), String> {
    const MAX_DIRECTORIES: usize = 262_144;
    if roots.is_empty() || roots.len() > 512 || roots.iter().any(|root| root.is_empty()
        || !valid_directory_path(root) || root.split('/').any(|part| part.eq_ignore_ascii_case(".git"))) {
        return Err("叶子扫描根无效".into());
    }
    let workspace_dev = directories.get("").ok_or("叶子 cache 缺少 workspace 根")?.dev;
    let mut pending = roots.to_vec();
    let mut seen = HashSet::new();
    let mut checks = Vec::new();
    while let Some(path) = pending.pop() {
        let (name, directory) = directories.get_key_value(&path).ok_or("叶子子树目录不在 cache 中")?;
        if !seen.insert(name.as_str()) || directory.dev != workspace_dev {
            return Err("叶子子树重复或跨设备".into());
        }
        if seen.len() + pending.len() + directory.children.len() > MAX_DIRECTORIES {
            return Err("叶子子树超过复核预算".into());
        }
        if cfg!(target_os = "macos") {
            checks.push((name, directory));
        } else {
            // Linux 保持逐目录复核和 racy 即时回退，不构造额外的整树工作列表。
            verify_leaf_directory(workspace, name, directory)?;
        }
        pending.extend(directory.children.iter().map(|child| format!("{path}/{child}")));
    }
    let verify = |chunk: &[(&String, &CachedDirectory)]| -> Result<(), String> {
        for &(path, directory) in chunk {
            verify_leaf_directory(workspace, path, directory)?;
        }
        Ok(())
    };
    if checks.len() < 128 {
        return verify(&checks);
    }
    // 宽目录最多八路核验，借用 cache；任何一路失败都先等在途句柄退出。
    std::thread::scope(|scope| {
        let handles: Vec<_> = checks.chunks(checks.len().div_ceil(8))
            .map(|chunk| scope.spawn(|| verify(chunk))).collect();
        for handle in handles {
            handle.join().map_err(|_| "叶子复核线程退出")??;
        }
        Ok(())
    })
}

fn verify_leaf_directory(workspace: &Path, path: &str, cached: &CachedDirectory) -> Result<(), String> {
    let absolute = workspace.join(path);
    let verify_binding = || {
        let metadata = fs::symlink_metadata(&absolute).map_err(|e| e.to_string())?;
        if !metadata.is_dir() || !metadata_matches(cached, &metadata) {
            return Err(format!("叶子子树目录已变化：{path}"));
        }
        Ok(())
    };
    if !cached.racy {
        return verify_binding();
    }
    if !cfg!(target_os = "macos") {
        return Err("叶子子树缓存处于 racy 窗口".into());
    }
    // 在专用 O_NOFOLLOW 句柄上重新读取全部直接子项。未知类型、特殊文件、仓库标记均不猜测。
    let expected_leaves = cached.leaves.as_ref().filter(|_| !cached.has_git).ok_or("特殊目录项需要重扫")?;
    let dir = Directory::open(&absolute).map_err(|e| e.to_string())?;
    let before = dir.file.metadata().map_err(|e| e.to_string())?;
    if !metadata_matches(cached, &before) { return Err(format!("叶子子树目录已替换：{path}")); }
    // dup 只推进本次专用句柄的偏移；保留原句柄至最终名字与身份复核完成。
    let stream = Directory { file: dir.file.try_clone().map_err(|e| e.to_string())? };
    let expected_count = expected_leaves.len() + cached.children.len();
    let entries = stream.into_entries(expected_count).map_err(|e| e.to_string())?;
    if entries.len() != expected_count {
        return Err(format!("目录项数量已变化：{path}"));
    }
    let mut leaves = Vec::new();
    let mut children = Vec::new();
    for (name, kind) in entries {
        match kind {
            libc::DT_DIR => children.push(name),
            libc::DT_REG | libc::DT_LNK => leaves.push(name),
            _ => return Err("未知目录项类型需要重扫".into()),
        }
    }
    if !same_names(children, &cached.children) || !same_names(leaves, expected_leaves) {
        return Err(format!("目录项名字或类型已变化：{path}"));
    }
    verify_binding()
}

fn same_names(mut live: Vec<String>, cached: &[String]) -> bool {
    if live == cached { return true; }
    live.sort_unstable();
    let mut expected: Vec<_> = cached.iter().collect();
    expected.sort_unstable();
    live.iter().eq(expected)
}

pub(crate) fn collect_leaves(
    directories: &BTreeMap<String, CachedDirectory>,
    roots: &[String],
) -> Result<Vec<String>, String> {
    if roots.is_empty() || roots.len() > 512 {
        return Err("叶子扫描根数量无效".into());
    }
    let workspace_dev = directories.get("").ok_or("叶子 cache 缺少 workspace 根")?.dev;
    let mut pending = Vec::new();
    for root in roots {
        if root.is_empty() || !valid_directory_path(root)
            || root.split('/').any(|part| part.eq_ignore_ascii_case(".git")) {
            return Err("叶子扫描根无效".into());
        }
        pending.push(root.clone());
    }
    let mut seen = HashSet::new();
    let mut leaves = Vec::new();
    let mut entries = 0usize;
    let mut bytes = 0usize;
    while let Some(path) = pending.pop() {
        if !seen.insert(path.clone()) {
            return Err("叶子扫描根重叠或 cache 重复".into());
        }
        let directory = directories.get(&path).ok_or("叶子扫描目录不在本次 cache 中")?;
        // 根文件系统的事件保证不能延伸到嵌套挂载；跨设备子树继续使用原枚举。
        if directory.dev != workspace_dev {
            return Err("跨设备子树需要重新枚举".into());
        }
        let names = directory.leaves.as_ref().filter(|_| !directory.has_git)
            .ok_or("仓库标记或特殊项需要 Git 精确枚举")?;
        for name in names.iter().chain(&directory.children) {
            let length = path.len() + 1 + name.len();
            bytes += length;
            entries += 1;
            if entries > 262_144 || bytes > 32 * 1024 * 1024 {
                return Err("叶子扫描超过预算".into());
            }
        }
        leaves.extend(names.iter().map(|name| format!("{path}/{name}")));
        pending.extend(directory.children.iter().map(|name| format!("{path}/{name}")));
    }
    leaves.sort();
    Ok(leaves)
}

pub(crate) fn metadata_matches(cached: &CachedDirectory, metadata: &std::fs::Metadata) -> bool {
    cached.dev == metadata.dev()
        && cached.ino == metadata.ino()
        && cached.mtime == metadata.mtime()
        && cached.mtime_nsec == metadata.mtime_nsec()
        && cached.ctime == metadata.ctime()
        && cached.ctime_nsec == metadata.ctime_nsec()
}

pub(crate) fn directory_is_racy(metadata: &std::fs::Metadata, observed_at: SystemTime) -> bool {
    if metadata.mtime_nsec() == 0 || metadata.ctime_nsec() == 0 {
        return true;
    }
    let Some(observed_at) = observed_at.duration_since(UNIX_EPOCH).ok() else {
        return true;
    };
    let observed_at = observed_at.as_nanos();
    [
        timestamp_nanos(metadata.mtime(), metadata.mtime_nsec()),
        timestamp_nanos(metadata.ctime(), metadata.ctime_nsec()),
    ]
    .into_iter()
    .any(|stamp| match stamp {
        Some(stamp) => stamp > observed_at || observed_at - stamp < RACY_DIRECTORY_WINDOW_NS,
        None => true,
    })
}

fn timestamp_nanos(seconds: i64, nanos: i64) -> Option<u128> {
    if seconds < 0 || !(0..1_000_000_000).contains(&nanos) {
        return None;
    }
    Some(seconds as u128 * 1_000_000_000 + nanos as u128)
}

pub(crate) fn load_cache(path: &Path, root: &Directory, workspace: &Path) -> Option<DirectoryCache> {
    let cache: DirectoryCache = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let root_metadata = root.file.metadata().ok()?;
    if cache.schema_version != CACHE_SCHEMA_VERSION
        || cache.workspace_root != workspace.to_string_lossy()
        || cache.workspace_dev != root_metadata.dev()
        || cache.workspace_ino != root_metadata.ino()
        || !cache.directories.contains_key("")
        || !cache.directories.iter().all(|(path, directory)| {
            valid_directory_path(path) && valid_children(&directory.children)
                && directory.leaves.as_ref().is_none_or(|leaves| {
                    let children: HashSet<_> = directory.children.iter().collect();
                    valid_children(leaves)
                        && leaves.iter().all(|name| !name.eq_ignore_ascii_case(".git") && !children.contains(name))
                })
        })
    {
        return None;
    }
    Some(cache)
}

fn valid_directory_path(path: &str) -> bool {
    path.is_empty()
        || path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != ".." && part != ".git")
}

fn valid_child_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && name != ".git" && !name.contains('/') && !name.contains('\0')
}

fn valid_children(children: &[String]) -> bool {
    let mut seen = HashSet::with_capacity(children.len());
    children
        .iter()
        .all(|name| valid_child_name(name) && seen.insert(name))
}

pub(crate) fn write_cache(
    path: &Path,
    workspace: &Path,
    root: &Directory,
    directories: BTreeMap<String, CachedDirectory>,
) -> std::io::Result<()> {
    if let Ok(metadata) = fs::symlink_metadata(path) {
        if metadata.file_type().is_symlink() {
            return Err(std::io::Error::other("目录扫描 cachePath 不能是符号链接"));
        }
    }
    let metadata = root.file.metadata()?;
    let cache = DirectoryCache {
        schema_version: CACHE_SCHEMA_VERSION,
        workspace_root: workspace.to_string_lossy().into_owned(),
        workspace_dev: metadata.dev(),
        workspace_ino: metadata.ino(),
        directories,
    };
    let temporary = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        NEXT_CACHE_WRITE.fetch_add(1, Ordering::Relaxed),
    ));
    fs::write(
        &temporary,
        serde_json::to_vec(&cache).map_err(std::io::Error::other)?,
    )?;
    fs::rename(temporary, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn verified_cache(root: &Path) -> DirectoryCache {
        let mut response = Response {
            ok: true,
            directories: 0,
            repositories: Vec::new(),
        };
        let mut state = ScanState {
            previous: None,
            next: BTreeMap::new(),
            reused_directories: 0,
        };
        scan(
            &Directory::open(root).unwrap(),
            "",
            0,
            &mut response,
            &mut state,
        )
        .unwrap();
        for directory in state.next.values_mut() {
            directory.racy = false;
        }
        let metadata = fs::metadata(root).unwrap();
        DirectoryCache {
            schema_version: CACHE_SCHEMA_VERSION,
            workspace_root: root.to_string_lossy().into_owned(),
            workspace_dev: metadata.dev(),
            workspace_ino: metadata.ino(),
            directories: state.next,
        }
    }

    #[test]
    fn verify_leaf_subtree_rejects_untracked_changes_before_events_arrive() {
        // 复现「写入后立即扫描、但事件尚未送达」：cache 仍是旧的，必须被复核拦住。
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("deps/a/deep")).unwrap();
        fs::write(root.join("deps/a/deep/one"), "1").unwrap();
        let cache = verified_cache(&root);
        let roots = vec!["deps".to_string()];
        // 无变化时复核通过。
        verify_leaf_subtree(&root, &cache.directories, &roots).unwrap();

        // 新增叶子：deps/a/deep 的 mtime/ctime 变化，复核必须失败。
        fs::write(root.join("deps/a/deep/two"), "2").unwrap();
        assert!(
            verify_leaf_subtree(&root, &cache.directories, &roots).is_err(),
            "新增文件后不应复用旧 cache"
        );

        // 同步 cache 后重新通过。
        let refreshed = verified_cache(&root);
        verify_leaf_subtree(&root, &refreshed.directories, &roots).unwrap();

        // 删除叶子同样必须失败。
        fs::remove_file(root.join("deps/a/deep/two")).unwrap();
        assert!(
            verify_leaf_subtree(&root, &refreshed.directories, &roots).is_err(),
            "删除文件后不应复用旧 cache"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn verify_leaf_subtree_checks_racy_names_types_and_missing_directories() {
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("deps/a")).unwrap();
        fs::write(root.join("deps/a/one"), "1").unwrap();
        let mut cache = verified_cache(&root);
        let roots = vec!["deps".to_string()];

        // APFS 上实际读取名字与类型；模拟 inode/时间戳匹配但缓存漏记、错记的情况。
        cache.directories.get_mut("deps/a").unwrap().racy = true;
        assert_eq!(verify_leaf_subtree(&root, &cache.directories, &roots).is_ok(), cfg!(target_os = "macos"));
        cache.directories.get_mut("deps/a").unwrap().leaves = Some(vec!["另一个名字".into()]);
        assert!(verify_leaf_subtree(&root, &cache.directories, &roots).is_err());
        let a = cache.directories.get_mut("deps/a").unwrap();
        a.leaves = Some(Vec::new());
        a.children.push("one".into());
        assert!(verify_leaf_directory(&root, "deps/a", a).is_err());
        cache = verified_cache(&root);

        // 目录被移走后复核失败（不能凭旧 inode 认为子树仍在）。
        fs::rename(root.join("deps/a"), root.join("deps/b")).unwrap();
        assert!(verify_leaf_subtree(&root, &cache.directories, &roots).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn scans_ignored_directories_and_markers_without_following_symlinks() {
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("node_modules/pkg/.git/objects")).unwrap();
        fs::create_dir_all(root.join("broken/.git")).unwrap();
        fs::write(root.join("node_modules/.gitignore"), "*").unwrap();
        symlink(root.join("node_modules"), root.join("link")).unwrap();
        let mut response = Response {
            ok: true,
            directories: 0,
            repositories: Vec::new(),
        };
        let mut state = ScanState {
            previous: None,
            next: BTreeMap::new(),
            reused_directories: 0,
        };
        scan(
            &Directory::open(&root).unwrap(),
            "",
            0,
            &mut response,
            &mut state,
        )
        .unwrap();
        response.repositories.sort_by(|a, b| a.path.cmp(&b.path));
        assert_eq!(response.directories, 4);
        assert_eq!(
            response
                .repositories
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            ["broken", "node_modules/pkg"]
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn scans_wide_tree_with_parallel_workers_and_keeps_complete_cache() {
        let root = crate::tests::fixture();
        for index in 0..48 {
            fs::create_dir_all(root.join(format!("repo-{index}/.git"))).unwrap();
        }
        let mut response = Response {
            ok: true,
            directories: 0,
            repositories: Vec::new(),
        };
        let mut state = ScanState {
            previous: None,
            next: BTreeMap::new(),
            reused_directories: 0,
        };
        scan(
            &Directory::open(&root).unwrap(),
            "",
            0,
            &mut response,
            &mut state,
        )
        .unwrap();
        assert_eq!(response.directories, 49);
        assert_eq!(response.repositories.len(), 48);
        assert_eq!(state.next.len(), 49);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn changed_scan_reenumerates_only_event_ancestors_and_reuses_siblings() {
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("repo/old/.git")).unwrap();
        fs::create_dir_all(root.join("other/deep")).unwrap();
        let cache = verified_cache(&root);
        fs::create_dir_all(root.join("repo/new/.git")).unwrap();
        let changed = HashSet::from([String::from("repo")]);
        let (response, next, removed, reused) = scan_changed(
            &Directory::open(&root).unwrap(),
            &changed,
            &cache.directories,
            false,
            false,
        )
        .unwrap();
        assert!(
            response
                .repositories
                .iter()
                .any(|repository| repository.path == "repo/new")
        );
        assert!(next.contains_key("repo"));
        assert!(!next.contains_key("other/deep"));
        assert!(removed.is_empty());
        assert_eq!(response.directories, 3);
        assert_eq!(reused, 2);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn file_events_reuse_verified_racy_siblings_but_detect_binding_and_deep_changes() {
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("deps/a/deep")).unwrap();
        fs::create_dir_all(root.join("other/deep")).unwrap();
        let mut cache = verified_cache(&root);
        for directory in cache.directories.values_mut() { directory.racy = true; }
        let opened = Directory::open(&root).unwrap();
        fs::write(root.join("new.txt"), "new").unwrap();
        let changed = HashSet::from([String::new()]);
        let (response, next, _, reused) = scan_changed(&opened, &changed, &cache.directories, true, false).unwrap();
        assert_eq!(response.directories, 1);
        assert_eq!(reused, 2);
        assert_eq!(next.len(), 1);
        assert!(next[""].leaves.as_ref().unwrap().contains(&"new.txt".into()));
        let (conservative, _, _, _) = scan_changed(&opened, &changed, &cache.directories, false, false).unwrap();
        assert!(conservative.directories > 1);
        // 完整监听覆盖下，近期兄弟子树不再枚举。
        let (trusted, _, _, trusted_reused) = scan_changed(&opened, &changed, &cache.directories, false, true).unwrap();
        assert_eq!(trusted.directories, 1);
        assert_eq!(trusted_reused, 2);
        cache.directories.extend(next);
        // 同批次深层文件新增必须重读实际父目录；其他近期子树仍可复用。
        fs::write(root.join("deps/a/deep/new"), "new").unwrap();
        let deep = HashSet::from([String::new(), "deps/a/deep".into()]);
        let (_, next, _, _) = scan_changed(&opened, &deep, &cache.directories, true, false).unwrap();
        assert!(next.contains_key("deps/a/deep"));
        assert!(!next.contains_key("other"));
        cache.directories.extend(next);
        assert_eq!(collect_leaves(&cache.directories, &["deps".into()]).unwrap(), ["deps/a/deep/new"]);
        // 即使调用方只传父目录变化，子目录绑定替换也不能沿用旧子树。
        fs::rename(root.join("deps"), root.join("old-deps")).unwrap();
        fs::create_dir_all(root.join("deps/replacement/.git")).unwrap();
        let (response, next, _, _) = scan_changed(&opened, &changed, &cache.directories, true, false).unwrap();
        assert!(response.repositories.iter().any(|repository| repository.path == "deps/replacement"));
        assert!(next.contains_key("deps"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn changed_scan_detects_deleted_directory_in_event_parent() {
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("repo/old/.git")).unwrap();
        let cache = verified_cache(&root);
        fs::remove_dir_all(root.join("repo/old")).unwrap();
        let changed = HashSet::from([String::from("repo")]);
        let (response, next, removed, _) = scan_changed(
            &Directory::open(&root).unwrap(),
            &changed,
            &cache.directories,
            false,
            false,
        )
        .unwrap();
        assert!(
            !response
                .repositories
                .iter()
                .any(|repository| repository.path == "repo/old")
        );
        assert!(!next.contains_key("repo/old"));
        assert_eq!(removed, HashSet::from([String::from("repo/old")]));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reuses_verified_directories_and_falls_back_when_structure_changes() {
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("repo/nested")).unwrap();
        fs::write(root.join("keep.txt"), "keep").unwrap();
        let cache = verified_cache(&root);

        let mut response = Response {
            ok: true,
            directories: 0,
            repositories: Vec::new(),
        };
        let mut state = ScanState {
            previous: Some(&cache.directories),
            next: BTreeMap::new(),
            reused_directories: 0,
        };
        scan(
            &Directory::open(&root).unwrap(),
            "",
            0,
            &mut response,
            &mut state,
        )
        .unwrap();
        assert_eq!(response.directories, 3);
        assert_eq!(state.reused_directories, 3);

        fs::create_dir(root.join("repo/nested/.git")).unwrap();
        let mut response = Response {
            ok: true,
            directories: 0,
            repositories: Vec::new(),
        };
        let mut state = ScanState {
            previous: Some(&cache.directories),
            next: BTreeMap::new(),
            reused_directories: 0,
        };
        scan(
            &Directory::open(&root).unwrap(),
            "",
            0,
            &mut response,
            &mut state,
        )
        .unwrap();
        assert_eq!(
            response
                .repositories
                .iter()
                .map(|item| item.path.as_str())
                .collect::<Vec<_>>(),
            ["repo/nested"]
        );
        assert_eq!(state.reused_directories, 2);

        fs::remove_dir_all(root.join("repo/nested")).unwrap();
        let mut response = Response {
            ok: true,
            directories: 0,
            repositories: Vec::new(),
        };
        let mut state = ScanState {
            previous: Some(&cache.directories),
            next: BTreeMap::new(),
            reused_directories: 0,
        };
        scan(
            &Directory::open(&root).unwrap(),
            "",
            0,
            &mut response,
            &mut state,
        )
        .unwrap();
        assert_eq!(response.directories, 2);
        assert_eq!(state.reused_directories, 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn racy_cache_entry_is_always_rescanned() {
        let root = crate::tests::fixture();
        fs::create_dir(root.join("child")).unwrap();
        let mut cache = verified_cache(&root);
        for directory in cache.directories.values_mut() {
            directory.racy = true;
        }
        let mut response = Response {
            ok: true,
            directories: 0,
            repositories: Vec::new(),
        };
        let mut state = ScanState {
            previous: Some(&cache.directories),
            next: BTreeMap::new(),
            reused_directories: 0,
        };
        scan(
            &Directory::open(&root).unwrap(),
            "",
            0,
            &mut response,
            &mut state,
        )
        .unwrap();
        assert_eq!(state.reused_directories, 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cache_racy_window_uses_observation_time_not_completion_time() {
        let root = crate::tests::fixture();
        let observed_at = SystemTime::now();
        let metadata = fs::metadata(&root).unwrap();
        let cached = cached_directory(&metadata, false, Vec::new(), Some(Vec::new()), observed_at);
        assert!(cached.racy);
        // 模拟完成扫描已越过窗口，原记录仍不能随时间推移自动取得复用资格。
        let after_window = observed_at + std::time::Duration::from_secs(3);
        let later = cached_directory(&metadata, false, Vec::new(), Some(Vec::new()), after_window);
        if metadata.mtime_nsec() != 0 && metadata.ctime_nsec() != 0 {
            assert!(!later.racy);
        }
        assert!(cached.racy);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_stale_or_corrupt_directory_cache() {
        let root = crate::tests::fixture();
        fs::create_dir(root.join("child")).unwrap();
        let mut response = Response {
            ok: true,
            directories: 0,
            repositories: Vec::new(),
        };
        let mut state = ScanState {
            previous: None,
            next: BTreeMap::new(),
            reused_directories: 0,
        };
        scan(
            &Directory::open(&root).unwrap(),
            "",
            0,
            &mut response,
            &mut state,
        )
        .unwrap();
        let cache_path = root.join("cache.json");
        write_cache(
            &cache_path,
            &root,
            &Directory::open(&root).unwrap(),
            state.next,
        )
        .unwrap();
        let opened = Directory::open(&root).unwrap();
        assert!(load_cache(&cache_path, &opened, &root).is_some());
        let original = fs::read(&cache_path).unwrap();
        // 旧 schema 缺少叶子清单，不能把它解释成空目录；损坏叶子名也不得复用。
        for leaves in [serde_json::json!(["../escape"]), serde_json::json!(["same", "same"]), serde_json::json!(["child"])] {
            let mut corrupt: serde_json::Value = serde_json::from_slice(&original).unwrap();
            corrupt["directories"][""]["leaves"] = leaves;
            fs::write(&cache_path, serde_json::to_vec(&corrupt).unwrap()).unwrap();
            assert!(load_cache(&cache_path, &opened, &root).is_none());
        }
        let mut old: serde_json::Value = serde_json::from_slice(&original).unwrap();
        old["schemaVersion"] = serde_json::json!(2);
        fs::write(&cache_path, serde_json::to_vec(&old).unwrap()).unwrap();
        assert!(load_cache(&cache_path, &opened, &root).is_none());
        fs::write(&cache_path, original).unwrap();

        let other = crate::tests::fixture();
        assert!(load_cache(&cache_path, &Directory::open(&other).unwrap(), &other).is_none());

        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(&cache_path).unwrap()).unwrap();
        value["directories"][""]["children"] = serde_json::json!(["child", "child"]);
        fs::write(&cache_path, serde_json::to_vec(&value).unwrap()).unwrap();
        assert!(load_cache(&cache_path, &opened, &root).is_none());

        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(other).unwrap();
    }

    #[test]
    fn cached_leaves_follow_deep_changes_and_preserve_symlinks() {
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("deps/a/deep")).unwrap();
        fs::write(root.join("deps/a/deep/old"), "x").unwrap();
        symlink("/outside", root.join("deps/link")).unwrap();
        let mut cache = verified_cache(&root);
        let roots = vec![String::from("deps")];
        assert_eq!(collect_leaves(&cache.directories, &roots).unwrap(), ["deps/a/deep/old", "deps/link"]);
        fs::remove_file(root.join("deps/a/deep/old")).unwrap();
        fs::write(root.join("deps/a/deep/新\n文件"), "x").unwrap();
        let (_, next, removed, _) = scan_changed(
            &Directory::open(&root).unwrap(),
            &HashSet::from([String::from("deps/a/deep")]),
            &cache.directories,
            false,
            false,
        ).unwrap();
        assert!(removed.is_empty());
        cache.directories.extend(next);
        assert_eq!(collect_leaves(&cache.directories, &roots).unwrap(), ["deps/a/deep/新\n文件", "deps/link"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn leaf_cache_rejects_incomplete_special_and_overlapping_subtrees() {
        let root = crate::tests::fixture();
        fs::create_dir_all(root.join("deps/a")).unwrap();
        fs::write(root.join("deps/a/file"), "x").unwrap();
        let mut cache = verified_cache(&root);
        assert!(collect_leaves(&cache.directories, &["deps".into(), "deps/a".into()]).is_err());
        assert!(collect_leaves(&cache.directories, &["../deps".into()]).is_err());
        let device = cache.directories["deps/a"].dev;
        cache.directories.get_mut("deps/a").unwrap().dev = device.wrapping_add(1);
        assert!(collect_leaves(&cache.directories, &["deps".into()]).is_err());
        cache.directories.get_mut("deps/a").unwrap().dev = device;
        cache.directories.get_mut("deps/a").unwrap().leaves = None;
        assert!(collect_leaves(&cache.directories, &["deps".into()]).is_err());
        cache.directories.remove("deps/a");
        assert!(collect_leaves(&cache.directories, &["deps".into()]).is_err());
        fs::write(root.join("deps/a/.git"), "invalid").unwrap();
        assert!(collect_leaves(&verified_cache(&root).directories, &["deps".into()]).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_replaced_directory_binding() {
        let root = crate::tests::fixture();
        fs::create_dir(root.join("child")).unwrap();
        let parent = Directory::open(&root).unwrap();
        let child = parent.open_child(OsStr::new("child")).unwrap();
        fs::rename(root.join("child"), root.join("old")).unwrap();
        fs::create_dir(root.join("child")).unwrap();
        assert!(parent.assert_child(OsStr::new("child"), &child).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
