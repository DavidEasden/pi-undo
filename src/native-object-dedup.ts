import { randomBytes } from "node:crypto";
import { lstat, realpath, statfs, unlink } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { checkPack, packBase } from "./git-object-analysis.ts";
import { repackPending } from "./git-repack-transaction.ts";
import { GitRunError, runSupervisedProcess } from "./git-runner.ts";
import { probeNativeCapability } from "./native-capabilities.ts";
import { nativeExecutable } from "./native-restore.ts";
import { checkOperation, OperationError, operationProcessOptions, reportOperationProgress } from "./operation-context.ts";
import { bytes, checkDirectory } from "./storage-maintenance.ts";

const CAPABILITY = "dedup-objects-v1";
const PACK_CAPABILITY = "dedup-packs-v1";
const POOL_CAPABILITY = "dedup-pool-v1";
const SKIPPED = "已跳过去重：需要启用支持写时复制的原生助手和本地 APFS";
const MAX_IDLE_OBJECTS = 128;
export const IDLE_MIN_BYTES = 128 * 1024;

export interface DedupResult { readonly count: number; readonly size: number; readonly allocated?: number }

function privateRoot(stores: string) {
	const base = dirname(stores);
	return basename(base) === "files-v1" ? dirname(base) : base;
}

export function dedupReport(result: DedupResult | undefined, execute: boolean) {
	return result ? (execute ? "已共享 " : "预计可共享 ") + result.count + " 个对象，逻辑大小 " + bytes(result.size) : SKIPPED;
}

/** 只保留近期捕获的库内对象名。不保存全局索引、其他会话路径或引用计数。 */
export class NativeObjectDedup {
	private supported?: boolean;
	private poolSupported?: boolean;
	private readonly pending = new Map<string, Set<string>>();
	private readonly recent = new Set<string>();
	private queued = 0;

	constructor(private readonly sessionsRoot?: string, private readonly executable = nativeExecutable(),
		private readonly physical = false) {}

	private get poolCapability() { return this.physical ? "dedup-pool-v2" : POOL_CAPABILITY; }

	get hasPending() { return this.queued > 0; }

	remember(directory: string, id: string) {
		if (process.platform !== "darwin" || !this.executable || this.supported === false ||
			process.env.PI_UNDO_DISABLE_NATIVE === "1" || this.queued >= MAX_IDLE_OBJECTS) return;
		const key = join(directory, id);
		if (this.recent.has(key)) return;
		this.recent.add(key);
		if (this.recent.size > 512) this.recent.delete(this.recent.values().next().value!);
		const ids = this.pending.get(directory) ?? new Set();
		ids.add(id);
		this.pending.set(directory, ids);
		this.queued++;
	}

	async flush(stores: string, store: string) {
		const targets = new Map<string, ReadonlySet<string>>();
		for (const [directory, ids] of this.pending) {
			if (directory.startsWith(store + sep)) targets.set(join(stores, directory), ids);
		}
		this.pending.clear();
		this.queued = 0;
		if (targets.size) await this.run(stores, targets, true);
	}

	/** 执行与预演均由调用方持有当前库的写锁。只允许默认会话布局跨会话只读查找。 */
	async run(stores: string, targets: ReadonlyMap<string, ReadonlySet<string> | undefined>, execute: boolean) {
		return dedupReport(await this.share(stores, targets, execute), execute);
	}

	async available(stores: string) {
		checkOperation();
		if (process.platform !== "darwin" || !this.executable || process.env.PI_UNDO_DISABLE_NATIVE === "1" ||
			(await statfs(stores).catch(() => undefined))?.type !== 0x1a) return false;
		if (basename(privateRoot(stores)) !== ".pi-undo") return false;
		await checkDirectory(stores);
		return this.supported ??= await probeNativeCapability(this.executable, CAPABILITY, stores);
	}

