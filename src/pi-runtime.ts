import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { OriginReader } from "./fragment-lineage.ts";
import { FRAGMENT_BYTES } from "./text-fragments.ts";
import { readLeafEntries } from "./diff-view.ts";
import { AfterManifestIndex } from "./after-manifest-index.ts";
import { IdleMaintenance } from "./idle-maintenance.ts";
import { FilesystemSnapshotStore } from "./filesystem-snapshot-store.ts";
import { fileTopology, FilesystemDiscovery } from "./filesystem-workspace.ts";
import { bindSnapshotBackend, recordedSnapshotBackend, sessionPrivateRoot } from "./snapshot-backend.ts";
import { changesNeedFullCapture, prepareSettlementScope } from "./settlement-scope.ts";
import { writeJsonAtomic } from "./atomic-fs.ts";

import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
	UndoControllerImpl,
	isCheckpointAfterPending,
	type CaptureBaselineOptions,
	type ControllerDependencies,
	type ControllerInitialState,
	type SettlementDiagnostic,
} from "./controller.ts";
import { finalizeDurablePack, hasDurablePack, loadDurablePack } from "./durable-pack.ts";
import { assertCursor, canonicalJson, checksum, sameWorkspaceSnapshot } from "./encoding.ts";
import { asFileRedo, preservesFileRedo, projectHistory } from "./history-projection.ts";
import { JournalStore, finalizeCursorMarker, inspectCursorMarkers, type PendingJournal } from "./journal.ts";
import type { CheckpointRecord, ManifestId, PathVersion, SessionFileIdentity, SnapshotManifest } from "./model.ts";
import {
	cleanupPackedMutations,
	materializePackedMutationJournal,
	recoverPackedMutations,
} from "./packed-recovery.ts";
import { JournalRecovery, type JournalRecoveryDependencies } from "./recovery.ts";
import { recoverForeignJournal } from "./foreign-recovery.ts";
import { loadRecoveryBoundary, persistRecoveryBoundary, preserveStaleTransaction } from "./preserved-recovery.ts";
import { QuarantineManager } from "./quarantine.ts";
import { assertNoSymlinkParents, pathSetsOverlap } from "./path-safety.ts";
import { RestoreEngine } from "./restore-engine.ts";
import { emptyScopeTopology, RootDiscovery, type RootTopology } from "./root-discovery.ts";
import { DurableCursorWriter, SessionState, type SessionEntrySource } from "./session-state.ts";
import { SnapshotStore, type CaptureDiagnostic } from "./snapshot-store.ts";
import { StatusReporter } from "./status-reporter.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLock, WorkspaceLockError } from "./workspace-lock.ts";
import { WorkspaceOwnership } from "./workspace-ownership.ts";
import { SessionFileWrites, type FileImage } from "./session-file-writes.ts";
import { reconcileToolChanges, verifyWorktreeMerge } from "./worktree-checkpoint.ts";
import { settleToolWrites, treeWriteScope, WriteConflict } from "./write-checkpoint.ts";
import { admitManualFiles, fileStamp, freezeManualDraft, manualObservationConflicts } from "./manual-checkpoint.ts";
import { WriteProofError } from "./write-proof-error.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { allCompleted, checkOperation, configuredTimeout, currentOperationContext, isUnconfirmedExit, operationHasUnconfirmedExit, rethrowOperationFailure, runWithOperationContext, withRecoveryBudget, type ProcessDiagnostic } from "./operation-context.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

export interface PiUndoRecoveryOptions {
	readonly recoverForeignSessions?: boolean;
	/** 旧任务安全退出后首次取登记锁时起算，跨运行时交接共用。 */
	readonly lockDeadline?: () => number;
	/** 宿主接入工具回执时，首次实际文件捕获才需要发现 Git 根。 */
	readonly deferRootDiscovery?: boolean;
	/** SDK 宿主可指定共用的私有登记目录；命令行默认取同一 Pi 配置目录。 */
	readonly workspaceRegistryDir?: string;
}

export function createPiUndoRuntime(context: ExtensionContext, pi: ExtensionAPI, options: PiUndoRecoveryOptions = {}) {
	return withRecoveryBudget(() => initializePiUndoRuntime(context, pi, options));
}

