# Pi 1.9.0 兼容验证记录

验证对象：`@davideasden/pi-undo` 当前工作树。

验证环境：Pi 1.9.0（`@earendil-works/pi-coding-agent@1.9.0`，npm 发布产物）、Node.js 23.11.1、macOS arm64。生命周期接口以 Pi 1.9.0 的 `dist/core/extensions/types.d.ts`、`runner.d.ts` 与 SDK 行为为准；测试使用离线 faux provider，不请求模型网络。

## 结论

pi-undo 无需改动源码即可在 Pi 1.9.0 上运行。1.7.0 → 1.9.0 期间扩展生命周期没有破坏性变化，pi-undo 依赖的命令注册、事件回调、会话树与 UI 接口全部保持兼容。

开发依赖与测试夹具已从 1.7.0 提升到 1.9.0；`peerDependencies` 仍为 `>=1.2.0`，运行时不绑定具体版本。

## 验证项目

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck`（`src`／`extensions`／`test`，对着 1.9.0 类型） | 通过 |
| `npm test` | 39 个测试文件通过、9 个跳过；1067 项通过、21 项跳过 |
| 真实加载器加载包目录（`DefaultResourceLoader` + `additionalExtensionPaths`） | 0 errors、0 warnings，注册 `undo`／`redo`／`diff`／`undo-cancel`／`undo-checkpoint`／`undo-recover` 与全部 11 个事件处理器 |
| 端到端（真实加载器从包目录加载 + faux provider） | run → `/undo` → `/redo`，文件内容与状态提示正确 |
| 真实 CLI（`pi --mode rpc`，1.9.0 二进制） | `get_commands` 返回全部 6 个扩展命令，`setStatus` 显示 `ready undo:0 redo:0` |

端到端检查使用 1.9.0 的 `DefaultResourceLoader` 加载包根目录（`package.json` 的 `pi.extensions` 指向 `extensions/pi-undo.ts`），验证 TypeScript 转译、`../src/*.ts` 相对导入与 `proper-lockfile` 解析；随后通过 `createAgentSession` + faux provider 完成一轮写入、撤销与重做。

跳过项与 1.4.0 一致：需要 `PI_UNDO_DIFF_BENCH`、`PI_UNDO_TREE_BENCHMARK`、`PI_UNDO_READ_ONLY_BENCH_CWD`、`PI_UNDO_MEMORY_BENCHMARK`、`PI_UNDO_PACK_MEMORY_BENCHMARK` 的基准，`large-workspace` 基准，以及需要 `PI_UNDO_RUN_RESIDENT_LIVE=1` 的常驻扫描 smoke；其余是平台条件跳过（非 darwin／win32）。

## 1.7.0 → 1.9.0 变更核对

逐行比较 1.7.0 与 1.9.0 的扩展类型与运行器：

- `core/extensions/runner.d.ts` 无变化；`core/extensions/types.d.ts` 的事件形状与命令上下文没有变化。
- 新增 `pi.appendUsage()` 与 `UsageRecord`，用于记录会话消息之外的模型用量；pi-undo 不上报模型用量，无影响。
- `ToolInfo` 新增 `outputSchema` 字段，属于增量信息；pi-undo 只注册工具事件，不读取 `ToolInfo`。
- `ProviderModelConfig` 等类型改为从 `core/provider-composer.ts` 重新导出，是类型位置调整；pi-undo 不注册 provider。
- `SessionManager` 新增 `getCustomSessionDir()`，`SessionManager.open(path)` 省略 `sessionDir` 时改为在会话 cwd 的默认目录创建新会话；pi-undo 只通过 `ExtensionContext.sessionManager` 读取树与路径，不调用 `SessionManager.open`。
- 1.8.0 的 `getShellConfig()` 命令传输方式变更只影响直接 spawn shell 的扩展；pi-undo 不调用该 API。
- 模型目录、MCP、codemode、llama.cpp 等变更与 pi-undo 无关。

## 边界说明

- `--no-session` 下 pi-undo 会提示 `recovery required: 私有 store 不能位于 workspace 内`。用 1.7.0 CLI 复现结果相同，属于既有的 fail-closed 设计：没有会话目录时无法证明私有快照 store 位于工作区之外，因此不记录撤回历史。
- 正常会话（`--session-dir` 或默认会话目录）下状态为 `ready undo:0 redo:0`，命令注册与事件绑定均正常。

## 剩余限制

未在 Windows 和 Linux 上重复完整测试。TUI 对话框栈只在类型与调用路径上验证，未做人工交互回归。1.4.0 的历史记录见 [pi-1.4.0-validation.md](pi-1.4.0-validation.md)，1.10.0 的记录见 [pi-1.10.0-validation.md](pi-1.10.0-validation.md)。