	/** 仅全局深度维护使用本轮的包摘要表。只克隆已处理过的来源，避免让后续根库失去重打包机会。 */
	async sharePacks(stores: string, directory: string, retained: ReadonlyMap<string, number>,
		pool: Map<string, string>, execute: boolean) {
		const total = { count: 0, size: 0 };
		if (!retained.size || !this.executable || !await this.available(stores)) return total;
		let supported = false;
		for (const [hash, objects] of retained) {
			checkOperation();
			const peer = pool.get(hash);
			if (!peer) {
				if (pool.size < 32768) pool.set(hash, directory);
				continue;
			}
			if (directory === peer || await repackPending(peer)) continue;
			if (!supported && !await probeNativeCapability(this.executable, PACK_CAPABILITY, stores)) break;
			supported = true;
			reportOperationProgress("核对跨库重复 Git 包");
			await checkPack(packBase(directory, hash), hash, objects);
			const result = await this.share(stores, new Map([[directory, new Set([hash])]]), execute, peer);
			if (result) { total.count += result.count; total.size += result.size; }
		}
		return total;
	}

	async poolHelper(stores: string) {
		if (!this.executable || !this.sessionsRoot || !await this.available(stores)) return;
		this.poolSupported ??= await probeNativeCapability(this.executable, this.poolCapability, stores);
		if (this.poolSupported) return this.executable;
	}

	async share(stores: string, targets: ReadonlyMap<string, ReadonlySet<string> | undefined>, execute: boolean,
		peer?: string | { directory: string; kind: "loose" | "pack" }): Promise<DedupResult | undefined> {
		if (!await this.available(stores) || !this.executable) return;
		const root = privateRoot(stores);
		const pool = typeof peer === "object" ? peer : undefined;
		const siblings = this.sessionsRoot && dirname(dirname(root)) === await realpath(this.sessionsRoot).catch(() => undefined);
		if (pool && (!await this.poolHelper(stores) || await repackPending(pool.directory))) return;
		const capability = pool ? this.poolCapability : peer ? PACK_CAPABILITY : CAPABILITY;
		const source = pool ? [this.sessionsRoot!, pool.directory] : typeof peer === "string" ? [peer] : [];
		let count = 0, size = 0, allocated = 0, index = 0;
		for (const [directory, ids] of targets) {
			checkOperation();
			if (ids?.size === 0) continue;
			reportOperationProgress("核对重复对象库 " + (++index) + "/" + targets.size);
			if (!directory.startsWith(stores + sep)) throw new Error("对象库不在当前快照目录");
			await checkDirectory(directory);
			// 共享会改变源对象的 inode，不能让空闲去重破坏待恢复事务的身份核对。
			if (basename(directory) === "objects" && await repackPending(directory)) continue;
			const meta = await lstat(directory, { bigint: true });
			const salt = randomBytes(16).toString("hex");
			const result = await runSupervisedProcess({
				command: this.executable, cwd: directory,
				args: ["--" + capability, directory, String(meta.dev), String(meta.ino), execute ? "apply" : "preview",
					pool?.kind ?? (siblings ? "siblings" : "local"), salt, ...source, ...(ids ?? [])],
				...operationProcessOptions(3_600_000), outputLimitBytes: 8192, outputOverflow: "terminate",
				diagnosticCommand: "native:dedup-objects",
			});
			if (!result.stopped) throw new GitRunError("git_termination_failed", "去重助手未能确认终止");
			// 子进程在大对象比对中被中止时，只有本次随机暂存名可能遗留，不能扫描或删除其他运行的文件。
			if (execute && (result.outcome !== "exit" || result.code !== 0)) {
				const current = await lstat(directory, { bigint: true }).catch(() => undefined);
				if (current?.dev === meta.dev && current.ino === meta.ino && await realpath(directory) === directory) {
					await unlink(join(directory, ".pi-undo-cow-" + salt)).catch(() => {});
				}
			}
			checkOperation();
			if (result.outcome === "timeout") throw new OperationError("operation_timeout", "去重超时");
			if (result.outcome === "cancelled") throw new OperationError("operation_cancelled", "去重已取消");
			if (result.outcome !== "exit" || result.code !== 0) throw new Error("私有对象去重失败");
			const reply = JSON.parse(result.stdout.toString("utf8"));
			if (reply?.ok === true && reply.unsupported === true) return;
			if (reply?.ok !== true || !Number.isSafeInteger(reply.count) || reply.count < 0 ||
				!Number.isSafeInteger(reply.bytes) || reply.bytes < 0) throw new Error("去重助手回执无效");
			if (pool && this.physical) {
				if (!Number.isSafeInteger(reply.allocated) || reply.allocated < reply.bytes) throw new Error("共享分配量无效");
				allocated += reply.allocated;
			}
			count += reply.count;
			size += reply.bytes;
		}
		return pool && this.physical ? { count, size, allocated } : { count, size };
	}
}