async function initializePiUndoRuntime(context: ExtensionContext, pi: ExtensionAPI, options: PiUndoRecoveryOptions) {
	const manager = context.sessionManager;
	const reporter = new StatusReporter(context);
	const sessionState = sessionStateFor(manager);
	const sessionIdentity = await sessionState.getSessionIdentity() ?? volatileSessionIdentity(manager, context.cwd);
	const manualSessionBound = async () => {
		const current = await sessionState.getSessionIdentity();
		return current !== null && sameIdentity(current, sessionIdentity);
	};
	const privateRoot = await sessionPrivateRoot(manager.getSessionFile(), manager.getSessionDir(), context.cwd, sessionIdentity);
	const backend = await bindSnapshotBackend(privateRoot, context.cwd, sessionIdentity, manager.getEntries());
	const recoveryDeadline = options.recoverForeignSessions ? options.lockDeadline?.() ?? Date.now() + COMMAND_LOCK_WAIT_MS : undefined;
	const ownership = await WorkspaceOwnership.open(
		options.workspaceRegistryDir ?? join(getAgentDir(), "pi-undo-workspaces-v1"), context.cwd, privateRoot, recoveryDeadline,
	);
	const discovery = backend === "files" ? new FilesystemDiscovery() : new RootDiscovery();
	const emptyTopology = backend === "files" ? fileTopology(ownership.workspace) : emptyScopeTopology(ownership.workspace);
	const initialTopology = options.deferRootDiscovery ? emptyTopology : await discovery.discover(context.cwd);
	if (initialTopology.workspaceIdentity !== ownership.workspace) {
		await discovery.dispose();
		throw new Error("workspace_identity_changed：登记与根发现期间工作区身份发生变化");
	}
	const ownedPaths = (paths: readonly string[]) => ownership.ownedPaths(paths);
	// 使用工具回执的宿主直到首次可写工具才扫描；其他宿主沿用启动拓扑和常驻缓存预热。
	if (!options.deferRootDiscovery) discovery.warmScanCache(initialTopology.workspaceIdentity);
	const store: SnapshotStore = discovery instanceof FilesystemDiscovery
		? new FilesystemSnapshotStore(privateRoot, discovery)
		: new SnapshotStore({ storeRoot: privateRoot, discovery });
	// 工具窗口内每侧的真实 HEAD 独立绑定快照，不能从当前 HEAD 或按拓扑 fingerprint 覆盖的缓存倒推。
	const toolTopologies = new WeakMap<SnapshotManifest, RootTopology>();
	const writes = new SessionFileWrites(ownership, store.exactFileModes === true, () => capture(),
		(a, b) => dependencies.changedPaths(a, b), async (a, b, paths, excluded) => {
			const [left, right] = await allCompleted([store.loadManifest(a, { immutable: true }), store.loadManifest(b, { immutable: true })] as const);
			return manualObservationConflicts(restore, left, right, paths, excluded);
		}, (signal) => controller!.beforeFileTool(signal), backend === "git"
			? (run, a, b, unknown, sibling) => verifyWorktreeMerge(discovery, store, ownership, run, a, b, toolTopologies.get(a), toolTopologies.get(b), unknown, sibling)
			: undefined, backend === "git" ? discovery : undefined, backend === "git" ? {
			path: join(privateRoot, "worktree-receipts", checksum(canonicalJson(sessionIdentity)) + ".json"),
			active: (id) => typeof id === "string" && controller?.listCheckpoints().at(-1)?.checkpointId === id,
		} : undefined);
	let proofEnabled = false;
	const afterIndex = new AfterManifestIndex(privateRoot, store);
	const restore = new RestoreEngine({ workspaceRoot: context.cwd, store, discovery });
	const journal = new JournalStore({ transactionsRoot: join(privateRoot, "transactions") });
	const cursorWriter = new DurableCursorWriter();
	const workspaceLock = new WorkspaceLock();
	let commandContext: ExtensionCommandContext | undefined;
	let internalNavigation = false;
	// 输入基线使用的 topology 只缓存最近几份；作用域结算在文件级变化时直接复用，
	// 不重新执行目录发现。fingerprint 失效时回退完整结算。
	const captureTopologies = new Map<string, RootTopology>();
	// 完整 after 的独立索引绑定原 checkpoint；不在后台修改 session 分支。
	const resolvedAfter = new Map<string, ManifestId>();
	let maintenanceTopology = initialTopology;
	const rememberTopology = (topology: RootTopology): RootTopology => {
		captureTopologies.delete(topology.fingerprint);
		captureTopologies.set(topology.fingerprint, topology);
		maintenanceTopology = topology;
		while (captureTopologies.size > 8) {
			const oldest = captureTopologies.keys().next().value;
			if (oldest === undefined) break;
			captureTopologies.delete(oldest);
		}
		return topology;
	};
	const capture = async (scopePaths?: readonly string[], onWorkspaceObserved?: () => void) => {
		await ownership.checkIdentity();
		const topology = rememberTopology(await discovery.discover(context.cwd));
		if (topology.workspaceIdentity !== initialTopology.workspaceIdentity) {
			throw new Error("workspace_identity_changed: workspace root canonical path changed; run /undo-recover");
		}
		const manifest = await store.capture(topology, scopePaths, {
			onWorkspaceObserved, topologyAlreadyValidated: true,
			// 此处刚完成 discover；工具链结算另按实际写入凭据核对范围，
			// post-capture topology 校验在锁内是冗余的，跳过以节省一次全量目录扫描。
			skipPostTopologyCheck: true,
		});
		toolTopologies.set(manifest, topology);
		return manifest;
	};
	let sessionOnlyId: ManifestId | undefined;
	const captureSessionOnly = async () => {
		await ownership.checkIdentity();
		if (await realpath(context.cwd) !== ownership.workspace) throw new Error("workspace_identity_changed：工作区别名已重定向");
		if (sessionOnlyId) return store.loadManifest(sessionOnlyId, { immutable: true });
		// 真实落盘的空作用域清单，可供 /diff、重启和游标使用；不借用旧的完整快照冒充当前状态。
		const manifest = await store.capture(emptyTopology, [], {
			topologyAlreadyValidated: true, skipPostTopologyCheck: true, persistLeafCache: false,
		});
		sessionOnlyId = manifest.manifestId;
		return manifest;
	};
	const captureBaseline = async (
		baseline: SnapshotManifest,
		onDiagnostics?: (diagnostic: CaptureDiagnostic) => void,
		onTiming?: (phase: string, durationMs: number) => void,
		options: CaptureBaselineOptions = {},
		onWorkspaceObserved?: () => void,
	) => {
		await ownership.checkIdentity();
		const discoveryStartedAt = performance.now();
		let topology: RootTopology;
		try {
			topology = await discovery.discover(context.cwd, "settled-capture");
		} finally {
			try { onTiming?.("settled.rootDiscovery", performance.now() - discoveryStartedAt); } catch { /* diagnostics must not affect capture */ }
		}
		if (topology.workspaceIdentity !== initialTopology.workspaceIdentity) {
			throw new Error("workspace_identity_changed: workspace root canonical path changed; run /undo-recover");
		}
		rememberTopology(topology);
		return store.captureBaseline(topology, baseline, undefined, {
			onWorkspaceObserved, topologyAlreadyValidated: true,
			deferMaintenance: true,
			...(options.skipBaselineProbe === true ? { skipBaselineProbe: true } : {}),
			// captureBaselineWithWorkspaceLock 已持有工作区独占锁，且此处刚完成 discover；
			// post-capture topology 校验在锁内是冗余的，跳过以节省一次全量目录扫描。
			skipPostTopologyCheck: true,
			onDiagnostics,
			onTiming,
		});
	};
	const recoveryBackups: string[] = [];
	let preservedCurrent = false;
	let historyBoundary: string | null | undefined;
	const readCursor = (pending: PendingJournal) => inspectCursorMarkers(pending.descriptor.sessionIdentity.path, pending.descriptor,
		pending.descriptor.action === "tree" && pending.state.observedLogicalLeaf !== undefined
			? pending.state.observedLogicalLeaf : pending.descriptor.toLogicalLeaf);
	const cursorStamp = () => fileStamp(dirname(sessionIdentity.path), basename(sessionIdentity.path), true);
	const cursorReads = new WeakMap<PendingJournal, { stamp: string; value: Awaited<ReturnType<typeof readCursor>> }>();
	const recoveryDependencies: JournalRecoveryDependencies = {
		// WAL/pack 已按逐项证据收敛；包括旧事务在内，不能再拿当前工作区做“差什么补什么”的覆盖。
		verifyOnlyAfterMutations: true,
		sessionIdentity,
		workspaceIdentity: initialTopology.workspaceIdentity,
		getLogicalLeafId: () => sessionStateFor(manager).getLogicalLeafId(),
		ownedPaths,
		loadPending: async () => {
			const relevant: PendingJournal[] = [];
			for (const pending of await journal.loadPending()) {
				const { sessionIdentity: owner, workspaceIdentity: root, scopePaths } = pending.descriptor;
				if ((owner.path !== sessionIdentity.path || owner.headerChecksum !== sessionIdentity.headerChecksum) &&
					await ownership.isDisjointJournal(root, scopePaths) && await journal.hasBoundMutationScope(pending)) continue;
				relevant.push(pending);
			}
			return relevant;
		},
		assessForeignTransaction: (pending) => journal.isInertForeignPrepared(pending),
		assessCompensatedTransaction: (pending) => journal.isFullyCompensated(pending),
		...(options.recoverForeignSessions === true ? {
			preserveStaleTransaction: async (pending: PendingJournal) => {
				const owner = await recordedSnapshotBackend(privateRoot, pending.descriptor.sessionIdentity) ?? "git";
				recoveryBackups.push(await preserveStaleTransaction(pending, journal, async () => {
					await persistRecoveryBoundary(privateRoot, sessionIdentity, manager.getEntries().at(-1)?.id ?? null);
				}, owner === "files" && process.platform !== "win32"));
				preservedCurrent = true;
			},
		} : {}),
		inspectCursor: async (pending) => {
			const prepared = cursorReads.get(pending);
			if (prepared && await cursorStamp() === prepared.stamp) return prepared.value;
			return readCursor(pending);
		},
		finalizeCursor: (pending, inspection) => finalizeCursorMarker(
			pending.descriptor.sessionIdentity.path,
			pending.descriptor,
			inspection,
			pending.descriptor.action === "tree" && pending.state.observedLogicalLeaf !== undefined
				? pending.state.observedLogicalLeaf : pending.descriptor.toLogicalLeaf,
		),
		recoverMutations: async (pending, decision) => {
			if (pending.descriptor.writeVersions) {
				const conflicts = await ownership.versions.conflicts(pending.descriptor.writeVersions, decision === "roll_forward");
				if (conflicts.length) return { kind: "conflict" as const, paths: conflicts.length };
			}
			const mutationJournal = journal.mutationJournal(pending.descriptor.opId);
			if (await hasDurablePack(mutationJournal)) {
				const pack = await loadDurablePack(mutationJournal, pending.descriptor.planDigest, true);
				await ownership.assertOwned(pack.paths());
				const result = await recoverPackedMutations({
					exactFileModes: store.exactFileModes,
					workspaceRoot: context.cwd,
					journal: mutationJournal,
					planDigest: pending.descriptor.planDigest,
					decision,
					retainArtifacts: decision === "roll_forward",
				});
				if (result.kind === "clean" && decision === "roll_forward") {
					await finalizeDurablePack(mutationJournal, context.cwd, { exactFileModes: store.exactFileModes });
					await cleanupPackedMutations({
						exactFileModes: store.exactFileModes,
						workspaceRoot: context.cwd,
						journal: mutationJournal,
						planDigest: pending.descriptor.planDigest,
					});
				}
				return result;
			}
			const quarantine = new QuarantineManager({ workspaceRoot: context.cwd, journal: mutationJournal, exactFileModes: store.exactFileModes });
			try {
				const loaded = await mutationJournal.load();
				const scopePaths = pending.descriptor.scopePaths;
				if (loaded.some((record) => !scopePaths.some((scope) =>
					scope === "." || record.path === scope || record.path.startsWith(`${scope}/`)
				))) {
					throw new Error("mutation journal path 超出 descriptor scope");
				}
				const records = loaded.filter((record) => record.state !== "CLEANED");
				if (decision === "rollback") records.reverse();
				for (const record of records) {
					if (decision === "rollback") {
						await quarantine.restoreMutation(record);
						continue;
					}
					await quarantine.rollForwardMutation(record);
					const latest = await mutationJournal.loadOrdinal(record.ordinal);
					if (latest === undefined) throw new Error("mutation ordinal 在恢复期间丢失");
					await quarantine.cleanupMutation(latest);
				}
				await mutationJournal.assertCleaned();
				return { kind: "clean" } as const;
			} catch {
				const active = await mutationJournal.load().catch(() => []);
				return {
					kind: "conflict" as const,
					paths: Math.max(1, active.filter((record) => record.state !== "CLEANED").length),
				};
			}
		},
		capture,
		loadManifest: (manifestId) => store.loadManifest(manifestId, { immutable: true }),
		planRestore: (current, target, scopePaths) => restore.plan(current, target, scopePaths),
		applyRestore: (plan, target, operation) => restore.apply(plan, target, {
			opId: operation.opId,
			mutationJournal: journal.mutationJournal(operation.opId),
			forceTargetArtifactSync: true,
			workspaceLockHeld: true,
		}),
		settle: async (opId, phase) => {
			if (phase === "COMMITTED") await ownership.versions.advance((await journal.load(opId)).descriptor.writeVersions ?? []);
			await journal.settleRecovery(opId, phase);
		},
	};
	const recovery = new JournalRecovery({
		...recoveryDependencies,
		...(options.recoverForeignSessions === true ? {
			recoverForeignTransaction: async (pending) => {
				const owner = await recordedSnapshotBackend(privateRoot, pending.descriptor.sessionIdentity) ?? "git";
				if (owner !== backend) return {
					kind: "locked" as const, operations: 0, reason: "foreign_snapshot_backend_mismatch", opId: pending.descriptor.opId,
				};
				return recoverForeignJournal(pending, recoveryDependencies, journal, (path) => recoveryBackups.push(path), store.exactFileModes);
			},
		} : {}),
	});

	// 成员按会话文件而非当前叶子分组。另一个窗口正在提交的 WAL 不是崩溃遗留；
	// 在同一个入口里检查在途成员并登记本次要恢复的会话，避免两个恢复器重复接管。
	const sessionKey = (owner: SessionFileIdentity) => "session:" + checksum(resolve(owner.path).normalize("NFC").toUpperCase().normalize("NFC"));
	const ownSession = sessionKey(sessionIdentity);
	// 两个原窗口可能一起重启。只有能证明完整日志的文件范围互不相交时，才让它们各自先补完本会话。
	const independentBatch = async (pending: readonly PendingJournal[]) => {
		const mine = pending.filter((item) => sameIdentity(item.descriptor.sessionIdentity, sessionIdentity));
		if (!mine.length || mine.length === pending.length) return;
		const local: string[] = [], other: string[] = [];
		for (const item of pending) {
			const { workspaceIdentity, scopePaths, sessionIdentity: owner } = item.descriptor;
			if (workspaceIdentity !== ownership.workspace || scopePaths.includes(".") || !await journal.hasBoundMutationScope(item)) return;
			const paths = sameIdentity(owner, sessionIdentity) ? local : other;
			for (const path of scopePaths) paths.push(path.normalize("NFC").toUpperCase().normalize("NFC"));
		}
		return !pathSetsOverlap(local, other) ? mine : undefined;
	};
	const recoverBatch = async (deadlineMs?: number, allowSplit = false) => {
		let pending: readonly PendingJournal[] | undefined;
		let split = false;
		const lease = await workspaceLock.acquireGroup(ownership.workspace, async (active) => {
			pending = undefined;
			if (active.has(ownSession)) return [ownSession];
			try {
				const available = (await recoveryDependencies.loadPending()).filter(({ descriptor }) =>
					descriptor.workspaceIdentity !== ownership.workspace || !active.has(sessionKey(descriptor.sessionIdentity)));
				const mine = allowSplit && available.length > 1 ? await independentBatch(available) : undefined;
				split = mine !== undefined;
				pending = mine ?? available;
			} catch (error) { rethrowOperationFailure(error); }
			return [ownSession, ...(pending ?? []).map(({ descriptor }) => sessionKey(descriptor.sessionIdentity))];
		}, deadlineMs === undefined ? undefined : { deadlineMs, label: "工作区事务锁" });
		try {
			if (!pending) return { split: false, result: { kind: "locked" as const, reason: "journal_invalid", operations: 0 } };
			const paths = new Set<string>();
			let bounded = true;
			for (const item of pending) {
				if (!split && (item.descriptor.workspaceIdentity !== ownership.workspace || !await journal.hasBoundMutationScope(item))) {
					bounded = false;
					break;
				}
				for (const path of item.descriptor.scopePaths) paths.add(path);
			}
			// 此时已登记会话成员，但还不持文件范围。长会话的游标解析与其他窗口对同文件的操作可重叠。
			if (bounded) for (const item of pending) {
				if (!item.descriptor.scopePaths.length || !sameIdentity(item.descriptor.sessionIdentity, sessionIdentity)) continue;
				try {
					const stamp = await cursorStamp();
					if (stamp) cursorReads.set(item, { stamp, value: await readCursor(item) });
				} catch (error) { rethrowOperationFailure(error); }
			}
			const fence = await ownership.acquireFileFence(bounded ? [...paths] : undefined, deadlineMs);
			try {
				// 排队期间发生交接时不能使用旧清单。文件版本仍由 recoverMutations 在首次变动前复核。
				for (const item of pending) {
					const current = await journal.load(item.descriptor.opId);
					if (canonicalJson(current) !== canonicalJson(item) || (bounded && !await journal.hasBoundMutationScope(current))) {
						return { split, result: { kind: "locked" as const, reason: "journal_invalid", operations: 0 } };
					}
				}
				return { split, result: await recovery.recover(pending) };
			} finally { if (!operationHasUnconfirmedExit()) await fence.release(); }
		} finally { if (!operationHasUnconfirmedExit()) await lease.release(); }
	};

	const recoverWithLock = async (deadlineMs?: number) => {
		const { split, result: own } = await recoverBatch(deadlineMs, true);
		if (!split || own.kind === "locked") return own;
		// 释放自己的范围再重读；对方已接管则跳过，否则仍按原有跨会话策略处理，不能遗忘孤立日志。
		const { result: rest } = await recoverBatch(deadlineMs);
		if (rest.kind === "clean") return own;
		return { ...rest, operations: own.operations + rest.operations };
	};

	let finalizationQueue: Promise<void> = Promise.resolve();
	let finalizationFailure: unknown;
	let controller: UndoControllerImpl | undefined;
	const maintenance = new IdleMaintenance(() => context.isIdle(), async () => {
		await waitForFinalization();
		const lease = await workspaceLock.acquireGroup(initialTopology.workspaceIdentity);
		try { await store.maintain(maintenanceTopology); }
		finally { if (!operationHasUnconfirmedExit()) await lease.release(); }
	}, () => { controller?.markRecoveryRequired("maintenance_process_exit_unconfirmed"); });
	const waitForFinalization = async (): Promise<void> => {
		await finalizationQueue;
		if (finalizationFailure !== undefined) throw finalizationFailure;
	};
	const finalizePack = async (opId: string, persistVersions?: () => Promise<void>) => {
		const mutationJournal = journal.mutationJournal(opId);
		const pack = await loadDurablePack(mutationJournal, undefined, true);
		await ownership.assertOwned(pack.paths());
		// 版本索引与文件验证/WAL 写在不同位置；两边都耐久后才可删除隔离材料、发布 COMMITTED。
		await allCompleted([
			persistVersions?.(),
			materializePackedMutationJournal(mutationJournal, pack),
			finalizeDurablePack(mutationJournal, context.cwd, {
				allowCleanedOwnershipWithoutMarker: false, exactFileModes: store.exactFileModes,
			}),
		]);
		await cleanupPackedMutations({ exactFileModes: store.exactFileModes, workspaceRoot: context.cwd,
			journal: mutationJournal, planDigest: pack.planDigest });
		await journal.markCommitted(opId);
	};
	const scheduleFinalization = (opId: string): void => {
		finalizationQueue = runWithOperationContext(undefined, () => finalizationQueue.then(() => withRecoveryBudget(async () => {
			const lease = await ownership.acquireMutationLock(workspaceLock);
			try { await finalizePack(opId); } finally {
				if (!operationHasUnconfirmedExit()) await lease.release();
			}
		}))).catch((error: unknown) => {
			finalizationFailure = error;
			controller?.markRecoveryRequired(`finalization_failed:${opId}`);
			reporter.setRecoveryRequired(`finalization_failed:${opId}`);
			context.ui.notify(`pi-undo 后台持久化失败（op:${opId}）：已锁定撤回历史，请运行 /undo-recover 重试`, "error");
		});
	};
	const transactionJournal: ControllerDependencies["journal"] = {
		prepare: (descriptor, plan) => journal.prepare(descriptor, plan),
		setPhase: (opId, phase, options) => journal.setPhase(opId, phase, options),
		setPhases: (opId, transitions) => journal.setPhases(opId, transitions),
		markCommitted: async (opId) => {
			// 游标已持久化后才前移版本头。中断重放使用同一 descriptor，可重复完成分片写入。
			const versions = proofEnabled ? (await journal.load(opId)).descriptor.writeVersions ?? [] : [];
			// 单目录只有一个小分片，与逐文件 fsync 同时排队反而容易争用；只并行跨目录批次。
			const firstDirectory = versions.length ? dirname(versions[0]!.path) : undefined;
			const persistBatch = versions.some((v) => dirname(v.path) !== firstDirectory)
				? () => ownership.versions.advance(versions) : undefined;
			if (versions.length && !persistBatch) await ownership.versions.advance(versions);
			const mutationJournal = journal.mutationJournal(opId);
			if (!await hasDurablePack(mutationJournal)) {
				await persistBatch?.();
				await journal.markCommitted(opId);
				return;
			}
			await journal.assertLogicalCommitReady(opId, true);
			// 安装目标可能仍与事务材料硬链接；不能在另一窗口已获写入许可后才清理它。
			if (proofEnabled) await finalizePack(opId, persistBatch);
			else scheduleFinalization(opId);
		},
		loadPending: () => journal.loadPending(),
	};

	const diagnostics: ProcessDiagnostic[] = [];
	const phases: Array<{ phase: string; elapsedMs: number }> = [];
	const restoreTimings: Array<{ phase: string; durationMs: number }> = [];
	let operationStarted = 0;
	const originRoot = await realpath(privateRoot);
	const readOrigin: OriginReader = async (edge) => {
		const own = edge.root === originRoot && edge.backend === backend;
		if (edge.workspace !== ownership.workspace || (!own && await realpath(edge.root).catch(() => undefined) !== edge.root)) return;
		const other = own ? undefined : edge.backend === "files" ? new FilesystemDiscovery() : new RootDiscovery();
		const data = !other ? store : other instanceof FilesystemDiscovery ? new FilesystemSnapshotStore(edge.root, other)
			: new SnapshotStore({ storeRoot: edge.root, discovery: other });
		try {
			const images = await allCompleted([edge.left, edge.right].map(async id => {
				const manifest = await data.loadManifest(id, { immutable: true });
				if (manifest.workspaceIdentity !== ownership.workspace || manifest.coverage !== "complete") return;
				const leaf = (await readLeafEntries(data, manifest, new Set([edge.path]))).get(edge.path);
				if (!leaf || leaf.entry.kind !== "file" || !leaf.entry.blobId || leaf.entry.size > FRAGMENT_BYTES) return;
				const bytes = await data.readBlob(id, leaf.rootPath, leaf.entry.blobId, leaf.entry.relativePath);
				return { bytes: Buffer.from(bytes), mode: leaf.entry.mode };
			}));
			if (images[0] && images[1]) return [images[0], images[1]];
		} catch (error) { rethrowOperationFailure(error); }
		finally { await other?.dispose(); }
	};
	const dependencies: ControllerDependencies = {
		workspaceIdentity: initialTopology.workspaceIdentity,
		sessionIdentity,
		isAgentIdle: () => context.isIdle(),
		abortAgent: async () => { context.abort(); },
		waitForIdle: async (deadlineMs) => waitForIdle(commandContext, deadlineMs),
		getLogicalLeafId: () => sessionStateFor(manager).getLogicalLeafId(),
		ownedPaths,
		acquireCommandLock: async (paths) => {
			const deadline = Date.now() + COMMAND_LOCK_WAIT_MS;
			// 旧子会话可能在交还后重新打开，恢复文件前须重新登记边界。
			if (paths.length && proofEnabled && !ownership.hasClaim()) await ownership.claim(deadline);
			await waitForCommandBackground(maintenance.pause().then(waitForFinalization), deadline);
			return proofEnabled ? ownership.acquireCommandLock(workspaceLock, ownSession, paths, deadline)
				: ownership.acquireMutationLock(workspaceLock, false, deadline);
		},
		acquireWorkspaceLock: async (forMutation, deadlineMs) => {
			const ready = maintenance.pause().then(waitForFinalization);
			if (deadlineMs === undefined) await ready;
			else await waitForCommandBackground(ready, deadlineMs);
			return forMutation ? ownership.acquireMutationLock(workspaceLock, proofEnabled && forMutation, deadlineMs)
				: workspaceLock.acquireGroup(initialTopology.workspaceIdentity,
					proofEnabled && forMutation === undefined ? () => ["capture:" + randomUUID()] : undefined,
					deadlineMs === undefined ? undefined : { deadlineMs, label: "工作区事务锁" });
		},
		beginToolWrites: () => writes.begin(),
		takeToolWrites: async () => {
			const run = await writes.take();
			// 能证明工具确实改过本目录，但硬链接可能也是旧事务的隔离材料：保护目录，不为它造可重放的检查点。
			if (run?.aliasedWrite) {
				try { await ownership.claim(); } catch { run.failure ??= new WriteProofError("ownership_claim_failed"); }
			}
			return run;
		},
		requiresToolProof: () => proofEnabled,
		getPhysicalLeafId: () => manager.getLeafId(),
		archivedCheckpoints: () => {
			const branch = physicalBranch(manager, manager.getLeafId());
			const boundary = findLastIndex(branch, (e) => e.type === "custom" && e.customType === "pi-undo:barrier");
			return boundary < 0 ? [] : sessionStateFor(manager, branch[boundary]!.id as string).getCheckpoints(sessionIdentity);
		},
		reviewOpaque: async (before, run) => {
			const after = await capture();
			if (before.coverage !== "complete" || after.coverage !== "complete" || before.topologyFingerprint !== after.topologyFingerprint) return { after };
			const delta = await dependencies.changedPaths(before, after);
			// 轮后无须恢复文件，保留对话和历史，不复活已失效的文件版本头。
			if (!delta.length) return { after, versions: [] };
			if (!await manualSessionBound()) return { after };
			const versions = await reconcileToolChanges(store, ownership, before, after, toolTopologies.get(after)!, run, delta);
			if (versions) return { after, versions };
			const draft = await freezeManualDraft(store, ownership, restore, before, after, run);
			// 自动确认后仍无法归属的 Bash 候选可由用户补记；主动开启复核时保留选择流程。
			const optional = run.workspaceReview && process.env.PI_UNDO_BASH_REVIEW !== "1";
			if (!draft) return { after, versions: [], draft: optional ? undefined : { after, files: [] } };
			const proven = draft.files.flatMap((f) => f.proven ? [f.proven] : []);
			const bases = new Map<string, string>();
			let outputs = draft.files.filter((f) => {
				if (f.proven || process.env.PI_UNDO_BASH_REVIEW === "1") return false;
				const witness = run.witnesses?.get(f.path);
				if (!witness?.merge) return witness?.confirmedStamp === f.stamp;
				if (witness.merge.stamp !== f.stamp) return false;
				bases.set(f.path, witness.merge.base);
				return true;
			});
			// 冻结后又被替换的文件不拖累其他候选。只重试一次，且不重新签发任何文件戳。
			for (let attempt = 0; outputs.length && attempt < 2; attempt++) {
				try {
					const live = await capture(outputs.map((f) => f.path));
					proven.push(...await admitManualFiles(store, ownership, restore, before, after, live, outputs, bases));
					proven.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
					break;
				} catch (error) {
					if (!(error instanceof WriteConflict)) throw error;
					const stale = new Set(error.paths);
					outputs = outputs.filter((f) => !stale.has(f.path));
				}
			}
			if (proven.length) await ownership.claim();
			const recorded = new Set(proven.map((v) => v.path));
			const files = draft.files.filter((f) => !recorded.has(f.path));
			return { after, versions: proven, draft: files.length ? { after, files, ...(optional ? { optional: true as const } : {}) } : undefined };
		},
		admitManual: async (before, after, files, claimBudgetMs) => {
			if (!await manualSessionBound()) throw new Error("无法核验补点会话身份");
			return admitManualFiles(store, ownership, restore, before, after, await capture(files.map((f) => f.path)), files, undefined, claimBudgetMs);
		},
		captureObservedInput: (baseline, observed) =>
			baseline ? captureBaseline(baseline, undefined, undefined, {}, observed) : capture(undefined, observed),
		settleToolWrites: async (before, after, run) => {
			const topology = captureTopologies.get(after.topologyFingerprint);
			if (topology === undefined) throw new Error("结算拓扑已失效");
			const settled = await settleToolWrites(store, ownership, topology, before, after, run, () => dependencies.changedPaths(before, after));
			await run.versionsReady;
			if (run.failure) throw run.failure;
			for (const path of settled.changedPaths) {
				const change = run.files.get(path), edge = run.versions.get(path);
				if (!edge || !change?.before || change.before.mode !== change.after.mode ||
					Math.max(change.before.bytes.length, change.after.bytes.length) > FRAGMENT_BYTES) continue;
				await ownership.versions.lineage.register({ ...edge, ...(change.append ? { append: true } : {}), root: originRoot, backend, workspace: ownership.workspace,
					left: settled.before.manifestId, right: settled.after.manifestId });
			}
			return settled;
		},
		treeWriteScope: (current, target, origin, destination) => treeWriteScope(store, ownership, current, target, origin, destination,
			(a, b, paths) => restore.manifestConflicts(a, b, paths)),
		fragmentRestore: async (versions, sourceId, targetId, conflicts, action, partial) => {
			const [rollback, source, target] = await allCompleted([capture(), store.loadManifest(sourceId, { immutable: true }),
				store.loadManifest(targetId, { immutable: true })]);
			const topology = toolTopologies.get(rollback);
			if (!topology || [source, target].some(m => m.topologyFingerprint !== rollback.topologyFingerprint)) return;
			const foreign = new Set(conflicts);
			const unchanged = versions.filter(v => !foreign.has(v.path)).map(v => v.path);
			const external = unchanged.length ? await restore.manifestConflicts(source, rollback, unchanged) : [];
			const scope = new Set([...conflicts, ...external]);
			if (!scope.size) return;
			const [live, origin, goal] = await allCompleted([rollback, source, target].map(m => readLeafEntries(store, m, scope)));
			const image = async (manifest: SnapshotManifest, leaf: ReturnType<typeof live.get>) => {
				if (!leaf || leaf.entry.kind !== "file" || !leaf.entry.blobId || leaf.entry.size > FRAGMENT_BYTES) return;
				const bytes = await store.readBlob(manifest.manifestId, leaf.rootPath, leaf.entry.blobId, leaf.entry.relativePath);
				return { bytes: Buffer.from(bytes), mode: leaf.entry.mode };
			};
			const images = new Map<string, FileImage>(), edges: PathVersion[] = [];
			for (const edge of versions) {
				if (!scope.has(edge.path)) { edges.push(edge); continue; }
				const [a, b, original] = await allCompleted([image(rollback, live.get(edge.path)), image(target, goal.get(edge.path)),
					image(source, origin.get(edge.path))]);
				const rebased = a && b && original && original.mode === a.mode
					? foreign.has(edge.path) ? await ownership.versions.rebase(edge, a, b, action, readOrigin)
						: await ownership.versions.mergeExternal(edge, original, a, b)
					: undefined;
				if (!rebased) {
					if (partial) continue;
					return;
				}
				images.set(edge.path, rebased.image);
				edges.push(rebased.version);
			}
			if (!edges.length) return;
			return { rollback, target: images.size ? await store.patchFileImages(topology, target, images) : target, versions: edges };
		},
		previewRestore: async (source, target, plan, versions, action) => {
			// 大批次沿用批量校验器。常见的小范围可在另一窗口提交期间先完成散列与片段合成。
			const paths = versions.map((v) => v.path);
			if (paths.length > 32 || paths.includes(".")) return;
			const observe = async () => {
				await assertNoSymlinkParents(ownership.workspace, paths);
				return allCompleted(paths.map((path) => fileStamp(ownership.workspace, path, undefined)));
			};
			const stamps = await observe();
			if (stamps.some((s) => !s)) return;
			const conflicts = await ownership.versions.conflicts(versions);
			let rollback = source;
			if (conflicts.length) {
				const fragment = await dependencies.fragmentRestore?.(versions, source.manifestId, target.manifestId, conflicts, action);
				if (!fragment) return;
				({ rollback, target, versions } = fragment);
				plan = await restore.plan(rollback, target, paths);
			} else if (!await restore.canReuseManifestSource(source, target, paths)) return;
			return { rollback, target, plan, versions, current: async () => {
				await ownership.checkIdentity();
				const [live, changed] = await allCompleted([observe(), ownership.versions.conflicts(versions)] as const);
				return !changed.length && live.every((stamp, i) => stamp === stamps[i]);
			} };
		},
		versionConflicts: (versions) => ownership.versions.conflicts(versions),
		acquireTreeFence: async (changesFiles, deadlineMs) => {
			if (changesFiles && !ownership.hasClaim()) await ownership.claim(deadlineMs);
			return ownership.acquireTreeFence(changesFiles, deadlineMs);
		},
		findUserEntryAfter: (startEntryId) => findUserEntryAfter(manager, startEntryId),
		resolveSessionTarget: (action, checkpoint) => action === "undo"
			? logicalLeafAt(manager, entryParent(manager, checkpoint.userEntryId))
			: checkpoint.endLeafId,
		navigateSession: async (action, checkpoint) => {
			if (commandContext === undefined) throw new Error("command context 不可用");
			const targetId = action === "undo" ? checkpoint.userEntryId : checkpoint.endLeafId;
			internalNavigation = true;
			try {
				const result = await commandContext.navigateTree(targetId, { summarize: false });
				return { cancelled: result.cancelled, logicalLeafId: sessionStateFor(manager).getLogicalLeafId() };
			} finally {
				internalNavigation = false;
			}
		},
		restoreSessionLeaf: async (logicalLeafId) => {
			if (commandContext === undefined) return false;
			const targetId = sessionNavigationEntry(manager, logicalLeafId);
			if (targetId === undefined) return false;
			internalNavigation = true;
			try {
				const result = await commandContext.navigateTree(targetId, { summarize: false });
				return !result.cancelled && sessionStateFor(manager).getLogicalLeafId() === logicalLeafId;
			} finally {
				internalNavigation = false;
			}
		},
		resolveTreeTarget: async (targetEntryId) =>
			resolveTreeTarget(historyView(manager, sessionIdentity, historyBoundary).source, sessionIdentity, targetEntryId, resolvedAfter),
		appendControl: async (customType, data) => {
			const id = await appendControlEntry(pi, manager, customType,
				backend === "files" && customType === "pi-undo:start" && isRecord(data) ? { ...data, snapshotBackend: backend } : data);
			// 只在检查点已发布后保存旁置证据；私有缓存缺失时不得凭目录名称推断来源。
			if (id && customType === "pi-undo:checkpoint" && isRecord(data) && typeof data.checkpointId === "string") {
				await writes.saveSibling(data.checkpointId).catch(rethrowOperationFailure);
			}
			return id;
		},
		appendCursor: async (cursor) => cursorWriter.appendCursor(cursor, pi, sourceFor(manager)),
		capture,
		captureSessionOnly,
		captureBaseline,
		captureScoped: async (scopePaths, topologyFingerprint) => {
			const topology = captureTopologies.get(topologyFingerprint);
			if (topology === undefined) throw new Error("scoped_capture_topology_missing");
			if (topology.workspaceIdentity !== initialTopology.workspaceIdentity) {
				throw new Error("workspace_identity_changed: workspace root canonical path changed; run /undo-recover");
			}
			return store.capture(topology, scopePaths, {
				topologyAlreadyValidated: true,
				skipPostTopologyCheck: true,
				persistLeafCache: false,
			});
		},
		prepareSettlementScope: async (before, probe) => {
			if (changesNeedFullCapture([...probe.files, ...probe.directories])) return undefined;
			const topology = probe.directories.length === 0
				? captureTopologies.get(before.topologyFingerprint)
				: rememberTopology(await discovery.discover(context.cwd, "settled-capture"));
			return topology === undefined ? undefined : prepareSettlementScope(store, topology, before, probe);
		},
		captureIncremental: async (before, scopePaths, cursor) => {
			const paths = new Set(scopePaths);
			const verifyChanges = async () => {
				const changes = await discovery.changesSince(context.cwd, cursor);
				if (changes?.trusted !== true || changes.instance !== cursor.instance || changes.sequence < cursor.sequence ||
					changesNeedFullCapture([...changes.files, ...changes.directories]) ||
					[...changes.files, ...changes.directories].some((path) => !paths.has(path))) {
					throw new Error("incremental_change_proof_unavailable");
				}
			};
			const topology = captureTopologies.get(before.topologyFingerprint);
			if (topology === undefined || topology.workspaceIdentity !== initialTopology.workspaceIdentity) {
				throw new Error("incremental_topology_unavailable");
			}
			// scope 已由受信变更游标闭合；拓扑敏感路径会在准备 scope 时转完整捕获，避免增量路径重复全树发现。
			return await store.captureIncremental(topology, before, scopePaths, verifyChanges, {
				topologyAlreadyValidated: true, skipPostTopologyCheck: true, deferMaintenance: true,
			});
		},
		persistMaterializedAfter: (checkpoint, manifest) => afterIndex.save(checkpoint, manifest),
		changeCursor: () => discovery.changeCursor(),
		probeChanges: (cursor) => discovery.changesSince(context.cwd, cursor),
		keepAlive: () => discovery.keepAlive(),
		captureSafety: async (referenceManifestId, targetManifestId, scopePaths) => {
			const [reference, target] = await allCompleted([
				store.loadManifest(referenceManifestId, { immutable: true }),
				store.loadManifest(targetManifestId, { immutable: true }),
			]);
			if (await restore.canReuseDurableSource(reference, target, scopePaths)) return reference;
			// durable pack 可能仍在后台预制；若当前 scope 已经与 reference manifest 一致，
			// 不必为 rollback 再做一次全量目录扫描。apply 仍会在 mutation 前复核 topology。
			if (await restore.canReuseManifestSource(reference, target, scopePaths)) return reference;
			const live = await capture(scopePaths);
			if (proofEnabled) {
				const conflicts = await restore.manifestConflicts(reference, live, scopePaths);
				// 即使两树都没有叶子，也不能把外部创建的空目录解读为可覆盖的“缺失”。
				throw new WriteConflict(conflicts.length ? conflicts : scopePaths);
			}
			return live;
		},
		changedPaths: async (before, after) => {
			// 完全相同的 workspace snapshot 只撤回 session 分支；无需再次展开所有 root tree。
			if (sameWorkspaceSnapshot(before, after)) return [];
			const plan = await restore.plan(before, after);
			return [...new Set([...plan.deletePaths, ...plan.writePaths])].sort();
		},
		loadManifest: (manifestId) => store.loadManifest(manifestId, { immutable: true }),
		planRestore: async (current, target, scopePaths) => {
			const plan = await restore.plan(current, target, scopePaths);
			if (scopePaths !== undefined) return plan;
			// 原生树导航请求完整快照。重新规划而不是改写现有 plan，确保 digest、WAL、
			// 内部补偿以及重启重放都只覆盖本会话的路径，不会拿子会话的文件做整树校验。
			const scope = await ownership.restoreScope([...new Set([...plan.deletePaths, ...plan.writePaths])].sort());
			return scope === undefined ? plan : restore.plan(current, target, scope);
		},
		prepareDurableRestore: async (current, target, scopePaths) => {
			// 首次撤销后不要让可选的 redo 预制与尚未 COMMITTED 的事务争用磁盘。
			await waitForFinalization();
			checkOperation();
			await restore.prepareDurableRestore(current, target, scopePaths);
		},
		applyRestore: (plan, target, operation) => restore.apply(plan, target, {
			opId: operation.opId,
			mutationJournal: journal.mutationJournal(operation.opId),
			deferDurability: true,
			workspaceLockHeld: true,
			onTiming: (phase, durationMs) => {
				try {
					restoreTimings.push({ phase, durationMs: Math.round(durationMs) });
				} catch { /* 诊断回调不影响恢复。 */ }
			},
		}),
		recoverPending: async () => {
			await waitForFinalization();
			return recoverWithLock();
		},
		journal: transactionJournal,
		clock: Date.now,
		operationTimeoutMs: configuredTimeout("PI_UNDO_OPERATION_TIMEOUT_MS", 300_000),
		onOperationStart: (opId) => {
			operationStarted = performance.now();
			diagnostics.length = 0;
			phases.length = 0;
			restoreTimings.length = 0;
			reporter.startOperation(opId);
		},
		onProgress: (phase) => {
			reporter.setOperationPhase(phase);
			if (phases.at(-1)?.phase === phase) return;
			if (phases.length === 128) phases.shift();
			phases.push({ phase, elapsedMs: Math.round(performance.now() - operationStarted) });
		},
		onProcess: (diagnostic) => {
			if (diagnostics.length === 128) diagnostics.shift();
			diagnostics.push(diagnostic);
		},
		onOperationEnd: async (opId, result) => {
			const totalMs = Math.round(performance.now() - operationStarted);
			if (totalMs < 1_000 && (result.code === "ok" || result.code === "noop")) return;
			await writeJsonAtomic(join(privateRoot, "diagnostics", `${manager.getSessionId()}-latest.json`), {
				schemaVersion: 1, opId, code: result.code, totalMs, phases, restoreTimings,
				operationTimings: result.timings ?? [], settlement: result.settlement ?? null, processes: diagnostics,
			});
		},
		onSettlement: async (settlement: SettlementDiagnostic, writeProofNotice) => {
			if (settlement.outcome === "failed" && settlement.failureStage === "settled.writeProof") {
				const detail = writeProofNotice ? `：${writeProofNotice}` : "";
				context.ui.notify(`本轮无法确认文件写入归属${detail}。本轮未建立撤销点，旧记录仍可用 /diff 查看。`, "warning");
			} else if (settlement.outcome === "ok" && process.env.PI_UNDO_BASH_REVIEW === "1") {
				const preview = controller?.manualPreview();
				if (preview && !preview.files.length) context.ui.notify("本轮有无法核验的文件变化，未授予文件恢复权限。撤销时可选择仅撤对话。", "warning");
				else if (preview) context.ui.notify(`本轮已记录 ${settlement.changedFiles ?? 0} 个文件，另有 ${preview.files.length} 个待确认。撤销时选择，或用 /undo-checkpoint 提前确认。`, "info");
			}
			if (settlement.outcome === "ok" && settlement.skippedNestedPaths !== undefined) {
				context.ui.notify(`本轮有 ${settlement.skippedNestedPaths} 项涉及独立子工作区，未计入父会话的文件撤销。子窗口正常退出后可用 /undo-reclaim <相对目录> 收回。`, "info");
			}
			if (settlement.outcome === "ok" && settlement.fastPath !== "session_only") maintenance.schedule();
			if (settlement.outcome === "ok" && settlement.durationMs < 1_000 && settlement.fastPath === undefined) return;
			await writeJsonAtomic(join(privateRoot, "diagnostics", `${manager.getSessionId()}-settlement-diagnostic.json`), {
				schemaVersion: 1,
				settlement,
			});
		},
	};
	const endSession = await ownership.trackSession(privateRoot, recoveryDeadline).catch(async (error) => {
		await discovery.dispose();
		throw error;
	});
	let startupRecovery: Awaited<ReturnType<typeof recoverWithLock>>;
	try {
		startupRecovery = await recoverWithLock(recoveryDeadline);
		historyBoundary = await loadRecoveryBoundary(privateRoot, sessionIdentity);
		const view = historyView(manager, sessionIdentity, historyBoundary);
		const rebuilt = view.incomplete ? { undoStack: [], redoStack: [], historyPaused: true } : rebuildControllerState(view.source, sessionIdentity);
		const pending = [...(rebuilt.undoStack ?? []), ...(rebuilt.redoStack ?? []).map((entry) => entry.checkpoint)]
			.filter((checkpoint) => isCheckpointAfterPending(checkpoint));
		for (const checkpoint of pending) {
			const id = await afterIndex.load(checkpoint);
			if (id !== undefined) resolvedAfter.set(checkpoint.checkpointId, id);
		}
		controller = new UndoControllerImpl(dependencies, {
			...rebuilt,
			undoStack: rebuilt.undoStack?.map((checkpoint) => applyResolvedAfter(checkpoint, resolvedAfter)),
			redoStack: rebuilt.redoStack?.map((entry) => ({ ...entry, checkpoint: applyResolvedAfter(entry.checkpoint, resolvedAfter) })),
			resolvedAfter,
			locked: startupRecovery.kind === "locked",
			recoveryReason: startupRecovery.kind === "locked" ? startupRecovery.reason : undefined,
			recoveryCompleted: true,
		});
	} catch (error) {
		await endSession(false);
		await discovery.dispose();
		throw error;
	}
	const activeController = controller;
	return {
		controller: activeController,
		async reclaim(path: string): Promise<void> {
			const deadline = Date.now() + COMMAND_LOCK_WAIT_MS;
			await waitForCommandBackground(maintenance.pause().then(waitForFinalization), deadline);
			const lease = await ownership.acquireMutationLock(workspaceLock, true, deadline);
			try {
				if (activeController.history().locked || (await journal.loadPending()).length) throw new Error("请先完成恢复事务");
				await ownership.reclaim(path, deadline);
			} finally { await lease.release(); }
		},
		toolWrites: {
			enable: () => { writes.enable(); proofEnabled = true; },
			launchBash: writes.launchBash.bind(writes),
			before: writes.before.bind(writes), result: writes.result.bind(writes), end: writes.end.bind(writes),
		},
		reporter,
		diffSource: store,
		recoveryBackups,
		preservedCurrent,
		recovery: startupRecovery.kind === "locked"
			? { reason: startupRecovery.reason, files: startupRecovery.files, opId: startupRecovery.opId }
			: undefined,
		async dispose(lockDeadline?: () => number): Promise<void> {
			let clean = false;
			let closeDeadline: number | undefined;
			try {
				await maintenance.dispose();
				await activeController.dispose();
				await writes.dispose();
				await finalizationQueue;
				if (isUnconfirmedExit(finalizationFailure)) throw finalizationFailure;
				clean = !activeController.history().locked && (await journal.loadPending()).length === 0;
				closeDeadline = lockDeadline?.();
			} finally {
				try { await endSession(clean, closeDeadline); }
				finally { await discovery.dispose(); reporter.endOperation(); }
			}
		},
		setCommandContext(next: ExtensionCommandContext | undefined): void {
			commandContext = next;
		},
		isInternalNavigation(): boolean {
			return internalNavigation;
		},
		normalizeTreeEvent(event: { newLeafId: string | null; summaryEntry?: { parentId: string | null } }) {
			return {
				newLeafId: logicalLeafAt(manager, event.newLeafId),
				navigationTargetLeafId: logicalLeafAt(manager,
					event.summaryEntry === undefined ? event.newLeafId : event.summaryEntry.parentId),
			};
		},
	};
}

