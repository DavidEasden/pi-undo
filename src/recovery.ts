import { resolve } from "node:path";

import type { CursorMarkerInspection, PendingJournal } from "./journal.ts";
import type { JournalPhase, ManifestId, SessionFileIdentity, SnapshotManifest } from "./model.ts";
import type { RestorePlan, RestoreResult } from "./restore-engine.ts";

export interface JournalRecoveryDependencies {
	readonly sessionIdentity: SessionFileIdentity;
	readonly workspaceIdentity: string;
	readonly getLogicalLeafId: () => string | null;
	readonly loadPending: () => Promise<readonly PendingJournal[]>;
	/** 检查旧事务的整份作用域，不拆分 WAL 或重放已经交给子工作区的路径。 */
	readonly ownedPaths?: (paths: readonly string[]) => Promise<readonly string[]>;
	/** 仅允许严格证明无工作区 mutation 的 foreign PREPARED 空事务被忽略。 */
	readonly assessForeignTransaction?: (journal: PendingJournal) => Promise<boolean>;
	/** 判断 transaction 是否已被完全补偿（mutation 全部 CLEANED 且净效果回到操作前状态），可直接 settle。 */
	readonly assessCompensatedTransaction?: (journal: PendingJournal) => Promise<boolean>;
	/** 仅显式恢复时处理其他会话的遗留事务；调用方始终持有 workspace lock。 */
	readonly recoverForeignTransaction?: (journal: PendingJournal) => Promise<JournalRecoveryResult>;
	/** 显式恢复的保留现场出口：备份并隔离 leaf 已过时的事务，不重放工作区文件。 */
	readonly preserveStaleTransaction?: (journal: PendingJournal) => Promise<void>;
	/** 跨会话恢复只核验 mutation 收敛后的 scope，不重放可能覆盖后续编辑的旧快照。 */
	readonly verifyOnlyAfterMutations?: boolean;
	readonly inspectCursor: (journal: PendingJournal) => Promise<CursorMarkerInspection>;
	readonly finalizeCursor: (journal: PendingJournal, inspection: Extract<CursorMarkerInspection, { kind: "match" }>) => Promise<void>;
	readonly recoverMutations: (
		journal: PendingJournal,
		decision: "rollback" | "roll_forward",
	) => Promise<{ readonly kind: "clean" } | { readonly kind: "conflict"; readonly paths: number }>;
	readonly capture: (scopePaths?: readonly string[]) => Promise<SnapshotManifest>;
	readonly loadManifest: (id: ManifestId) => Promise<SnapshotManifest>;
	readonly planRestore: (
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths?: readonly string[],
	) => Promise<RestorePlan>;
	readonly applyRestore: (
		plan: RestorePlan,
		target: SnapshotManifest,
		operation: { readonly opId: string },
	) => Promise<RestoreResult>;
	readonly settle: (opId: string, phase: Extract<JournalPhase, "COMMITTED" | "ABORTED">) => Promise<void>;
}

export type JournalRecoveryResult =
	| { readonly kind: "clean"; readonly operations: 0 }
	| { readonly kind: "recovered"; readonly operations: number }
	| {
		readonly kind: "locked";
		readonly reason: string;
		readonly operations: number;
		readonly files?: number;
		readonly opId?: string;
	};

/**
 * 根据 durable cursor marker 决定向前补完或回滚。
 * 恢复操作是 set-state 且可重复执行；任何身份或 leaf 证据不一致都 fail closed。
 */
export class JournalRecovery {
	private readonly dependencies: JournalRecoveryDependencies;

	constructor(dependencies: JournalRecoveryDependencies) {
		this.dependencies = dependencies;
	}

