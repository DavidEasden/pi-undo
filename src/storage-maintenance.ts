import type { BigIntStats } from "node:fs";
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fsyncDirectory } from "./atomic-fs.ts";
import { checkOperation } from "./operation-context.ts";

export type StorageAction = "usage" | "preview" | "collect";
const DAY_MS = 86_400_000;
export const GC_RETENTION_MS = 7 * DAY_MS;

function configuredAmount(name: string, unit: number): number | undefined {
	const raw = process.env[name];
	if (!raw) return;
	const amount = Number(raw) * unit;
	if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(amount)) throw new Error(name + " 需要有效的正整数");
	return amount;
}

const categories = { snapshots: "快照", cache: "缓存", transactions: "事务", backups: "恢复备份", other: "其他" };
type Category = keyof typeof categories;

interface Item {
	readonly path: string;
	readonly stat: BigIntStats;
}

function category(path: string): Category {
	const [head] = path.split("/");
	if (head === "transactions") return "transactions";
	if (head === "recovery-backup") return "backups";
	if (/^(files-v1\/)?durable-cache\//.test(path) || path.endsWith("/leaf-cache.json")) return "cache";
	if (/^(files-v1\/)?stores\//.test(path)) return "snapshots";
	return "other";
}

function bytes(value: number) {
	if (value < 1024) return value + " B";
	if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KiB";
	return (value / 1024 / 1024).toFixed(1) + " MiB";
}

/** 统计表观大小。目录别名只允许出现在私有根以上，根以下的链接一律跳过。 */
export async function storageUsage(root: string): Promise<string> {
	const budget = configuredAmount("PI_UNDO_STORAGE_BUDGET_MIB", 1024 * 1024);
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
	const detail = (Object.keys(categories) as Category[]).map((k) => categories[k] + " " + bytes(sizes[k]));
	if (budget) detail.push("预算 " + bytes(budget) + (total > budget ? "，超出 " + bytes(total - budget) : ""));
	return ["当前会话目录合计 " + bytes(total), ...detail, "跳过 " + skipped + " 项"].join(" · ");
}

async function checkDirectory(path: string) {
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

/** 只接收已由后端核对完整引用关系的候选。执行时重新枚举，不沿用上次预演的路径。 */
export class StorageSweep {
	private readonly candidates: Item[] = [];
	private readonly cutoff: number;
	private size = 0;

	constructor(now: number) {
		this.cutoff = now - (configuredAmount("PI_UNDO_GC_MIN_AGE_DAYS", DAY_MS) ?? GC_RETENTION_MS);
	}

	async consider(path: string) {
		checkOperation();
		const stat = await regularFile(path);
		if (stat.nlink !== 1n || Number(stat.mtimeMs) > this.cutoff) return;
		this.candidates.push({ path, stat });
		this.size += Number(stat.size);
	}

	async finish(execute: boolean) {
		const changed = new Set<string>();
		if (execute) {
			for (const { path, stat } of this.candidates) {
				checkOperation();
				const dir = dirname(path);
				await checkDirectory(dir);
				const live = await regularFile(path);
				if (live.dev !== stat.dev || live.ino !== stat.ino || live.ctimeNs !== stat.ctimeNs ||
					live.mtimeNs !== stat.mtimeNs || live.size !== stat.size || live.nlink !== 1n) {
					throw new Error("候选对象已变化，清理停止");
				}
				await unlink(path);
				changed.add(dir);
			}
			for (const dir of changed) await fsyncDirectory(dir);
		}
		return (execute ? "已清理 " : "预计可清理 ") + this.candidates.length + " 项，共 " + bytes(this.size);
	}
}
