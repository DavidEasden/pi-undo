import { createHash } from "node:crypto";
import { readLeafEntries, readScopedEntries } from "./diff-view.ts";
import { checksum, coversPaths, standaloneRootChanges } from "./encoding.ts";
import { FILES_IGNORE_POLICY, type CheckpointRecord, type ManifestId, type PathVersion, type RestorePath, type SnapshotManifest } from "./model.ts";
import { allCompleted, withCaptureRetry } from "./operation-context.ts";
import { sortedPathOverlaps } from "./path-safety.ts";
import { ignoredWorkspacePaths, sameEntry } from "./restore-plan.ts";
import type { RootTopology } from "./root-discovery.ts";
import { sameImage, type FileImage, type RunWrites } from "./session-file-writes.ts";
import type { SnapshotImage, SnapshotStore } from "./snapshot-store.ts";
import { WriteProofError } from "./write-proof-error.ts";
import type { WorkspaceOwnership } from "./workspace-ownership.ts";

export class WriteConflict extends Error {
	constructor(readonly paths: readonly string[]) {
		super(`现场已不是本轮记录的文件版本：${paths.slice(0, 5).join("、")}；未修改文件或移动会话`);
	}
}

export function matches(image: FileImage | null, entry: RestorePath | undefined, files: boolean): boolean {
	if (image === null || entry === undefined) return image === null && entry === undefined;
	if (entry.kind !== "file" || entry.mode !== image.mode || entry.size !== image.bytes.length || !entry.blobId) return false;
	const id = files ? checksum(image.bytes) : createHash(entry.blobId.length === 64 ? "sha256" : "sha1")
		.update(`blob ${image.bytes.length}\0`).update(image.bytes).digest("hex");
	return id === entry.blobId;
}

/** 扩展轮前范围和跨轮导航共用。只从已覆盖的路径取版本，不用现场反推旧内容。 */
export async function overlayVersions(store: SnapshotStore, topology: RootTopology, base: SnapshotManifest,
	versions: ReadonlyMap<string, ManifestId>, expanding = false): Promise<SnapshotManifest> {
	const groups = new Map<ManifestId, string[]>(), images = new Map<string, SnapshotImage>();
	if (!coversPaths(base, versions.keys())) throw new Error("合成目标超出快照范围");
	for (const [path, id] of versions) {
		const paths = groups.get(id) ?? [];
		paths.push(path);
		groups.set(id, paths);
	}
	const live = await readScopedEntries(store, base, new Set(versions.keys()), true);
	const ignored = [...ignoredWorkspacePaths(base)].sort();
	for (const [id, paths] of groups) {
		const source = await store.loadManifest(id, { immutable: true });
		if (source.workspaceIdentity !== base.workspaceIdentity || source.topologyFingerprint !== base.topologyFingerprint ||
			!coversPaths(source, paths)) throw new Error("无法核验路径版本的来源");
		const previous = await readScopedEntries(store, source, new Set(paths), true);
		const excluded = [...ignoredWorkspacePaths(source)].sort();
		for (const path of paths) {
			const old = previous.get(path), current = live.get(path);
			if (sortedPathOverlaps(ignored, path) || sortedPathOverlaps(excluded, path)) {
				if (expanding && !old && !current) continue;
				throw new WriteConflict([path]);
			}
			if (!old && !current || old && current && sameEntry(old.entry, current.entry)) continue;
			if (current && current.entry.kind !== "file" || old && old.entry.kind !== "file") throw new WriteConflict([path]);
			if (!old) { images.set(path, null); continue; }
			if (!old.entry.blobId) throw new Error("缺少原始文件对象");
			images.set(path, store.needsReplay(source, path)
				? { mode: old.entry.mode, bytes: Buffer.from(await store.readBlob(id, old.rootPath, old.entry.blobId, old.entry.relativePath)) }
				: { mode: old.entry.mode, size: old.entry.size, blobId: old.entry.blobId });
		}
	}
	return images.size ? store.patchFileImages(topology, base, images) : base;
}

