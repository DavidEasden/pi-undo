# 实现与开发

## 模块职责

- `extensions/pi-undo.ts` 处理 Pi 事件及扩展命令，`src/pi-runtime.ts` 连接会话、工作区和存储。
- `src/controller.ts` 协调撤销与重做，`src/checkpoint-run.ts` 管理输入轮次、检查点和游标，`src/session-history.ts` 重建会话历史并按 ID 筛选分支。每次重建或导航使用当前条目，候选仍需通过会话身份、分支和校验和核验。
- `src/restore-plan.ts` 根据已校验的清单生成恢复计划，`src/restore-engine.ts` 负责应用、核验和补偿。
- `src/external-directory.ts` 负责在工作区外选择、创建并核验可写私有目录。`src/snapshot-store.ts` 与 `src/filesystem-snapshot-store.ts` 分别处理 Git 和文件快照。`src/git-object-compactor.ts` 负责私有 Git 对象打包，`src/storage-maintenance.ts` 负责空间统计与清理，`src/native-object-dedup.ts` 在快照库锁内安排去重。`native/pi-undo-fs/src/dedup.rs` 沿用 APFS 专用克隆；`src/object-pool.ts` 处理其他支持卷的共享和释放。
- `src/journal.ts`、`src/mutation-journal.ts`、`src/durable-pack.ts` 和 `src/recovery.ts` 负责事务阶段、逐文件日志、持久恢复包和崩溃恢复。

## 工作原理

扩展在 Pi 会话目录下保存私有状态。若配置的会话目录位于工作区内（例如 workspace 为 home），私有状态退到工作区外的确定性目录，工作区内的 Pi 会话文件不进入快照与变更探测。

```text
<sessionDir>/.pi-undo/
```

每个成功记录的轮次包含 Pi 会话树中的逻辑边界，以及描述工作区快照的清单。纯对话轮次只记录会话边界和空的文件范围。Pi 1.3 及以后版本中，`pi.sendMessage(..., { triggerTurn: true })` 触发的内部任务缺少用户输入边界，扩展会跳过这类任务。

新会话默认自动选择后端：可核验的 Git 工作区优先用 `files-git`，确认无仓库的小目录用 `files`，无法确认仓库边界时保留 `git`。前两者直接读写私有文件对象，只有 `git` 使用私有 Git 对象库和临时 index。所有模式都不碰仓库的正常历史、`HEAD`、reflog 或 stash。

`src/snapshot-backend.ts` 按会话固定存储和可见性规则。`files` 直接使用 `FilesystemDiscovery`；单根 `files-git` 给它注入 `src/git-file-visibility.ts`。多根 `files-git` 由 `GitFilesDiscovery` 复用 Git 根发现、子模块和关联工作树核验。会话标记和首条 `pi-undo:start` 同时区分单根、Git 外层多根和普通目录外层多根，原有会话不自动扩大范围。`files-git` 的文件可见性检查仅在单次扫描内复用索引结果：前后核对普通独立索引的文件身份、时间、长度和完整摘要。超过 8 MiB、分裂或稀疏索引及无法确认的布局仍由 Git 二次读取，忽略决策始终重新查询。

根发现另有一项仅限单次恢复的优化：macOS 上，同仓工作树的独立索引不超过 512 KiB、Git 确认无子模块条目且索引完整摘要与绑定在恢复前后保持一致时，跳过该工作树第二次索引解析。主仓和未取得证明的工作树照常重读。详见[原生性能验证](native-performance.md)。

多根文件快照对每个活动根独立查询索引和忽略规则，父树排除子根。清单记录每个根的局部文件树和忽略证明，未初始化根没有文件树。对象库按正文摘要共享内容；回执和可逆增量按工作区相对路径区分各根的同名文件，读取时校验最近的所属根。恢复前后重新发现拓扑；快进合并另用带对象头的 Git 摘要核对提交，不把原文摘要当成 Git 对象 ID。

`src/file-stream.ts` 负责大文件的定长分块读取和无覆盖发布。写入时在目标目录建立临时文件，核对长度和摘要、刷盘后以内容摘要为名发布，批次提交前同步目录。恢复前验证完整对象，安装时从同一文件句柄重新分块读取并复核摘要。

