import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";

import { fsyncDirectory, writeJsonAtomic } from "./atomic-fs.ts";
import { PACK_FILE } from "./durable-pack.ts";
import { canonicalJson } from "./encoding.ts";
import type { ManifestId } from "./model.ts";
import { checkOperation } from "./operation-context.ts";
import { checkDirectory, recheckFile, regularFile } from "./storage-maintenance.ts";

export const DURABLE_CACHE_INDEX_FILE = "index.json";
export const DURABLE_CACHE_LIMIT = 16;
export const DURABLE_CACHE_BYTES = 32 * 1024 * 1024;
export const DURABLE_CACHE_PAYLOAD_BYTES = 8 * 1024 * 1024;

export interface DurableCacheIndexEntry {
	readonly currentManifestId: ManifestId;
	readonly targetManifestId: ManifestId;
	readonly scopePaths: readonly string[];
	readonly planDigest: string;
	readonly packChecksum: string;
}

export interface DurableCacheIndex {
	readonly schemaVersion: 1;
	entries: DurableCacheIndexEntry[];
}

function isDigest(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function parseDurableCacheIndex(value: unknown): DurableCacheIndex {
	if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.entries)) {
		throw new Error("durable cache index 无效");
	}
	const entries: DurableCacheIndexEntry[] = [];
	for (const entry of value.entries) {
		if (
			!isRecord(entry) ||
			!isDigest(entry.currentManifestId) ||
			!isDigest(entry.targetManifestId) ||
			!isDigest(entry.planDigest) ||
			!isDigest(entry.packChecksum) ||
			!Array.isArray(entry.scopePaths) ||
			entry.scopePaths.some((path) => typeof path !== "string")
		) continue;
		entries.push({
			currentManifestId: entry.currentManifestId as ManifestId,
			targetManifestId: entry.targetManifestId as ManifestId,
			scopePaths: entry.scopePaths.filter((path): path is string => typeof path === "string"),
			planDigest: entry.planDigest,
			packChecksum: entry.packChecksum,
		});
	}
	return { schemaVersion: 1, entries };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function exists(path: string) {
	return lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}

/** 只处理本库索引已知、来源可读的预制包。缓存锁必须先于快照锁，顺序与运行时淘汰一致。 */
export async function collectDurableCache(cache: string, directory: string, execute: boolean,
	verify: (id: ManifestId, scope: readonly string[]) => Promise<void>, unpin: (id: ManifestId, reason: string) => Promise<void>) {
	const result = { count: 0, size: 0 };
	if (!await exists(cache)) return result;
	await checkDirectory(cache);
	const file = join(cache, DURABLE_CACHE_INDEX_FILE);
	if (!await exists(file)) return result;
	const original = await regularFile(file);
	if (original.size > 32n * 1024n * 1024n || original.nlink !== 1n) throw new Error("缓存索引异常");
	const value = JSON.parse(await readFile(file, "utf8"));
	const index = parseDurableCacheIndex(value);
	if (canonicalJson(value) !== canonicalJson(index) ||
		new Set(index.entries.map(e => e.planDigest)).size !== index.entries.length) throw new Error("缓存索引不完整");
	const discard = new Set<string>();
	for (const entry of index.entries) {
		checkOperation();
		const ids = [...new Set([entry.currentManifestId, entry.targetManifestId])];
		// 多个工作区可共用同一会话目录，不能持有一个工作区的锁去改另一个工作区的固定引用。
		const locations = await Promise.all(ids.map(id => exists(join(directory, "manifests", id + ".json"))));
		if (!locations.every(Boolean)) continue;
		for (const id of ids) await verify(id, entry.scopePaths);
		const dir = join(cache, entry.planDigest), pack = join(dir, PACK_FILE);
		if (await exists(dir)) {
			await checkDirectory(dir);
			if (await exists(pack)) {
				const stat = await regularFile(pack);
				if (stat.nlink !== 1n) continue;
				const digest = createHash("sha256");
				for await (const chunk of createReadStream(pack)) {
					checkOperation();
					digest.update(chunk);
				}
				if (digest.digest("hex") !== entry.packChecksum) throw new Error("缓存摘要不符");
				await recheckFile(pack, stat);
				if (execute) {
					await recheckFile(file, original);
					await unlink(pack);
					await fsyncDirectory(dir);
				}
				result.size += Number(stat.size);
				result.count++;
			}
			if (execute) await rmdir(dir).catch(e => { if (e.code !== "ENOTEMPTY") throw e; });
		}
		// 缓存未命中可直接回源；最后才更新索引，中断后按原记录继续释放专属固定引用。
		if (execute) for (const id of ids) await unpin(id, "durable-cache:" + entry.planDigest);
		discard.add(entry.planDigest);
	}
	if (execute && discard.size) {
		await recheckFile(file, original);
		await writeJsonAtomic(file, { schemaVersion: 1, entries: index.entries.filter(e => !discard.has(e.planDigest)) });
	}
	return result;
}
