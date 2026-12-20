import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, cp, mkdtemp, readFile, rm, statfs, unlink } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";

import { fsyncDirectory, fsyncFile } from "../src/atomic-fs.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { inventory, LARGE_BLOB, loosePath, MiB, OID, packBase, stamp, type RunGit, type Source } from "../src/git-object-analysis.ts";
import { verifier } from "../src/git-repack.ts";
import { buildDelta, gitHelper, MAX_VERSIONS, supportsMany, unshared } from "../src/native-git-delta.ts";
import type { ManifestId } from "../src/model.ts";
import { treeObjectClosure } from "../src/path-snapshot.ts";
import { inactiveRootClosure, readPin, rootStoreId } from "../src/snapshot-store.ts";
import { directoryNames, regularFile } from "../src/storage-maintenance.ts";
import { fileDigest, packObjects } from "./file-history-store.ts";

interface Batch { objects: string; sources: Source[]; large: boolean }
const memory = 1024;

/** 原样保留静止的抓取现场。非空索引只能跟随整库，不能用作精简依据。 */
export async function checkArtifacts(directory: string, workspace: string, ids: Set<string>, carry: string[]) {
	const known = new Set(await directoryNames(join(directory, "roots")));
	for (const path of carry) {
		const file = join(directory, path);
		if (path.startsWith("pins/")) {
			const id = path.slice(5, -5) as ManifestId;
			if (!ids.has(id) || !await readPin(file, id)) throw new Error("固定引用无法核验");
		} else if (path.startsWith("transactions/")) {
			if ((await regularFile(file)).size > 32n * 1024n ** 2n) throw new Error("抓取记录过大");
			const data = await readFile(file);
			if (path.endsWith(".index")) {
				if (!known.has(basename(path, ".index")) || data.length < 32 || data.toString("ascii", 0, 4) !== "DIRC" ||
					data.readUInt32BE(4) !== 2 || !createHash("sha1").update(data.subarray(0, -20)).digest().equals(data.subarray(-20))) {
					throw new Error("抓取索引不属于当前库或校验失败");
				}
			} else {
				const value = JSON.parse(data.toString("utf8"));
				if (value.schemaVersion !== 1 || value.workspaceRoot !== workspace || !Array.isArray(value.paths) ||
					!value.paths.every((p: unknown) => typeof p === "string" && p && !p.startsWith("/") && !p.split("/").includes(".."))) {
					throw new Error("无法核验基线检查记录");
				}
			}
		}
	}
}

/** 不从未配对的清单推断变化。只核对根树闭包；清单、忽略证明和原有包都必须逐字节保留。 */
async function roots(directory: string, workspace: string) {
	const roots = new Map<string, Map<string, string>>();
	for (const file of await directoryNames(join(directory, "manifests"))) {
		if (!/^[a-f0-9]{64}\.json$/.test(file)) throw new Error("未知清单");
		const raw = JSON.parse(await readFile(join(directory, "manifests", file), "utf8"));
		const m = raw.format === "pi-undo:compact-v1" ? raw.manifest : raw;
		if (m.manifestId + ".json" !== file || m.workspaceIdentity !== workspace || !Array.isArray(m.roots) || !m.roots.length) {
			throw new Error("无损重打包只接受原始快照清单");
		}
		for (const r of m.roots) {
			if (r.state === "uninitialized" && !r.treeId && r.relativeRoot !== "." && r.objectClosure === inactiveRootClosure(r)) continue;
			if (r.state !== "active" || !OID.test(r.treeId) || !/^[a-f0-9]{64}$/.test(r.objectClosure)) throw new Error("根树不可核验");
			const key = rootStoreId(r), trees = roots.get(key) ?? new Map<string, string>();
			if ((trees.get(r.treeId) ?? r.objectClosure) !== r.objectClosure) throw new Error("原始树闭包冲突");
			trees.set(r.treeId, r.objectClosure);
			roots.set(key, trees);
		}
	}
	if (!roots.size || (await directoryNames(join(directory, "roots"))).some(key => key !== ".DS_Store" && !roots.has(key))) {
		throw new Error("存在未归属的 Git 根");
	}
	return roots;
}

