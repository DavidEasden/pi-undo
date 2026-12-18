import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { FilesystemSnapshotStore } from "./filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "./filesystem-workspace.ts";
import { JournalStore } from "./journal.ts";
import { dedupReport } from "./native-object-dedup.ts";
import { checkOperation, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { SnapshotStore } from "./snapshot-store.ts";
import { bytes, checkDirectory, directoryNames, regularFile, type GlobalStorageMode } from "./storage-maintenance.ts";
import { WorkspaceLockError } from "./workspace-lock.ts";

async function existingDirectory(path: string) {
	const stat = await lstat(path).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!stat) return false;
	await checkDirectory(path);
	return true;
}

/** 历史库可能从未在本进程打开。只核验，不执行恢复，也不沿事务链接访问库外文件。 */
async function transactionsSettled(root: string) {
	const transactionsRoot = join(root, "transactions");
	if (!await existingDirectory(transactionsRoot)) return true;
	const journal = new JournalStore({ transactionsRoot });
	for (const id of await directoryNames(transactionsRoot)) {
		checkOperation();
		const directory = join(transactionsRoot, id);
		await checkDirectory(directory);
		for (const name of ["state.json", "descriptor.json", "restore-plan.json"]) await regularFile(join(directory, name));
		const { state } = await journal.load(id);
		if (state.phase !== "COMMITTED" && state.phase !== "ABORTED") return false;
	}
	return true;
}

export const deduplicateSessions = maintainSessions.bind(undefined, "dedup-all");
export const optimizeSessions = maintainSessions.bind(undefined, "optimize-all");

/** 仅枚举当前 Pi 配置下的标准会话目录。按库而非 JSONL 处理，避免多个会话重复扫描同一份历史。 */
async function maintainSessions(mode: GlobalStorageMode, sessionsRoot: string, execute: boolean, ready: (root: string) => boolean,
	onStore?: (index: number, total: number) => void) {
	checkOperation();
	if (basename(sessionsRoot) !== "sessions") throw new Error("会话根目录无效");
	const sessions = join(await realpath(dirname(sessionsRoot)), "sessions");
	const targets: { root: string; store: SnapshotStore; name: string }[] = [];
	let directories = 0, invalid = 0;
	const entries = await existingDirectory(sessions) ? await directoryNames(sessions) : [];
	for (const entry of entries.sort()) {
		checkOperation();
		if (!entry.startsWith("--") || !entry.endsWith("--")) continue;
		const session = join(sessions, entry), root = join(session, ".pi-undo");
		try {
			await checkDirectory(session);
			if (!await existingDirectory(root)) continue;
			directories++;
		} catch { invalid++; continue; }
		for (const files of [false, true]) {
			try {
				const base = files ? join(root, "files-v1") : root;
				if (files && !await existingDirectory(base)) continue;
				const stores = join(base, "stores");
				if (!await existingDirectory(stores)) continue;
				const store = files ? new FilesystemSnapshotStore(root, new FilesystemDiscovery(), sessions)
					: new SnapshotStore({ storeRoot: root, sessionsRoot: sessions });
				for (const name of (await directoryNames(stores)).sort()) {
					if (/^[a-f0-9]{64}$/.test(name)) targets.push({ root, store, name });
				}
			} catch (error) { rethrowOperationFailure(error); invalid++; }
		}
	}

	const total = { count: 0, size: 0 };
	let before = 0, manifests = 0, saved = 0, temporary = 0, removed = 0, noSharing = 0;
	const skipped = { pending: 0, busy: 0, empty: 0, unsupported: 0, failed: 0 };
	let checked = 0;
	for (const [index, { root, store, name }] of targets.entries()) {
		checkOperation();
		onStore?.(index + 1, targets.length);
		reportOperationProgress("检查快照库");
		try {
			const result = await store.maintainHistoryStore(name, mode, execute, async () => ready(root) && await transactionsSettled(root));
			if (typeof result === "string") { skipped[result]++; continue; }
			checked++;
			if (result.shared) {
				total.count += result.shared.count;
				total.size += result.shared.size;
			} else noSharing++;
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
			if (error instanceof WorkspaceLockError && error.code === "lock_timeout") skipped.busy++;
			else skipped.failed++;
		}
	}
	checkOperation();
	const reasons = [
		skipped.busy && "繁忙 " + skipped.busy, skipped.pending && "待恢复 " + skipped.pending,
		skipped.empty && "空库 " + skipped.empty, skipped.unsupported && "不支持 " + skipped.unsupported,
		skipped.failed && "核验或处理失败 " + skipped.failed,
	].filter(Boolean);
	const optimize = mode === "optimize-all";
	const heading = optimize ? (execute ? "全局优化" : "全局优化预演") : (execute ? "全局去重" : "全局预演");
	// 写时复制不改变逻辑大小，不计入清单和临时文件的净减少量。
	const reduction = saved + removed;
	return [
		heading + " · " + directories + " 个会话目录",
		targets.length ? "已检查 " + checked + "/" + targets.length + " 个快照库" : "未发现快照库",
		optimize && checked && "已检查库逻辑大小 " + bytes(before) + " → " + bytes(before - reduction) +
			(execute ? "，减少 " : "，预计减少 ") + bytes(reduction),
		optimize && checked && (execute ? "已压缩 " : "预计可压缩 ") + manifests + " 份清单，节省 " + bytes(saved),
		optimize && checked && (execute ? "已清理 " : "预计可清理 ") + "Git 临时文件 " + temporary + " 项，" + bytes(removed),
		checked > noSharing && (optimize ? "APFS " : "") + dedupReport(total, execute),
		noSharing > 0 && dedupReport(undefined, execute) + "（" + noSharing + " 个库）",
		!checked && skipped.unsupported && dedupReport(undefined, execute),
		reasons.length && (optimize && skipped.failed ? "未完成 " : "跳过 ") + (targets.length - checked) + " 个库（" + reasons.join("，") + "）",
		optimize && execute && skipped.failed && "失败库可能已部分完成，未计入统计，可重跑",
		invalid && "另有 " + invalid + " 个目录无法核验",
	].filter(Boolean).join(" · ");
}
