import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isCheckpointAfterPending, type ControllerInitialState } from "./controller.ts";
import { assertCursor, canonicalJson, checksum } from "./encoding.ts";
import { asFileRedo, preservesFileRedo, projectHistory } from "./history-projection.ts";
import type { CheckpointRecord, ManifestId, SessionFileIdentity } from "./model.ts";
import { SessionState, type SessionEntrySource } from "./session-state.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

export function rebuildControllerState(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
): ControllerInitialState {
	const state = sessionStateFor(manager);
	const branch = physicalBranch(manager, manager.getLeafId());
	const index = new CheckpointIndex(manager, identity);
	const checkpoints = checkpointFrontierAfterDetachedRun(
		index,
		branch,
		state.getCheckpoints(identity),
	);
	// 新一轮的 start 会遮住 getCursor()。仅从当前物理分支的最近游标延续；屏障、缺失检查点和
	// 未结算输入都不能接回旧分支。保留有序投影，避免重启后把部分撤回扩大到整轮。
	const current = state.getCursor(identity);
	const previous = findLastIndex(branch, (e) => e.type === "custom" &&
		(e.customType === "pi-undo:cursor" || e.customType === "pi-undo:barrier"));
	const boundary = branch[previous];
	const tail = current === null && boundary?.customType === "pi-undo:cursor" ? branch.slice(previous + 1) : [];
	const byStart = new Map(checkpoints.map((cp) => [cp.startEntryId, cp]));
	const next = tail.filter((e) => e.type === "custom" && e.customType === "pi-undo:start").map((e) => byStart.get(e.id as string));
	const completed = next.filter((cp): cp is CheckpointRecord => cp !== undefined);
	const cursor = current ?? (completed.length && completed.length === next.length ? sessionStateFor(manager, boundary!.id as string).getCursor(identity) : null);
	const projections = new Map(cursor?.projections?.map((p) => [p.checkpointId, p]));
	const byId = new Map(checkpoints.map((cp) => [cp.checkpointId, cp]));
	const loadStep = (id: string) => {
		const checkpoint = byId.get(id) ?? index.find(id);
		if (!checkpoint) throw new Error("cursor checkpoint 不可信");
		const projection = projections.get(id);
		return projection ? projectHistory(checkpoint, projection) : checkpoint;
	};
	let undoStack = [...checkpoints];
	if (cursor !== null) {
		const inherited = cursor.undoIds?.map(loadStep) ?? (cursor.undoHead === null ? [] : index.frontier(cursor.undoHead));
		undoStack = [...inherited, ...completed];
	}
	const inheritRedo = cursor !== null && cursor.redoStack.length > 0 && completed.every(preservesFileRedo);
	const sources = inheritRedo ? validCursors(manager, identity).reverse() : [];
	const redoStack = !inheritRedo ? [] : cursor.redoStack.flatMap((checkpointId, index) => {
		const step = loadStep(checkpointId);
		const checkpoint = completed.length ? asFileRedo(step) : step;
		if (!checkpoint) return [];
		const prefix = cursor.redoStack.slice(0, index + 1);
		const sourceCursor = sources.find((candidate) => candidate.action === "undo" &&
			(checkpoint.filesOnly ? candidate.redoStack.at(-1) === checkpointId : sameStrings(candidate.redoStack, prefix)));
		if (sourceCursor === undefined) throw new Error("cursor redo safety manifest 缺失");
		return [{ checkpoint, targetManifestId: sourceCursor.rollbackManifestId }];
	});
	const lastBarrier = findLastIndex(branch, (entry) => entry.type === "custom" && entry.customType === "pi-undo:barrier");
	const trustedIds = new Set(checkpoints.map((c) => c.checkpointId));
	const lastCheckpoint = findLastIndex(branch, (entry) => entry.type === "custom" && entry.customType === "pi-undo:checkpoint" &&
		isRecord(entry.data) && typeof entry.data.checkpointId === "string" && trustedIds.has(entry.data.checkpointId));
	// 已接受的输入若未结算就退出（包括基线或版本索引仍在落盘），不能恢复成可撤回上一轮。
	// 只检查最后可信边界之后的输入：redo 的 checkpoint 可能不在物理 branch 上，
	// 后续成功 run 的 checkpoint 也已经重新建立了安全基线。
	const lastCursor = cursor === null ? -1 : findLastIndex(branch, (entry) => entry.type === "custom" &&
		entry.customType === "pi-undo:cursor" && isRecord(entry.data) && entry.data.opId === cursor.opId);
	const lastBoundary = Math.max(lastCheckpoint, lastCursor);
	const userParents = new Set(branch.filter((e) => e.type === "message" && isRecord(e.message) && e.message.role === "user")
		.map((e) => e.parentId));
	const incompleteInput = branch.some((entry, index) => index > lastBoundary &&
		entry.type === "custom" && entry.customType === "pi-undo:start" &&
		isRecord(entry.data) && (entry.data.inputCapturePending === true || typeof entry.data.beforeManifestId === "string") &&
		typeof entry.id === "string" && userParents.has(entry.id));
	const historyPaused = lastBarrier > lastCheckpoint || incompleteInput;
	return historyPaused ? { undoStack: [], redoStack: [], historyPaused } : { undoStack, redoStack };
}

