import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { readScopedEntries } from "./diff-view.ts";
import { checksum } from "./encoding.ts";
import { LARGE_BLOB } from "./file-stream.ts";
import { fileStamp } from "./manual-checkpoint.ts";
import { FILES_IGNORE_POLICY, type PathVersion, type SnapshotManifest } from "./model.ts";
import { allCompleted } from "./operation-context.ts";
import { sortedPathOverlaps, sortedStartsWith } from "./path-safety.ts";
import type { RootDiscovery, RootTopology } from "./root-discovery.ts";
import type { MergeReceipt, RunWrites } from "./session-file-writes.ts";
import { gitImageId, type SiblingMerge } from "./sibling-worktree.ts";
import type { SnapshotStore } from "./snapshot-store.ts";
import type { WorkspaceOwnership } from "./workspace-ownership.ts";
import { matches, settleToolWrites } from "./write-checkpoint.ts";

/** 先验证快进来源，再逐项核验提交与磁盘；同一工具的无关产物不获得合并凭据。 */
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
		paths.some((p) => !unknown.has(p) || (!writeFor(p) && !sibling?.includeCommittedOutputs) || run.files.has(p))) return;
	if ((await ownership.ownedPaths([...paths, ...sourcePaths])).length !== paths.length + sourcePaths.length) return;
	const sourceVersions = sourcePaths.flatMap((p) => run.versions.get(p) ?? []);
	if (sourceVersions.length !== sourcePaths.length || (await ownership.versions.conflicts(sourceVersions.map((v) => ({ ...v, before: v.after })))).length) return;
	const targets = new Set(paths), source = new Set(sourcePaths);
	const [a, b, c] = await allCompleted([readScopedEntries(store, before, targets, true),
		readScopedEntries(store, after, targets, true), root ? readScopedEntries(store, after, source, true) : undefined] as const);
	const receipts = new Map<string, MergeReceipt>();
	const fileObjects = before.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY;
	const read = async (manifest: SnapshotManifest, leaf: ReturnType<typeof a.get>) => leaf?.entry.kind === "file" && leaf.entry.blobId
		? Buffer.from(await store.readBlob(manifest.manifestId, leaf.rootPath, leaf.entry.blobId, leaf.entry.relativePath)) : undefined;
	for (const [p, change] of files) {
		const write = root ? run.files.get(root + "/" + p) : undefined, x = a.get(p), y = b.get(p), z = c?.get(root + "/" + p);
		const proof = sibling?.files.get(p);
		if (proof && (proof.after.blob !== change.newId || proof.after.mode !== change.newMode ||
			(!(sibling?.includeCommittedOutputs && proof.scriptBase) &&
				(proof.before ? proof.before.blob !== change.oldId || proof.before.mode !== change.oldMode : change.oldMode !== 0)))) return;
		if ((root && (z?.rootPath !== root || (write && !matches(write.after, z.entry, fileObjects)))) ||
			(x ? x.rootPath !== "." || x.entry.kind !== "file" || x.entry.mode !== change.oldMode : change.oldMode !== 0) ||
			(y ? y.rootPath !== "." || y.entry.kind !== "file" || y.entry.mode !== change.newMode : change.newMode !== 0) ||
			(write && (!matches(write.before, x?.entry, fileObjects) || !matches(write.after, y?.entry, fileObjects)))) return;
		// 文件库保存原文摘要；快进凭据必须另外核对带 Git 对象头的提交摘要。
		if (fileObjects && Math.max(x?.entry.size ?? 0, y?.entry.size ?? 0) >= LARGE_BLOB) return;
		const oldBytes = await read(before, x);
		const newBytes = fileObjects ? await read(after, y) : undefined;
		if ((x && (oldBytes && fileObjects ? gitImageId({ bytes: oldBytes, mode: x.entry.mode }, change.oldId.length).blob : x.entry.blobId) !== change.oldId) ||
			(y && (newBytes ? gitImageId({ bytes: newBytes, mode: y.entry.mode }, change.newId.length).blob : y.entry.blobId) !== change.newId)) return;
		const stamp = await fileStamp(ownership.workspace, p, y !== undefined);
		if (!stamp) continue;
		receipts.set(p, { base: write ? (write.before ? checksum(write.before.bytes) : "absent")
			: oldBytes ? checksum(oldBytes) : "absent", stamp });
	}
	return receipts;
}

/** 只跳过已消失的临时根；未解释的净变化交回通用的按文件确认流程。 */
async function explainedDelta(before: SnapshotManifest, after: SnapshotManifest, run: RunWrites,
	changed: ReadonlySet<string>, proven: readonly string[]): Promise<boolean> {
	const roots = run.manualExcludedRoots ?? [];
	if (before.workspaceIdentity !== after.workspaceIdentity || before.roots.some((r) => roots.includes(r.relativeRoot)) ||
		(roots.length && [...changed].some((p) => sortedPathOverlaps(roots, p)))) return false;
	for (const root of roots) {
		try { await lstat(join(after.workspaceIdentity, root)); return false; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	const done = new Set(proven);
	return [...(run.witnesses?.keys() ?? [])].every((p) => !changed.has(p) || done.has(p) || sortedStartsWith(proven, p + "/"));
}

/** 仅临时产物消失的快路径。其余候选（含合并）统一在冻结现场后按文件确认。 */
export async function reconcileToolChanges(store: SnapshotStore, ownership: WorkspaceOwnership,
	before: SnapshotManifest, after: SnapshotManifest, topology: RootTopology, run: RunWrites, delta: readonly string[]): Promise<readonly PathVersion[] | undefined> {
	const excluded = run.manualExcludedRoots ?? [];
	if (run.witnesses === null || run.incompleteWitnesses) return;
	const stable = new Map([...run.files].filter(([p]) => !sortedPathOverlaps(excluded, p) && !run.witnesses?.has(p)));
	const direct = await settleToolWrites(store, ownership, topology, before, after,
		{ ...run, failure: undefined, opaque: false, files: stable }, () => Promise.resolve(delta));
	if (direct.before !== before || direct.after !== after) return;
	const changed = new Set(delta);
	if (!await explainedDelta(before, after, run, changed, direct.changedPaths)) return;
	const directVersions = direct.changedPaths.flatMap((p) => run.versions.get(p) ?? []);
	if (directVersions.length !== direct.changedPaths.length ||
		(await ownership.versions.conflicts(directVersions.map((v) => ({ ...v, before: v.after })))).length) return;
	return directVersions;
}
