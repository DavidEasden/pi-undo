import { lstat, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { repackPending } from "./git-repack-transaction.ts";
import type { GitRunOptions } from "./git-runner.ts";
import { checkOperation, rethrowOperationFailure } from "./operation-context.ts";

// 私有 ODB 的 loose object 达到阈值后合并为 pack；阈值取得足够大，避免把高频 capture
// 变成高频 repack，同时让大改动后的 cat-file 查询尽快走 pack 索引。
const COMPACT_MIN_LOOSE_OBJECTS = 4_096;
const COMPACT_MIN_LOOSE_KIB = 256 * 1024;
// 阈值达到后不立即打包：刚写入的大批对象正是下一次 undo 要校验的对象，
// 立刻 repack 只会把成本提前，单次操作反而更慢。连续 5 分钟维持高压后才合并，
// 让打包摊销到后续多次 plan/verify 上。
const COMPACT_MIN_AGE_MS = 5 * 60 * 1_000;
const COMPACT_PENDING_FILE = "pi-undo-compact.json";
// `git count-objects -v` 在 2 万 loose object 的库上约 80-100 ms；不需要每次 settle 都付。
const COMPACT_CHECK_INTERVAL_MS = 60_000;

interface CompactPendingRecord {
	readonly schemaVersion: 1;
	readonly observedAt: number;
}

export class GitObjectCompactor {
	private lastCompactCheckAt: number | undefined;

	constructor(
		private readonly clock: () => number,
		private readonly runGit: (args: readonly string[], options: GitRunOptions) => Promise<string>,
		private readonly cleanEnvironment: () => GitRunOptions["env"],
		private readonly compactMinLooseObjects = COMPACT_MIN_LOOSE_OBJECTS,
		private readonly compactMinAgeMs = COMPACT_MIN_AGE_MS,
	) {}

	/**
	 * 把私有 ODB 的 loose object 合并为 pack。
	 *
	 * 私有仓库没有 refs，`git repack -a` 不会把 manifest 引用的对象视为可达，
	 * 因此这里直接按磁盘上的 loose object 列表调用 pack-objects，再 prune-packed。
	 * 维护失败不影响已经完成的 capture；取消/超时仍按操作契约向上传递。
	 */
	async compact(storeDirectory: string): Promise<void> {
		if (this.compactMinLooseObjects <= 0) return;
		const now = this.clock();
		if (this.lastCompactCheckAt !== undefined && now - this.lastCompactCheckAt < COMPACT_CHECK_INTERVAL_MS) return;
		this.lastCompactCheckAt = now;
		let roots: string[];
		try {
			roots = await readdir(join(storeDirectory, "roots"));
		} catch {
			return;
		}
		for (const root of roots) {
			try {
				await this.compactGitDirectory(join(storeDirectory, "roots", root, "git"));
			} catch (error) {
				// 普通维护失败只影响后续性能；取消与未确认退出必须交给持锁的调用方。
				rethrowOperationFailure(error);
			}
		}
	}

	private async compactGitDirectory(gitDirectory: string): Promise<void> {
		// 不能让 prune-packed 越过中断的深度重打包事务，提前回收待复核的源对象。
		if (await repackPending(join(gitDirectory, "objects"))) return;
		const environment = this.cleanEnvironment();
		const output = await this.runGit(
			["--git-dir", gitDirectory, "count-objects", "-v"],
			{ env: environment },
		);
		const looseCount = parseCountObjectsField(output, "count");
		const looseKiB = parseCountObjectsField(output, "size");
		const pendingPath = join(gitDirectory, COMPACT_PENDING_FILE);
		if (looseCount < this.compactMinLooseObjects && looseKiB < COMPACT_MIN_LOOSE_KIB) {
			// 已经低于阈值（例如 store 被清理）：撤销待合并状态。
			await rm(pendingPath, { force: true }).catch(() => {});
			return;
		}
		const pending = await readCompactPending(pendingPath);
		const now = this.clock();
		if (pending === undefined) {
			if (this.compactMinAgeMs <= 0) {
				// 测试或显式配置：立即合并。
			} else {
				// 只是延迟标记；不 fsync，丢失最多让合并再等一个窗口。
				await writeFile(
					pendingPath,
					JSON.stringify({ schemaVersion: 1, observedAt: now } satisfies CompactPendingRecord),
					{ mode: 0o600 },
				).catch(() => {});
				return;
			}
		} else if (now - pending.observedAt < this.compactMinAgeMs) {
			return;
		}
		const objects = await this.listLooseObjectIds(gitDirectory);
		if (objects.length === 0) {
			await rm(pendingPath, { force: true }).catch(() => {});
			return;
		}
		await this.runGit(
			["--git-dir", gitDirectory, "pack-objects", "-q", join(gitDirectory, "objects", "pack", "pack")],
			{ env: environment, stdin: `${objects.join("\n")}\n` },
		);
		await this.runGit(["--git-dir", gitDirectory, "prune-packed"], { env: environment });
		await rm(pendingPath, { force: true }).catch(() => {});
	}

	private async listLooseObjectIds(gitDirectory: string): Promise<string[]> {
		const objectsDirectory = join(gitDirectory, "objects");
		const result: string[] = [];
		let directories: string[];
		try {
			directories = await readdir(objectsDirectory);
		} catch {
			return result;
		}
		for (const directory of directories) {
			if (!/^[0-9a-f]{2}$/.test(directory)) continue;
			let files: string[];
			try {
				files = await readdir(join(objectsDirectory, directory));
			} catch {
				continue;
			}
			for (const file of files) {
				// 兼容 SHA-1（40 字符）与 SHA-256（64 字符）对象目录。
				if (/^[0-9a-f]{38}$/.test(file) || /^[0-9a-f]{62}$/.test(file)) {
					// 已共享的基线不能重新展开进每个会话的独立 pack。
					checkOperation();
					const stat = await lstat(join(objectsDirectory, directory, file));
					if (stat.isFile() && stat.nlink === 1) result.push(`${directory}${file}`);
				}
			}
		}
		return result.sort();
	}
}

async function readCompactPending(path: string): Promise<CompactPendingRecord | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const record = value as Record<string, unknown>;
		if (record.schemaVersion !== 1 || typeof record.observedAt !== "number" ||
			!Number.isSafeInteger(record.observedAt)) return undefined;
		return { schemaVersion: 1, observedAt: record.observedAt };
	} catch {
		return undefined;
	}
}

/** 解析 `git count-objects -v` 的整数字段；缺失或非法值按 0 处理（维护是 best-effort）。 */
function parseCountObjectsField(output: string, field: string): number {
	const match = new RegExp(`^${field}: (\\d+)$`, "m").exec(output);
	if (match === null) return 0;
	const value = Number(match[1]);
	return Number.isSafeInteger(value) ? value : 0;
}
