import { createHash } from "node:crypto";
import { readLeafEntries } from "./diff-view.ts";
import { checksum, standaloneRootChanges } from "./encoding.ts";
import { FILES_IGNORE_POLICY, type CheckpointRecord, type ManifestId, type PathVersion, type RestorePath, type SnapshotManifest } from "./model.ts";
import { sortedPathOverlaps } from "./path-safety.ts";
import type { RootTopology } from "./root-discovery.ts";
import { sameImage, type FileImage, type RunWrites } from "./session-file-writes.ts";
import type { SnapshotStore } from "./snapshot-store.ts";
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

export async function settleToolWrites(store: SnapshotStore, ownership: WorkspaceOwnership,
	topology: RootTopology, before: SnapshotManifest, after: SnapshotManifest, run: RunWrites,
	diff: () => Promise<readonly string[]>) {
	if (run.failure !== undefined) throw run.failure;
	const paths = [...run.files].filter(([, write]) => !sameImage(write.before, write.after)).map(([path]) => path).sort();
	// 独立子根的增删不授予认领权；不依赖批次是否来得及记录，直接从两份清单复核。
	const excluded = [...new Set([...(run.manualExcludedRoots ?? []), ...(standaloneRootChanges(before, after) ?? [])])].sort();
	if (run.opaque) {
		// shell、自定义工具、子进程没有路径回执。允许纯查询或有嵌套内置工具回执的调用，绝不认领不明差异。
		const unexplained = (await diff()).filter((p) => !paths.some((path) => path === p || path.startsWith(p + "/")) &&
			!sortedPathOverlaps(excluded, p));
		if (unexplained.length) throw new WriteProofError("unattributed_paths", unexplained);
	}
	const owned = await ownership.ownedPaths(paths);
	const ignored = [...before.roots, ...after.roots].flatMap((root) => root.ignoredPresentPaths.map((path) =>
		root.relativeRoot === "." ? path : root.relativeRoot + "/" + path)).sort();
	const changedPaths = owned.filter((path) => !sortedPathOverlaps(ignored, path) && !sortedPathOverlaps(excluded, path));
	const beforeFix = new Map<string, FileImage | null>(), afterFix = new Map<string, FileImage | null>();
	if (changedPaths.length) {
		if (before.topologyFingerprint !== after.topologyFingerprint) throw new WriteProofError("topology_changed");
		const files = before.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY;
		const scope = new Set(changedPaths);
		const [left, right] = await Promise.all([readLeafEntries(store, before, scope), readLeafEntries(store, after, scope)]);
		for (const path of changedPaths) {
			const write = run.files.get(path)!;
			if (!left.has(path) && !right.has(path)) throw new WriteProofError("path_not_visible", [path]);
			if (!matches(write.before, left.get(path)?.entry, files)) beforeFix.set(path, write.before);
			if (!matches(write.after, right.get(path)?.entry, files)) afterFix.set(path, write.after);
		}
		if (run.opaque && (beforeFix.size || afterFix.size)) throw new WriteProofError("interleaved_writes", [...new Set([...beforeFix.keys(), ...afterFix.keys()])]);
		await ownership.claim();
	}
	return {
		before: beforeFix.size ? await store.patchFileImages(topology, before, beforeFix) : before,
		after: afterFix.size ? await store.patchFileImages(topology, after, afterFix) : after,
		changedPaths, skippedNestedPaths: paths.length - owned.length,
	};
}

/** 树导航只跨越当前会话的检查点差量。跨多轮时也要证明同一路径的相邻版本连续。 */
export async function treeWriteScope(store: SnapshotStore, ownership: WorkspaceOwnership,
	current: SnapshotManifest, target: SnapshotManifest, origin: readonly CheckpointRecord[], destination: readonly CheckpointRecord[],
	conflicts: (a: SnapshotManifest, b: SnapshotManifest, paths: readonly string[]) => Promise<readonly string[]>) {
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
	for (const [p, id] of versions) check(id, target.manifestId, p);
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
	return { paths, writeVersions };
}