`src/file-compression.ts` 只编码正文，不改变文件树的原始长度与 SHA-256。磁盘长度等于原长度时按原文读取；更短的对象必须带 `PIBZ1` 头。每个最多 1 MiB 的块以四字节大端长度开头，等长为原文，更短为 zlib 流。解压限制输出长度，核对完整输入消费量、总长度和原文摘要。转存达到压缩阈值的临时对象时复制磁盘字节，再从目标临时句柄读回并验证，不跨库硬链接。

同一批内置工具只合并尚未开始的相同路径预检，读现场前即移出队列。各次调用仍独立核对写入范围和工具回执。`src/file-versions.ts` 只并行发布无共用版本端点的片段旁表，文件先各自刷盘，再按目录合并同步。

`src/git-file-history.ts` 为启用按需转存的 Git 会话提供第二个读取来源。文件表必须匹配原清单的 `objectClosure`，每个正文同时核验文件库的 SHA-256 和原 Git blob ID。副本不改变清单 ID、恢复范围和会话的后端绑定；读取失败时保留原 Git 读取路径，取消和超时不触发回退。

`src/operation-history.ts` 与 `src/operation-delta.ts` 为两种存储共用。文件库的 `pi-undo:files-operations-v1` 清单以 SHA-256 和普通权限位核对两端，保留实体文件树。读取时逐级核验同库、同范围的正式基线，链深严格递减，按路径重建正文。合成独立快照时先将仍需回放的文件写成实体对象。

按需检查点的清单可带有排序、去重的 `scopePaths`，路径列表参与清单 ID 和覆盖摘要核验。缺少原始列表的旧局部清单仍按原规则核对整个范围，不能推断子集。工具批次扩大范围时，`src/write-checkpoint.ts` 把已观察路径的原始版本覆盖到扩大后的基线上。跨轮导航按边核对每个路径的来源和版本连续性，必要时从同一私有对象库合成目标树。合成只改变快照，不会提前改写工作区。

`src/tool-progress.ts` 在持久会话的工具版本发布后，按当前 `start`、用户消息、会话和工作区保存临时回执。每条记录只含写前正文、权限、版本边、文件戳及校验数据；同路径更新时保留最初的写前版本。正常发布检查点后清理临时目录。结算失败时另存没有独立回执的保留项数，不据此扩大恢复范围。若结算中断，`/undo` 只在当前分支仍有未闭合的输入、原执行者已退出或是本窗口、会话身份和现场版本均可核验时补建检查点。写后现场只用作校验和重建已知版本，不从它推断写前内容。此记录不替代以下恢复事务日志。

恢复按以下顺序执行。

1. 验证当前会话、工作区拓扑和目标清单。
2. 修改文件前，TypeScript 路径先持久化 JSON `INTENT` 记录。原生路径先写入完整的事务包并执行 `fsync`。
3. 核验目标路径的窗口版本和现场内容。无法确认来源时停止。
4. 把 Pi 会话游标移动到目标边界。
5. 核对文件指纹和 inode，用不会覆盖同名文件的操作恢复工作区。
6. 核验会话和工作区，提交日志并清理隔离文件。

### 预写日志（WAL）

每个文件的变更记录通过校验和串联，依次经历六个状态。

```
INTENT → SOURCE_QUARANTINED → SOURCE_VERIFIED → TARGET_INSTALLED → TARGET_VERIFIED → CLEANED
```

- **INTENT** 写入持久化的变更意图。
- **SOURCE_QUARANTINED** 为原文件建立随机命名的隔离副本。
- **SOURCE_VERIFIED** 移除原路径，核验隔离内容。
- **TARGET_INSTALLED** 安装目标文件。发现外部创建的同名文件时停止。
- **TARGET_VERIFIED** 确认工作区与目标一致。
- **CLEANED** 清理源文件和目标文件的临时副本。

日志只追加记录。批量接口 `beginMany` 和 `advanceBatch` 合并刷盘，每个文件仍保留独立的状态链。原生路径在写入前以持久化事务包为依据，在事务收尾或启动恢复时补全 WAL。到达 `TARGET_VERIFIED` 后，原生助手会在仍有归属标记时同步已安装的 inode，随后移除核验过的隔离文件并追加 `CLEANED`。

### 文件隔离与外部写入

普通文件和符号链接使用同目录、同文件系统的临时文件。