function rebuildControllerState(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
): ControllerInitialState {
	const state = sessionStateFor(manager);
	const branch = physicalBranch(manager, manager.getLeafId());
	const checkpoints = checkpointFrontierAfterDetachedRun(
		manager,
		identity,
		branch,
		state.getCheckpoints(identity),
	);
	// 新一轮的 start 会遮住 getCursor()。仅从当前物理分支的最近游标延续；屏障、缺失检查点和
	// 未结算输入都不能接回旧分支。保留有序投影，避免重启后把部分撤回扩大到整轮。
	const current = state.getCursor(identity);
	const previous = findLastIndex(branch, (e) => e.type === "custom" &&
		(e.customType === "pi-undo:cursor" || e.customType === "pi-undo:barrier"));
	const boundary = branch[previous];
	const tail = current === null && boundary?.customType === "pi-undo:cursor" ? branch.slice(previous + 1) : [];
	const byStart = new Map(checkpoints.map((cp) => [cp.startEntryId, cp]));
	const next = tail.filter((e) => e.type === "custom" && e.customType === "pi-undo:start").map((e) => byStart.get(e.id as string));
	const completed = next.filter((cp): cp is CheckpointRecord => cp !== undefined);
	const cursor = current ?? (completed.length && completed.length === next.length ? sessionStateFor(manager, boundary!.id as string).getCursor(identity) : null);
	const projections = new Map(cursor?.projections?.map((p) => [p.checkpointId, p]));
	const loadStep = (id: string) => {
		const checkpoint = findCheckpointById(manager, identity, id);
		if (!checkpoint) throw new Error("cursor checkpoint 不可信");
		const projection = projections.get(id);
		return projection ? projectHistory(checkpoint, projection) : checkpoint;
	};
	let undoStack = [...checkpoints];
	if (cursor !== null) {
		const inherited = cursor.undoIds?.map(loadStep) ?? (cursor.undoHead === null ? [] : checkpointFrontierById(manager, identity, cursor.undoHead));
		undoStack = [...inherited, ...completed];
	}
	const inheritRedo = cursor !== null && cursor.redoStack.length > 0 && completed.every(preservesFileRedo);
	const sources = inheritRedo ? validCursors(manager, identity).reverse() : [];
	const redoStack = !inheritRedo ? [] : cursor.redoStack.flatMap((checkpointId, index) => {
		const step = loadStep(checkpointId);
		const checkpoint = completed.length ? asFileRedo(step) : step;
		if (!checkpoint) return [];
		const prefix = cursor.redoStack.slice(0, index + 1);
		const sourceCursor = sources.find((candidate) => candidate.action === "undo" &&
			(checkpoint.filesOnly ? candidate.redoStack.at(-1) === checkpointId : sameStrings(candidate.redoStack, prefix)));
		if (sourceCursor === undefined) throw new Error("cursor redo safety manifest 缺失");
		return [{ checkpoint, targetManifestId: sourceCursor.rollbackManifestId }];
	});
	const lastBarrier = findLastIndex(branch, (entry) => entry.type === "custom" && entry.customType === "pi-undo:barrier");
	const trustedIds = new Set(checkpoints.map((c) => c.checkpointId));
	const lastCheckpoint = findLastIndex(branch, (entry) => entry.type === "custom" && entry.customType === "pi-undo:checkpoint" &&
		isRecord(entry.data) && typeof entry.data.checkpointId === "string" && trustedIds.has(entry.data.checkpointId));
	// 已接受的输入若未结算就退出（包括基线或版本索引仍在落盘），不能恢复成可撤回上一轮。
	// 只检查最后可信边界之后的输入：redo 的 checkpoint 可能不在物理 branch 上，
	// 后续成功 run 的 checkpoint 也已经重新建立了安全基线。
	const lastCursor = cursor === null ? -1 : findLastIndex(branch, (entry) => entry.type === "custom" &&
		entry.customType === "pi-undo:cursor" && isRecord(entry.data) && entry.data.opId === cursor.opId);
	const lastBoundary = Math.max(lastCheckpoint, lastCursor);
	const incompleteInput = branch.some((entry, index) => index > lastBoundary &&
		entry.type === "custom" && entry.customType === "pi-undo:start" &&
		isRecord(entry.data) && (entry.data.inputCapturePending === true || typeof entry.data.beforeManifestId === "string") &&
		typeof entry.id === "string" &&
		branch.some((child) => child.parentId === entry.id && child.type === "message" &&
			isRecord(child.message) && child.message.role === "user"));
	const historyPaused = lastBarrier > lastCheckpoint || incompleteInput;
	return historyPaused ? { undoStack: [], redoStack: [], historyPaused } : { undoStack, redoStack };
}

