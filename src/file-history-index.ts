import { assertManifest, canonicalJson, checksum } from "./encoding.ts";
import type { CheckTree } from "./git-object-analysis.ts";
import type { SnapshotManifest, SnapshotRoot } from "./model.ts";
import { projectTree, treeObjectClosure } from "./path-snapshot.ts";

export const FILE_VERSIONS = "pi-undo:file-versions-v1";
type Entry = Parameters<CheckTree>[1][number];
type Version = [string] | [string, number, string, number];

/** 作用域逐路径编码。单元素行表示这一端没有文件（目录由后代推导），未列出的路径没有证据。 */
export function encodeFileVersions(manifest: SnapshotManifest, byRoot: ReadonlyMap<string, readonly Entry[]>) {
	const { scopePaths = [], ...metadata } = manifest;
	const leaves = new Map<string, Entry>();
	for (const [root, entries] of byRoot) {
		for (const entry of entries) {
			const path = root === "." ? entry.relativePath : root + "/" + entry.relativePath;
			if (leaves.has(path)) throw new Error("文件版本重复");
			leaves.set(path, entry);
		}
	}
	const versions = scopePaths.map((path): Version => {
		const entry = leaves.get(path);
		if (!entry) return [path];
		leaves.delete(path);
		return [path, entry.mode, entry.objectId, entry.size];
	});
	if (leaves.size) throw new Error("文件版本超出检查点范围");
	return Buffer.from(canonicalJson({ format: FILE_VERSIONS, metadata, versions }));
}

/** 只允许最近的仓库根解释文件路径，根目录本身不是叶子。 */
export function fileOwner(roots: { has(key: string): boolean }, path: string) {
	if (roots.has(path)) throw new Error("文件范围包含仓库根");
	let split = path.lastIndexOf("/");
	while (split > 0 && !roots.has(path.slice(0, split))) split = path.lastIndexOf("/", split - 1);
	return split > 0 ? path.slice(0, split) : ".";
}

/** 文件对象库按根保存局部路径，操作日志和工具回执始终使用工作区路径。 */
export function localFileTrees<T extends { relativePath: string }>(roots: readonly { relativeRoot: string }[], leaves: readonly T[]) {
	if (roots.length === 1 && roots[0]?.relativeRoot === ".") return new Map([[".", leaves]]);
	const trees = new Map(roots.map(root => [root.relativeRoot, [] as T[]]));
	for (const leaf of leaves) {
		const root = fileOwner(trees, leaf.relativePath);
		trees.get(root)!.push(root === "." ? leaf : { ...leaf, relativePath: leaf.relativePath.slice(root.length + 1) });
	}
	return trees;
}

/** 多根各自保存对象。父库不能代替子库证明某路径缺失，也不能把仓库根解释为文件。 */
export function fileScopes(roots: readonly SnapshotRoot[], paths: readonly string[]) {
	const scopes = new Map(roots.map(root => [root.relativeRoot, [] as string[]]));
	for (const path of paths) {
		const owner = fileOwner(scopes, path);
		scopes.get(owner)!.push(owner === "." ? path : path.slice(owner.length + 1));
	}
	return scopes;
}

/** 版本表不是独立可信的缓存。重算每个根的路径树、长度闭包和范围，沿用原逻辑清单 ID。 */
export function decodeFileVersions(value: { metadata: SnapshotManifest; versions: Version[] }) {
	const { metadata, versions } = value;
	if (!Array.isArray(versions) || metadata.scopePaths !== undefined) throw new Error("文件版本表无效");
	const paths = versions.map(row => {
		if (!Array.isArray(row) || (row.length !== 1 && row.length !== 4)) throw new Error("文件版本行无效");
		return row[0];
	});
	const manifest = assertManifest({ ...metadata, ...(paths.length && { scopePaths: paths }) });
	if (!paths.length && manifest.coverage !== "paths:" + checksum("[]")) throw new Error("空文件范围无效");
	const scopes = fileScopes(manifest.roots, paths);
	const rows = new Map(versions.map(row => [row[0], row]));
	const index = new Map<SnapshotRoot, Map<string, Entry>>();
	for (const root of manifest.roots) {
		const local = scopes.get(root.relativeRoot)!;
		const coverage = local.length ? "paths:" + checksum(canonicalJson(local)) : "none";
		if (root.coverage !== coverage || root.ignoredPresentPaths.length || (local.length && root.state !== "active")) {
			throw new Error("文件版本与根范围不符");
		}
		if (root.state !== "active") continue;
		const entries = new Map<string, Entry>();
		for (const path of local) {
			const row = rows.get(root.relativeRoot === "." ? path : root.relativeRoot + "/" + path)!;
			if (row.length === 1) continue;
			const [, mode, objectId, size] = row;
			if (typeof objectId !== "string" || !Number.isSafeInteger(size) || size < 0) throw new Error("文件版本元数据无效");
			entries.set(path, { relativePath: path, mode, objectId, size });
		}
		const tree = projectTree([...entries.values()], local, true);
		if (!tree || tree.treeId !== root.treeId || treeObjectClosure(tree.treeId, tree.leaves) !== root.objectClosure) {
			throw new Error("文件版本与清单闭包不符");
		}
		index.set(root, entries);
	}
	return { value: manifest, index, stamps: undefined, operations: undefined };
}