/** 不拆旧包、不触碰共享源。大文件仅按大小试配，不要求来自同一路径，单层差量也必须独立验包。 */
async function batches(directory: string, workspace: string, git: RunGit, helper: string | undefined, many: boolean) {
	const plans: Batch[] = [];
	for (const [key, trees] of await roots(directory, workspace)) {
		const objects = join(directory, "roots", key, "git", "objects");
		const { sources, info } = await inventory(objects, new Set(trees.keys()), git, memory, (tree, entries) => {
			entries.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
			if (treeObjectClosure(tree, entries) !== trees.get(tree)) throw new Error("原始树闭包不一致");
		});
		const packed = new Set(sources.filter(s => s.kind === "pack").flatMap(s => s.ids));
		const candidates = await unshared(helper, objects, sources.filter(s => s.kind === "loose" && !packed.has(s.hash)));
		const size = (s: Source) => info.get(s.hash)!.size;
		candidates.sort((a, b) => size(a) - size(b) || (a.hash < b.hash ? -1 : 1));
		let group: Source[] = [], raw = 0;
		const flush = () => {
			if (group.length > 1 && group.reduce((n, s) => n + s.bytes, 0) >= 64 * 1024) {
				plans.push({ objects, sources: group, large: size(group[0]!) >= LARGE_BLOB });
			}
			group = []; raw = 0;
		};
		for (const source of candidates) {
			const bytes = size(source), large = bytes >= LARGE_BLOB;
			if (large && (!helper || bytes > 256 * MiB || info.get(source.hash)!.type !== "blob")) continue;
			if (group.length && (large ? size(group[0]!) < LARGE_BLOB || bytes > size(group[0]!) * 1.1 ||
				group.length >= (many ? MAX_VERSIONS : 2) : group.length >= 8192 || raw + bytes > 256 * MiB)) flush();
			group.push(source);
			raw += bytes;
		}
		flush();
	}
	return plans;
}

async function clone(original: string, target: string) {
	if (process.platform === "darwin") {
		// Node 的 COPYFILE_FICLONE 在部分 macOS 版本会静默退回完整复制。不能因此打散已有的 APFS 共享。
		await promisify(execFile)("python3", ["-I", "-c", `
import ctypes, os, sys
lib = ctypes.CDLL(None, use_errno=True)
a, b = map(os.fsencode, sys.argv[1:])
if lib.clonefile(a, b, 1):
    raise OSError(ctypes.get_errno(), 'clonefile')
`, original, target]);
	} else {
		await cp(original, target, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE });
	}
}

