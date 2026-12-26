import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isCheckpointAfterPending, type ControllerInitialState } from "./controller.ts";
import { assertCursor, canonicalJson, checksum } from "./encoding.ts";
import { asFileRedo, preservesFileRedo, projectHistory } from "./history-projection.ts";
import type { CheckpointRecord, HistoryProjection, ManifestId, SessionFileIdentity } from "./model.ts";
import { SessionState, type SessionEntrySource } from "./session-state.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

export function rebuildControllerState(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
): ControllerInitialState {
	const leaf = manager.getLeafId();
	const branch = physicalBranch(manager, leaf);
	const index = new CheckpointIndex(manager, identity);
	const lastBarrier = findLastIndex(branch, e => e.type === "custom" && e.customType === "pi-undo:barrier");
	const lastCheckpoint = findLastIndex(branch, e => e.type === "custom" && e.customType === "pi-undo:checkpoint" &&
		typeof e.id === "string" && index.checkpointAt(e.id) !== undefined);
	const lastCursor = findLastIndex(branch, e => e.type === "custom" && e.customType === "pi-undo:cursor");
	const cursor = lastCursor > lastBarrier ? index.cursorAt(branch[lastCursor]!.id as string) : null;
	// 已接受但未结算的输入不能借用上一轮的撤销点。重做时检查点可能不在这条物理分支上。
	const lastBoundary = Math.max(lastCheckpoint, cursor ? lastCursor : -1);
	const userParents = new Set(branch.filter((e) => e.type === "message" && isRecord(e.message) && e.message.role === "user")
		.map((e) => e.parentId));
	const incompleteInput = branch.some((entry, index) => index > lastBoundary &&
		entry.type === "custom" && entry.customType === "pi-undo:start" &&
		isRecord(entry.data) && (entry.data.inputCapturePending === true || typeof entry.data.beforeManifestId === "string") &&
		typeof entry.id === "string" && userParents.has(entry.id));
	if (lastBarrier > lastCheckpoint || incompleteInput) return { undoStack: [], redoStack: [], historyPaused: true };

	const undoStack = index.frontier(leaf);
	// 只从当前物理分支的最近游标继承重做；追溯 undoHead 时遇到的更早游标不代表当前重做栈。
	if (!cursor?.redoStack.length) return { undoStack, redoStack: [] };
	const byStart = new Map(undoStack.map(cp => [cp.startEntryId, cp]));
	const subsequent = branch.slice(lastCursor + 1).filter(e => e.type === "custom" && e.customType === "pi-undo:start");
	for (const start of subsequent) {
		const checkpoint = byStart.get(start.id as string);
		if (!checkpoint || !preservesFileRedo(checkpoint)) return { undoStack, redoStack: [] };
	}
	const projections = new Map(cursor.projections?.map(p => [p.checkpointId, p]));
	const sources = validCursors(manager, identity).reverse();
	const redoStack = cursor.redoStack.flatMap((checkpointId, position) => {
		const step = index.step(checkpointId, projections);
		const checkpoint = subsequent.length ? asFileRedo(step) : step;
		if (!checkpoint) return [];
		const prefix = cursor.redoStack.slice(0, position + 1);
		const sourceCursor = sources.find((candidate) => candidate.action === "undo" &&
			(checkpoint.filesOnly ? candidate.redoStack.at(-1) === checkpointId : sameStrings(candidate.redoStack, prefix)));
		if (sourceCursor === undefined) throw new Error("cursor redo safety manifest 缺失");
		return [{ checkpoint, targetManifestId: sourceCursor.rollbackManifestId }];
	});
	return { undoStack, redoStack };
}

/** 索引只在一次重建或导航内有效。原始字段只用于缩小候选范围，不能替代分支和校验和验证。 */
class CheckpointIndex {
	private readonly byId = new Map<string, string[]>();
	private readonly byEnd = new Map<string, string[]>();
	private readonly byUser = new Map<string, string[]>();
	private readonly reader: ReturnType<SessionState["checkpointReader"]>;

