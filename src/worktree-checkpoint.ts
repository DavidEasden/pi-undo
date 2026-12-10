import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { readScopedEntries } from "./diff-view.ts";
import { checksum } from "./encoding.ts";
import { admitManualFiles, fileStamp, type ManualDraft } from "./manual-checkpoint.ts";
import type { PathVersion, SnapshotManifest } from "./model.ts";
import type { RestoreEngine } from "./restore-engine.ts";
import { allCompleted } from "./operation-context.ts";
import { sortedPathOverlaps, sortedStartsWith } from "./path-safety.ts";
import type { RootDiscovery, RootTopology } from "./root-discovery.ts";
import type { MergeReceipt, RunWrites } from "./session-file-writes.ts";
import type { SiblingMerge } from "./sibling-worktree.ts";
import type { SnapshotStore } from "./snapshot-store.ts";
import type { WorkspaceOwnership } from "./workspace-ownership.ts";
import { matches, settleToolWrites } from "./write-checkpoint.ts";

/** 在同一工具栅栏内证明：主根快进到了临时工作树的提交，且提交中每一个文件都来自本轮内置写回执。 */
export async function verifyWorktreeMerge(discovery: RootDiscovery, store: SnapshotStore, ownership: WorkspaceOwnership,
	run: RunWrites, before: SnapshotManifest, after: SnapshotManifest, left: RootTopology | undefined,
	right: RootTopology | undefined, unknown: ReadonlySet<string>, sibling?: SiblingMerge): Promise<ReadonlyMap<string, MergeReceipt> | undefined> {
	if (!left || !right || before.topologyFingerprint !== after.topologyFingerprint || before.coverage !== "complete" || after.coverage !== "complete") return;
	const old = left.roots.find((r) => r.relativeRoot === "."), next = right.roots.find((r) => r.relativeRoot === ".");
	if (!old?.commonGitDir || !old.treeId || !next?.treeId || old.treeId === next.treeId || old.commonGitDir !== next.commonGitDir) return;
	const sources = right.roots.filter((r) => run.manualExcludedRoots?.includes(r.relativeRoot) && r.parentRoot === "." &&
		r.commonGitDir === old.commonGitDir && r.treeId === next.treeId && r.gitlinkOid === undefined &&
		[...run.files.keys()].some((p) => p.startsWith(r.relativeRoot + "/")));
	const root = sources[0]?.relativeRoot;
	if (sibling ? sources.length || sibling.common !== old.commonGitDir || sibling.from !== old.treeId || sibling.to !== next.treeId
		: sources.length !== 1 || !left.roots.some((r) => r.relativeRoot === root && r.commonGitDir === old.commonGitDir)) return;
	const files = await discovery.fastForwardFiles(ownership.workspace, old.treeId, next.treeId);
	if (!files?.size) return;
	const paths = [...files.keys()].sort(), sourcePaths = root ? paths.map((p) => root + "/" + p) : [];
	const writeFor = (p: string) => sibling ? sibling.files.get(p) : run.files.get(root + "/" + p);
	if ((sibling && ((!sibling.includeCommittedOutputs && sibling.files.size !== paths.length) ||
		[...sibling.files.keys()].some((p) => !files.has(p)))) ||
		paths.some((p) => !unknown.has(p) || (!writeFor(p) && !sibling?.includeCommittedOutputs) || run.files.has(p)) ||
		[...unknown].some((p) => !files.has(p) && !sortedStartsWith(paths, p + "/"))) return;
	if ((await ownership.ownedPaths([...paths, ...sourcePaths])).length !== paths.length + sourcePaths.length) return;
	const sourceVersions = sourcePaths.flatMap((p) => run.versions.get(p) ?? []);
	if (sourceVersions.length !== sourcePaths.length || (await ownership.versions.conflicts(sourceVersions.map((v) => ({ ...v, before: v.after })))).length) return;
	const targets = new Set(paths), source = new Set(sourcePaths);
	const [a, b, c] = await allCompleted([readScopedEntries(store, before, targets, true),
		readScopedEntries(store, after, targets, true), root ? readScopedEntries(store, after, source, true) : undefined] as const);
	const receipts = new Map<string, MergeReceipt>();
	for (const [p, change] of files) {
		const write = writeFor(p), x = a.get(p), y = b.get(p), z = c?.get(root + "/" + p);
		if ((x && x.rootPath !== ".") || y?.rootPath !== "." || (root && (z?.rootPath !== root || (write && !matches(write.after, z.entry, false)))) ||
			(x ? x.entry.kind !== "file" || x.entry.mode !== change.oldMode || x.entry.blobId !== change.oldId : change.oldMode !== 0) ||
			y.entry.kind !== "file" || y.entry.mode !== change.newMode || y.entry.blobId !== change.newId ||
			(write && (!matches(write.before, x?.entry, false) || !matches(write.after, y.entry, false)))) return;
		const oldBytes = x?.entry.kind === "file" && x.entry.blobId
			? Buffer.from(await store.readBlob(before.manifestId, x.rootPath, x.entry.blobId, x.entry.relativePath)) : undefined;
		const stamp = await fileStamp(ownership.workspace, p, true);
		if (!stamp) return;
		receipts.set(p, { base: write ? (write.before ? checksum(write.before.bytes) : "absent")
			: oldBytes ? checksum(oldBytes) : "absent", stamp });
	}
	return receipts;
}

