import { performance } from "node:perf_hooks";

import type {
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	InputEvent,
	ToolCallEvent, ToolResultEvent,
	SessionBeforeTreeEvent as PiSessionBeforeTreeEvent,
	SessionTreeEvent as PiSessionTreeEvent,
} from "@earendil-works/pi-coding-agent";

import { isCheckpointAfterPending, type OperationResult, type SessionTreeEvent, type UndoController } from "../src/controller.ts";
import { browseDiff } from "../src/diff-ui.ts";
import { prepareCheckpointDiff, type DiffSource, sanitizeDisplayText } from "../src/diff-view.ts";
import { createPiUndoRuntime, type PiUndoRecoveryOptions } from "../src/pi-runtime.ts";
import { StatusReporter } from "../src/status-reporter.ts";
import { LocalToolDispatch } from "../src/local-tool-dispatch.ts";
import { toolPolicy } from "../src/tool-policy.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLockError } from "../src/workspace-lock.ts";
import type { ToolScope } from "../src/workspace-ownership.ts";
import type { StorageAction, StorageCommandMode } from "../src/storage-maintenance.ts";

export interface PiUndoRuntime {
	readonly controller: UndoController;
	readonly reporter: StatusReporter;
	readonly diffSource?: DiffSource;
	readonly toolWrites?: {
		enable(): void;
		launchBash?(id: string, input: unknown): Promise<void>;
		before(event: ToolCallEvent, builtin: boolean, signal?: AbortSignal, onWait?: (pid: number, detail?: string) => void, scope?: ToolScope,
			batchId?: string, exclusiveObservation?: boolean, observedDelegation?: boolean): Promise<{ block: true; reason: string } | undefined>;
		result(event: Pick<ToolResultEvent, "toolCallId" | "toolName" | "input" | "isError">): Promise<void>;
		end(id: string): Promise<void>;
	};
	readonly recovery?: { readonly reason?: string; readonly files?: number; readonly opId?: string };
	readonly recoveryBackups?: readonly string[];
	reclaim?(path: string): Promise<void>;
	storage?(action: StorageAction, mode?: StorageCommandMode, signal?: AbortSignal, memory?: number, details?: boolean, confirmation?: string, exclude?: string): Promise<string>;
	readonly preservedCurrent?: boolean;
	setCommandContext?(context: ExtensionCommandContext | undefined): void;
	isInternalNavigation?(): boolean;
	normalizeTreeEvent?(event: PiSessionTreeEvent): SessionTreeEvent;
	dispose?(lockDeadline?: () => number): Promise<void>;
}

export type PiUndoRuntimeFactory = (
	context: ExtensionContext,
	pi: ExtensionAPI,
	options?: PiUndoRecoveryOptions,
) => Promise<PiUndoRuntime>;

type DeferredImage = NonNullable<InputEvent["images"]>[number];

interface DeferredPrompt {
	readonly text: string;
	readonly images?: readonly DeferredImage[];
}