- 建立源文件的硬链接时，`link(original, sourceArtifact)` 遇到已存在的名字会返回 `EEXIST`。
- 安装目标文件时，`link(targetArtifact, original)` 会保留外部程序重新创建的同名文件。
- 在状态转换前同时检查内容指纹和 `(dev, ino)`。内容相同但 inode 改变，仍视为外部替换。
- 只清理日志中登记且路径、名称、指纹和归属均匹配的临时文件。
- `restoreMutation` 按日志回滚。检测到外部替换时保留外部文件和未完成日志。

### Rust 原生加速

发布包内含六个预编译的 `pi-undo-fs` 助手。

| 平台 | 架构 | 二进制文件 |
|---|---|---|
| macOS | arm64 | `pi-undo-fs-darwin-arm64` |
| macOS | x64 | `pi-undo-fs-darwin-x64` |
| Linux | arm64 | `pi-undo-fs-linux-arm64` |
| Linux | x64 | `pi-undo-fs-linux-x64` |
| Windows | arm64 | `pi-undo-fs-win32-arm64.exe` |
| Windows | x64 | `pi-undo-fs-win32-x64.exe` |

扩展先选择匹配平台的助手，再探测协议和目标卷能力。操作日志、文本和二进制增量不依赖特定文件系统。设置 `PI_UNDO_DISABLE_NATIVE=1` 可验证通用路径。

