import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, statfs, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";

import { fsyncDirectory, fsyncStagedGitFile, writeBytesExclusive } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { inventory, MiB, OID, type RunGit } from "./git-object-analysis.ts";
import { verifier } from "./git-repack.ts";
import { publishTrees, treeObjectClosure } from "./path-snapshot.ts";
import { copyPrivateFile, logicalPath } from "./platform-fs.ts";
import { rootStoreId, SnapshotStore } from "./snapshot-store.ts";
import { directoryNames, recheckFile, regularFile } from "./storage-maintenance.ts";
import type { FilePlan } from "./file-history-plan.ts";
import { HistorySource } from "./file-history-source.ts";

export async function fileDigest(file: string) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest("hex");
}

/** 原样保留固定引用、旧证明、静止的空索引与只读临时包，不把它们计为迁移收益。 */
export async function preserveArtifacts(original: string, replacement: string, paths: string[], create: boolean) {
	for (const path of paths) {
		const from = join(original, path), to = join(replacement, path);
		const stat = await regularFile(from);
		if (path.endsWith(".index")) {
			if (stat.size > 4096n) throw new Error("抓取索引仍可能引用文件");
			const data = await readFile(from);
			if (data.length < 32 || data.toString("ascii", 0, 4) !== "DIRC" || data.readUInt32BE(4) !== 2 || data.readUInt32BE(8) ||
				!createHash("sha1").update(data.subarray(0, -20)).digest().equals(data.subarray(-20))) throw new Error("无法核验空抓取索引");
		}
		if (create) {
			if (!path.startsWith("roots/")) await mkdir(dirname(to), { recursive: true, mode: 0o700 });
			await copyPrivateFile(from, to);
			await utimes(to, Number(stat.atimeMs) / 1000, Number(stat.mtimeMs) / 1000);
			await fsyncStagedGitFile(to);
			await fsyncDirectory(dirname(to));
			await fsyncDirectory(dirname(dirname(to)));
		}
		const copy = await regularFile(to);
		if (copy.size !== stat.size || await fileDigest(from) !== await fileDigest(to)) throw new Error("保留文件不一致");
		await recheckFile(from, stat);
		await recheckFile(to, copy);
	}
}

/** Git 即使指定包的输出路径也会在活动对象库中创建临时文件。借读目录必须是独立的空库。 */
export async function packObjects(directory: string, objects: string, pack: string, ids: string[], git: RunGit) {
	if (/[\r\n]/.test(objects)) throw new Error("源库路径不可安全借读");
	const borrowed = await mkdtemp(join(dirname(directory), ".borrow-"));
	try {
		await mkdir(join(borrowed, "info"));
		await mkdir(join(borrowed, "pack"));
		await writeBytesExclusive(join(borrowed, "info", "alternates"), Buffer.from(logicalPath(objects) + "\n"), 0o600);
		return (await git(borrowed, ["pack-objects", "-q", "--delta-base-offset", join(pack, "pack")], ids.join("\n") + "\n")).trim();
	} finally { await rm(borrowed, { recursive: true, force: true }); }
}