	async recover(preloaded?: readonly PendingJournal[]): Promise<JournalRecoveryResult> {
		let recovered = 0;
		let pending: readonly PendingJournal[];
		try {
			pending = preloaded ?? await this.dependencies.loadPending();
		} catch {
			return { kind: "locked", reason: "journal_invalid", operations: recovered };
		}
		if (pending.length === 0) return { kind: "clean", operations: 0 };

		for (const journal of pending) {
			const identityError = this.identityError(journal);
			if (identityError !== "workspace_identity_mismatch" && this.dependencies.ownedPaths !== undefined) {
				const paths = journal.descriptor.scopePaths;
				try {
					if ((await this.dependencies.ownedPaths(paths)).length !== paths.length) {
						return { kind: "locked", operations: recovered, reason: "nested_workspace_conflict", opId: journal.descriptor.opId };
					}
				} catch {
					return { kind: "locked", operations: recovered, reason: "workspace_ownership_unavailable", opId: journal.descriptor.opId };
				}
			}
			if (identityError !== "workspace_identity_mismatch" && journal.preserveCurrent === true) {
				const result = await this.preserveStale(journal, "preserve_current_pending");
				if (result.kind === "locked") return { ...result, operations: recovered };
				recovered += 1;
				continue;
			}
			if (identityError !== null) {
				if (identityError === "session_identity_mismatch") {
					if (await this.settleCompensated(journal)) {
						recovered += 1;
						continue;
					}
					if (await this.canIgnoreForeignTransaction(journal)) continue;
					if (this.dependencies.recoverForeignTransaction !== undefined) {
						let result: JournalRecoveryResult;
						try {
							result = await this.dependencies.recoverForeignTransaction(journal);
						} catch {
							result = { kind: "locked", reason: "foreign_recovery_failed", operations: 0 };
						}
						if (result.kind === "locked") {
							return { ...result, operations: recovered + result.operations, opId: journal.descriptor.opId };
						}
						recovered += result.operations;
						continue;
					}
				}
				return { kind: "locked", reason: identityError, operations: recovered, opId: journal.descriptor.opId };
			}
			// 同一会话（重启或第二窗口）内，完全补偿的事务同样可直接 settle：
			// 工作区义务已全部履行且无 cursor 提交证据，session leaf 位置对
			// ABORTED 终结不构成安全输入，无需通过 leaf 校验。
			if (await this.settleCompensated(journal)) {
				recovered += 1;
				continue;
			}
			let inspection: CursorMarkerInspection;
			try {
				inspection = await this.dependencies.inspectCursor(journal);
			} catch {
				return { kind: "locked", reason: "cursor_inspection_failed", operations: recovered };
			}
			if (inspection.kind === "conflict") {
				return { kind: "locked", reason: "cursor_conflict", operations: recovered };
			}
			const committedLeaf = journal.descriptor.action === "tree" && journal.state.observedLogicalLeaf !== undefined
				? journal.state.observedLogicalLeaf : journal.descriptor.toLogicalLeaf;
			const expectedLeaf = inspection.kind === "match" ? committedLeaf : journal.descriptor.fromLogicalLeaf;
			if (this.dependencies.getLogicalLeafId() !== expectedLeaf) {
				const result = await this.preserveStale(journal, "session_leaf_mismatch");
				if (result.kind === "locked") return { ...result, operations: recovered };
				recovered += 1;
				continue;
			}
			const mutationDecision = inspection.kind === "match" ? "roll_forward" : "rollback";
			let mutationResult: Awaited<ReturnType<JournalRecoveryDependencies["recoverMutations"]>>;
			try {
				mutationResult = await this.dependencies.recoverMutations(journal, mutationDecision);
			} catch {
				return { kind: "locked", reason: "mutation_recovery_failed", operations: recovered };
			}
			if (mutationResult.kind === "conflict") {
				return {
					kind: "locked",
					reason: "mutation_conflict",
					operations: recovered,
					files: mutationResult.paths,
					opId: journal.descriptor.opId,
				};
			}

			try {
				if (journal.descriptor.scopePaths.length > 0) {
					// 仅验证收敛结果时，作用域外的目录无需在文件提交锁内重复读入。
					const paths = journal.descriptor.scopePaths;
					const current = await this.dependencies.capture(this.dependencies.verifyOnlyAfterMutations && !paths.includes(".") ? paths : undefined);
					const targetId = inspection.kind === "match"
						? journal.descriptor.targetManifestId
						: journal.descriptor.rollbackManifestId;
					const target = await this.dependencies.loadManifest(targetId);
					const plan = await this.dependencies.planRestore(current, target, journal.descriptor.scopePaths);
					if (this.dependencies.verifyOnlyAfterMutations === true) {
						if (plan.deletePaths.length > 0 || plan.writePaths.length > 0) {
							return { kind: "locked", reason: "workspace_changed", operations: recovered, opId: journal.descriptor.opId };
						}
					} else {
						const applied = await this.dependencies.applyRestore(
							plan,
							target,
							{ opId: journal.descriptor.opId },
						);
						if (applied.code !== "ok") {
							return { kind: "locked", reason: "restore_failed", operations: recovered };
						}
					}
				}
				if (inspection.kind === "match") {
					await this.dependencies.finalizeCursor(journal, inspection);
				}
				await this.dependencies.settle(
					journal.descriptor.opId,
					inspection.kind === "match" ? "COMMITTED" : "ABORTED",
				);
				recovered += 1;
			} catch {
				return { kind: "locked", reason: "recovery_failed", operations: recovered };
			}
		}
		return { kind: "recovered", operations: recovered };
	}