export async function settleToolWrites(store: SnapshotStore, ownership: WorkspaceOwnership,
	topology: RootTopology, before: SnapshotManifest, after: SnapshotManifest, run: RunWrites,
	diff: () => Promise<readonly string[]>) {
	if (run.failure !== undefined) throw run.failure;
	const paths = [...run.files].filter(([, write]) => !sameImage(write.before, write.after)).map(([path]) => path).sort();
	// 独立子根的增删不授予认领权；不依赖批次是否来得及记录，直接从两份清单复核。
	const topologyChanged = before.topologyFingerprint !== after.topologyFingerprint;
	const topologyChanges = standaloneRootChanges(before, after);
	const excluded = [...new Set([...(run.manualExcludedRoots ?? []), ...(topologyChanges ?? [])])].sort();
	if (run.opaque) {
		// shell、自定义工具、子进程没有路径回执。允许纯查询或有嵌套内置工具回执的调用，绝不认领不明差异。
		const unexplained = (await withCaptureRetry(diff, { phase: "compare", stats: run.captureStats })).filter((p) => !paths.some((path) => path === p || path.startsWith(p + "/")) &&
			!sortedPathOverlaps(excluded, p));
		if (unexplained.length) throw new WriteProofError("unattributed_paths", unexplained);
	}
	if (!coversPaths(before, paths) || !coversPaths(after, paths)) throw new WriteProofError("unattributed_paths", paths);
	const owned = await ownership.ownedPaths(paths);
	const ignored = [...before.roots, ...after.roots].flatMap((root) => root.ignoredPresentPaths.map((path) =>
		root.relativeRoot === "." ? path : root.relativeRoot + "/" + path)).sort();
	const changedPaths = owned.filter((path) => !sortedPathOverlaps(ignored, path) && !sortedPathOverlaps(excluded, path));
	const beforeFix = new Map<string, FileImage | null>(), afterFix = new Map<string, FileImage | null>();
	if (changedPaths.length) {
		// 轮前后清单只能扩大排除范围，不能替代工具执行期间观察到的根变更。
		if (topologyChanged && (!topologyChanges?.length || run.witnesses === null ||
			topologyChanges.some((root) => !run.manualExcludedRoots?.includes(root)))) {
			throw new WriteProofError("topology_changed");
		}
		const files = before.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY;
		const scope = new Set(changedPaths);
		const [left, right] = await withCaptureRetry(() => allCompleted([readLeafEntries(store, before, scope), readLeafEntries(store, after, scope)]),
			{ phase: "compare", stats: run.captureStats });
		for (const path of changedPaths) {
			const write = run.files.get(path)!;
			if (!left.has(path) && !right.has(path)) throw new WriteProofError("path_not_visible", [path]);
			if (!matches(write.before, left.get(path)?.entry, files)) beforeFix.set(path, write.before);
			if (!matches(write.after, right.get(path)?.entry, files)) afterFix.set(path, write.after);
		}
		if (run.opaque && (beforeFix.size || afterFix.size)) throw new WriteProofError("interleaved_writes", [...new Set([...beforeFix.keys(), ...afterFix.keys()])]);
		// 撤销不增删工作树。以轮后拓扑保存两端，只在私有快照里还原已核验文件的写前版本，重做时仍可严格核对现场。
		if (topologyChanged) for (const path of changedPaths) beforeFix.set(path, run.files.get(path)!.before);
		await ownership.claim();
	}
	return {
		before: beforeFix.size ? await withCaptureRetry(() => store.patchFileImages(topology, topologyChanged ? after : before, beforeFix),
			{ phase: "publish", stats: run.captureStats }) : before,
		after: afterFix.size ? await withCaptureRetry(() => store.patchFileImages(topology, after, afterFix),
			{ phase: "publish", stats: run.captureStats }) : after,
		changedPaths, skippedNestedPaths: paths.length - owned.length,
	};
}

/** 树导航只跨越当前会话的检查点差量。跨多轮时也要证明同一路径的相邻版本连续。 */
export async function treeWriteScope(store: SnapshotStore, ownership: WorkspaceOwnership,
	current: SnapshotManifest, target: SnapshotManifest, origin: readonly CheckpointRecord[], destination: readonly CheckpointRecord[],
	conflicts: (a: SnapshotManifest, b: SnapshotManifest, paths: readonly string[]) => Promise<readonly string[]>,
	topology?: RootTopology) {
	let common = 0;
	while (common < origin.length && common < destination.length && origin[common]!.checkpointId === destination[common]!.checkpointId) common++;
	const versions = new Map<string, ManifestId>();
	const transitions = new Map<string, PathVersion>();
	const checks = new Map<string, { a: ManifestId; b: ManifestId; paths: string[] }>();
	const check = (a: ManifestId, b: ManifestId, path: string) => {
		if (a === b) return;
		const key = a + ":" + b, group = checks.get(key) ?? { a, b, paths: [] };
		group.paths.push(path); checks.set(key, group);
	};
	const edges = [...origin.slice(common).reverse().map((cp) => ({ cp, undo: true })), ...destination.slice(common).map((cp) => ({ cp, undo: false }))];
	for (const { cp, undo } of edges) {
		if (cp.review && !cp.reviewOptional) throw new Error("跨越的轮次还有待确认文件");
		if (cp.changedPaths.length && cp.writeScope !== "tool-files-v1" && cp.writeScope !== "manual-files-v1") throw new Error("旧检查点缺少文件归属凭据");
		for (const v of cp.writeVersions ?? []) {
			const edge = undo ? { path: v.path, before: v.after, after: v.before } : v;
			const old = transitions.get(v.path);
			if (old !== undefined && old.after !== edge.before) throw new WriteConflict([v.path]);
			transitions.set(v.path, old ? { ...edge, before: old.before } : edge);
		}
		for (const p of cp.changedPaths) {
			check(versions.get(p) ?? current.manifestId, undo ? cp.afterManifestId : cp.beforeManifestId, p);
			versions.set(p, undo ? cp.beforeManifestId : cp.afterManifestId);
		}
	}
	const owned = new Set(await ownership.ownedPaths([...versions.keys()].sort()));
	// 目标叶只记录该轮覆盖的路径；其他路径沿已核对的版本链取最后一条边。
	const compose = target.scopePaths && !coversPaths(target, owned);
	for (const [p, id] of versions) {
		if (!compose || coversPaths(target, [p])) check(id, target.manifestId, p);
	}
	for (const { a, b, paths } of checks.values()) {
		const scope = [...new Set(paths.filter((p) => owned.has(p)))].sort();
		if (!scope.length) continue;
		const diff = await conflicts(await store.loadManifest(a, { immutable: true }), await store.loadManifest(b, { immutable: true }), scope);
		if (diff.length) throw new WriteConflict(diff);
	}
	const paths = [...owned];
	const writeVersions = paths.map((p) => transitions.get(p)!);
	const invalid = await ownership.versions.conflicts(writeVersions);
	if (invalid.length) throw new WriteConflict(invalid);
	if (!compose) return { paths, writeVersions };
	if (!topology) throw new Error("缺少树导航的工作区拓扑");
	const selected = new Map(paths.map((p) => [p, versions.get(p)!]));
	return { paths, writeVersions, target: await overlayVersions(store, topology, current, selected) };
}
