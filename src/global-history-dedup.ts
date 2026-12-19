import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { checksum } from "./encoding.ts";
import { FilesystemSnapshotStore } from "./filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "./filesystem-workspace.ts";
import { sanitizeDisplayText } from "./diff-view.ts";
import { addRepackStats, repackStats, validateMemory, type RepackStats, type RootReport } from "./git-repack.ts";
import { transactionPath } from "./git-repack-transaction.ts";
import { JournalStore } from "./journal.ts";
import { dedupReport } from "./native-object-dedup.ts";
import { checkOperation, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { activeStores, orphanedHistory } from "./orphaned-history.ts";
import { SlimHistory, slimReport, slimStats } from "./slim-history.ts";
import { SlimPool } from "./slim-pool.ts";
import { SlimReferences } from "./slim-references.ts";
import { isWithin, SnapshotStore } from "./snapshot-store.ts";
import { bytes, checkDirectory, directoryNames, measureStorage, regularFile, type GlobalStorageMode } from "./storage-maintenance.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLock, WorkspaceLockError } from "./workspace-lock.ts";

async function existingDirectory(path: string) {
	const stat = await lstat(path).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!stat) return false;
	await checkDirectory(path);
	return true;
}

/** 历史库可能从未在本进程打开。只核验，不执行恢复，也不沿事务链接访问库外文件。 */
async function transactionsSettled(root: string, references?: Pick<SlimReferences, "protected">) {
	const transactionsRoot = join(root, "transactions");
	if (!await existingDirectory(transactionsRoot)) return true;
	const journal = new JournalStore({ transactionsRoot });
	let settled = true;
	for (const id of await directoryNames(transactionsRoot)) {
		checkOperation();
		const directory = join(transactionsRoot, id);
		await checkDirectory(directory);
		for (const name of ["state.json", "descriptor.json", "restore-plan.json"]) await regularFile(join(directory, name));
		const { state, descriptor } = await journal.load(id);
		references?.protected.add(descriptor.targetManifestId);
		references?.protected.add(descriptor.rollbackManifestId);
		if (state.phase !== "COMMITTED" && state.phase !== "ABORTED") {
			if (!references) return false;
			settled = false;
		}
	}
	return settled;
}

function withRepackLock<T>(run: () => Promise<T>) {
	return new WorkspaceLock().withLock("pi-undo:global-repack-v1", run,
		{ deadlineMs: Date.now() + COMMAND_LOCK_WAIT_MS, label: "全局 Git 维护锁" });
}

/** 只探测本窗口的私有根。没有暂存目录时不读清单、不启动 Git，也不尝试新压缩。 */
export async function resumeSessionRepacks(root: string, workspace: string) {
	const stores = join(root, "stores");
	if (basename(root) !== ".pi-undo" || !await existingDirectory(stores)) return;
	for (const name of await directoryNames(stores)) {
		checkOperation();
		if (!/^[a-f0-9]{64}$/.test(name)) continue;
		const roots = join(stores, name, "roots");
		if (!await existingDirectory(roots)) continue;
		for (const id of await directoryNames(roots)) {
			if (!/^[a-f0-9]{64}$/.test(id)) continue;
			const objects = join(roots, id, "git", "objects");
			if (!await existingDirectory(transactionPath(objects))) continue;
			const store = new SnapshotStore({ storeRoot: root });
			await withRepackLock(() => store.maintainHistoryStore(name, "resume", true,
				async (owner) => owner === workspace && await transactionsSettled(root)));
			break;
		}
	}
}

export const deduplicateSessions = maintainSessions.bind(undefined, "dedup-all");
export const optimizeSessions = maintainSessions.bind(undefined, "optimize-all");

export async function maintainSessions(mode: GlobalStorageMode, sessionsRoot: string, execute: boolean, ready: (root: string) => boolean,
	onStore?: (index: number, total: number) => void, memory = 512, details = false, confirmation?: string, registry?: string) {
	checkOperation();
	validateMemory(memory);
	if (mode === "orphaned-all") return withRepackLock(() =>
		orphanedHistory(sessionsRoot, execute, confirmation, ready, transactionsSettled, registry));
	const run = () => scanSessions(mode, sessionsRoot, execute, ready, onStore, memory, details, registry);
	return mode === "deep-all" || mode === "repack-all" || mode === "slim-all" || mode === "baseline-all" || mode === "cache-all" ? withRepackLock(run) : run();
}