export async function buildLossless(original: string, target: string, workspace: string, git: RunGit, scratch: string) {
	const helper = await gitHelper(scratch);
	if (process.platform === "darwin" && (await statfs(original)).type === 0x1a && !helper) {
		throw new Error("APFS 缺少原生助手，不能确认独占对象");
	}
	const plans = await batches(original, workspace, git, helper, !!helper && await supportsMany(helper, scratch));
	const verify = verifier(git, join(scratch, "objects"), helper, memory);
	let cloned = false;
	for (const { objects, sources, large } of plans) {
		const free = await statfs(scratch, { bigint: true });
		if (free.bavail * free.bsize < BigInt((large ? 3072 : 512) * MiB)) throw new Error("重打包临时空间不足");
		const stage = await mkdtemp(join(scratch, "batch-"));
		try {
			const ids = sources.map(s => s.hash);
			const hash = large ? await buildDelta(helper!, stage, objects, sources, memory)
				: await packObjects(stage, objects, stage, ids, git);
			if (!OID.test(hash)) throw new Error("重打包结果无效");
			const base = join(stage, "pack-" + hash);
			const pack = await regularFile(base + ".pack"), idx = await regularFile(base + ".idx");
			const before = sources.reduce((n, s) => n + s.bytes, 0);
			if (before - Number(pack.size + idx.size) < 16384) continue;
			const covered = await verify(base, hash, large);
			if (covered.size !== ids.length || ids.some(id => !covered.has(id))) throw new Error("重打包前后对象不一致");
			if (!cloned) { await clone(original, target); cloned = true; }
			const copy = join(target, relative(original, objects)), out = packBase(copy, hash);
			for (const ext of [".pack", ".idx"]) {
				await copyFile(base + ext, out + ext, constants.COPYFILE_EXCL);
				await fsyncFile(out + ext);
			}
			await fsyncDirectory(dirname(out));
			// 只在未发布的隔离副本中移除已验包的松散表示；原件保留到 finalize。
			const files = ids.map(id => loosePath(copy, id));
			for (const file of files) await unlink(file);
			const dirs = [...new Set(files.map(file => dirname(file)))];
			for (let i = 0; i < dirs.length; i += 16) {
				const done = await Promise.allSettled(dirs.slice(i, i + 16).map(fsyncDirectory));
				for (const result of done) if (result.status === "rejected") throw result.reason;
			}
		} finally { await rm(stage, { recursive: true, force: true }); }
	}
	if (!cloned) throw new Error("无损重打包没有净收益");
	await fsyncDirectory(target);
	await fsyncDirectory(dirname(target));
}

/** 每次从两份实际目录重新证明：唯一差异是同根松散对象与独立包之间的一一替换。 */
export async function verifyLossless(original: string, target: string, before: string[], after: string[], git: RunGit, scratch: string) {
	const old = new Set(before), current = new Set(after), removed = new Set<string>();
	const helper = await gitHelper(scratch), verify = verifier(git, join(scratch, "objects"), helper, memory);
	const added = after.filter(file => !old.has(file));
	let objects = 0, allocatedBefore = 0, allocatedAfter = 0;
	for (const path of added) {
		const match = /^(roots\/[a-f0-9]{64}\/git\/objects)\/pack\/pack-([a-f0-9]{40})\.(pack|idx)$/.exec(path);
		if (!match) throw new Error("无损迁移出现额外文件");
		allocatedAfter += Number((await regularFile(join(target, path))).blocks * 512n);
		const [, db, hash, ext] = match;
		const other = packBase(db!, hash!) + (ext === "idx" ? ".pack" : ".idx");
		if (old.has(other) || !current.has(other)) throw new Error("新增包或索引不完整");
		if (ext === "idx") continue;
		const ids = await verify(packBase(join(target, db!), hash!), hash!, false);
		const sources: Source[] = [];
		for (const id of ids) {
			const path = loosePath(db!, id);
			if (!old.has(path) || current.has(path) || removed.has(path)) throw new Error("新增包与原库对象不匹配");
			removed.add(path);
			const s = await regularFile(join(original, path));
			allocatedBefore += Number(s.blocks * 512n);
			sources.push({ kind: "loose", hash: id, ids: [id], bytes: Number(s.size), stamps: [stamp(s)], offsets: [] });
		}
		if ((await unshared(helper, join(original, db!), sources)).length !== ids.size) throw new Error("原对象不再独占，保留原库");
		objects += ids.size;
	}
	for (const path of before) {
		if (removed.has(path)) continue;
		const a = join(original, path), b = join(target, path);
		if (!current.has(path) || (await regularFile(a)).mode !== (await regularFile(b)).mode ||
			await fileDigest(a) !== await fileDigest(b)) {
			throw new Error("无损迁移改变了原始文件");
		}
	}
	if (!objects || allocatedAfter >= allocatedBefore) throw new Error("无损重打包没有分配空间收益");
	return { binding: checksum(canonicalJson(added)), objects, packs: added.length / 2, allocatedBefore, allocatedAfter };
}
