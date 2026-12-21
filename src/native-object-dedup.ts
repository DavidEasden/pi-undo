import { randomBytes } from "node:crypto";
import { lstat, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { checkPack, loosePath, OID, packBase } from "./git-object-analysis.ts";
import { repackPending } from "./git-repack-transaction.ts";
import { GitRunError, runSupervisedProcess } from "./git-runner.ts";
import { probeNativeCapability } from "./native-capabilities.ts";
import { nativeExecutable } from "./native-restore.ts";
import { isSessionFork, shareObjects } from "./object-pool.ts";
import { checkOperation, OperationError, operationProcessOptions, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { allowsApfsAcceleration } from "./platform-fs.ts";
import { bytes, checkDirectory, directoryNames } from "./storage-maintenance.ts";

const CAPABILITY = "dedup-objects-v1";
const PACK_CAPABILITY = "dedup-packs-v1";
const POOL_CAPABILITY = "dedup-pool-v1";
const SKIPPED = "已跳过去重：当前会话位置、卷或原生助手不支持安全共享";
const MAX_IDLE_OBJECTS = 128;
export const IDLE_MIN_BYTES = 128 * 1024;

export interface DedupResult { readonly count: number; readonly size: number; readonly allocated?: number }

function privateRoot(stores: string) {
	const base = dirname(stores);
	return basename(base) === "files-v1" ? dirname(base) : base;
}

export { isSessionFork };

export function dedupReport(result: DedupResult | undefined, execute: boolean) {
	return result ? (execute ? "已共享 " : "预计可共享 ") + result.count + " 个对象，逻辑大小 " + bytes(result.size) : SKIPPED;
}

/** 只排队近期捕获的库内对象名；空闲时才查询卷、共享索引和物理对象。 */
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
		if ((process.platform === "darwin" ? !this.executable || this.supported === false : !this.sessionsRoot) ||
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
		if (!targets.size) return;
		if (process.platform !== "darwin") {
			try { await this.share(stores, targets, true); }
			catch (error) { rethrowOperationFailure(error); }
			return;
		}
		await this.run(stores, targets, true);
		// 子会话仍持有独立对象。只对新发布的大文件尝试从本项目主库写时复制，不建立跨库读取依赖。
		if (this.sessionsRoot && basename(dirname(stores)) === ".pi-undo") {
			try { await this.shareWithProject(stores, store, targets); }
			catch (error) { rethrowOperationFailure(error); }
		}
	}

	private async shareWithProject(stores: string, store: string, targets: Map<string, ReadonlySet<string> | undefined>) {
		const sessions = await realpath(this.sessionsRoot!);
		const [project, ...child] = relative(sessions, dirname(dirname(stores))).split(sep);
		if (basename(sessions) !== "sessions" || !project || !/^--.+--$/.test(project) || child.includes(".pi-undo") ||
			(!/^run-\d+$/.test(child.at(-1) ?? "") && !isSessionFork(child))) return;
		const main = join(sessions, project, ".pi-undo", "stores");
		const pool = new NativeObjectDedup(sessions, this.executable, true);
		if (!await pool.poolHelper(stores)) return;
		const names = async (directory: string, first: string) => {
			const list = (await directoryNames(directory)).filter(n => /^[a-f0-9]{64}$/.test(n));
			return list.includes(first) ? [first, ...list.filter(n => n !== first)] : list;
		};
		// 优先尝试相同库和根；worktree 身份不同时按对象名寻找，限制后台探测量。
		let budget = 512, batches = 8;
		for (const name of (await names(main, store)).slice(0, 8)) {
			const roots = join(main, name, "roots");
			for (const [directory, ids] of targets) {
				if (!ids?.size) continue;
				const key = basename(dirname(dirname(directory)));
				for (const root of (await names(roots, key)).slice(0, 64)) {
					checkOperation();
					const peer = join(roots, root, "git", "objects");
					await checkDirectory(peer);
					const matches = new Set<string>();
					for (const id of ids) {
						if (budget-- <= 0) break;
						if (OID.test(id) && (await lstat(loosePath(peer, id)).catch(() => undefined))?.isFile()) matches.add(id);
					}
					if (matches.size) {
						await pool.share(stores, new Map([[directory, matches]]), true, { directory: peer, kind: "loose" });
						batches--;
					}
					if (budget <= 0 || !batches) return;
				}
			}
		}
	}

	/** 执行与预演均由调用方持有当前库的写锁。只允许默认会话布局跨会话只读查找。 */
	async run(stores: string, targets: ReadonlyMap<string, ReadonlySet<string> | undefined>, execute: boolean) {
		return dedupReport(await this.share(stores, targets, execute), execute);
	}

	async available(stores: string) {
		checkOperation();
		if (basename(privateRoot(stores)) !== ".pi-undo" || process.env.PI_UNDO_DISABLE_NATIVE === "1") return false;
		if (process.platform !== "darwin") {
			if (!this.sessionsRoot || this.physical) return false;
			const sessions = await realpath(this.sessionsRoot).catch(() => undefined);
			return !!sessions && basename(sessions) === "sessions" && privateRoot(stores).startsWith(sessions + sep + "--");
		}
		if (!this.executable || !await allowsApfsAcceleration(stores)) return false;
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
		if (process.platform !== "darwin" || !this.executable || !this.sessionsRoot || !await this.available(stores)) return;
		this.poolSupported ??= await probeNativeCapability(this.executable, this.poolCapability, stores);
		if (this.poolSupported) return this.executable;
	}

	async share(stores: string, targets: ReadonlyMap<string, ReadonlySet<string> | undefined>, execute: boolean,
		peer?: string | { directory: string; kind: "loose" | "pack" }, preview?: Map<string, string>): Promise<DedupResult | undefined> {
		if (!await this.available(stores)) return;
		if (process.platform !== "darwin") {
			if (peer || !this.sessionsRoot) return;
			const selected = new Map<string, ReadonlySet<string> | undefined>();
			for (const [dir, ids] of targets) {
				if (!dir.startsWith(stores + sep)) throw new Error("对象库不在当前快照目录");
				if (basename(dir) === "objects" && await repackPending(dir)) continue;
				selected.set(dir, ids);
			}
			return shareObjects(this.sessionsRoot, selected, execute ? {} : { preview: preview ?? new Map() });
		}
		if (!this.executable) return;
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
