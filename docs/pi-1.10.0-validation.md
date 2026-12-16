# Pi 1.10.0 兼容验证记录

以下为当时版本在 Pi 1.10.0 下的历史记录。表内的 6 个命令和测试数量仅对应当次验证。当前版本还注册 `undo-tree`、`undo-reclaim`、`undo-storage` 和 `undo-gc`，合计 10 个命令。当前用法见 [README](../README.md)。

验证环境：Pi 1.10.0（`@earendil-works/pi-coding-agent@1.10.0`，npm 发布产物）、Node.js 23.11.1、macOS arm64。生命周期接口以 Pi 1.10.0 的 `dist/core/extensions/types.d.ts`、`runner.d.ts` 与 SDK 行为为准；测试使用离线 faux provider，不请求模型网络。

## 结论

pi-undo 无需改动源码即可在 Pi 1.10.0 上运行。1.9.0 → 1.10.0 期间扩展生命周期没有破坏性变化，pi-undo 依赖的命令注册、事件回调、会话树与 UI 接口全部保持兼容。

开发依赖与测试夹具已从 1.9.0 提升到 1.10.0；`peerDependencies` 仍为 `>=1.2.0`，运行时不绑定具体版本。

## 验证项目

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck`（`src`／`extensions`／`test`，对着 1.10.0 类型） | 通过 |
| `npm test` | 41 个测试文件通过、9 个跳过；1089 项通过、21 项跳过 |
| 真实加载器加载包目录（`DefaultResourceLoader` + `additionalExtensionPaths`） | 0 errors、0 warnings，注册 `undo`／`redo`／`diff`／`undo-cancel`／`undo-checkpoint`／`undo-recover` 与全部 11 个事件处理器 |
| 端到端（真实加载器从包目录加载 + faux provider） | run → `/undo` → `/redo`，文件内容与状态提示正确 |
| 真实 CLI（`pi --mode rpc`，1.10.0 二进制） | `get_commands` 返回全部 6 个扩展命令，`setStatus` 显示 `ready undo:0 redo:0` |
| `--no-session`（1.10.0 二进制，当次记录） | 当时按既有设计 fail-closed：`recovery required: 私有 store 不能位于 workspace 内`；当前版本已改为工作区外私有存储，并可在重启后恢复文件历史。 |

端到端检查使用 1.10.0 的 `DefaultResourceLoader` 加载包根目录（`package.json` 的 `pi.extensions` 指向 `extensions/pi-undo.ts`），验证 TypeScript 转译、`../src/*.ts` 相对导入与 `proper-lockfile` 解析；随后通过 `createAgentSession` + faux provider 完成一轮写入、撤销与重做。

跳过项与 1.9.0 一致：需要 `PI_UNDO_DIFF_BENCH`、`PI_UNDO_TREE_BENCHMARK`、`PI_UNDO_READ_ONLY_BENCH_CWD`、`PI_UNDO_MEMORY_BENCHMARK`、`PI_UNDO_PACK_MEMORY_BENCHMARK` 的基准，`large-workspace` 基准，以及需要 `PI_UNDO_RUN_RESIDENT_LIVE=1` 的常驻扫描 smoke；其余是平台条件跳过（非 darwin／win32）。

## 1.9.0 → 1.10.0 变更核对

逐行比较 1.9.0 与 1.10.0 的扩展类型、运行器与 SDK：

- `core/extensions/runner.d.ts`、`session-manager.d.ts` 无变化；`types.d.ts` 只新增 `PendingNamespace`、`SystemPromptModel` 与 `pi.registerPendingNamespace()`／`pi.getPendingNamespaces()`，都是增量接口。pi-undo 不注册工具与 provider，不使用 `reachesTools`，与 1.10.0 的 codemode 破坏性变更（`reachesTools` 返回空列表）无关。
- 1.9.1 在系统提示中加入 `model` 段，1.10.0 修正扩展在模型切换后仍看到旧模型的问题；pi-undo 的 `before_agent_start` 只做基线捕获，不读取也不改写系统提示。
- `SessionManager`、`SettingsManager` 的公开方法未变（仅新增 Radius 引导标记）；pi-undo 只通过 `ExtensionContext.sessionManager` 读树与路径。
- `file-mutation-queue` 改为按平台大小写归一化路径键，`loader` 改为按 `getResourcePathKey` 去重扩展路径，都是 Windows／符号链接场景的修正；macOS 上的加载与写入路径不变。
- 真实加载器仍按 `pi.extensions` 从包根目录加载 `extensions/pi-undo.ts`，TypeScript 转译与 `../src/*.ts` 导入正常。

## 边界说明

- 历史验证中的 `--no-session` 曾提示 `recovery required: 私有 store 不能位于 workspace 内`。这是当时版本的 fail-closed 设计；当前版本已支持工作区外私有存储和跨重启的撤销/重做历史，但无会话对话本身仍不保存，重启前轮次只更新文件。正常会话（`--session-dir` 或默认会话目录）下状态为 `ready undo:0 redo:0`。
- 验证过程中在真实 TUI 会话里出现一次工具调用被拒绝：`无法确认写入锁仍由有效租约持有`，同一环境下随后的调用全部正常。该提示来自 `lock_timeout` 的 fail-closed 分支，`tool-writes-v1` 栅栏是跨进程共享的，未能在离线用例中复现；完整测试、真实加载器与 CLI 检查均未出现该问题。

## 剩余限制

未在 Windows 和 Linux 上重复完整测试。TUI 对话框栈只在类型与调用路径上验证，未做人工交互回归。1.9.0 的历史记录见 [pi-1.9.0-validation.md](pi-1.9.0-validation.md)。