/**
 * redo 或树导航后的新 run 会挂在 cursor 后面，使前一个 checkpoint 脱离当前物理 branch。
 * start entry 保存了 run 前的逻辑叶，利用它恢复可信的 checkpoint frontier，再接上当前 branch。
 */
function checkpointFrontierAfterDetachedRun(
	index: CheckpointIndex,
	branch: readonly Record<string, unknown>[],
	current: readonly CheckpointRecord[],
): CheckpointRecord[] {
	const start = [...branch].reverse().find((entry) => entry.type === "custom" && entry.customType === "pi-undo:start");
	if (start === undefined || !isRecord(start.data)) return [...current];
	const sourceLogicalLeaf = start.data.sourceLogicalLeaf;
	if (typeof sourceLogicalLeaf !== "string" || current.some((cp) => cp.endLeafId === sourceLogicalLeaf)) return [...current];
	const sourceCheckpoint = index.end(sourceLogicalLeaf);
	if (sourceCheckpoint === undefined) return [...current];
	const inherited = index.frontier(sourceCheckpoint.checkpointId);
	const ids = new Set(inherited.map((cp) => cp.checkpointId));
	return [...inherited, ...current.filter((cp) => !ids.has(cp.checkpointId))];
}

/** 索引只在一次重建或导航内有效。原始字段只用于缩小候选范围，不能替代分支和校验和验证。 */
class CheckpointIndex {
	private readonly byId = new Map<string, string[]>();
	private readonly byEnd = new Map<string, string[]>();
	private readonly byUser = new Map<string, string[]>();
	private readonly verified = new Map<string, CheckpointRecord>();

	constructor(private readonly manager: ReadonlySessionManager, private readonly identity: SessionFileIdentity) {
		for (const entry of manager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== "pi-undo:checkpoint" || !isRecord(entry.data)) continue;
			const add = (map: Map<string, string[]>, key: unknown) => {
				if (typeof key !== "string") return;
				const list = map.get(key) ?? [];
				list.push(entry.id);
				map.set(key, list);
			};
			add(this.byId, entry.data.checkpointId);
			add(this.byEnd, entry.data.endLeafId);
			add(this.byUser, entry.data.userEntryId);
		}
	}

	private *matches(entries: string[] | undefined) {
		for (const id of entries ?? []) {
			const entry = this.manager.getEntry(id);
			if (entry?.type !== "custom" || !isRecord(entry.data)) continue;
			const checkpointId = entry.data.checkpointId;
			if (typeof checkpointId !== "string" || this.byId.get(checkpointId)?.length !== 1) continue;
			const branch = sessionStateFor(this.manager, id).getCheckpoints(this.identity);
			const index = branch.findIndex((cp) => cp.checkpointId === checkpointId);
			if (index >= 0) yield { checkpoint: branch[index]!, branch, index };
		}
	}

	frontier(id: string, resolvedAfter?: ReadonlyMap<string, ManifestId>): CheckpointRecord[] {
		for (const match of this.matches(this.byId.get(id))) {
			return match.branch.slice(0, match.index + 1).map((cp) => applyResolvedAfter(cp, resolvedAfter));
		}
		throw new Error("cursor undoHead 不在可信 checkpoint branch");
	}

	find(id: string) {
		if (!this.verified.has(id)) {
			const match = this.matches(this.byId.get(id)).next().value;
			if (!match) return;
			// 连续撤销的多条记录往往来自同一条已验证分支。全局重号仍不能作为游标依据。
			for (const cp of match.branch) {
				if (this.byId.get(cp.checkpointId)?.length === 1) this.verified.set(cp.checkpointId, cp);
			}
		}
		return this.verified.get(id);
	}

	user(id: string) {
		for (const { checkpoint } of this.matches(this.byUser.get(id))) {
			if (checkpoint.userEntryId === id) return checkpoint;
		}
	}

	end(id: string | null, resolvedAfter?: ReadonlyMap<string, ManifestId>) {
		if (id === null) return;
		let found: CheckpointRecord | undefined;
		for (const { checkpoint } of this.matches(this.byEnd.get(id))) {
			if (checkpoint.endLeafId !== id) continue;
			if (found) return;
			found = applyResolvedAfter(checkpoint, resolvedAfter);
		}
		return found;
	}
}

