# pi-undo

**Persistent workspace undo and redo for [Pi](https://github.com/badlogic/pi-mono).**

Each completed agent run creates a checkpoint that captures both the Pi session boundary and a content-addressed workspace snapshot. `/undo` moves Pi's session tree to a prior run and restores the matching workspace. `/redo` reverses the undo with a safety snapshot taken before the operation. The system is crash-safe: an interrupted restore is rolled forward or back on next startup using durable journals, write-ahead logging, and quarantine artifacts.

## Features

- **Persistent undo / redo** across Pi restarts. History is stored per-session and survives crashes.
- **Diff viewer** — `/diff` and `/diff N` show before-and-after file changes with colored, scrollable output in TUI mode and a summary in non-TUI modes.
- **Session + workspace** — Pi's session tree and workspace files are restored together as a unit.
- **Safety snapshots** — `undo` captures the current workspace as a redo safety snapshot; `tree navigation` records a rescue snapshot before switching branches.
- **Deferred prompts** — text, images, `@file` references, and paste content entered during an undo/redo are queued and processed in FIFO order once the operation completes. Prompts are never lost.
- **Crash recovery** — a write-ahead log (WAL), mutation journal, and quarantine artifacts allow in-progress operations to be rolled forward or back on restart.
- **External concurrency detection** — file fingerprint and inode checks detect external modification. Conflicting changes are never silently overwritten; the system fails closed or enters `recovery required`.
- **后台持久化故障即时锁定** — durable pack finalization 失败会立即进入 `recovery_required`，不会等到下次启动才暴露问题。
- **Pi 1.3 生命周期兼容** — `before_agent_start` 会忽略 `pi.sendMessage(..., { triggerTurn: true })` 产生的 custom run，避免把没有用户输入边界的内部任务误记为可撤回 run。
- **No Git workflow** — snapshots use a private object database. No `git commit`, `git stash`, `git reset`, branches, or forges are required.
- **嵌套仓库**：默认 Git 后端将仓库与已初始化子模块分别处理。可选文件后端只使用一个工作区根。两者都不修改真实的 `.git` 元数据。
- **Performance** — batch WAL operations (up to 1,024 files per batch), scoped safety snapshots, prebuilt durable transaction packs, native Rust no-clobber file helper (macOS/Linux, arm64/x64), indexed WAL record and conflict lookups, and parallel manifest blob reads keep restore fast at scale. Unsupported platforms and failed integrity checks automatically use the TypeScript fallback.

## Requirements

- Pi `1.2.0` 或更高版本（已在 1.2.0、1.3.0 和 1.4.0 上验证，见 [Pi 1.4.0 兼容验证记录](docs/pi-1.4.0-validation.md)）。`1.1.x` 及更早版本不再受支持，也不在 CI 中测试：早期版本的扩展生命周期行为不同（例如 `before_agent_start` 的触发范围与会话 busy 语义），不保证撤回语义正确。历史验证记录见 [Pi 0.86.1 撤回修复与验证记录](docs/pi-0.86.1-validation.md)。
- Node.js `22.19.0` or later.
- 默认 `git` 后端需要在 `PATH` 中找到 Git；可选 `files` 后端不需要 Git。

### 不使用 Git 的文件快照

在工作区里**新开一个 Pi 会话**：

```bash
PI_UNDO_SNAPSHOT_BACKEND=files pi
```

`files` 把普通文件和符号链接保存为 SHA-256 内容寻址对象，不调用 `git`，不依赖 Git 根，也不要求 Btrfs、APFS 快照或管理员权限。它不是整卷回滚：撤销、重做和崩溃恢复继续使用原有的逐文件校验、工作区锁和持久化事务。在 macOS 上覆盖 100 个已有文件的完整周期对照见[文件后端实测](docs/native-performance.md#macos文件后端与-git-后端完整周期对照)。

- **范围**：工作区是一棵目录树；嵌套仓库和已检出的子模块目录按普通目录处理。永不遍历或修改名为 `.git` 的路径，不跟随工作区符号链接。空目录不单独记录。
- **忽略规则**：只读工作区内各层的普通 UTF-8 `.gitignore` 文件，规则区分大小写，支持否定规则。不查 Git 索引，因此被规则匹配的已跟踪文件也排除；反过来，**只靠全局 Git 配置或 `.git/info/exclude` 排除的文件可能会被快照**。有此类敏感文件时，先补上工作区规则或继续用 Git 后端。
- **忽略目录**：只记录遇到的目录边界，不读取其中的内容。规则改变时可以撤回规则本身，但不会据此接管、覆盖或删除该轮任一侧排除的子树；要求整树一致而无法安全证明时拒绝恢复。
- **存储与权限**：文件对象与清单位于 `<sessionDir>/.pi-undo/files-v1/`，同一工作区内按内容去重。完整捕获会读取所有可见文件；如果项目包含大量未忽略的大文件，应按实际工作负载比较两种后端。普通文件单个上限 256 MiB，不支持的特殊文件或 POSIX 特殊权限位会使捕获失败，不会静默漏记。POSIX 普通 rwx 位会保留，不把 `0600` 放宽到 `0644`；不备份所有者、ACL 或扩展属性。
- **历史兼容**：后端按会话固定。重开已有文件会话无需再设变量；老的 Git 会话不迁移、不改写。要恢复老会话，取消该变量或指定 `PI_UNDO_SNAPSHOT_BACKEND=git`。两种后端共用事务目录，遇到另一后端尚未完成的事务，请在原会话运行 `/undo-recover`。

### 父目录和子目录分别运行 Pi

**文件撤销按独立工作区目录划界，不按 Git 仓库或工具名称划界。** 例如在 `project/` 和 `project/sub/` 分别启动启用本版扩展的 Pi：父会话改 `project/A`，子会话改 `project/sub/B`。即使子会话的写入发生在父会话输入和结算之间，父 `/undo` 也只撤 A，父 `/redo` 只重做 A；B 和子会话的历史均不动。子目录不需要是 Git 仓库，两端也不必使用同一种后端。

- **启用和持久性**：两端升级并重启 Pi，使用同一个 Pi 配置目录即可；不需要改 `.gitignore`，父子谁先启动都可以。子工作区的规范路径登记在 `<Pi 配置目录>/pi-undo-workspaces-v1/`，它与快照存储都必须在工作区外。**关闭子会话不交还目录**，否则父会话重启后的旧历史可能重新覆盖 B。请把登记数据和会话快照一起保留，不要删除登记来强制撤回。
- **边界的含义**：登记后，整个 `sub/` 及可能替换它的祖先目录都不再由父会话撤销。父工具仍可写入 `sub/`，但这些路径不会计入新的父检查点；请在子会话中发起需要独立撤销的修改。这不是工具沙箱、逐行合并或逐进程写入溯源，也不保证父快照不读取子目录。未在子目录独立启动 Pi 时，原来的撤销范围不变；`pi-subagents` 的托管子进程不是这里的独立会话。
- **旧历史**：旧检查点格式不迁移。如果旧父检查点涉及后来独立的子目录，`/undo` 和 `/redo` 返回 `nested_workspace_conflict`，不改文件、不移动会话，也不假装完成部分撤销。原生 `/tree` 只对仍归父工作区的路径规划恢复。若已有未完成的旧事务涉及子目录，会保留现场和恢复材料，不自动拆分或重放；建议在开启独立子会话前先处理已有的恢复提示。

### Native Rust Acceleration

pi-undo includes a cross-platform native Rust helper (`pi-undo-fs`) to accelerate filesystem operations. The published package contains these six precompiled binaries:

| Platform | Architecture | Binary |
|---|---|---|
| macOS | arm64 | `pi-undo-fs-darwin-arm64` |
| macOS | x64 | `pi-undo-fs-darwin-x64` |
| Linux | arm64 | `pi-undo-fs-linux-arm64` |
| Linux | x64 | `pi-undo-fs-linux-x64` |
| Windows | arm64 | `pi-undo-fs-win32-arm64.exe` |
| Windows | x64 | `pi-undo-fs-win32-x64.exe` |

The extension automatically selects the correct binary for the current runtime, so users do not need to install Rust or choose a platform manually. Windows binaries use the `.exe` suffix. On platforms without a precompiled binary, the extension automatically falls back to the TypeScript implementation with the same functionality.

## Installation

### Install from npm (Recommended)

All supported platforms use the same installation command. The npm package includes precompiled arm64 and x64 Rust helpers for macOS, Linux, and Windows, and the extension selects the correct version at startup:

```bash
pi install npm:@davideasden/pi-undo
```

Restart Pi to load the extension. Users do not need to install Rust or select and install a platform-specific package.

### Install from Local Source

```bash
pi install /path/to/pi-undo
```

### Load Directly for Development

```bash
pi -e /absolute/path/to/pi-undo/extensions/pi-undo.ts
```

> **Note:** `pi install` copies the entire package, including the precompiled binaries under `native/bin/`, into Pi's extension directory. To include a newly compiled native binary in a source installation, run `npm run build:native` before `pi install`.

## Usage

Work with Pi normally. `pi-undo` automatically records a boundary after each completed agent run.

### Recovery

If an operation fails mid-flight (for example, the process is killed while files are being restored), pi-undo locks undo history and reports `recovery_required`. Run:

```text
/undo-recover
```

运行一次即可在当前窗口重新核验事务并重建 undo/redo 历史，不需要寻找或重启旧会话。对于同一工作区内其他会话遗留的事务，显式恢复会：

- 已无文件清理义务的事务：保留当前文件状态，将完整事务和可读取的原 session 备份到 `<sessionDir>/.pi-undo/recovery-backup/` 后解除阻塞；不重放旧快照，也不清空当前会话历史。原 session 已删除时仍可隔离这类事务。
- 尚有文件操作的事务：核验原 session 的身份、分支和 cursor，再按 mutation 日志安全回滚或补完；不会把当前会话切换到原会话。
- 原 session 证据不可用、文件存在真实冲突或备份失败：保留日志及恢复材料，并显示具体原因和 `opId`，不会为了显示“恢复成功”而强行删除锁或覆盖文件。

普通启动仍采用保守恢复；跨会话接管和旧事务隔离只由显式 `/undo-recover` 触发。

如果提示 `session_leaf_mismatch`，表示旧事务记录的会话位置已经过时。此时再次显式运行 `/undo-recover` 会保留当前工作区文件，备份相关文件、原 session 和完整事务，将可核验的残留隔离文件移入备份，并建立新的撤回起点。旧 undo/redo 记录不再参与操作，但原始 session 不会被改写；之后产生的新记录可以正常撤回、重做。跨会话恢复也会持久记录原会话的历史边界，重新打开原会话不会接回旧记录。

保留现场的决定会先持久化：即使恢复中途被打断，重新加载也不会重新执行旧快照。备份、边界持久化或隔离文件核验失败时仍会保留恢复材料；修复磁盘空间、权限或并发写入问题后，可继续用 `/undo-recover` 重试。

如果提示中包含 `workspace_identity_changed`，说明当前 runtime 绑定的工作区 canonical root 已变化，本次输入会继续执行但不会被纳入撤回历史。先停止导致目录切换或替换的操作，再运行 `/undo-recover` 重新发现工作区；不要手动删除 `.pi-undo`。

如果提示包含 `mutation_conflict`，pi-undo 不会猜测应该回滚还是前进。先备份工作区和 session JSONL，停止编辑器、formatter、watcher 以及其他 Pi 实例，按提示中的 `opId` 检查事务；确认文件回到操作前或操作后的完整状态后，再运行 `/undo-recover`。

### Diff

```text
/diff
```

Shows files changed by the most recent completed run. In TUI mode, select a file to open a colored, scrollable before-and-after comparison. Binary files are listed without line-by-line diff.

Use a one-based position to inspect an earlier run (`1` is the most recent):

```text
/diff 3
```

Print, JSON, and RPC modes report a one-line file and line-count summary.

### Undo

```text
/undo
```

Returns to the previous completed run on the current branch. Before restoring, it captures the current workspace as a redo safety snapshot.

After a successful undo, text entered during the operation is replayed into the editor. RPC mode reports the refill request; print and JSON modes do not replay prompts.

撤回会等待当前轮次的输入快照和检查点完成，再选择撤回目标；Pi 已空闲但检查点仍在生成时，不会提前撤回上一轮。检查点生成失败会明确暂停历史。

刚提交输入、输入快照尚未完成时按 Esc，仍会保留这条输入的撤回边界。Esc 不等待扫描；随后 `/undo` 会等待后台检查点，只撤回这条输入并回填原文，即使没有工具调用或文件改动也可撤回。若后台快照失败，或未结算就退出后重启，历史会暂停，不会误撤上一轮。

### 取消与超时

执行较慢时，状态栏会显示当前阶段、经过的秒数和操作 ID。可以输入：

```text
/undo-cancel
```

此命令请求安全停止正在执行的撤回或重做。已开始的文件写入会先结束，未提交的事务随后按日志恢复。已经持久提交的操作会继续完成清理。取消或超时分别报告 `operation_cancelled`、`operation_timeout`；无法确认子进程停止或恢复一致性时，保留隔离并报告 `recovery_required`。

默认单次 Git 调用预算为 120 秒，每次撤回、捕获及恢复预算为 300 秒。可在启动 Pi 前用正整数毫秒调整：

```bash
export PI_UNDO_GIT_TIMEOUT_MS=180000
export PI_UNDO_OPERATION_TIMEOUT_MS=600000
```

补偿使用独立预算，避免继承前向操作的取消信号。磁盘 I/O 若无法中断，状态会保留到在途任务结束；超时不表示可以立即释放仍在写入的工作区锁。

长操作或失败会在 `<sessionDir>/.pi-undo/diagnostics/<sessionId>-latest.json` 保存最近一次诊断，包含操作 ID、阶段、耗时、Git 子命令名和退出结果，不包含提示词、文件内容、完整参数或子进程输出。重新运行 `/undo-recover`、切换会话或退出时，会先等待旧 runtime 的任务和后台持久化结束。

### Redo

```text
/redo
```

Restores the session and workspace captured immediately before the corresponding undo. The redo safety snapshot preserves edits made between the undo and the redo.

### Tree Navigation

Continue to use Pi's native command:

```text
/tree
```

Before Pi moves to another session-tree boundary, `pi-undo` validates the target and records a rescue snapshot. After navigation it restores the matching workspace.

While the agent is streaming, `/undo` and `/redo` request an abort and wait for idle. If the wait times out, no files are restored. Native `/tree` is cancelled while streaming and can be retried when idle.

The footer shows available history, for example:

```text
undo:2 redo:1
```

When crash recovery is pending, the footer shows:

```text
recovery_required
```

### Performance Notes

**Linux 共享盘：** 可以直接在 Parallels 的 `/media/psf` 下使用默认配置，不需要搬动项目或设置 `PI_UNDO_DISABLE_NATIVE=1`。工作区根位于 FUSE 时，每次完整枚举目录，不依赖宿主机是否投递 inotify 事件。覆盖已有普通文件时，若其父目录位于 FUSE，整批在写入前选择现有的 TypeScript 事务日志路径；元数据检查仍可使用原生 helper。见[共享盘实测](docs/native-performance.md#linux-共享盘)。

普通文件恢复在持有 workspace 独占锁时，先逐项核验 changedPaths 中的叶子文件；若与 checkpoint source 一致，就直接复用 manifest，避免额外 scoped capture 和全目录扫描。目录 scope、内容不匹配或 source 无法证明时仍走 scoped safety capture。成功路径保留 `restore-pre` 与 `restore-post` 两次 topology 检查，并继续执行 scope 内可见路径校验；锁内省略其后的重复 topology 扫描。native helper 仍不跟随符号链接地扫描 ignored 目录中的嵌套仓库；没有默认跳过 `node_modules`，也没有使用 TTL 缓存。

原生恢复可处理已有父目录中的普通文件删除、覆盖、创建及混合计划。`restore-files-v2` 覆盖子目录删除和混合 mutation；`restore-files-v3` 会把分散在大量父目录中的文件拆成多个批次，每批最多打开 128 个非根父目录句柄。旧 helper、缺少二进制、目录操作、类型替换及单条路径深度超过句柄预算时继续走 TypeScript 路径。durable pack、逐项内容校验、no-clobber 与恢复依据均保留。

本机 macOS arm64 的三次 undo 中位数：3,000 包／1 文件从 1,976 ms 降至 924 ms，10,000 包／1 文件从 5,857 ms 降至 2,755 ms；100 文件的子目录撤销从 517 ms 降至 180 ms，混合撤销从 711 ms 降至 186 ms。测量方法和限制见 [原生性能验证记录](docs/native-performance.md)。

可通过真实 Pi SDK（版本见 `package-lock.json`）和离线 faux provider 运行大型工作区基准；它覆盖 3,000／10,000 个依赖包、修改 1／100 个文件，每组撤回三次并验证重做：

```bash
PI_UNDO_LARGE_WORKSPACE=1 npx vitest run test/large-workspace.test.ts
```

基准分别记录从普通输入、从 `/undo` 命令输入开始，到文件已恢复和后台事务收尾的时间；同时输出扫描次数、进程峰值 RSS 和事件循环延迟。见 [macOS 完整撤销周期实测](docs/native-performance.md#macos-从输入到撤销完成)。常规测试使用调用次数与并发上限做回归断言，不依赖易受机器负载影响的墙钟阈值。

Real-world measurements from a 104-file undo operation before optimizations:

```text
ok files:104 total:8797ms apply:8591ms capture:89ms journal:64ms commit:27ms plan:11ms
```

After batch WAL, scoped safety snapshots, parallel restore I/O, batch file deletes, and prebuilt durable transaction packs:

```text
ok files:104 total:~1050ms apply:~850ms capture:~90ms journal:~65ms
```

After native Rust helper, durable pack caching, parallel durable finalization, batch validated blob reads, and indexed mutation/path lookups:

```text
ok files:104 total:~850ms apply:~650ms capture:~90ms journal:~65ms plan:~10ms
```

Performance gains come from:

- **Batch WAL durability** — write-once, fsync-once per batch of up to 1,024 entries instead of per-file.
- **Durable transaction packs** — source and target variants, fingerprints, modes, artifact names, and checksums are published and fsynced before native workspace mutation.
- **Prebuilt reverse/forward packs** — completed agent runs prepare both directions and pin their manifests outside the undo/redo command hot path.
- **Optional native helper** — verified regular-file batches use platform no-clobber primitives while retaining same-inode ownership artifacts; missing binaries or failed validation fall back before mutation.
- **Scoped safety snapshots** — only paths recorded in a checkpoint's `changedPaths` are snapshotted for undo/redo, not the entire workspace.
- **Parallel target I/O** — up to 32 target artifact files are written and synced concurrently.
- **Concurrent request preparation** — blob reads, live-state checks, and fingerprint computation run at 32-wide concurrency.
- **Batch file deletes** — delete operations share the same WAL batch and directory fsync merging.
- **Directory fsync merging** — barriers are applied once per unique directory per phase, not once per file.
- **Native Rust no-clobber helper** — packaged macOS arm64 binary uses platform renameat2 with EEXIST guard for regular-file batches; missing binaries or platform mismatch fall back to the TypeScript path before mutation.
- **Durable pack caching** — completed agent runs build and cache reverse/forward durable packs; the undo/redo hot path reuses the cached pack with manifest pin, avoiding redundant snapshot reads.
- **Indexed WAL record lookups** — mutation records are indexed by ordinal for O(1) direct access instead of linear scan.
- **Indexed path conflict resolution** — `exactExclusions` are stored as a Set for O(1) membership checks instead of O(n) `Array.includes`.
- **Private ODB compaction** — once 4,096 loose objects (or 256 MiB) have stayed above the threshold for 5 minutes, they are packed so `cat-file --batch-check` and blob reads use the pack index. Deferring avoids charging the repack (≈2.7 s for 20k objects) to the first undo after a large change; 10k-object `assertComplete` drops from ~331 ms to ~49 ms and 10k-blob reads from ~443–966 ms to ~158 ms once packed.
- **Indexed mutation path checks** — `MutationPathIndex` replaces the per-target-path `[...deletePaths, ...writePaths].some(...)` scan (10k × 10k ≈ 962 ms → < 1 ms).
- **Deduped batch blob reads** — object IDs are deduplicated with a `Set` instead of `Array.includes` (10k unique blobs ≈ 101 ms → 2.2 ms).
- **Shared, parallel parent validation** — native metadata inspect validates the deduplicated parent set once per request with 32-way concurrency (10k deep paths 111.7 ms → 71.0 ms).
- **常驻目录缓存**：使用 `--serve` 时可从磁盘 v2 缓存启动，当前服务空闲约 10 秒后退出。Linux FUSE 工作区不使用此缓存。
- **Racy-window baseline skip** — settled capture skips the guaranteed-failing `isBaselineFresh` probe within 2 s after a restore, removing ~227–240 ms from the settlement path.
- **Transferred pack payloads** — the restore path hands pack ownership of its freshly read blobs instead of copying them (64 MiB benchmark: +64.0 MiB → +0.01 MiB extra ArrayBuffers, +2.3 MiB RSS), and the pack checksum is computed during the write pass.

**大 ignored 目录的检查点**：上次完整枚举有至少 1,024 个忽略文件时，可批量扫描由 Git 确认整体忽略、且没有跟踪文件的顶层目录，并在同一 `RootDiscovery` 内复用已复核的目录项。每轮仍重新 `lstat` 并复核 `dev`/`ino`/`mtime`/`ctime`。首次捕获、局部快照或无法确认规则时仍使用原来的 Git 查询。是否走这条路径由运行时实测决定，不按平台写死：同是 Linux，本地 ext4 上 Git 精确查询约 25 ms（比分区快），Parallels FUSE 上却是 4,590 ms（比分区慢二十倍）。采样只在完整根上做，两类样本必须对应同一覆盖面。在 Parallels 共享盘的 3,000 包单文件修改用例中，检查点等待从 6.69 秒降到 3.30 秒；见[检查点实测](docs/native-performance.md#ignored-present-证明路径按实测成本选择)。
- **Batch validated manifest blob reads** — durable pack reads coalesce blob fetches into a single batch per manifest with combined Git validation.

## How It Works

Private state is stored alongside the Pi session:

```text
<sessionDir>/.pi-undo/
```

For every completed agent run, `pi-undo` captures:

1. A **session boundary** — the logical point in Pi's session tree.
2. A **workspace manifest** — a content-addressed snapshot of the workspace root(s).

默认后端用私有 Git 对象库和临时 index；文件后端直接读写私有文件对象。两者都不碰仓库的正常历史、`HEAD`、reflog 或 stash。

The restore flow is:

1. Validate current session, workspace topology, and target manifest.
2. Establish mutation authority before changing files: either durable JSON `INTENT` records on the TypeScript path or a complete fsynced transaction pack on the native path.
3. Capture a safety snapshot when content differs from the preverified checkpoint source; otherwise reuse the pinned checkpoint manifest.
4. Move the Pi session cursor to the target boundary.
5. Restore workspace paths with fingerprint and inode checks and no-clobber installation.
6. Verify the resulting session and workspace before committing the journal (`TARGET_VERIFIED` → `CLEANED`).

### Mutation Journal (WAL)

Each file change is tracked through a six-state hash chain:

```
INTENT → SOURCE_QUARANTINED → SOURCE_VERIFIED → TARGET_INSTALLED → TARGET_VERIFIED → CLEANED
```

- **INTENT** — durable intent recorded before any mutation.
- **SOURCE_QUARANTINED** — original file hard-linked to a random artifact name.
- **SOURCE_VERIFIED** — original removed, artifact content verified.
- **TARGET_INSTALLED** — new file hard-linked into place (no-clobber).
- **TARGET_VERIFIED** — workspace confirmed matching target state.
- **CLEANED** — source and target artifacts removed.

Batch operations (`beginMany`, `advanceBatch`) maintain the same per-file six-state contract while reducing physical fsync calls by grouping entries. On the native path, the transaction pack is the pre-mutation `INTENT` authority; finalization or startup recovery materializes the same six per-file states into the append-only WAL before cleanup.

Every WAL record is checksum-linked to its predecessor. The journal is append-only and never mutated in place. Native finalization advances through `TARGET_VERIFIED`, fsyncs the installed inode while its ownership marker is still present, then removes exact artifacts and appends `CLEANED`.

### Quarantine and External Concurrency

Ordinary files and symlinks are restored through same-directory, same-filesystem artifacts:

- **Source capture**: `link(original, sourceArtifact)` — fails with `EEXIST` if artifact already exists.
- **Target installation**: `link(targetArtifact, original)` — fails with `EEXIST` if original was externally recreated.
- **Fingerprint + inode**: before each state transition, both content fingerprint and `(dev, ino)` identity are verified. A matching fingerprint with a different inode is treated as external replacement and triggers a safe fail-closed state.
- **Artifact cleanup**: only artifacts registered in the journal with matching paths, names, fingerprints, and ownership are removed. Unclaimed files are never deleted.
- **Rollback**: from any state, `restoreMutation` converges to the pre-operation state. If a previous target was externally replaced with identical content but a different inode, the external file is preserved and the journal remains active.

## Safety and Recovery

- Pi `HEAD`, index, refs, reflog, stash, config, and other repository metadata are never modified.
- 默认 Git 后端按独立根恢复嵌套仓库和子模块，文件后端按工作区相对路径恢复；都不创建或删除真实的 `.git` 目录。
- If the process stops during a restore, startup recovery reads the transaction journal:
  - **Without a trusted cursor marker**: restores the rollback manifest and marks the transaction aborted.
  - **With a trusted cursor marker**: completes cursor durability and commits the transaction.
  - **On conflict** (identity, leaf, manifest, cursor, or workspace mismatch): enters `recovery required` and blocks further history mutation.

When `recovery_required` appears, first back up the workspace and Pi session JSONL. Transaction diagnostics are stored in:

```text
<sessionDir>/.pi-undo/transactions/
```

A transaction directory may contain `descriptor.json`, `restore-plan.json`, `state.json`, `mutations.jsonl`, `durable-pack-v1.bin`, and a native helper request. Do not delete `.pi-undo` without a backup: unresolved packs or quarantine artifacts may be the only surviving copy of a file version.

### Troubleshooting `recovery_required`

先运行 `/undo-recover`。它会等待旧 runtime 安全结束，在 workspace 独占锁内处理可恢复的遗留事务，并重新建立当前 runtime。若仍报告真实冲突，再停止可能写入同一工作区的其他 Pi 实例、编辑器、formatter 和 watcher，保留诊断及恢复材料。不要直接删除 `.pi-undo`：这既不能清除现有内存锁，也可能丢失唯一的文件恢复副本。

If the footer includes an `opId`, locate that exact transaction first. Recovery data is stored under the session directory for each workspace. Inspecting `.pi-undo` for a different workspace can therefore produce a misleading result that no pending journal exists:

```bash
OP_ID="op-..."; TX="$(find "${PI_AGENT_DIR:-$HOME/.pi/agent}/sessions" -type d -path "*/.pi-undo/transactions/$OP_ID" -print -quit)"; test -n "$TX" && printf 'transaction=%s\n' "$TX"
```

Back up the workspace before continuing. Inspect the transaction phase and descriptor without editing them:

```bash
jq '{opId,phase,revision,observedLogicalLeaf}' "$TX/state.json"
jq '{action,fromLogicalLeaf,toLogicalLeaf,workspaceIdentity,sessionIdentity,scopeCount:(.scopePaths | length)}' "$TX/descriptor.json"
```

List every non-terminal transaction under the same `.pi-undo` root. This command is intentionally kept on one line because trailing whitespace after a continuation backslash can break `find -exec` when a multiline command is pasted:

```bash
ROOT="$(dirname "$(dirname "$TX")")"; find "$ROOT/transactions" -name state.json -type f -exec jq -r 'select(.phase != "COMMITTED" and .phase != "ABORTED") | "\(.opId) \(.phase)"' {} +
```

If `mutations.jsonl` exists, summarize the final state of each mutation ordinal and list mutations that have not been cleaned:

```bash
jq -s 'group_by(.ordinal) | map(.[-1]) | group_by(.state) | map({state: .[0].state, count: length})' "$TX/mutations.jsonl"
jq -s 'group_by(.ordinal) | map(.[-1]) | map(select(.state != "CLEANED")) | .[] | {ordinal,path,kind,state}' "$TX/mutations.jsonl"
```

- 有非 `CLEANED` 记录时，仍有文件恢复义务；不要手工删除或移动事务。`/undo-recover` 会根据可信的原会话证据尝试恢复，遇到冲突会保留所有版本。
- 第二条命令没有输出并不一定代表安全：native durable pack 可能尚未物化为 WAL。显式恢复会核验 pack 和 WAL 的完整对应关系，并检查隔离 artifact 是否已清理。
- 对于确认无文件义务的旧会话事务，`/undo-recover` 自动备份并隔离，完成通知会显示备份目录。目录内的 `transaction/` 保留原事务，`session.jsonl.backup` 保存可读取的原会话，`recovery.json` 记录处理原因及会话是否成功备份；原会话文件缺失时不会伪造该备份。

无需手工修改 `state.json`、移动事务或重启窗口。不要删除整个 `.pi-undo`，其中仍可能保存有效历史、快照、pack 或唯一的可恢复文件版本。

## Limitations

- Git 后端按 Git 的可见性规则捕获；文件后端按上文的工作区规则保护忽略边界，两者的覆盖范围不一定相同。
- Empty directories are not represented in snapshots.
- Real `.git` metadata is never created, modified, or deleted.
- The workspace lock prevents concurrent `pi-undo` instances, but cannot prevent editors, watchers, or other processes from writing files concurrently.
- Fingerprint and inode checks reduce the external-concurrency race window, but cannot make the final check-and-unlink atomic in pure Node.js.
- `--no-session` mode has no durable session cursor. Undo and redo can work in-process, but crash persistence is not guaranteed.
- Uninitialized gitlinks are not initialized automatically. A broken nested repository causes capture to fail instead of being silently skipped.
- Workspace files and Pi session JSONL are not an operating-system-level ACID transaction. Snapshots, WAL, cursor markers, verification, and idempotent recovery are used to converge to the old or new state.

## Development

### Dependencies

Clone the repository and install dependencies:

```bash
git clone https://github.com/DavidEasden/pi-undo.git
cd pi-undo
npm install
```

### Build the Native Rust Helper

Install the [Rust toolchain](https://rustup.rs/) before building or updating a native binary:

```bash
npm run build:native
```

`npm run build:native` 会在当前构建平台的 `native/pi-undo-fs/target/release/` 下生成 `pi-undo-fs`。`Native binaries` 工作流会在 macOS、Linux 和 Windows runner 上构建 arm64 与 x64 版本，校验完整的六平台二进制矩阵，打包测试通过的结果，并在推送 `v*` 标签时发布该完全相同的 npm 包。

For local development on the current platform, copy the generated file into `native/bin/` and rename it for the platform. For example, a Windows build must use the corresponding `.exe` filename.

```bash
cp native/pi-undo-fs/target/release/pi-undo-fs native/bin/pi-undo-fs-darwin-arm64
chmod +x native/bin/pi-undo-fs-darwin-arm64
```

Requirements 中列出的每个预编译二进制文件都会从已验证的构建 artifact 下载到发布包中，不再依赖提交到 `native/bin/` 的二进制文件。`Native binaries` 工作流会校验完整的六平台二进制矩阵，运行测试和类型检查，创建 npm 包，并在推送 `v*` 标签时发布该包。发布 job 使用 GitHub Actions Secret `NPM_TOKEN` 认证，并保留 `id-token: write` 以生成 provenance。后续可以迁移到 npm Trusted Publishing（OIDC）以移除长期 token。如果当前平台没有可用的二进制文件，扩展会自动使用 TypeScript fallback。

### Project Layout

```text
extensions/pi-undo.ts        Pi extension entry point
src/
  atomic-fs.ts               Atomic file writes, fsync helpers
  controller.ts              Undo/redo/diff controller orchestrator
  diff-ui.ts                 TUI diff view (Ink/React components)
  diff-view.ts               Diff computation and rendering
  encoding.ts                checksum, canonical JSON
  git-runner.ts              Git subprocess runner with counting
  journal.ts                 Transaction journal (session/descriptor/phase)
  model.ts                   Core types: manifest, root, session, plan
  mutation-journal.ts        WAL mutation journal (hash chain, batch ops)
  durable-pack.ts            Pre-mutation source/target authority and finalization
  native-restore.ts          Optional platform helper adapter with TypeScript fallback
  packed-recovery.ts         Pack-to-WAL rollback/roll-forward recovery
  path-safety.ts             Symlink escape, relative path safety
  pi-runtime.ts              Pi integration layer (session/extension bridge)
  quarantine.ts              File isolation, no-clobber install, external concurrency
  recovery.ts                Startup crash recovery
  restore-engine.ts          Workspace restore engine (plan → apply → verify)
  root-discovery.ts          Workspace root topology detection (nested repos, submodules)
  session-state.ts           Pi session cursor management
  snapshot-store.ts          Git-backed content-addressed snapshot store
  status-reporter.ts         Phase timing and footer status
  workspace-lock.ts          Cross-instance workspace lock
native/pi-undo-fs/           Rust no-clobber regular-file helper
native/bin/                  Precompiled platform binaries included in release packages
test/                        Unit, integration, recovery, and fault-injection tests
```

### Testing

```bash
npm test                  # Full test suite (425+ tests)
npm run test:native       # Rust helper and durable-pack recovery tests
npm run test:watch        # Watch mode
npm run test:integration  # Pi runtime and extension integration tests
npm run typecheck         # TypeScript type checking
npm run pack:dry-run      # Inspect npm package contents
```

The typecheck filters known pre-existing issues in Pi's own dependencies (`undici-types`, `@modelcontextprotocol`, `@google/genai`, `ReadonlySessionManager`). Only new project-level errors are enforced.

## Performance Benchmarks

Benchmark tests assert Git call counts and WAL record counts, not wall-clock thresholds, to avoid environmental flakiness. Selected synthetic results (104-file restore, includes fixture setup, capture, plan, and apply):

| Scenario | Git calls | WAL records | Duration |
|---|---|---|---|
| 104-file restore (write) — batch + parallel I/O | ≤12 | 624 | ~1.1s |
| 100-file restore (delete) — batch deletes | ≤12 | 600 | ~0.6s |
| 4,000-file rollback snapshot — batch Git | ≤24 (4 x `mktree`, 4 x `commit-tree`) | — | ~7s |

The 104-file standalone apply probe (10 warmup iterations + 10 measured) completes in approximately 3.9s post-optimization on the TypeScript path, and approximately 2.8s on the native Rust path.

### Performance Optimizations

Several hot paths were profiled and corrected from quadratic (n doubled ≈ 4× cost) to near-linear scaling. Each change was verified against the existing test suite (425+ tests) plus fault-injection and adversarial-diff tests. Optimization order was guided by real profile data rather than static code review alone. After this phase, attention shifted to the native Rust helper path, which dominates production workloads.

#### Wall-clock comparison (n changed files + n ignored files)

**Plan phase** — undo diff derivation and workspace topology check:

| n | Before | After | Improvement |
|---|---|---|---|
| 1,000 | ~178ms | ~131ms | 1.4× |
| 2,000 | ~399ms | ~259ms | 1.5× |
| 5,000 | ~2.5s | ~699ms | ~3.6× |

**Bidirectional durable pack prepare** — agent-settled caching for undo/redo:

| n | Before (no batch) | After (batched) | Improvement |
|---|---|---|---|
| 500 | ~949ms | ~249ms | 3.8× |
| 1,000 | ~2,940ms | ~386ms | 7.6× |
| 2,000 | ~10,512ms | ~677ms | 15.5× |

**Native apply** — the production hot path:

| n | TypeScript fallback | Native Rust helper | Improvement |
|---|---|---|---|
| 500 | ~2,572ms | ~253ms | 10.2× |
| 1,000 | ~5,726ms | ~374ms | 15.3× |
| 2,000 | ~10,521ms | ~646ms | 16.3× |

#### Algorithm microbenchmarks

| Scenario | Before | After | Improvement |
|---|---|---|---|
| 8,000×8,000 path overlap check | ~1,352ms | ~7ms | **193×** |
| 4,000-directory ignored prefix scan (plan) | ~544ms | ~161ms | **3.4×** |
| 5,000×5,000 manifest integrity verify | ~610ms | ~7ms | **87×** |

#### Key enablers

- **Manifest context batching** (`SnapshotStore.readBlobs`): one manifest read and full revalidation serves all blob fetches per operation instead of one manifest load per blob. 2,000-file pack creation dropped from 10.5s to 796ms.
- **Blob read batch sizing** (`BLOB_BATCH_MAX_ENTRIES`: 256 → 2,048): 40 `cat-file --batch` processes collapsed to 6 for 5,000 files by letting the 16MiB byte budget drive batch boundaries.
- **Path overlap indexing** (`pathSetsOverlap` in `path-safety.ts`): sorted binary search plus ancestor enumeration replaces a nested `some()` pattern. 8,000×8,000 path pairs from 1.35s to 7ms.
- **Ignored-proof prefix index** (`IgnoredProofIndex` in `restore-engine.ts`): lazily sorted binary lower-bound search for directory prefix lookups replaces a full-set spread per candidate. 4,000 directories from 544ms to 161ms.
- **WAL ordinal indexing** (`loadOrdinal` in `mutation-journal.ts`): direct array access by contiguous ordinal replaces linear `.find()` throughout quarantine and legacy recovery.
- **Native Rust no-clobber helper** (`native/pi-undo-fs`): platform native hardlink operations with EEXIST guard. Processes in ~0.3ms per file vs ~5.3ms for the TypeScript fallback, with WAL materialized from the durable pack.

## License

[MIT](LICENSE)