export async function buildHistory(directory: string, plan: FilePlan, git: RunGit) {
	let raw = 0;
	for (const db of plan.databases.values()) for (const size of db.blobs.values()) raw += size;
	const disk = await statfs(dirname(directory), { bigint: true });
	if (disk.bavail * disk.bsize < BigInt(raw + 256 * MiB)) throw new Error("临时空间不足");
	await mkdir(directory, { mode: 0o700 });
	const write = (file: string, data: Buffer | string) => writeBytesExclusive(file, Buffer.from(data), 0o600);
	for (const name of ["manifests", "roots", "transactions"]) await mkdir(join(directory, name));
	for (const [key, db] of plan.databases) {
		const repo = join(directory, "roots", key, "git"), objects = join(repo, "objects"), pack = join(objects, "pack");
		await mkdir(pack, { recursive: true });
		await mkdir(join(objects, "info"));
		await mkdir(join(repo, "refs"));
		await write(join(repo, "HEAD"), "ref: refs/heads/main\n");
		await write(join(repo, "config"), "[core]\n\tbare = true\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n");
		const ids = [...db.blobs.keys(), ...db.originalTrees].sort();
		if (ids.length) {
			const hash = await packObjects(directory, db.objects, pack, ids, git);
			if (!OID.test(hash)) throw new Error("未生成独立内容包");
			for (const suffix of [".pack", ".idx"]) await fsyncStagedGitFile(join(pack, "pack-" + hash + suffix));
			await fsyncDirectory(pack);
		}
		await publishTrees(objects, db);
		await fsyncDirectory(repo);
		await fsyncDirectory(dirname(repo));
	}
	await fsyncDirectory(join(directory, "roots"));
	for (const [id, bytes] of plan.output) await write(join(directory, "manifests", id + ".json"), bytes);
	// 旧 leaf-cache 的命中只证明原对象库曾经拥有某个 blob，换库后必须使其失效。
	await write(join(directory, "gc.json"), JSON.stringify({ schemaVersion: 1, lastUsedAt: Date.now() }));
	await fsyncDirectory(directory);
	await fsyncDirectory(dirname(directory));
}

/** 核验独立包的每一个对象和落盘树，不从源库补齐差量基底。再用运行时从旧 ID 回读。 */
export async function verifyHistory(directory: string, plan: FilePlan, git: RunGit, empty: string) {
	const verify = verifier(git, empty, undefined, 1024);
	for (const [key, db] of plan.databases) {
		const objects = join(directory, "roots", key, "git", "objects");
		const closures = new Map<string, string>();
		for (const m of plan.targets.values()) for (const r of m.roots) {
			if (plan.operations.has(m.manifestId) || plan.inherited.has(m.manifestId)) continue;
			if (r.treeId && rootStoreId(r) === key) closures.set(r.treeId, r.objectClosure);
		}
		const { sources, info } = await inventory(objects, new Set(closures.keys()), git, 1024, (tree, entries) => {
			entries.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
			if (treeObjectClosure(tree, entries) !== closures.get(tree)) throw new Error("落盘树闭包不一致");
		});
		const packed = db.blobs.size + db.originalTrees.size;
		if (info.size !== packed + db.trees.size) throw new Error("对象数不符");
		for (const [id, size] of db.blobs) {
			const entry = info.get(id);
			if (entry?.type !== "blob" || entry.size !== size) throw new Error("文件版本缺失或长度不符");
		}
		const packs = sources.filter(item => item.kind === "pack");
		if (packs.length !== Number(packed > 0)) throw new Error("独立包数量异常");
		for (const { hash } of packs) {
			const ids = await verify(join(objects, "pack", "pack-" + hash), hash, false);
			if (ids.size !== packed || [...ids].some(id => !db.blobs.has(id) && !db.originalTrees.has(id))) {
				throw new Error("独立包对象集合不符");
			}
		}
	}
	const storeRoot = dirname(dirname(directory));
	const reader = new HistorySource(storeRoot, git);
	for (const [cp, expected] of plan.changes) {
		const { archiveOnly, changes } = await reader.changes(cp, plan.workspace);
		if (archiveOnly || checksum(canonicalJson(changes)) !== expected) throw new Error("检查点两端文件版本与迁移前不同");
	}
	const store = new SnapshotStore({ storeRoot });
	const files = join(directory, "manifests");
	if ((await directoryNames(files)).length !== plan.output.size) throw new Error("清单数变化");
	for (const [id, bytes] of plan.output) {
		if (!bytes.equals(await readFile(join(files, id + ".json")))) throw new Error("文件版本表已变化");
	}
	for (const [id, target] of plan.targets) {
		const manifest = await store.loadManifest(id);
		if (manifest.manifestId !== target.manifestId) throw new Error("历史 ID 回读失败");
		// 已有延迟创建可能还没有正文，只核验基线关系；已存在的实体对象在上面逐个验包。
		if (store.isOperation(manifest)) await store.assertComplete(id, store.isDeferred(manifest) ? [] : undefined);
	}
}
