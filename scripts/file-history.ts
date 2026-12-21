import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { MiB, OID, type RunGit } from "../src/git-object-analysis.ts";
import { isolatedGit, verifier } from "../src/git-repack.ts";
import { SnapshotStoreError } from "../src/snapshot-store.ts";
import { checkpoints, HistorySource, Unresolved, type Change } from "../src/file-history-source.ts";

interface RecordEntry {
	checkpointId: string;
	checksum: string;
	before: string;
	after: string;
	archiveOnly?: string;
	changes: Change[];
}

/** 用文件身份和时间戳检测采样期间的写入；只比较 stores，事务、恢复备份、日志均不扣除。 */
function inventory(directory: string) {
	const fingerprint = createHash("sha256");
	const logs: string[] = [];
	let bytes = 0, allocated = 0, stores = 0, storeAllocated = 0;
	function visit(dir: string, privateRoot = false, objects = false) {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			const s = lstatSync(path, { bigint: true });
			fingerprint.update(JSON.stringify([path, String(s.dev), String(s.ino), String(s.size), String(s.ctimeNs)]));
			if (s.isDirectory()) {
				visit(path, privateRoot || name === ".pi-undo", objects || (name === "stores" && basename(dir) === ".pi-undo"));
				continue;
			}
			if (!s.isFile() || (objects && name === "alternates" && basename(dir) === "info")) throw new Error("拒绝链接、外部对象库或特殊文件");
			if (!privateRoot && name.endsWith(".jsonl")) logs.push(path);
			bytes += Number(s.size);
			allocated += Number(s.blocks) * 512;
			if (objects) {
				stores += Number(s.size);
				storeAllocated += Number(s.blocks) * 512;
			}
		}
	}
	visit(directory);
	return { logs, bytes, allocated, stores, storeAllocated, stamp: fingerprint.digest("hex") };
}

/** 按源库分批导出，只在临时库中借读对象。输出不含原树、外部引用或未被选中的差量基底。 */
async function pack(scratch: string, git: RunGit, blobs: Map<string, { objects: string; size: number }>) {
	const groups = new Map<string, string[]>();
	let raw = 0;
	for (const [id, { objects, size }] of blobs) {
		const group = groups.get(objects) ?? [];
		group.push(id);
		groups.set(objects, group);
		raw += size;
	}
	const disk = await statfs(scratch, { bigint: true });
	if (disk.bavail * disk.bsize < BigInt(raw + 256 * MiB)) throw new Error("隔离重建所需的临时空间不足");
	const target = join(scratch, "objects", "pack");
	const staging = join(scratch, "staging"), empty = join(scratch, "empty");
	await mkdir(target);
	await mkdir(empty);
	await mkdir(join(staging, "info"), { recursive: true });
	await mkdir(join(staging, "pack"));
	const verify = verifier(git, empty, undefined, 1024);
	for (const [objects, ids] of groups) {
		if (/[\r\n]/.test(objects)) throw new Error("无法安全引用历史对象目录");
		await writeFile(join(staging, "info", "alternates"), objects + "\n", { mode: 0o600 });
		const hash = (await git(staging, ["pack-objects", "-q", "--delta-base-offset", join(target, "pack")], ids.join("\n") + "\n")).trim();
		if (!OID.test(hash)) throw new Error("未生成独立历史包");
		const actual = await verify(join(target, "pack-" + hash), hash, false);
		if (actual.size !== ids.length || ids.some(id => !actual.has(id))) throw new Error("文件版本集合不匹配");
	}
	await rm(staging, { recursive: true });
	return raw;
}

/** 重新打开落盘索引，在不借用任何源库的情况下，核验两端的内容标识、类型和长度。 */
async function checkArchive(scratch: string, git: RunGit, expected: Buffer) {
	const decoded = gunzipSync(await readFile(join(scratch, "changes.json.gz")), { maxOutputLength: expected.length });
	if (!decoded.equals(expected)) throw new Error("文件历史索引不一致");
	const rows: RecordEntry[] = JSON.parse(decoded.toString()).checkpoints;
	const ids = new Map<string, number>();
	let versions = 0;
	for (const row of rows) for (const change of row.changes) {
		for (const version of [change.before, change.after]) if (version?.id) {
			if (ids.has(version.id) && ids.get(version.id) !== version.size) throw new Error("相同版本的文件长度冲突");
			ids.set(version.id, version.size);
			versions++;
		}
	}
	const all = [...ids.keys()];
	for (let i = 0; i < all.length; i += 4096) {
		const batch = all.slice(i, i + 4096);
		const output = await git(join(scratch, "objects"), ["cat-file", "--batch-check"], batch.join("\n") + "\n");
		if (output !== batch.map(id => `${id} blob ${ids.get(id)}\n`).join("")) throw new Error("无法独立读取文件版本");
	}
	return versions;
}