function rootDetail(s: RepackStats, usage: boolean, execute: boolean, reason?: string) {
	const before = s.looseBytes + s.packedBytes;
	if (reason) return (s.databases ? bytes(before) + "，" : "") + "未完成：" + reason +
		(s.saved ? (execute ? "，此前已核验节省 " : "，此前预计节省 ") + bytes(s.saved) : "");
	return [
		usage ? bytes(before) : bytes(before) + " → " + (execute ? "" : "预计 ") + bytes(before - s.saved) +
			"，" + (execute ? "节省 " : "预计节省 ") + bytes(s.saved),
		"候选 " + s.candidates + " 批",
		s.packClones && (execute ? "另已共享 " : "另可共享 ") + s.packClones + " 个完整包（" + bytes(s.cloneBytes) + "）",
		!usage && s.batches && (execute ? "已重打包 " : "预计可重打包 ") + s.batches + " 批",
		s.tooSmall && "另有 " + s.tooSmall + " 批不足 8 MiB",
		s.lowGain && "收益不足 " + s.lowGain + " 批",
		s.shared && "共享或未确认独占 " + s.shared + " 项（" + bytes(s.sharedBytes) + "）",
		s.noHelper && "助手不可用 " + s.noHelper + " 项",
		s.precompressed && "跳过已压缩格式 " + s.precompressed + " 项",
		s.noPath && "无清单路径 " + s.noPath + " 项",
		s.unmatched && "无匹配版本 " + s.unmatched + " 项",
		s.retained && "已成组无新增版本 " + s.retained + " 包",
		s.mixed && "不支持的混合包 " + s.mixed + " 个",
		s.overBudget && "超预算 " + s.overBudget + " 项",
		s.noSpace && "磁盘不足 " + s.noSpace + " 批",
	].filter(Boolean).join("，");
}

