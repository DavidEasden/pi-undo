import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { canonicalJson, checksum } from "./encoding.ts";
import {
	allCompleted, checkOperation, createOperationScope, currentOperationContext, runWithOperationContext, operationFailure, isUnconfirmedExit,
	configuredTimeout, operationHasUnconfirmedExit, rethrowOperationFailure, retryableCapture, withCaptureRetry, withRecoveryBudget,
	type CaptureStats, type OperationScope, type ProcessDiagnostic,
} from "./operation-context.ts";
import type {
	CheckpointRecord,
	CursorState,
	ManifestId,
	OperationDescriptor,
	PathVersion,
	ResultCode,
	SessionFileIdentity,
	SnapshotManifest,
} from "./model.ts";
import type { ManualDraft, ManualFile, ManualPreview } from "./manual-checkpoint.ts";
import type { RunWrites } from "./session-file-writes.ts";
import { WriteConflict } from "./write-checkpoint.ts";
import { applyDecision, reviewDecision } from "./review.ts";
import { asFileRedo, preservesFileRedo, projectHistory } from "./history-projection.ts";
import {
	createCheckpoint, createCursor, createTreeCursor, InputRun, nearestFileBoundary, type RunCompletion, type StagedRun,
} from "./checkpoint-run.ts";
import { WriteProofError } from "./write-proof-error.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLockError } from "./workspace-lock.ts";
import type { MutationFence } from "./workspace-ownership.ts";
import type { RestorePlan, RestoreResult } from "./restore-engine.ts";
import type { CaptureDiagnostic } from "./snapshot-store.ts";

const EMPTY_SCOPE_COVERAGE = `paths:${checksum(canonicalJson([]))}`;

/** 快速结算最多按路径捕获的文件数；超过后退回完整结算。 */
const MAX_SCOPED_SETTLE_PATHS = 2_048;

/** 控制器所需的最小运行时适配层；Pi 绑定在 extension 中完成。 */
export interface ControllerDependencies {
	readonly workspaceIdentity: string;
	readonly sessionIdentity: SessionFileIdentity;
	readonly isAgentIdle: () => boolean;
	readonly abortAgent: () => Promise<void>;
	readonly waitForIdle: (deadlineMs: number) => Promise<boolean>;
	readonly getLogicalLeafId: () => string | null;
	readonly acquireWorkspaceLock: (forMutation?: MutationFence, deadlineMs?: number) => Promise<{ release(): Promise<void> }>;
	/** 只用于 /undo、/redo 的事务入口；不改变捕获、树导航或恢复的等待策略。 */
	readonly acquireCommandLock?: (paths: readonly string[]) => Promise<{ release(): Promise<void> }>;
	/** 排除独立子工作区、其中的路径以及能替换子根的祖先目录。 */
	readonly ownedPaths?: (paths: readonly string[]) => Promise<readonly string[]>;
	readonly beginToolWrites?: (stats: CaptureStats) => void;
	readonly takeToolWrites?: () => Promise<RunWrites | undefined>;
	readonly prepareToolResume?: (run: RunWrites) => Promise<boolean>;
	readonly resumeToolCheckpoint?: () => Promise<readonly CheckpointRecord[] | undefined>;
	/** 现场只用来核对当前拓扑和可见范围；恢复的两端必须来自同一条已发布的写入链。 */
	readonly receiptSnapshots?: (run: RunWrites, baseline?: SnapshotManifest) => Promise<{ before: SnapshotManifest; after: SnapshotManifest; changedPaths: readonly string[] }>;
	readonly persistToolSnapshots?: (before: SnapshotManifest, after: SnapshotManifest, paths: readonly string[],
		review: readonly ManualFile[], run: RunWrites) => Promise<{ before: SnapshotManifest; after: SnapshotManifest }>;
	readonly isObservation?: (id: ManifestId) => Promise<boolean>;
	readonly isDeferred?: (manifest: SnapshotManifest) => boolean;
	readonly discardObservations?: () => Promise<void>;
	readonly requiresToolProof?: () => boolean;
	readonly scopedCaptureOnly?: boolean;
	readonly getPhysicalLeafId?: () => string | null;
	readonly archivedCheckpoints?: () => readonly CheckpointRecord[];
	readonly reviewOpaque?: (before: SnapshotManifest, run: RunWrites) => Promise<{
		readonly after: SnapshotManifest; readonly versions?: readonly PathVersion[]; readonly draft?: ManualDraft;
		readonly receiptBefore?: SnapshotManifest;
	}>;
	readonly admitManual?: (before: SnapshotManifest, after: SnapshotManifest, files: readonly ManualFile[], claimBudgetMs?: number, availableOnly?: boolean) => Promise<PathVersion[]>;
	readonly settleToolWrites?: (before: SnapshotManifest, after: SnapshotManifest, writes: RunWrites) => Promise<{
		before: SnapshotManifest; after: SnapshotManifest; changedPaths: readonly string[]; skippedNestedPaths: number;
	}>;
	readonly treeWriteScope?: (current: SnapshotManifest, target: SnapshotManifest, origin: readonly CheckpointRecord[],
		destination: readonly CheckpointRecord[]) => Promise<{ paths: readonly string[]; writeVersions: readonly PathVersion[]; target?: SnapshotManifest }>;
	/** 仅在文件版本不同且检查点有工具凭据时准备片段事务；不能证明独立则不移动会话。 */
	readonly fragmentRestore?: (versions: readonly PathVersion[], source: ManifestId, target: ManifestId, conflicts: readonly string[], action: "undo" | "redo", partial?: boolean) =>
		Promise<{ rollback: SnapshotManifest; target: SnapshotManifest; versions: PathVersion[] } | undefined>;
	/** 锁外读取源内容并准备片段，返回的闭包只在提交锁内复核身份和版本后才能生效。 */
	readonly previewRestore?: (source: SnapshotManifest, target: SnapshotManifest, plan: RestorePlan, versions: PathVersion[],
		action: "undo" | "redo") => Promise<{
			rollback: SnapshotManifest; target: SnapshotManifest; plan: RestorePlan; versions: PathVersion[];
			current(): Promise<boolean>;
		} | undefined>;
	readonly versionConflicts?: (versions: readonly PathVersion[]) => Promise<readonly string[]>;
	readonly acquireTreeFence?: (changesFiles: boolean, deadlineMs?: number) => Promise<{ release(): Promise<void> }>;
	readonly findUserEntryAfter: (startEntryId: string) => string | null;
	readonly resolveSessionTarget: (action: "undo" | "redo", checkpoint: CheckpointRecord) => string | null;
	readonly navigateSession: (action: "undo" | "redo", checkpoint: CheckpointRecord) => Promise<{
		readonly cancelled: boolean;
		readonly logicalLeafId: string | null;
	}>;
	readonly restoreSessionLeaf: (logicalLeafId: string | null) => Promise<boolean>;
	readonly resolveTreeTarget: (targetEntryId: string | null) => Promise<{
		readonly logicalLeafId: string | null;
		readonly targetManifestId: ManifestId;
		readonly undoStack: readonly CheckpointRecord[];
	}>;
	readonly appendControl: (customType: string, data?: unknown) => Promise<string | null>;
	readonly appendCursor: (cursor: CursorState) => Promise<CursorAppendResult>;
	readonly capture: (scopePaths?: readonly string[]) => Promise<SnapshotManifest>;
	/** 写入凭据模式下，尚未调用可写工具的轮次只需一份持久的空作用域清单。 */
	readonly captureSessionOnly?: () => Promise<SnapshotManifest>;
	/** 能证明不再读取工作区的后端，可在私有快照落盘期间让模型开始输出。 */
	readonly captureObservedInput?: (baseline: SnapshotManifest | undefined, observed: () => void, paths?: readonly string[], stats?: CaptureStats) => Promise<SnapshotManifest>;
	readonly expandInput?: (before: SnapshotManifest, paths?: readonly string[]) => Promise<SnapshotManifest>;
	readonly captureBaseline?: (
		baseline: SnapshotManifest,
		onDiagnostics?: (diagnostic: CaptureDiagnostic) => void,
		onTiming?: (phase: string, durationMs: number) => void,
		options?: CaptureBaselineOptions,
	) => Promise<SnapshotManifest>;
	/** 复用输入基线的 topology，只捕获指定文件路径；不重新执行目录发现。 */
	readonly captureScoped?: (
		scopePaths: readonly string[],
		topologyFingerprint: string,
	) => Promise<SnapshotManifest>;
	/** 将可信目录事件展开成 before/current 的精确路径；无法证明时退回完整结算。 */
	readonly prepareSettlementScope?: (before: SnapshotManifest, probe: SettledChangeProbe) => Promise<readonly string[] | undefined>;
	/** 在可信事件覆盖下由完整 before 增量生成完整 after。 */
	readonly captureIncremental?: (before: SnapshotManifest, scopePaths: readonly string[], cursor: SettledChangeCursor) => Promise<SnapshotManifest>;
	/** 完整 after 的持久化索引；成功后才能让下一轮覆盖当前工作区。 */
	readonly persistMaterializedAfter?: (checkpoint: CheckpointRecord, manifest: SnapshotManifest) => Promise<void>;
	/** 输入基线完成时的 native 变更游标；不可用时返回 undefined。 */
	readonly changeCursor?: () => SettledChangeCursor | undefined;
	/** 查询自输入基线以来的可信变化；不可信或不可用时返回 undefined。 */
	readonly probeChanges?: (cursor: SettledChangeCursor) => Promise<SettledChangeProbe | undefined>;
	/** 仅重置常驻 helper 看门狗；失败不影响 Agent run。 */
	readonly keepAlive?: () => void;
	readonly captureSafety?: (
		referenceManifestId: ManifestId,
		targetManifestId: ManifestId,
		scopePaths: readonly string[],
	) => Promise<SnapshotManifest>;
	readonly changedPaths: (before: SnapshotManifest, after: SnapshotManifest) => Promise<readonly string[]>;
	readonly loadManifest: (id: ManifestId) => Promise<SnapshotManifest>;
	readonly planRestore: (
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths?: readonly string[],
	) => Promise<RestorePlan>;
	readonly prepareDurableRestore?: (
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths: readonly string[],
	) => Promise<void>;
	readonly applyRestore: (
		plan: RestorePlan,
		target: SnapshotManifest,
		operation: { readonly opId: string; readonly disableDurablePack?: true },
	) => Promise<RestoreResult>;
	readonly recoverPending: () => Promise<{
		readonly kind: "clean" | "recovered" | "locked";
		readonly operations: number;
		readonly reason?: string;
	}>;
	readonly journal: JournalPort;
	readonly clock: () => number;
	readonly operationTimeoutMs?: number;
	readonly onProgress?: (phase: string) => void;
	readonly onOperationStart?: (opId: string) => void;
	readonly onProcess?: (diagnostic: ProcessDiagnostic) => void;
	readonly onOperationEnd?: (opId: string, result: OperationResult, action: "undo" | "redo") => Promise<void>;
	/** 第二个参数只供当次界面提示，不进入持久诊断或历史记录。 */
	readonly onSettlement?: (diagnostic: SettlementDiagnostic, writeProofNotice?: string) => void | Promise<void>;
}

export interface SettledChangeCursor {
	readonly sequence: number;
	readonly instance: string;
}

/** 结算只记录了 before + changedPaths，after manifest 尚未生成。 */
export function isCheckpointAfterPending(checkpoint: CheckpointRecord): boolean {
	return checkpoint.changedPaths.length > 0 && checkpoint.afterManifestId === checkpoint.beforeManifestId;
}

export interface SettledChangeProbe {
	readonly files: readonly string[];
	readonly directories: readonly string[];
	readonly trusted: boolean;
}

export interface CaptureBaselineOptions {
	/**
	 * 调用方已证明 baseline 一定不是当前状态（例如 restore 后仍在 racy-clean 窗口内），
	 * 跳过 isBaselineFresh 的完整探测，直接走 fullCapture。
	 */
	readonly skipBaselineProbe?: boolean;
}

export interface JournalPort {
	prepare(descriptor: OperationDescriptor, plan: unknown): Promise<void>;
	setPhase(
		opId: string,
		phase: "SESSION_MOVED" | "APPLYING" | "FILES_VERIFIED" | "CURSOR_COMMITTED" | "ABORTING" | "ABORTED" | "RECOVERY_REQUIRED",
		options?: { readonly observedLogicalLeaf?: string | null },
	): Promise<void>;
	setPhases?(
		opId: string,
		transitions: ReadonlyArray<{
			readonly phase: Parameters<JournalPort["setPhase"]>[1];
			readonly observedLogicalLeaf?: string | null;
		}>,
	): Promise<void>;
	markCommitted(opId: string): Promise<void>;
	loadPending(): Promise<readonly unknown[]>;
}

export type CursorAppendResult =
	| { readonly kind: "durable"; readonly logicalLeafId: string | null }
	| { readonly kind: "volatile"; readonly reason: string }
	| { readonly kind: "recovery_required"; readonly reason: string };

export interface OperationTiming {
	readonly phase: string;
	readonly durationMs: number;
}

export interface SettlementDiagnostic {
	readonly outcome: "ok" | "failed";
	readonly durationMs: number;
	readonly timings: readonly OperationTiming[];
	readonly changedFiles?: number;
	readonly skippedNestedPaths?: number;
	readonly failureStage?: string;
	readonly failureName?: string;
	readonly failureCode?: string;
	readonly toolSnapshot?: { readonly stage: NonNullable<WriteProofError["snapshotStage"]>; readonly failureCode?: string };
	readonly captures?: readonly CaptureDiagnostic[];
	readonly captureStats?: CaptureStats;
	readonly unverifiedCount?: number;
	/** 结算走了无需全量捕获的快速路径；用于诊断和基准核验。 */
	readonly fastPath?: "no_changes" | "pending_delta" | "session_only";
}

export interface OperationResult {
	readonly code: ResultCode;
	readonly changedFiles: number;
	readonly message?: string;
	readonly retainedFiles?: number;
	/** 重做已完成上次撤回的全部范围，保留项来自上次撤销，不是本次跳过。 */
	readonly retainedFromUndo?: true;
	/** 只切换了被后续版本遮盖的贡献，不是一次文件落盘或纯对话切换。 */
	readonly versionOnly?: true;
	readonly refillPrompt?: string;
	readonly timings?: readonly OperationTiming[];
	readonly settlement?: SettlementDiagnostic;
}

export type InputEventResult =
	| { readonly action: "continue" }
	| { readonly action: "handled" }
	| { readonly action: "defer" };

export interface InputContext {
	readonly streaming: boolean;
	readonly hasImages?: boolean;
}

export interface SessionBeforeTreeEvent {
	readonly sessionOnly?: boolean;
	readonly targetLeafId: string | null;
	readonly signal?: AbortSignal;
}