/** 序号直接绑定原路径。显示时转义而非删除控制字符，避免不同文件显示成同一选择。 */
function quoteCheckpointPath(path: string): string {
	return JSON.stringify(path).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
		(c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function createPiUndoExtension(runtimeFactory: PiUndoRuntimeFactory): (pi: ExtensionAPI) => void {
	return (pi) => {
		if (process.env.PI_SUBAGENT_CHILD === "1") {
			// pi-subagents 的 runner 子进程会加载 ambient extensions，并用该环境变量
			// 标记自身（其父扩展据此保持惰性）。pi-undo 只在主会话生效：避免子进程
			// 重复 capture 争用 workspace lock。没有可核验工具回执的子进程差异不会冒领。
			return;
		}
		const local = new LocalToolDispatch();
		let runtime: PiUndoRuntime | undefined;
		let runtimeContext: ExtensionContext | undefined;
		let generation = 0;
		let deferredPrompts: DeferredPrompt[] = [];
		let replaying: DeferredPrompt | undefined;
		let acceptedReplay: DeferredPrompt | undefined;
		let activeCommands = new Set<symbol>();
		let activeAction: "undo" | "redo" | "undo-checkpoint" | "storage" | undefined;
		let storageTask: { abort: AbortController; result: Promise<string> } | undefined;
		const stopStorage = async () => {
			const task = storageTask;
			if (!task) return;
			task.abort.abort();
			await task.result.catch(() => {}); // runStorage 负责报告结果；释放运行时前必须等锁归还。
		};
		let captureFailureNotified = false;
		let recoveryHintNotified = false;
		let clearTreeWatch: (() => void) | undefined;
		let conversationTarget: string | undefined;
		let initializing = false;
		let retryRecovery = false;
		let pendingDispose: PiUndoRuntime | undefined;
		const reportLockFailure = (context: ExtensionContext, error: WorkspaceLockError) => {
			retryRecovery = true;
			context.ui.notify(`pi-undo：${error.code === "lock_timeout" ? "busy" : error.code}，${error.message}。请稍后运行 /undo-recover。`, "warning");
		};

		const initialize = async (context: ExtensionContext, options: PiUndoRecoveryOptions = {}): Promise<boolean> => {
			if (initializing) return false;
			initializing = true;
			const previous = pendingDispose ?? runtime;
			try {
				clearTreeWatch?.();
				await stopStorage();
				if (previous?.dispose !== undefined) await previous.dispose(options.lockDeadline);
				else await previous?.controller.dispose?.();
				pendingDispose = undefined;
			} catch (error) {
				initializing = false;
				previous?.reporter.setRecoveryRequired(errorMessage(error));
				if (error instanceof WorkspaceLockError) {
					// 旧控制器已停止，不能继续接收输入；保留注销句柄供下次重试或关闭。
					pendingDispose = previous;
					runtime = undefined;
					reportLockFailure(context, error);
				} else context.ui.notify(`旧任务尚未安全结束：${errorMessage(error)}`, "error");
				return false;
			}
			const currentGeneration = ++generation;
			restoreDeferredPrompts(context);
			runtimeContext = context;
			deferredPrompts = [];
			replaying = undefined;
			acceptedReplay = undefined;
			activeCommands = new Set<symbol>();
			activeAction = undefined;
			captureFailureNotified = false;
			recoveryHintNotified = false;
			try {
				const next = await runtimeFactory(context, pi, { ...options, deferRootDiscovery: true });
				if (currentGeneration !== generation) return false;
				runtime = next;
				retryRecovery = false;
				next.toolWrites?.enable();
				if (next.toolWrites) local.install(pi, context.cwd, next.toolWrites.launchBash
					? async (id, input) => runtime?.toolWrites?.launchBash?.(id, input) : undefined);
				await next.controller.recover();
				const history = next.controller.history();
				if (history.locked) {
					next.reporter.setRecoveryRequired(
						next.controller.recoveryReason?.() ?? next.recovery?.reason ?? "pending journal",
						next.recovery,
					);
					if (next.recovery?.reason === "mutation_conflict") {
						context.ui.notify(
							"pi-undo 检测到外部文件冲突：请先备份工作区，停止其他写入程序，再检查事务后运行 /undo-recover",
							"error",
						);
					}
				} else {
					if (next.controller.isHistoryPaused?.()) next.reporter.setPhase("history_paused：等待新的成功检查点");
					else next.reporter.setReady(history.undoCount, history.redoCount);
					// 无工具回执的宿主才需要提前预热；正式工具链按需取基线。
					if (history.undoCount === 0 && history.redoCount === 0) next.controller.warmUp();
				}
				return true;
			} catch (error) {
				if (currentGeneration !== generation) return false;
				runtime = undefined;
				if (error instanceof WorkspaceLockError) reportLockFailure(context, error);
				new StatusReporter(context).setRecoveryRequired(errorMessage(error));
				return false;
			} finally {
				initializing = false;
			}
		};

		const dispatchDeferredPrompt = (active: PiUndoRuntime, expectedGeneration: number): void => {
			if (
				initializing || expectedGeneration !== generation || runtime !== active || activeCommands.size > 0 ||
				replaying !== undefined || deferredPrompts.length === 0 || active.controller.history().locked
			) return;
			const prompt = deferredPrompts[0]!;
			replaying = prompt;
			acceptedReplay = undefined;
			queueMicrotask(() => {
				if (initializing || expectedGeneration !== generation || runtime !== active || replaying !== prompt) return;
				try {
					pi.sendUserMessage(prompt.images === undefined || prompt.images.length === 0
						? prompt.text
						: [{ type: "text" as const, text: prompt.text }, ...prompt.images]);
				} catch (error) {
					replaying = undefined;
					acceptedReplay = undefined;
					deferredPrompts.shift();
					restoreEditorText(runtimeContext, prompt.text);
					runtimeContext?.ui.notify(`Unable to replay queued prompt: ${errorMessage(error)}`, "warning");
				}
			});
		};

		const restoreDeferredPrompts = (context: ExtensionContext | undefined): void => {
			if (deferredPrompts.length === 0) return;
			const prompts = deferredPrompts.splice(0);
			replaying = undefined;
			acceptedReplay = undefined;
			restoreEditorText(context, prompts.map((prompt) => prompt.text).join("\n\n"));
			if (prompts.some((prompt) => (prompt.images?.length ?? 0) > 0)) {
				context?.ui.notify("Queued prompt text restored; image attachments must be reattached", "warning");
			}
		};

		const resumeDeferredPrompts = (
			active: PiUndoRuntime,
			expectedGeneration: number,
			lockedReason: string,
		): void => {
			if (expectedGeneration !== generation || runtime !== active) return;
			const history = active.controller.history();
			if (history.locked) {
				active.reporter.setRecoveryRequired(
					active.controller.recoveryReason?.() ?? lockedReason,
				);
				restoreDeferredPrompts(runtimeContext);
			} else {
				if (active.controller.isHistoryPaused?.()) active.reporter.setPhase("history_paused：等待新的成功检查点");
				else active.reporter.setReady(history.undoCount, history.redoCount);
				dispatchDeferredPrompt(active, expectedGeneration);
			}
		};

		const selectReview = async (args: string, context: ExtensionCommandContext, active: PiUndoRuntime,
			commandGeneration: number, undo: boolean): Promise<boolean | undefined> => {
			const preview = active.controller.manualPreview?.();
			if (!preview || !active.controller.confirmManual) {
				context.ui.notify("当前轮次没有可以补记的文件。", "info"); return;
			}
			const empty = preview.files.length === 0;
			const usage = `/${undo ? "undo" : "undo-checkpoint"} ${preview.id} ${empty ? "none" : "all（可换成序号或 none）"}`;
			let selection: string | undefined;
			if (!args.trim()) {
				const lines = preview.files.map((f, i) => `${i + 1}. ${f.status} ${quoteCheckpointPath(f.path)}`);
				context.ui.notify(empty ? "本轮没有可核验的文件，跳过会保留全部文件，仅撤对话。" :
					`已确认的 ${active.controller.listCheckpoints().at(-1)?.changedPaths.length ?? 0} 个文件会随本轮撤回。另选待确认文件：\n${lines.join("\n")}`, "info");
				if (context.mode !== "tui") { context.ui.notify(`${undo ? "review_required " : ""}确认方式：${usage}`, "info"); return; }
				selection = empty ? await context.ui.input("输入「跳过」保留文件，Esc 取消")
					: await context.ui.input("选哪些文件？输入序号、全部或跳过，Esc 取消", "例如 1,3");
				if (runtime !== active || generation !== commandGeneration) return;
				if (!selection?.trim()) { context.ui.notify("已取消补点，文件和历史未变。", "info"); return; }
			} else {
				const [id, ...parts] = args.trim().split(/\s+/);
				if (id !== preview.id || !parts.length) { context.ui.notify(`确认编号不匹配或缺少选择，请先运行 /undo-checkpoint。用法：${usage}`, "warning"); return; }
				selection = parts.join(" ");
			}
			const value = selection.trim();
			const indexes = value === "none" || value === "跳过" ? [] : !empty && (value === "all" || value === "全部") ? preview.files.map((_, i) => i + 1)
				: value.split(/\s*[,，]\s*/).map((s) => /^[1-9]\d*$/.test(s) ? Number(s) : 0);
			if (indexes.some((i) => i < 1 || i > preview.files.length) || new Set(indexes).size !== indexes.length) {
				context.ui.notify("文件序号无效或重复，未补记。", "warning"); return;
			}
			if (runtime !== active || generation !== commandGeneration) return;
			const result = await active.controller.confirmManual(preview.id, indexes.map((i) => preview.files[i - 1]!.path));
			if (runtime !== active || generation !== commandGeneration) return;
			if (result.code === "ok" && undo) return true;
			if (result.code === "ok") context.ui.notify(indexes.length ? `已为本轮补记 ${indexes.length} 个文件的撤销点，未修改文件。` : "已跳过待确认文件。", "info");
			else if (result.code === "busy") context.ui.notify(`未补记（busy）：${result.message ?? "操作尚未结束"}，请稍后重试。`, "warning");
			else if (result.code === "recovery_required") context.ui.notify("补点状态需要核验，未修改文件；请运行 /undo-recover。", "error");
			else context.ui.notify(`未补记（${result.code}）：轮次、文件版本或工作区边界已变化，或现场无法核验；未修改文件。`, "warning");
		};

		const runCommand = async (
			action: "undo" | "redo",
			context: ExtensionCommandContext,
			args = "",
		): Promise<void> => {
			const active = runtime;
			const commandGeneration = generation;
			if (active === undefined || initializing) {
				context.ui.notify("pi-undo session unavailable", "warning");
				return;
			}
			if (activeAction === "storage") { context.ui.notify("存储维护中，请稍后重试", "warning"); return; }
			if (activeAction === "undo-checkpoint") { context.ui.notify("正在确认补点，请稍后重试", "warning"); return; }
			const commandToken = Symbol(action);
			const commandSet = activeCommands;
			// 只有当前执行命令能安装/清理导航上下文；busy 的第二个命令不得覆盖或清空它。
			const ownsCommandContext = commandSet.size === 0;
			commandSet.add(commandToken);
			if (ownsCommandContext) activeAction = action;
			if (ownsCommandContext) active.reporter.setPhase(action === "undo" ? "undoing" : "redoing");
			if (ownsCommandContext) active.setCommandContext?.(context);
			const commandStarted = performance.now();
			let result: OperationResult;
			try {
				const partial = action === "undo" && args.trim() === "partial";
				const explicit = action === "undo" && !partial && args.trim() !== "";
				result = explicit ? { code: "review_required", changedFiles: 0 }
					: action === "undo" ? await active.controller.undo(partial) : await active.controller.redo();
				if (ownsCommandContext && action === "undo" && result.code === "review_required" &&
					commandGeneration === generation && runtime === active) {
					active.reporter.endOperation();
					activeAction = "undo-checkpoint";
					if (!await selectReview(partial ? "" : args, context, active, commandGeneration, true) ||
						commandGeneration !== generation || runtime !== active) {
						commandSet.delete(commandToken);
						if (commandGeneration === generation && runtime === active) restoreDeferredPrompts(runtimeContext);
						resumeDeferredPrompts(active, commandGeneration, "review_required");
						return;
					}
					activeAction = "undo";
					result = await active.controller.undo(partial);
				}
			} catch (error) {
				if (ownsCommandContext && commandGeneration === generation && runtime === active) restoreDeferredPrompts(runtimeContext);
				throw error;
			} finally {
				if (ownsCommandContext) active.setCommandContext?.(undefined);
				commandSet.delete(commandToken);
				if (commandSet === activeCommands && commandSet.size === 0) activeAction = undefined;
			}
			if (commandGeneration !== generation || runtime !== active) return;
			const history = active.controller.history();
			if (history.locked && result.code === "busy") {
				result = {
					...result,
					code: "recovery_required",
					message: active.controller.recoveryReason?.() ?? "pending journal",
				};
			}
			if (!ownsCommandContext) {
				context.ui.notify(`${result.code} files:${result.changedFiles}`, "warning");
				return;
			}
			active.reporter.result(result, performance.now() - commandStarted);
			if (result.code === "recovery_required" && !recoveryHintNotified) {
				recoveryHintNotified = true;
				context.ui.notify("pi-undo: run /undo-recover to retry recovery", "info");
			}
			const hasDeferredPrompt = deferredPrompts.length > 0 || replaying !== undefined;
			// 仅完整提交可重放。提前清空等待队列，避免稍后的 agent_settled 再次派发。
			if (result.code !== "ok" || result.retainedFiles) restoreDeferredPrompts(runtimeContext);
			if (
				action === "undo" && result.code === "ok" && !result.retainedFiles && result.refillPrompt !== undefined &&
				!hasDeferredPrompt
			) active.reporter.refillPrompt(result.refillPrompt);
			resumeDeferredPrompts(active, commandGeneration, result.message ?? result.code);
		};

		const runDiff = async (args: string, context: ExtensionCommandContext): Promise<void> => {
			const active = runtime;
			if (active === undefined || active.diffSource === undefined) {
				context.ui.notify("pi-undo session unavailable", "warning");
				return;
			}
			const checkpoints = active.controller.listDiffCheckpoints?.() ?? active.controller.listCheckpoints();
			if (checkpoints.length === 0) {
				context.ui.notify("No recorded Agent runs to diff", "info");
				return;
			}
			const trimmed = args.trim();
			const position = trimmed === "" ? 1 : Number(trimmed);
			if (!Number.isInteger(position) || position < 1 || position > checkpoints.length) {
				context.ui.notify(`Invalid run number; recorded runs: ${checkpoints.length}`, "warning");
				return;
			}
			// 1 = 最近一次 run（栈顶）。
			const checkpoint = checkpoints[checkpoints.length - position]!;
			const uncertain = (checkpoint.review?.length ?? 0) + (checkpoint.unverifiedCount ?? 0);
			const label = runLabel(checkpoint.rawPrompt, position) + (checkpoint.review?.length
				? `（含 ${checkpoint.review.length} 个${checkpoint.reviewOptional ? "可补记" : "待确认"}文件）` : "") +
				(checkpoint.unverifiedCount ? `（另有 ${checkpoint.unverifiedCount} 项来源无法核验）` : "");
			try {
				let afterManifestId = checkpoint.afterManifestId;
				if (isCheckpointAfterPending(checkpoint)) {
					const materialized = await active.controller.materializeAfter?.(checkpoint);
					if (runtime !== active) return;
					if (materialized === undefined) {
						context.ui.notify("This run's after snapshot is still pending; try again after it settles", "warning");
						return;
					}
					afterManifestId = materialized;
				}
				const diff = await prepareCheckpointDiff(active.diffSource, {
					beforeManifestId: checkpoint.beforeManifestId,
					afterManifestId,
					changedPaths: checkpoint.review ? [...checkpoint.changedPaths, ...checkpoint.review.map((f) => f.path)].sort() : checkpoint.changedPaths,
				});
				if (runtime !== active) return;
				if (diff.files.length === 0) {
					if (uncertain) context.ui.notify(`本轮没有可核验的文件差异，另有 ${uncertain} 项来源未确认。`, "warning");
					else context.ui.notify(checkpoint.review ? "本轮没有可核验的文件差异。" : "This run changed no files", "info");
				} else if (context.mode === "tui") {
					await browseDiff(context, label, diff, () => runtime === active);
				} else {
					const summary = await diff.summary();
					if (runtime === active) context.ui.notify(`${label} — ${summary}`, "info");
				}
			} catch (error) {
				if (runtime === active) context.ui.notify(`Unable to load diff: ${sanitizeDisplayText(errorMessage(error), 120)}`, "error");
			}
		};

		pi.registerCommand("undo", {
			description: "Undo the last completed Agent run",
			handler: async (args: string, context: ExtensionCommandContext) => runCommand("undo", context, args),
		});
		pi.registerCommand("redo", {
			description: "Redo the last undone Agent run",
			handler: async (_args: string, context: ExtensionCommandContext) => runCommand("redo", context),
		});
		pi.registerCommand("diff", {
			description: "Review files changed by an Agent run (latest, or /diff N)",
			handler: async (args: string, context: ExtensionCommandContext) => runDiff(args, context),
		});
		pi.registerCommand("undo-checkpoint", {
			description: "提前选择当前撤销点中待确认的文件",
			handler: async (args: string, context: ExtensionCommandContext) => {
				const active = runtime, commandGeneration = generation;
				if (!active || initializing || activeCommands.size || !context.isIdle()) {
					context.ui.notify("请在当前轮次和撤回操作结束后补记", "warning"); return;
				}
				if (active.controller.history().locked) {
					context.ui.notify("恢复事务尚未完成，不能补点；请先运行 /undo-recover", "warning"); return;
				}

				const commandSet = activeCommands, token = Symbol("undo-checkpoint");
				commandSet.add(token);
				activeAction = "undo-checkpoint";
				try {
					await selectReview(args, context, active, commandGeneration, false);
				} finally {
					commandSet.delete(token);
					if (commandSet === activeCommands) activeAction = undefined;
					resumeDeferredPrompts(active, commandGeneration, active.controller.recoveryReason?.() ?? "history_paused");
				}
			},
		});
		const runStorage = async (action: StorageAction, context: ExtensionCommandContext, mode: StorageCommandMode = "objects", memory?: number, details?: boolean, confirmation?: string, exclude?: string) => {
			const active = runtime;
			if (!active?.storage || initializing || activeCommands.size || !context.isIdle() || active.controller.isCheckpointPending?.()) {
				context.ui.notify("请在当前轮次和操作结束后检查存储。", "warning");
				return;
			}
			const commandSet = activeCommands, token = Symbol("storage");
			commandSet.add(token);
			activeAction = "storage";
			const abort = new AbortController();
			const currentGeneration = generation;
			active.reporter.startOperation(action === "usage" ? "undo-storage" : "undo-gc");
			active.reporter.setOperationPhase(action === "usage" ? "统计存储" : "检查存储");
			try {
				storageTask = { abort, result: active.storage(action, mode, abort.signal, memory, details, confirmation, exclude) };
				const report = await storageTask.result;
				if (runtime === active) context.ui.notify(report, "info");
			} catch (error) {
				if (runtime === active) context.ui.notify("存储操作停止，" + (error instanceof WorkspaceLockError ?
					"busy，请稍后重试" : sanitizeDisplayText(errorMessage(error), 160)), "warning");
			} finally {
				commandSet.delete(token);
				active.reporter.endOperation();
				if (commandSet === activeCommands) {
					storageTask = undefined;
					activeAction = undefined;
					if (!initializing) resumeDeferredPrompts(active, currentGeneration, "存储操作停止");
				}
			}
		};
		pi.registerCommand("undo-storage", {
			description: "统计当前会话目录的存储，--all 汇总标准会话，--all --details 列出 Git 根库明细",
			handler: async (args, context) => {
				const flags = args.trim().split(/\s+/).filter(Boolean).sort().join(" ");
				if (!["", "--all", "--all --details"].includes(flags)) {
					context.ui.notify("用法 /undo-storage [--all [--details]]", "warning"); return;
				}
				await runStorage("usage", context, flags ? "usage-all" : "objects", undefined, flags.includes("--details"));
			},
		});
		const storageModes = new Map<string, StorageCommandMode>([
			["", "objects"], ["--compact", "compact"], ["--temp", "temp"], ["--dedup", "dedup"],
			["--all --dedup", "dedup-all"], ["--all --optimize", "optimize-all"],
			["--all --physical", "physical-all"], ["--all --cache", "cache-all"], ["--all --baseline", "baseline-all"],
			["--all --delta", "delta-all"], ["--all --orphaned", "orphaned-all"], ["--all --slim", "slim-all"], ["--all --repack", "repack-all"], ["--all --deep --optimize", "deep-all"],
		]);
		pi.registerCommand("undo-gc", {
			description: "清理孤立对象和缓存，--compact 压缩清单，--temp 清理 Git 临时文件，--dedup [--all] 去重，--physical --all [--exclude 关键词] 优化 Git 实际占用，--optimize --all [--deep] 优化全部会话，--slim --all 精简 Git 历史，--delta --all 预演历史增量迁移，--baseline --all 核对原文件并精简未变副本，--cache --all 回收预制恢复包，--orphaned --all 预演失效工作区回收，--repack --all 仅重打包，--dry-run 预演，--details 显示重打包明细",
			handler: async (args, context) => {
				const argsList = args.trim().split(/\s+/).filter(Boolean);
				const skip = argsList.indexOf("--exclude");
				const exclude = skip < 0 ? undefined : argsList.splice(skip, 2)[1] ?? "";
				const confirm = argsList.indexOf("--confirm");
				const confirmation = confirm < 0 ? undefined : argsList.splice(confirm, 2)[1] ?? "";
				const index = argsList.indexOf("--memory");
				const value = index < 0 ? undefined : argsList.splice(index, 2)[1] ?? "";
				const memory = value === undefined ? undefined : Number(value);
				const flags = new Set(argsList);
				const preview = flags.delete("--dry-run");
				const details = flags.delete("--details");
				const mode = storageModes.get([...flags].sort().join(" "));
				const repack = mode === "physical-all" || mode === "deep-all" || mode === "repack-all" || mode === "slim-all" || mode === "baseline-all" || mode === "delta-all";
				const guarded = mode === "orphaned-all" || mode === "delta-all";
				if (!mode || flags.size + Number(preview) + Number(details) !== argsList.length || (details && !repack && mode !== "cache-all") ||
					(exclude !== undefined && (mode !== "physical-all" || !/^[^\s\p{C}/\\-][^\s\p{C}/\\]{0,127}$/u.test(exclude))) ||
					(confirmation !== undefined && (!guarded || preview || !/^[a-f0-9]{16}$/.test(confirmation))) ||
					(memory !== undefined && (!repack || !/^[1-9]\d*$/.test(value!) || memory < 128 || memory > 4096))) {
					context.ui.notify("用法 /undo-gc [--compact | --temp | --dedup [--all] | --physical --all [--exclude 关键词] | --optimize --all [--deep] | --repack --all | --slim --all | --baseline --all | --delta --all [--confirm 确认码] | --cache --all | --orphaned --all [--confirm 确认码]] [--dry-run]；物理优化、深度优化、精简或重打包可加 --details 和 --memory 128～4096，缓存可加 --details", "warning"); return;
				}
				await runStorage(preview || (guarded && !confirmation) ? "preview" : "collect", context, mode, memory, details, confirmation, exclude);
			},
		});
		pi.registerCommand("undo-reclaim", {
			description: "收回已关闭的子工作区：/undo-reclaim <相对目录>",
			handler: async (args: string, context: ExtensionCommandContext) => {
				const active = runtime, path = args.trim();
				if (!path) { context.ui.notify("用法：/undo-reclaim <子工作区相对目录>", "info"); return; }
				if (!active?.reclaim || initializing || activeCommands.size || !context.isIdle()) {
					context.ui.notify("请在当前操作完成后再收回子工作区。", "warning"); return;
				}
				try {
					await active.reclaim(path);
					if (runtime === active) context.ui.notify(`已收回 ${quoteCheckpointPath(path)}，未修改文件或历史。`, "info");
				} catch (error) {
					context.ui.notify(`未收回子工作区：${error instanceof WorkspaceLockError && error.code === "lock_timeout" ? "busy " : ""}${sanitizeDisplayText(errorMessage(error), 120)}`, "warning");
				}
			},
		});
		pi.registerCommand("undo-tree", {
			description: "仅切换对话，保留当前文件：/undo-tree <节点 ID>",
			handler: async (args: string, context: ExtensionCommandContext) => {
				const target = args.trim();
				if (!target || !context.sessionManager.getEntry(target)) {
					context.ui.notify("请输入当前会话的节点 ID：/undo-tree <节点 ID>", "warning"); return;
				}
				if (!runtime || initializing || conversationTarget || activeCommands.size || !context.isIdle()) {
					context.ui.notify("请在当前操作完成后再切换对话。", "warning"); return;
				}
				conversationTarget = target;
				try { await context.navigateTree(target, { summarize: false }); }
				finally { conversationTarget = undefined; }
			},
		});
		pi.registerCommand("undo-cancel", {
			description: "安全停止正在执行的撤回、重做或存储维护",
			handler: async (_args: string, context: ExtensionCommandContext) => {
				if (storageTask) {
					storageTask.abort.abort();
					context.ui.notify("已请求停止存储操作，正在等待当前步骤结束", "info");
					return;
				}
				const requested = runtime?.controller.cancelOperation?.() ?? false;
				context.ui.notify(requested ? "已请求停止，正在等待写入结束并恢复一致状态" : "当前没有可取消的撤回操作", "info");
			},
		});
		pi.registerCommand("undo-recover", {
			description: "Re-run pi-undo recovery and refresh undo history",
			handler: async (_args: string, context: ExtensionCommandContext) => {
				if (initializing || activeCommands.size > 0 || !context.isIdle() || runtime?.controller.isCheckpointPending?.()) {
					context.ui.notify("pi-undo：请等待当前轮次、检查点结算和操作结束后再恢复。", "warning");
					return;
				}
				// 显式恢复还会接管不在执行中的其他会话遗留事务。
				let deadline: number | undefined;
				if (!await initialize(context, {
					recoverForeignSessions: true, lockDeadline: () => deadline ??= Date.now() + COMMAND_LOCK_WAIT_MS,
				})) return;
				const active = runtime;
				if (active === undefined) return;
				const history = active.controller.history();
				const backups = active.recoveryBackups ?? [];
				const backupDetail = backups.length === 0 ? "" : `；旧事务备份：${backups.join("、")}`;
				if (history.locked) {
					const reason = active.controller.recoveryReason?.() ?? "pending journal";
					const detail = active.recovery?.opId === undefined ? "" : `（op:${active.recovery.opId}）`;
					const hint = reason === "foreign_session_unavailable" || reason === "foreign_session_invalid" || reason === "foreign_session_changed"
						? "原会话文件缺失、损坏或已被替换，且仍有未完成的文件操作；已保留全部恢复材料，请恢复原 session JSONL 后重试"
						: reason === "foreign_snapshot_backend_mismatch"
							? "旧事务属于另一快照后端；请打开原会话运行 /undo-recover，不要删除恢复材料"
						: reason === "nested_workspace_conflict"
							? "旧事务涉及已独立管理的子目录，未重放或拆分；请保留父子会话、工作区和事务材料后检查"
						: reason === "workspace_ownership_unavailable"
							? "无法核实子工作区边界；请检查原 Pi 配置目录中的工作区登记数据后重试"
						: reason === "preserve_current_failed"
							? "保留当前文件的备份未能安全完成；请检查磁盘空间、访问权限和并发写入后再次运行 /undo-recover，旧恢复材料不会被丢弃"
							: reason === "foreign_recovery_failed"
								? "旧事务恢复或备份失败；请检查 .pi-undo 目录的访问权限、磁盘空间及事务记录后重试"
								: "仍有无法安全恢复的文件或会话冲突；请保留工作区和恢复材料，停止其他写入程序后检查该事务";
					context.ui.notify(`pi-undo：恢复未完成 ${reason}${detail}；${hint}${backupDetail}`, "warning");
					return;
				}
				context.ui.notify(
					`pi-undo: recovery complete (undo:${history.undoCount} redo:${history.redoCount})${backupDetail}` +
					(active.preservedCurrent === true ? "；已保留当前文件并建立新的撤回起点，旧历史保存在备份中" : ""),
					"info",
				);
			},
		});

		const notifyCaptureFailure = (active: PiUndoRuntime, context: ExtensionContext): void => {
			if (!active.controller.captureFailed() || captureFailureNotified) return;
			captureFailureNotified = true;
			const reason = active.controller.captureFailureReason();
			context.ui.notify(`输入前快照失败${reason ? `（${reason}）` : ""}，本轮不可撤回。若工作区身份已变化，请运行 /undo-recover。`, "warning");
		};
		pi.on("session_start", async (_event: unknown, context: ExtensionContext) => { await initialize(context); });
		pi.on("input", async (event: InputEvent, context: ExtensionContext) => {
			const active = runtime;
			if (initializing) {
				restoreEditorText(context, event.text);
				return { action: "handled" as const };
			}
			if (active === undefined) return { action: "continue" as const };
			const inputContext = { streaming: event.streamingBehavior !== undefined, hasImages: !!event.images?.length };
			const result = active.controller.beginInput !== undefined
				? active.controller.beginInput(event.text, inputContext)
				: await active.controller.prepareInput(event.text, inputContext);
			const replay = replaying;
			if (result.action === "defer") {
				if (replay !== undefined && event.source === "extension" && samePrompt(event.text, event.images, replay)) {
					replaying = undefined;
					acceptedReplay = undefined;
					active.reporter.setPhase(`${activeAction ?? "operation"} queued:${deferredPrompts.length}`);
					return { action: "handled" as const };
				}
				if (event.text.trimStart().startsWith("/")) {
					restoreEditorText(context, event.text);
					context.ui.notify("Command input preserved until undo/redo completes", "info");
					return { action: "handled" as const };
				}
				deferredPrompts.push({
					text: event.text,
					...(event.images === undefined ? {} : { images: event.images.map((image) => ({ ...image })) }),
				});
				active.reporter.setPhase(`${activeAction ?? "operation"} queued:${deferredPrompts.length}`);
				return { action: "handled" as const };
			}
			if (replay !== undefined && event.source === "extension" && samePrompt(event.text, event.images, replay)) {
				if (result.action === "continue") {
					acceptedReplay = replay;
				} else {
					removeDeferredPrompt(deferredPrompts, replay);
					replaying = undefined;
					acceptedReplay = undefined;
					restoreEditorText(context, replay.text);
					if ((replay.images?.length ?? 0) > 0) {
						context.ui.notify("Queued prompt text restored; image attachments must be reattached", "warning");
					}
				}
			}
			if (result.action === "continue" && (event.text.length > 0 || inputContext.hasImages) && !inputContext.streaming) {
				captureFailureNotified = false;
				if (active.controller.beginInput === undefined) notifyCaptureFailure(active, context);
			}
			return result;
		});
		pi.on("message_end", async (event, context: ExtensionContext) => {
			if (event.message.role !== "user") return;
			const active = runtime;
			const messageGeneration = generation;
			if (active === undefined || active.controller.commitInput === undefined) return;
			const wasHistoryPaused = active.controller.isHistoryPaused?.() === true;
			await active.controller.commitInput(context.signal);
			if (runtime !== active || generation !== messageGeneration) return;
			if (wasHistoryPaused) active.reporter.setPhase("checkpoint_pending：本轮结束后恢复历史");
			notifyCaptureFailure(active, context);
		});
		pi.on("before_agent_start", async (event: BeforeAgentStartEvent) => {
			// pi 1.2+ 还会为 extension-triggered custom run 派发此事件；这种 run
			// 没有 input 阶段，不应被当成一个可撤回的用户 Agent run。
			if (event.messageType === "custom") return;
			const active = runtime;
			const startGeneration = generation;
			if (active === undefined) return;
			await active.controller.beforeAgentStart();
			const replay = replaying;
			if (
				runtime === active && generation === startGeneration && replay !== undefined &&
				acceptedReplay === replay
			) {
				removeDeferredPrompt(deferredPrompts, replay);
				replaying = undefined;
				acceptedReplay = undefined;
			}
		});
		pi.on("tool_call", async (event, context) => {
			const observer = runtime?.toolWrites;
			if (observer === undefined && !retryRecovery) return;
			const leaf = context.sessionManager.getLeafEntry?.();
			const batch = leaf?.type === "message" && leaf.message.role === "assistant"
				? leaf.message.content.filter((c) => c.type === "toolCall") : [];
			const policy = toolPolicy(local.tools(pi), event, batch, local.owns("bash"));
			if ("skip" in policy) return;
			if (!observer) return { block: true, reason: "pi-undo：尚未安全完成恢复，请稍后运行 /undo-recover。" };
			if ("block" in policy) return policy;
			const enter = () => observer.before(event, policy.builtin, context.signal, (pid, detail) => {
				context.ui.notify(`pi-undo：${detail ?? `正在等待持锁的 Pi 进程（PID ${pid}）`}；期限内写入结束会自动继续${context.mode === "tui" ? "，按 Esc 可取消本轮" : ""}。`, "info");
			}, policy.scope, !event.parentToolCallId && batch.length ? leaf?.id : undefined,
				"exclusiveObservation" in policy && policy.exclusiveObservation, "observedDelegation" in policy && policy.observedDelegation);
			if (policy.builtin && (Array.isArray(policy.scope) || event.parentToolCallId) && local.owns(event.toolName) && "path" in event.input && typeof event.input.path === "string") {
				return local.defer(event, context.cwd, event.input.path, enter, (isError) => observer.result({ ...event, isError }));
			}
			return enter();
		});
		pi.on("tool_result", (event) => runtime?.toolWrites?.result(event));
		pi.on("tool_execution_end", (event) => {
			local.cancel(event.toolCallId);
			return runtime?.toolWrites?.end(event.toolCallId);
		});
		pi.on("agent_settled", (event, context) => {
			local.clear();
			const active = runtime;
			const settledGeneration = generation;
			if (active === undefined) return;
			const finishSettled = (): void => {
				if (runtime !== active || generation !== settledGeneration) return;
				notifyCaptureFailure(active, context);
				if (activeCommands.size === 0) resumeDeferredPrompts(
					active,
					settledGeneration,
					active.controller.recoveryReason?.() ?? "session state ambiguous",
				);
			};
			const failSettled = (error: unknown): void => {
				if (runtime !== active || generation !== settledGeneration) return;
				active.reporter.setRecoveryRequired(errorMessage(error));
				restoreDeferredPrompts(runtimeContext);
			};
		const settling = active.controller.agentSettled();
		// RPC/print 的正常调用仍保留“prompt 返回即检查点完成”的契约；用户中断的 run
		// 和交互式 TUI 则必须让生命周期事件立即返回，否则 Esc/树导航会被快照拖住。
		if (context.mode !== "tui" && !event.aborted) return settling.then(finishSettled, failSettled);
		void settling.then(finishSettled, failSettled);
		});
		pi.on("session_before_tree", async (event: PiSessionBeforeTreeEvent, context: ExtensionContext) => {
			if (!runtime && !initializing && !context.sessionManager.getSessionFile()) return;
			if (!runtime || initializing) {
				context.ui.notify("撤销状态暂不可用，请等待初始化或运行 /undo-recover。", "warning");
				return { cancel: true };
			}
			if (runtime.isInternalNavigation?.()) return undefined;
			const active = runtime;
			if (event.signal?.aborted) return { cancel: true };
			clearTreeWatch?.();
			let timer: ReturnType<typeof setInterval> | undefined;
			const clear = (): void => {
				if (timer !== undefined) clearInterval(timer);
				event.signal?.removeEventListener("abort", cancel);
				if (clearTreeWatch === clear) clearTreeWatch = undefined;
			};
			const cancel = (): void => { void active.controller.cancelTree?.().catch(() => {}); };
			clearTreeWatch = clear;
			event.signal?.addEventListener("abort", cancel, { once: true });
			const targetLeafId = event.preparation.targetId;
			const request = { targetLeafId, signal: event.signal };
			let result = await active.controller.beforeTree({ ...request, sessionOnly: conversationTarget === targetLeafId });
			if (result?.sessionOnlyAvailable && !event.signal?.aborted && runtime === active) {
				if (context.mode === "tui" && context.ui.confirm) {
					const accepted = await context.ui.confirm("无法同步恢复文件", "仅切换对话并保留当前文件？新分支将从下一轮开始记录撤销历史。");
					if (accepted && !event.signal?.aborted && runtime === active) {
						result = await active.controller.beforeTree({ ...request, sessionOnly: true });
					}
				} else context.ui.notify(`无法同步恢复文件。仅切换对话并保留现场：/undo-tree ${sanitizeDisplayText(targetLeafId, 100)}`, "warning");
			}
			if (result !== undefined || event.signal?.aborted || runtime !== active) {
				if (result?.busy && !event.signal?.aborted) context.ui.notify(`busy：${result.busy}，未切换对话。`, "warning");
				else if (result && !result.sessionOnlyAvailable && !event.signal?.aborted) {
					context.ui.notify(active.controller.history().locked ? "恢复事务尚未完成，请先运行 /undo-recover。" : "当前操作未完成或无法核验事务，未切换对话。", "warning");
				}
				await active.controller.cancelTree?.();
				clear();
				return { cancel: true };
			}
			// 摘要错误或其他扩展取消可能没有 session_tree；Pi 离开导航后才终结准备事务。
			timer = setInterval(() => {
				if (!context.isIdle()) return;
				clear();
				void active.controller.cancelTree?.().then(() => {
					resumeDeferredPrompts(active, generation, "tree_navigation_incomplete");
				});
			}, 100);
			timer.unref();
			return undefined;
		});
		pi.on("session_tree", async (event: PiSessionTreeEvent) => {
			const active = runtime;
			if (active?.isInternalNavigation?.()) return;
			const treeGeneration = generation;
			clearTreeWatch?.();
			await active?.controller.afterTree(active.normalizeTreeEvent?.(event) ?? {
				newLeafId: event.newLeafId,
				navigationTargetLeafId: event.summaryEntry === undefined ? event.newLeafId : event.summaryEntry.parentId,
			});
			if (active !== undefined && runtime === active && generation === treeGeneration) {
				resumeDeferredPrompts(
					active,
					treeGeneration,
					active.controller.recoveryReason?.() ?? "session state ambiguous",
				);
			}
		});
		pi.on("session_shutdown", async () => {
			local.clear();
			clearTreeWatch?.();
			generation += 1;
			await stopStorage();
			deferredPrompts = [];
			replaying = undefined;
			acceptedReplay = undefined;
			activeCommands = new Set<symbol>();
			activeAction = undefined;
			runtimeContext = undefined;
			retryRecovery = false;
			const previous = pendingDispose ?? runtime;
			if (previous?.dispose !== undefined) await previous.dispose();
			else await previous?.controller.dispose?.();
			await previous?.controller.cancelTree?.();
			previous?.reporter.clear();
			runtime = pendingDispose = undefined;
		});
	};
}

function samePrompt(
	text: string,
	images: readonly DeferredImage[] | undefined,
	prompt: DeferredPrompt,
): boolean {
	if (text !== prompt.text || (images?.length ?? 0) !== (prompt.images?.length ?? 0)) return false;
	return (images ?? []).every((image, index) => JSON.stringify(image) === JSON.stringify(prompt.images?.[index]));
}

function removeDeferredPrompt(prompts: DeferredPrompt[], prompt: DeferredPrompt): void {
	const index = prompts.indexOf(prompt);
	if (index >= 0) prompts.splice(index, 1);
}

function restoreEditorText(context: ExtensionContext | undefined, text: string): void {
	if (context === undefined || text.length === 0) return;
	const current = context.ui.getEditorText();
	if (current === text || current.startsWith(`${text}\n\n`)) return;
	context.ui.setEditorText(current.length === 0 ? text : `${text}\n\n${current}`);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function runLabel(rawPrompt: string, position: number): string {
	const singleLine = sanitizeDisplayText(rawPrompt, 1_000);
	const preview = singleLine.length > 48 ? `${singleLine.slice(0, 47)}…` : singleLine;
	return preview === "" ? `Run #${position}` : `Run #${position}: ${preview}`;
}

export default createPiUndoExtension(createPiUndoRuntime);
