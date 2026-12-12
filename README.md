# pi-undo

**Persistent workspace undo and redo for [Pi](https://github.com/badlogic/pi-mono).**

pi-undo 为可核验的 Agent 轮次保存对话边界、文件快照和窗口写入凭据。`/undo`、`/redo` 只恢复对应轮次的文件；无法证明归属或现场版本不符时，保留文件并提示原因。中断的恢复事务根据持久化游标、日志和隔离文件补完或回滚。

## Features

- **Persistent undo / redo** across Pi restarts. History is stored per-session and survives crashes.
- **Diff viewer** — `/diff` and `/diff N` show before-and-after file changes with colored, scrollable output in TUI mode and a summary in non-TUI modes.
- **对话和文件一起撤回** — 默认只恢复本轮有工具写入凭据的路径。归属告警后，可用 `/undo-checkpoint` 手动认领列出的变化；未选择的路径不动。
- **Safety snapshots** — `undo` captures the current workspace as a redo safety snapshot; `tree navigation` records a rescue snapshot before switching branches.
- **Deferred prompts** — text, images, `@file` references, and paste content entered during an undo/redo are queued and processed in FIFO order once the operation completes. Prompts are never lost.
- **Crash recovery** — a write-ahead log (WAL), mutation journal, and quarantine artifacts allow in-progress operations to be rolled forward or back on restart.
- **External concurrency detection** — file fingerprint and inode checks detect external modification. Conflicting changes are never silently overwritten; the system fails closed or enters `recovery required`.
- **事务收尾** — 有窗口写入凭据的恢复在释放写入锁之前完成 durable pack 的持久化和清理；失败立即进入 `recovery_required`。
- **Pi 1.3 生命周期兼容** — `before_agent_start` 会忽略 `pi.sendMessage(..., { triggerTurn: true })` 产生的 custom run，避免把没有用户输入边界的内部任务误记为可撤回 run。
- **No Git workflow** — snapshots use a private object database. No `git commit`, `git stash`, `git reset`, branches, or forges are required.
- **嵌套仓库**：默认 Git 后端将仓库与已初始化子模块分别处理。可选文件后端只使用一个工作区根。两者都不修改真实的 `.git` 元数据。
- **Performance** — batch WAL operations (up to 1,024 files per batch), scoped safety snapshots, prebuilt durable transaction packs, native Rust no-clobber file helper (macOS/Linux, arm64/x64), indexed WAL record and conflict lookups, and parallel manifest blob reads keep restore fast at scale. Unsupported platforms and failed integrity checks automatically use the TypeScript fallback.

## Requirements

- Pi `1.2.0` 或更高版本（已在 1.2.0、1.3.0、1.4.0、1.9.0 和 1.10.0 上验证，见 [Pi 1.10.0 兼容验证记录](docs/pi-1.10.0-validation.md)）。`1.1.x` 及更早版本不再受支持，也不在 CI 中测试：早期版本的扩展生命周期行为不同（例如 `before_agent_start` 的触发范围与会话 busy 语义），不保证撤回语义正确。历史验证记录见 [Pi 0.86.1 撤回修复与验证记录](docs/pi-0.86.1-validation.md)。
- Node.js `22.19.0` or later.
- 默认 `git` 后端需要在 `PATH` 中找到 Git；可选 `files` 后端不需要 Git。

### 不使用 Git 的文件快照

在工作区里**新开一个 Pi 会话**：

```bash
PI_UNDO_SNAPSHOT_BACKEND=files pi
```

`files` 把普通文件和符号链接保存为 SHA-256 内容寻址对象，不调用 `git`，不依赖 Git 根，也不要求 Btrfs、APFS 快照或管理员权限。它不是整卷回滚：撤销、重做和崩溃恢复继续使用原有的逐文件校验、工作区锁和持久化事务。在 macOS 本地 APFS 上，随包助手可为不同内容的小文件分批刷盘；重复内容仍按摘要去重，没有助手时照常使用。见[从普通输入到首次撤销提交的实测](docs/native-performance.md#macos不同内容小文件的分组刷盘)。

- **范围**：工作区是一棵目录树；嵌套仓库和已检出的子模块目录按普通目录处理。永不遍历或修改名为 `.git` 的路径，不跟随工作区符号链接。空目录不单独记录。
- **忽略规则**：只读工作区内各层的普通 UTF-8 `.gitignore` 文件，规则区分大小写，支持否定规则。不查 Git 索引，因此被规则匹配的已跟踪文件也排除；反过来，**只靠全局 Git 配置或 `.git/info/exclude` 排除的文件可能会被快照**。有此类敏感文件时，先补上工作区规则或继续用 Git 后端。
- **忽略目录**：只记录遇到的目录边界，不读取其中的内容。规则改变时可以撤回规则本身，但不会据此接管、覆盖或删除该轮任一侧排除的子树；要求整树一致而无法安全证明时拒绝恢复。
- **存储与权限**：文件对象与清单位于 `<sessionDir>/.pi-undo/files-v1/`，同一工作区内按内容去重。完整捕获会读取所有可见文件；如果项目包含大量未忽略的大文件，应按实际工作负载比较两种后端。普通文件单个上限 256 MiB，不支持的特殊文件或 POSIX 特殊权限位会使捕获失败，不会静默漏记。POSIX 普通 rwx 位会保留，不把 `0600` 放宽到 `0644`；不备份所有者、ACL 或扩展属性。
- **历史兼容**：后端按会话固定。重开已有文件会话无需再设变量；老的 Git 会话不迁移、不改写。要恢复老会话，取消该变量或指定 `PI_UNDO_SNAPSHOT_BACKEND=git`。两种后端共用事务目录，遇到另一后端尚未完成的事务，请在原会话运行 `/undo-recover`。

### 同目录多窗口、父子目录多会话

**自动检查点只撤回本会话实际写入的文件。** 甲改 A、乙改 B，即使两轮重叠，甲的 `/undo`、`/redo` 和 `/diff` 也不包含 B。两个窗口使用同一个 Pi 配置目录，并都加载本版扩展；可以使用不同的会话目录、不同的快照后端，不需要改变 `.gitignore` 或建立 Git 仓库。这里的窗口指**独立会话**，不是两个进程同时续写同一个 session JSONL。

| 操作 | 结果 |
| --- | --- |
| 甲改 X 里的 foo，乙随后改同一文件其他行的 bar | 对有工具写入凭据的 UTF-8 文本，两方可分别先撤或重做自己的片段，不恢复对方的旧内容。重开会话后仍有效。 |
| 同一处由甲把 A 改为 B，乙再把 B 改为 C | 乙先撤回到 B；若甲先撤，保留 C 并停用甲的写入，之后乙再撤直接回到 A。重做重新启用原写入，不覆盖仍然生效的后来版本。即使字节相同也按写入身份追踪。 |
| 来源已断、位置不唯一，或只能部分覆盖且无法分开 | 返回 `write_conflict`，不修改文件、不移动会话，也不偷偷撤掉检查点的其他文件。 |
| 在子目录只打开、读取或写回完全相同的内容 | 不接管子目录；已有父检查点仍可撤销。父会话只看文件也不会改变子会话的权限。 |
| 子会话实际改 B，而父会话修改 A 时用户把子目录改名、或把 B 移出去 | 父检查点只记 A，父撤销不会删除新位置的 B。新登记的子根按目录身份保护，而不是只看名字。已接管的子根不会因为退出而自动交还；父工具仍可写进去，但不记入父的文件撤销，结算会提示。 |
| 撤销后又手改目标文件，再重做 | 现场与预期不同就拒绝重做，保留手改。修改其他文件不妨碍重做。 |

- **片段范围**：对可核验的普通 UTF-8 文本维护行身份（不超过 128 KiB、2,048 行）；短文本另记 Unicode 字符身份（不超过 8 KiB、2,048 个码点），所以同一行分别修改两个值也可独立撤销。差量和定位计算均有预算。二进制、缺少片段凭据的旧版本、重复行导致归属不明确等情况继续按整文件版本校验。该功能不改变工具写锁或 `/tree` 的规则。
- **能证明的写入**：内置本地 `write`、`edit` 的普通文件，在调用前后核验实际内容并记录版本。Git 后端也能自动撤销本轮中新建的旁置工作树：若工作树从当前主提交创建、仅在本轮内快进合并，Git 提交差量和合并后快照逐文件吻合，则连同 Shell 生成的锁文件等提交内容一起记点。纯查询或完整核验后没有文件净变化的轮次，只撤对话。其他 Shell、自定义工具（包括同名覆盖）或子进程若留下无法解释的文件变化，**工具照常执行，但不会自动建立文件撤销点**；报告 `history_paused`，不把目录差异猜成自己写的。只有提示中明确列出 `/undo-checkpoint` 时，才可手动补记。特殊文件、硬链接、写入取证超过单轮 128 MiB 预算等不能可靠取证时也保守处理。新建文件只撤文件，不为清理空目录删除父目录。
- **重叠片段的来源**：新检查点保留前后文件版本及其原快照引用。跨版本撤销按共同来源追溯（每个文件一次最多 32 次写入），只切换本轮修改；出现 `ok files:0` 表示本轮已撤销或重做、可见内容仍属于后来写入。需要保留各会话的原快照；旧历史不会补造来源。这不是在磁盘上搜索碰巧相同的文本。
- **协作数据**：共用的 `<Pi 配置目录>/pi-undo-workspaces-v1/` 保存目录身份、工具批次锁和文件版本头（不是文件正文），须与会话快照一起保留在工作区外。可写工具批次和恢复事务在同一配置目录内协调，即使项目不同，Shell 也可能写到对方目录。其他窗口执行长命令时，带取消信号的工具调用会自动等锁；超过 30 秒只提示一次持锁进程 PID，锁释放后继续，无需重复提交。等待期间可按 Esc 取消本轮，不会取消持锁方。不能核验租约、或宿主未提供取消信号时仍有超时保护，请勿手动删锁。跨目录写完后，模型可先继续输出，但下一批写工具和其他窗口仍须等版本索引落盘、释放工具锁；检查点也不会提前发布。外部编辑器不受该锁约束，恢复仍会复核现场。无法证明受管目录身份时不会整体删除可疑目录。
- **旧历史**：升级不会重写已有 JSONL 或迁移后端。没有窗口归属凭据的旧文件检查点可查看已保存的 `/diff`，但不默认恢复（`legacy_scope_unverified`）；旧版尚未保存的 after 不从当前现场补造。升级后正常发起的新轮次可撤销。旧版登记过的名字没有 inode 证据，保留原有保护；同一位置实际重新接管后才绑定目录身份。新检查点涉及后来接管的子目录时，返回 `nested_workspace_conflict`，不执行半次撤回。
- **快照失败**：已执行的输入没有可靠检查点时，`/undo` 和 `/redo` 都暂停，重启不会误撤上一轮。下一轮成功后从新起点记录，失败前的历史不会重新接入。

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

提交输入时先固定对话边界。没有工具调用、只调用内置 `read`、`ls`、`grep`、`find`，或在首次可写工具前按 Esc，这轮只记录空文件作用域，不扫描工作区。`/undo` 等本轮检查点持久化后只撤对话、回填原文；`/redo` 也不改文件。

首个可能写入的工具（包括 shell、自定义工具和同名覆盖）必须等文件基线观察完成才能执行。此后撤回仍等快照和写入凭据就绪。检查点失败或未结算就退出后重启，历史会暂停，不会误撤上一轮。

### 告警后补记撤销点：`/undo-checkpoint`

**正常使用无需这条命令，也不用在修改前运行。** 如果刚结束的一轮因写入归属不明而暂停，且有可补记的文件，告警会提示：

1. 在发下一条消息前输入 `/undo-checkpoint`，查看按序号列出的新增、修改、删除文件。
2. 输入序号（如 `1,3`）或 `全部`，Esc 取消。例如可以只认领报告和 PDF，不认领 Office 锁文件。非交互模式会给出确认编号，按提示输入 `/undo-checkpoint <编号> 1,3` 或 `/undo-checkpoint <编号> all`。
3. 确认只建立检查点，**不会修改工作区文件**。`/diff` 可查看已选变化；`/undo` 撤回这一轮对话并将所选文件恢复到轮前，`/redo` 重做。未选文件保持现状，告警前已截断的历史不重新接入。

只列出工具调用期间观察到、能和轮前轮后快照对上的普通文件变化，候选范围上限为 256 个路径；忽略路径、独立子工作区、不安全的链接或中途版本不连续的路径不能认领。确认时重新核对文件身份、快照、版本和工作区边界，有冲突就拒绝整次确认。`/undo` 和 `/redo` 仍执行正常的现场冲突检查。

开始下一轮对话、重载或退出会话后，就不能再补记这一轮；**已确认**的检查点随会话持久保存。旧版本产生的告警、快照失败和 `recovery_required` 不会被这个命令强行解锁。

### 取消与超时

`/undo`、`/redo` 只撤回对话时仍保护本工作区的事务和会话游标，但不等其他窗口的文件写入锁。需要恢复文件时不会绕过写入锁：后台收尾和各层取锁共用 **350 毫秒**等待预算。仍被占用就返回 `busy`，说明等在哪一层，文件和会话不动；可继续输入，或稍后重试。不会在后台补执行这次命令。这个预算不截断正在结算的检查点，也不缩短已开始的持久化事务。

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

慢操作通知中的 `inputCapture` 是命令等待文件基线的时间，`checkpoint` 是随后等待本轮结算的时间。结算诊断中的 `settlement.fastPath: "session_only"` 表示本轮没有可写工具，没有扫描工作区；其他情况下 `files:0` 只表示没有恢复文件。

长操作或失败会在 `<sessionDir>/.pi-undo/diagnostics/<sessionId>-latest.json` 保存最近一次诊断，包含操作 ID、阶段、耗时、Git 子命令名和退出结果，不包含提示词、文件内容、完整参数或子进程输出。重新运行 `/undo-recover`、切换会话或退出时，会先等待旧 runtime 的任务和后台持久化结束。

### Redo

```text
/redo
```

只重做对应撤销所涉及的文件和对话。若现场已不是撤销后的文件版本，只重做能核验归属的片段；后来的写入继续优先。无法核验的外部修改返回 `write_conflict`，不会拿安全快照覆盖新内容。

### Tree Navigation

Continue to use Pi's native command:

```text
/tree
```

移动前会校验目标并保存救援快照。文件恢复只覆盖本会话从当前节点到目标节点所跨检查点的已证明写入，不按历史工作区整树覆盖。未涉及的个人文件不动；多轮之间同一文件版本接不上时，取消导航。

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

普通文件恢复在持有写入锁时，先核验 changedPaths 的版本头和现场文件；若与 checkpoint source 一致，就直接复用 manifest，避免额外 scoped capture 和全目录扫描。现场版本不符时不覆盖；作用域安全捕获可用于确认哪些路径有冲突。成功路径保留 `restore-pre` 与 `restore-post` 两次 topology 检查，并继续执行 scope 内可见路径校验；锁内省略其后的重复 topology 扫描。Git 根发现仍识别忽略目录中的独立仓库，不跟随符号链接。完整文件快照可以只记录整体忽略的 `node_modules` 目录边界，不逐个校验包文件；这不是按目录名一律跳过，也不依赖 TTL。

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

**依赖目录的检查点**：Git 后端在能确认 `node_modules` 整目录被忽略、没有跟踪项且不跨子仓边界时，保存目录名而不是包内的叶子清单。之后即使忽略规则改变，撤回也不接管该子树。未忽略的依赖、强制加入索引的文件和嵌套仓库仍按原规则处理；分区预算、平台或路径语义不支持时退回精确枚举。已有检查点仍按写入时的格式读取。

**其他大 ignored 目录的检查点**：上次完整枚举有至少 1,024 个忽略文件时，可批量扫描由 Git 确认整体忽略、且没有跟踪文件的顶层目录，并在同一 `RootDiscovery` 内复用已复核的目录项。每轮仍重新 `lstat` 并复核 `dev`/`ino`/`mtime`/`ctime`。首次捕获、局部快照或无法确认规则时仍使用原来的 Git 查询。是否走这条路径由运行时实测决定，不按平台写死：同是 Linux，本地 ext4 上 Git 精确查询约 25 ms（比分区快），Parallels FUSE 上却是 4,590 ms（比分区慢二十倍）。采样只在完整根上做，两类样本必须对应同一覆盖面。在 Parallels 共享盘的 3,000 包单文件修改用例中，检查点等待从 6.69 秒降到 3.30 秒；见[检查点实测](docs/native-performance.md#ignored-present-证明路径按实测成本选择)。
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
3. 核验目标路径的窗口版本头和现场内容；来源不符时停止，而非将他人修改当作新的可覆盖基线。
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

### 提示“无法确认文件写入归属”（`history_paused`）

这不是回滚失败：文件保持现状，pi-undo 没有把本轮记为可撤销的检查点，也不会跳过去撤上一轮。提示中的路径是**观察到的变化，不是对写入者的认定**。例如，运行导出脚本期间报告、PDF 和 Office 锁文件都可能变化；即使只开了一个 Pi 窗口，也不能从两份快照判断是脚本、Word 还是其他进程写的。

- 希望撤回源码或文本改动时，用内置 `edit` / `write`，不要改用 Shell 重定向或原地格式化脚本。若提示同一文件有并行写入，改为串行。
- **临时 Git 工作树无需手动补记。** 在主目录的一轮对话内创建工作树再清理，若仓库结构恢复且没有文件净变化，只记录对话，已有历史保留。即使检出了一千多个路径，也不把它们当作一千多个待撤销文件。
- 在 Git 后端，用内置 `edit` / `write` 修改临时工作树里的普通文件，再由内置 Shell 快进合并到主目录并清理工作树：无论工作树建在项目内，还是建在主目录旁边（如 `../feature`），只要能核对同一仓库的登记信息、快进提交和逐文件内容，就自动建立检查点。新建的旁置工作树若在本轮开始时不存在、从当前主提交创建且在本轮内快进合并，提交中的 Shell 生成文件也会按 Git 差量与轮前/轮后快照核验后一起记录。预先存在的工作树仍要求逐文件内置写入回执；任意 Shell 写入没有可核验的快进提交时不会自动认领。旁置工作树可在同一条 Shell 命令里提交、合并并清理；撤销不回退 Git 提交，也不重建工作树。也可以在已建好的工作树中启动 Pi，直接撤销该目录的内置工具改动。
- 只对**不用撤销**的临时文件和生成物设置忽略规则，例如在项目的 `.gitignore` 中加入 `~$*.docx`，把可重新生成的 PDF 输出到单独的忽略目录。不要忽略需要保护的报告正文；默认 Git 后端也不会因为新加规则而排除已经跟踪的文件。如果报告本身是交付物，运行生成器或用外部应用修改前先提交或备份。
- 告警提示可以补记时，运行 `/undo-checkpoint` 查看并选择文件；也可直接继续，下一轮成功后从新起点记录。`/undo-recover` 用于恢复事务，不会补造写入凭据。排查时看 `<sessionDir>/.pi-undo/diagnostics/<sessionId>-settlement-diagnostic.json` 的 `settlement.failureStage` 和 `failureCode`。`settled.writeProof` 下的 `unattributed_paths` 表示有变化没有写入回执；当次提示最多列出三个相对路径，诊断文件不保存这些路径或工具参数。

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