export interface SessionBeforeTreeResult {
	readonly busy?: string;
	readonly sessionOnlyAvailable?: boolean;
	readonly cancel: true;
}

export interface SessionTreeEvent {
	readonly newLeafId: string | null;
	readonly navigationTargetLeafId?: string | null;
}

export interface HistoryState {
	readonly undoCount: number;
	readonly redoCount: number;
	readonly locked: boolean;
}

export interface UndoController {
	/** 只读的 undo 栈视图（栈底在前）；仅供 /diff 等展示使用。 */
	listCheckpoints(): readonly CheckpointRecord[];
	listDiffCheckpoints?(): readonly CheckpointRecord[];
	manualPreview?(): ManualPreview | undefined;
	confirmManual?(id: string, paths: readonly string[], availableOnly?: boolean): Promise<OperationResult>;
	prepareInput(text: string, context: InputContext): Promise<InputEventResult>;
	/** 登记本次输入；有完整工具回执时延后文件捕获，旧宿主仍在后台启动。 */
	beginInput?(text: string, context: InputContext): InputEventResult;
	/** 用户消息入树前固定 start；若输入阶段已经在读盘，允许中断等待。 */
	commitInput?(signal?: AbortSignal): Promise<void>;
	beforeAgentStart(): Promise<void>;
	agentSettled(): Promise<void>;
	undo(partial?: boolean): Promise<OperationResult>;
	redo(): Promise<OperationResult>;
	beforeTree(event: SessionBeforeTreeEvent): Promise<SessionBeforeTreeResult | undefined>;
	afterTree(event: SessionTreeEvent): Promise<void>;
	cancelTree?(): Promise<void>;
	cancelOperation?(): boolean;
	dispose?(): Promise<void>;
	recover(): Promise<void>;
	/** 后台耐久化失败时锁住当前 runtime，等待显式 recovery。 */
	markRecoveryRequired?(reason: string): void;
	history(): HistoryState;
	isHistoryPaused?(): boolean;
	isCheckpointPending?(): boolean;
	/** 按需生成 pending checkpoint 的 after manifest；不可用时返回 undefined。 */
	materializeAfter?(checkpoint: CheckpointRecord): Promise<ManifestId | undefined>;
	/** 当前 recovery lock 的原因；未锁定时返回 undefined。 */
	recoveryReason?(): string | undefined;
	/** 后台预热快照缓存：立即返回，失败静默；后续 capture 会先等预热完成。 */
	warmUp(): void;
	/** 最近一次输入前快照是否失败（此时本次 run 不可 undo，但输入不受影响）。 */
	captureFailed(): boolean;
	/** 最近一次输入前快照失败的原因（截断后的错误消息）；成功时为 undefined。 */
	captureFailureReason(): string | undefined;
}

export interface ControllerRedoEntry {
	readonly checkpoint: CheckpointRecord;
	readonly targetManifestId: ManifestId;
}

export interface ControllerInitialState {
	/** 本次 runtime 内已经物化的 after manifest；不写入 session。 */
	readonly resolvedAfter?: Map<string, ManifestId>;
	readonly undoStack?: readonly CheckpointRecord[];
	readonly redoStack?: readonly ControllerRedoEntry[];
	readonly historyPaused?: boolean;
	readonly locked?: boolean;
	readonly recoveryReason?: string;
	readonly recoveryCompleted?: boolean;
}

interface PendingTree {
	readonly descriptor: OperationDescriptor;
	readonly rollback: SnapshotManifest;
	readonly target: SnapshotManifest;
	readonly plan: RestorePlan;
	readonly undoStack: readonly CheckpointRecord[];
	readonly lease: { release(): Promise<void> };
}

/**
 * 将 Pi 生命周期事件转换为可恢复的文件系统事务。
 * 此类不直接调用 Pi API，便于单测和避免 session runtime 替换后的陈旧引用。
 */
export class UndoControllerImpl implements UndoController {
	private readonly dependencies: ControllerDependencies;
	private readonly undoStack: CheckpointRecord[] = [];
	private readonly redoStack: ControllerRedoEntry[] = [];
	private readonly resolvedAfter: Map<string, ManifestId>;
	private readonly pendingAfter = new Map<string, {
		readonly promise: Promise<ManifestId | undefined>;
		readonly topologyFingerprint: string;
		readonly before?: SnapshotManifest;
		readonly cursor?: SettledChangeCursor;
	}>();
	private staged: StagedRun | undefined;
	private pendingTree: PendingTree | undefined;
	private conversationLease?: { release(): Promise<void> };
	private locked = false;
	private lockedReason: string | undefined;
	private historyPaused = false;
	private operationInFlight = false;
	private operationAction: "undo" | "redo" | undefined;
	private lastSettlementDiagnostic: SettlementDiagnostic | undefined;
	private promptDeferralInFlight = false;
	private lastSafetyManifestId: ManifestId | null = null;
	/** restore 成功后记录的 target manifest；settled capture 可用它替代 warmUpManifest 作为 baseline。 */
	private lastAppliedTargetManifest: SnapshotManifest | undefined;
	/** restore 完成时的 performance.now()（ms）；2s racy-clean 窗口内不使用 lastAppliedTargetManifest。 */
	private lastAppliedTargetAt: number | undefined;
	private lastCaptureFailed = false;
	private lastCaptureFailureMessage: string | undefined;
	private warmUpInFlight: Promise<void> | undefined;
	private warmUpManifest: SnapshotManifest | undefined;
	private pendingInputCapture: {
		readonly token: symbol;
		readonly promise: Promise<void>;
		readonly observed?: Promise<void>;
		readonly paths?: readonly string[];
		preflight?: AbortController;
	} | undefined;
	private readonly inputRun: InputRun;
	private deferAgentStartUntilMessageEnd = false;
	private get runCompletion() { return this.inputRun.active; }
	private settling: Promise<void> | undefined;
	private inputCommit: Promise<void> | undefined;
	private treePreparation: Promise<SessionBeforeTreeResult | undefined> | undefined;
	private treeApplication: Promise<void> | undefined;
	private treeScope: OperationScope | undefined;
	private treeCancellationRequested = false;
	private disposed = false;
	private activeScope: OperationScope | undefined;
	private activeOperation: Promise<OperationResult> | undefined;
	private readonly backgroundTasks = new Set<Promise<unknown>>();
	private readonly backgroundScopes = new Set<OperationScope>();
	private unsafeExit = false;
	private operationId: string | undefined;
	private transaction: {
		descriptor: OperationDescriptor;
		rollback?: SnapshotManifest;
		target?: SnapshotManifest;
		cursorDurable: boolean;
	} | undefined;
	private recoveryInFlight: Promise<void> | undefined;
	private recoveryCompleted = false;

	constructor(dependencies: ControllerDependencies, initialState: ControllerInitialState = {}) {
		this.inputRun = new InputRun(dependencies);
		this.dependencies = dependencies;
		this.undoStack.push(...(initialState.undoStack ?? []));
		this.redoStack.push(...(initialState.redoStack ?? []));
		this.resolvedAfter = initialState.resolvedAfter ?? new Map();
		this.historyPaused = initialState.historyPaused ?? false;
		this.locked = initialState.locked ?? false;
		this.lockedReason = initialState.recoveryReason;
		this.recoveryCompleted = initialState.recoveryCompleted ?? false;
	}

	cancelOperation(): boolean {
		if (this.activeScope === undefined || this.transaction?.cursorDurable) return false;
		this.activeScope.cancel();
		return true;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.inputRun.stopKeepAlive();
		this.cancelOperation();
		for (const scope of this.backgroundScopes) scope.cancel();
		await this.activeOperation;
		await this.cancelTree();
		await Promise.allSettled([...this.backgroundTasks, this.inputCommit, this.settling]);
		this.staged = undefined;
		this.inputRun.finish(this.runCompletion);
		if (this.unsafeExit) throw new Error("process_exit_unconfirmed：旧任务未确认停止，不能重建 runtime");
	}

	private operationTimeout(): number {
		return this.dependencies.operationTimeoutMs ?? configuredTimeout("PI_UNDO_OPERATION_TIMEOUT_MS", 300_000);
	}

	private recordUnsafeExit(error: unknown): boolean {
		if (!isUnconfirmedExit(error) && !operationHasUnconfirmedExit()) return false;
		this.unsafeExit = true;
		this.lock("process_exit_unconfirmed");
		return true;
	}

	private runBackground<T>(body: () => Promise<T>, deferStart = false, signal?: AbortSignal): Promise<T> {
		const scope = createOperationScope({ timeoutMs: this.operationTimeout(), signal });
		this.backgroundScopes.add(scope);
		const start = (): Promise<T> => runWithOperationContext(scope.context, async () => {
			try {
				return await body();
			} finally {
				if (operationHasUnconfirmedExit()) this.recordUnsafeExit({ code: "process_exit_unconfirmed" });
			}
		});
		let task!: Promise<T>;
		const execution = deferStart
			? new Promise<T>((resolve, reject) => {
				setImmediate(() => start().then(resolve, reject));
			})
			: start();
		task = execution.finally(() => {
			scope.dispose();
			this.backgroundScopes.delete(scope);
			this.backgroundTasks.delete(task);
		});
		this.backgroundTasks.add(task);
		return task;
	}

	private async withRecoveryBudget<T>(body: () => Promise<T>): Promise<T> {
		try {
			return await withRecoveryBudget(body, {
				timeoutMs: this.operationTimeout(), onProgress: this.dependencies.onProgress,
			});
		} catch (error) {
			this.recordUnsafeExit(error);
			throw error;
		}
	}

	isHistoryPaused(): boolean { return this.historyPaused; }

	/** Pi 可能已空闲，用户消息对应的结算仍未完成。预检失败且未启动的输入不阻止恢复。 */
	isCheckpointPending(): boolean {
		return this.runCompletion?.started === true || this.inputCommit !== undefined || this.settling !== undefined;
	}

	history(): HistoryState {
		return { undoCount: this.undoStack.length, redoCount: this.redoStack.length, locked: this.locked };
	}

	recoveryReason(): string | undefined {
		return this.locked ? this.lockedReason ?? "pending journal" : undefined;
	}

	private lock(reason: string): void {
		this.locked = true;
		if (this.lockedReason === undefined) {
			const normalized = truncateReason(reason);
			this.lockedReason = normalized.length === 0 ? "recovery_required" : normalized;
		}
	}

	markRecoveryRequired(reason: string): void {
		this.lock(reason);
	}

	private recoveryResult(changedFiles = 0): OperationResult {
		return {
			code: "recovery_required",
			changedFiles,
			message: this.recoveryReason(),
		};
	}

	captureFailed(): boolean {
		return this.lastCaptureFailed;
	}

	warmUp(): void {
		if (this.disposed || this.locked || this.warmUpInFlight !== undefined || this.canDeferFileBaseline()) return;
		const warmUp = this.runBackground(async () => {
			try {
				// 正式输入已到达时，让它在自己的游标和锁内捕获。已经开始读盘的预热仍须等待、复核。
				if (this.runCompletion !== undefined || this.disposed) return;
				this.warmUpManifest = await this.withCaptureLock(() =>
					this.runCompletion === undefined && !this.disposed ? this.dependencies.capture() : Promise.resolve(undefined));
			} catch (error) {
				this.recordUnsafeExit(error);
				// 预热是 best-effort：失败静默，正式 capture 会再次尝试并上报。
			}
		}, true);
		this.warmUpInFlight = warmUp;
		void warmUp.finally(() => {
			if (this.warmUpInFlight === warmUp && this.warmUpManifest === undefined) {
				this.warmUpInFlight = undefined;
			}
		}).catch(() => {});
	}

	captureFailureReason(): string | undefined {
		return this.lastCaptureFailed ? this.lastCaptureFailureMessage : undefined;
	}

	listCheckpoints(): readonly CheckpointRecord[] {
		return [...this.undoStack];
	}

	listDiffCheckpoints(): readonly CheckpointRecord[] {
		const current = new Set(this.undoStack.map((cp) => cp.checkpointId));
		const archived = this.dependencies.archivedCheckpoints?.().filter((cp) => !current.has(cp.checkpointId)) ?? [];
		return [...archived, ...this.undoStack];
	}

	async prepareInput(text: string, context: InputContext): Promise<InputEventResult> {
		// 同步输入宿主没有 message_end 钩子，限制范围时在这里固定对话边界。
		if (this.dependencies.scopedCaptureOnly) {
			const result = this.beginInput(text, context);
			if (result.action === "continue") await this.commitCapturedInput();
			return result;
		}
		if (this.disposed || this.unsafeExit || this.promptDeferralInFlight) return { action: "defer" };
		if (this.locked) return { action: "continue" };
		if (this.operationInFlight) return { action: "defer" };
		if (context.streaming || (text.length === 0 && !context.hasImages)) return { action: "continue" };
		if (this.disposed || this.runCompletion?.started || this.settling !== undefined) return { action: "defer" };
		const run = this.beginRun();
		this.inputRun.startKeepAlive();
		try {
			const captured = await this.runBackground(() => this.captureInputBaseline());
			if (this.runCompletion === run && !this.disposed) {
				this.stageInput(text, captured.manifest, captured.changeCursor);
			}
			return { action: "continue" };
		} catch (error) {
			// 无法证明输入前状态：放弃记录本次历史，但绝不吞掉用户输入。
			this.inputRun.stopKeepAlive();
			this.recordCaptureFailure(error);
			return { action: "continue" };
		}
	}

	beginInput(text: string, context: InputContext): InputEventResult {
		if (this.disposed || this.unsafeExit || this.promptDeferralInFlight) return { action: "defer" };
		if (this.locked) return { action: "continue" };
		if (this.operationInFlight) return { action: "defer" };
		if (context.streaming || (text.length === 0 && !context.hasImages)) return { action: "continue" };
		if (this.disposed || this.runCompletion?.started || this.settling !== undefined) return { action: "defer" };
		const run = this.beginRun();
		this.staged = undefined;
		this.lastCaptureFailed = false;
		this.lastCaptureFailureMessage = undefined;
		this.deferAgentStartUntilMessageEnd = true;
		if (this.canDeferFileBaseline()) run.deferredInput = text;
		else this.startInputCapture(text);
		return { action: "continue" };
	}

	private canDeferFileBaseline(): boolean {
		return this.dependencies.requiresToolProof?.() === true && this.dependencies.captureSessionOnly !== undefined;
	}