/**
 * redo 或树导航后的新 run 会挂在 cursor 后面，使前一个 checkpoint 脱离当前物理 branch。
 * start entry 保存了 run 前的逻辑叶，利用它恢复可信的 checkpoint frontier，再接上当前 branch。
 */
function checkpointFrontierAfterDetachedRun(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
	branch: readonly Record<string, unknown>[],
	current: readonly CheckpointRecord[],
): CheckpointRecord[] {
	const start = [...branch].reverse().find((entry) => entry.type === "custom" && entry.customType === "pi-undo:start");
	if (start === undefined || !isRecord(start.data)) return [...current];
	const sourceLogicalLeaf = start.data.sourceLogicalLeaf;
	if (typeof sourceLogicalLeaf !== "string") return [...current];
	const sourceCheckpoint = findCheckpointByEndLeaf(manager, identity, sourceLogicalLeaf);
	if (sourceCheckpoint === undefined) return [...current];
	const inherited = checkpointFrontierById(manager, identity, sourceCheckpoint.checkpointId);
	return [
		...inherited,
		...current.filter((checkpoint) => !inherited.some((candidate) => candidate.checkpointId === checkpoint.checkpointId)),
	].filter((checkpoint, index, all) => all.findIndex((candidate) => candidate.checkpointId === checkpoint.checkpointId) === index);
}

