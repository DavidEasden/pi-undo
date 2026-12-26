import { randomUUID } from "node:crypto";
import type { ControllerDependencies, ControllerRedoEntry, SettledChangeCursor, SettlementDiagnostic } from "./controller.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { projectedFrontier } from "./history-projection.ts";
import type { ManualDraft } from "./manual-checkpoint.ts";
import type { CaptureStats } from "./operation-context.ts";
import type { CheckpointRecord, CursorState, ManifestId, OperationDescriptor, PathVersion, SessionFileIdentity, SnapshotManifest } from "./model.ts";

export interface RunCompletion {
	readonly captureStats: CaptureStats;
	started: boolean;
	/** 有工具回执时先固定对话边界；第一项可能写入的工具才消费此输入并取得文件基线。 */
	deferredInput?: string;
	/** 仅供输入观察失败后，利用工具回执重建本轮。 */
	receiptInput?: string;
	/** 快照尚未发布就放行用户消息时固定的物理边界。 */
	inputBoundary?: { readonly startEntryId: string; readonly sourceLogicalLeaf: string | null };
	settlement?: SettlementDiagnostic;
	readonly promise: Promise<void>;
	readonly resolve: () => void;
}

export interface StagedRun {
	readonly rawPrompt: string;
	readonly before: SnapshotManifest;
	readonly sourceLogicalLeaf: string | null;
	/** 输入基线对应的 native 变更游标；结算时据此判断是否完全无变化。 */
	readonly changeCursor?: SettledChangeCursor;
	startEntryId?: string | null;
}

/** 同一时刻只有一轮输入持有完成凭据，结算或退出时通知等待中的撤销命令。 */
export class InputRun {
	private current?: RunCompletion;
	private keepAliveTimer: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly dependencies: Pick<ControllerDependencies, "beginToolWrites" | "keepAlive">) {}

	get active() { return this.current; }

	begin(): RunCompletion {
		const captureStats: CaptureStats = {};
		this.dependencies.beginToolWrites?.(captureStats);
		this.finish(this.current);
		let resolve!: () => void;
		const promise = new Promise<void>((done) => { resolve = done; });
		const run = { started: false, promise, resolve, captureStats };
		this.current = run;
		return run;
	}

	finish(run: RunCompletion | undefined): void {
		this.stopKeepAlive();
		if (this.current === run) this.current = undefined;
		run?.resolve();
	}

	startKeepAlive(): void {
		this.stopKeepAlive();
		const keepAlive = this.dependencies.keepAlive;
		if (keepAlive === undefined) return;
		const timer = setInterval(() => {
			try {
				keepAlive();
			} catch { /* 看门狗只是性能优化，不能影响 Agent run。 */ }
		}, 5_000);
		timer.unref();
		this.keepAliveTimer = timer;
	}

	stopKeepAlive(): void {
		if (this.keepAliveTimer === undefined) return;
		clearInterval(this.keepAliveTimer);
		this.keepAliveTimer = undefined;
	}
}

export function nearestFileBoundary(origin: readonly CheckpointRecord[], destination: readonly CheckpointRecord[]): ManifestId | undefined {
	let common = 0;
	while (common < origin.length && common < destination.length && origin[common]!.checkpointId === destination[common]!.checkpointId) common++;
	return destination.slice(common).reverse().find((cp) => cp.changedPaths.length > 0)?.afterManifestId ??
		origin.slice(common).find((cp) => cp.changedPaths.length > 0)?.beforeManifestId;
}

export function createCheckpoint(
	sessionIdentity: SessionFileIdentity,
	staged: StagedRun,
	after: SnapshotManifest,
	changedPaths: readonly string[],
	userEntryId: string,
	endLeafId: string,
	writeVersions?: readonly PathVersion[],
	draft?: ManualDraft,
	unverifiedCount = 0,
): CheckpointRecord {
	const payload = {
		schemaVersion: 1 as const,
		checkpointId: randomUUID(),
		runId: randomUUID(),
		sessionIdentity,
		startEntryId: staged.startEntryId ?? endLeafId,
		userEntryId,
		endLeafId,
		rawPrompt: staged.rawPrompt,
		...(writeVersions ? { writeScope: "tool-files-v1" as const, writeVersions } : {}),
		...(draft ? { review: draft.files } : {}),
		...(draft?.optional ? { reviewOptional: true as const } : {}),
		...(unverifiedCount ? { unverifiedCount } : {}),
		beforeManifestId: staged.before.manifestId,
		afterManifestId: after.manifestId,
		changedPaths: [...changedPaths].sort(),
	};
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}

export function createCursor(
	undo: readonly CheckpointRecord[], redo: readonly ControllerRedoEntry[],
	descriptor: OperationDescriptor, action: "undo" | "redo", checkpoint: CheckpointRecord): CursorState {
	const redoStack = action === "undo"
		? [...redo.map((entry) => entry.checkpoint.checkpointId), checkpoint.checkpointId]
		: redo.slice(0, -1).map((entry) => entry.checkpoint.checkpointId);
	const undoHead = action === "undo"
		? undo.at(-2)?.checkpointId ?? null
		: checkpoint.checkpointId;
	const payload = {
		schemaVersion: 1 as const,
		opId: descriptor.opId,
		action,
		sessionIdentity: descriptor.sessionIdentity,
		fromLogicalLeaf: descriptor.fromLogicalLeaf,
		toLogicalLeaf: descriptor.toLogicalLeaf,
		targetManifestId: descriptor.targetManifestId,
		rollbackManifestId: descriptor.rollbackManifestId,
		undoHead,
		redoStack,
		...projectedFrontier(action === "undo" ? undo.slice(0, -1) : [...undo, checkpoint],
			action === "undo" ? [...redo.map((e) => e.checkpoint), checkpoint] : redo.slice(0, -1).map((e) => e.checkpoint)),
		descriptorChecksum: descriptor.checksum,
	};
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}

export function createTreeCursor(
	descriptor: OperationDescriptor,
	observedLogicalLeaf: string | null,
	undoStack: readonly CheckpointRecord[],
): CursorState {
	const payload = {
		schemaVersion: 1 as const,
		opId: descriptor.opId,
		action: "tree" as const,
		sessionIdentity: descriptor.sessionIdentity,
		fromLogicalLeaf: descriptor.fromLogicalLeaf,
		toLogicalLeaf: observedLogicalLeaf,
		targetManifestId: descriptor.targetManifestId,
		rollbackManifestId: descriptor.rollbackManifestId,
		undoHead: undoStack.at(-1)?.checkpointId ?? null,
		redoStack: [],
		...projectedFrontier(undoStack, []),
		descriptorChecksum: descriptor.checksum,
	};
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}