	constructor(manager: ReadonlySessionManager, private readonly identity: SessionFileIdentity) {
		this.reader = sessionStateFor(manager).checkpointReader(identity);
		for (const entry of this.reader.entries.values()) {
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

	checkpointAt(entryId: string) {
		return this.reader.read(entryId);
	}

	cursorAt(entryId: string) {
		const entry = this.reader.entries.get(entryId);
		if (entry?.type !== "custom" || entry.customType !== "pi-undo:cursor") return null;
		const cursor = assertCursor(entry.data);
		if (!sameIdentity(cursor.sessionIdentity, this.identity)) return null;
		if (this.reader.logicalLeaf(entry.parentId) !== cursor.toLogicalLeaf) throw new Error("cursor 逻辑叶不匹配");
		return cursor;
	}

	private *matches(entries: string[] | undefined) {
		for (const id of entries ?? []) {
			const checkpoint = this.reader.read(id);
			if (checkpoint && this.byId.get(checkpoint.checkpointId)?.length === 1) yield checkpoint;
		}
	}

	private checkpointEntry(id: string): string {
		const ids = this.byId.get(id);
		if (ids?.length !== 1 || !this.reader.read(ids[0]!)) throw new Error("cursor checkpoint 不可信");
		return ids[0]!;
	}

	step(id: string, projections: ReadonlyMap<string, HistoryProjection>) {
		const checkpoint = this.reader.read(this.checkpointEntry(id))!;
		const projection = projections.get(id);
		return projection ? projectHistory(checkpoint, projection) : checkpoint;
	}

	/** 从目标往前走。普通游标只记录栈顶，必须跳回该检查点的原始分支继续追溯；
	 * 显式投影已给出完整顺序，不能再从物理祖先补回被排除的轮次或文件。 */
	frontier(leafId: string | null, resolvedAfter?: ReadonlyMap<string, ManifestId>) {
		const reversed: CheckpointRecord[] = [];
		const visited = new Set<string>();
		let current = leafId;
		while (current !== null) {
			if (visited.has(current)) throw new Error("会话逻辑历史存在循环");
			visited.add(current);
			const entry = this.reader.entries.get(current);
			if (!entry) throw new Error("session parent 缺失");
			current = entry.parentId;
			if (entry.type !== "custom") continue;
			if (entry.customType === "pi-undo:barrier") break;
			if (entry.customType === "pi-undo:checkpoint") {
				const checkpoint = this.reader.read(entry.id);
				if (checkpoint) reversed.push(checkpoint);
			} else if (entry.customType === "pi-undo:cursor") {
				const cursor = this.cursorAt(entry.id);
				if (!cursor) continue;
				if (cursor.undoIds) {
					const projections = new Map(cursor.projections?.map(p => [p.checkpointId, p]));
					for (let i = cursor.undoIds.length - 1; i >= 0; i--) reversed.push(this.step(cursor.undoIds[i]!, projections));
					break;
				}
				current = cursor.undoHead === null ? null : this.checkpointEntry(cursor.undoHead);
			} else if (entry.customType === "pi-undo:start" && current !== null && isRecord(entry.data) &&
				entry.data.sourceLogicalLeaf === current) {
				// 兼容直接接在消息下的旧轮次，不允许用 sourceLogicalLeaf 跨越控制条目或屏障。
				const previous = this.end(current);
				if (previous) current = this.checkpointEntry(previous.checkpointId);
			}
		}
		if (new Set(reversed.map(cp => cp.checkpointId)).size !== reversed.length) throw new Error("会话逻辑历史包含重复检查点");
		return reversed.reverse().map(cp => applyResolvedAfter(cp, resolvedAfter));
	}

	after(id: string, resolvedAfter?: ReadonlyMap<string, ManifestId>) {
		return this.frontier(this.checkpointEntry(id), resolvedAfter);
	}

	user(id: string) {
		return this.matches(this.byUser.get(id)).next().value;
	}

	end(id: string | null, resolvedAfter?: ReadonlyMap<string, ManifestId>) {
		if (id === null) return;
		let found: CheckpointRecord | undefined;
		for (const checkpoint of this.matches(this.byEnd.get(id))) {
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
			undoStack: index.frontier(physicalLeaf, resolvedAfter),
		};
	}
	// cursor 可以证明 summary/撤回后逻辑边界对应的文件状态；不能退回任意旧栈顶。
	const cursor = sessionStateFor(manager, physicalLeaf).getCursor(identity);
	if (cursor !== null && cursor.toLogicalLeaf === logicalLeafId) {
		return {
			logicalLeafId,
			targetManifestId: cursor.targetManifestId,
			undoStack: index.frontier(physicalLeaf, resolvedAfter),
		};
	}
	const exact = index.end(logicalLeafId, resolvedAfter);
	if (exact !== undefined && !isCheckpointAfterPending(exact)) {
		return {
			logicalLeafId,
			targetManifestId: exact.afterManifestId,
			undoStack: index.after(exact.checkpointId, resolvedAfter),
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
			undoStack: index.frontier(boundary.physicalLeaf, resolvedAfter),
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