/** 不以名字判断临时目录。只放行轮前轮后均不存在的独立子根；被普通目录、链接等取代也不能跳过。 */
async function onlyTemporaryOrProvenWrites(before: SnapshotManifest, after: SnapshotManifest, run: RunWrites,
	delta: readonly string[], proven: readonly string[]): Promise<boolean> {
	const roots = run.manualExcludedRoots ?? [];
	if (run.witnesses === null || before.coverage !== "complete" || after.coverage !== "complete" ||
		before.topologyFingerprint !== after.topologyFingerprint || before.workspaceIdentity !== after.workspaceIdentity ||
		before.roots.some((r) => roots.includes(r.relativeRoot)) || delta.some((p) => sortedPathOverlaps(roots, p))) return false;
	for (const root of roots) {
		try { await lstat(join(after.workspaceIdentity, root)); return false; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	const changed = new Set(delta), done = new Set(proven);
	// 栅栏外的个人改动不是候选。栅栏内仍有未解释的净差异则整轮维持原有保护，不做半个检查点。
	return [...(run.witnesses?.keys() ?? [])].every((p) => !changed.has(p) || done.has(p) || sortedStartsWith(proven, p + "/"));
}

/** 自动补记与手动兜底共用轮后快照。没有净差异时无文件版本要发布；否则不允许只认领半个不明写入批次。 */
export async function reconcileWorktree(store: SnapshotStore, ownership: WorkspaceOwnership, restore: RestoreEngine,
	before: SnapshotManifest, after: SnapshotManifest, topology: RootTopology, run: RunWrites, delta: readonly string[],
	manual: () => Promise<ManualDraft | undefined>, capture: (paths: readonly string[]) => Promise<SnapshotManifest>): Promise<readonly PathVersion[] | undefined> {
	const excluded = run.manualExcludedRoots ?? [];
	if (run.witnesses === null || run.incompleteWitnesses ||
		(!excluded.length && ![...(run.witnesses?.values() ?? [])].some((w) => w.merge && !w.interrupted))) return;
	const stable = new Map([...run.files].filter(([p]) => !sortedPathOverlaps(excluded, p)));
	const direct = await settleToolWrites(store, ownership, topology, before, after,
		{ ...run, failure: undefined, opaque: false, files: stable }, () => Promise.resolve(delta));
	if (direct.before !== before || direct.after !== after) return;
	const merged = new Map([...(run.witnesses ?? [])].flatMap(([p, w]) =>
		w.merge && !w.interrupted && delta.includes(p) ? [[p, w.merge] as const] : []));
	const paths = [...new Set([...direct.changedPaths, ...merged.keys()])].sort();
	if (!await onlyTemporaryOrProvenWrites(before, after, run, delta, paths)) return;
	const directVersions = direct.changedPaths.flatMap((p) => run.versions.get(p) ?? []);
	if (directVersions.length !== direct.changedPaths.length ||
		(await ownership.versions.conflicts(directVersions.map((v) => ({ ...v, before: v.after })))).length) return;
	if (!merged.size) return directVersions;
	const files = (await manual())?.files.filter((f) => paths.includes(f.path));
	if (!files || files.length !== paths.length || files.some((f) => merged.has(f.path) && merged.get(f.path)!.stamp !== f.stamp)) return;
	const bases = new Map([...merged].map(([p, receipt]) => [p, receipt.base]));
	return admitManualFiles(store, ownership, restore, before, after, await capture(paths), files, bases);
}