	/** 并行工具共用同一基线；现场读取结束后可执行，私有发布仍由结算等待。 */
	async beforeFileTool(signal?: AbortSignal, paths?: readonly string[]): Promise<void> {
		if (signal?.aborted) return;
		const run = this.runCompletion;
		if (run?.deferredInput !== undefined) {
			const text = run.deferredInput;
			run.receiptInput = text;
			delete run.deferredInput;
			this.startInputCapture(text, paths);
		}
		const includes = (held?: readonly string[]) => !held || paths?.every((p) => held.includes(p));
		// 后续批次和并行嵌套调用可能扩大范围。串行扩展，只在原基线已落盘后合成。
		while (!signal?.aborted && this.runCompletion === run && !this.disposed) {
			if (!this.pendingInputCapture) {
				const staged = this.staged, held = staged?.before.scopePaths;
				if (!staged || !held || includes(held) || !this.dependencies.expandInput) return;
				const union = paths && [...new Set([...held, ...paths])].sort();
				this.startInputCapture(staged.rawPrompt, union && union.length <= 512 ? union : undefined, staged.before);
			}
			const pending = this.pendingInputCapture!;
			const covered = includes(pending.paths);
			const ready = covered && pending.observed ? Promise.race([pending.observed, pending.promise]) : pending.promise;
			if (!signal) await ready;
			else {
				// Esc 放弃本次工具，不放弃尚在落盘的检查点。
				let stop!: () => void;
				const aborted = new Promise<void>((resolve) => { stop = resolve; signal.addEventListener("abort", stop, { once: true }); });
				try { await Promise.race([ready, aborted]); }
				finally { signal.removeEventListener("abort", stop); }
			}
			if (covered) return;
		}
	}

	private startInputCapture(text: string, paths?: readonly string[], previous?: SnapshotManifest): void {
		this.inputRun.startKeepAlive();
		const token = Symbol("input-capture");
		// 只有首个工具尚未放行的预检可以取消。扩展范围时，已有工具可能依赖原基线。
		const preflight = !previous && this.runCompletion?.receiptInput !== undefined ? new AbortController() : undefined;
		let notifyObserved: (() => void) | undefined;
		const observed = !previous && this.dependencies.captureObservedInput && this.dependencies.requiresToolProof?.()
			? new Promise<void>((resolve) => {
				notifyObserved = () => {
					if (preflight?.signal.aborted) return;
					if (this.pendingInputCapture?.token === token) delete this.pendingInputCapture.preflight;
					resolve();
				};
			}) : undefined;
		const promise = this.runBackground(() => this.captureInputForToken(text, token, notifyObserved, paths, previous), true, preflight?.signal);
		this.pendingInputCapture = { token, promise, observed, paths, preflight };
		void promise.then(() => {
			if (this.pendingInputCapture?.token === token) this.pendingInputCapture = undefined;
		});
	}

	commitInput(signal?: AbortSignal): Promise<void> {
		if (this.inputCommit !== undefined) return this.inputCommit;
		const commit = this.commitCapturedInput(signal);
		this.inputCommit = commit.finally(() => { this.inputCommit = undefined; });
		return this.inputCommit;
	}

