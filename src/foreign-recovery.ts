import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { JournalStore, PendingJournal } from "./journal.ts";
import { assertNoSymlinkEscape } from "./path-safety.ts";
import { fingerprintLeaf } from "./quarantine.ts";
import { JournalRecovery, type JournalRecoveryDependencies, type JournalRecoveryResult } from "./recovery.ts";
import { SessionState, type SessionEntry } from "./session-state.ts";

/** 仅由显式 /undo-recover 在 workspace lock 内调用，不切换或改写当前会话。 */
export async function recoverForeignJournal(
	pending: PendingJournal,
	dependencies: JournalRecoveryDependencies,
	journal: JournalStore,
	onBackup: (path: string) => void,
	exactFileModes = false,
): Promise<JournalRecoveryResult> {
	// 新事务即使文件隔离材料已经清理，也可能还有版本头的持久化义务。
	// 先走原会话/游标/现场核验；不能由于 WAL 已 CLEANED 就跳过版本提交。
	const retired = pending.descriptor.writeVersions?.length ? undefined : await journal.retireCleanedTransaction(pending);
	if (retired !== undefined) {
		onBackup(retired);
		return { kind: "recovered", operations: 1 };
	}

	const sessionFile = pending.descriptor.sessionIdentity.path;
	const locked = (reason: string): JournalRecoveryResult => ({
		kind: "locked", reason, operations: 0, opId: pending.descriptor.opId,
	});
	let content: string;
	try {
		const metadata = await lstat(sessionFile);
		if (!metadata.isFile() || metadata.isSymbolicLink()) return locked("foreign_session_unavailable");
		content = await readFile(sessionFile, "utf8");
	} catch {
		return locked("foreign_session_unavailable");
	}
	let state: SessionState;
	try {
		// 不把缺失文件、损坏行或截断尾行当成“没有提交”。
		const [header, ...entries] = content.trimEnd().split("\n").map((line) => JSON.parse(line));
		if (header?.type !== "session") return locked("foreign_session_invalid");
		state = new SessionState({
			getEntries: () => entries,
			getLeafId: () => (entries.at(-1) as SessionEntry | undefined)?.id ?? null,
			getSessionFile: () => sessionFile,
		});
		const identity = await state.getSessionIdentity();
		if (identity === null || resolve(identity.path) !== resolve(sessionFile) ||
			identity.headerChecksum !== pending.descriptor.sessionIdentity.headerChecksum) {
			return locked("foreign_session_changed");
		}
		state.getActiveBranch();
	} catch {
		return locked("foreign_session_invalid");
	}
	const assertSessionUnchanged = async (): Promise<void> => {
		const metadata = await lstat(sessionFile);
		if (!metadata.isFile() || metadata.isSymbolicLink() || await readFile(sessionFile, "utf8") !== content) {
			throw new Error("恢复期间原会话文件已变化");
		}
	};
	const recovery = new JournalRecovery({
		...dependencies,
		sessionIdentity: pending.descriptor.sessionIdentity,
		getLogicalLeafId: () => state.getLogicalLeafId(),
		loadPending: async () => [pending],
		assessForeignTransaction: undefined,
		assessCompensatedTransaction: undefined,
		recoverForeignTransaction: undefined,
		verifyOnlyAfterMutations: true,
		inspectCursor: async (transaction) => {
			await assertSessionUnchanged();
			const inspection = await dependencies.inspectCursor(transaction);
			if (inspection.kind === "match") {
				const cursor = state.getCursor(transaction.descriptor.sessionIdentity);
				if (cursor?.opId !== transaction.descriptor.opId || state.verifyCursorOnCurrentBranch(cursor) !== "match") {
					return { kind: "conflict" };
				}
			}
			return inspection;
		},
		recoverMutations: async (transaction, decision) => {
			await assertSessionUnchanged();
			// native pack 可能部分 CLEANED；这些路径已交还用户，不能因当前 absent
			// 就从 pack 重新创建。先核验全部已完成路径，再允许恢复剩余 mutation。
			const records = await journal.mutationJournal(transaction.descriptor.opId).load();
			let conflicts = 0;
			for (const record of records) {
				if (record.state !== "CLEANED") continue;
				await assertNoSymlinkEscape(transaction.descriptor.workspaceIdentity, record.path);
				const expected = decision === "roll_forward" ? record.targetFingerprint : record.sourceFingerprint;
				if (await fingerprintLeaf(join(transaction.descriptor.workspaceIdentity, record.path), record.path, exactFileModes) !== expected) {
					conflicts += 1;
				}
			}
			if (conflicts > 0) return { kind: "conflict", paths: conflicts };
			return dependencies.recoverMutations(transaction, decision);
		},
		finalizeCursor: async (transaction, inspection) => {
			await assertSessionUnchanged();
			await dependencies.finalizeCursor(transaction, inspection);
		},
	});
	const result = await recovery.recover();
	if (result.kind === "locked" && result.reason === "preserve_current_failed") return result;
	// mutation 已全部安全收敛，但旧快照或 leaf 已过时：保留现场并隔离，不再重放旧快照。
	if (result.kind === "locked") {
		const backup = await journal.retireCleanedTransaction(pending);
		if (backup !== undefined) {
			onBackup(backup);
			return { kind: "recovered", operations: 1 };
		}
	}
	return result;
}
