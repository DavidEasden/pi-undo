import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

import { AfterManifestIndex } from "./after-manifest-index.ts";
import { canonicalJson, checksum, coversPaths, standaloneRootChanges } from "./encoding.ts";
import { OID, type RunGit } from "./git-object-analysis.ts";
import { InspectionProofCache } from "./manifest-storage.ts";
import type { CheckpointRecord, SnapshotManifest, SnapshotRoot } from "./model.ts";
import { relativeSafePath, sortedPathIsCovered, sortedStartsWith } from "./path-safety.ts";
import { treeObjectClosure } from "./path-snapshot.ts";
import { checkpointFromEntry, isCheckpointChainTrusted, type SessionEntry } from "./session-state.ts";
import { captureCoverage, parseTreeEntries, rootStoreId, SnapshotStore } from "./snapshot-store.ts";
import { checkDirectory } from "./storage-maintenance.ts";

/** 只读实验：只认原会话签发的检查点，不从当前工作区补写缺失版本。 */
export class Unresolved extends Error {}

export async function* checkpoints(file: string) {
	const entries = new Map<string, SessionEntry>(), positions = new Map<string, number>();
	const stream = createReadStream(file, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	let header: { cwd: string; digest: string } | undefined;
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			const row = JSON.parse(line);
			const { id, parentId, type, customType, timestamp, cwd } = row;
			if (type === "session") {
				if (header || entries.size || ![id, timestamp, cwd].every(v => typeof v === "string")) throw new Error("会话头无效");
				header = { cwd, digest: checksum(canonicalJson({ id, timestamp, cwd })) };
				continue;
			}
			if (typeof id !== "string") continue;
			if (entries.has(id)) throw new Error("会话记录 ID 重复");
			// 父链只保留角色、轮次起点和手动屏障，不将提示词、正文或附件写入原型。
			const stub = { id, parentId, type, customType, message: { role: row.message?.role },
				data: customType === "pi-undo:barrier" || customType === "pi-undo:start" ? row.data : undefined };
			positions.set(id, entries.size);
			entries.set(id, stub);
			if (type !== "custom" || customType !== "pi-undo:checkpoint") continue;
			const cp = checkpointFromEntry(row, row.data?.sessionIdentity);
			if (!header || cp.sessionIdentity.headerChecksum !== header.digest || resolve(cp.sessionIdentity.path) !== file) {
				yield { cp, reason: "foreign" } as const;
				continue;
			}
			const start = entries.get(cp.startEntryId)?.data as { beforeManifestId?: string } | undefined;
			let trusted = isCheckpointChainTrusted(cp, id, positions, entries) &&
				(!start?.beforeManifestId || start.beforeManifestId === cp.beforeManifestId);
			let ancestor = cp.endLeafId;
			while (trusted && ancestor !== cp.userEntryId) {
				const parent = entries.get(ancestor)?.parentId;
				if (!parent || !(positions.get(parent)! < positions.get(ancestor)!)) trusted = false;
				else ancestor = parent;
			}
			yield { cp, cwd: header.cwd, reason: trusted ? undefined : "chain" } as const;
		}
	} finally { lines.close(); stream.destroy(); }
}

interface BlobVersion { mode: number; id: string; size: number }
const directory = { mode: 0o040000, id: null, size: 0 } as const;
type Version = BlobVersion | typeof directory;
export interface Change { path: string; before: Version | null; after: Version | null; review?: true }
interface Tree {
	closure: string;
	paths: string[];
	leaves: Map<string, BlobVersion>;
}

export class HistorySource extends SnapshotStore {
	private readonly proofs = new InspectionProofCache();
	private readonly cache = new Map<string, Tree>();
	private cachedLeaves = 0;
	private readonly afterIndex: AfterManifestIndex;

	constructor(root: string, private readonly run: RunGit,
		private readonly exportVersion?: (id: string, read: () => Promise<Uint8Array>) => Promise<string>) {
		super({ storeRoot: root });
		this.afterIndex = new AfterManifestIndex(root, this);
	}

	private async tree(objects: string, root: SnapshotRoot) {
		if (!root.treeId || !OID.test(root.treeId)) throw new Error("根树标识无效");
		const key = objects + ":" + root.treeId;
		let tree = this.cache.get(key);
		if (!tree) {
			await checkDirectory(objects);
			const output = await this.run(objects, ["ls-tree", "-rlz", "--full-tree", root.treeId!]);
			const entries = parseTreeEntries(Buffer.from(output));
			const leaves = new Map<string, BlobVersion>();
			for (const { mode, objectId: id, size, relativePath } of entries) {
				if (![0o100644, 0o100755, 0o120000].includes(mode) || leaves.has(relativePath)) throw new Error("根树包含异常文件");
				leaves.set(relativePath, { mode, id, size });
			}
			tree = { closure: treeObjectClosure(root.treeId!, entries), leaves, paths: [...leaves.keys()] };
			this.cache.set(key, tree);
			this.cachedLeaves += leaves.size;
			while (this.cachedLeaves > 120_000 || this.cache.size > 256) {
				const oldest = this.cache.keys().next().value!;
				this.cachedLeaves -= this.cache.get(oldest)!.leaves.size;
				this.cache.delete(oldest);
			}
		}
		if (tree.closure !== root.objectClosure) throw new Error("历史文件树与清单不符");
		return tree;
	}