function checkpointFrontierById(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
	checkpointId: string,
	resolvedAfter?: ReadonlyMap<string, ManifestId>,
): CheckpointRecord[] {
	for (const entry of manager.getEntries() as unknown[]) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "pi-undo:checkpoint" || typeof entry.id !== "string") continue;
		const frontier = sessionStateFor(manager, entry.id).getCheckpoints(identity)
			.map((checkpoint) => applyResolvedAfter(checkpoint, resolvedAfter));
		const index = frontier.findIndex((checkpoint) => checkpoint.checkpointId === checkpointId);
		if (index >= 0) return frontier.slice(0, index + 1);
	}
	throw new Error("cursor undoHead 不在可信 checkpoint branch");
}

async function appendControlEntry(
	pi: ExtensionAPI,
	manager: ReadonlySessionManager,
	customType: string,
	data?: unknown,
): Promise<string | null> {
	pi.appendEntry(customType, data);
	const leafId = manager.getLeafId();
	if (leafId === null) return null;
	const entry = manager.getEntry(leafId) as unknown;
	if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== customType) return null;
	if (canonicalJson(entry.data) !== canonicalJson(data ?? null) && entry.data !== data) return null;
	return leafId;
}

function sessionStateFor(manager: ReadonlySessionManager, leafId = manager.getLeafId()): SessionState {
	return new SessionState(sourceFor(manager, leafId));
}