	private async commitCapturedInput(signal?: AbortSignal): Promise<void> {
		if (!this.deferAgentStartUntilMessageEnd || this.disposed) return;
		const run = this.runCompletion;
		if (run !== undefined) run.started = true;
		const pending = this.pendingInputCapture;
		let observedOnly = false;
		if (pending !== undefined) {
			let cancel!: () => void;
			const aborted = new Promise<void>((resolve) => {
				// Esc 只结束前台等待；快照仍服务于已接受的输入，由 settled 等待并结算。
				cancel = resolve;
			});
			if (signal?.aborted) cancel();
			else signal?.addEventListener("abort", cancel, { once: true });
			try {
				// 文件系统或共享预热可能尚未退出；Pi 的事件队列不能等待它们清理完毕。
				observedOnly = await Promise.race([
					pending.promise, aborted, ...(pending.observed ? [pending.observed.then(() => true)] : []),
				]) === true;
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		}
		if (this.disposed || this.runCompletion !== run) return;
		this.deferAgentStartUntilMessageEnd = false;
		if (run !== undefined && this.staged === undefined && (run.deferredInput !== undefined || signal?.aborted || observedOnly)) {
			// message_end 钩子返回后 Pi 才追加用户消息；现在固定其直接父节点，
			// 不等待磁盘扫描，也不在后台把 start 追加到 assistant 后面。
			const sourceLogicalLeaf = this.dependencies.getLogicalLeafId();
			try {
				const startEntryId = await this.dependencies.appendControl("pi-undo:start", {
					schemaVersion: 1, sourceLogicalLeaf, inputCapturePending: true,
				});
				if (startEntryId === null) this.lock("start_entry_missing");
				else run.inputBoundary = { startEntryId, sourceLogicalLeaf };
			} catch {
				this.lock("start_entry_append_failed");
			}
			if (this.locked) {
				await this.dependencies.appendControl("pi-undo:barrier", {
					reason: this.recoveryReason(),
				}).catch(() => {});
			}
			if (!this.dependencies.requiresToolProof?.()) this.redoStack.length = 0;
			return;
		}
		await this.startAgentRun();
	}

	async beforeAgentStart(): Promise<void> {
		if (this.runCompletion !== undefined) this.runCompletion.started = true;
		// 同步输入可能已经写入 start，不能在首个文件工具到来前提前结束本轮。
		if (this.deferAgentStartUntilMessageEnd || this.runCompletion?.inputBoundary) return;
		await this.startAgentRun();
	}

	private beginRun(): RunCompletion {
		this.lastSettlementDiagnostic = undefined;
		return this.inputRun.begin();
	}

	private async startAgentRun(): Promise<void> {
		if (this.locked || this.disposed || this.staged === undefined) {
			if (!this.locked && !this.disposed && this.runCompletion !== undefined && this.lastCaptureFailed) {
				// 输入前捕获失败发生在 start entry 之前：本轮尚未写入文件，不能
				// 清空上一轮可用历史，也不能用 barrier 强迫用户等待新的检查点。
				// 只放弃当前轮并报告失败；已有检查点仍由 /undo 自己做现场核验。
				this.reportInputFailure(this.runCompletion);
			}
			this.inputRun.finish(this.runCompletion);
			return;
		}
		const staged = this.staged;
		if (staged.startEntryId !== undefined) return;
		try {
			staged.startEntryId = await this.dependencies.appendControl("pi-undo:start", {
				schemaVersion: 1,
				...((await this.dependencies.isObservation?.(staged.before.manifestId))
					? { inputCapturePending: true } : { beforeManifestId: staged.before.manifestId }),
				sourceLogicalLeaf: staged.sourceLogicalLeaf,
			});
			if (this.staged.startEntryId === null) {
				this.lock("start_entry_missing");
				this.inputRun.finish(this.runCompletion);
				this.staged = undefined;
				await this.dependencies.appendControl("pi-undo:barrier", { reason: "start_entry_missing" }).catch(() => {});
				return;
			}
		} catch {
			this.lock("start_entry_append_failed");
			this.inputRun.finish(this.runCompletion);
			this.staged = undefined;
			return;
		}
		// 没有工具凭据的旧宿主仍在实际启动时分叉；新宿主等本轮结算再决定是否保留文件重做。
		if (!this.dependencies.requiresToolProof?.()) this.redoStack.length = 0;
	}

	private async materializePendingBeforeCapture(): Promise<void> {
		const pending = this.undoStack.filter((checkpoint) => isCheckpointAfterPending(checkpoint) &&
			(!this.dependencies.requiresToolProof?.() || checkpoint.writeScope !== undefined));
		for (const checkpoint of pending) {
			checkOperation();
			const materialized = await this.materializeAfter(checkpoint);
			checkOperation();
			if (materialized !== undefined) continue;
			// 新 run 开始后当前状态就不再是该 checkpoint 的 after；无法物化时必须停止历史。
			this.lock("pending_after_materialization_failed");
			throw new Error("pending_after_materialization_failed");
		}
	}

	private async captureInputBaseline(onObserved?: () => void, paths?: readonly string[]): Promise<{ manifest: SnapshotManifest; changeCursor?: SettledChangeCursor }> {
		checkOperation();
		// 新 run 的输入快照必须在 pending after 物化之后执行，避免把下一轮修改误当成上一轮 after。
		await this.materializePendingBeforeCapture();
		checkOperation();
		// warm-up 仍在进行时先等待，确保随后可以消费已完成的 baseline，而不是再次完整 capture。
		const warmUp = this.warmUpInFlight;
		if (warmUp !== undefined) await warmUp;
		// 输入事件已经返回后再进入实际捕获，优先让终端处理 Esc、命令和重绘。
		await yieldToEventLoop();
		checkOperation();
		const warmUpManifest = this.warmUpManifest;
		this.warmUpManifest = undefined;
		if (this.warmUpInFlight === warmUp) this.warmUpInFlight = undefined;
		const run = this.runCompletion;
		let observed = false;
		const capture = (): Promise<SnapshotManifest> => {
			if (onObserved && this.dependencies.captureObservedInput) {
				return this.withCaptureLock(() => this.dependencies.captureObservedInput!(warmUpManifest, () => {
					observed = true; onObserved();
				}, paths, run?.captureStats));
			}
			return warmUpManifest !== undefined && this.dependencies.captureBaseline !== undefined
				? this.captureBaselineWithWorkspaceLock(warmUpManifest) : this.captureWithWorkspaceLock(paths);
		};
		// 在捕获前固定游标：后台 durable prepare 可能在捕获期间触发新的 discovery；
		// 若用捕获后的游标，会把基线读取之后、该扫描之前的变化误算进基线。
		const changeCursor = this.dependencies.changeCursor?.();
		const completed = (manifest: SnapshotManifest): { manifest: SnapshotManifest; changeCursor?: SettledChangeCursor } =>
			({ manifest, ...(changeCursor === undefined ? {} : { changeCursor }) });
		// 观察完成后工具可能已经写入；私有落盘失败绝不能再用新现场重采一个 before。
		return completed(await withCaptureRetry(capture, {
			stats: run?.captureStats, canRetry: () => !observed && !this.disposed && this.runCompletion === run,
		}));
	}

	private async captureInputForToken(text: string, token: symbol, onObserved?: () => void,
		paths?: readonly string[], previous?: SnapshotManifest): Promise<void> {
		try {
			if (previous) {
				const before = await withCaptureRetry(() => this.withCaptureLock(() => this.dependencies.expandInput!(previous, paths)), {
					stats: this.runCompletion?.captureStats, canRetry: () => this.pendingInputCapture?.token === token && !this.disposed,
				});
				if (this.pendingInputCapture?.token === token && this.staged?.before === previous) this.staged = { ...this.staged, before };
				return;
			}
			const captured = await this.captureInputBaseline(onObserved, paths);
			if (this.pendingInputCapture?.token !== token || this.pendingInputCapture.preflight?.signal.aborted) return;
			this.stageInput(text, captured.manifest, captured.changeCursor);
		} catch (error) {
			if (this.pendingInputCapture?.token !== token) return;
			if (this.pendingInputCapture.preflight?.signal.aborted && !isUnconfirmedExit(error) &&
				(operationFailure(error) === "operation_cancelled" || (error instanceof Error && error.name === "AbortError"))) return;
			// 只能用独立回执重建，不能将工具执行后的现场当作输入基线。
			if (this.runCompletion && (operationFailure(error) || isUnconfirmedExit(error) || error instanceof WorkspaceLockError)) {
				delete this.runCompletion.receiptInput;
			}
			this.inputRun.stopKeepAlive();
			this.recordCaptureFailure(error);
		}
	}

	private stageInput(text: string, before: SnapshotManifest, changeCursor?: SettledChangeCursor): void {
		this.lastCaptureFailed = false;
		this.lastCaptureFailureMessage = undefined;
		this.historyPaused = false;
		this.staged = {
			rawPrompt: text,
			before,
			sourceLogicalLeaf: this.dependencies.getLogicalLeafId(),
			...(changeCursor === undefined ? {} : { changeCursor }),
		};
		if (changeCursor === undefined) this.inputRun.stopKeepAlive();
		else this.inputRun.startKeepAlive();
	}

	private async pauseHistory(reason: string, resumable?: RunWrites): Promise<void> {
		this.historyPaused = true;
		this.undoStack.length = 0;
		this.redoStack.length = 0;
		// 未结算的 start/user 自身就是持久边界。只有原轮仍能接续时才不追加永久屏障。
		if (resumable && !this.locked && await this.dependencies.prepareToolResume?.(resumable)) return;
		try {
			if (await this.dependencies.appendControl("pi-undo:barrier", { reason }) !== null) return;
		} catch { /* 没有可靠的物理边界时不能恢复旧栈。 */ }
		this.lock("barrier_entry_missing");
	}

	private recordCaptureFailure(error: unknown): void {
		this.staged = undefined;
		this.lastCaptureFailed = true;
		this.recordUnsafeExit(error);
		this.lastCaptureFailureMessage = truncateReason(error instanceof Error ? error.message : String(error));
	}

	agentSettled(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		if (this.settling !== undefined) return this.settling;
		const run = this.runCompletion;
		const settled = this.runBackground(async () => {
			const startedAt = performance.now();
			let writes: RunWrites | undefined;
			try {
				try { writes = await this.dependencies.takeToolWrites?.(); }
				catch (error) {
					// 收取工具回执可能已释放栅栏或发布版本，不能重跑，也不能退化为无工具的整树快照。
					this.recordUnsafeExit(error);
					await this.pendingInputCapture?.promise;
					if (this.disposed || !run || run !== this.runCompletion) return;
					this.staged = undefined;
					await this.pauseHistory("tool_writes_unavailable");
					this.reportSettlement(run, { outcome: "failed", failureStage: "settled.writeProof",
						failureCode: "tool_writes_unavailable", durationMs: Math.round(performance.now() - startedAt), timings: [] });
					return;
				}
				await this.settleRun(run, writes, startedAt);
			} finally {
				try { await writes?.versionsReady; }
				finally { await this.dependencies.discardObservations?.().catch(rethrowOperationFailure); }
			}
		}, true);
		this.settling = settled.finally(() => {
			this.settling = undefined;
			// settleRun 成功或失败后都结束本轮等待凭据。
			this.inputRun.finish(run);
		});
		return this.settling;
	}

	private noWorkspaceWrites(toolWrites: RunWrites | undefined): boolean {
		return this.dependencies.requiresToolProof?.() === true && toolWrites !== undefined &&
			!toolWrites.opaque && toolWrites.failure === undefined && toolWrites.captureFailure === undefined &&
			!toolWrites.aliasedWrite && toolWrites.files.size === 0 && toolWrites.versions.size === 0 &&
			(toolWrites.handoffs?.size ?? 0) === 0 && (toolWrites.unverified?.size ?? 0) === 0 &&
			(toolWrites.uncaptured ?? 0) === 0 && (toolWrites.manualExcludedRoots?.length ?? 0) === 0 &&
			(toolWrites.witnesses === undefined || (toolWrites.witnesses !== null && toolWrites.witnesses.size === 0));
	}

	private async settleRun(run: RunCompletion | undefined, toolWrites: RunWrites | undefined, startedAt: number): Promise<void> {
		let recovered: Awaited<ReturnType<NonNullable<ControllerDependencies["receiptSnapshots"]>>> | undefined;
		if (run?.inputBoundary !== undefined) {
			let sessionInput = run.deferredInput;
			const pending = this.pendingInputCapture;
			if (pending?.preflight && run.receiptInput !== undefined && !toolWrites?.versionsReady &&
				!toolWrites?.incompleteWitnesses && this.noWorkspaceWrites(toolWrites)) {
				// 结算已收齐整轮回执，不能由单个并行工具的取消信号决定。等扫描退出并交还锁后再写空清单。
				sessionInput = run.receiptInput;
				delete run.receiptInput;
				pending.preflight.abort();
				await pending.promise;
				if (this.disposed || this.runCompletion !== run || this.locked) return;
				if (this.lastCaptureFailed) {
					this.reportInputFailure(run, startedAt);
					return;
				}
			}
			if (sessionInput !== undefined) {
				try {
					if (!toolWrites || toolWrites.failure || toolWrites.opaque || toolWrites.files.size || toolWrites.versions.size) {
						throw new Error("缺少无文件写入的工具凭据");
					}
					await this.materializePendingBeforeCapture();
					const empty = await withCaptureRetry(() => this.withCaptureLock(() => this.dependencies.captureSessionOnly!()),
						{ phase: "settled", stats: run.captureStats });
					if (!this.disposed && this.runCompletion === run) this.stageInput(sessionInput, empty);
				} catch (error) { this.recordCaptureFailure(error); }
			} else await this.pendingInputCapture?.promise;
			if (this.disposed || this.runCompletion !== run || this.locked) return;
			if (!this.staged && this.lastCaptureFailed && run.receiptInput !== undefined && toolWrites && this.dependencies.receiptSnapshots) {
				try {
					await toolWrites.versionsReady;
					recovered = await this.withCaptureLock(() => this.dependencies.receiptSnapshots!(toolWrites));
					if (this.disposed || this.runCompletion !== run || this.locked) return;
					this.stageInput(run.receiptInput, recovered.before);
				} catch (error) { this.recordUnsafeExit(error); }
			}
			if (this.staged === undefined) {
				// 已启用写入回执且本轮没有任何工作区写入时，输入基线失败只影响
				// 当前轮，不能把上一轮可用历史清空。若存在不透明写入、版本或
				// 取证错误，仍必须暂停历史，避免 /undo 越过未知文件状态。
				if (this.noWorkspaceWrites(toolWrites)) {
					this.reportInputFailure(run, startedAt);
					return;
				}
				// 输入已落盘但没有可靠基线，不能跳过本轮去撤回上一轮。
				await this.pauseHistory("input_capture_failed", run.receiptInput !== undefined ? toolWrites : undefined);
				this.reportInputFailure(run, startedAt);
				return;
			}
			this.staged = { ...this.staged, ...run.inputBoundary };
		}
		const staged = this.staged;
		const appliedTargetManifest = this.lastAppliedTargetManifest;
		const appliedTargetAt = this.lastAppliedTargetAt;
		this.staged = undefined;
		this.lastAppliedTargetManifest = undefined;
		this.lastAppliedTargetAt = undefined;
		if (this.disposed || this.locked || staged === undefined) return;
		if (staged.startEntryId === undefined || staged.startEntryId === null) {
			// Pi 没有提供已落盘的 start entry ID，不能把后续 assistant 输出归属到该 checkpoint。
			this.lock("start_entry_missing");
			await this.dependencies.appendControl("pi-undo:barrier", { reason: "start_entry_missing" }).catch(() => {});
			return;
		}
		const userEntryId = this.dependencies.findUserEntryAfter(staged.startEntryId);
		if (userEntryId === null) {
			this.lock("user_entry_missing");
			await this.dependencies.appendControl("pi-undo:barrier", { reason: "user_entry_missing" }).catch(() => {});
			return;
		}
		const phaseTimings: OperationTiming[] = [];
		const captureDiagnostics: CaptureDiagnostic[] = [];
		const recordCaptureTiming = (phase: string, durationMs: number) => {
			try { phaseTimings.push({ phase, durationMs: Math.round(durationMs) }); } catch { /* diagnostics cannot affect capture */ }
		};
		let failureStage = "settled.capture";
		let writeProofNotice: string | undefined;
		let toolSnapshot: SettlementDiagnostic["toolSnapshot"];
		let draft: ManualDraft | undefined;
		let failureName: string | undefined;
		let failureCode: string | undefined;
		let changedFiles: number | undefined, unverifiedCount = 0;
		let skippedNestedPaths = 0;
		let fastPath: SettlementDiagnostic["fastPath"];
		let outcome: SettlementDiagnostic["outcome"] = "failed";
		const measure = async <T>(phase: string, operation: () => Promise<T>): Promise<T> => {
			this.dependencies.onProgress?.(phase);
			const phaseStartedAt = performance.now();
			try {
				return await operation();
			} finally {
				phaseTimings.push({ phase, durationMs: Math.round(performance.now() - phaseStartedAt) });
			}
		};
		try {
			// settled 复用 run 开始时的 before；helper 在缺少 captureBaseline 时回退完整 capture。
			// racy-clean 窗口（2s）内文件 ctime 未稳定，isBaselineFresh 必然失败且会多跑一轮
			// collectVisibleLeaves；只有超过 2s 后才能从 target manifest 受益。
			const appliedTargetInRacyWindow = appliedTargetManifest !== undefined &&
				appliedTargetAt !== undefined && performance.now() - appliedTargetAt < 2_000;
			let probe: SettledChangeProbe | undefined;
			if (toolWrites === undefined && staged.changeCursor !== undefined && this.dependencies.probeChanges !== undefined) {
				try {
					probe = await measure("settled.changeProbe", () =>
						this.dependencies.probeChanges!(staged.changeCursor!));
				} catch (error) {
					// 取消/超时应中断结算；普通探测失败只意味着退回完整捕获。
					rethrowOperationFailure(error);
				}
			}
			let scopedFiles: readonly string[] | undefined;
			const hasTrustedChanges = probe?.trusted === true && (probe.files.length > 0 || probe.directories.length > 0);
			if (hasTrustedChanges && staged.before.coverage === "complete" && this.dependencies.captureScoped !== undefined) {
				if (this.dependencies.prepareSettlementScope !== undefined) {
					try {
						scopedFiles = await measure("settled.scope", () => this.dependencies.prepareSettlementScope!(staged.before, probe!));
					} catch (error) { rethrowOperationFailure(error); }
				} else if (probe!.directories.length === 0) {
					scopedFiles = [...new Set(probe!.files)].sort();
				}
				if (scopedFiles !== undefined && (scopedFiles.length === 0 || scopedFiles.length > MAX_SCOPED_SETTLE_PATHS)) scopedFiles = undefined;
				// 事件跨越归属边界时，裁剪后的 scope 不能证明完整 after；改用完整捕获后再筛选。
				if (scopedFiles !== undefined && this.dependencies.ownedPaths !== undefined &&
					(await this.dependencies.ownedPaths(scopedFiles)).length !== scopedFiles.length) scopedFiles = undefined;
			}
			let after: SnapshotManifest | undefined;
			let changedPaths: readonly string[] = [];
			let pendingTopologyFingerprint: string | undefined;
			let checkpointBefore = staged.before, reconciledVersions: readonly PathVersion[] | undefined;
			if (recovered && toolWrites) {
				after = recovered.after;
				changedPaths = recovered.changedPaths;
				reconciledVersions = changedPaths.map(p => toolWrites.versions.get(p)!);
				failureCode = "input_capture_failed";
			} else if (toolWrites?.failure !== undefined) {
				failureStage = "settled.writeProof";
				await toolWrites.versionsReady;
				if (toolWrites.failure.code === "unattributed_paths" && this.dependencies.reviewOpaque) {
					const reviewedLeaf = this.dependencies.getLogicalLeafId();
					const review = await measure(failureStage, () => this.withCaptureLock(() =>
						this.dependencies.reviewOpaque!(staged.before, toolWrites), toolWrites.workspaceReview ? "workspace" : true));
					if (!this.locked && !this.disposed && reviewedLeaf === this.dependencies.getLogicalLeafId()) {
						if (review.versions) {
							after = review.after;
							reconciledVersions = review.versions;
							changedPaths = review.versions.map((v) => v.path);
							draft = review.draft;
							// 其他脚本输出仍按现场复核；交接的版本可能已被后继覆盖，需按独立回执修正两侧快照。
							if (review.receiptBefore) {
								checkpointBefore = review.receiptBefore;
								failureCode = "settled_capture_failed";
							} else if (toolWrites.handoffs?.size) {
								const proven = await this.dependencies.settleToolWrites!(staged.before, after,
									{ ...toolWrites, files: toolWrites.handoffs, failure: undefined, opaque: false });
								checkpointBefore = proven.before; after = proven.after;
								reconciledVersions = [...review.versions, ...proven.changedPaths.map((p) => toolWrites.versions.get(p)!)]
									.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
								changedPaths = reconciledVersions.map((v) => v.path);
							}
						}
					}
				}
				if (!after) throw toolWrites.failure;
			} else if ((toolWrites !== undefined && !toolWrites.opaque && toolWrites.files.size === 0) ||
				(probe?.trusted === true && probe.files.length === 0 && probe.directories.length === 0)) {
				// 事件覆盖证明自输入基线以来没有工作区变化：before 就是 after，无需全量 hash。
				after = staged.before;
				fastPath = run?.deferredInput !== undefined ? "session_only" : "no_changes";
			} else if (scopedFiles !== undefined) {
				// 先只记录 before + 精确文件 scope；after manifest 在后台按需物化。
				// 检查点是否 pending 由 afterManifestId === beforeManifestId 且 changedPaths 非空判定。
				after = staged.before;
				changedPaths = scopedFiles;
				pendingTopologyFingerprint = staged.before.topologyFingerprint;
				fastPath = "pending_delta";
			}
			if (after === undefined) {
				after = await measure("settled.capture", () =>
					this.captureSettledBaselineWithRetry(
						appliedTargetManifest !== undefined && appliedTargetAt !== undefined &&
							!appliedTargetInRacyWindow && !staged.before.scopePaths && !appliedTargetManifest.scopePaths
							? appliedTargetManifest
							: staged.before,
						(diagnostic) => captureDiagnostics.push(diagnostic),
						recordCaptureTiming,
						// 窗口内传入的 baseline 是 restore 前的 staged.before，已确定失效；
						// 探测只会白跑一轮，直接进入 fullCapture。
						// 事件可能已经改回原内容；直接完整捕获仍正确，只省去一次可能失配的复核。
						{ skipBaselineProbe: appliedTargetInRacyWindow || hasTrustedChanges || (toolWrites?.files.size ?? 0) > 0 },
						run?.captureStats,
					)).catch(async error => {
						rethrowOperationFailure(error);
						if (!toolWrites || !this.dependencies.receiptSnapshots || error instanceof WorkspaceLockError || this.locked) throw error;
						await toolWrites.versionsReady;
						failureStage = "settled.receipt";
						const baseline = retryableCapture(error, "settled", 1) ? staged.before : undefined;
						const result = await this.withCaptureLock(() => this.dependencies.receiptSnapshots!(toolWrites, baseline));
						checkpointBefore = result.before;
						changedPaths = result.changedPaths;
						reconciledVersions = changedPaths.map(p => toolWrites.versions.get(p)!);
						failureCode = "settled_capture_failed";
						return result.after;
					});
				failureStage = "settled.changedPaths";
				if (toolWrites !== undefined && !reconciledVersions) {
					failureStage = "settled.writeProof";
					const proven = await measure(failureStage, () => this.dependencies.settleToolWrites!(staged.before, after!, toolWrites));
					checkpointBefore = proven.before; after = proven.after;
					changedPaths = proven.changedPaths; skippedNestedPaths = proven.skippedNestedPaths;
				} else if (!toolWrites) {
					changedPaths = await measure("settled.changedPaths", () => withCaptureRetry(
						() => this.dependencies.changedPaths(staged.before, after!), { phase: "compare", stats: run?.captureStats }));
					if (changedPaths.length > 0 && this.dependencies.ownedPaths !== undefined) {
						const owned = await this.dependencies.ownedPaths(changedPaths);
						skippedNestedPaths = changedPaths.length - owned.length;
						changedPaths = owned;
					}
				}
			}
			if (toolWrites?.versionsReady !== undefined) {
				failureStage = "settled.writeProof";
				await toolWrites.versionsReady;
				if (toolWrites.failure !== undefined && reconciledVersions === undefined) throw toolWrites.failure;
			}
			if (toolWrites?.captureFailure) {
				const error = toolWrites.captureFailure;
				failureCode = error.code;
				writeProofNotice = error.message;
				const code = safeDiagnosticLabel((error.cause as { code?: unknown } | undefined)?.code);
				toolSnapshot = { stage: error.snapshotStage!, ...(code && { failureCode: code }) };
			}
			changedFiles = changedPaths.length;
			const endLeafId = this.dependencies.getLogicalLeafId() ?? staged.startEntryId;
			const unverified = new Set(toolWrites?.unverified);
			if (toolWrites?.witnesses && (failureCode !== undefined || after.manifestId !== checkpointBefore.manifestId)) {
				const known = new Set([...changedPaths, ...(draft?.files.map((f) => f.path) ?? [])]);
				for (const path of toolWrites.witnesses.keys()) if (!known.has(path)) unverified.add(path);
			}
			if (!toolWrites && await this.dependencies.isObservation?.(checkpointBefore.manifestId)) {
				throw new Error("临时观察缺少写入凭据");
			}
			if (toolWrites && this.dependencies.persistToolSnapshots) {
				failureStage = "settled.publish";
				const stored = await this.dependencies.persistToolSnapshots(checkpointBefore, after, changedPaths, draft?.files ?? [], toolWrites);
				checkpointBefore = stored.before;
				after = stored.after;
			}
			unverifiedCount = unverified.size + (toolWrites?.uncaptured ?? 0);
			const checkpoint = createCheckpoint(this.dependencies.sessionIdentity, { ...staged, before: checkpointBefore }, after, changedPaths, userEntryId,
				endLeafId, reconciledVersions ?? (toolWrites && changedPaths.map((p) => toolWrites.versions.get(p)!)), draft, unverifiedCount);
			failureStage = "settled.checkpoint";
			const checkpointEntryId = await measure("settled.checkpoint", () =>
				this.dependencies.appendControl("pi-undo:checkpoint", checkpoint));
			if (checkpointEntryId === null) {
				failureStage = "checkpoint_entry_missing";
				this.lock("checkpoint_entry_missing");
				await this.dependencies.appendControl("pi-undo:barrier", { reason: "checkpoint_entry_missing" }).catch(() => {});
				return;
			}
			outcome = "ok";
			if (this.redoStack.length) {
				const retained = preservesFileRedo(checkpoint) ? this.redoStack.flatMap((entry) => {
					const file = asFileRedo(entry.checkpoint);
					return file ? [{ ...entry, checkpoint: file }] : [];
				}) : [];
				this.redoStack.splice(0, this.redoStack.length, ...retained);
			}
			this.undoStack.push(checkpoint);
			if (pendingTopologyFingerprint !== undefined) {
				this.startPendingAfterMaterialization(checkpoint, pendingTopologyFingerprint, staged.before, staged.changeCursor);
			} else if (changedPaths.length > 0) {
				this.prepareRestorePacks(after, checkpointBefore, changedPaths);
			}
		} catch (error) {
			const candidate = error as { name?: unknown; code?: unknown };
			failureName = safeDiagnosticLabel(candidate.name) ?? "Error";
			failureCode = safeDiagnosticLabel(candidate.code);
			if (failureStage === "settled.writeProof" && error instanceof WriteProofError) {
				writeProofNotice = error.message;
				if (error.snapshotStage) {
					const code = safeDiagnosticLabel((error.cause as { code?: unknown } | undefined)?.code);
					toolSnapshot = { stage: error.snapshotStage, ...(code === undefined ? {} : { failureCode: code }) };
				}
			}
			this.recordUnsafeExit(error);
			const resumable = !(error instanceof WriteProofError) && !(error instanceof WorkspaceLockError) &&
				!operationFailure(error) && failureStage !== "settled.checkpoint";
			await this.pauseHistory("settled_capture_failed", resumable ? toolWrites : undefined);
		} finally {
			const diagnostic: SettlementDiagnostic = {
				outcome,
				durationMs: Math.round(performance.now() - startedAt),
				timings: phaseTimings,
				...(changedFiles === undefined ? {} : { changedFiles }),
				...(skippedNestedPaths === 0 ? {} : { skippedNestedPaths }),
				...(fastPath === undefined ? {} : { fastPath }),
				...(outcome === "failed" ? { failureStage, failureName } : {}),
				...(failureCode === undefined ? {} : { failureCode }),
				...(toolSnapshot === undefined ? {} : { toolSnapshot }),
				...(unverifiedCount ? { unverifiedCount } : {}),
				...(captureDiagnostics.length === 0 ? {} : { captures: captureDiagnostics }),
			};
			this.reportSettlement(run, diagnostic, writeProofNotice);
		}
	}

	private reportInputFailure(run: RunCompletion, startedAt = performance.now()): void {
		this.reportSettlement(run, { outcome: "failed", durationMs: Math.round(performance.now() - startedAt), timings: [],
			failureStage: "settled.input", failureCode: "input_capture_failed" });
	}

	private reportSettlement(run: RunCompletion | undefined, result: SettlementDiagnostic, writeProofNotice?: string): void {
		const diagnostic = run ? { ...result, captureStats: run.captureStats } : result;
		if (run !== undefined) run.settlement = diagnostic;
		this.lastSettlementDiagnostic = diagnostic;
		try {
			const report = this.dependencies.onSettlement?.(diagnostic, writeProofNotice);
			if (report !== undefined) {
				const task = Promise.resolve(report).catch(() => {});
				this.backgroundTasks.add(task);
				void task.finally(() => this.backgroundTasks.delete(task));
			}
		} catch { /* 诊断写入失败不能改变检查点结果 */ }
	}

	manualPreview(): ManualPreview | undefined {
		const cp = this.undoStack.at(-1);
		if (this.disposed || this.locked || this.historyPaused || !cp?.review) return;
		return { id: cp.checkpointId, files: cp.review.map(({ path, status }) => ({ path, status })) };
	}

	async confirmManual(id: string, paths: readonly string[], availableOnly = false): Promise<OperationResult> {
		if (this.locked) return this.recoveryResult();
		if (this.disposed || this.operationInFlight || this.settling || this.runCompletion || !this.dependencies.isAgentIdle()) return { code: "busy", changedFiles: 0 };
		const cp = this.undoStack.at(-1), admit = this.dependencies.admitManual;
		const leaf = this.dependencies.getPhysicalLeafId?.();
		const current = () => this.undoStack.at(-1) === cp && !this.disposed && !this.locked && !this.historyPaused &&
			this.dependencies.getPhysicalLeafId?.() === leaf && this.dependencies.getLogicalLeafId() === cp?.endLeafId;
		if (!cp?.review || !admit || cp.checkpointId !== id || !current()) return { code: "noop", changedFiles: 0 };
		const selected = new Set(paths), files = cp.review.filter((f) => selected.has(f.path));
		if (files.length !== paths.length) return { code: "noop", changedFiles: 0 };
		this.operationInFlight = true;
		const deadline = Date.now() + COMMAND_LOCK_WAIT_MS;
		try {
			return await this.runBackground(() => this.withCaptureLock(async (): Promise<OperationResult> => {
				const claimBudget = Math.max(0, deadline - Date.now());
				if (!current()) return { code: "busy", changedFiles: 0 };
				const versions = files.length ? await admit(await this.dependencies.loadManifest(cp.beforeManifestId),
					await this.dependencies.loadManifest(cp.afterManifestId), files, claimBudget, availableOnly && cp.reviewOptional === true) : [];
				if (files.length && !versions.length && !cp.changedPaths.length) return { code: "write_conflict", changedFiles: 0 };
				checkOperation();
				if (!current()) return { code: "busy", changedFiles: 0 };
				const decision = reviewDecision(cp, versions);
				const resolved = applyDecision(cp, decision);
				if (resolved.review) return { code: "write_conflict", changedFiles: 0 };
				try {
					if (!await this.dependencies.appendControl("pi-undo:review", decision)) throw new Error("review_entry_missing");
				} catch {
					this.lock("manual_checkpoint_append_ambiguous");
					return this.recoveryResult();
				}
				this.undoStack[this.undoStack.length - 1] = resolved;
				return { code: "ok", changedFiles: 0 };
			}, files.length > 0, deadline));
		} catch (error) {
			if (this.recordUnsafeExit(error) || this.locked) return this.recoveryResult();
			if (error instanceof WorkspaceLockError && error.code === "lock_timeout") return { code: "busy", changedFiles: 0, message: error.message };
			if (error instanceof WriteConflict) return { code: "write_conflict", changedFiles: 0 };
			if (error instanceof Error && error.message === "nested_workspace_conflict") return { code: "nested_workspace_conflict", changedFiles: 0 };
			return { code: operationFailure(error) ?? "capture_failed", changedFiles: 0 };
		} finally { this.operationInFlight = false; }
	}

	async undo(partial = false): Promise<OperationResult> {
		if (this.locked) return this.recoveryResult();
		if (this.historyPaused && !this.dependencies.resumeToolCheckpoint) return this.historyPausedResult();
		return this.runOperation("undo", partial);
	}

	async redo(): Promise<OperationResult> {
		if (this.locked) return this.recoveryResult();
		if (this.historyPaused) return this.historyPausedResult();
		// 文件重做是否仍有效要等新轮次结算；不得为此中断正在运行的 Agent。
		if (this.redoStack.length === 0) return noop();
		if (this.runCompletion?.started && !this.dependencies.isAgentIdle()) return { code: "busy", changedFiles: 0 };
		return this.runOperation("redo");
	}

	private historyPausedResult(): OperationResult {
		const settlement = this.lastSettlementDiagnostic;
		return {
			code: "history_paused",
			changedFiles: 0,
			...(settlement === undefined ? {} : { settlement, timings: settlement.timings }),
		};
	}

	beforeTree(event: SessionBeforeTreeEvent): Promise<SessionBeforeTreeResult | undefined> {
		if (this.treeScope !== undefined) return Promise.resolve({ cancel: true });
		this.treeCancellationRequested = event.signal?.aborted ?? false;
		const scope = createOperationScope({ timeoutMs: this.operationTimeout(), signal: event.signal });
		this.treeScope = scope;
		const preparation = runWithOperationContext(scope.context, () => this.prepareTree(event));
		this.treePreparation = preparation.finally(() => {
			this.treePreparation = undefined;
			if (!this.pendingTree && !this.conversationLease) this.finishTreeScope();
		});
		return this.treePreparation;
	}

	private finishTreeScope(): void {
		this.treeScope?.dispose();
		this.treeScope = undefined;
	}

	private async prepareTree(event: SessionBeforeTreeEvent): Promise<SessionBeforeTreeResult | undefined> {
		// 导航请求不应中止正在生成的回复，也不应让上一轮未结算的检查点跨分支。
		if (this.staged || this.pendingInputCapture || this.runCompletion || this.settling || this.disposed ||
			this.locked || this.operationInFlight || this.treeCancellationRequested) return { cancel: true };
		if (this.historyPaused && !event.sessionOnly) return { cancel: true, sessionOnlyAvailable: true };
		this.operationInFlight = true;
		let lease: { release(): Promise<void> } | undefined;
		let preparingJournal = false;
		try {
			// 后台物化任务会持有 workspace lock；先等它结束，再进入树导航事务。
			await this.awaitAllPendingAfter();
			checkOperation();
			const scoped = this.dependencies.requiresToolProof?.() === true;
			const deadline = Date.now() + COMMAND_LOCK_WAIT_MS;
			lease = await this.dependencies.acquireWorkspaceLock(!event.sessionOnly && !scoped, deadline);
			const fenceBudget = Math.max(0, deadline - Date.now());
			if (event.sessionOnly) {
				if ((await this.dependencies.journal.loadPending()).length) throw new Error("仍有未完成事务");
				checkOperation();
				this.conversationLease = lease;
				return undefined;
			}
			const targetState = await this.dependencies.resolveTreeTarget(event.targetLeafId);
			let loadedTarget = await this.dependencies.loadManifest(targetState.targetManifestId);
			checkOperation();
			// 空作用域只证明对话边界，不能把没拍到的文件解读为不存在。沿实际跨越的
			// 检查点找到离目标最近的文件版本，后续仍逐路径核验全部版本链和现场。
			const empty = scoped && loadedTarget.workspaceIdentity === this.dependencies.workspaceIdentity && loadedTarget.coverage === EMPTY_SCOPE_COVERAGE;
			if (empty) {
				const edge = nearestFileBoundary(this.undoStack, targetState.undoStack);
				if (edge) loadedTarget = await this.dependencies.loadManifest(edge);
			}
			let treePaths: string[] | undefined;
			if (scoped) {
				let common = 0;
				const dest = targetState.undoStack;
				while (common < this.undoStack.length && this.undoStack[common]!.checkpointId === dest[common]?.checkpointId) common++;
				treePaths = [...new Set([...this.undoStack.slice(common), ...dest.slice(common)].flatMap((cp) => cp.changedPaths))].sort();
			}
			// 范围由跨越的检查点决定，与目标是否为旧完整快照无关。[] 只记录拓扑，不能退回全量。
			const rollback = await this.dependencies.capture(treePaths);
			const emptyBoundary = empty && loadedTarget.coverage === EMPTY_SCOPE_COVERAGE;
			checkOperation();
			// 作用域 after 只包含该 run 的 changedPaths；仅当它是最新 undo 栈顶时，
			// 当前 rollback 仍代表该叶子的文件状态，可直接做 session 导航。
			const legacyScope = !emptyBoundary && loadedTarget.coverage !== "complete" && !(scoped && loadedTarget.scopePaths);
			if (legacyScope && this.undoStack.at(-1)?.afterManifestId !== loadedTarget.manifestId) {
				throw new Error("tree_target_scoped_history_unsupported");
			}
			const boundary = legacyScope || emptyBoundary ? rollback : loadedTarget;
			const scope = scoped ? await this.dependencies.treeWriteScope!(rollback, boundary, this.undoStack, targetState.undoStack) : undefined;
			const target = scope?.target ?? boundary;
			const plan = await this.dependencies.planRestore(rollback, target, scope?.paths);
			const descriptor = this.createDescriptor("tree", rollback, target, plan, targetState.logicalLeafId, scope?.writeVersions);
			if (scoped) {
				// 移动会话前先排除已知争用，不跨 Pi 摘要或其他扩展的确认过程持有全局锁。
				// 真正应用时仍须重新取锁并核验归属和版本，不能复用预检结果。
				const probe = await this.dependencies.acquireTreeFence!(descriptor.scopePaths.length > 0, Date.now() + fenceBudget);
				try { await probe.release(); }
				catch (error) { this.lock("workspace_lock_release_failed"); throw error; }
				checkOperation();
			}
			preparingJournal = true;
			await this.dependencies.journal.prepare(descriptor, plan);
			this.pendingTree = { descriptor, rollback, target, plan, undoStack: targetState.undoStack, lease };
			if (this.treeCancellationRequested || this.treeScope?.context.signal.aborted) {
				await this.withRecoveryBudget(() => this.cancelPreparedTree());
				return { cancel: true };
			}
			return undefined;
		} catch (error) {
			this.recordUnsafeExit(error);
			if (lease !== undefined && !this.unsafeExit) {
				await lease.release().catch(() => { this.lock("workspace_lock_release_failed"); });
			}
			this.operationInFlight = false;
			if (!preparingJournal && !this.locked && error instanceof WorkspaceLockError && error.code === "lock_timeout") return { cancel: true, busy: error.message };
			if (!preparingJournal && !event.sessionOnly && !this.locked && !this.unsafeExit && !this.treeCancellationRequested &&
				!operationFailure(error)) return { cancel: true, sessionOnlyAvailable: true };
			return { cancel: true };
		}
	}

	afterTree(event: SessionTreeEvent): Promise<void> {
		if (this.treeApplication !== undefined) return this.treeApplication;
		const application = runWithOperationContext(this.treeScope?.context, () => this.applyPreparedTree(event));
		this.treeApplication = application.finally(() => {
			this.treeApplication = undefined;
			this.finishTreeScope();
		});
		return this.treeApplication;
	}

	private async finishConversationTree(moved: boolean): Promise<void> {
		const lease = this.conversationLease;
		if (!lease) return;
		this.conversationLease = undefined;
		try {
			// 仅在 Pi 实际移动后截断目标分支的文件历史。其他扩展取消导航时不留屏障。
			if (moved) {
				this.lastAppliedTargetManifest = this.warmUpManifest = undefined;
				await this.pauseHistory("tree_session_only");
			}
		} finally {
			await lease.release().catch(() => this.lock("workspace_lock_release_failed"));
			this.operationInFlight = false;
		}
	}

	private async applyPreparedTree(event: SessionTreeEvent): Promise<void> {
		if (this.conversationLease) return this.finishConversationTree(true);
		const pending = this.pendingTree;
		if (pending === undefined) return;
		this.pendingTree = undefined;
		let fence: { release(): Promise<void> } | undefined;
		try {
			if (this.dependencies.requiresToolProof?.()) {
				const paths = pending.descriptor.scopePaths;
				fence = await this.dependencies.acquireTreeFence!(paths.length > 0);
				if ((await this.dependencies.ownedPaths!(paths)).length !== paths.length) throw new Error("nested_workspace_conflict");
				const invalid = await this.dependencies.versionConflicts!(pending.descriptor.writeVersions ?? []);
				if (invalid.length) throw new WriteConflict(invalid);
			}
			const navigationTarget = event.navigationTargetLeafId === undefined ? event.newLeafId : event.navigationTargetLeafId;
			if (navigationTarget !== pending.descriptor.toLogicalLeaf) {
				this.lock("session_navigation_diverged");
				await this.dependencies.journal.setPhase(pending.descriptor.opId, "RECOVERY_REQUIRED");
				return;
			}
			await this.setJournalPhases(pending.descriptor.opId, [
				{ phase: "SESSION_MOVED", observedLogicalLeaf: event.newLeafId },
				{ phase: "APPLYING" },
			]);
			checkOperation();
			const applied = await this.dependencies.applyRestore(
				pending.plan,
				pending.target,
				{ opId: pending.descriptor.opId },
			);
			if (applied.code !== "ok") {
				this.lock("restore_failed");
				await this.dependencies.journal.setPhase(pending.descriptor.opId, "RECOVERY_REQUIRED");
				return;
			}
			checkOperation();
			await this.dependencies.journal.setPhase(pending.descriptor.opId, "FILES_VERIFIED");
			const cursorResult = await this.dependencies.appendCursor(
				createTreeCursor(pending.descriptor, event.newLeafId, pending.undoStack),
			);
			if (cursorResult.kind !== "durable") {
				this.lock(cursorResult.kind === "recovery_required" ? cursorResult.reason : "cursor_recovery_required");
				await this.dependencies.journal.setPhase(pending.descriptor.opId, "RECOVERY_REQUIRED");
				return;
			}
			await this.dependencies.journal.setPhase(pending.descriptor.opId, "CURSOR_COMMITTED");
			await this.dependencies.journal.markCommitted(pending.descriptor.opId);
			this.undoStack.splice(0, this.undoStack.length, ...pending.undoStack);
			this.redoStack.length = 0;
		} catch (error) {
			this.recordUnsafeExit(error);
			this.lock("tree_recovery_failed");
		} finally {
			if (!this.unsafeExit && !operationHasUnconfirmedExit()) {
				await fence?.release().catch(() => { this.lock("workspace_lock_release_failed"); });
				await pending.lease.release().catch(() => { this.lock("workspace_lock_release_failed"); });
			}
			this.operationInFlight = false;
		}
	}

	async cancelTree(): Promise<void> {
		this.treeCancellationRequested = true;
		this.treeScope?.cancel();
		await this.treePreparation;
		await this.treeApplication;
		await this.finishConversationTree(false);
		if (this.pendingTree !== undefined) await this.withRecoveryBudget(() => this.cancelPreparedTree());
		this.finishTreeScope();
	}

	private async cancelPreparedTree(): Promise<void> {
		const pending = this.pendingTree;
		if (pending === undefined) return;
		this.pendingTree = undefined;
		try {
			if (this.dependencies.getLogicalLeafId() !== pending.descriptor.fromLogicalLeaf) {
				this.lock("tree_cancel_session_moved");
				await this.dependencies.journal.setPhase(pending.descriptor.opId, "RECOVERY_REQUIRED");
				return;
			}
			await this.dependencies.journal.setPhase(pending.descriptor.opId, "ABORTING");
			await this.dependencies.journal.setPhase(pending.descriptor.opId, "ABORTED");
		} catch (error) {
			this.recordUnsafeExit(error);
			this.lock("tree_cancel_failed");
		} finally {
			if (!this.unsafeExit && !operationHasUnconfirmedExit()) {
				await pending.lease.release().catch(() => { this.lock("workspace_lock_release_failed"); });
			}
			this.operationInFlight = false;
		}
	}

	async recover(): Promise<void> {
		if (this.recoveryCompleted) return;
		const recoveryInFlight = this.recoveryInFlight;
		if (recoveryInFlight !== undefined) {
			await recoveryInFlight;
			return;
		}
		const recovery = (async (): Promise<void> => {
			try {
				const result = await this.dependencies.recoverPending();
				if (result.kind === "locked") this.lock(result.reason ?? "recovery_failed");
			} catch {
				this.lock("recovery_failed");
			} finally {
				this.recoveryCompleted = true;
			}
		})();
		this.recoveryInFlight = recovery;
		await recovery;
	}

	private runOperation(action: "undo" | "redo", partial = false): Promise<OperationResult> {
		if (this.disposed || this.operationInFlight || this.activeOperation !== undefined) return Promise.resolve({ code: "busy", changedFiles: 0 });
		this.operationId = `op-${randomUUID()}`;
		this.dependencies.onOperationStart?.(this.operationId);
		const scope = createOperationScope({
			timeoutMs: this.operationTimeout(), onProgress: this.dependencies.onProgress, onProcess: this.dependencies.onProcess,
		});
		this.activeScope = scope;
		const opId = this.operationId;
		const task = runWithOperationContext(scope.context, () => this.performOperation(action, partial)).then(async (result) => {
			await this.dependencies.onOperationEnd?.(opId, result, action).catch(() => {});
			return result;
		});
		this.activeOperation = task.finally(() => {
			scope.dispose();
			this.activeScope = undefined;
			this.activeOperation = undefined;
			this.transaction = undefined;
			this.operationId = undefined;
		});
		return this.activeOperation;
	}

	private async performOperation(action: "undo" | "redo", partial: boolean): Promise<OperationResult> {
		if (this.locked) return this.recoveryResult();
		if (this.operationInFlight) return { code: "busy", changedFiles: 0 };
		const profile = new OperationProfiler(this.dependencies.onProgress);
		let settlement: SettlementDiagnostic | undefined;
		const done = (result: OperationResult): OperationResult => profile.attach({
			...result,
			...(settlement === undefined || (settlement.outcome === "ok" &&
				settlement.durationMs < 1_000 && settlement.fastPath === undefined)
				? {} : { settlement }),
		});
		this.operationInFlight = true;
		this.operationAction = action;
		this.promptDeferralInFlight = true;
		this.lastSafetyManifestId = null;
		let lease: { release(): Promise<void> } | undefined;
		try {
			const checkpointRun = this.runCompletion;
			const [idleReady, checkpointReady] = await Promise.all([
				profile.measure("idle", () => this.ensureIdle()),
				this.waitForCheckpoint(profile),
			]);
			settlement = checkpointRun?.settlement;
			if (settlement !== undefined) profile.addSettlement(settlement);
			if (!idleReady || !checkpointReady) {
				checkOperation();
				return done({ code: "idle_timeout", changedFiles: 0 });
			}
			if (this.locked) return done(this.recoveryResult());
			// 本次命令等的是刚结束的输入；即使无写入、旧栈仍可用，也不能在空清单失败时改撤上一轮。
			if (!this.historyPaused && settlement?.failureStage === "settled.input") {
				return done({ code: "capture_failed", changedFiles: 0 });
			}
			if (this.historyPaused && action === "undo" && !this.disposed && this.dependencies.resumeToolCheckpoint) {
				let stack: readonly CheckpointRecord[] | undefined;
				try {
					stack = await this.withCaptureLock(this.dependencies.resumeToolCheckpoint, true, Date.now() + COMMAND_LOCK_WAIT_MS);
				} catch (error) {
					if (error instanceof WorkspaceLockError && error.code === "lock_timeout" && !this.locked) {
						return done({ code: "busy", changedFiles: 0, message: error.message });
					}
					throw error;
				}
				if (stack?.length && !this.locked) {
					this.undoStack.splice(0, this.undoStack.length, ...stack);
					this.historyPaused = false;
				}
				if (this.locked) return done(this.recoveryResult());
			}
			if (this.historyPaused) return done(this.historyPausedResult());
			if (this.disposed) return done({ code: "busy", changedFiles: 0 });
			// Pi 空闲早于扩展 settled 完成；只有本轮完成凭据已终结才能选择目标。
			const redo = action === "redo" ? this.redoStack.at(-1) : undefined;
			const checkpoint = action === "undo" ? this.undoStack.at(-1) : redo?.checkpoint;
			if (checkpoint === undefined) return done(noop());
			// 旧版的可选候选也要在撤销前展示。只有显式 partial 才可直接取已核验的非空子集。
			if (checkpoint.review && (!checkpoint.reviewOptional || (action === "undo" && !(partial && checkpoint.changedPaths.length)))) return done({ code: "review_required", changedFiles: 0,
				message: "本轮还有待确认文件，请运行 /undo checkpoint 选择范围" });
			if (checkpoint.changedPaths.length && this.dependencies.requiresToolProof?.() && checkpoint.writeScope === undefined) {
				return done({ code: "legacy_scope_unverified", changedFiles: 0, message: "旧检查点没有窗口写入凭据；可用 /diff 查看，未更改文件或会话" });
			}
			const targetManifestId = redo?.targetManifestId;
			const afterPending = action === "undo" && isCheckpointAfterPending(checkpoint);
			if (action === "redo" && isCheckpointAfterPending(checkpoint) && targetManifestId === undefined) {
				return done({ code: "recovery_required", changedFiles: 0, message: "redo_after_pending" });
			}
			let materializedAfterId: ManifestId | undefined;
			if (afterPending) {
				// 后台物化任务可能正在持有 workspace lock；必须在取锁前等待，避免互等。
				materializedAfterId = await profile.measure("materialize", () =>
					this.awaitPendingAfter(checkpoint.checkpointId));
			}
			// 同文件也可并行读取不可变清单并规划。拿到提交范围后才检查现场、版本和归属；
			// 其他窗口已提交时丢弃旧计划，按最新版本合成片段或报告冲突。
			const restoreTargetManifestId = action === "redo" && checkpoint.writeScope === "tool-files-v1" && !isCheckpointAfterPending(checkpoint)
				? checkpoint.afterManifestId : targetManifestId ?? (action === "undo" ? checkpoint.beforeManifestId : checkpoint.afterManifestId);
			const referenceManifestId = action === "undo"
				? materializedAfterId ?? checkpoint.afterManifestId
				: checkpoint.beforeManifestId;
			const forcePendingCapture = afterPending && materializedAfterId === undefined;
			let writeVersions = checkpoint.writeVersions?.map((v) => action === "undo" ? { path: v.path, before: v.after, after: v.before } : v);
			let preview: Awaited<ReturnType<NonNullable<ControllerDependencies["previewRestore"]>>>;
			let prepared: { target: SnapshotManifest; plan: RestorePlan } | undefined;
			let deferred = false;
			if (!forcePendingCapture && checkpoint.changedPaths.length && this.dependencies.requiresToolProof?.() && this.dependencies.acquireCommandLock) {
				try {
					const [source, target] = await profile.measure("load", () => allCompleted([
						this.dependencies.loadManifest(referenceManifestId), this.dependencies.loadManifest(restoreTargetManifestId),
					] as const));
					// 延迟创建记录尚无正文。只能在命令锁内核对现场并持久化回滚端后规划。
					deferred = this.dependencies.isDeferred?.(source) === true;
					if (!deferred) {
						const plan = await profile.measure("plan", () => this.dependencies.planRestore(source, target, checkpoint.changedPaths));
						prepared = { target, plan };
						if (writeVersions?.length && checkpoint.writeScope === "tool-files-v1" && !isCheckpointAfterPending(checkpoint)) {
							try { preview = await this.dependencies.previewRestore?.(source, target, plan, writeVersions, action); }
							catch (error) { rethrowOperationFailure(error); }
						}
					}
				} catch (error) {
					if (operationFailure(error) !== undefined || isUnconfirmedExit(error)) throw error;
					return done({ code: "restore_failed_safe", changedFiles: 0 });
				}
			}
			try {
				lease = await profile.measure("lock", () => this.dependencies.acquireCommandLock?.(checkpoint.changedPaths)
					?? this.dependencies.acquireWorkspaceLock(true));
			} catch (error) {
				if (operationFailure(error) !== undefined || isUnconfirmedExit(error)) throw error;
				checkOperation();
				return done({ code: "busy", changedFiles: 0, ...(error instanceof WorkspaceLockError && error.code === "lock_timeout"
					? { message: `${error.message}；未修改文件或移动会话，可继续输入，稍后重试` } : {}) });
			}
			checkOperation();
			if (checkpoint.changedPaths.length === 0) {
				const result = await this.runSessionOnlyOperation(action, checkpoint, targetManifestId, profile);
				return done(this.advanceHistory(action, checkpoint, result));
			}
			// 旧检查点可能先于子会话登记。不能悄悄做半次撤回，也不能提前移动游标。
			if (this.dependencies.ownedPaths !== undefined &&
				(await this.dependencies.ownedPaths(checkpoint.changedPaths)).length !== checkpoint.changedPaths.length) {
				return done({ code: "nested_workspace_conflict", changedFiles: 0,
					message: "该检查点涉及已独立管理的子目录；未修改文件或移动会话" });
			}
			let fragment: Awaited<ReturnType<NonNullable<ControllerDependencies["fragmentRestore"]>>>;
			const resolveFragments = (conflicts: readonly string[]) => {
				if (deferred || !writeVersions?.length || checkpoint.writeScope !== "tool-files-v1" || isCheckpointAfterPending(checkpoint)) return;
				return this.dependencies.fragmentRestore?.(writeVersions, referenceManifestId, restoreTargetManifestId, conflicts, action, partial);
			};
			const conflict = (error: WriteConflict) => done({ code: "write_conflict", changedFiles: 0,
				message: error.message + (!partial && action === "undo" && checkpoint.changedPaths.length > 1 && checkpoint.writeScope === "tool-files-v1"
					? "。可用 /undo partial 只撤回能安全恢复的文件" : "") });
			if (preview && await preview.current()) {
				fragment = preview;
			} else if (writeVersions && this.dependencies.versionConflicts) {
				const conflicts = await this.dependencies.versionConflicts(writeVersions);
				if (conflicts.length) {
					fragment = await resolveFragments(conflicts);
					if (!fragment) return conflict(new WriteConflict(conflicts));
				}
			}
			let rollback: SnapshotManifest;
			try {
				rollback = fragment?.rollback ?? await profile.measure("capture", () =>
					forcePendingCapture || this.dependencies.captureSafety === undefined
						? this.dependencies.capture(checkpoint.changedPaths)
						: this.dependencies.captureSafety(
							referenceManifestId,
							restoreTargetManifestId,
							checkpoint.changedPaths,
						));
			} catch (error) {
				if (operationFailure(error) !== undefined || isUnconfirmedExit(error)) throw error;
				if (!(error instanceof WriteConflict)) return done({ code: "capture_failed", changedFiles: 0 });
				// 版本头未动但磁盘有差异：按完整现场重新计算，不把外部写入冒充为工具版本。
				fragment = await resolveFragments([]);
				if (!fragment) return conflict(error);
				rollback = fragment.rollback;
			}
			if (fragment) writeVersions = fragment.versions;
			const effective = partial && writeVersions && writeVersions.length < checkpoint.changedPaths.length
				? projectHistory(checkpoint, { checkpointId: checkpoint.checkpointId, paths: writeVersions.map((v) => v.path) }) : checkpoint;
			let target: SnapshotManifest;
			let plan: RestorePlan;
			let targetLogicalLeaf: string | null;
			try {
				if (preview && fragment === preview) {
					({ target, plan } = preview);
				} else if (prepared && !fragment && rollback.manifestId === referenceManifestId) {
					({ target, plan } = prepared);
				} else {
					target = fragment?.target ?? await profile.measure("load", () =>
						this.dependencies.loadManifest(restoreTargetManifestId));
					plan = await profile.measure("plan", () =>
						this.dependencies.planRestore(rollback, target, effective.changedPaths));
				}
			targetLogicalLeaf = checkpoint.filesOnly ? this.dependencies.getLogicalLeafId() : this.dependencies.resolveSessionTarget(action, checkpoint);
			} catch (error) {
				if (operationFailure(error) !== undefined || isUnconfirmedExit(error)) throw error;
				return done({ code: "restore_failed_safe", changedFiles: 0 });
			}
			const descriptor = this.createDescriptor(action, rollback, target, plan, targetLogicalLeaf, writeVersions);
			this.transaction = { descriptor, rollback, target, cursorDurable: false };
			await profile.measure("journal", () => this.dependencies.journal.prepare(descriptor, plan));
			const navigation = checkpoint.filesOnly ? { cancelled: false, logicalLeafId: this.dependencies.getLogicalLeafId() }
				: await profile.measure("navigate", () => this.dependencies.navigateSession(action, checkpoint));
			if (navigation.cancelled) {
				await profile.measure("journal", async () => {
					await this.dependencies.journal.setPhase(descriptor.opId, "ABORTING");
					await this.dependencies.journal.setPhase(descriptor.opId, "ABORTED");
				});
				return done({ code: "restore_failed_safe", changedFiles: 0 });
			}
			if (navigation.logicalLeafId !== descriptor.toLogicalLeaf) {
				this.lock("session_navigation_diverged");
				await profile.measure("journal", () =>
					this.dependencies.journal.setPhase(descriptor.opId, "RECOVERY_REQUIRED"));
				return done({ code: "recovery_required", changedFiles: 0 });
			}
			await profile.measure("journal", () => this.setJournalPhases(descriptor.opId, [
				{ phase: "SESSION_MOVED", observedLogicalLeaf: navigation.logicalLeafId },
				{ phase: "APPLYING" },
			]));
			const applied = await profile.measure("apply", () =>
				this.dependencies.applyRestore(plan, target, { opId: descriptor.opId }));
			if (applied.code !== "ok") {
				const result = await this.compensate(descriptor, rollback, target, applied);
				return done(result.code === "restore_failed_safe" && applied.failureCode !== undefined
					? { ...result, code: applied.failureCode } : result);
			}
			// 恢复器依据 durable cursor 决定回滚或补完；cursor 发布前保留 APPLYING，
			// 发布成功后将 FILES_VERIFIED 与 CURSOR_COMMITTED 合并为一次原子写入。
			const cursor = createCursor(this.undoStack, this.redoStack, descriptor, action, effective);
			const cursorResult = await profile.measure("cursor", () => this.dependencies.appendCursor(cursor));
			if (cursorResult.kind === "recovery_required") {
				this.lock(cursorResult.reason);
				await profile.measure("journal", () =>
					this.dependencies.journal.setPhase(descriptor.opId, "RECOVERY_REQUIRED").catch(() => {}));
				return done({ code: "recovery_required", changedFiles: applied.verifiedPaths });
			}
			if (cursorResult.kind === "volatile") {
				return done(await profile.measure("compensate", () => this.compensate(descriptor, rollback, target, {
					code: "recovery_required",
					verifiedPaths: applied.verifiedPaths,
					totalPaths: applied.totalPaths,
				})));
			}
			this.transaction.cursorDurable = true;
			await profile.measure("commit", async () => {
				await this.setJournalPhases(descriptor.opId, [
					{ phase: "FILES_VERIFIED" },
					{ phase: "CURSOR_COMMITTED" },
				]);
				await this.dependencies.journal.markCommitted(descriptor.opId);
			});
			this.lastSafetyManifestId = rollback.manifestId;
			let historyCheckpoint = effective;
			if (action === "undo" && afterPending) {
				// 本次 capture 的 rollback 就是 pending run 的 after 状态；用它补全 redo 记录。
				historyCheckpoint = withAfterManifest(checkpoint, rollback.manifestId);
				this.resolvedAfter.set(checkpoint.checkpointId, rollback.manifestId);
			} else if (action === "redo" && isCheckpointAfterPending(checkpoint) && targetManifestId !== undefined) {
				historyCheckpoint = withAfterManifest(checkpoint, targetManifestId);
				this.resolvedAfter.set(checkpoint.checkpointId, targetManifestId);
			}
			if (checkpoint.changedPaths.length > 0) {
				this.lastAppliedTargetManifest = target;
				this.lastAppliedTargetAt = performance.now();
			}
			const changedFiles = fragment ? new Set([...plan.deletePaths, ...plan.writePaths]).size : applied.verifiedPaths;
			return done(this.advanceHistory(action, historyCheckpoint, { code: "ok", changedFiles,
				...(fragment && !changedFiles ? { versionOnly: true, message: "已更新本轮修改的生效状态；保留后续写入，文件内容未变" } : {}) }));
		} catch (error) {
			if (this.recordUnsafeExit(error)) return done(this.recoveryResult());
			const reason = operationFailure(error);
			const tx = this.transaction;
			if (reason !== undefined && !tx?.cursorDurable) {
				if (tx !== undefined) {
					const recovered = tx.rollback !== undefined && tx.target !== undefined
						? await this.compensate(tx.descriptor, tx.rollback, tx.target, { code: "restore_failed_safe", verifiedPaths: 0, totalPaths: 0 })
						: await this.compensateSessionOnly(tx.descriptor);
					if (recovered.code === "recovery_required") return done(recovered);
				}
				return done({ code: reason, changedFiles: 0 });
			}
			this.lock("operation_failed");
			return done(this.recoveryResult());
		} finally {
			if (operationHasUnconfirmedExit()) this.recordUnsafeExit({ code: "process_exit_unconfirmed" });
			const activeLease = lease;
			if (activeLease !== undefined && !this.unsafeExit) {
				await profile.measure("unlock", () =>
					activeLease.release().catch(() => { this.lock("workspace_lock_release_failed"); }));
			}
			this.operationAction = undefined;
			this.promptDeferralInFlight = false;
			this.operationInFlight = false;
		}
	}

	private advanceHistory(
		action: "undo" | "redo",
		checkpoint: CheckpointRecord,
		result: OperationResult,
	): OperationResult {
		if (result.code !== "ok") return result;
		if (checkpoint.filesOnly && !result.message) result = { ...result, message: "仅更新文件，保留当前对话" };
		const retainedFiles = (checkpoint.review?.length ?? 0) + (checkpoint.unverifiedCount ?? 0) + (checkpoint.skippedConflicts ?? 0);
		if (retainedFiles) {
			const effect = result.message ?? (result.changedFiles ? "已处理可核验的改动" : "仅切换对话");
			result = action === "redo"
				? { ...result, retainedFiles, retainedFromUndo: true, message: effect + `，上次未撤回的 ${retainedFiles} 项仍保留` }
				: { ...result, retainedFiles, message: effect + `，另有 ${retainedFiles} 项${checkpoint.skippedConflicts ? "冲突或未确认" : "来源未确认"}，已保留` };
		} else if (!result.changedFiles && !result.message) result = { ...result, message: "仅切换对话，未修改文件" };
		if (action === "undo") {
			if (this.lastSafetyManifestId === null) return result;
			this.undoStack.pop();
			this.redoStack.push({ checkpoint, targetManifestId: this.lastSafetyManifestId });
			return checkpoint.filesOnly ? result : { ...result, refillPrompt: checkpoint.rawPrompt };
		}
		this.redoStack.pop();
		this.undoStack.push(checkpoint);
		return result;
	}

	private async runSessionOnlyOperation(
		action: "undo" | "redo",
		checkpoint: CheckpointRecord,
		targetManifestId: ManifestId | undefined,
		profile: OperationProfiler,
	): Promise<OperationResult> {
		const rollbackManifestId = action === "undo"
			? checkpoint.afterManifestId
			: checkpoint.beforeManifestId;
		const targetId = targetManifestId ?? (
			action === "undo" ? checkpoint.beforeManifestId : checkpoint.afterManifestId
		);
		const plan = emptyRestorePlan(rollbackManifestId, targetId);
		const targetLogicalLeaf = this.dependencies.resolveSessionTarget(action, checkpoint);
		const descriptor = this.createDescriptorFromManifestIds(
			action,
			rollbackManifestId,
			targetId,
			plan,
			targetLogicalLeaf,
		);
		this.transaction = { descriptor, cursorDurable: false };
		await profile.measure("journal", () => this.dependencies.journal.prepare(descriptor, plan));
		const navigation = await profile.measure("navigate", () =>
			this.dependencies.navigateSession(action, checkpoint));
		if (navigation.cancelled) {
			await profile.measure("journal", async () => {
				await this.dependencies.journal.setPhase(descriptor.opId, "ABORTING");
				await this.dependencies.journal.setPhase(descriptor.opId, "ABORTED");
			});
			return { code: "restore_failed_safe", changedFiles: 0 };
		}
		if (navigation.logicalLeafId !== descriptor.toLogicalLeaf) {
			this.lock("session_navigation_diverged");
			await profile.measure("journal", () =>
				this.dependencies.journal.setPhase(descriptor.opId, "RECOVERY_REQUIRED"));
			return { code: "recovery_required", changedFiles: 0 };
		}
		await profile.measure("journal", () => this.setJournalPhases(descriptor.opId, [
			{ phase: "SESSION_MOVED", observedLogicalLeaf: navigation.logicalLeafId },
			{ phase: "APPLYING" },
			{ phase: "FILES_VERIFIED" },
		]));
		const cursorResult = await profile.measure("cursor", () =>
			this.dependencies.appendCursor(createCursor(this.undoStack, this.redoStack, descriptor, action, checkpoint)));
		if (cursorResult.kind === "recovery_required") {
			this.lock(cursorResult.reason);
			await profile.measure("journal", () =>
				this.dependencies.journal.setPhase(descriptor.opId, "RECOVERY_REQUIRED").catch(() => {}));
			return { code: "recovery_required", changedFiles: 0 };
		}
		if (cursorResult.kind === "volatile") {
			return profile.measure("compensate", () => this.compensateSessionOnly(descriptor));
		}
		this.transaction.cursorDurable = true;
		await profile.measure("commit", async () => {
			await this.dependencies.journal.setPhase(descriptor.opId, "CURSOR_COMMITTED");
			await this.dependencies.journal.markCommitted(descriptor.opId);
		});
		this.lastSafetyManifestId = rollbackManifestId;
		return { code: "ok", changedFiles: 0 };
	}

	private async compensateSessionOnly(descriptor: OperationDescriptor): Promise<OperationResult> {
		try {
			return await this.withRecoveryBudget(() => this.compensateSessionOnlyWithinBudget(descriptor));
		} catch {
			this.lock("session_only_recovery_failed");
			return this.recoveryResult();
		}
	}

	private async compensateSessionOnlyWithinBudget(descriptor: OperationDescriptor): Promise<OperationResult> {
		try {
			await this.dependencies.journal.setPhase(descriptor.opId, "ABORTING");
			if (!await this.dependencies.restoreSessionLeaf(descriptor.fromLogicalLeaf)) {
				throw new Error("session rollback failed");
			}
			await this.dependencies.journal.setPhase(descriptor.opId, "ABORTED");
			return { code: "restore_failed_safe", changedFiles: 0 };
		} catch {
			this.lock("session_only_recovery_failed");
			await this.dependencies.journal.setPhase(descriptor.opId, "RECOVERY_REQUIRED").catch(() => {});
			return this.recoveryResult();
		}
	}

	private async setJournalPhases(
		opId: string,
		transitions: ReadonlyArray<{
			readonly phase: Parameters<JournalPort["setPhase"]>[1];
			readonly observedLogicalLeaf?: string | null;
		}>,
	): Promise<void> {
		if (this.dependencies.journal.setPhases !== undefined) {
			await this.dependencies.journal.setPhases(opId, transitions);
			return;
		}
		for (const transition of transitions) {
			await this.dependencies.journal.setPhase(opId, transition.phase, {
				...(transition.observedLogicalLeaf === undefined
					? {}
					: { observedLogicalLeaf: transition.observedLogicalLeaf }),
			});
		}
	}

	private async waitForCheckpoint(profile: OperationProfiler): Promise<boolean> {
		const deadline = currentOperationContext()?.deadline ?? Date.now() + this.operationTimeout();
		const input = this.pendingInputCapture?.promise, commit = this.inputCommit;
		if (input !== undefined && !await profile.measure("inputCapture", () => waitForCompletion(input, deadline))) return false;
		return profile.measure("checkpoint", async () => {
			if (commit !== undefined && !await waitForCompletion(commit, deadline)) return false;
			const run = this.runCompletion;
			if (run?.started) return waitForCompletion(run.promise, deadline);
			// 输入预检失败时没有 message_end/settled；候选快照不属于已启动的 run。
			this.staged = undefined;
			this.deferAgentStartUntilMessageEnd = false;
			this.inputRun.finish(run);
			return true;
		});
	}

	private async ensureIdle(): Promise<boolean> {
		if (this.dependencies.isAgentIdle()) return true;
		try {
			await this.dependencies.abortAgent();
			return await this.dependencies.waitForIdle(this.dependencies.clock() + 30_000);
		} catch (error) {
			rethrowOperationFailure(error);
			return false;
		}
	}

	private async captureWithWorkspaceLock(scopePaths?: readonly string[]): Promise<SnapshotManifest> {
		if (this.warmUpInFlight !== undefined) await this.warmUpInFlight;
		return this.withCaptureLock(() => this.dependencies.capture(scopePaths));
	}

	private async withCaptureLock<T>(capture: () => Promise<T>, forMutation?: MutationFence, deadlineMs?: number): Promise<T> {
		const lease = await this.dependencies.acquireWorkspaceLock(forMutation, deadlineMs);
		try {
			checkOperation();
			return await capture();
		} catch (error) {
			this.recordUnsafeExit(error);
			throw error;
		} finally {
			if (!this.unsafeExit) {
				try { await lease.release(); } catch (error) {
					if (forMutation) this.lock("manual_checkpoint_unlock_failed");
					throw error;
				}
			}
		}
	}

	private async captureScopedWithWorkspaceLock(
		scopePaths: readonly string[],
		topologyFingerprint: string,
	): Promise<SnapshotManifest> {
		const captureScoped = this.dependencies.captureScoped;
		if (captureScoped === undefined) throw new Error("scoped_capture_unavailable");
		const warmUp = this.warmUpInFlight;
		if (warmUp !== undefined) await warmUp;
		const lease = await this.dependencies.acquireWorkspaceLock();
		try {
			return await captureScoped(scopePaths, topologyFingerprint);
		} catch (error) {
			this.recordUnsafeExit(error);
			throw error;
		} finally {
			if (!this.unsafeExit) await lease.release();
		}
	}

	private prepareRestorePacks(source: SnapshotManifest, target: SnapshotManifest, paths: readonly string[]): void {
		const prepare = this.dependencies.prepareDurableRestore;
		if (this.disposed || this.locked || prepare === undefined) return;
		// 两个方向串行预制，避免争抢磁盘。命令只等待快照，缓存未就绪时可现场创建包。
		void this.runBackground(async () => {
			await prepare(source, target, paths);
			if (!this.disposed && this.operationAction !== "undo") await prepare(target, source, paths);
		}).catch((error) => { this.recordUnsafeExit(error); });
	}

	private startPendingAfterMaterialization(
		checkpoint: CheckpointRecord,
		topologyFingerprint: string,
		before?: SnapshotManifest,
		cursor?: SettledChangeCursor,
	): void {
		const checkpointId = checkpoint.checkpointId;
		if (this.pendingAfter.has(checkpointId)) return;
		const promise = this.runBackground(async () => {
			try {
				const manifest = before !== undefined && cursor !== undefined && this.dependencies.captureIncremental !== undefined
					? await this.captureIncrementalWithWorkspaceLock(before, checkpoint.changedPaths, cursor)
					: await this.captureScopedWithWorkspaceLock(checkpoint.changedPaths, topologyFingerprint);
				await this.persistMaterializedAfter(checkpoint, manifest);
				this.applyMaterializedAfter(checkpointId, manifest.manifestId);
				if (before !== undefined && manifest.coverage === "complete") {
					const undo = this.operationAction === "undo" ? this.activeOperation : undefined;
					if (undo === undefined) {
						this.prepareRestorePacks(manifest, before, checkpoint.changedPaths);
					} else {
						// 用户已在等此快照：先让前台撤销，勿与它重复建包。提交后按实际 redo 目标预制。
						void undo.then((result) => {
							const next = this.redoStack.at(-1);
							if (result.code === "ok" && next?.checkpoint.checkpointId === checkpointId &&
								next.targetManifestId === manifest.manifestId) this.prepareRestorePacks(before, manifest, checkpoint.changedPaths);
						}).catch(() => {});
					}
				}
				return manifest.manifestId;
			} catch (error) {
				this.recordUnsafeExit(error);
				return undefined;
			}
		}, true);
		this.pendingAfter.set(checkpointId, { promise, topologyFingerprint, before, cursor });
	}

	private async captureIncrementalWithWorkspaceLock(
		before: SnapshotManifest, paths: readonly string[], cursor: SettledChangeCursor,
	): Promise<SnapshotManifest> {
		const lease = await this.dependencies.acquireWorkspaceLock();
		try {
			return await this.dependencies.captureIncremental!(before, paths, cursor);
		} catch (error) {
			this.recordUnsafeExit(error);
			throw error;
		} finally {
			if (!this.unsafeExit) await lease.release();
		}
	}

	private async persistMaterializedAfter(checkpoint: CheckpointRecord, manifest: SnapshotManifest): Promise<void> {
		if (manifest.coverage === "complete") await this.dependencies.persistMaterializedAfter?.(checkpoint, manifest);
	}

	private applyMaterializedAfter(checkpointId: string, afterManifestId: ManifestId): void {
		this.resolvedAfter.set(checkpointId, afterManifestId);
		for (let index = 0; index < this.undoStack.length; index += 1) {
			const checkpoint = this.undoStack[index]!;
			if (checkpoint.checkpointId === checkpointId) {
				this.undoStack[index] = withAfterManifest(checkpoint, afterManifestId);
			}
		}
		for (let index = 0; index < this.redoStack.length; index += 1) {
			const entry = this.redoStack[index]!;
			if (entry.checkpoint.checkpointId === checkpointId) {
				this.redoStack[index] = { ...entry, checkpoint: withAfterManifest(entry.checkpoint, afterManifestId) };
			}
		}
	}

	private async awaitPendingAfter(checkpointId: string): Promise<ManifestId | undefined> {
		const pending = this.pendingAfter.get(checkpointId);
		if (pending !== undefined) {
			const materialized = await pending.promise;
			if (materialized !== undefined) return materialized;
		}
		return this.resolvedAfter.get(checkpointId);
	}

	private async awaitAllPendingAfter(): Promise<void> {
		if (this.pendingAfter.size === 0) return;
		await Promise.allSettled([...this.pendingAfter.values()].map((entry) => entry.promise));
	}

	async materializeAfter(checkpoint: CheckpointRecord): Promise<ManifestId | undefined> {
		if (!isCheckpointAfterPending(checkpoint)) return checkpoint.afterManifestId;
		const materialized = await this.awaitPendingAfter(checkpoint.checkpointId);
		if (materialized !== undefined) return materialized;
		if (this.dependencies.requiresToolProof?.() && checkpoint.writeScope === undefined) return undefined;
		if (this.undoStack.at(-1)?.checkpointId !== checkpoint.checkpointId) return undefined;
		const pending = this.pendingAfter.get(checkpoint.checkpointId);
		try {
			const manifest = pending?.before !== undefined && pending.cursor !== undefined && this.dependencies.captureIncremental !== undefined
				? await this.captureIncrementalWithWorkspaceLock(pending.before, checkpoint.changedPaths, pending.cursor)
				: pending !== undefined
					? await this.captureScopedWithWorkspaceLock(checkpoint.changedPaths, pending.topologyFingerprint)
					: await this.captureWithWorkspaceLock(checkpoint.changedPaths);
			await this.persistMaterializedAfter(checkpoint, manifest);
			this.applyMaterializedAfter(checkpoint.checkpointId, manifest.manifestId);
			return manifest.manifestId;
		} catch (error) {
			rethrowOperationFailure(error);
			if (pending === undefined) return undefined;
		}
		// 缓存 topology 或作用域捕获失败时，退回一次完整发现的作用域捕获，避免直接丢历史。
		try {
			const manifest = await this.captureWithWorkspaceLock(checkpoint.changedPaths);
			await this.persistMaterializedAfter(checkpoint, manifest);
			this.applyMaterializedAfter(checkpoint.checkpointId, manifest.manifestId);
			return manifest.manifestId;
		} catch (error) {
			rethrowOperationFailure(error);
			return undefined;
		}
	}

	private async captureBaselineWithWorkspaceLock(
		baseline: SnapshotManifest,
		onDiagnostics?: (diagnostic: CaptureDiagnostic) => void,
		onTiming?: (phase: string, durationMs: number) => void,
		options: CaptureBaselineOptions = {},
	): Promise<SnapshotManifest> {
		const captureBaseline = this.dependencies.captureBaseline;
		if (captureBaseline === undefined) return this.captureWithWorkspaceLock();
		const lockStartedAt = performance.now();
		let lease: Awaited<ReturnType<ControllerDependencies["acquireWorkspaceLock"]>>;
		try {
			lease = await this.dependencies.acquireWorkspaceLock();
		} finally {
			reportCaptureTiming(onTiming, "settled.workspaceLock", performance.now() - lockStartedAt);
		}
		const captureStartedAt = performance.now();
		try {
			checkOperation();
			return await captureBaseline(baseline, onDiagnostics, onTiming, options);
		} catch (error) {
			this.recordUnsafeExit(error);
			throw error;
		} finally {
			reportCaptureTiming(onTiming, "settled.captureBaseline", performance.now() - captureStartedAt);
			if (!this.unsafeExit) await lease.release();
		}
	}

	/** 每次重采重新取得工作区锁，退避期间不占用它；绝不重放检查点追加。 */
	private async captureSettledBaselineWithRetry(
		baseline: SnapshotManifest,
		onDiagnostics?: (diagnostic: CaptureDiagnostic) => void,
		onTiming?: (phase: string, durationMs: number) => void,
		options: CaptureBaselineOptions = {},
		stats?: CaptureStats,
	): Promise<SnapshotManifest> {
		return withCaptureRetry(
			() => this.captureBaselineWithWorkspaceLock(baseline, onDiagnostics, onTiming, options),
			{ phase: "settled", stats, onRetryDelay: (durationMs) => onTiming?.("settled.captureRetryDelay", durationMs) },
		);
	}

	private async compensate(
		descriptor: OperationDescriptor,
		rollback: SnapshotManifest,
		target: SnapshotManifest,
		failure: RestoreResult,
	): Promise<OperationResult> {
		try {
			this.dependencies.onProgress?.("compensate");
			return await this.withRecoveryBudget(() => this.compensateWithinBudget(descriptor, rollback, target, failure));
		} catch {
			this.lock("compensation_failed");
			return this.recoveryResult();
		}
	}

	private async compensateWithinBudget(
		descriptor: OperationDescriptor,
		rollback: SnapshotManifest,
		target: SnapshotManifest,
		failure: RestoreResult,
	): Promise<OperationResult> {
		try {
			await this.dependencies.journal.setPhase(descriptor.opId, "ABORTING");
			if ((descriptor.fromLogicalLeaf !== descriptor.toLogicalLeaf || this.dependencies.getLogicalLeafId() !== descriptor.fromLogicalLeaf) &&
				!await this.dependencies.restoreSessionLeaf(descriptor.fromLogicalLeaf)) {
				throw new Error("session rollback failed");
			}
			const rollbackPlan = await this.dependencies.planRestore(target, rollback, descriptor.scopePaths);
			// 补偿计划与原事务 planDigest 不同，不能覆盖事务目录里的 durable pack / native request。
			const reverted = await this.dependencies.applyRestore(
				rollbackPlan,
				rollback,
				{ opId: descriptor.opId, disableDurablePack: true },
			);
			if (reverted.code === "ok") {
				await this.dependencies.journal.setPhase(descriptor.opId, "ABORTED");
				return { code: "restore_failed_safe", changedFiles: failure.verifiedPaths };
			}
		} catch (error) {
			this.recordUnsafeExit(error);
			// 下面统一进入 recovery lock。
		}
		this.lock("compensation_failed");
		await this.dependencies.journal.setPhase(descriptor.opId, "RECOVERY_REQUIRED").catch(() => {});
		return this.recoveryResult(failure.verifiedPaths);
	}

	private createDescriptor(
		action: "undo" | "redo" | "tree",
		rollback: SnapshotManifest,
		target: SnapshotManifest,
		plan: RestorePlan,
		targetLogicalLeaf: string | null,
		writeVersions?: readonly PathVersion[],
	): OperationDescriptor {
		return this.createDescriptorFromManifestIds(
			action,
			rollback.manifestId,
			target.manifestId,
			plan,
			targetLogicalLeaf, writeVersions,
		);
	}

	private createDescriptorFromManifestIds(
		action: "undo" | "redo" | "tree",
		rollbackManifestId: ManifestId,
		targetManifestId: ManifestId,
		plan: RestorePlan,
		targetLogicalLeaf: string | null,
		writeVersions?: readonly PathVersion[],
	): OperationDescriptor {
		const scopePaths = [...(plan.scopePaths ?? [...plan.deletePaths, ...plan.writePaths])].sort();
		const payload = {
			schemaVersion: 1 as const,
			opId: this.operationId ?? `op-${randomUUID()}`,
			sessionIdentity: this.dependencies.sessionIdentity,
			workspaceIdentity: this.dependencies.workspaceIdentity,
			action,
			fromLogicalLeaf: this.dependencies.getLogicalLeafId(),
			toLogicalLeaf: targetLogicalLeaf,
			targetManifestId,
			rollbackManifestId,
			coverage: `paths:${checksum(canonicalJson(scopePaths))}`,
			scopePaths,
			...(writeVersions ? { writeVersions } : {}),
			planDigest: plan.planDigest,
		};
		return { ...payload, checksum: checksum(canonicalJson(payload)) };
	}

}

function emptyRestorePlan(currentManifestId: ManifestId, targetManifestId: ManifestId): RestorePlan {
	const payload = {
		currentManifestId,
		targetManifestId,
		boundaryRoots: [],
		deletePaths: [],
		writePaths: [],
		scopePaths: [],
	};
	return { ...payload, planDigest: checksum(canonicalJson(payload)) };
}

class OperationProfiler {
	private readonly durations = new Map<string, number>();
	private settlementTimings: readonly OperationTiming[] = [];