/** 一个项目（含子代理和分叉）共用一个临时内容库。退出时只清理本次创建的目录。 */
export async function measureFileHistory(directory: string, inspect?: (archive: string) => Promise<void>) {
	const root = await realpath(directory), temp = await realpath(tmpdir());
	if (temp === root || temp.startsWith(root + sep)) throw new Error("临时目录必须在采样范围之外");
	const input = inventory(root);
	if (!input.logs.length) throw new Error("未找到会话日志");
	const scratch = await mkdtemp(join(temp, "pi-undo-file-history-"));
	try {
		const git = await isolatedGit(scratch, 1024);
		const replayed = join(scratch, "replayed");
		await mkdir(replayed);
		const rows: RecordEntry[] = [];
		const blobs = new Map<string, { objects: string; size: number }>();
		const skipped: Record<string, number> = {}, archiveOnly: Record<string, number> = {};
		let rebuilt = 0, archiveOnlyPaths = 0;
		let total = 0, conversation = 0, skippedPaths = 0, changes = 0, reviews = 0, unchanged = 0;
		let current = "", source: HistorySource | undefined;
		for (const file of input.logs) {
			const owner = join(dirname(file), ".pi-undo");
			if (!source || current !== owner) {
				current = owner;
				source = new HistorySource(owner, git, async (id, read) => {
					const known = blobs.get(id);
					if (known) return known.objects;
					if (await git.writeBlob(replayed, await read()) !== id) throw new Error("操作重放后的文件版本不一致");
					return replayed;
				});
			}
			for await (const item of checkpoints(file)) {
				total++;
				const { cp } = item;
				const paths = cp.changedPaths.length + (cp.review?.length ?? 0);
				if (!paths) { conversation++; continue; }
				try {
					if (item.reason) throw new Unresolved(item.reason);
					const result = await source.changes(cp, item.cwd);
					for (const change of result.changes) {
						if (change.review) reviews++;
						for (const v of [change.before, change.after]) {
							if (v?.id && !blobs.has(v.id)) blobs.set(v.id, { objects: result.sources.get(v.id)!, size: v.size });
						}
					}
					if (result.archiveOnly) {
						archiveOnly[result.archiveOnly] = (archiveOnly[result.archiveOnly] ?? 0) + 1;
						archiveOnlyPaths += paths;
					} else rebuilt++;
					changes += result.changes.length;
					unchanged += paths - result.changes.length;
					rows.push({ checkpointId: cp.checkpointId, checksum: cp.checksum, before: cp.beforeManifestId,
						after: result.afterId, archiveOnly: result.archiveOnly, changes: result.changes });
				} catch (error) {
					const reason = error instanceof Unresolved ? error.message : error instanceof SnapshotStoreError ? error.code : undefined;
					if (!reason) throw error;
					skipped[reason] = (skipped[reason] ?? 0) + 1;
					skippedPaths += paths;
				}
			}
		}
		const index = Buffer.from(JSON.stringify({ schemaVersion: 1, checkpoints: rows }));
		await writeFile(join(scratch, "changes.json.gz"), gzipSync(index), { flag: "wx", mode: 0o600 });
		const raw = await pack(scratch, git, blobs);
		await rm(replayed, { recursive: true });
		const versions = await checkArchive(scratch, git, index);
		const output = inventory(scratch);
		await inspect?.(scratch);
		if (inventory(root).stamp !== input.stamp) throw new Error("采样期间源数据发生变化，结果无效");
		return { project: basename(root), logs: input.logs.length, total, conversation, rebuilt, archiveOnly, archiveOnlyPaths, skipped, skippedPaths,
			changes, reviews, unchanged, versions, blobs: blobs.size, raw, stores: input.stores, storeAllocated: input.storeAllocated,
			archive: output.bytes, archiveAllocated: output.allocated };
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	if (process.argv.length < 3) throw new Error("请明确指定要采样的项目会话目录");
	for (const dir of process.argv.slice(2)) console.log(JSON.stringify(await measureFileHistory(dir)));
}