export function sessionStateFor(manager: ReadonlySessionManager, leafId = manager.getLeafId()): SessionState {
	return new SessionState(sourceFor(manager, leafId));
}

/** 保留现场之后只能使用新边界内的历史，避免旧 cursor 或 detached frontier 被重新接入。 */
export function historyView(manager: ReadonlySessionManager, identity: SessionFileIdentity, throughEntryId: string | null | undefined) {
	const entries = manager.getEntries();
	let boundaryIndex = -1;
	if (throughEntryId != null) {
		boundaryIndex = entries.findIndex((entry) => entry.id === throughEntryId);
		if (boundaryIndex < 0) throw new Error("持久化恢复历史边界缺失");
	}
	// 屏障之前的 detached checkpoint/cursor 也不能在下一轮成功后从别的分支接回来。
	const branch = physicalBranch(manager, manager.getLeafId());
	const positions = new Map(entries.map((entry, i) => [entry.id, i]));
	const barrier = branch[findLastIndex(branch, (entry) => entry.type === "custom" && entry.customType === "pi-undo:barrier")];
	// 已确认的补点仍使用告警轮原来的 start/user/end。撤销到 start 或重做到 end 后，
	// barrier 和 checkpoint 都可能脱离物理分支；只对含该 start 的分支保留同一历史下界。
	let branchIds: Set<unknown> | undefined;
	let repairedBarrier = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type !== "custom" || entry.customType !== "pi-undo:checkpoint" || !isRecord(entry.data) ||
			entry.data.writeScope !== "manual-files-v1") continue;
		branchIds ??= new Set(branch.map((e) => e.id));
		if (!branchIds.has(entry.data.startEntryId)) continue;
		const checkpointId = entry.data.checkpointId;
		const cp = sessionStateFor(manager, entry.id).getCheckpoints(identity).find((c) => c.checkpointId === checkpointId);
		if (!cp || cp.writeScope !== "manual-files-v1") continue;
		boundaryIndex = Math.max(boundaryIndex, positions.get(cp.startEntryId)! - 1);
		repairedBarrier = entry.parentId === barrier?.id;
		break;
	}
	if (barrier !== undefined && !repairedBarrier) boundaryIndex = Math.max(boundaryIndex, positions.get(barrier.id as string)! - 1);
	// 兼容旧版本没写 barrier 的失败轮，以及成功基线后、检查点发布前退出的普通轮。
	// 倒序跳过完整 run（含 steering 输入）和已提交 cursor，剩下的用户消息不能借用旧检查点。
	const first = branch.findIndex((e) => positions.get(e.id as string)! > boundaryIndex && e.type === "custom" &&
		(e.customType === "pi-undo:start" || e.customType === "pi-undo:checkpoint" || e.customType === "pi-undo:cursor" || e.customType === "pi-undo:barrier"));
	let incomplete = false;
	if (first >= 0) {
		const starts = new Map(sessionStateFor(manager).getCheckpoints(identity).map((cp) => [cp.checkpointId, cp.startEntryId]));
		const indexes = new Map(branch.map((e, i) => [e.id, i]));
		let closed = false;
		for (let i = branch.length - 1; i >= first; i--) {
			const e = branch[i]!;
			if (e.type === "custom" && e.customType === "pi-undo:cursor") {
				try { if (sameIdentity(assertCursor(e.data).sessionIdentity, identity)) break; } catch { /* 不可信游标没有结算效力。 */ }
			}
			if (e.type === "custom" && e.customType === "pi-undo:checkpoint" && isRecord(e.data)) {
				const start = starts.get(e.data.checkpointId as string);
				if (start !== undefined) { i = indexes.get(start)!; closed = true; continue; }
			}
			if (e.type === "message" && isRecord(e.message) && e.message.role === "user") {
				boundaryIndex = Math.max(boundaryIndex, positions.get(e.id as string)!);
				incomplete = !closed;
				break;
			}
		}
	}
	if (boundaryIndex < 0) return { source: manager, incomplete };
	const retained = entries.map((entry, index) => index <= boundaryIndex && entry.type === "custom" &&
		entry.customType.startsWith("pi-undo:") ? { ...entry, customType: "pi-undo:archived" } : entry);
	const source = new Proxy(manager, {
		get(target, property, receiver) {
			if (property === "getEntries") return () => retained;
			if (property === "getEntry") return (id: string) => {
				const index = positions.get(id);
				return index === undefined ? undefined : retained[index];
			};
			return Reflect.get(target, property, receiver);
		},
	});
	return { source, incomplete };
}

