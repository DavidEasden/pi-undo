import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";

import { readScopedEntries } from "./diff-view.ts";
import { checksum, coversPaths, standaloneRootChanges } from "./encoding.ts";
import { FILES_IGNORE_POLICY, type ReviewFile, type ManifestId, type PathVersion, type SnapshotManifest } from "./model.ts";
import { allCompleted, checkOperation } from "./operation-context.ts";
import { assertNoSymlinkParents, sortedPathOverlaps } from "./path-safety.ts";
import type { RestoreEngine } from "./restore-engine.ts";
import type { RunWrites } from "./session-file-writes.ts";
import type { SnapshotStore } from "./snapshot-store.ts";
import type { WorkspaceOwnership } from "./workspace-ownership.ts";
import { matches, WriteConflict } from "./write-checkpoint.ts";

export interface ManualFile extends ReviewFile {
	readonly proven?: PathVersion;
}
export interface ManualDraft { readonly after: SnapshotManifest; readonly files: readonly ManualFile[]; readonly optional?: true }
export interface ManualPreview { readonly id: string; readonly files: readonly Pick<ManualFile, "path" | "status">[] }

type Entries = Awaited<ReturnType<typeof readScopedEntries>>;

/** 身份变化即拒绝，不能把目录、符号链接或其他硬链接当成可恢复的普通文件。 */
export async function fileStamp(workspace: string, path: string, present: boolean | undefined, observed?: BigIntStats): Promise<string | undefined> {
	const absolute = join(workspace, path);
	const inspect = (p: string) => lstat(p, { bigint: true }).catch((error) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
		throw error;
	});
	const [parent, file] = await allCompleted([inspect(dirname(absolute)), inspect(absolute)] as const);
	if (!parent?.isDirectory() || !parent.ino || (present !== undefined && present !== (file !== undefined))) return undefined;
	const directory = `${parent.dev}:${parent.ino}:${parent.birthtimeNs}`;
	if (!file) return directory + "/absent";
	// 旁置回执要绑定刚读过字节的 inode；不能给观察后同名换入的文件签发凭据。
	if (observed && (observed.dev !== file.dev || observed.ino !== file.ino || observed.birthtimeNs !== file.birthtimeNs ||
		observed.ctimeNs !== file.ctimeNs || observed.mtimeNs !== file.mtimeNs || observed.mode !== file.mode || observed.size !== file.size)) return;
	if (!file.isFile() || !file.ino || file.nlink !== 1n || (file.mode & 0o7000n) !== 0n) return undefined;
	return `${directory}/${file.dev}:${file.ino}:${file.birthtimeNs}:${file.mode}:${file.size}:${file.ctimeNs}:${file.mtimeNs}`;
}

/** 只允许跨过栅栏内已观察且排除的独立子根变化；仍逐文件核验两份完整快照。 */
export async function manualObservationConflicts(restore: RestoreEngine, a: SnapshotManifest, b: SnapshotManifest,
	paths: readonly string[], excluded: readonly string[]): Promise<readonly string[]> {
	const changes = standaloneRootChanges(a, b);
	if (!changes || changes.some((r) => !excluded.includes(r)) || paths.some((p) => sortedPathOverlaps(excluded, p))) return paths;
	return restore.manifestConflicts(a, b, paths);
}