/** 仅枚举当前 Pi 配置下的标准会话目录。按库而非 JSONL 处理，避免多个会话重复扫描同一份历史。 */
async function scanSessions(mode: GlobalStorageMode, sessionsRoot: string, execute: boolean, ready: (root: string) => boolean,
	onStore: ((index: number, total: number) => void) | undefined, memory: number, details: boolean, registry?: string) {
	const lines: string[] = [];
	const baseline = mode === "baseline-all", cache = mode === "cache-all";
	const slim = mode === "slim-all" || baseline, usage = mode === "usage-all", repack = mode === "repack-all" || mode === "deep-all";
	const git = repackStats();
	const packPool = mode === "deep-all" && process.platform === "darwin" ? new Map<string, string>() : undefined;
	let usageBytes = 0;
	if (basename(sessionsRoot) !== "sessions") throw new Error("会话根目录无效");
	const sessions = join(await realpath(dirname(sessionsRoot)), "sessions");
	const targets: { root: string; store: SnapshotStore; name: string }[] = [];
	let directories = 0, invalid = 0;
	const entries = await existingDirectory(sessions) ? await directoryNames(sessions) : [];
	const registryDir = registry ?? join(dirname(sessions), "pi-undo-workspaces-v1");
	const active = cache || baseline ? await activeStores(registryDir) : undefined;
	const discovery = (slim || cache) && entries.length ? new SlimReferences(undefined, baseline) : undefined;
	const references = slim ? discovery : undefined;
	if (discovery) {
		const sources = await discovery.discover(sessions);
		if (references) await references.readReferences(sources, registryDir);
	}
	const roots = discovery?.roots ?? entries.filter(n => n.startsWith("--") && n.endsWith("--")).map(n => join(sessions, n, ".pi-undo"));
	for (const root of roots.sort()) {
		checkOperation();
		const session = dirname(root);
		try {
			await checkDirectory(session);
			if (!await existingDirectory(root)) continue;
			if (usage) usageBytes += (await measureStorage(root)).total;
			directories++;
		} catch (error) { rethrowOperationFailure(error); invalid++; continue; }
		for (const files of mode === "repack-all" || slim ? [false] : [false, true]) {
			try {
				const base = files ? join(root, "files-v1") : root;
				if (files && !await existingDirectory(base)) continue;
				const stores = join(base, "stores");
				if (!await existingDirectory(stores)) continue;
				if (cache && !await existingDirectory(join(base, "durable-cache"))) continue;
				const store = files ? new FilesystemSnapshotStore(root, new FilesystemDiscovery(), sessions)
					: new SnapshotStore({ storeRoot: root, sessionsRoot: sessions });
				for (const name of (await directoryNames(stores)).sort()) {
					if (/^[a-f0-9]{64}$/.test(name)) targets.push({ root, store, name });
				}
			} catch (error) { rethrowOperationFailure(error); invalid++; }
		}
	}

	const available = async (root: string) => ready(root) && (!active || !(await activeStores(registryDir)).has(checksum(root)));
	const slimTotal = slimStats();
	const pool = references && new SlimPool(sessions, memory);
	const total = { count: 0, size: 0 };
	let before = 0, manifests = 0, saved = 0, temporary = 0, removed = 0, noSharing = 0;
	const skipped = { pending: 0, busy: 0, empty: 0, unsupported: 0, failed: 0 };
	let checked = 0, cached = 0, cacheBytes = 0;
	for (const [index, { root, store, name }] of targets.entries()) {
		checkOperation();
		onStore?.(index + 1, targets.length);
		reportOperationProgress("检查快照库");
		const label = sanitizeDisplayText(basename(dirname(root)), 160) + " / " + name.slice(0, 10);
		const report: RootReport | undefined = details ? (id, stats, reason) => {
			lines.push(label + "/" + id.slice(0, 10) + "：" + rootDetail(stats, usage, execute, reason));
		} : undefined;
		try {
			if (active?.has(checksum(root))) {
				skipped.busy++;
				if (details) lines.push(label + "：窗口在用");
				continue;
			}
			const history = references && pool && new SlimHistory(references, pool);
			const result = await store.maintainHistoryStore(name, mode, execute, async workspace =>
				(!baseline || (!isWithin(sessions, workspace) && !isWithin(workspace, sessions))) &&
				await available(root) && await transactionsSettled(root, references),
				memory, report, packPool, history);
			if (typeof result === "string") {
				skipped[result]++;
				if (details) lines.push(label + "：" + ({ pending: "待恢复", empty: "空库", unsupported: "不支持" })[result]);
				continue;
			}
			checked++;
			if (history) {
				for (const key of Object.keys(slimTotal) as (keyof typeof slimTotal)[]) slimTotal[key] += history.stats[key];
				if (details) lines.push(label + "：" + slimReport(history.stats, execute));
				continue;
			}
			if ("cache" in result) {
				cached += result.cache.count;
				cacheBytes += result.cache.size;
				if (details) lines.push(label + "：预制恢复包 " + result.cache.count + " 个，" + bytes(result.cache.size));
				continue;
			}
			if (result.git) addRepackStats(git, result.git);
			if (result.shared) {
				total.count += result.shared.count;
				total.size += result.shared.size;
			} else if (!usage && mode !== "repack-all") noSharing++;
			if (result.optimization) {
				const stats = result.optimization;
				before += stats.before;
				manifests += stats.compact.count;
				saved += stats.compact.saved;
				temporary += stats.temporary.count;
				removed += stats.temporary.size;
			}
		} catch (error) {
			rethrowOperationFailure(error);
			const busy = error instanceof WorkspaceLockError && error.code === "lock_timeout";
			if (details) lines.push(label + "：" + (busy ? "繁忙" : "快照库核验或处理失败"));
			if (busy) skipped.busy++;
			else skipped.failed++;
		}
	}
	checkOperation();
	const sharing = await pool?.share(execute, async root => await available(root) && await transactionsSettled(root));
	const reasons = [
		skipped.busy && "繁忙 " + skipped.busy, skipped.pending && "待恢复 " + skipped.pending,
		skipped.empty && "空库 " + skipped.empty, skipped.unsupported && "不支持 " + skipped.unsupported,
		skipped.failed && "核验或处理失败 " + skipped.failed,
	].filter(Boolean);
	const optimize = mode === "optimize-all" || mode === "deep-all";
	const heading = cache ? "全局恢复缓存清理" + (execute ? "" : "预演") :
		slim ? (baseline ? "全局 Git 未变副本精简" : "全局 Git 精简") + (execute ? "" : "预演") : usage ? "全局存储" : repack ? (optimize ? "全局深度优化" : "全局 Git 重打包") + (execute ? "" : "预演")
		: optimize ? (execute ? "全局优化" : "全局优化预演") : (execute ? "全局去重" : "全局预演");
	// 写时复制不改变逻辑大小，不计入清单和临时文件的净减少量。
	const reduction = saved + removed + git.saved;
	const summary = [
		heading + " · " + directories + " 个会话目录",
		targets.length ? "已检查 " + checked + "/" + targets.length + " 个快照库" : "未发现快照库",
		slim && slimReport(slimTotal, execute),
		cache && (execute ? "已回收" : "可回收") + "预制恢复包 " + cached + " 个，" + bytes(cacheBytes),
		sharing,
		usage && "会话私有目录合计 " + bytes(usageBytes),
		(usage || repack) && "Git " + (repack ? "重打包前 " : "") + git.databases + " 个根库，松散对象 " + git.loose + " 个（" + bytes(git.looseBytes) +
			"），包 " + git.packs + " 个（" + bytes(git.packedBytes) + "），共 " + bytes(git.looseBytes + git.packedBytes) +
			"，大对象 " + git.large + " 个，候选 " + git.candidates + " 批",
		usage && "库内去重后原始大小 " + bytes(git.rawBytes) + "，已用差量的对象 " + git.deltas + " 个",
		repack && (execute ? "已重打包 " : "预计可重打包 ") + git.batches + " 批（流式差量 " + git.pairs +
			" 个），" + (execute ? "节省 " : "预计节省 ") + bytes(git.saved) + "，预算 " + memory + " MiB",
		git.packClones && "APFS " + (execute ? "已共享 " : "预计可共享 ") + git.packClones +
			" 个完整 Git 包，逻辑大小 " + bytes(git.cloneBytes) + "（不计入逻辑减量）",
		(usage || repack) && git.skipped > 0 && "跳过不支持或超预算的 Git 根库 " + git.skipped + " 个",
		(usage || repack) && git.shared > 0 && "保留可能共享或无法核验的文件 " + git.shared + " 个",
		(usage || repack) && git.precompressed > 0 && "跳过含已压缩格式的对象或包 " + git.precompressed + " 项",
		(usage || repack) && git.noHelper > 0 && "助手不可用 " + git.noHelper + " 项",
		(usage || repack) && git.limited > git.noHelper && "受格式、预算或可用空间限制 " + (git.limited - git.noHelper) + " 项",
		repack && git.lowGain > 0 && "收益不足 " + git.lowGain + " 批",
		optimize && checked && "已检查库逻辑大小 " + bytes(before) + " → " + bytes(before - reduction) +
			(execute ? "，减少 " : "，预计减少 ") + bytes(reduction),
		optimize && checked && (execute ? "已压缩 " : "预计可压缩 ") + manifests + " 份清单，节省 " + bytes(saved),
		optimize && checked && (execute ? "已清理 " : "预计可清理 ") + "Git 临时文件 " + temporary + " 项，" + bytes(removed),
		(optimize || mode === "dedup-all") && checked > noSharing && (optimize ? "APFS " : "") + dedupReport(total, execute),
		noSharing > 0 && dedupReport(undefined, execute) + "（" + noSharing + " 个库）",
		!checked && skipped.unsupported && dedupReport(undefined, execute),
		reasons.length && (optimize && skipped.failed ? "未完成 " : "跳过 ") + (targets.length - checked) + " 个库（" + reasons.join("，") + "）",
		(optimize || repack || slim || cache) && execute && skipped.failed && "失败库可能已部分完成，未计入统计，可重跑",
		invalid && "另有 " + invalid + " 个目录无法核验",
	].filter(Boolean).join(" · ");
	return [summary, ...lines].join("\n");
}
