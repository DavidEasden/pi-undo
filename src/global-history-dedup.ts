import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { FilesystemSnapshotStore } from "./filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "./filesystem-workspace.ts";
import { JournalStore } from "./journal.ts";
import { dedupReport } from "./native-object-dedup.ts";
import { checkOperation, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { SnapshotStore } from "./snapshot-store.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";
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

/** 仅枚举当前 Pi 配置下的标准会话目录。按库而非 JSONL 处理，避免多个会话重复扫描同一份历史。 */
export async function deduplicateSessions(sessionsRoot: string, execute: boolean, ready: (root: string) => boolean,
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
	const skipped = { pending: 0, busy: 0, empty: 0, unsupported: 0, failed: 0 };
	let checked = 0;
	for (const [index, { root, store, name }] of targets.entries()) {
		checkOperation();
		onStore?.(index + 1, targets.length);
		reportOperationProgress("检查快照库");
		try {
			const result = await store.deduplicateHistoryStore(name, execute, async () => ready(root) && await transactionsSettled(root));
			if (typeof result === "string") { skipped[result]++; continue; }
			checked++;
			total.count += result.count;
			total.size += result.size;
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
	return [
		(execute ? "全局去重" : "全局预演") + " · " + directories + " 个会话目录",
		targets.length ? "已检查 " + checked + "/" + targets.length + " 个快照库" : "未发现快照库",
		checked ? dedupReport(total, execute) : skipped.unsupported && dedupReport(undefined, execute),
		reasons.length && "跳过 " + (targets.length - checked) + " 个库（" + reasons.join("，") + "）",
		invalid && "另有 " + invalid + " 个目录无法核验",
	].filter(Boolean).join(" · ");
}
