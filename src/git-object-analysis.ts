import { createHash, hash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

import { checkOperation } from "./operation-context.ts";
import { managedSlot } from "./object-pool.ts";
import { directoryNames, regularFile } from "./storage-maintenance.ts";

export const MiB = 1024 ** 2;
export { LARGE_BLOB } from "./file-stream.ts";
const EMPTY_TREE = hash("sha1", "tree 0\0");
export const OID = /^[a-f0-9]{40}$/;
const PACK = /^pack-([a-f0-9]{40})\.(pack|idx|rev)$/;

export interface Source {
	readonly kind: "loose" | "pack";
	readonly hash: string;
	readonly stamps: string[];
	readonly bytes: number;
	readonly ids: string[];
	readonly offsets: number[];
}

export interface ObjectInfo {
	readonly id: string;
	readonly type: "tree" | "blob";
	readonly size: number;
	readonly delta: boolean;
	readonly base?: string;
	path?: string;
	precompressed?: boolean;
}

export type CheckTree = (tree: string, entries: { mode: number; objectId: string; size: number; relativePath: string }[], subtrees: string[]) => void;
export type RunGit = (objects: string, args: string[], stdin?: string) => Promise<string>;

export class SkipRepack extends Error {}

export function stamp(s: Awaited<ReturnType<typeof regularFile>>) {
	if (s.nlink !== 1n) throw new SkipRepack("对象有多个硬链接");
	return [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size].join(":");
}

export function loosePath(objects: string, id: string) {
	if (!OID.test(id)) throw new Error("无效 Git 对象名");
	return join(objects, id.slice(0, 2), id.slice(2));
}

export function packBase(objects: string, hash: string) {
	if (!OID.test(hash)) throw new Error("无效 Git 包名");
	return join(objects, "pack", "pack-" + hash);
}

// 拒绝未知索引布局和过大的索引，不根据未核验的 fan-out 数字分配内存。
export async function packIndex(base: string, hash: string, limit: number) {
	const stat = await regularFile(base + ".idx");
	if (stat.size > BigInt(1072 + 36 * limit)) throw new SkipRepack("索引超过预算");
	const buf = await readFile(base + ".idx");
	if (buf.length < 1072 || buf.readUInt32BE(0) !== 0xff744f63 || buf.readUInt32BE(4) !== 2 ||
		!createHash("sha1").update(buf.subarray(0, -20)).digest().equals(buf.subarray(-20)) ||
		buf.subarray(-40, -20).toString("hex") !== hash) throw new Error("Git 包索引校验失败");
	const count = buf.readUInt32BE(1028);
	if (!count || count > limit || buf.length < 1072 + 28 * count) throw new SkipRepack("Git 包对象数超过预算");
	const ids: string[] = [], offsets: number[] = [];
	let large = 0, fan = 0;
	for (let i = 0; i < count; i++) {
		const p = 1032 + 20 * i;
		while (fan < buf[p]!) {
			if (buf.readUInt32BE(8 + 4 * fan++) !== i) throw new Error("Git 包索引分桶不匹配");
		}
		const id = buf.toString("hex", p, p + 20);
		if (i && id <= ids[i - 1]!) throw new Error("Git 包索引顺序异常");
		ids.push(id);
		let pos = buf.readUInt32BE(1032 + count * 24 + 4 * i);
		if (pos >= 0x80000000) {
			const at = 1032 + count * 28 + (pos - 0x80000000) * 8;
			if (at + 8 > buf.length - 40) throw new Error("Git 包长偏移越界");
			pos = Number(buf.readBigUInt64BE(at));
			large++;
		}
		if (!Number.isSafeInteger(pos) || pos < 12) throw new Error("Git 包偏移无效");
		offsets.push(pos);
	}
	while (fan < 256) if (buf.readUInt32BE(8 + 4 * fan++) !== count) throw new Error("Git 包索引尾部异常");
	if (buf.length !== 1072 + 28 * count + 8 * large || new Set(offsets).size !== count ||
		!offsets.includes(12)) throw new Error("Git 包索引长度或偏移异常");
	return { ids, offsets };
}

export async function checkPack(base: string, hash: string, count: number) {
	const path = base + ".pack";
	const stat = await regularFile(path);
	const file = await open(path, "r");
	try {
		const header = Buffer.alloc(12), tail = Buffer.alloc(20);
		const end = Number(stat.size) - 20;
		if (end < 13 || (await file.read(header, 0, 12, 0)).bytesRead !== 12 || header.toString("ascii", 0, 4) !== "PACK" ||
			header.readUInt32BE(4) !== 2 || header.readUInt32BE(8) !== count ||
			(await file.read(tail, 0, 20, end)).bytesRead !== 20 || tail.toString("hex") !== hash) throw new Error("Git 包头尾无效");
		const h = createHash("sha1");
		const buf = Buffer.allocUnsafe(MiB);
		for (let pos = 0; pos < end;) {
			checkOperation();
			const { bytesRead } = await file.read(buf, 0, Math.min(buf.length, end - pos), pos);
			if (!bytesRead) throw new Error("Git 包被截断");
			h.update(buf.subarray(0, bytesRead));
			pos += bytesRead;
		}
		if (!h.digest().equals(tail)) throw new Error("Git 包摘要不匹配");
	} finally { await file.close(); }
}

export function useful(before: number, after: number) {
	const delta = before - after;
	return delta >= 8 * MiB && (delta * 20 >= before || delta >= 64 * MiB);
}

/** 只接受标准独立 ODB。额外索引、保留标志、外部引用和未知布局都不能按普通包淘汰。 */
export async function inventory(objects: string, trees: Set<string>, git: RunGit, memory: number, checkTree?: CheckTree) {
	const limit = Math.min(300_000, memory * 320);
	const sources: Source[] = [];
	const ids = new Set<string>();
	let shared = 0, sharedBytes = 0;
	const shards = await directoryNames(objects);
	if (!shards.includes("pack")) throw new Error("Git 包目录缺失");
	for (const shard of shards) {
		checkOperation();
		if (shard === "info") {
			if ((await directoryNames(join(objects, shard))).length) throw new SkipRepack("存在辅助索引或外部引用");
			continue;
		}
		if (shard === "pack") continue;
		if (!/^[a-f0-9]{2}$/.test(shard)) throw new SkipRepack("未知对象目录");
		for (const name of await directoryNames(join(objects, shard))) {
			checkOperation();
			if (/^tmp_obj_[a-zA-Z0-9]{6}$/.test(name)) continue;
			const hash = shard + name;
			if (!OID.test(hash)) throw new SkipRepack("不支持的对象格式");
			if (ids.size >= limit) throw new SkipRepack("对象数超过预算");
			const s = await regularFile(loosePath(objects, hash));
			// Git 在内存中内置空树，cat-file 即使遇到损坏的松散副本也可能返回成功。
			if (hash === EMPTY_TREE) {
				if (s.size > 1024n) throw new Error("松散空树长度无效");
				try {
					const bytes = await readFile(loosePath(objects, hash));
					const raw = inflateSync(bytes, { maxOutputLength: 7 });
					if (!raw.equals(Buffer.from("tree 0\0"))) throw new Error();
				} catch { throw new Error("松散空树校验失败"); }
			}
			// 共享对象仍参与可达性和内容验证，但不能按独占文件计算重打包收益。
			if (s.nlink !== 1n && await managedSlot(loosePath(objects, hash), s)) {
				shared++;
				sharedBytes += Number(s.size);
			} else {
				sources.push({ kind: "loose", hash, ids: [hash], stamps: [stamp(s)], bytes: Number(s.size), offsets: [] });
			}
			ids.add(hash);
		}
	}
	const packs = new Set(await directoryNames(join(objects, "pack")));
	let count = ids.size;
	for (const name of packs) {
		checkOperation();
		if (/^tmp_pack_[a-zA-Z0-9]{6}$/.test(name)) continue;
		const match = PACK.exec(name), hash = match?.[1];
		if (!hash || !packs.has("pack-" + hash + ".idx") || !packs.has("pack-" + hash + ".pack")) {
			throw new SkipRepack("存在特殊包或不完整的包");
		}
		if (match![2] !== "pack") continue;
		const base = packBase(objects, hash);
		const files = [await regularFile(base + ".idx"), await regularFile(base + ".pack")];
		if (packs.has("pack-" + hash + ".rev")) files.push(await regularFile(base + ".rev"));
		const index = await packIndex(base, hash, limit - count);
		count += index.ids.length;
		for (const id of index.ids) ids.add(id);
		sources.push({ kind: "pack", hash, ...index, stamps: files.map(stamp), bytes: files.reduce((n, s) => n + Number(s.size), 0) });
	}
	// 以物理索引和松散文件并集为保留集，清单只用于验证根和给大文件配对。
	// Git 内置空树可以只存在于清单引用中，将其纳入元数据核验但不生成可回收源。
	if (trees.has(EMPTY_TREE)) ids.add(EMPTY_TREE);
	const info = new Map<string, ObjectInfo>();
	const all = [...ids];
	const format = "--batch-check=%(objectname) %(objecttype) %(objectsize) %(objectsize:disk) %(deltabase)";
	for (let i = 0; i < all.length; i += 8192) {
		const batch = all.slice(i, i + 8192);
		const out = await git(objects, ["cat-file", format], batch.join("\n") + "\n");
		const lines = out.trimEnd().split("\n");
		if (lines.length !== batch.length) throw new Error("Git 对象元数据不完整");
		for (const [j, id] of batch.entries()) {
			const [, oid, type, raw, disk, base] = /^([a-f0-9]{40}) (blob|tree) (\d+) (\d+) ([a-f0-9]{40})$/.exec(lines[j]!) ?? [];
			if (oid !== id || !Number.isSafeInteger(Number(raw)) || !Number.isSafeInteger(Number(disk)) ||
				(disk === "0" && !(oid === EMPTY_TREE && type === "tree" && raw === "0" && base === "0".repeat(40)))) {
				throw new Error("Git 对象缺失或类型无效");
			}
			const delta = base !== "0".repeat(40);
			if (delta && !ids.has(base!)) throw new Error("差量基础对象缺失");
			if (type === "tree" && Number(raw) > memory * MiB / 32) throw new SkipRepack("树超过预算");
			info.set(id, { id, type: type as ObjectInfo["type"], size: Number(raw), delta, ...(delta && { base }) });
		}
	}
	for (const tree of trees) {
		checkOperation();
		if (info.get(tree)?.type !== "tree") throw new Error("清单引用的根树缺失");
		const out = await git(objects, ["ls-tree", "-r", "-t", "-z", "--full-tree", tree]);
		if (out && !out.endsWith("\0")) throw new Error("Git 树输出被截断");
		const entries: Parameters<CheckTree>[1] = [], subtrees: string[] = [];
		for (const line of out.split("\0")) {
			if (!line) continue;
			const entry = /^[0-7]+ (blob|tree) ([a-f0-9]{40})\t/.exec(line);
			const object = entry && info.get(entry[2]!);
			if (!entry || !object || object.type !== entry[1]) throw new Error("清单引用的子树或文件缺失");
			// 只将物理清单里的独立 ID 交给可达集。正则捕获组是切片，会连带保留整棵树的输出。
			if (entry[1] !== "blob") { if (checkTree) subtrees.push(object.id); continue; }
			const relativePath = line.slice(entry[0].length);
			// 路径摘要只用于分组。不能长期保留指向整份 ls-tree 输出的字符串切片。
			object.path ??= hash("sha256", relativePath);
			if (/\.(?:zip|apk|aab|jar|ipa|pkg|dmg|7z|rar|gz|bz2|xz|zst|br|woff2|png|jpe?g|gif|webp|avif|mp[34]|m4[av]|webm|mov|ogg|flac)$/i.test(relativePath)) {
				object.precompressed = true;
			}
			if (checkTree) entries.push({ mode: Number.parseInt(entry[0], 8), objectId: object.id, size: object.size, relativePath });
		}
		checkTree?.(tree, entries, subtrees);
	}
	return { sources, info, shared, sharedBytes };
}