	constructor(private readonly onProgress?: (phase: string) => void) {}

	async measure<T>(phase: string, operation: () => Promise<T>): Promise<T> {
		if (phase !== "unlock" && phase !== "commit" && !phase.startsWith("settled.")) checkOperation();
		this.onProgress?.(phase);
		const started = performance.now();
		try {
			return await operation();
		} finally {
			this.record(phase, performance.now() - started);
		}
	}

	record(phase: string, durationMs: number): void {
		this.durations.set(phase, (this.durations.get(phase) ?? 0) + durationMs);
	}

	addSettlement(settlement: SettlementDiagnostic): void {
		this.settlementTimings = settlement.timings;
	}

	attach(result: OperationResult): OperationResult {
		const total = [...this.durations.values()].reduce((sum, duration) => sum + duration, 0);
		if (total < 1_000) return result;
		return {
			...result,
			timings: [
				...([...this.durations].map(([phase, durationMs]) => ({
					phase,
					durationMs: Math.round(durationMs),
				}))),
				...this.settlementTimings,
			],
		};
	}
}

async function waitForCompletion(task: Promise<void>, deadline: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const signal = currentOperationContext()?.signal;
	let onAbort: (() => void) | undefined;
	try {
		checkOperation();
		return await Promise.race([
			task.then(() => true, () => false),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
				onAbort = () => resolve(false);
				signal?.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
	}
}

function withAfterManifest(checkpoint: CheckpointRecord, afterManifestId: ManifestId): CheckpointRecord {
	const { checksum: _checksum, ...content } = checkpoint;
	const payload = { ...content, afterManifestId };
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}

function noop(): OperationResult {
	return { code: "noop", changedFiles: 0 };
}

function reportCaptureTiming(
	callback: ((phase: string, durationMs: number) => void) | undefined,
	phase: string,
	durationMs: number,
): void {
	try { callback?.(phase, durationMs); } catch { /* diagnostics cannot affect capture */ }
}

function safeDiagnosticLabel(value: unknown): string | undefined {
	return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : undefined;
}

function truncateReason(reason: string): string {
	return reason.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 120);
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}
