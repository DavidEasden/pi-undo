import { canonicalJson, checksum } from "./encoding.ts";
import type { CheckpointRecord, CursorState, HistoryProjection } from "./model.ts";

/** 新对话不能跳回旧对话分支。只有后续轮次都没有文件变化或归属疑点时才能沿用文件重做。 */
export function preservesFileRedo(cp: CheckpointRecord) {
	return cp.writeScope === "tool-files-v1" && !cp.changedPaths.length && !cp.review && !cp.unverifiedCount;
}

export function asFileRedo(cp: CheckpointRecord): CheckpointRecord | undefined {
	if (!cp.changedPaths.length || !cp.writeScope || !cp.writeVersions || cp.beforeManifestId === cp.afterManifestId ||
		(cp.review && !cp.reviewOptional)) return;
	return cp.filesOnly ? cp : projectHistory(cp, { checkpointId: cp.checkpointId, filesOnly: true });
}

/** 只投影原检查点已确认的非空子集。不能用游标里的路径补造写入版本。 */
export function projectHistory(cp: CheckpointRecord, projection: HistoryProjection): CheckpointRecord {
	const { paths, filesOnly } = projection;
	if (projection.checkpointId !== cp.checkpointId || (!filesOnly && paths === undefined) ||
		(paths !== undefined && cp.review && !cp.reviewOptional)) {
		throw new Error("游标引用的文件检查点无效");
	}
	const { checksum: _checksum, ...original } = cp;
	if (paths === undefined) {
		// 仅把完整检查点投影为保留当前对话的文件步骤，不改变原有文件范围或版本证明。
		const payload = { ...original, ...(filesOnly ? { filesOnly } : {}) };
		return { ...payload, checksum: checksum(canonicalJson(payload)) };
	}
	if (!cp.writeScope || !cp.changedPaths.length || !cp.writeVersions) throw new Error("游标引用的文件检查点无效");
	const scope = new Set(paths);
	const writeVersions = cp.writeVersions.filter((v) => scope.has(v.path));
	const changedPaths = writeVersions.map((v) => v.path);
	if (!paths.length || paths.length >= cp.changedPaths.length || canonicalJson(paths) !== canonicalJson(changedPaths)) {
		throw new Error("部分撤销的范围超出检查点");
	}
	const payload = { ...original, changedPaths, writeVersions, ...(filesOnly ? { filesOnly } : {}),
		skippedConflicts: (cp.skippedConflicts ?? 0) + cp.changedPaths.length - changedPaths.length };
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}

/** 普通游标仍沿用旧格式。跨分支重做或部分撤回时，额外固定有序栈和收窄后的文件范围。 */
export function projectedFrontier(undo: readonly CheckpointRecord[], redo: readonly CheckpointRecord[]): Pick<CursorState, "undoIds" | "projections"> {
	const projections: HistoryProjection[] = [];
	for (const cp of [...undo, ...redo]) {
		if (cp.skippedConflicts || cp.filesOnly) projections.push({ checkpointId: cp.checkpointId,
			...(cp.skippedConflicts ? { paths: cp.changedPaths } : {}), ...(cp.filesOnly ? { filesOnly: true } : {}) });
	}
	return projections.length ? { undoIds: undo.map((cp) => cp.checkpointId), projections } : {};
}