/** 保留现场之后只能使用新边界内的历史，避免旧 cursor 或 detached frontier 被重新接入。 */
function historyView(manager: ReadonlySessionManager, identity: SessionFileIdentity, throughEntryId: string | null | undefined) {
	const entries = manager.getEntries();
	let boundaryIndex = -1;
	if (throughEntryId != null) {
		boundaryIndex = entries.findIndex((entry) => entry.id === throughEntryId);
		if (boundaryIndex < 0) throw new Error("持久化恢复历史边界缺失");
	}
	// 屏障之前的 detached checkpoint/cursor 也不能在下一轮成功后从别的分支接回来。
	const branch = physicalBranch(manager, manager.getLeafId());
	const positions = new Map(entries.map((entry, i) => [entry.id, i]));
	const barrier = branch[findLastIndex(branch, (entry) => entry.type === "custom" && entry.customType === "pi-undo:barrier")];
	// 已确认的补点仍使用告警轮原来的 start/user/end。撤销到 start 或重做到 end 后，
	// barrier 和 checkpoint 都可能脱离物理分支；只对含该 start 的分支保留同一历史下界。
	let branchIds: Set<unknown> | undefined;
	let repairedBarrier = false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type !== "custom" || entry.customType !== "pi-undo:checkpoint" || !isRecord(entry.data) ||
			entry.data.writeScope !== "manual-files-v1") continue;
		branchIds ??= new Set(branch.map((e) => e.id));
		if (!branchIds.has(entry.data.startEntryId)) continue;
		const checkpointId = entry.data.checkpointId;
		const cp = sessionStateFor(manager, entry.id).getCheckpoints(identity).find((c) => c.checkpointId === checkpointId);
		if (!cp || cp.writeScope !== "manual-files-v1") continue;
		boundaryIndex = Math.max(boundaryIndex, positions.get(cp.startEntryId)! - 1);
		repairedBarrier = entry.parentId === barrier?.id;
		break;
	}
	if (barrier !== undefined && !repairedBarrier) boundaryIndex = Math.max(boundaryIndex, positions.get(barrier.id as string)! - 1);
	// 兼容旧版本没写 barrier 的失败轮，以及成功基线后、检查点发布前退出的普通轮。
	// 倒序跳过完整 run（含 steering 输入）和已提交 cursor，剩下的用户消息不能借用旧检查点。
	const first = branch.findIndex((e) => positions.get(e.id as string)! > boundaryIndex && e.type === "custom" &&
		(e.customType === "pi-undo:start" || e.customType === "pi-undo:checkpoint" || e.customType === "pi-undo:cursor" || e.customType === "pi-undo:barrier"));
	let incomplete = false;
	if (first >= 0) {
		const starts = new Map(sessionStateFor(manager).getCheckpoints(identity).map((cp) => [cp.checkpointId, cp.startEntryId]));
		const indexes = new Map(branch.map((e, i) => [e.id, i]));
		let closed = false;
		for (let i = branch.length - 1; i >= first; i--) {
			const e = branch[i]!;
			if (e.type === "custom" && e.customType === "pi-undo:cursor") {
				try { if (sameIdentity(assertCursor(e.data).sessionIdentity, identity)) break; } catch { /* 不可信游标没有结算效力。 */ }
			}
			if (e.type === "custom" && e.customType === "pi-undo:checkpoint" && isRecord(e.data)) {
				const start = starts.get(e.data.checkpointId as string);
				if (start !== undefined) { i = indexes.get(start)!; closed = true; continue; }
			}
			if (e.type === "message" && isRecord(e.message) && e.message.role === "user") {
				boundaryIndex = Math.max(boundaryIndex, positions.get(e.id as string)!);
				incomplete = !closed;
				break;
			}
		}
	}
	if (boundaryIndex < 0) return { source: manager, incomplete };
	const retained = entries.map((entry, index) => index <= boundaryIndex && entry.type === "custom" &&
		entry.customType.startsWith("pi-undo:") ? { ...entry, customType: "pi-undo:archived" } : entry);
	const source = new Proxy(manager, {
		get(target, property, receiver) {
			if (property === "getEntries") return () => retained;
			if (property === "getEntry") return (id: string) => retained.find((entry) => entry.id === id);
			return Reflect.get(target, property, receiver);
		},
	});
	return { source, incomplete };
}