export async function freezeManualDraft(store: SnapshotStore, ownership: WorkspaceOwnership, restore: RestoreEngine,
	before: SnapshotManifest, after: SnapshotManifest, run: RunWrites): Promise<ManualDraft | undefined> {
	if (!run.witnesses?.size || run.failure?.code !== "unattributed_paths" ||
		before.topologyFingerprint !== after.topologyFingerprint) return;
	const excluded = run.manualExcludedRoots ?? [];
	const paths = [...new Set([...run.witnesses.keys(), ...run.files.keys()])].filter((p) => !sortedPathOverlaps(excluded, p)).sort();
	if (!coversPaths(before, paths) || !coversPaths(after, paths)) return;
	const owned = await ownership.ownedPaths(paths), scope = new Set(owned);
	const ignored = [...before.roots, ...after.roots].flatMap((r) => r.ignoredPresentPaths.map((p) =>
		r.relativeRoot === "." ? p : r.relativeRoot + "/" + p)).sort();
	const [left, right] = await allCompleted([readScopedEntries(store, before, scope, true), readScopedEntries(store, after, scope, true)] as const);
	const filesBackend = before.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY;
	const allowed = new Set(owned.filter((path) => !run.witnesses!.get(path)?.interrupted));
	// 排除工具观察窗口之外发生的同路径变化。绝不从整个工作区的差集添加其他候选。
	for (const side of ["before", "after"] as const) {
		const reference = side === "before" ? before : after;
		const groups = new Map<ManifestId, string[]>();
		for (const [path, witness] of run.witnesses) {
			if (!allowed.has(path) || witness[side] === reference.manifestId) continue;
			// 内置编辑后又格式化：工具窗口开始时必须正好接上该编辑的内容和版本。
			if (side === "before" && run.files.has(path)) continue;
			const group = groups.get(witness[side]) ?? []; group.push(path); groups.set(witness[side], group);
		}
		for (const [id, group] of groups) {
			const observation = await store.loadManifest(id, { immutable: true });
			const conflicts = await manualObservationConflicts(restore, reference, observation, group, excluded);
			for (const path of conflicts) allowed.delete(path);
		}
	}
	const mixed = new Map<ManifestId, string[]>();
	for (const [path, witness] of run.witnesses) {
		if (!allowed.has(path) || !run.files.has(path)) continue;
		const group = mixed.get(witness.before) ?? []; group.push(path); mixed.set(witness.before, group);
	}
	for (const [id, group] of mixed) {
		const snapshot = await store.loadManifest(id, { immutable: true });
		const entries = await readScopedEntries(store, snapshot, new Set(group), true);
		for (const path of group) {
			const version = run.versions.get(path);
			if (!version || version.after !== run.witnesses.get(path)!.preceding ||
				!matches(run.files.get(path)!.after, entries.get(path)?.entry, filesBackend)) allowed.delete(path);
		}
	}
	const files: ManualFile[] = [];
	for (const path of allowed) {
		const a = left.get(path)?.entry, b = right.get(path)?.entry;
		if ((a && a.kind !== "file") || (b && b.kind !== "file") || sortedPathOverlaps(ignored, path) ||
			(a?.blobId === b?.blobId && a?.mode === b?.mode) || before.roots.some((r) => r.relativeRoot === path)) continue;
		const write = run.files.get(path), witness = run.witnesses.get(path), proven = run.versions.get(path);
		if (write && (!proven || !matches(write.before, a, filesBackend) || (!witness && !matches(write.after, b, filesBackend)))) continue;
		const head = witness?.head ?? proven?.after;
		if (!head) continue;
		await assertNoSymlinkParents(ownership.workspace, [path]);
		const stamp = await fileStamp(ownership.workspace, path, b !== undefined);
		const prior = write ? proven?.before : witness?.preceding;
		if (stamp) files.push({ path, status: a ? b ? "修改" : "删除" : "新增", stamp, head,
			...(!witness && proven ? { proven } : {}), ...(prior ? { prior } : {}),
			beforeNonce: randomUUID(), afterNonce: randomUUID() });
	}
	const invalid = new Set(await ownership.versions.conflicts(files.map((f) => ({ path: f.path, before: f.head, after: f.head }))));
	const eligible = files.filter((f) => !invalid.has(f.path));
	return eligible.length ? { after, files: eligible } : undefined;
}

/** 在工作区锁和工具栅栏内复核用户选中的文件。只发布版本索引，不写工作区。 */
export async function admitManualFiles(store: SnapshotStore, ownership: WorkspaceOwnership, restore: RestoreEngine,
	before: SnapshotManifest, after: SnapshotManifest, live: SnapshotManifest, files: readonly ManualFile[],
	mergeBases?: ReadonlyMap<string, string>, claimBudgetMs?: number): Promise<PathVersion[]> {
	const paths = files.map((f) => f.path), scope = new Set(paths);
	await ownership.assertOwned(paths);
	if (live.topologyFingerprint !== after.topologyFingerprint) throw new WriteConflict(paths);
	const conflicts = await restore.manifestConflicts(after, live, paths);
	if (conflicts.length) throw new WriteConflict(conflicts);
	await allCompleted([store.assertComplete(before.manifestId, paths), store.assertComplete(after.manifestId, paths)]);
	const [a, b] = await allCompleted([readScopedEntries(store, before, scope, true), readScopedEntries(store, after, scope, true)] as const);
	const digest = async (snapshot: SnapshotManifest, entries: Entries, path: string) => {
		const leaf = entries.get(path);
		if (!leaf) return "absent";
		if (leaf.entry.kind !== "file" || !leaf.entry.blobId) throw new WriteConflict([path]);
		return snapshot.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY ? leaf.entry.blobId
			: checksum(await store.readBlob(snapshot.manifestId, leaf.rootPath, leaf.entry.blobId, leaf.entry.relativePath));
	};
	const versions: PathVersion[] = [];
	for (const f of files) {
		checkOperation();
		if (f.proven) { versions.push(f.proven); continue; }
		const old = await digest(before, a, f.path), base = mergeBases?.get(f.path);
		if (base !== undefined && base !== old && !base.startsWith(old + ":")) throw new WriteConflict([f.path]);
		// 只衔接工具开始时记录的版本，且其摘要必须和轮前快照吻合，不从当前文件反推版本。
		const previous = base ?? f.prior;
		versions.push({ path: f.path, before: previous?.startsWith(old + ":") ? previous : `${old}:${f.beforeNonce}`,
			after: `${await digest(after, b, f.path)}:${f.afterNonce}` });
	}
	const transitions = versions.map((v, i) => ({ ...v, before: files[i]!.head }));
	const invalid = await ownership.versions.conflicts(transitions, true);
	if (invalid.length) throw new WriteConflict(invalid);
	await assertNoSymlinkParents(ownership.workspace, paths);
	for (const f of files) if (await fileStamp(ownership.workspace, f.path, f.status !== "删除") !== f.stamp) throw new WriteConflict([f.path]);
	await ownership.claim(claimBudgetMs === undefined ? undefined : Date.now() + claimBudgetMs);
	await ownership.versions.advance(transitions.filter((v) => v.before !== v.after));
	return versions;
}