	private async preserveStale(journal: PendingJournal, reason: string): Promise<JournalRecoveryResult> {
		const preserve = this.dependencies.preserveStaleTransaction;
		if (preserve !== undefined) {
			try {
				await preserve(journal);
				return { kind: "recovered", operations: 1 };
			} catch {
				reason = "preserve_current_failed";
			}
		}
		return { kind: "locked", reason, operations: 0, opId: journal.descriptor.opId };
	}

	private async canIgnoreForeignTransaction(journal: PendingJournal): Promise<boolean> {
		const assess = this.dependencies.assessForeignTransaction;
		if (assess === undefined) return false;
		try {
			return await assess(journal);
		} catch {
			// 评估失败等同于证据不足，保留 foreign identity lock。
			return false;
		}
	}

	/**
	 * 终结完全补偿的 pending transaction（own session 重启/第二窗口与 foreign 会话均适用）。
	 * 调用方持有 workspace lock，pending 非终态事务的 owner 操作已确定性结束；
	 * mutation 义务全部履行且净效果回到操作前状态时，无需触碰工作区即可 settle。
	 * cursor marker 必须缺失——marker 存在意味着操作已提交，与补偿证据矛盾，fail closed。
	 */
	private async settleCompensated(journal: PendingJournal): Promise<boolean> {
		const assess = this.dependencies.assessCompensatedTransaction;
		if (assess === undefined) return false;
		let compensated: boolean;
		try {
			compensated = await assess(journal);
		} catch {
			// 评估失败等同于证据不足，退回原有恢复语义。
			return false;
		}
		if (!compensated) return false;
		let inspection: CursorMarkerInspection;
		try {
			inspection = await this.dependencies.inspectCursor(journal);
		} catch {
			return false;
		}
		if (inspection.kind !== "absent") return false;
		try {
			await this.dependencies.settle(journal.descriptor.opId, "ABORTED");
		} catch {
			return false;
		}
		return true;
	}

	private identityError(journal: PendingJournal): string | null {
		if (journal.descriptor.workspaceIdentity !== this.dependencies.workspaceIdentity) {
			return "workspace_identity_mismatch";
		}
		const observed = journal.descriptor.sessionIdentity;
		const expected = this.dependencies.sessionIdentity;
		if (resolve(observed.path) !== resolve(expected.path) || observed.headerChecksum !== expected.headerChecksum) {
			return "session_identity_mismatch";
		}
		return null;
	}
}
