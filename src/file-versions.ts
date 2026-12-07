import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fsyncDirectory, stageJsonReplacement } from "./atomic-fs.ts";
import { canonicalJson, checksum, validWriteToken } from "./encoding.ts";
import type { PathVersion } from "./model.ts";
import { assertNoSymlinkParents, relativeSafePath } from "./path-safety.ts";
import { mapConcurrentOrdered } from "./snapshot-store.ts";
import type { FileImage } from "./session-file-writes.ts";

const fingerprint = (image: FileImage | null) => image === null ? "absent" : checksum(image.bytes);
const token = (digest: string) => digest + ":" + randomUUID();

const SHARD_CONCURRENCY = 16;

/** 分片仍使用 v1 的真实目录身份、JSON 和校验和；调用方持工具栅栏直到批量发布完毕。 */
export class FileVersions {
	constructor(private readonly directory: string, private readonly workspace: string) {}

	private async visit<T extends { path: string }>(changes: readonly T[],
		update: (item: T, head: string | undefined) => string | undefined,
		options: { allowMissingDirectory?: boolean; confirmDurability?: boolean } = {}) {
		if (!changes.length) return;
		await assertNoSymlinkParents(this.workspace, changes.map((c) => c.path));
		const dirs = new Map<string, T[]>();
		for (const c of changes) {
			const path = relativeSafePath(this.workspace, c.path);
			const d = dirname(join(this.workspace, path));
			const group = dirs.get(d) ?? []; group.push(c); dirs.set(d, group);
		}
		if (await mkdir(this.directory, { recursive: true, mode: 0o700 })) await fsyncDirectory(dirname(this.directory));
		const resolved = await mapConcurrentOrdered([...dirs], SHARD_CONCURRENCY, async ([dir, group]) => {
			const stat = await lstat(dir, { bigint: true }).catch((error) => {
				if (options.allowMissingDirectory && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
				throw error;
			});
			if (stat === undefined) return;
			if (!stat.isDirectory() || stat.ino === 0n) throw new Error("不能证明版本索引的父目录身份");
			return { id: checksum(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`), group };
		});
		const shards = new Map<string, T[]>();
		for (const shard of resolved) {
			if (!shard) continue;
			const existing = shards.get(shard.id);
			if (existing) for (const item of shard.group) existing.push(item);
			else shards.set(shard.id, shard.group);
		}
		const staged = new Map<string, string>();
		let directoryNeedsSync = false;
		try {
			await mapConcurrentOrdered([...shards], SHARD_CONCURRENCY, async ([id, group]) => {
				const file = join(this.directory, id + ".json");
				const { heads, mode } = await readHeads(file, id);
				let dirty = false;
				for (const item of group) {
					const key = checksum(basename(item.path).normalize("NFC").toUpperCase().normalize("NFC"));
					const next = update(item, heads[key]);
					if (next !== undefined && next !== heads[key]) { heads[key] = next; dirty = true; }
				}
				if (dirty) {
					const record = { schemaVersion: 1, id, heads };
					staged.set(file, await stageJsonReplacement(file, { ...record, checksum: checksum(canonicalJson(record)) }, mode));
				}
			});
			// 全批核验、各临时 inode 刷盘以后才发布；失败时等待已开始的 rename 全部结束再放锁。
			await mapConcurrentOrdered([...staged], SHARD_CONCURRENCY, async ([file, temporary]) => {
				await rename(temporary, file);
				staged.delete(file);
				directoryNeedsSync = true;
			});
			// 重放时头可能已到目标，但上一次目录同步失败；确认目录耐久后才能提交事务。
			if (options.confirmDurability) directoryNeedsSync = true;
		} finally {
			if (staged.size) await Promise.allSettled([...staged.values()].map((temporary) => unlink(temporary)));
			if (directoryNeedsSync) await fsyncDirectory(this.directory);
		}
	}

	async record(writes: readonly { path: string; before: FileImage | null; after: FileImage; collapse?: PathVersion }[]): Promise<Map<string, PathVersion>> {
		const versions = new Map<string, PathVersion>();
		await this.visit(writes, (write, head) => {
			const digest = fingerprint(write.before);
			const before = head?.startsWith(digest + ":") ? head : token(digest);
			const after = write.collapse?.after === before ? write.collapse.before : token(fingerprint(write.after));
			versions.set(write.path, { path: write.path, before, after });
			return after;
		});
		return versions;
	}

	/** 不明工具的变动不能获得撤销权，也不能让旧所有者借同内容复现而重新获权。 */
	async invalidate(paths: readonly string[]): Promise<void> {
		await this.visit(paths.map((path) => ({ path })), (_v, head) => head ? token(checksum(randomUUID())) : undefined, { allowMissingDirectory: true });
	}

	async conflicts(versions: readonly PathVersion[], allowTarget = false): Promise<string[]> {
		const conflicts: string[] = [];
		await this.visit(versions, (v, head) => {
			if (head !== v.before && (!allowTarget || head !== v.after)) conflicts.push(v.path);
			return undefined;
		});
		return conflicts.sort();
	}

	async advance(versions: readonly PathVersion[]): Promise<void> {
		await this.visit(versions, (v, head) => {
			if (head !== v.before && head !== v.after) throw new Error(`文件写入版本已变化：${v.path}`);
			return v.after;
		}, { confirmDurability: true });
	}
}

async function readHeads(file: string, id: string): Promise<{ heads: Record<string, string>; mode: number }> {
	const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	if (handle === undefined) return { heads: {}, mode: 0o600 };
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("文件版本索引不是普通文件");
		const { checksum: hash, ...record } = JSON.parse(await handle.readFile("utf8"));
		if (record.schemaVersion !== 1 || record.id !== id || !record.heads || typeof record.heads !== "object" ||
			Array.isArray(record.heads) || checksum(canonicalJson(record)) !== hash ||
			Object.entries(record.heads).some(([key, v]) => !/^[a-f0-9]{64}$/.test(key) || !validWriteToken(v))) throw new Error("文件版本索引校验失败");
		return { heads: record.heads, mode: stat.mode & 0o7777 };
	} finally { await handle.close(); }
}