	private async side(manifest: SnapshotManifest, paths: string[], boundaries: readonly string[], sources: Map<string, string>) {
		if (!coversPaths(manifest, paths) && manifest.coverage !== captureCoverage(manifest.workspaceIdentity, paths)) {
			throw new Unresolved("coverage");
		}
		const roots = new Map(manifest.roots.map(r => [r.relativeRoot, r]));
		const rootPaths = [...roots.keys()];
		const groups = new Map<SnapshotRoot, string[]>();
		const result = new Map<string, Version>();
		let protectedDirectory = false;
		for (const path of paths) {
			relativeSafePath("/", path);
			if (path.split("/").some(p => p.toLowerCase() === ".git")) throw new Unresolved("boundary");
			if (roots.has(path)) {
				if (!boundaries.includes(path)) throw new Unresolved("boundary");
				result.set(path, directory);
				continue;
			}
			// 两端分别按最深根解析，不能把不可用的子根当作父库里的缺失文件。
			const root = roots.get(findOwner(roots, path));
			if (!root || root.state !== "active" || !root.treeId || root.coverage === "none") throw new Unresolved("boundary");
			const group = groups.get(root) ?? [];
			group.push(path);
			groups.set(root, group);
		}
		for (const [root, group] of groups) {
			const [objects] = await this.objectDirectories(this.storeDirectory(manifest), [rootStoreId(root)]);
			const indexed = this.operationEntries(manifest, root);
			const tree = indexed ? { paths: [...indexed.keys()], leaves: new Map([...indexed].map(([path, e]) =>
				[path, { id: e.objectId, mode: e.mode, size: e.size }])) } : await this.tree(objects, root);
			const directories = new Set<string>();
			const prefix = root.relativeRoot === "." ? "" : root.relativeRoot + "/";
			for (const path of group) {
				const local = path.slice(prefix.length);
				if (sortedPathIsCovered(root.ignoredPresentPaths, local)) throw new Unresolved("ignored");
				const ignoredChild = sortedStartsWith(root.ignoredPresentPaths, local + "/");
				const nested = sortedStartsWith(rootPaths, path + "/");
				if (nested && !sortedStartsWith(boundaries, path + "/")) throw new Unresolved("boundary");
				const leaf = tree.leaves.get(local);
				if (leaf) {
					if (ignoredChild || nested) throw new Unresolved("boundary");
					result.set(path, leaf);
					// 采样需要可独立打包的实体；迁移只比对版本和路径，不把逻辑版本写回原库。
					if (this.exportVersion && this.isDeferred(manifest) &&
						await this.run(objects, ["cat-file", "--batch-check"], leaf.id + "\n") === leaf.id + " missing\n") {
						throw new Unresolved("deferred");
					}
					sources.set(leaf.id, this.exportVersion && this.needsReplay(manifest, path)
						? await this.exportVersion(leaf.id, () => this.readBlob(manifest.manifestId, root.relativeRoot, leaf.id, local))
						: objects);
				} else if (ignoredChild || nested || sortedStartsWith(tree.paths, local + "/")) {
					// 有受保护后代的目录只用于留存可见版本，不能据此删除整棵子树。
					protectedDirectory ||= ignoredChild;
					result.set(path, directory);
					directories.add(local);
				}
			}
			// 旧记录会同时列出目录与叶子。目录本身只需类型，绝不能借此推断对未列出的后代有恢复权。
			if (directories.size) for (const local of tree.paths) {
				if (result.has(prefix + local)) continue;
				for (let i = local.lastIndexOf("/"); i > 0; i = local.lastIndexOf("/", i - 1)) {
					if (directories.has(local.slice(0, i))) throw new Unresolved("directory");
				}
			}
		}
		return { result, protectedDirectory };
	}

	async changes(cp: CheckpointRecord, cwd: string) {
		const review = new Set(cp.review?.map(f => f.path));
		const paths = [...cp.changedPaths, ...review].sort();
		const afterId = cp.beforeManifestId === cp.afterManifestId ? await this.afterIndex.load(cp) : cp.afterManifestId;
		if (!afterId) throw new Unresolved("pending");
		const left = await this.inspectManifest(cp.beforeManifestId, this.proofs);
		const right = await this.inspectManifest(afterId, this.proofs);
		if (left.workspaceIdentity !== cwd || right.workspaceIdentity !== cwd) throw new Unresolved("topology");
		const boundaries = left.topologyFingerprint === right.topologyFingerprint ? [] : standaloneRootChanges(left, right);
		if (!boundaries) throw new Unresolved("topology");
		const sources = new Map<string, string>();
		const before = await this.side(left, paths, boundaries, sources);
		const after = await this.side(right, paths, boundaries, sources);
		// 文件版本可独立读出不等于可以恢复仓库拓扑；也不能接管受忽略规则保护的目录。
		const archiveOnly = boundaries.length ? "topology" : before.protectedDirectory || after.protectedDirectory ? "ignored" : undefined;
		const changes: Change[] = [];
		for (const path of paths) {
			const a = before.result.get(path), b = after.result.get(path);
			if (!a && !b) throw new Unresolved("absent");
			if (a?.id === b?.id && a?.mode === b?.mode) continue;
			changes.push({ path, before: a ?? null, after: b ?? null, ...(review.has(path) && { review: true as const }) });
		}
		return { changes, sources, afterId, archiveOnly };
	}
}

function findOwner(roots: Map<string, SnapshotRoot>, path: string) {
	for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
		const parent = path.slice(0, i);
		if (roots.has(parent)) return parent;
	}
	return ".";
}
