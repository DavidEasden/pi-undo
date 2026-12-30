import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { OriginReader } from "./fragment-lineage.ts";
import { FRAGMENT_BYTES } from "./text-fragments.ts";
import { readLeafEntries } from "./diff-view.ts";
import { ToolProgress } from "./tool-progress.ts";
import { recordOperationOutcome } from "./operation-outcomes.ts";
import { createCheckpoint } from "./checkpoint-run.ts";
import { AfterManifestIndex } from "./after-manifest-index.ts";
import { IdleMaintenance } from "./idle-maintenance.ts";
import { FilesystemSnapshotStore } from "./filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "./filesystem-workspace.ts";
import { GitFilesDiscovery } from "./git-files-workspace.ts";
import { gitFileVisibility } from "./git-file-visibility.ts";
import { externalDirectory, HomeWorkspace } from "./external-directory.ts";
import type { NativeChangeSet } from "./native-directory-scan.ts";
import { bindSnapshotSelection, multiRoot, recordedSnapshotBackend, recordedSnapshotSelection,
	sessionPrivateRoot, sessionlessPrivateRoot, snapshotProfile } from "./snapshot-backend.ts";
import { changesNeedFullCapture, prepareSettlementScope, reviewScope } from "./settlement-scope.ts";
import { assertStoreReady, logicalPath } from "./platform-fs.ts";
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
	type SettlementDiagnostic,
} from "./controller.ts";
import { finalizeDurablePack, hasDurablePack, loadDurablePack } from "./durable-pack.ts";
import { canonicalJson, checksum, coversPaths, sameWorkspaceSnapshot } from "./encoding.ts";
import { projectHistory } from "./history-projection.ts";
import {
	applyResolvedAfter, entryParent, findLastIndex, findUserEntryAfter, historyView, isRecord, logicalLeafAt,
	physicalBranch, rebuildControllerState, resolveTreeTarget, sameIdentity, sessionNavigationEntry, sessionStateFor, sourceFor,
} from "./session-history.ts";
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
import { DurableCursorWriter } from "./session-state.ts";
import { SessionlessSession } from "./sessionless-session.ts";
import { prospectiveCanonicalPath, isWithin, SnapshotStore, type CaptureDiagnostic } from "./snapshot-store.ts";
import { StatusReporter } from "./status-reporter.ts";
import { maintainSessions, resumeSessionRepacks } from "./global-history-dedup.ts";
import { storageUsage, type StorageAction, type StorageCommandMode } from "./storage-maintenance.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLock, WorkspaceLockError } from "./workspace-lock.ts";
import { WorkspaceOwnership } from "./workspace-ownership.ts";
import { SessionFileWrites, type FileImage } from "./session-file-writes.ts";
import { reconcileToolChanges, verifyWorktreeMerge } from "./worktree-checkpoint.ts";
import { overlayVersions, settleToolWrites, treeWriteScope, WriteConflict } from "./write-checkpoint.ts";
import { admitManualFiles, fileStamp, freezeManualDraft, manualObservationConflicts } from "./manual-checkpoint.ts";
import { WriteProofError } from "./write-proof-error.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { allCompleted, checkOperation, configuredTimeout, currentOperationContext, isUnconfirmedExit, operationHasUnconfirmedExit, rethrowOperationFailure, retryableCapture, runWithOperationContext, withCaptureRetry, withRecoveryBudget, type CaptureStats, type ProcessDiagnostic } from "./operation-context.ts";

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
	const agentDir = getAgentDir();
	const home = await HomeWorkspace.detect(context.cwd, agentDir);
	const sessionFile = manager.getSessionFile();
	let session: ReadonlySessionManager = manager;
	let sessionless: SessionlessSession | undefined;
	let liveEntryIds: ReadonlySet<string> | undefined;
	let privateRoot: string;
	let sessionIdentity: SessionFileIdentity;
	if (sessionFile === undefined) {
		privateRoot = await sessionlessPrivateRoot(agentDir, context.cwd, home);
		sessionless = await SessionlessSession.open(privateRoot, context.cwd, manager, home);
		session = sessionless as unknown as ReadonlySessionManager;
		liveEntryIds = sessionless.realEntryIds();
		const identity = await sessionStateFor(session).getSessionIdentity();
		if (identity === null) throw new Error("无会话私有历史身份不可用");
		sessionIdentity = identity;
	} else {
		const persistentSession = sessionStateFor(manager);
		const persistentIdentity = await persistentSession.getSessionIdentity();
		const identityForRoot = persistentIdentity ?? volatileSessionIdentity(manager, context.cwd);
		privateRoot = await sessionPrivateRoot(sessionFile, manager.getSessionDir(), context.cwd, identityForRoot, home);
		sessionIdentity = persistentIdentity ?? volatileSessionIdentity(manager, context.cwd);
	}
	const sessionState = sessionStateFor(session);
	const manualSessionBound = async () => {
		const current = await sessionState.getSessionIdentity();
		return current !== null && sameIdentity(current, sessionIdentity);
	};
	await assertStoreReady(privateRoot);
	const selection = await bindSnapshotSelection(privateRoot, context.cwd, sessionIdentity, session.getEntries(), undefined, home, () => {
		context.ui.notify("pi-undo：本会话自动使用 files。只读取工作区内的 .gitignore，全局忽略规则和 .git/info/exclude 不生效。", "warning");
	});
	const recoveryDeadline = options.recoverForeignSessions ? options.lockDeadline?.() ?? Date.now() + COMMAND_LOCK_WAIT_MS : undefined;
	const configuredRegistry = options.workspaceRegistryDir ?? join(agentDir, "pi-undo-workspaces-v1");
	// 外置旧库的归属标记和文件版本仍绑定原登记目录，不能用新目录替换。
	const localRegistry = home?.allows(home.root, privateRoot) && await home.directory(configuredRegistry, "workspace-registry", true);
	const workspaceRegistryDir = localRegistry || await externalWorkspaceRegistryDirectory(configuredRegistry, context.cwd);
	const ownership = await WorkspaceOwnership.open(
		workspaceRegistryDir, context.cwd, privateRoot, recoveryDeadline, home,
	);
	const sessionsRoot = join(agentDir, "sessions");
	// 显式打开项目里的 JSONL 时，不能把同目录的普通项目文件一并排除。
	const ignoredPaths = await internalWorkspaceExclusions(ownership.workspace, [
		sessionsRoot, manager.getSessionDir(), sessionFile, configuredRegistry, join(agentDir, ".pi-undo"),
		...(home ? [agentDir, privateRoot, workspaceRegistryDir] : []),
	]);
	home?.protect(ignoredPaths);
	const isIgnoredWorkspacePath = (path: string) => home ? home.overlaps([path]) : ignoredPaths.some((ignored) => path === ignored || path.startsWith(ignored + "/"));
	const filterIgnoredChanges = (changes: NativeChangeSet | undefined) => {
		if (!changes || !ignoredPaths.length) return changes;
		const files = changes.files.filter((path) => !isIgnoredWorkspacePath(path));
		const directories = changes.directories.filter((path) => !isIgnoredWorkspacePath(path));
		if (files.length === changes.files.length && directories.length === changes.directories.length) return changes;
		return { ...changes, files, directories };
	};
	const profile = snapshotProfile(selection);
	const backend = profile === "git" ? "git" : "files";
	const discovery = multiRoot(selection) ? new GitFilesDiscovery(selection === "files-git-v2")
		: backend === "files" ? new FilesystemDiscovery(profile === "files-git" ? gitFileVisibility : undefined)
		: new RootDiscovery(undefined, undefined, !!home);
	const repositories = discovery instanceof RootDiscovery ? discovery : discovery instanceof GitFilesDiscovery ? discovery.repositories : undefined;
	const emptyTopology = discovery instanceof FilesystemDiscovery ? discovery.topology(ownership.workspace) : emptyScopeTopology(ownership.workspace);
	const initialTopology = home || options.deferRootDiscovery ? emptyTopology : await discovery.discover(context.cwd);
	if (initialTopology.workspaceIdentity !== ownership.workspace) {
		await discovery.dispose();
		throw new Error("workspace_identity_changed：登记与根发现期间工作区身份发生变化");
	}
	const ownedPaths = (paths: readonly string[]) => ownership.ownedPaths(
		ignoredPaths.length ? paths.filter((path) => !isIgnoredWorkspacePath(path)) : paths,
	);
	// 使用工具回执的宿主直到首次可写工具才扫描；其他宿主沿用启动拓扑和常驻缓存预热。
	if (!home && !options.deferRootDiscovery) repositories?.warmScanCache(initialTopology.workspaceIdentity);
	const store: SnapshotStore = discovery instanceof FilesystemDiscovery
		? new FilesystemSnapshotStore(privateRoot, discovery, sessionsRoot, ignoredPaths, home)
		: new SnapshotStore({ storeRoot: privateRoot, discovery, sessionsRoot, ignoredPaths, home,
			migrateGitHistory: process.env.PI_UNDO_MIGRATE_GIT_HISTORY === "1" });
	// 工具窗口内每侧的真实 HEAD 独立绑定快照，不能从当前 HEAD 或按拓扑 fingerprint 覆盖的缓存倒推。
	const toolTopologies = new WeakMap<SnapshotManifest, RootTopology>();
	const progress = sessionless ? undefined : new ToolProgress(await realpath(privateRoot), session, sessionIdentity, ownership, store.exactFileModes === true);
	const trackWorktrees = home ? undefined : repositories;
	const writes = new SessionFileWrites(ownership, { backend, exactModes: store.exactFileModes === true, home }, (paths) => capture(paths, undefined, true),
		(a, b) => dependencies.changedPaths(a, b), async (a, b, paths, excluded) => {
			const [left, right] = await allCompleted([store.loadManifest(a, { immutable: true }), store.loadManifest(b, { immutable: true })] as const);
			return manualObservationConflicts(restore, left, right, paths, excluded);
		}, (signal, paths) => controller!.beforeFileTool(signal, paths), trackWorktrees
			? (run, a, b, unknown, sibling) => verifyWorktreeMerge(trackWorktrees, store, ownership, run, a, b, toolTopologies.get(a), toolTopologies.get(b), unknown, sibling)
			: undefined, trackWorktrees, trackWorktrees ? {
			path: join(privateRoot, "worktree-receipts", checksum(canonicalJson(sessionIdentity)) + ".json"),
			active: (id) => typeof id === "string" && controller?.listCheckpoints().at(-1)?.checkpointId === id,
		} : undefined, manifest => toolTopologies.get(manifest)?.excludedWorktrees ?? [], progress?.save.bind(progress));
	let proofEnabled = !!home;
	if (home) writes.enable();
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
	const useFileScope = () => proofEnabled && (!!home || process.env.PI_UNDO_FULL_CAPTURE !== "1");
	const temporary = (topology: RootTopology) => useFileScope() &&
		topology.roots.every(root => root.state !== "broken");
	const discoverCapture = async (scopePaths: readonly string[] | undefined, observing: boolean) => {
		await ownership.checkIdentity();
		const actual = await discovery.discover(context.cwd);
		const topology = rememberTopology(repositories && useFileScope() && (observing || scopePaths?.length)
			? await repositories.mainWorktreeTopology(actual, scopePaths) : actual);
		if (topology.workspaceIdentity !== initialTopology.workspaceIdentity) {
			throw new Error("workspace_identity_changed: workspace root canonical path changed; run /undo-recover");
		}
		return topology;
	};
	const capture = async (scopePaths?: readonly string[], onWorkspaceObserved?: () => void, observing: boolean | "backup" = false, captureStats?: CaptureStats) => {
		home?.assertScope(scopePaths);
		const topology = await discoverCapture(scopePaths, !!observing);
		const captureOptions = {
			onWorkspaceObserved, captureStats, topologyAlreadyValidated: true, recordScope: true,
			// 此处刚完成 discover；工具链结算另按实际写入凭据核对范围，
			// post-capture topology 校验在锁内是冗余的，跳过以节省一次全量目录扫描。
			skipPostTopologyCheck: true,
		};
		const manifest = observing && (observing === "backup" || temporary(topology)) ? await store.observe(topology, scopePaths, captureOptions)
			: await store.capture(topology, scopePaths, captureOptions);
		toolTopologies.set(manifest, topology);
		return manifest;
	};
	/** 只核对原窗口留下的凭据，不为变化后的现场补签文件戳或版本。 */
	const verifyFrozenFiles = (baseline: SnapshotManifest, paths: readonly string[],
		proofs: ReadonlyMap<string, { stamp?: string; head: string }>, stats?: CaptureStats) => withCaptureRetry(async () => {
		const current = await discoverCapture(paths, true);
		if (current.fingerprint !== baseline.topologyFingerprint) return;
		const visible = await store.listVisibleLeafPaths(current, { includePaths: paths, topologyAlreadyValidated: true });
		if (visible.length !== paths.length || !visible.every((p, i) => p === paths[i])) return;
		await assertNoSymlinkParents(ownership.workspace, paths);
		const heads: PathVersion[] = [];
		for (const path of paths) {
			const proof = proofs.get(path);
			if (!proof?.stamp || proof.stamp !== await fileStamp(ownership.workspace, path, true)) return;
			heads.push({ path, before: proof.head, after: proof.head });
		}
		if (!(await ownership.versions.conflicts(heads)).length) return current;
	}, { phase: "receipt", stats });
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
		captureStats?: CaptureStats,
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
		const scope = onWorkspaceObserved ? undefined : baseline.scopePaths;
		home?.assertScope(scope);
		// 结算即使复用了旧的恢复基线，也不能绕开本轮临时库直接写入正式历史。
		if (repositories && useFileScope()) topology = await repositories.mainWorktreeTopology(topology, scope);
		rememberTopology(topology);
		const captureOptions = {
			onWorkspaceObserved, captureStats, topologyAlreadyValidated: true, recordScope: true,
			deferMaintenance: true,
			...(options.skipBaselineProbe === true ? { skipBaselineProbe: true } : {}),
			// captureBaselineWithWorkspaceLock 已持有工作区独占锁，且此处刚完成 discover；
			// post-capture topology 校验在锁内是冗余的，跳过以节省一次全量目录扫描。
			skipPostTopologyCheck: true,
			onDiagnostics,
			onTiming,
		};
		return temporary(topology)
			? store.observe(topology, scope, captureOptions, baseline) : store.captureBaseline(topology, baseline, scope, captureOptions);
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
		getLogicalLeafId: () => sessionStateFor(session).getLogicalLeafId(),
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
					await persistRecoveryBoundary(privateRoot, sessionIdentity, session.getEntries().at(-1)?.id ?? null);
				}, owner !== "git" && process.platform !== "win32"));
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
				const conflicts = await ownership.versions.conflicts(pending.descriptor.writeVersions, decision === "roll_forward", true);
				if (conflicts.length) return { kind: "conflict" as const, paths: conflicts.length };
			}
			const mutationJournal = journal.mutationJournal(pending.descriptor.opId);
			if (await hasDurablePack(mutationJournal)) {
				const pack = await loadDurablePack(mutationJournal, pending.descriptor.planDigest, true);
				home?.assertScope(pack.paths());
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
				home?.assertScope(loaded.map((record) => record.path));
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
				const owner = await recordedSnapshotSelection(privateRoot, pending.descriptor.sessionIdentity) ?? "git";
				if (owner !== selection) return {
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
		try {
			if (await realpath(privateRoot) !== originRoot) return;
			await store.maintain(maintenanceTopology, async () => {
				if (!context.isIdle() || !controller || controller.history().locked || controller.isCheckpointPending()) return false;
				await ownership.checkIdentity();
				return !(await journal.loadPending()).length;
			});
		} finally { if (!operationHasUnconfirmedExit()) await lease.release(); }
	}, () => { controller?.markRecoveryRequired("maintenance_process_exit_unconfirmed"); });
	const waitForFinalization = async (): Promise<void> => {
		await finalizationQueue;
		if (finalizationFailure !== undefined) throw finalizationFailure;
	};
	const finalizePack = async (opId: string, persistVersions?: () => Promise<void>) => {
		const mutationJournal = journal.mutationJournal(opId);
		const pack = await loadDurablePack(mutationJournal, undefined, true);
		home?.assertScope(pack.paths());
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
				if (manifest.workspaceIdentity !== ownership.workspace || !coversPaths(manifest, [edge.path])) return;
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
		getLogicalLeafId: () => sessionStateFor(session).getLogicalLeafId(),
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
		beginToolWrites: stats => writes.begin(stats),
		prepareToolResume: async run => progress?.prepareResume(run) ?? false,
		resumeToolCheckpoint: async () => {
			if (!proofEnabled || !progress || !await manualSessionBound()) return;
			const leaf = session.getLeafId();
			let appending = false;
			try {
				const pending = await progress.load();
				if (!pending) return;
				const { run, startEntryId, userEntryId } = pending;
				const view = historyView(session, sessionIdentity, historyBoundary);
				if (!view.incomplete || (historyBoundary && session.getEntries().findIndex(e => e.id === historyBoundary) >=
					session.getEntries().findIndex(e => e.id === startEntryId))) return;
				const end = dependencies.getLogicalLeafId();
				const user = session.getEntry(userEntryId);
				if (!end || user?.type !== "message" || user.message.role !== "user") return;
				const content = user.message.content;
				const rawPrompt = typeof content === "string" ? content : content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
				const result = await dependencies.receiptSnapshots!(run);
				if (!result.changedPaths.length) return;
				const { before, after } = await dependencies.persistToolSnapshots!(result.before, result.after, result.changedPaths, [], run);
				const cp = createCheckpoint(sessionIdentity, { before, rawPrompt, startEntryId, sourceLogicalLeaf: null }, after,
					result.changedPaths, userEntryId, end, result.changedPaths.map(p => run.versions.get(p)!), undefined, (run.unverified?.size ?? 0) + (run.uncaptured ?? 0));
				checkOperation();
				if (session.getLeafId() !== leaf || !await manualSessionBound()) return;
				appending = true;
				if (!await dependencies.appendControl("pi-undo:checkpoint", cp)) throw new Error("checkpoint_entry_missing");
				const rebuilt = rebuildControllerState(historyView(session, sessionIdentity, historyBoundary).source, sessionIdentity);
				if (rebuilt.historyPaused || rebuilt.undoStack?.at(-1)?.checkpointId !== cp.checkpointId) throw new Error("checkpoint_not_trusted");
				context.ui.notify(`已从中断轮次的独立回执恢复 ${cp.changedPaths.length} 个文件的撤销点，仅处理可核验的写入。`, "warning");
				return rebuilt.undoStack.map(c => applyResolvedAfter(c, resolvedAfter));
			} catch (error) {
				if (appending) controller?.markRecoveryRequired("checkpoint_append_ambiguous");
				rethrowOperationFailure(error);
			} finally { await store.discardObservations().catch(rethrowOperationFailure); }
		},
		takeToolWrites: async () => {
			const run = await writes.take();
			// 能证明工具确实改过本目录，但硬链接可能也是旧事务的隔离材料：保护目录，不为它造可重放的检查点。
			if (run?.aliasedWrite) {
				try { await ownership.claim(); } catch { run.failure ??= new WriteProofError("ownership_claim_failed"); }
			}
			return run;
		},
		requiresToolProof: () => proofEnabled,
		scopedCaptureOnly: !!home,
		getPhysicalLeafId: () => session.getLeafId(),
		archivedCheckpoints: () => {
			const branch = physicalBranch(session, session.getLeafId());
			const boundary = findLastIndex(branch, (e) => e.type === "custom" && e.customType === "pi-undo:barrier");
			return boundary < 0 ? [] : sessionStateFor(session, branch[boundary]!.id as string).getCheckpoints(sessionIdentity);
		},
		reviewOpaque: async (before, run) => {
			const scope = await reviewScope(ownership, before, run);
			let after: SnapshotManifest;
			try {
				after = await withCaptureRetry(() => capture(scope ?? before.scopePaths, undefined, true), { phase: "review", stats: run.captureStats });
			} catch (error) {
				// 只有复核的首次取景可以缩小范围。后续认领、版本登记等步骤可能已生效，不能重放。
				rethrowOperationFailure(error);
				if (!retryableCapture(error, "review", 1) || !run.witnesses?.size || run.incompleteWitnesses) throw error;
				if (!run.files.size && !run.handoffs?.size) {
					// 纯脚本没有独立字节回执。只保留同一次工具观察中的候选，撤销前仍须确认并比对现场。
					const witnesses = [...run.witnesses.values()], id = witnesses[0]!.after;
					if (!scope || witnesses.some(w => w.after !== id || w.interrupted || w.tail) || !await manualSessionBound()) throw error;
					const frozen = await store.loadManifest(id, { immutable: true });
					if (!coversPaths(frozen, scope) || frozen.topologyFingerprint !== before.topologyFingerprint ||
						!await verifyFrozenFiles(before, scope, run.witnesses, run.captureStats)) throw error;
					const draft = await freezeManualDraft(store, ownership, restore, before, frozen, run);
					if (!draft) throw error;
					return { after: frozen, versions: [], draft };
				}
				const receipts = await dependencies.receiptSnapshots!(run, before);
				if (!receipts.changedPaths.length) throw error;
				return { after: receipts.after, receiptBefore: receipts.before, versions: receipts.changedPaths.map(p => run.versions.get(p)!) };
			}
			if (before.topologyFingerprint !== after.topologyFingerprint || (!before.scopePaths && before.coverage !== "complete") ||
				(scope ? !coversPaths(after, scope) : before.coverage !== after.coverage)) return { after };
			// 局部清单以外的文件没有参加复核，不能在整树差分里当作删除。
			const delta = await withCaptureRetry(() => scope ? restore.manifestConflicts(before, after, scope)
				: dependencies.changedPaths(before, after), { phase: "compare", stats: run.captureStats });
			// 轮后无须恢复文件，保留对话和历史，不复活已失效的文件版本头。
			if (!delta.length) return { after, versions: [] };
			if (!await manualSessionBound()) return { after };
			const versions = await reconcileToolChanges(store, ownership, before, after, toolTopologies.get(after)!, run, delta);
			if (versions) return { after, versions };
			const draft = await withCaptureRetry(() => freezeManualDraft(store, ownership, restore, before, after, run),
				{ phase: "compare", stats: run.captureStats });
			// 自动确认后仍无法归属的 Bash 候选可由用户补记；主动开启复核时保留选择流程。
			const optional = run.workspaceReview && process.env.PI_UNDO_BASH_REVIEW !== "1";
			if (!draft) return { after, versions: [], draft: optional ? undefined : { after, files: [] } };
			const proven = draft.files.flatMap((f) => f.proven ? [f.proven] : []);
			const bases = new Map<string, string>();
			let outputs = draft.files.filter((f) => {
				if (f.proven || process.env.PI_UNDO_BASH_REVIEW === "1") return false;
				const witness = run.witnesses?.get(f.path);
				if (run.trustedObservedDelegation && !witness?.interrupted) return true;
				if (!witness?.merge) return witness?.confirmedStamp === f.stamp;
				if (witness.merge.stamp !== f.stamp) return false;
				bases.set(f.path, witness.merge.base);
				return true;
			});
			// 冻结后又被替换的文件不拖累其他候选。只重试一次，且不重新签发任何文件戳。
			for (let attempt = 0; outputs.length && attempt < 2; attempt++) {
				try {
					const live = await withCaptureRetry(() => capture(outputs.map((f) => f.path), undefined, true),
						{ phase: "review", stats: run.captureStats }).catch(error => {
							rethrowOperationFailure(error);
							if (!retryableCapture(error, "review", 1)) throw error;
						});
					// 自动认领前的最后一次读回失败，保留冻结候选供用户确认，不重放后续版本登记。
					if (!live) break;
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
		admitManual: async (before, after, files, claimBudgetMs, availableOnly) => {
			if (!await manualSessionBound()) throw new Error("无法核验补点会话身份");
			return admitManualFiles(store, ownership, restore, before, after, await capture(files.map((f) => f.path)), files, undefined, claimBudgetMs, availableOnly);
		},
		captureObservedInput: (baseline, observed, paths, stats) =>
			baseline && !paths ? captureBaseline(baseline, undefined, undefined, {}, observed, stats) : capture(paths, observed, true, stats),
		expandInput: async (before, paths) => {
			const current = await capture(paths, undefined, true);
			const topology = toolTopologies.get(current)!;
			return overlayVersions(store, topology, current, new Map(before.scopePaths!.map((p) => [p, before.manifestId])), true);
		},
		receiptSnapshots: async (run, baseline) => {
			if ((run.failure && run.failure.code !== "unattributed_paths") || run.witnesses === null || !await manualSessionBound()) {
				throw run.failure ?? new Error("写入凭据未绑定会话");
			}
			const files = new Map([...run.files, ...(run.handoffs ?? [])].filter(([p]) =>
				run.versions.has(p) && !run.witnesses?.has(p) && !run.unverified?.has(p)));
			if (!files.size) throw new Error("缺少可独立恢复的文件回执");
			const paths = [...files.keys()].sort();
			const proven = { ...run, failure: undefined, opaque: false, files };
			// 结算重采失败时只用工具实际读回的字节，不能把局部回执拼成整树快照。
			if (baseline && coversPaths(baseline, paths) && !changesNeedFullCapture(paths) && !run.manualExcludedRoots?.length &&
				baseline.roots.every(root => root.state === "active") && process.env.PI_UNDO_FULL_CAPTURE !== "1") {
				const proofs = new Map([...files].map(([path, file]) => [path, { stamp: file.stamp, head: run.versions.get(path)!.after }]));
				const topology = await verifyFrozenFiles(baseline, paths, proofs, run.captureStats);
				if (topology) {
					const images = new Map([...files].map(([path, file]) => [path, file.after]));
					const after = await withCaptureRetry(() => store.patchFileImages(topology, baseline, images, "receipts"),
						{ phase: "publish", stats: run.captureStats });
					return settleToolWrites(store, ownership, topology, baseline, after, proven, async () => []);
				}
			}
			const live = await withCaptureRetry(() => capture(paths, undefined, true), { phase: "receipt", stats: run.captureStats });
			return settleToolWrites(store, ownership, toolTopologies.get(live)!, live, live, proven, async () => []);
		},
		settleToolWrites: async (before, after, run) => {
			const topology = captureTopologies.get(after.topologyFingerprint);
			if (topology === undefined) throw new Error("结算拓扑已失效");
			const settled = await settleToolWrites(store, ownership, topology, before, after, run, () => dependencies.changedPaths(before, after));
			await run.versionsReady;
			if (run.failure) throw run.failure;
			return settled;
		},
		isObservation: id => store.isObservation(id),
		isDeferred: manifest => store.isDeferred(manifest),
		discardObservations: () => store.discardObservations(),
		persistToolSnapshots: async (before, after, changed, review, run) => {
			const scope = [...new Set([...changed, ...review.map(f => f.path)])].sort();
			if (!scope.length && before.manifestId === after.manifestId && await store.isObservation(before.manifestId)) {
				const empty = await withCaptureRetry(captureSessionOnly, { phase: "settled", stats: run.captureStats });
				return { before: empty, after: empty };
			}
			const reuse = controller?.listCheckpoints().at(-1)?.afterManifestId;
			const left = await store.persistObservation(before, scope, { reuse, captureStats: run.captureStats });
			const allowDeferred = !run.failure && !review.length && changed.length === 1 && !run.unverified?.size &&
				run.files.get(changed[0]!)?.before === null;
			const right = before.manifestId === after.manifestId ? left : await store.persistObservation(after, scope, { base: left, allowDeferred, captureStats: run.captureStats });
			const files = run.failure ? run.handoffs : run.files;
			for (const path of changed) {
				const change = files?.get(path), edge = run.versions.get(path);
				if (!edge || !change?.before || change.before.mode !== change.after.mode ||
					Math.max(change.before.bytes.length, change.after.bytes.length) > FRAGMENT_BYTES) continue;
				await ownership.versions.lineage.register({ ...edge, ...(change.append ? { append: true } : {}), root: originRoot, backend, workspace: ownership.workspace,
					left: left.manifestId, right: right.manifestId });
			}
			return { before: left, after: right };
		},
		treeWriteScope: (current, target, origin, destination) => treeWriteScope(store, ownership, current, target, origin, destination,
			(a, b, paths) => restore.manifestConflicts(a, b, paths), toolTopologies.get(current)),
		fragmentRestore: async (versions, sourceId, targetId, conflicts, action, partial) => {
			const [rollback, source, target] = await allCompleted([capture(versions.map((v) => v.path)), store.loadManifest(sourceId, { immutable: true }),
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
		findUserEntryAfter: (startEntryId) => findUserEntryAfter(session, startEntryId),
		resolveSessionTarget: (action, checkpoint) => action === "undo"
			? logicalLeafAt(session, entryParent(session, checkpoint.userEntryId))
			: checkpoint.endLeafId,
		navigateSession: async (action, checkpoint) => {
			if (commandContext === undefined) throw new Error("command context 不可用");
			const targetId = action === "undo" ? checkpoint.userEntryId : checkpoint.endLeafId;
			if (sessionless && manager.getEntry(targetId) === undefined) throw new Error("无会话历史条目不可导航");
			internalNavigation = true;
			try {
				const result = await commandContext.navigateTree(targetId, { summarize: false });
				return { cancelled: result.cancelled, logicalLeafId: sessionStateFor(session).getLogicalLeafId() };
			} finally {
				internalNavigation = false;
			}
		},
		restoreSessionLeaf: async (logicalLeafId) => {
			if (commandContext === undefined) return false;
			let targetId = sessionNavigationEntry(session, logicalLeafId);
			if (sessionless && (targetId === undefined || manager.getEntry(targetId) === undefined)) {
				if (sessionStateFor(session).getLogicalLeafId() === logicalLeafId) return true;
				targetId = undefined;
				for (const value of session.getEntries()) {
					if (!isRecord(value) || typeof value.id !== "string" || manager.getEntry(value.id) === undefined) continue;
					if (sessionStateFor(session, value.id).getLogicalLeafId() === logicalLeafId) {
						targetId = value.id;
						break;
					}
				}
			}
			if (targetId === undefined) return false;
			if (sessionless && manager.getEntry(targetId) === undefined) return false;
			internalNavigation = true;
			try {
				const result = await commandContext.navigateTree(targetId, { summarize: false });
				return !result.cancelled && sessionStateFor(session).getLogicalLeafId() === logicalLeafId;
			} finally {
				internalNavigation = false;
			}
		},
		resolveTreeTarget: async (targetEntryId) =>
			resolveTreeTarget(historyView(session, sessionIdentity, historyBoundary).source, sessionIdentity, targetEntryId, resolvedAfter),
		appendControl: async (customType, data) => {
			if (sessionless) await sessionless.flush();
			if (customType === "pi-undo:start" || customType === "pi-undo:barrier") await progress?.clear().catch(() => {});
			const id = await appendControlEntry(pi, session, customType,
				backend === "files" && customType === "pi-undo:start" && isRecord(data) ? { ...data, snapshotBackend: profile,
					...(multiRoot(selection) && { snapshotRoots: selection }) } : data);
			if (sessionless) await sessionless.flush();
			// 只在检查点已发布后保存旁置证据；私有缓存缺失时不得凭目录名称推断来源。
			if (id && customType === "pi-undo:checkpoint" && isRecord(data) && typeof data.checkpointId === "string") {
				if (Array.isArray(data.changedPaths) && data.changedPaths.length) repositories?.retainForUndo();
				await writes.saveSibling(data.checkpointId).catch(rethrowOperationFailure);
				await progress?.clear().catch(() => {});
			}
			return id;
		},
		appendCursor: async (cursor) => {
			if (!sessionless) return cursorWriter.appendCursor(cursor, pi, sourceFor(manager));
			const appender = {
				appendEntry: async (customType: string, data?: unknown) => {
					await sessionless!.flush();
					pi.appendEntry(customType, data);
					await sessionless!.flush();
				},
			};
			return cursorWriter.appendCursor(cursor, appender, sourceFor(session));
		},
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
				const changes = filterIgnoredChanges(await repositories?.changesSince(context.cwd, cursor));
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
		changeCursor: () => backend === "git" ? repositories?.changeCursor() : undefined,
		probeChanges: async (cursor) => filterIgnoredChanges(await repositories?.changesSince(context.cwd, cursor)),
		keepAlive: () => repositories?.keepAlive(),
		captureSafety: async (referenceManifestId, targetManifestId, scopePaths) => {
			home?.assertScope(scopePaths);
			const [reference, target] = await allCompleted([
				store.loadManifest(referenceManifestId, { immutable: true }),
				store.loadManifest(targetManifestId, { immutable: true }),
			]);
			if (store.isDeferred(reference)) {
				// 禁止用预制包绕过首次备份。锁内先核对现场，再抓取独立回滚端；写 WAL 前重验两份清单。
				if (scopePaths.length !== 1 || reference.scopePaths?.[0] !== scopePaths[0] ||
					!await restore.canReuseManifestSource(reference, target, scopePaths)) throw new WriteConflict(scopePaths);
				try {
					const live = await capture(scopePaths, undefined, "backup");
					if (live.topologyFingerprint !== reference.topologyFingerprint ||
						(await restore.manifestConflicts(reference, live, scopePaths)).length) throw new WriteConflict(scopePaths);
					// 与普通基线共用逐文件刷盘流程，不能把临时观察 ID 写入事务。
					const durable = await store.persistObservation(live, [...scopePaths]);
					await store.assertComplete(reference.manifestId, scopePaths);
					return durable;
				} finally { await store.discardObservations(); }
			}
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
			// 操作日志不在后台预制两份完整正文；事务仍沿用原有 WAL 和回滚保护。
			if (store.isOperation(current) || store.isOperation(target)) return;
			// 首次撤销后不要让可选的 redo 预制与尚未 COMMITTED 的事务争用磁盘。
			await waitForFinalization();
			checkOperation();
			await restore.prepareDurableRestore(current, target, scopePaths);
		},
		applyRestore: (plan, target, operation) => restore.apply(plan, target, {
			opId: operation.opId,
			mutationJournal: journal.mutationJournal(operation.opId),
			deferDurability: operation.disableDurablePack !== true,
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
		onOperationEnd: async (opId, result, action) => {
			const totalMs = Math.round(performance.now() - operationStarted);
			const counts = join(privateRoot, "diagnostics", `${manager.getSessionId()}-outcomes.json`);
			await recordOperationOutcome(workspaceLock, counts, action, result).catch(() => {});
			if (totalMs < 1_000 && (result.code === "ok" || result.code === "noop")) return;
			await writeJsonAtomic(join(privateRoot, "diagnostics", `${manager.getSessionId()}-latest.json`), {
				schemaVersion: 1, opId, action, code: result.code, totalMs, phases, restoreTimings,
				backend: profile, changedFiles: result.changedFiles, retainedFiles: result.retainedFiles ?? 0,
				history: controller?.history(), historyPaused: controller?.isHistoryPaused(),
				operationTimings: result.timings ?? [], settlement: result.settlement ?? null, processes: diagnostics,
			});
		},
		onSettlement: async (settlement: SettlementDiagnostic, writeProofNotice) => {
			if (settlement.outcome === "failed" && settlement.failureStage !== "settled.input" && progress?.pending() && !controller?.history().locked) {
				context.ui.notify("本轮结算中断，已保存独立写入回执。排除存储故障后，请在下一条消息前运行 /undo 尝试恢复。", "warning");
			} else if (settlement.outcome === "failed" && settlement.failureStage === "settled.writeProof") {
				const detail = writeProofNotice ? `：${writeProofNotice}` : "";
				context.ui.notify(`本轮无法确认文件写入归属${detail}。本轮未建立撤销点，旧记录仍可用 /diff 查看。`, "warning");
			} else if (settlement.outcome === "ok" && settlement.failureCode) {
				const detail = writeProofNotice ?? (settlement.failureCode === "input_capture_failed" ? "输入前快照失败" : "结算快照失败");
				context.ui.notify(`${detail}。已按独立回执保留 ${settlement.changedFiles ?? 0} 个文件的撤销点，未核验项不会自动恢复。`, "warning");
			} else if (settlement.outcome === "ok" && process.env.PI_UNDO_BASH_REVIEW === "1") {
				const preview = controller?.manualPreview();
				if (preview && !preview.files.length) context.ui.notify("本轮有无法核验的文件变化，未授予文件恢复权限。撤销时可选择仅撤对话。", "warning");
				else if (preview) context.ui.notify(`本轮已记录 ${settlement.changedFiles ?? 0} 个文件，另有 ${preview.files.length} 个待确认。撤销时选择，或用 /undo checkpoint 提前确认。`, "info");
			}
			if (home && settlement.outcome === "ok" && settlement.unverifiedCount) {
				context.ui.notify("主目录安全模式：未扫描整个工作区。无法核验的工具改动不会随对话撤销。", "warning");
			}
			if (settlement.outcome === "ok" && settlement.skippedNestedPaths !== undefined) {
				context.ui.notify(`本轮有 ${settlement.skippedNestedPaths} 项涉及独立子工作区，未计入父会话的文件撤销。子窗口正常退出后可用 /undo reclaim <相对目录> 收回。`, "info");
			}
			if (settlement.outcome === "ok" && settlement.fastPath !== "session_only") maintenance.schedule();
			const recovered = Object.values(settlement.captureStats ?? {}).some(s => s.firstFailures > 0);
			if (!recovered && settlement.outcome === "ok" && !settlement.failureCode && settlement.durationMs < 1_000 && settlement.fastPath === undefined) return;
			await writeJsonAtomic(join(privateRoot, "diagnostics", `${manager.getSessionId()}-settlement-diagnostic.json`), {
				schemaVersion: 1, backend: profile,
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
		if (backend === "git" && startupRecovery.kind !== "locked") {
			// 待收尾的包始终有独立副本；争锁失败或助手不兼容时留给下次显式重打包。
			await resumeSessionRepacks(originRoot, ownership.workspace).catch(rethrowOperationFailure);
		}
		historyBoundary = await loadRecoveryBoundary(privateRoot, sessionIdentity);
		const view = historyView(session, sessionIdentity, historyBoundary);
		const rebuilt = view.incomplete ? { undoStack: [], redoStack: [], historyPaused: true } : rebuildControllerState(view.source, sessionIdentity);
		const projectRuntime = (checkpoint: CheckpointRecord): CheckpointRecord => {
			if (!sessionless || checkpoint.filesOnly || liveEntryIds === undefined) return checkpoint;
			if (liveEntryIds.has(checkpoint.startEntryId) && liveEntryIds.has(checkpoint.userEntryId) && liveEntryIds.has(checkpoint.endLeafId)) {
				return checkpoint;
			}
			return projectHistory(checkpoint, { checkpointId: checkpoint.checkpointId, filesOnly: true });
		};
		const restored = {
			...rebuilt,
			...(rebuilt.undoStack === undefined ? {} : { undoStack: rebuilt.undoStack.map(projectRuntime) }),
			...(rebuilt.redoStack === undefined ? {} : { redoStack: rebuilt.redoStack.map((entry) => ({
				...entry, checkpoint: projectRuntime(entry.checkpoint),
			})) }),
		};
		const pending = [...(restored.undoStack ?? []), ...(restored.redoStack ?? []).map((entry) => entry.checkpoint)]
			.filter((checkpoint) => isCheckpointAfterPending(checkpoint));
		for (const checkpoint of pending) {
			const id = await afterIndex.load(checkpoint);
			if (id !== undefined) resolvedAfter.set(checkpoint.checkpointId, id);
		}
		if (sessionless) await sessionless.activateLive();
		controller = new UndoControllerImpl(dependencies, {
			...restored,
			undoStack: restored.undoStack?.map((checkpoint) => applyResolvedAfter(checkpoint, resolvedAfter)),
			redoStack: restored.redoStack?.map((entry) => ({ ...entry, checkpoint: applyResolvedAfter(entry.checkpoint, resolvedAfter) })),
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
		async storage(action: StorageAction, mode: StorageCommandMode = "objects", signal?: AbortSignal, memory?: number, details?: boolean, confirmation?: string, exclude?: string): Promise<string> {
			// 按清单核验几十 GiB 的历史可能远超普通撤销的五分钟预算；不延长争锁等待。
			const scanHistory = mode === "usage-all" || (action !== "usage" && mode !== "temp");
			let progressPrefix = "";
			return withRecoveryBudget(async () => {
				checkOperation();
				if (await realpath(privateRoot) !== originRoot) throw new Error("私有目录已变化");
				if (action === "usage" && mode !== "usage-all") return storageUsage(originRoot);
				const deadline = Date.now() + COMMAND_LOCK_WAIT_MS;
				await waitForCommandBackground(maintenance.pause().then(waitForFinalization), deadline);
				// 全局命令在每个目标库内单独取锁，不跨项目持有发起窗口的工作区锁。
				const global = mode === "history" || mode === "physical-all" || mode === "dedup-all" || mode === "optimize-all" || mode === "repack-all" ||
					mode === "deep-all" || mode === "usage-all" || mode === "slim-all" || mode === "baseline-all" || mode === "delta-all" || mode === "cache-all" || mode === "orphaned-all";
				const lease = global ? undefined : await ownership.acquireMutationLock(workspaceLock, "workspace", deadline);
				try {
					await ownership.checkIdentity();
					if (activeController.isCheckpointPending() || !context.isIdle()) throw new Error("检查点仍在结算");
					if (global) {
						const sessions = await prospectiveCanonicalPath(sessionsRoot);
						if (isWithin(ownership.workspace, sessions) || isWithin(sessions, ownership.workspace)) {
							throw new Error("会话目录与工作区重叠");
						}
						if (mode === "history") {
							const { compactSessions } = await import("./session-compact.ts");
							return await compactSessions(sessionsRoot, workspaceRegistryDir, originRoot, action === "collect", confirmation);
						}
						return await maintainSessions(mode, sessionsRoot, action === "collect",
							(root) => root !== originRoot || (!activeController.history().locked && !activeController.isCheckpointPending() && context.isIdle()),
							(index, total) => { progressPrefix = "全局 " + index + "/" + total + " · "; }, memory, details, confirmation, workspaceRegistryDir, exclude);
					}
					if (activeController.history().locked || (await journal.loadPending()).length) throw new Error("请先完成恢复事务");
					const expected = backend === "files" ? join(originRoot, "files-v1") : originRoot;
					if (await realpath(privateRoot) !== originRoot || await prospectiveCanonicalPath(expected) !== expected) {
						throw new Error("快照目录已变化");
					}
					return profile + " · " + await store.sweepObjects(ownership.workspace, action === "collect", deadline, mode);
				} finally {
					if (operationHasUnconfirmedExit()) activeController.markRecoveryRequired("maintenance_process_exit_unconfirmed");
					else await lease?.release();
				}
			}, {
				signal,
				timeoutMs: configuredTimeout("PI_UNDO_OPERATION_TIMEOUT_MS", scanHistory ? 3_600_000 : 300_000),
				onProgress: (phase) => reporter.setOperationPhase(progressPrefix + phase),
			});
		},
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
				progress?.close();
				await store.discardObservations().catch(rethrowOperationFailure);
				await finalizationQueue;
				if (sessionless) await sessionless.flush();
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
				newLeafId: logicalLeafAt(session, event.newLeafId),
				navigationTargetLeafId: logicalLeafAt(session,
					event.summaryEntry === undefined ? event.newLeafId : event.summaryEntry.parentId),
			};
		},
	};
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

async function externalWorkspaceRegistryDirectory(directory: string, cwd: string): Promise<string> {
	const workspace = await realpath(cwd);
	const candidate = await prospectiveCanonicalPath(directory);
	if (!isWithin(fold(workspace), fold(candidate)) && !isWithin(fold(candidate), fold(workspace))) return directory;
	return externalDirectory(directory, workspace, "workspace-registry", join(dirname(workspace), ".pi-undo-workspaces-v1"));
}

/** 工作区内的 Pi 会话目录不进入快照，避免撤销会话文件或把其他窗口的会话写入算成项目改动。 */
async function internalWorkspaceExclusions(root: string, paths: readonly (string | undefined)[]): Promise<string[]> {
	const found = new Set<string>();
	for (const path of paths) {
		if (!path) continue;
		const canonical = await prospectiveCanonicalPath(path).catch(() => undefined);
		if (canonical === undefined || canonical === root || !isWithin(root, canonical)) continue;
		const relativePath = logicalPath(relative(root, canonical));
		if (relativePath === "." || relativePath.split("/").some((part) => part.toLowerCase() === ".git")) continue;
		found.add(relativePath);
	}
	const sorted = [...found].sort((left, right) => left.length - right.length || left.localeCompare(right));
	const result: string[] = [];
	for (const path of sorted) {
		if (!result.some((parent) => path === parent || path.startsWith(parent + "/"))) result.push(path);
	}
	return result;
}

function fold(path: string): string {
	return path.normalize("NFC").toUpperCase().normalize("NFC");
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