function sourceFor(manager: ReadonlySessionManager, leafId?: string | null): SessionEntrySource {
	return {
		getEntries: () => manager.getEntries(),
		getLeafId: () => leafId === undefined ? manager.getLeafId() : leafId,
		getSessionFile: () => manager.getSessionFile(),
	};
}

function findUserEntryAfter(manager: ReadonlySessionManager, startEntryId: string): string | null {
	const entries = manager.getEntries() as unknown[];
	for (const value of entries) {
		if (!isRecord(value) || value.parentId !== startEntryId || value.type !== "message" || !isRecord(value.message)) continue;
		if (value.message.role === "user" && typeof value.id === "string") return value.id;
	}
	return null;
}

function entryParent(manager: ReadonlySessionManager, entryId: string): string | null {
	const entry = manager.getEntry(entryId) as unknown;
	if (!isRecord(entry) || (entry.parentId !== null && typeof entry.parentId !== "string")) {
		throw new Error("session target entry 无效");
	}
	return entry.parentId;
}

function logicalLeafAt(manager: ReadonlySessionManager, leafId: string | null): string | null {
	return sessionStateFor(manager, leafId).getLogicalLeafId();
}

function sessionNavigationEntry(manager: ReadonlySessionManager, logicalLeafId: string | null): string | undefined {
	if (logicalLeafId !== null) {
		const entry = manager.getEntry(logicalLeafId) as unknown;
		if (isRecord(entry) && entry.type !== "custom_message" &&
			!(entry.type === "message" && isRecord(entry.message) && entry.message.role === "user")) return logicalLeafId;
	}
	// Pi 的公开导航 API 不接受 null；选择 parent 对应逻辑位置的用户消息。
	for (const entry of manager.getEntries() as unknown[]) {
		if (!isRecord(entry) || typeof entry.id !== "string" || entry.type !== "message" ||
			!isRecord(entry.message) || entry.message.role !== "user") continue;
		if (logicalLeafAt(manager, entryParent(manager, entry.id)) === logicalLeafId) return entry.id;
	}
	return undefined;
}

