import type { BigIntStats } from "node:fs";
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fsyncDirectory } from "./atomic-fs.ts";
import { checkOperation } from "./operation-context.ts";
import { dropManaged, managedSlot } from "./object-pool.ts";

export type StorageAction = "usage" | "preview" | "collect";
export type StorageMode = "objects" | "compact" | "temp" | "dedup";
export type GlobalStorageMode = "dedup-all" | "optimize-all" | "repack-all" | "deep-all" | "usage-all" | "slim-all" | "delta-all" | "baseline-all" | "cache-all" | "orphaned-all" | "physical-all";
export type StorageCommandMode = StorageMode | GlobalStorageMode | "history";

const GIT_TEMP_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

const categories = { snapshots: "快照", cache: "缓存", transactions: "事务", backups: "恢复备份", other: "其他" };
type Category = keyof typeof categories;

interface Item {
	readonly path: string;
	readonly stat: BigIntStats;
	readonly slot?: string;
}

function category(path: string): Category {
	const [head] = path.split("/");
	if (head === "transactions") return "transactions";
	if (head === "recovery-backup") return "backups";
	if (/^(files-v1\/)?durable-cache\//.test(path) || path.endsWith("/leaf-cache.json")) return "cache";
	if (/^(files-v1\/)?stores\//.test(path) || path.startsWith("files-v1/git-history-v1/")) return "snapshots";
	return "other";
}

export function bytes(value: number) {
	if (value < 1024) return value + " B";
	if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KiB";
	if (value < 1024 ** 3) return (value / 1024 / 1024).toFixed(1) + " MiB";
	return (value / 1024 ** 3).toFixed(2) + " GiB";
}

/** 统计表观大小。目录别名只允许出现在私有根以上，根以下的链接一律跳过。 */
export async function measureStorage(root: string) {
	const sizes = { snapshots: 0, cache: 0, transactions: 0, backups: 0, other: 0 };
	let total = 0, skipped = 0;
	const directories = [root];
	while (directories.length) {
		checkOperation();
		const dir = directories.pop()!;
		if (await realpath(dir) !== dir) { skipped++; continue; }
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			checkOperation();
			const path = join(dir, entry.name);
			if (entry.isDirectory()) { directories.push(path); continue; }
			if (!entry.isFile()) { skipped++; continue; }
			const stat = await lstat(path).catch((error) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (!stat?.isFile()) { skipped++; continue; }
			sizes[category(relative(root, path).split(sep).join("/"))] += stat.size;
			total += stat.size;
		}
	}
	return { sizes, total, skipped };
}

export async function storageUsage(root: string): Promise<string> {
	const { sizes, total, skipped } = await measureStorage(root);
	const detail = (Object.keys(categories) as Category[]).map((k) => categories[k] + " " + bytes(sizes[k]));
	return ["当前会话目录合计 " + bytes(total), ...detail, "跳过 " + skipped + " 项"].join(" · ");
}

export async function checkDirectory(path: string) {
	if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) throw new Error("快照目录已变化");
}

export async function directoryNames(path: string): Promise<string[]> {
	await checkDirectory(path);
	return readdir(path);
}

export async function regularFile(path: string) {
	const stat = await lstat(path, { bigint: true });
	if (!stat.isFile()) throw new Error("快照对象类型异常");
	return stat;
}

export async function recheckFile(path: string, stat: BigIntStats) {
	await checkDirectory(dirname(path));
	const live = await regularFile(path);
	if (live.dev !== stat.dev || live.ino !== stat.ino || live.ctimeNs !== stat.ctimeNs ||
		live.mtimeNs !== stat.mtimeNs || live.size !== stat.size || live.nlink !== 1n) {
		throw new Error("候选对象已变化，维护停止");
	}
}

/** 只接收已由后端核对完整引用关系的候选。执行时重新枚举，不沿用上次预演的路径。 */
export class StorageSweep {
	private readonly candidates: Item[] = [];
	private size = 0;
	private temporary = 0;
	private temporaryBytes = 0;

	get gitTemporary() { return { count: this.temporary, size: this.temporaryBytes }; }

	async consider(path: string) {
		checkOperation();
		const stat = await regularFile(path);
		const slot = stat.nlink === 1n ? undefined : await managedSlot(path, stat);
		if (stat.nlink !== 1n && !slot) return;
		this.candidates.push({ path, stat, slot });
		this.size += Number(stat.size);
	}

	/** 在同一私有库写锁内枚举。未提供可达集（空闲维护或无清单）时，绝不处理正式对象。 */
	async gitObjects(objects: string, now: number, reachable?: ReadonlySet<string>) {
		for (const shard of await directoryNames(objects)) {
			checkOperation();
			if (shard !== "pack" && !/^[a-f0-9]{2}$/.test(shard)) continue;
			const dir = join(objects, shard);
			const temporary = shard === "pack" ? /^tmp_pack_[a-zA-Z0-9]{6}$/ : /^tmp_obj_[a-zA-Z0-9]{6}$/;
			for (const name of await directoryNames(dir)) {
				checkOperation();
				if (temporary.test(name)) {
					const path = join(dir, name);
					const stat = await lstat(path, { bigint: true });
					if (!stat.isFile() || stat.nlink !== 1n || Number(stat.mtimeMs) > now - GIT_TEMP_RETENTION_MS) continue;
					this.candidates.push({ path, stat });
					this.temporary++;
					this.temporaryBytes += Number(stat.size);
					this.size += Number(stat.size);
				} else if (reachable && shard !== "pack" && /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(name) &&
					!reachable.has(shard + name)) {
					await this.consider(join(dir, name));
				}
			}
		}
	}

	async finish(execute: boolean) {
		const changed = new Set<string>();
		if (execute) {
			for (const { path, stat, slot } of this.candidates) {
				checkOperation();
				const dir = dirname(path);
				if (slot) await dropManaged(path, stat, slot);
				else {
					await recheckFile(path, stat);
					checkOperation();
					await unlink(path);
				}
				changed.add(dir);
			}
			for (const dir of changed) await fsyncDirectory(dir);
		}
		const detail = this.temporary ? "（其中 Git 临时文件 " + this.temporary + " 项，" + bytes(this.temporaryBytes) + "）" : "";
		const label = this.candidates.some(item => item.slot) ? " 项，逻辑大小 " : " 项，共 ";
		return (execute ? "已清理 " : "预计可清理 ") + this.candidates.length + label + bytes(this.size) + detail;
	}
}