export function sourceFor(manager: ReadonlySessionManager, leafId?: string | null): SessionEntrySource {
	return {
		getEntries: () => manager.getEntries(),
		getLeafId: () => leafId === undefined ? manager.getLeafId() : leafId,
		getSessionFile: () => manager.getSessionFile(),
	};
}

export function findUserEntryAfter(manager: ReadonlySessionManager, startEntryId: string): string | null {
	const entries = manager.getEntries() as unknown[];
	for (const value of entries) {
		if (!isRecord(value) || value.parentId !== startEntryId || value.type !== "message" || !isRecord(value.message)) continue;
		if (value.message.role === "user" && typeof value.id === "string") return value.id;
	}
	return null;
}

export function entryParent(manager: ReadonlySessionManager, entryId: string): string | null {
	const entry = manager.getEntry(entryId) as unknown;
	if (!isRecord(entry) || (entry.parentId !== null && typeof entry.parentId !== "string")) {
		throw new Error("session target entry 无效");
	}
	return entry.parentId;
}

export function logicalLeafAt(manager: ReadonlySessionManager, leafId: string | null): string | null {
	return sessionStateFor(manager, leafId).getLogicalLeafId();
}

export function sessionNavigationEntry(manager: ReadonlySessionManager, logicalLeafId: string | null): string | undefined {
	if (logicalLeafId !== null) {
		const entry = manager.getEntry(logicalLeafId) as unknown;
		if (isRecord(entry) && entry.type !== "custom_message" &&
			!(entry.type === "message" && isRecord(entry.message) && entry.message.role === "user")) return logicalLeafId;
	}
	// Pi 的公开导航 API 不接受 null；选择 parent 对应逻辑位置的用户消息。
	return sessionStateFor(manager).userEntriesAfter(logicalLeafId).next().value?.id;
}