async function resolveTreeTarget(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
	targetEntryId: string | null,
	resolvedAfter?: ReadonlyMap<string, ManifestId>,
): Promise<{ logicalLeafId: string | null; targetManifestId: ManifestId; undoStack: readonly CheckpointRecord[] }> {
	if (targetEntryId === null) throw new Error("tree target 缺失");
	const target = manager.getEntry(targetEntryId) as unknown;
	if (!isRecord(target)) throw new Error("tree target 不存在");
	const isUser = target.type === "message" && isRecord(target.message) && target.message.role === "user";
	const physicalLeaf = isUser || target.type === "custom_message" ? entryParent(manager, targetEntryId) : targetEntryId;
	const logicalLeafId = logicalLeafAt(manager, physicalLeaf);
	if (isUser) {
		const checkpoint = findCheckpointByUserEntry(manager, identity, targetEntryId);
		if (checkpoint === undefined) throw new Error("tree target 缺少 before checkpoint");
		return {
			logicalLeafId,
			targetManifestId: checkpoint.beforeManifestId,
			undoStack: sessionStateFor(manager, physicalLeaf).getCheckpoints(identity),
		};
	}
	const exact = findCheckpointByEndLeaf(manager, identity, logicalLeafId, resolvedAfter);
	if (exact !== undefined && !isCheckpointAfterPending(exact)) {
		return {
			logicalLeafId,
			targetManifestId: exact.afterManifestId,
			undoStack: checkpointFrontierById(manager, identity, exact.checkpointId, resolvedAfter),
		};
	}
	// cursor 可以证明 summary/撤回后逻辑边界对应的文件状态；不能退回任意旧栈顶。
	const cursor = sessionStateFor(manager, physicalLeaf).getCursor(identity);
	if (cursor !== null && cursor.toLogicalLeaf === logicalLeafId) {
		return {
			logicalLeafId,
			targetManifestId: cursor.targetManifestId,
			undoStack: cursor.undoHead === null ? [] : checkpointFrontierById(manager, identity, cursor.undoHead, resolvedAfter),
		};
	}
	if (exact !== undefined) throw new Error("tree target after snapshot pending");
	// 用户输入前的控制条目/根叶可由可信 before checkpoint 证明。
	const boundaries = new Map<string, { checkpoint: CheckpointRecord; physicalLeaf: string | null }>();
	for (const value of manager.getEntries() as unknown[]) {
		if (!isRecord(value) || value.type !== "custom" || value.customType !== "pi-undo:checkpoint" || typeof value.id !== "string") continue;
		for (const checkpoint of sessionStateFor(manager, value.id).getCheckpoints(identity)) {
			const beforeLeaf = entryParent(manager, checkpoint.userEntryId);
			if (logicalLeafAt(manager, beforeLeaf) === logicalLeafId) boundaries.set(checkpoint.checkpointId, { checkpoint, physicalLeaf: beforeLeaf });
		}
	}
	const beforeStates = [...boundaries.values()];
	if (beforeStates.length > 0 && new Set(beforeStates.map(({ checkpoint }) => checkpoint.beforeManifestId)).size === 1) {
		const boundary = beforeStates[0]!;
		return {
			logicalLeafId,
			targetManifestId: boundary.checkpoint.beforeManifestId,
			undoStack: sessionStateFor(manager, boundary.physicalLeaf).getCheckpoints(identity),
		};
	}
	throw new Error("tree target 缺少精确的 checkpoint 边界");
}

function applyResolvedAfter(
	checkpoint: CheckpointRecord,
	resolvedAfter?: ReadonlyMap<string, ManifestId>,
): CheckpointRecord {
	const materialized = resolvedAfter?.get(checkpoint.checkpointId);
	if (materialized === undefined) return checkpoint;
	const { checksum: _checksum, ...original } = checkpoint;
	const content = { ...original, afterManifestId: materialized };
	return { ...content, checksum: checksum(canonicalJson(content)) };
}

function findCheckpointByEndLeaf(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
	endLeafId: string | null,
	resolvedAfter?: ReadonlyMap<string, ManifestId>,
): CheckpointRecord | undefined {
	if (endLeafId === null) return undefined;
	const matches: CheckpointRecord[] = [];
	for (const entry of manager.getEntries() as unknown[]) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "pi-undo:checkpoint" || typeof entry.id !== "string") continue;
		const checkpoint = sessionStateFor(manager, entry.id).getCheckpoints(identity)
			.find((candidate) => candidate.endLeafId === endLeafId);
		if (checkpoint !== undefined) matches.push(applyResolvedAfter(checkpoint, resolvedAfter));
	}
	return matches.length === 1 ? matches[0] : undefined;
}

function findCheckpointByUserEntry(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
	userEntryId: string,
): CheckpointRecord | undefined {
	for (const entry of manager.getEntries() as unknown[]) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "pi-undo:checkpoint" || typeof entry.id !== "string") continue;
		const checkpoint = sessionStateFor(manager, entry.id).getCheckpoints(identity)
			.find((candidate) => candidate.userEntryId === userEntryId);
		if (checkpoint !== undefined) return checkpoint;
	}
	return undefined;
}

function findCheckpointById(
	manager: ReadonlySessionManager,
	identity: SessionFileIdentity,
	checkpointId: string,
): CheckpointRecord | undefined {
	for (const entry of manager.getEntries() as unknown[]) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "pi-undo:checkpoint" || typeof entry.id !== "string" ||
			!isRecord(entry.data) || entry.data.checkpointId !== checkpointId) continue;
		const checkpoint = sessionStateFor(manager, entry.id).getCheckpoints(identity)
			.find((candidate) => candidate.checkpointId === checkpointId);
		if (checkpoint !== undefined) return checkpoint;
	}
	return undefined;
}

function validCursors(manager: ReadonlySessionManager, identity: SessionFileIdentity) {
	const cursors = [];
	for (const entry of manager.getEntries() as unknown[]) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "pi-undo:cursor") continue;
		try {
			const cursor = assertCursor(entry.data);
			if (sameIdentity(cursor.sessionIdentity, identity)) cursors.push(cursor);
		} catch {
			// 旧分支中的损坏 cursor 不参与 frontier 重建。
		}
	}
	return cursors;
}

function physicalBranch(manager: ReadonlySessionManager, leafId: string | null): Record<string, unknown>[] {
	const entries = new Map<string, Record<string, unknown>>();
	for (const entry of manager.getEntries() as unknown[]) {
		if (isRecord(entry) && typeof entry.id === "string") entries.set(entry.id, entry);
	}
	const branch: Record<string, unknown>[] = [];
	const visited = new Set<string>();
	let current = leafId;
	while (current !== null) {
		if (visited.has(current)) throw new Error("session parent cycle");
		visited.add(current);
		const entry = entries.get(current);
		if (entry === undefined) throw new Error("session parent 缺失");
		branch.push(entry);
		if (entry.parentId !== null && typeof entry.parentId !== "string") throw new Error("session parent 无效");
		current = entry.parentId;
	}
	return branch.reverse();
}

function findLastIndex<T>(values: readonly T[], predicate: (value: T) => boolean): number {
	for (let index = values.length - 1; index >= 0; index -= 1) {
		if (predicate(values[index]!)) return index;
	}
	return -1;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameIdentity(left: SessionFileIdentity, right: SessionFileIdentity): boolean {
	return resolve(left.path) === resolve(right.path) && left.headerChecksum === right.headerChecksum;
}

function volatileSessionIdentity(manager: ReadonlySessionManager, cwd: string): SessionFileIdentity {
	const header = manager.getHeader() as unknown;
	const record = isRecord(header) ? header : {};
	const content = {
		id: typeof record.id === "string" ? record.id : manager.getSessionId(),
		timestamp: typeof record.timestamp === "string" ? record.timestamp : "volatile",
		cwd: typeof record.cwd === "string" ? record.cwd : cwd,
	};
	return {
		path: resolve(manager.getSessionFile() ?? join(manager.getSessionDir(), `.pi-undo/volatile-${manager.getSessionId()}.jsonl`)),
		headerChecksum: checksum(canonicalJson(content)),
	};
}

/** 只限时等待已经存在的后台任务；这里绝不启动取锁或事务，超时后不会有迟到的写入。 */
async function waitForCommandBackground(ready: Promise<void>, deadlineMs: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([ready, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new WorkspaceLockError("lock_timeout", "本窗口后台收尾尚未完成")), Math.max(0, deadlineMs - Date.now()));
		})]);
	} finally { clearTimeout(timer); }
}

async function waitForIdle(context: ExtensionCommandContext | undefined, deadlineMs: number): Promise<boolean> {
	if (context === undefined) return false;
	checkOperation();
	const operation = currentOperationContext();
	const remaining = Math.max(0, Math.min(deadlineMs, operation?.deadline ?? Infinity) - Date.now());
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			context.waitForIdle().then(() => true, () => false),
			new Promise<boolean>((resolveTimeout) => {
				timeout = setTimeout(() => resolveTimeout(false), remaining);
				onAbort = () => resolveTimeout(false);
				operation?.signal.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
		if (onAbort !== undefined) operation?.signal.removeEventListener("abort", onAbort);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
