import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

import { DeltaMigration, deltaReport } from "./delta-migration.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { deltaStats } from "./history-delta.ts";
import { FilesystemSnapshotStore } from "./filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "./filesystem-workspace.ts";
import { sanitizeDisplayText } from "./diff-view.ts";
import { addRepackStats, repackStats, validateMemory, type RepackStats, type RootReport } from "./git-repack.ts";
import { transactionPath } from "./git-repack-transaction.ts";
import { JournalStore } from "./journal.ts";
import { dedupReport } from "./native-object-dedup.ts";
import { checkOperation, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { activeStores, orphanedHistory } from "./orphaned-history.ts";
import { PhysicalHistory } from "./physical-history.ts";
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
export async function transactionsSettled(root: string, references?: Pick<SlimReferences, "protected">) {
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

async function noRecoveryRecords(root: string) {
	for (const name of ["recovery-backup", "recovery-boundaries"]) {
		const dir = join(root, name);
		if (await existingDirectory(dir) && (await directoryNames(dir)).length) return false;
	}
	return true;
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
	onStore?: (index: number, total: number) => void, memory = 512, details = false, confirmation?: string, registry?: string, exclude?: string) {
	checkOperation();
	validateMemory(memory);
	if (exclude !== undefined && (mode !== "physical-all" || !exclude.trim())) throw new Error("排除项仅适用于全局物理优化");
	if (mode === "orphaned-all") return withRepackLock(() =>
		orphanedHistory(sessionsRoot, execute, confirmation, ready, transactionsSettled, registry));
	if (mode === "delta-all") return withRepackLock(async () => {
		const approvals = new Map<string, string>();
		const scan = (apply: boolean) => scanSessions(mode, sessionsRoot, apply, ready, onStore, memory, details, registry, exclude, approvals);
		const report = await scan(false);
		if (!approvals.size) return execute && confirmation ? "确认码不匹配或已无候选，未执行迁移。\n" + report : report;
		const code = checksum(canonicalJson([...approvals].sort())).slice(0, 16);
		if (execute && confirmation === code) return scan(true);
		return (execute && confirmation ? "确认码不匹配，未执行迁移。\n" : "") + report +
			"\n备份会话并关闭相关窗口后执行：/undo-compact --delta --all --confirm " + code +
			(memory === 512 ? "" : " --memory " + memory);
	});
	const run = () => scanSessions(mode, sessionsRoot, execute, ready, onStore, memory, details, registry, exclude);
	return mode === "physical-all" || mode === "deep-all" || mode === "repack-all" || mode === "slim-all" || mode === "baseline-all" || mode === "cache-all" ? withRepackLock(run) : run();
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
	onStore: ((index: number, total: number) => void) | undefined, memory: number, details: boolean, registry?: string, exclude?: string, approvals?: Map<string, string>) {
	const lines: string[] = [];
	const baseline = mode === "baseline-all", cache = mode === "cache-all";
	const delta = mode === "delta-all";
	const slim = mode === "slim-all" || baseline || delta, usage = mode === "usage-all", repack = mode === "repack-all" || mode === "deep-all";
	const git = repackStats();
	const preview = !execute && process.platform !== "darwin" ? new Map<string, string>() : undefined;
	const packPool = mode === "deep-all" && process.platform === "darwin" ? new Map<string, string>() : undefined;
	let usageBytes = 0;
	if (basename(sessionsRoot) !== "sessions") throw new Error("会话根目录无效");
	const sessions = join(await realpath(dirname(sessionsRoot)), "sessions");
	const targets: { root: string; store: SnapshotStore; name: string }[] = [];
	let directories = 0, invalid = 0;
	const entries = await existingDirectory(sessions) ? await directoryNames(sessions) : [];
	const registryDir = registry ?? join(dirname(sessions), "pi-undo-workspaces-v1");
	const physical = mode === "physical-all" ? new PhysicalHistory(sessions, memory, exclude) : undefined;
	const active = cache || baseline || delta || physical ? await activeStores(registryDir) : undefined;
	const discovery = (slim || cache || physical) && entries.length ? new SlimReferences(undefined, baseline, delta) : undefined;
	const references = slim ? discovery : undefined;
	if (discovery) {
		const sources = await discovery.discover(sessions, physical, cache);
		if (references) {
			await references.readReferences(sources, registryDir);
			if (delta) for (const root of sources.indexes) await transactionsSettled(root, references);
		}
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
		for (const files of mode === "repack-all" || slim || physical ? [false] : [false, true]) {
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

	const failed = new Set<string>();
	const available = async (root: string) => !failed.has(root) && ready(root) && (!active || !(await activeStores(registryDir)).has(checksum(root)));
	const slimTotal = slimStats();
	const deltaTotal = deltaStats();
	const pool = references && !delta ? new SlimPool(sessions, memory) : undefined;
	const total = { count: 0, size: 0 };
	let before = 0, manifests = 0, saved = 0, temporary = 0, removed = 0, noSharing = 0;
	const skipped = { pending: 0, busy: 0, empty: 0, unsupported: 0, failed: 0, excluded: 0 };
	let checked = 0, cached = 0, cacheBytes = 0;
	for (const [index, { root, store, name }] of targets.entries()) {
		checkOperation();
		onStore?.(index + 1, targets.length);
		reportOperationProgress("检查快照库");
		const sessionLabel = physical ? relative(sessions, dirname(root)) : basename(dirname(root));
		const label = sanitizeDisplayText(sessionLabel, 160) + " / " + name.slice(0, 10);
		const report: RootReport | undefined = details ? (id, stats, reason) => {
			const result = physical && !reason ? "Git 逻辑大小 " + bytes(stats.looseBytes + stats.packedBytes)
				: rootDetail(stats, usage, execute, reason);
			lines.push(label + "/" + id.slice(0, 10) + "：" + result);
		} : undefined;
		try {
			if (active?.has(checksum(root))) {
				skipped.busy++;
				if (details) lines.push(label + "：窗口在用");
				continue;
			}
			const readyToMigrate = async () => await available(root) && await transactionsSettled(root, references) &&
				(!delta || await noRecoveryRecords(root));
			const migration = approvals && new DeltaMigration(approvals, execute, async () => {
				await references!.protectIndexes(root);
				return readyToMigrate();
			});
			const history = references && new SlimHistory(references, pool, migration);
			const result = await store.maintainHistoryStore(name, mode, execute, async workspace =>
				(!(baseline || delta || physical) || (!isWithin(sessions, workspace) && !isWithin(workspace, sessions))) &&
				await readyToMigrate(),
				memory, report, packPool, history, physical, preview);
			if (typeof result === "string") {
				skipped[result]++;
				if (details) lines.push(label + "：" + ({ pending: "待恢复", empty: "空库", unsupported: "不支持", excluded: "已排除" })[result]);
				continue;
			}
			checked++;
			if (history) {
				for (const key of Object.keys(slimTotal) as (keyof typeof slimTotal)[]) slimTotal[key] += history.stats[key];
				if (migration) for (const key of Object.keys(deltaTotal) as (keyof typeof deltaTotal)[]) deltaTotal[key] += migration.stats[key];
				if (details) {
					const line = migration?.stats.unmeasured ? "多根或超限，保留 " + history.stats.protected + " 份清单，未统计对象大小"
						: slimReport(history.stats, execute) + (migration ? "，" + deltaReport(migration.stats) : "");
					lines.push(label + "：" + line);
				}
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
			} else if (!physical && !usage && mode !== "repack-all") noSharing++;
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
			if (physical) failed.add(root);
			const busy = error instanceof WorkspaceLockError && error.code === "lock_timeout";
			if (details) lines.push(label + "：" + (busy ? "繁忙" : "快照库核验或处理失败"));
			if (busy) skipped.busy++;
			else skipped.failed++;
		}
	}
	checkOperation();
	const settled = async (root: string) => await available(root) && await transactionsSettled(root);
	const sharing = await pool?.share(execute, settled);
	const physicalReport = await physical?.finish(execute, settled, details ? lines : undefined);
	const reasons = [
		skipped.busy && "繁忙 " + skipped.busy, skipped.pending && "待恢复 " + skipped.pending,
		skipped.empty && "空库 " + skipped.empty, skipped.unsupported && "不支持 " + skipped.unsupported,
		skipped.failed && "核验或处理失败 " + skipped.failed, skipped.excluded && "排除 " + skipped.excluded,
	].filter(Boolean);
	const optimize = mode === "optimize-all" || mode === "deep-all";
	const heading = physical ? "全局 Git 物理优化" + (execute ? "" : "预演") : cache ? "全局恢复缓存清理" + (execute ? "" : "预演") :
		slim ? (delta ? "全局 Git 历史增量迁移" : baseline ? "全局 Git 未变副本精简" : "全局 Git 精简") + (execute ? "" : "预演") : usage ? "全局存储" : repack ? (optimize ? "全局深度优化" : "全局 Git 重打包") + (execute ? "" : "预演")
		: optimize ? (execute ? "全局优化" : "全局优化预演") : (execute ? "全局去重" : "全局预演");
	// 写时复制不改变逻辑大小，不计入清单和临时文件的净减少量。
	const reduction = saved + removed + git.saved;
	const summary = [
		heading + " · " + directories + " 个会话目录",
		targets.length ? "已检查 " + checked + "/" + targets.length + " 个快照库" : "未发现快照库",
		slim && slimReport(slimTotal, execute),
		delta && deltaReport(deltaTotal),
		cache && (execute ? "已回收" : "可回收") + "预制恢复包 " + cached + " 个，" + bytes(cacheBytes),
		physical && checked && "已核验 Git 根库 " + git.databases + " 个，原逻辑大小 " + bytes(git.looseBytes + git.packedBytes),
		sharing, physicalReport,
		physical && exclude && "排除关键词 " + sanitizeDisplayText(exclude, 128),
		physical && skipped.unsupported && "需要支持 dedup-pool-v2 的原生助手和本地 APFS",
		physical && git.skipped && "另跳过不支持或超预算的根库 " + git.skipped + " 个",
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
		(optimize || mode === "dedup-all") && checked > noSharing && (optimize && process.platform === "darwin" ? "APFS " : "") + dedupReport(total, execute),
		noSharing > 0 && dedupReport(undefined, execute) + "（" + noSharing + " 个库）",
		!physical && !checked && skipped.unsupported && dedupReport(undefined, execute),
		reasons.length && (optimize && skipped.failed ? "未完成 " : "跳过 ") + (targets.length - checked) + " 个库（" + reasons.join("，") + "）",
		(optimize || repack || slim || cache || physical) && execute && skipped.failed && "失败库可能已部分完成，未计入统计，可重跑",
		invalid && "另有 " + invalid + " 个目录无法核验",
	].filter(Boolean).join(" · ");
	return [summary, ...lines].join("\n");
}