- `src/volume-capabilities.ts` 对会话目录的真实路径核对卷类型和设备号。Linux 用 `statfs` 和最深匹配的挂载点区分 ext4，不将 ext2/3 或 overlay 当作 ext4。Windows 助手按目录句柄查询本地固定卷、硬链接和块克隆标志，使用系统实际返回值决定能否发布。跨卷、未知、权限不足时不共享。
- 同一配置下，Git 松散对象和文件后端的 blob 按不同长度的对象名分片。先持有目标快照库锁，再获取分片锁，不同时锁住两个会话库。硬链接模式由文件系统维护引用计数；块克隆模式只登记来源及近期副本身份。两者都不改变清单和读取路径。详见[跨库对象去重](operations.md#存储管理)。
- Linux inotify 仅在整批可确定为文件项变化时，允许按目录句柄复核未涉及的近期兄弟目录，不保证覆盖文件内容。溢出、意外失去监听等情况丢弃快路径。Windows 上次扫描至少 64 个目录时，尝试查询已有 USN 日志；卷、日志实例、游标和目录元数据一致时，才可复用近期的拓扑目录项。无法查询时沿用原有复核，绝不以日志代替文件内容核验。

- `src/platform-fs.ts` 统一系统路径与清单路径转换、文件身份、权限、复制及短暂共享冲突重试。只在系统边界转换分隔符；清单仍必须是规范相对路径。文件身份按大整数设备号和文件编号核对，不能通过全局转小写推断身份。
- Windows 使用 TypeScript 逐文件事务，不调用无法复核硬链接身份的旧原生恢复接口。文件刷盘必须成功；Node.js 在 Windows 上不提供目录刷盘，不承诺与支持目录同步的平台具有相同的断电保证。工作区与存储需要支持硬链接及稳定的文件编号，无法核验时停止。
- `src/history-switch.ts` 负责换库。macOS 和 Linux 可用原生交换；没有助手或明确不支持时使用可恢复的改名日志。系统操作结果不明时保留现场，不重复交换。详见[中断恢复](operations.md#压缩旧会话)。

### 从本地源码安装

```bash
pi install /path/to/pi-undo
```

### 开发时直接加载

```bash
pi -e /absolute/path/to/pi-undo/extensions/pi-undo.ts
```

## 开发

### 安装依赖

克隆项目后，按锁文件安装依赖。

```bash
git clone https://github.com/DavidEasden/pi-undo.git
cd pi-undo
npm ci
```

### 构建原生助手

本地更新或构建助手需要 [Rust 工具链](https://rustup.rs/)。

```bash
npm run build:native
```

`npm run build:native` 会在当前构建平台的 `native/pi-undo-fs/target/release/` 下生成 `pi-undo-fs`。`Native binaries` 工作流会在 macOS、Linux 和 Windows runner 上构建 arm64 与 x64 版本，校验完整的六平台二进制矩阵，打包测试通过的结果，并在推送 `v*` 标签时发布该完全相同的 npm 包。

本地开发时，将生成的文件复制到 `native/bin/` 并按平台命名。Windows 文件名需带 `.exe`。以下命令适用于 macOS arm64。

```bash
cp native/pi-undo-fs/target/release/pi-undo-fs native/bin/pi-undo-fs-darwin-arm64
chmod +x native/bin/pi-undo-fs-darwin-arm64
```

发布工作流使用通过验证的构建产物，独立于仓库中已经提交的二进制文件。发布任务使用 GitHub Actions 的 `NPM_TOKEN` 认证，保留 `id-token: write` 以生成来源证明。

### 测试

```bash
npm run typecheck
npm test -- --maxWorkers=1
npm run test:functional
npm run test:performance
npm run test:integration
npm run test:native
npm run pack:dry-run
```

常规 CI 对每个 PR 和 main 推送分别运行功能与性能测试，类型检查直接使用 TypeScript 的退出码。设置了环境开关的基准仍需显式启用，例如 `PI_UNDO_DIFF_BENCH=1 npm run test:performance`。原生发布工作流另行构建各平台产物并跑完整测试。

#### Windows 回归基线

[v0.10.0 功能测试](https://github.com/DavidEasden/pi-undo/actions/runs/50730859820) 在 Windows x64 上通过 551 项、失败 731 项、跳过 136 项。按失败用例所在套件归类：多窗口、SDK 与工具集成 281 项，采集和路径 196 项，恢复和持久化 167 项，历史维护 66 项，Git 子进程 21 项。此为改造前基线，不是新版通过率。

按每个失败用例的首条错误归类（同一错误下的多个用例分别计数）：327 项被测试夹具误判为写入越界，58 项明确报告 Git 路径过长，38 项报告工作区根身份变化，14 项报告 `fsync` 失败，12 项涉及进程启动或终止。其余 240 项为断言失败、42 项为其他错误，仅凭日志不能判断有多少是前述问题的连带结果。

复测时先区分夹具错误（路径越界、依赖 POSIX 可执行脚本）与运行时错误（Git 长路径、工作区身份、只读句柄刷盘）。先跑 `test/platform-fs.test.ts` 和 `test/slim-history.test.ts` 中的换库中断用例，再跑完整功能测试。非 Windows 上的参数模拟及 Windows 目标编译检查不能代替在 NTFS 上运行。

### 发布

在 `main` 分支、工作区干净且 `gh` 已认证的情况下，运行以下命令发布一个 patch 版本：

```bash
npm run release -- patch --skip-tests
```

`--skip-tests` 只跳过本地完整 `npm test`，仍会执行类型检查和 Rust 测试。推送版本 tag 后，CI 仍会构建六个平台的原生助手、运行完整测试并验证打包结果，全部通过后才发布 npm 包。需要发布次版本、主版本或指定版本时，可将 `patch` 替换为 `minor`、`major` 或 `x.y.z`。

### 性能说明

**Linux 共享盘：** 可以直接在 Parallels 的 `/media/psf` 下使用默认配置，不需要搬动项目或设置 `PI_UNDO_DISABLE_NATIVE=1`。工作区根位于 FUSE 时，每次完整枚举目录，不依赖宿主机是否投递 inotify 事件。覆盖已有普通文件时，若其父目录位于 FUSE，整批在写入前选择现有的 TypeScript 事务日志路径；元数据检查仍可使用原生 helper。见[共享盘实测](native-performance.md#linux-共享盘)。

普通文件恢复在持有写入锁时，先核验 changedPaths 的版本头和现场文件；若与 checkpoint source 一致，就直接复用 manifest，避免额外 scoped capture 和全目录扫描。现场版本不符时不覆盖；作用域安全捕获可用于确认哪些路径有冲突。成功路径保留 `restore-pre` 与 `restore-post` 两次 topology 检查，并继续执行 scope 内可见路径校验；锁内省略其后的重复 topology 扫描。Git 根发现仍识别忽略目录中的独立仓库，不跟随符号链接。完整文件快照可以只记录整体忽略的 `node_modules` 目录边界，不逐个校验包文件；这不是按目录名一律跳过，也不依赖 TTL。

原生恢复可处理已有父目录中的普通文件删除、覆盖、创建及混合计划。`restore-files-v2` 覆盖子目录删除和混合 mutation；`restore-files-v3` 会把分散在大量父目录中的文件拆成多个批次，每批最多打开 128 个非根父目录句柄。旧 helper、缺少二进制、目录操作、类型替换及单条路径深度超过句柄预算时继续走 TypeScript 路径。durable pack、逐项内容校验、no-clobber 与恢复依据均保留。

本机 macOS arm64 的三次 undo 中位数：3,000 包／1 文件从 1,976 ms 降至 924 ms，10,000 包／1 文件从 5,857 ms 降至 2,755 ms；100 文件的子目录撤销从 517 ms 降至 180 ms，混合撤销从 711 ms 降至 186 ms。测量方法和限制见 [原生性能验证记录](native-performance.md)。

可通过真实 Pi SDK（版本见 `package-lock.json`）和离线 faux provider 运行大型工作区基准；它覆盖 3,000／10,000 个依赖包、修改 1／100 个文件，每组撤回三次并验证重做：

```bash
PI_UNDO_LARGE_WORKSPACE=1 npx vitest run test/large-workspace.test.ts
```

基准分别记录从普通输入、从 `/undo` 命令输入开始，到文件已恢复和后台事务收尾的时间；同时输出扫描次数、进程峰值 RSS 和事件循环延迟。见 [macOS 完整撤销周期实测](native-performance.md#macos-从输入到撤销完成)。常规测试使用调用次数与并发上限做回归断言，不依赖易受机器负载影响的墙钟阈值。

以下是历史版本撤销 104 个文件时的实测日志。优化前的记录如下。

```text
ok files:104 total:8797ms apply:8591ms capture:89ms journal:64ms commit:27ms plan:11ms
```

启用批量 WAL、按路径保存安全快照、并行恢复、批量删除和预建事务包后，记录如下。

```text
ok files:104 total:~1050ms apply:~850ms capture:~90ms journal:~65ms
```

加入 Rust 原生助手、事务包缓存、并行收尾、批量读取和索引后，记录如下。

```text
ok files:104 total:~850ms apply:~650ms capture:~90ms journal:~65ms plan:~10ms
```

主要优化包括以下几项。

- 每批最多 1,024 条 WAL 记录，按批写入和同步，删除操作共用这一机制。同一阶段的同一目录只刷盘一次。
- 原生写入前持久化源版本、目标版本、指纹、权限、临时文件名和校验和。轮次完成后可预建双向恢复包并固定清单，减少命令执行时的快照读取。
- 原生助手分批处理已核验的普通文件，保留同一 inode 的归属标记。缺少助手或不满足使用条件时，在变更前回退到 TypeScript。
- 只为检查点 `changedPaths` 中需要恢复的路径建立安全快照。目标文件写入与同步、对象读取、现场检查和指纹计算支持最多 32 路并发。
- 按序号索引 WAL 记录，使用集合查询 `exactExclusions` 并去重对象 ID。历史测试中，10,000 个不同对象的去重从约 101 ms 降到 2.2 ms。
- 私有 Git 库的松散对象达到 4,096 个或 256 MiB，并持续超过阈值 5 分钟后再打包。20,000 个对象的打包约需 2.7 秒。打包后，10,000 个对象的完整性检查从约 331 ms 降至 49 ms，读取耗时从 443–966 ms 降至约 158 ms。
- `MutationPathIndex` 避免逐项扫描全部删除和写入路径。10,000 × 10,000 项路径检查从约 962 ms 降至不足 1 ms。
- 原生元数据检查按请求去重父目录后并行核验。10,000 条深路径的耗时从 111.7 ms 降至 71.0 ms。
- **常驻目录缓存**：使用 `--serve` 时可从磁盘缓存启动，通常空闲约 10 秒后退出。在 macOS 上，首次扫描至少 10,000 个目录且已发布文件检查点时，客户端允许已有进程空闲驻留最多 180 秒。每个 Pi 进程只为最近符合条件的一个工作区延长驻留，不为此启动扫描或追加心跳。会话释放时照常关闭；驻留期间仍核验变更，事件不确定时重新扫描。Linux FUSE 工作区不使用此缓存。
- 恢复后的两秒内跳过必然失败的 `isBaselineFresh` 探测，每次结算节省约 227–240 ms。
- 事务包接收刚读取的对象，写入同时计算校验和。64 MiB 测试中，额外的 ArrayBuffer 占用从 64.0 MiB 降至 0.01 MiB，RSS 增加 2.3 MiB。

**依赖目录的检查点**：Git 后端在能确认 `node_modules` 整目录被忽略、没有跟踪项且不跨子仓边界时，保存目录名而不是包内的叶子清单。之后即使忽略规则改变，撤回也不接管该子树。未忽略的依赖、强制加入索引的文件和嵌套仓库仍按原规则处理；分区预算、平台或路径语义不支持时退回精确枚举。已有检查点仍按写入时的格式读取。

**其他大 ignored 目录的检查点**：上次完整枚举有至少 1,024 个忽略文件时，可批量扫描由 Git 确认整体忽略、且没有跟踪文件的顶层目录，并在同一 `RootDiscovery` 内复用已复核的目录项。每轮仍重新 `lstat` 并复核 `dev`/`ino`/`mtime`/`ctime`。首次捕获、局部快照或无法确认规则时仍使用原来的 Git 查询。是否走这条路径由运行时实测决定，不按平台写死：同是 Linux，本地 ext4 上 Git 精确查询约 25 ms（比分区快），Parallels FUSE 上却是 4,590 ms（比分区慢二十倍）。采样只在完整根上做，两类样本必须对应同一覆盖面。在 Parallels 共享盘的 3,000 包单文件修改用例中，检查点等待从 6.69 秒降到 3.30 秒；见[检查点实测](native-performance.md#ignored-present-证明路径按实测成本选择)。
同一清单的事务包对象可以合并为一次批量读取和一次 Git 校验。

## 历史性能基准

以下合成测试的耗时包含夹具初始化、快照捕获、计划生成和恢复。回归测试检查 Git 调用数和 WAL 记录数，耗时仅作参考。

| 场景 | Git 调用 | WAL 记录 | 耗时 |
|---|---|---|---|
| 写入恢复 104 个文件，批处理和并行 I/O | ≤12 | 624 | ~1.1s |
| 删除恢复 100 个文件，批量删除 | ≤12 | 600 | ~0.6s |
| 4,000 个文件的回滚快照，批量 Git 操作 | ≤24（4 次 `mktree`、4 次 `commit-tree`） | — | ~7s |

104 个文件的独立应用测试包含 10 次预热和 10 次测量，优化后 TypeScript 路径用时约 3.9 秒，Rust 原生路径约 2.8 秒。

### 主要优化结果

以下数据来自历史性能分析，部分原先接近平方增长的操作已接近线性增长。测试覆盖故障注入和复杂差异计算。

#### 实测耗时（n 个已变更文件和 n 个忽略文件）

计划阶段包括推导撤销差异和检查工作区拓扑。

| n | 优化前 | 优化后 | 提速 |
|---|---|---|---|
| 1,000 | ~178ms | ~131ms | 1.4× |
| 2,000 | ~399ms | ~259ms | 1.5× |
| 5,000 | ~2.5s | ~699ms | ~3.6× |

轮次结算时预建双向持久化事务包。

| n | 逐项处理 | 批量处理 | 提速 |
|---|---|---|---|
| 500 | ~949ms | ~249ms | 3.8× |
| 1,000 | ~2,940ms | ~386ms | 7.6× |
| 2,000 | ~10,512ms | ~677ms | 15.5× |

实际恢复阶段对比两种执行路径。

| n | TypeScript 回退 | Rust 原生助手 | 提速 |
|---|---|---|---|
| 500 | ~2,572ms | ~253ms | 10.2× |
| 1,000 | ~5,726ms | ~374ms | 15.3× |
| 2,000 | ~10,521ms | ~646ms | 16.3× |

#### 算法微基准

| 场景 | 优化前 | 优化后 | 提速 |
|---|---|---|---|
| 8,000 × 8,000 项路径重叠检查 | ~1,352ms | ~7ms | **193×** |
| 4,000 个目录的忽略前缀扫描 | ~544ms | ~161ms | **3.4×** |
| 5,000 × 5,000 项清单完整性校验 | ~610ms | ~7ms | **87×** |

#### 实现细节

- `SnapshotStore.readBlobs` 合并同一清单的读取和完整校验。2,000 个文件的事务包创建耗时从 10.5 秒降至 796 ms。
- `BLOB_BATCH_MAX_ENTRIES` 从 256 调至 2,048，批次仍受 16 MiB 字节预算限制。5,000 个文件需要的 `cat-file --batch` 进程数从 40 降至 6。
- `pathSetsOverlap` 对排序后的路径执行二分查找并枚举祖先，`IgnoredProofIndex` 用前缀索引检查忽略目录。
- `mutation-journal.ts` 的 `loadOrdinal` 用连续序号直接访问数组，隔离与旧版恢复都使用这一索引。
- 原生助手使用平台提供的硬链接操作，遇到同名文件返回 `EEXIST`。历史测试中每个文件约耗时 0.3 ms，TypeScript 路径约 5.3 ms。
