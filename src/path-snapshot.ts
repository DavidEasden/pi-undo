import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

import { fsyncDirectory, fsyncFile, writeContentAddressed } from "./atomic-fs.ts";
import { assertManifest, canonicalJson, checksum, ignoredPresentClosure } from "./encoding.ts";
import { loosePath, type CheckTree } from "./git-object-analysis.ts";
import type { SnapshotManifest, SnapshotRoot } from "./model.ts";
import { checkOperation } from "./operation-context.ts";
import { sortedPathIsCovered, sortedPathOverlaps, sortedStartsWith } from "./path-safety.ts";
import { checkDirectory, regularFile } from "./storage-maintenance.ts";

type Entry = Parameters<CheckTree>[1][number];

// 完整树中还要保留的小文件不计作变动路径；路径清单本身仍限量且受维护内存预算约束。
export const MAX_PROJECTION_PATHS = 32_768;

export function treeObjectClosure(treeId: string, entries: readonly Entry[]): string {
	// 与 canonicalJson 的键序严格一致。分批编码，避免为大库的每棵树同时构造对象副本和整段 JSON。
	const digest = createHash("sha256").update('{"entries":[');
	const batch: string[] = [];
	for (let i = 0; i < entries.length; i++) {
		const { mode, objectId, relativePath, size } = entries[i]!;
		if (i) batch.push(",");
		batch.push(JSON.stringify({ mode, objectId, relativePath, size }));
		if (batch.length >= 1024) {
			digest.update(batch.join(""));
			batch.length = 0;
		}
	}
	return digest.update(batch.join("")).update('],"treeId":' + JSON.stringify(treeId) + "}").digest("hex");
}

/** 只从已验证的树条目构造 Git 树，预演和发布使用相同的字节。目录按带尾斜杠的文件名字节排序。 */
export function projectTree(entries: readonly Entry[], scope: readonly string[], preserveDirectories = false) {
	const selected = new Set(scope);
	const leaves = entries.filter(e => selected.has(e.relativePath));
	const paths = entries.map(e => e.relativePath);
	const found = new Set(leaves.map(e => e.relativePath));
	// 旧检查点可以列出目录，但必须保留其全部叶子；文件挡住子路径时仍不能证明该子路径缺失。
	const conflicts = preserveDirectories ? paths.filter(p => !selected.has(p)) : paths;
	if (scope.some(p => !found.has(p) && (sortedPathIsCovered(paths, p) || sortedStartsWith(conflicts, p + "/")))) return;
	type Child = { name: string; key: Buffer; mode: number; oid: string };
	const dirs = new Map<string, Child[]>([["", []]]);
	function add(dir: string, name: string, mode: number, oid: string) {
		const children = dirs.get(dir) ?? [];
		children.push({ name, key: Buffer.from(name + (mode === 0o40000 ? "/" : "")), mode, oid });
		dirs.set(dir, children);
	}
	for (const e of leaves) {
		if (![0o100644, 0o100755, 0o120000].includes(e.mode) || !/^[a-f0-9]{40}$/.test(e.objectId)) return;
		const parts = e.relativePath.split("/");
		const name = parts.pop()!;
		let dir = "";
		for (const part of parts) {
			dir = dir ? dir + "/" + part : part;
			if (!dirs.has(dir)) dirs.set(dir, []);
		}
		add(dir, name, e.mode, e.objectId);
	}
	const trees = new Map<string, Buffer>();
	let treeId = "";
	for (const [dir, children] of [...dirs].reverse()) {
		children.sort((a, b) => a.key.compare(b.key));
		const body = Buffer.concat(children.flatMap(c => [Buffer.from(c.mode.toString(8) + " " + c.name + "\0"), Buffer.from(c.oid, "hex")]));
		const bytes = Buffer.concat([Buffer.from("tree " + body.length + "\0"), body]);
		treeId = createHash("sha1").update(bytes).digest("hex");
		trees.set(treeId, bytes);
		const i = dir.lastIndexOf("/");
		if (dir) add(dir.slice(0, Math.max(i, 0)), dir.slice(i + 1), 0o40000, treeId);
	}
	return { treeId, trees, leaves };
}

export type Projection = NonNullable<ReturnType<typeof projectTree>>;

export interface PathRoot {
	readonly root: SnapshotRoot;
	readonly scope: string[];
}

export function projectRoot(root: SnapshotRoot, scope: string[], tree: Projection): PathRoot {
	if (root.state !== "active" || scope.some(p => sortedPathOverlaps(root.ignoredPresentPaths, p))) {
		throw new Error("完整快照无法按文件范围投影");
	}
	const proof = { coverage: scope.length ? "paths:" + checksum(canonicalJson(scope)) : "none",
		ignorePolicy: "git-check-ignore-v1", ignoredPresentPaths: [] };
	return { scope, root: { ...root, ...proof, treeId: tree.treeId, ignoreClosure: ignoredPresentClosure(proof),
		objectClosure: treeObjectClosure(tree.treeId, tree.leaves) } };
}

/** 根覆盖使用根内路径；对外仍以原拓扑和工作区路径构造同一份清单。 */
export function pathManifest(source: SnapshotManifest, parts: ReadonlyMap<string, PathRoot>) {
	if (source.coverage !== "complete" || parts.size !== source.roots.length) throw new Error("精简清单根不完整");
	const scope: string[] = [];
	const roots = source.roots.map(({ relativeRoot }) => {
		const part = parts.get(relativeRoot);
		if (!part) throw new Error("缺少精简根");
		for (const path of part.scope) scope.push(relativeRoot === "." ? path : relativeRoot + "/" + path);
		return part.root;
	});
	if (scope.length > MAX_PROJECTION_PATHS) throw new Error("精简路径过多");
	scope.sort();
	const content = { schemaVersion: source.schemaVersion, workspaceIdentity: source.workspaceIdentity,
		topologyFingerprint: source.topologyFingerprint, createdAt: source.createdAt, roots,
		coverage: "paths:" + checksum(canonicalJson(scope)), ...(scope.length && { scopePaths: scope }), slimSourceId: source.manifestId };
	return assertManifest({ ...content, manifestId: checksum(canonicalJson(content)) });
}

export async function publishTrees(objects: string, tree: Pick<Projection, "trees">, existing?: ReadonlySet<string>) {
	await checkDirectory(objects);
	for (const [id, raw] of tree.trees) {
		checkOperation();
		if (existing?.has(id)) continue;
		const file = loosePath(objects, id), shard = dirname(file);
		await mkdir(shard).catch(e => { if (e.code !== "EEXIST") throw e; });
		await checkDirectory(shard);
		const old = await regularFile(file).catch(e => { if (e.code !== "ENOENT") throw e; });
		if (old) {
			if (old.size > BigInt(raw.length * 2 + 1024) ||
				!inflateSync(await readFile(file), { maxOutputLength: raw.length }).equals(raw)) throw new Error("已有树对象不一致");
			await fsyncFile(file);
			await fsyncDirectory(shard);
		} else {
			// Windows 的只读属性会阻止下次复用时打开写句柄进行刷盘。
			await writeContentAddressed(file, deflateSync(raw, { level: 1 }), process.platform === "win32" ? 0o600 : 0o444);
		}
	}
	await fsyncDirectory(objects);
}
