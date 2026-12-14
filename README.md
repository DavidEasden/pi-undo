# pi-undo

给 [Pi](https://github.com/badlogic/pi-mono) 增加按轮次撤销和重做的能力。它记录对话边界和可核验的文件写入，重启后可以继续使用历史。无需提交代码，也不会回退 Git 提交。

## 安装

需要 Pi 1.2.0 或更高版本、Node.js 22.19.0 或更高版本，以及可在 PATH 中找到的 Git。无 Git 环境可以在新会话中使用文件后端。

```bash
pi install npm:@davideasden/pi-undo
```

安装后重启 Pi。使用多个窗口时，请先结束正在进行的写入，然后一起重启。发布包包含 macOS、Linux 和 Windows 的 arm64 与 x64 原生助手，也支持 TypeScript 回退。

在没有 Git 的工作区启动新会话可用 `PI_UNDO_SNAPSHOT_BACKEND=files pi`。后端随会话固定。文件后端只读工作区内的 `.gitignore`，请先检查敏感文件的忽略规则。[两种后端的范围与权限](docs/operations.md#不使用-git-的文件快照)

## 常用操作

完成一轮修改后，用 `/diff` 查看变化，`/undo` 撤回该轮，`/redo` 重做。纯聊天、只读请求和只发图片的请求各算一轮。纯图片输入同样会跟踪工具写入。撤销后的编辑器回填只支持文字。

| 命令 | 行为 |
| --- | --- |
| `/undo` | 撤回最近一轮的对话和已核验改动。Agent 运行中会请求中止并等待结算 |
| `/redo` | 重做最近一次撤销。中间只有聊天或只读请求时，可以只恢复文件 |
| `/diff`、`/diff N` | 查看最近一轮或倒数第 N 轮的已保存差异 |
| `/undo-checkpoint` | 查看和确认工具执行期间需要补记的文件 |
| `/undo-cancel` | 请求安全停止正在进行的撤销或重做 |
| `/undo-tree <节点 ID>` | 切换对话并保留文件，随后建立新的历史边界 |
| `/undo-reclaim <目录>` | 收回已正常关闭的子工作区 |
| `/undo-recover` | 当前轮次和检查点结算结束后，重新核验未完成事务并重建历史 |
| `/undo-storage` | 统计当前会话目录中两种后端的存储用量 |
| `/undo-gc --dry-run`、`/undo-gc` | 预估或清理当前工作区和后端的过期孤立对象及叶子缓存 |

Pi 原生 `/tree` 仍可使用。多窗口各自记录有写入凭据的文件。如果出现 `write_conflict`，默认保留文件和对话。愿意保留冲突文件、只撤销其余可核验文件时可以用 `/undo partial`。

操作期间的输入在完整成功后按顺序发送。操作取消、冲突或部分完成时，文字会放回编辑器，图片需要重新添加。关闭会话前请先处理仍在排队的输入。

## 存储与恢复

历史保存在会话目录的 `.pi-undo/`。请使用持久会话。Pi 1.10.0 使用 `--no-session` 时，扩展无法确认私有存储位于工作区之外，实测会进入 `recovery required`，无法记录撤销历史。

- `review_required` 表示有待确认文件，运行 `/undo-checkpoint` 查看。
- `history_paused` 表示历史边界已中断。下一轮成功后从新起点记录。
- `recovery_required` 表示事务需要核验。请保留工作区和会话备份，等当前轮次结束后运行 `/undo-recover`。直接删除 `.pi-undo` 可能丢失唯一的恢复副本。

手动清理时建议先运行 `/undo-gc --dry-run`。默认保留期为七天，可以设置 `PI_UNDO_GC_MIN_AGE_DAYS`。设置 `PI_UNDO_STORAGE_BUDGET_MIB` 后，`/undo-storage` 会显示预算和超额量。清理保留全部已发布清单及其引用、事务、恢复备份和 Git pack。历史很长时可回收量可能较小。[存储范围与故障处理](docs/operations.md)

## 更多资料

- [多窗口、Bash、手动补记、超时和恢复](docs/operations.md)
- [实现原理、源码安装、测试与性能基准](docs/architecture.md)
- [原生助手性能记录](docs/native-performance.md)
- [Pi 1.10.0 兼容验证记录](docs/pi-1.10.0-validation.md)

[MIT](LICENSE)