export async function resolveTreeTarget(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
	targetEntryId: string | null,
	resolvedAfter?: ReadonlyMap<string, ManifestId>,
): Promise<{ logicalLeafId: string | null; targetManifestId: ManifestId; undoStack: readonly CheckpointRecord[] }> {
	if (targetEntryId === null) throw new Error("tree target 缺失");
	const index = new CheckpointIndex(manager, identity);
	const target = manager.getEntry(targetEntryId) as unknown;
	if (!isRecord(target)) throw new Error("tree target 不存在");
	const isUser = target.type === "message" && isRecord(target.message) && target.message.role === "user";
	const physicalLeaf = isUser || target.type === "custom_message" ? entryParent(manager, targetEntryId) : targetEntryId;
	const logicalLeafId = logicalLeafAt(manager, physicalLeaf);
	if (isUser) {
		const checkpoint = index.user(targetEntryId);
		if (checkpoint === undefined) throw new Error("tree target 缺少 before checkpoint");
		return {
			logicalLeafId,
			targetManifestId: checkpoint.beforeManifestId,
			undoStack: sessionStateFor(manager, physicalLeaf).getCheckpoints(identity),
		};
	}
	const exact = index.end(logicalLeafId, resolvedAfter);
	if (exact !== undefined && !isCheckpointAfterPending(exact)) {
		return {
			logicalLeafId,
			targetManifestId: exact.afterManifestId,
			undoStack: index.frontier(exact.checkpointId, resolvedAfter),
		};
	}
	// cursor 可以证明 summary/撤回后逻辑边界对应的文件状态；不能退回任意旧栈顶。
	const cursor = sessionStateFor(manager, physicalLeaf).getCursor(identity);
	if (cursor !== null && cursor.toLogicalLeaf === logicalLeafId) {
		return {
			logicalLeafId,
			targetManifestId: cursor.targetManifestId,
			undoStack: cursor.undoHead === null ? [] : index.frontier(cursor.undoHead, resolvedAfter),
		};
	}
	if (exact !== undefined) throw new Error("tree target after snapshot pending");
	// 用户输入前的控制条目/根叶可由可信 before checkpoint 证明。
	const boundaries = new Map<string, { checkpoint: CheckpointRecord; physicalLeaf: string | null }>();
	for (const user of sessionStateFor(manager).userEntriesAfter(logicalLeafId)) {
		const checkpoint = index.user(user.id);
		if (checkpoint) boundaries.set(checkpoint.checkpointId, { checkpoint, physicalLeaf: user.parentId });
	}
	const beforeStates = [...boundaries.values()];
	if (beforeStates.length > 0 && new Set(beforeStates.map(({ checkpoint }) => checkpoint.beforeManifestId)).size === 1) {
		const boundary = beforeStates[0]!;
		return {
			logicalLeafId,
			targetManifestId: boundary.checkpoint.beforeManifestId,
			undoStack: sessionStateFor(manager, boundary.physicalLeaf).getCheckpoints(identity),
		};
	}
	throw new Error("tree target 缺少精确的 checkpoint 边界");
}

export function applyResolvedAfter(
	checkpoint: CheckpointRecord,
	resolvedAfter?: ReadonlyMap<string, ManifestId>,
): CheckpointRecord {
	const materialized = resolvedAfter?.get(checkpoint.checkpointId);
	if (materialized === undefined) return checkpoint;
	const { checksum: _checksum, ...original } = checkpoint;
	const content = { ...original, afterManifestId: materialized };
	return { ...content, checksum: checksum(canonicalJson(content)) };
}

function validCursors(manager: ReadonlySessionManager, identity: SessionFileIdentity) {
	const cursors = [];
	for (const entry of manager.getEntries() as unknown[]) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "pi-undo:cursor") continue;
		try {
			const cursor = assertCursor(entry.data);
			if (sameIdentity(cursor.sessionIdentity, identity)) cursors.push(cursor);
		} catch {
			// 旧分支中的损坏 cursor 不参与 frontier 重建。
		}
	}
	return cursors;
}

export function physicalBranch(manager: ReadonlySessionManager, leafId: string | null): Record<string, unknown>[] {
	const entries = new Map<string, Record<string, unknown>>();
	for (const entry of manager.getEntries() as unknown[]) {
		if (isRecord(entry) && typeof entry.id === "string") entries.set(entry.id, entry);
	}
	const branch: Record<string, unknown>[] = [];
	const visited = new Set<string>();
	let current = leafId;
	while (current !== null) {
		if (visited.has(current)) throw new Error("session parent cycle");
		visited.add(current);
		const entry = entries.get(current);
		if (entry === undefined) throw new Error("session parent 缺失");
		branch.push(entry);
		if (entry.parentId !== null && typeof entry.parentId !== "string") throw new Error("session parent 无效");
		current = entry.parentId;
	}
	return branch.reverse();
}

export function findLastIndex<T>(values: readonly T[], predicate: (value: T) => boolean): number {
	for (let index = values.length - 1; index >= 0; index -= 1) {
		if (predicate(values[index]!)) return index;
	}
	return -1;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function sameIdentity(left: SessionFileIdentity, right: SessionFileIdentity): boolean {
	return resolve(left.path) === resolve(right.path) && left.headerChecksum === right.headerChecksum;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
