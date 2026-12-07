import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { writeJsonAtomic } from "./atomic-fs.ts";
import {
	createDurablePack,
	hasDurablePack,
	loadDurablePack,
	publishCachedDurablePack,
	publishResidentDurablePack,
	removeDurablePack,
	reportDurablePackTiming,
	type DurablePackPreparationOptions,
	type DurableLeafInput,
	type DurablePack,
	type DurablePackEntryInput,
} from "./durable-pack.ts";
import { assertOperationId, canonicalJson, checksum } from "./encoding.ts";
import { MutationJournal } from "./mutation-journal.ts";
import { allCompleted, checkOperation, rethrowOperationFailure, isUnconfirmedExit, operationFailure, withRecoveryBudget } from "./operation-context.ts";
import { allowsNativeMountFastPaths } from "./native-capabilities.ts";
import { createNativeFileBatch, nativeRestoreCapability } from "./native-restore.ts";
import { recoverPackedMutations } from "./packed-recovery.ts";
import { FILES_IGNORE_POLICY, type ManifestId, type RestorePath, type SnapshotManifest, type SnapshotRoot } from "./model.ts";
import {
	assertNoSymlinkEscape,
	assertNoSymlinkParents,
	MutationPathIndex,
	relativeSafePath,
	sortedHasPath,
	sortedPathIsCovered,
	sortedPathOverlaps,
	sortDeletePaths,
	sortWritePaths,
} from "./path-safety.ts";
import { RootDiscovery, type RootTopology } from "./root-discovery.ts";
import {
	QuarantineManager,
	fingerprintAbsent,
	fingerprintBytes,
	fingerprintSymlink,
	type DeleteLeafRequest,
	type ReplaceFileRequest,
} from "./quarantine.ts";
import { SnapshotStore, SnapshotStoreError } from "./snapshot-store.ts";
import { WorkspaceLock } from "./workspace-lock.ts";

const PREPARED_PLAN_CACHE_LIMIT = 2;
const PREPARED_PLAN_PATH_LIMIT = 8_192;
const SOURCE_PROOF_PATH_CACHE_LIMIT = 65_536;
const SOURCE_PROOF_MAX_AGE_MS = 10_000;
const DURABLE_CACHE_INDEX_LIMIT = 16;
const DURABLE_CACHE_INDEX_FILE = "index.json";
const DURABLE_PACK_MEMORY_MAX_BYTES = 8 * 1024 * 1024;
const RESTORE_FILE_BATCH_MAX_ENTRIES = 1_024;
const RESTORE_FILE_BATCH_MAX_BYTES = 64 * 1024 * 1024;
const RESTORE_FILE_PREPARE_CONCURRENCY = 32;
const RESTORE_FILE_VERIFY_CONCURRENCY = 32;

export interface RestorePlan {
	currentManifestId: ManifestId;
	targetManifestId: ManifestId;
	boundaryRoots: string[];
	deletePaths: string[];
	writePaths: string[];
	scopePaths?: string[];
	planDigest: string;
}

export interface RestoreResult {
	code: "ok" | "restore_failed_safe" | "partial_restore" | "recovery_required";
	verifiedPaths: number;
	totalPaths: number;
	postFingerprint?: string;
	failureCode?: "operation_cancelled" | "operation_timeout";
}

export interface RestoreEngine {
	plan(current: SnapshotManifest, target: SnapshotManifest, scopePaths?: readonly string[], options?: DurablePackPreparationOptions): Promise<RestorePlan>;
	apply(plan: RestorePlan, target: SnapshotManifest, options?: RestoreApplyOptions): Promise<RestoreResult>;
}

export interface RestoreApplyOptions {
	readonly opId: string;
	readonly mutationJournal: MutationJournal;
	readonly forceTargetArtifactSync?: boolean;
	readonly deferDurability?: boolean;
	/** 调用方已持有 workspace 独占锁时，可略过 visible-pre 枚举后的重复 topology 扫描。 */
	readonly workspaceLockHeld?: boolean;
	/** 报告 apply 内部阶段耗时；回调异常不影响恢复结果。 */
	readonly onTiming?: (phase: string, durationMs: number) => void;
}

export interface RestoreEngineOptions {
	readonly workspaceRoot: string;
	readonly store: SnapshotStore;
	readonly discovery?: RootDiscovery;
	readonly beforeMutation?: (mutation: RestoreMutation) => void | Promise<void>;
	/** 仅用于测试：覆盖进程内已加载 durable pack 的内存预算。 */
	readonly durablePackCacheMaxBytes?: number;
}

export interface RestoreMutation {
	readonly phase: "apply" | "rollback";
	readonly ordinal: number;
	readonly kind: "delete" | "mkdir" | "write" | "symlink";
	readonly path: string;
}

interface OwnedPath {
	readonly absolutePath: string;
	readonly entry: RestorePath;
	readonly root: SnapshotRoot;
}

interface PathAttestation {
	readonly fingerprint: string;
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mode: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	readonly linkText?: string;
}

interface EntryVerification {
	readonly fingerprint: string;
	readonly attestation: PathAttestation;
}

interface VisibleSubsetCheck {
	/**
	 * 调用方刚刚完成 topology discovery 且随后没有文件 mutation 时为 true，可跳过枚举入口的重复校验。
	 * 枚举结束后的校验仍然执行，所以该窗口内的漂移依然被拒绝。
	 */
	readonly topologyValidated: boolean;
	/**
	 * 调用方持有工作区独占锁、且枚举前已通过 discover 确认 topology 未变化时为 true。
	 * 允许跳过 listVisibleLeafPaths 结束后的二次 topology 校验（visible-paths-post 扫描），
	 * 以避免对整个工作区进行冗余全量目录枚举。
	 */
	readonly skipPostTopologyCheck?: boolean;
	readonly extraExclusions?: readonly string[];
	readonly scopePaths?: readonly string[];
	readonly ownedPaths?: readonly (ReadonlyMap<string, OwnedPath> | undefined)[];
}

interface PreparedRestorePlan {
	readonly plan: RestorePlan;
	readonly currentPaths: ReadonlyMap<string, OwnedPath>;
	readonly targetPaths: ReadonlyMap<string, OwnedPath>;
}

interface PendingSourceProof {
	readonly key: string;
	readonly currentPaths: ReadonlyMap<string, OwnedPath>;
	readonly createdAt: number;
}

interface DurableCacheIndexEntry {
	readonly currentManifestId: ManifestId;
	readonly targetManifestId: ManifestId;
	readonly scopePaths: readonly string[];
	readonly planDigest: string;
	readonly packChecksum: string;
}

interface DurableCacheIndex {
	readonly schemaVersion: 1;
	entries: DurableCacheIndexEntry[];
}

interface CachedDurablePack {
	readonly currentManifestId: ManifestId;
	readonly targetManifestId: ManifestId;
	readonly path: string;
	readonly packChecksum: string;
	readonly pinReason: string;
	readonly pinsDeferred: boolean;
}

interface CachedDurablePair {
	readonly planDigest: string;
	readonly pack: DurablePack;
	readonly bytes: number;
}

type DurableIndexDisk =
	| { readonly kind: "ok"; readonly index: DurableCacheIndex }
	| { readonly kind: "missing" }
	| { readonly kind: "corrupt" }
	| { readonly kind: "unavailable" };

interface MutationContext {
	readonly phase: RestoreMutation["phase"];
	readonly sourceManifestId: ManifestId;
	readonly targetManifestId: ManifestId;
	readonly sourcePaths: ReadonlyMap<string, OwnedPath>;
	readonly targetPaths: ReadonlyMap<string, OwnedPath>;
	readonly plannedDeletePaths: ReadonlySet<string>;
	readonly sourceIgnoredPaths: ReadonlySet<string>;
	readonly mutationJournal: MutationJournal;
	readonly quarantine: QuarantineManager;
	ordinal: number;
}

export class RestoreEngine {
	private readonly requestedWorkspaceRoot: string;
	private readonly workspaceRoot: string;
	private readonly store: SnapshotStore;
	private readonly discovery: RootDiscovery;
	private readonly beforeMutation: RestoreEngineOptions["beforeMutation"];
	private readonly preparedPlans = new Map<string, PreparedRestorePlan>();
	private readonly preparedPathsByPlan = new WeakMap<RestorePlan, PreparedRestorePlan>();
	private pendingSourceProof: PendingSourceProof | undefined;
	private pendingSourceProofTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly durablePackCache = new Map<string, CachedDurablePack>();
	private readonly durablePackByPair = new Map<string, CachedDurablePair>();
	private readonly verifiedDurablePacks = new Set<string>();
	private readonly durableIndexLock = new WorkspaceLock({
		leaseMs: 10_000,
		retryMs: 25,
		acquireTimeoutMs: 1_000,
	});
	private readonly durablePackCacheMaxBytes: number;
	private durableIndex: DurableCacheIndex | undefined;
	private durableIndexQueue: Promise<void> = Promise.resolve();
	private durablePackMemoryBytes = 0;

	constructor(options: RestoreEngineOptions) {
		this.requestedWorkspaceRoot = resolve(options.workspaceRoot);
		this.workspaceRoot = realpathSync(this.requestedWorkspaceRoot);
		this.store = options.store;
		this.discovery = options.discovery ?? new RootDiscovery();
		this.beforeMutation = options.beforeMutation;
		this.durablePackCacheMaxBytes = options.durablePackCacheMaxBytes ?? DURABLE_PACK_MEMORY_MAX_BYTES;
		if (!Number.isSafeInteger(this.durablePackCacheMaxBytes) || this.durablePackCacheMaxBytes <= 0) {
			throw new Error("durable pack 内存预算必须是正整数");
		}
	}

	private async compatibleApplyOptions(): Promise<{
		readonly directory: string;
		readonly options: RestoreApplyOptions;
	}> {
		const directory = await mkdtemp(join(tmpdir(), "pi-undo-restore-compat-"));
		const opId = `compat-${randomUUID()}`;
		return {
			directory,
			options: {
				opId,
				mutationJournal: new MutationJournal(join(directory, "mutations.jsonl"), opId),
			},
		};
	}

	async plan(
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths?: readonly string[],
		options: DurablePackPreparationOptions = {},
	): Promise<RestorePlan> {
		const validationStarted = performance.now();
		SnapshotStore.validateManifest(this.store, current);
		SnapshotStore.validateManifest(this.store, target);
		const scope = scopePaths === undefined ? undefined : this.canonicalScope(scopePaths);
		const canonicalScopePaths = scope === undefined ? undefined : [...scope];
		assertCompatibleManifests(current, target, scope);
		reportDurablePackTiming(options, "plan.validate", validationStarted);
		const completeStarted = performance.now();
		await allCompleted([
			this.store.assertComplete(current.manifestId, canonicalScopePaths),
			this.store.assertComplete(target.manifestId, canonicalScopePaths),
		]);
		reportDurablePackTiming(options, "plan.complete", completeStarted);
		return this.computePlan(current, target, scope, canonicalScopePaths, options);
	}

	private async computePlan(
		current: SnapshotManifest,
		target: SnapshotManifest,
		scope: ReadonlySet<string> | undefined,
		canonicalScopePaths: readonly string[] | undefined,
		options: DurablePackPreparationOptions = {},
	): Promise<RestorePlan> {
		const isScopedPath = (path: string): boolean => scope === undefined || scope.has(path);
		const prepared = canonicalScopePaths === undefined
			? undefined
			: this.findPreparedPlan(current.manifestId, target.manifestId, canonicalScopePaths);
		if (prepared !== undefined) {
			this.clearPendingSourceProof();
			// 后台 durable prepare 已读取并验证过同一对 immutable manifest；复用路径表，
			// 避免 undo 前再执行一轮 listTree 与 diff。
			const pathsStarted = performance.now();
			reportDurablePackTiming(options, "plan.paths", pathsStarted);
			const diffStarted = performance.now();
			reportDurablePackTiming(options, "plan.diff", diffStarted);
			return cloneRestorePlan(prepared.plan);
		}

		if (canonicalScopePaths === undefined) this.clearPendingSourceProof();
		const pathsStarted = performance.now();
		const pendingSourcePaths = canonicalScopePaths === undefined
			? undefined
			: this.takePendingSourceProof(current.manifestId, target.manifestId, canonicalScopePaths);
		const [currentPaths, targetPaths] = await allCompleted([
			pendingSourcePaths ?? this.readOwnedPaths(current, canonicalScopePaths),
			this.readOwnedPaths(target, canonicalScopePaths),
		]);
		reportDurablePackTiming(options, "plan.paths", pathsStarted);
		const diffStarted = performance.now();
		const targetIgnoredProof = new IgnoredProofIndex(ignoredWorkspacePaths(target));
		// 只在文件模式下，把任一侧明确排除的子树留给用户。恢复规则本身不等于接管其中的内容。
		const opaque = [...current.roots, ...target.roots].filter((root) => root.ignorePolicy === FILES_IGNORE_POLICY)
			.flatMap((root) => root.ignoredPresentPaths.map((path) => workspacePath(root.relativeRoot, path))).sort();
		const deleteByRoot = new Map<string, string[]>();
		const writeByRoot = new Map<string, string[]>();

		for (const [path, owned] of currentPaths) {
			if (!isScopedPath(path) || (opaque.length > 0 && sortedPathOverlaps(opaque, path))) continue;
			const targetOwned = targetPaths.get(path);
			if (targetOwned !== undefined && !sameEntry(owned.entry, targetOwned.entry)) {
				if (targetOwned.entry.kind !== owned.entry.kind || targetOwned.entry.kind === "symlink") {
					appendPath(deleteByRoot, owned.root.relativeRoot, path);
				}
				continue;
			}
			if (targetOwned === undefined) {
				if (targetIgnoredProof.isProtected(path, owned.entry.kind)) {
					continue;
				}
				appendPath(deleteByRoot, owned.root.relativeRoot, path);
			}
		}

		for (const [path, owned] of targetPaths) {
			if (!isScopedPath(path) || (opaque.length > 0 && (owned.entry.kind === "directory"
				? sortedPathIsCovered(opaque, path) : sortedPathOverlaps(opaque, path)))) continue;
			const currentOwned = currentPaths.get(path);
			if (currentOwned === undefined || !sameEntry(currentOwned.entry, owned.entry)) {
				appendPath(writeByRoot, owned.root.relativeRoot, path);
			}
		}

		const boundaryRoots = [...new Set([
			...current.roots.map((root) => root.relativeRoot),
			...target.roots.map((root) => root.relativeRoot),
		])].sort(comparePaths);
		const deletePaths = sortDeletePaths([...deleteByRoot.values()].flat());
		const writePaths = orderedWritePaths(target.roots, writeByRoot, targetPaths);
		const semanticPlan = {
			currentManifestId: current.manifestId,
			targetManifestId: target.manifestId,
			boundaryRoots,
			deletePaths,
			writePaths,
			...(scope === undefined ? {} : { scopePaths: [...scope] }),
		};
		const plan = {
			...semanticPlan,
			planDigest: checksum(canonicalJson(semanticPlan)),
		};
		this.rememberPreparedPlan(plan, currentPaths, targetPaths);
		reportDurablePackTiming(options, "plan.diff", diffStarted);
		return plan;
	}

	/**
	 * 仅验证缓存 durable pack 对应 scope 的 source 文件。
	 * topology 的权威检查在 apply 的 restore-pre 阶段执行，避免同一 undo
	 * 在 safety reuse 与真正 mutation 前重复扫描整个工作区。
	 */
	async canReuseDurableSource(
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths: readonly string[],
	): Promise<boolean> {
		const pairKey = durablePairKey(current.manifestId, target.manifestId, scopePaths);
		let cached = this.durablePackByPair.get(pairKey);
		if (cached !== undefined && !this.durablePackCache.has(cached.planDigest)) {
			this.dropResidentDurablePack(pairKey);
			cached = undefined;
		}
		const fromPersistentIndex = cached === undefined;
		if (cached === undefined) {
			cached = await this.readIndexedDurablePack(current.manifestId, target.manifestId, scopePaths);
		}
		if (cached === undefined || cached.pack.opId !== `cache-${cached.planDigest}`) return false;
		const cacheJournal = new MutationJournal(
			join(dirname(cached.pack.storagePath), "mutations.jsonl"),
			`cache-${cached.planDigest}`,
		);
		try {
			if (await this.assertWorkspaceRootIdentity() !== current.workspaceIdentity) return false;
			if (fromPersistentIndex) {
				SnapshotStore.validateManifest(this.store, current);
				SnapshotStore.validateManifest(this.store, target);
				const scope = this.canonicalScope(scopePaths);
				assertCompatibleManifests(current, target, scope);
				const expected = await this.computePlan(current, target, scope, [...scope]);
				if (expected.planDigest !== cached.planDigest) return false;
			}
			// 这里只验证 durable pack 对应的 scope 源文件；完整 topology 校验由 apply
			// 的 restore-pre 阶段负责。若在这里再次 discover，成功路径会为同一个操作
			// 做两次全量目录扫描，而 apply 仍必须在真正 mutation 前重新确认 topology。
			const native = await createNativeFileBatch({
				workspaceRoot: this.workspaceRoot,
				planDigest: cached.planDigest,
				journal: cacheJournal,
				requiredCapability: nativeRestoreCapability(cached.pack),
			});
			if (native === undefined || !await native.verifySource(cached.pack)) return false;
			if (fromPersistentIndex) {
				await this.rememberDurablePackInMemory(
					cached.planDigest,
					current,
					target,
					scopePaths,
					cached.pack,
					`durable-cache:${cached.planDigest}`,
					false,
				);
			}
			const resident = this.durablePackByPair.get(pairKey);
			if (resident?.planDigest === cached.planDigest) {
				this.verifiedDurablePacks.add(`${pairKey}:${cached.planDigest}`);
			} else {
				this.verifiedDurablePacks.delete(`${pairKey}:${cached.planDigest}`);
			}
			return true;
		} catch (error) {
			rethrowOperationFailure(error);
			return false;
		}
	}

	/**
	 * durable pack 尚未完成时，尝试直接证明当前 workspace 就是 rollback source。
	 * 只核验本次 restore scope 的叶子，不扫描整个 workspace；完整 topology 与可见路径
	 * 仍由 apply 的 restore-pre/visible-pre 在真正 mutation 前复核。
	 */
	async canReuseManifestSource(
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths: readonly string[],
	): Promise<boolean> {
		this.clearPendingSourceProof();
		try {
			SnapshotStore.validateManifest(this.store, current);
			SnapshotStore.validateManifest(this.store, target);
			if (await this.assertWorkspaceRootIdentity() !== current.workspaceIdentity) return false;
			const scope = [...this.canonicalScope(scopePaths)];
			assertCompatibleManifests(current, target, new Set(scope));
			const prepared = this.findPreparedPlan(current.manifestId, target.manifestId, scope);
			const currentPaths = prepared === undefined
				? await this.readOwnedPaths(current, scope)
				: prepared.currentPaths;
			const fileGroups = new Map<string, OwnedPath[]>();
			const nonFilePaths = new Map<string, OwnedPath>();
			const absentPaths = new Set<string>();
			for (const path of scope) {
				if (path === ".") {
					return false;
				}
				const owned = currentPaths.get(path);
				if (owned === undefined) {
					absentPaths.add(path);
					continue;
				}
				if (owned.entry.kind === "directory") {
					// 目录 scope 不能由单个 lstat/hash 证明全部 rollback 内容。
					return false;
				}
				if (owned.entry.kind === "file") {
					const group = fileGroups.get(owned.root.relativeRoot) ?? [];
					group.push(owned);
					fileGroups.set(owned.root.relativeRoot, group);
				} else {
					nonFilePaths.set(path, owned);
				}
			}
			const fileResults = await allCompleted([...fileGroups.values()].map((files) =>
				this.verifySourceFiles(current.manifestId, files),
			));
			if (fileResults.some((result) => !result)) return false;
			for (const path of absentPaths) {
				await assertNoSymlinkEscape(this.workspaceRoot, path);
				if (!await this.pathIsAbsent(path)) return false;
			}
			for (const [path, owned] of nonFilePaths) {
				try {
					await this.verifyEntry(current.manifestId, owned);
				} catch {
					return false;
				}
			}
			if (prepared === undefined) {
				this.rememberPendingSourceProof(current.manifestId, target.manifestId, scope, currentPaths);
			}
			return true;
		} catch (error) {
			rethrowOperationFailure(error);
			return false;
		}
	}

	async prepareDurableRestore(
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths: readonly string[],
		options: DurablePackPreparationOptions = {},
	): Promise<void> {
		const started = performance.now();
		const plan = await this.plan(current, target, scopePaths, options);
		const prepared = this.takePreparedPlan(plan);
		reportDurablePackTiming(options, "prepare.plan", started);
		if (prepared === undefined) return;
		// durable pack 的 blob 读取和编码可能持续一段时间；保留已完成的 plan/path 表，
		// 让用户在此窗口触发 undo 时复用前序准备结果，而不是重新 listTree。
		this.rememberPreparedPlan(plan, prepared.currentPaths, prepared.targetPaths);
		if (!await this.canUseNativeFilePlan(plan, prepared.currentPaths, prepared.targetPaths)) return;
		const cacheRoot = await this.store.durableCacheDirectory();
		const cacheOpId = `cache-${plan.planDigest}`;
		const cacheJournal = new MutationJournal(
			join(cacheRoot, plan.planDigest, "mutations.jsonl"),
			cacheOpId,
		);
		await mkdir(dirname(cacheJournal.storagePath), { recursive: true });
		const pack = await createDurablePack(cacheJournal, {
			opId: cacheOpId,
			planDigest: plan.planDigest,
			// durablePackEntries 的 blob 是本次操作独占的 store 读取结果，可转移所有权。
			payloadOwnership: "transfer",
			entries: await this.durablePackEntries(
				current,
				target,
				prepared.currentPaths,
				prepared.targetPaths,
				plan,
				cacheOpId,
				options,
			),
		}, options);
		const pinStarted = performance.now();
		const pinReason = `durable-cache:${plan.planDigest}`;
		const pinned: ManifestId[] = [];
		try {
			for (const manifestId of new Set([current.manifestId, target.manifestId])) {
				await this.store.pin(manifestId, pinReason);
				pinned.push(manifestId);
			}
		} catch (error) {
			await Promise.all(pinned.map((manifestId) => this.store.unpin(manifestId, pinReason).catch(() => {})));
			await rm(dirname(pack.storagePath), { recursive: true, force: true }).catch(() => {});
			throw error;
		}
		reportDurablePackTiming(options, "prepare.pin", pinStarted);
		const indexStarted = performance.now();
		await this.rememberDurablePack(
			plan.planDigest,
			current,
			target,
			scopePaths,
			pack,
			pinReason,
		);
		this.rememberPreparedPlan(plan, prepared.currentPaths, prepared.targetPaths);
		reportDurablePackTiming(options, "prepare.index", indexStarted);
		reportDurablePackTiming(options, "prepare.total", started);
	}

	private async rememberDurablePack(
		planDigest: string,
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths: readonly string[],
		pack: DurablePack,
		pinReason: string,
	): Promise<void> {
		await this.rememberDurablePackInMemory(planDigest, current, target, scopePaths, pack, pinReason, true);
		await this.enqueueDurableIndex(async () => {
			const lease = await this.acquireDurableIndexLease();
			if (lease === undefined) return;
			try {
				const disk = await this.readDurableIndexFromDisk();
				if (disk.kind === "unavailable") return;
				this.durableIndex = disk.kind === "ok"
					? disk.index
					: { schemaVersion: 1, entries: [] };
				this.upsertDurableIndexEntry({
					currentManifestId: current.manifestId,
					targetManifestId: target.manifestId,
					scopePaths: [...scopePaths],
					planDigest,
					packChecksum: pack.packChecksum,
				});
				await this.evictPersistedDurablePacks(planDigest);
				await this.persistDurableIndex();
			} finally {
				await lease.release().catch(() => {});
			}
		});
	}

	private async rememberDurablePackInMemory(
		planDigest: string,
		current: SnapshotManifest,
		target: SnapshotManifest,
		scopePaths: readonly string[],
		pack: DurablePack,
		pinReason: string,
		pinsDeferred: boolean,
	): Promise<void> {
		this.durablePackCache.delete(planDigest);
		this.durablePackCache.set(planDigest, {
			currentManifestId: current.manifestId,
			targetManifestId: target.manifestId,
			path: pack.storagePath,
			packChecksum: pack.packChecksum,
			pinReason,
			pinsDeferred,
		});
		this.trimDurablePackMetadata();
		await this.rememberResidentDurablePack(
			durablePairKey(current.manifestId, target.manifestId, scopePaths),
			planDigest,
			pack,
		);
	}

	private trimDurablePackMetadata(): void {
		while (this.durablePackCache.size > PREPARED_PLAN_CACHE_LIMIT) {
			const oldest = this.durablePackCache.keys().next().value as string | undefined;
			if (oldest === undefined) break;
			this.durablePackCache.delete(oldest);
			this.dropResidentDurablePacks(oldest);
		}
	}

	private async rememberResidentDurablePack(
		pairKey: string,
		planDigest: string,
		pack: DurablePack,
	): Promise<void> {
		const bytes = await this.durablePackFileBytes(pack.storagePath);
		if (bytes > this.durablePackCacheMaxBytes) {
			const residentKey = `${pairKey}:${planDigest}`;
			this.verifiedDurablePacks.delete(residentKey);
			const existing = this.durablePackByPair.get(pairKey);
			if (existing?.planDigest === planDigest) this.dropResidentDurablePack(pairKey);
			return;
		}
		const previous = this.durablePackByPair.get(pairKey);
		if (previous !== undefined) {
			this.durablePackMemoryBytes -= previous.bytes;
			this.durablePackByPair.delete(pairKey);
		}
		this.durablePackByPair.set(pairKey, { planDigest, pack, bytes });
		this.durablePackMemoryBytes += bytes;
		while (this.durablePackMemoryBytes > this.durablePackCacheMaxBytes) {
			const oldest = this.durablePackByPair.keys().next().value as string | undefined;
			if (oldest === undefined) break;
			this.dropResidentDurablePack(oldest);
		}
	}

	private dropResidentDurablePack(pairKey: string): void {
		const cached = this.durablePackByPair.get(pairKey);
		if (cached === undefined) return;
		this.durablePackByPair.delete(pairKey);
		this.verifiedDurablePacks.delete(`${pairKey}:${cached.planDigest}`);
		this.durablePackMemoryBytes = Math.max(0, this.durablePackMemoryBytes - cached.bytes);
	}

	private dropResidentDurablePacks(planDigest: string): void {
		for (const [pairKey, cached] of this.durablePackByPair) {
			if (cached.planDigest === planDigest) this.dropResidentDurablePack(pairKey);
		}
		for (const key of this.verifiedDurablePacks) {
			if (key.endsWith(`:${planDigest}`)) this.verifiedDurablePacks.delete(key);
		}
	}

	private async readIndexedDurablePack(
		currentManifestId: ManifestId,
		targetManifestId: ManifestId,
		scopePaths: readonly string[],
	): Promise<CachedDurablePair | undefined> {
		const pairKey = durablePairKey(currentManifestId, targetManifestId, scopePaths);
		const existing = this.durablePackByPair.get(pairKey);
		if (existing !== undefined && this.durablePackCache.has(existing.planDigest)) return existing;
		if (existing !== undefined) this.dropResidentDurablePack(pairKey);
		const disk = await this.enqueueDurableIndex(async () => {
			const result = await this.readDurableIndexFromDisk();
			if (result.kind === "ok") this.durableIndex = result.index;
			return result;
		});
		const entries = disk.kind === "ok"
			? disk.index.entries
			: disk.kind === "unavailable" ? this.durableIndex?.entries : undefined;
		const entry = entries?.find((candidate) =>
			durablePairKey(candidate.currentManifestId, candidate.targetManifestId, candidate.scopePaths) === pairKey);
		if (entry === undefined || !isDigest(entry.planDigest) || !isDigest(entry.packChecksum)) return undefined;
		try {
			const cacheRoot = await this.store.durableCacheDirectory();
			const journal = new MutationJournal(
				join(cacheRoot, entry.planDigest, "mutations.jsonl"),
				`cache-${entry.planDigest}`,
			);
			if (!await hasDurablePack(journal)) return undefined;
			const pack = await loadDurablePack(journal, entry.planDigest, true);
			if (pack.packChecksum !== entry.packChecksum || pack.planDigest !== entry.planDigest) return undefined;
			return {
				planDigest: entry.planDigest,
				pack,
				bytes: await this.durablePackFileBytes(pack.storagePath),
			};
		} catch {
			return undefined;
		}
	}

	private enqueueDurableIndex<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.durableIndexQueue.then(operation, operation);
		this.durableIndexQueue = run.then(() => undefined, () => undefined);
		return run;
	}

	private async acquireDurableIndexLease(): Promise<{ release(): Promise<void> } | undefined> {
		try {
			return await this.durableIndexLock.acquire(await this.durableIndexLockIdentity());
		} catch (error) {
			rethrowOperationFailure(error);
			return undefined;
		}
	}

	private async durableIndexLockIdentity(): Promise<string> {
		const cacheRoot = await this.store.durableCacheDirectory();
		try {
			return `durable-cache:${await realpath(cacheRoot)}`;
		} catch {
			return `durable-cache:${resolve(cacheRoot)}`;
		}
	}

	private async readDurableIndexFromDisk(): Promise<DurableIndexDisk> {
		try {
			const cacheRoot = await this.store.durableCacheDirectory();
			const raw = await readFile(join(cacheRoot, DURABLE_CACHE_INDEX_FILE), "utf8");
			try {
				return { kind: "ok", index: parseDurableCacheIndex(JSON.parse(raw)) };
			} catch {
				return { kind: "corrupt" };
			}
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) return { kind: "missing" };
			return { kind: "unavailable" };
		}
	}

	private upsertDurableIndexEntry(entry: DurableCacheIndexEntry): void {
		const index = this.durableIndex ?? { schemaVersion: 1, entries: [] };
		const pairKey = durablePairKey(entry.currentManifestId, entry.targetManifestId, entry.scopePaths);
		index.entries = index.entries.filter((candidate) =>
			candidate.planDigest !== entry.planDigest &&
			durablePairKey(candidate.currentManifestId, candidate.targetManifestId, candidate.scopePaths) !== pairKey);
		index.entries.push(entry);
		this.durableIndex = index;
	}

	private async persistDurableIndex(): Promise<void> {
		if (this.durableIndex === undefined) return;
		try {
			const cacheRoot = await this.store.durableCacheDirectory();
			await writeJsonAtomic(join(cacheRoot, DURABLE_CACHE_INDEX_FILE), {
				schemaVersion: 1,
				entries: this.durableIndex.entries,
			});
		} catch {
			// 索引只是跨会话候选提示；写入失败不得让已经 pin 成功的 pack 准备失败。
		}
	}

	private async evictPersistedDurablePacks(keepPlanDigest: string): Promise<void> {
		while (this.durableIndex !== undefined && this.durableIndex.entries.length > DURABLE_CACHE_INDEX_LIMIT) {
			const oldest = this.durableIndex.entries.find((entry) => entry.planDigest !== keepPlanDigest);
			if (oldest === undefined) break;
			await this.dropPersistedDurablePack(oldest.planDigest);
		}
	}

	private async dropPersistedDurablePack(planDigest: string): Promise<void> {
		const cached = this.durablePackCache.get(planDigest);
		const indexed = this.durableIndex?.entries.find((entry) => entry.planDigest === planDigest);
		this.durablePackCache.delete(planDigest);
		this.dropResidentDurablePacks(planDigest);
		if (this.durableIndex !== undefined) {
			this.durableIndex.entries = this.durableIndex.entries.filter((entry) => entry.planDigest !== planDigest);
		}
		const pinReason = cached?.pinReason ?? `durable-cache:${planDigest}`;
		const manifests = [...new Set([
			...(cached === undefined ? [] : [cached.currentManifestId, cached.targetManifestId]),
			...(indexed === undefined ? [] : [indexed.currentManifestId, indexed.targetManifestId]),
		])];
		await Promise.all(manifests.map((manifestId) => this.store.unpin(manifestId, pinReason).catch(() => {})));
		try {
			await rm(join(await this.store.durableCacheDirectory(), planDigest), { recursive: true, force: true });
		} catch {
			// 淘汰失败只影响缓存占用，不影响当前 restore 正确性。
		}
	}

	private async durablePackFileBytes(path: string): Promise<number> {
		try {
			const stats = await lstat(path);
			if (stats.isFile() && !stats.isSymbolicLink() && stats.size > 0) return Number(stats.size);
		} catch {
			// 文件可能在加载后被其他进程淘汰；不能把已加载的 pack 当作零字节常驻。
		}
		return this.durablePackCacheMaxBytes + 1;
	}

	private findPreparedPlan(
		currentManifestId: ManifestId,
		targetManifestId: ManifestId,
		scopePaths: readonly string[],
	): PreparedRestorePlan | undefined {
		const canonicalScope = [...new Set(scopePaths)].sort(comparePaths);
		for (const prepared of this.preparedPlans.values()) {
			const candidate = prepared.plan;
			if (
				candidate.currentManifestId !== currentManifestId ||
				candidate.targetManifestId !== targetManifestId ||
				candidate.scopePaths === undefined ||
				candidate.scopePaths.length !== canonicalScope.length ||
				candidate.scopePaths.some((path, index) => path !== canonicalScope[index])
			) continue;
			return prepared;
		}
		return undefined;
	}

	private clearPendingSourceProof(): void {
		this.pendingSourceProof = undefined;
		if (this.pendingSourceProofTimer !== undefined) {
			clearTimeout(this.pendingSourceProofTimer);
			this.pendingSourceProofTimer = undefined;
		}
	}

	private rememberPendingSourceProof(
		currentManifestId: ManifestId,
		targetManifestId: ManifestId,
		scopePaths: readonly string[],
		currentPaths: ReadonlyMap<string, OwnedPath>,
	): void {
		if (currentPaths.size > SOURCE_PROOF_PATH_CACHE_LIMIT) return;
		this.clearPendingSourceProof();
		const pending: PendingSourceProof = {
			key: durablePairKey(currentManifestId, targetManifestId, scopePaths),
			currentPaths,
			createdAt: performance.now(),
		};
		this.pendingSourceProof = pending;
		this.pendingSourceProofTimer = setTimeout(() => {
			if (this.pendingSourceProof === pending) this.clearPendingSourceProof();
		}, SOURCE_PROOF_MAX_AGE_MS);
		this.pendingSourceProofTimer.unref?.();
	}

	private takePendingSourceProof(
		currentManifestId: ManifestId,
		targetManifestId: ManifestId,
		scopePaths: readonly string[],
	): ReadonlyMap<string, OwnedPath> | undefined {
		const pending = this.pendingSourceProof;
		this.clearPendingSourceProof();
		if (pending === undefined || performance.now() - pending.createdAt > SOURCE_PROOF_MAX_AGE_MS) return undefined;
		return pending.key === durablePairKey(currentManifestId, targetManifestId, scopePaths)
			? pending.currentPaths
			: undefined;
	}

	private rememberPreparedPlan(
		plan: RestorePlan,
		currentPaths: ReadonlyMap<string, OwnedPath>,
		targetPaths: ReadonlyMap<string, OwnedPath>,
	): void {
		const cachedPlan = cloneRestorePlan(plan);
		const prepared = { plan: cachedPlan, currentPaths, targetPaths };
		this.preparedPathsByPlan.set(plan, prepared);
		if (currentPaths.size + targetPaths.size > PREPARED_PLAN_PATH_LIMIT) return;
		this.preparedPlans.set(preparedPlanKey(cachedPlan), prepared);
		while (this.preparedPlans.size > PREPARED_PLAN_CACHE_LIMIT) {
			const oldest = this.preparedPlans.keys().next().value as string | undefined;
			if (oldest === undefined) break;
			this.preparedPlans.delete(oldest);
		}
	}

	private takePreparedPlan(plan: RestorePlan): PreparedRestorePlan | undefined {
		const transient = this.preparedPathsByPlan.get(plan);
		this.preparedPathsByPlan.delete(plan);
		if (transient !== undefined) {
			this.preparedPlans.delete(preparedPlanKey(transient.plan));
			return transient;
		}
		const key = preparedPlanKey(plan);
		const prepared = this.preparedPlans.get(key);
		if (prepared !== undefined) this.preparedPlans.delete(key);
		return prepared;
	}

	async apply(
		plan: RestorePlan,
		target: SnapshotManifest,
		options?: RestoreApplyOptions,
	): Promise<RestoreResult> {
		const compatibility = options === undefined ? await this.compatibleApplyOptions() : undefined;
		const effectiveOptions = options ?? compatibility!.options;
		try {
			return await this.applyWithOptions(plan, target, effectiveOptions, compatibility !== undefined);
		} finally {
			if (compatibility !== undefined && await this.mutationsAreClean(effectiveOptions.mutationJournal)) {
				await rm(compatibility.directory, { recursive: true });
			}
		}
	}

	private async applyWithOptions(
		plan: RestorePlan,
		target: SnapshotManifest,
		effectiveOptions: RestoreApplyOptions,
		compatibilityMode: boolean,
	): Promise<RestoreResult> {
		SnapshotStore.validateManifest(this.store, target);
		// Task 6 会由 controller 强制传入 operation identity；此兼容分支仅保持现有调用方可运行。
		assertOperationId(effectiveOptions.opId);
		if (effectiveOptions.opId !== effectiveOptions.mutationJournal.operationId) {
			throw new Error("restore opId 与 mutation journal identity 不匹配");
		}
		if (plan.targetManifestId !== target.manifestId) {
			throw new Error("restore plan target manifest ID 不匹配");
		}
		if (!/^[0-9a-f]{64}$/.test(plan.planDigest)) {
			throw new Error("restore plan digest 无效");
		}
		if (!hasValidPlanDigest(plan)) {
			throw new Error("restore plan digest 与语义字段不匹配");
		}
		const cachedDurablePack = this.durablePackCache.get(plan.planDigest);
		const pinsDeferred = effectiveOptions.deferDurability === true &&
			cachedDurablePack?.pinsDeferred === true;
		const recoveryReason = `restore:${plan.planDigest}`;
		const attemptReason = `${recoveryReason}:attempt:${randomUUID()}`;
		const pinned = [...new Set([plan.currentManifestId, target.manifestId])];
		const acquired: ManifestId[] = [];
		try {
			if (!pinsDeferred) {
				for (const manifestId of pinned) {
					await this.store.pin(manifestId, attemptReason);
					acquired.push(manifestId);
				}
			}
		} catch (error) {
			await Promise.all(acquired.map(
				(manifestId) => this.store.unpin(manifestId, attemptReason).catch(() => {}),
			));
			throw error;
		}

		try {
			const result = await this.applyPinned(
				plan,
				target,
				effectiveOptions,
				compatibilityMode,
				pinsDeferred,
			);
			if (result.code === "partial_restore" || result.code === "recovery_required") {
				let recoveryPinned = !pinsDeferred;
				for (const manifestId of recoveryPinned ? pinned : []) {
					try {
						await this.store.pin(manifestId, recoveryReason);
					} catch {
						recoveryPinned = false;
						break;
					}
				}
				if (recoveryPinned) {
					await Promise.all(acquired.map(
						(manifestId) => this.store.unpin(manifestId, attemptReason).catch(() => {}),
					));
				}
				return result;
			}

			await Promise.all(acquired.map(
				(manifestId) => this.store.unpin(manifestId, attemptReason).catch(() => {}),
			));
			if (!pinsDeferred && (result.code === "ok" || result.postFingerprint !== undefined)) {
				await Promise.all(pinned.map(
					(manifestId) => this.store.unpin(manifestId, recoveryReason).catch(() => {}),
				));
			}
			return result;
		} catch (error) {
			await Promise.all(acquired.map(
				(manifestId) => this.store.unpin(manifestId, attemptReason).catch(() => {}),
			));
			throw error;
		}
	}

	private async applyPinned(
		plan: RestorePlan,
		target: SnapshotManifest,
		options: RestoreApplyOptions,
		compatibilityMode: boolean,
		pinsDeferred: boolean,
	): Promise<RestoreResult> {
		const [current, storedTarget] = await allCompleted([
			this.store.loadManifest(plan.currentManifestId, { immutable: true }),
			this.store.loadManifest(target.manifestId, { immutable: true }),
		]);
		if (storedTarget !== target && canonicalJson(storedTarget) !== canonicalJson(target)) {
			throw new Error("target manifest 与 store 内容不一致");
		}
		assertCompatibleManifests(
			current,
			target,
			plan.scopePaths === undefined ? undefined : this.canonicalScope(plan.scopePaths),
		);
		let expectedPlan: RestorePlan;
		let prepared = options.deferDurability === true ? this.takePreparedPlan(plan) : undefined;
		try {
			if (prepared === undefined) {
				expectedPlan = await this.plan(current, target, plan.scopePaths);
				prepared = this.takePreparedPlan(expectedPlan);
			} else {
				expectedPlan = prepared.plan;
			}
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "object_missing") {
				return { code: "restore_failed_safe", verifiedPaths: 0, totalPaths: 0 };
			}
			throw error;
		}
		if (canonicalJson(plan) !== canonicalJson(expectedPlan)) {
			throw new Error("restore plan 已被篡改或与 manifest 不匹配");
		}

		let topologyBefore: RootTopology;
		const t0 = performance.now();
		try {
			if (await this.assertWorkspaceRootIdentity() !== current.workspaceIdentity) {
				throw new Error("restore workspace root 必须使用 canonical identity");
			}
			topologyBefore = await this.discovery.discover(this.workspaceRoot, "restore-pre");
			this.assertCurrentTopology(current, target, topologyBefore);
		} catch (error) {
			rethrowOperationFailure(error);
			return { code: "restore_failed_safe", verifiedPaths: 0, totalPaths: 0 };
		} finally {
			reportRestoreTiming(options.onTiming, "apply.topologyPre", t0);
		}
		const [currentPaths, targetPaths] = prepared === undefined
			? await allCompleted([
				this.readOwnedPaths(current, plan.scopePaths),
				this.readOwnedPaths(target, plan.scopePaths),
			])
			: [prepared.currentPaths, prepared.targetPaths];
		if (compatibilityMode) {
			const compatibilityQuarantine = new QuarantineManager({
				exactFileModes: this.store.exactFileModes,
				workspaceRoot: this.requestedWorkspaceRoot,
				journal: options.mutationJournal,
			});
			if (!await this.restorePendingMutations(compatibilityQuarantine, options.mutationJournal)) {
				return { code: "recovery_required", verifiedPaths: 0, totalPaths: currentPaths.size };
			}
		} else if ((await options.mutationJournal.activeArtifacts()).size > 0) {
			return { code: "recovery_required", verifiedPaths: 0, totalPaths: currentPaths.size };
		}
		const t1 = performance.now();
		const mutationPath = (path: string, removing: boolean) => ({
			path, removing, directory: (removing ? currentPaths : targetPaths).get(path)?.entry.kind === "directory",
			fileModes: [currentPaths.get(path), targetPaths.get(path)].flatMap((owned) =>
				owned?.entry.kind === "file" ? [owned.entry.mode & 0o777] : []),
		});
		const mutationCoverage = this.store.assertMutablePaths?.(topologyBefore, [
			...plan.deletePaths.map((path) => mutationPath(path, true)),
			...plan.writePaths.map((path) => mutationPath(path, false)),
		]);
		const visiblePreflight = allCompleted([mutationCoverage, this.assertCompleteVisibleSubset(
			topologyBefore,
			[current, target],
			options.mutationJournal,
			{
				topologyValidated: !compatibilityMode,
				// Pi runtime 持有 workspace 独占锁；restore-post 仍会复核 topology。
				skipPostTopologyCheck: options.workspaceLockHeld === true,
				scopePaths: plan.scopePaths,
				ownedPaths: [currentPaths, targetPaths],
			},
		)]).then(
			() => true,
			(error: unknown) => {
				rethrowOperationFailure(error);
				return false;
			},
		).finally(() => reportRestoreTiming(options.onTiming, "apply.visiblePre", t1));
		let durablePack: DurablePack | undefined;
		if (
			!compatibilityMode &&
			options.deferDurability === true &&
			options.forceTargetArtifactSync !== true &&
			await this.canUseNativeFilePlan(plan, currentPaths, targetPaths)
		) {
			try {
				const cached = this.durablePackCache.get(plan.planDigest);
				if (
					cached !== undefined &&
					cached.currentManifestId === current.manifestId &&
					cached.targetManifestId === target.manifestId
				) {
					const pairKey = durablePairKey(current.manifestId, target.manifestId, plan.scopePaths ?? []);
					const residentKey = `${pairKey}:${plan.planDigest}`;
					const resident = this.verifiedDurablePacks.has(residentKey)
						? this.durablePackByPair.get(pairKey)
						: undefined;
					if (resident?.planDigest === plan.planDigest && resident.pack.packChecksum === cached.packChecksum) {
						durablePack = await publishResidentDurablePack(
							resident.pack,
							options.mutationJournal,
							plan.planDigest,
						);
					} else {
						durablePack = await publishCachedDurablePack(
							cached.path,
							options.mutationJournal,
							plan.planDigest,
							cached.packChecksum,
						);
					}
				} else {
					durablePack = await createDurablePack(options.mutationJournal, {
						opId: options.opId,
						planDigest: plan.planDigest,
						// 同上：这里的 entries 只属于本次 pack，写入后不再被其他调用方使用。
						payloadOwnership: "transfer",
						entries: await this.durablePackEntries(current, target, currentPaths, targetPaths, plan, options.opId),
					});
				}
			} catch (error) {
				rethrowOperationFailure(error);
				await removeDurablePack(options.mutationJournal).catch(() => {});
			}
		}
		const nativeFileBatch = durablePack !== undefined && this.beforeMutation === undefined
			? await createNativeFileBatch({
				workspaceRoot: this.workspaceRoot,
				planDigest: plan.planDigest,
				journal: options.mutationJournal,
				requiredCapability: nativeRestoreCapability(durablePack),
			})
			: undefined;
		if (durablePack !== undefined && nativeFileBatch === undefined) {
			await removeDurablePack(options.mutationJournal).catch(() => {});
			durablePack = undefined;
		}
		if (pinsDeferred && durablePack === undefined) {
			if (!await visiblePreflight) {
				return { code: "restore_failed_safe", verifiedPaths: 0, totalPaths: 0 };
			}
			return this.applyWithOptions(
				plan,
				target,
				{ ...options, deferDurability: false },
				compatibilityMode,
			);
		}
		const durablePackEnabled = durablePack !== undefined;
		if (nativeFileBatch !== undefined && durablePack !== undefined) {
			if (!await visiblePreflight) {
				return { code: "restore_failed_safe", verifiedPaths: 0, totalPaths: 0 };
			}
			const result = await this.applyNativeFilePlan(
				plan, current, target, currentPaths, targetPaths, topologyBefore, options, durablePack, nativeFileBatch.run,
			);
			return result;
		}
		const t2 = performance.now();
		try {
			await this.prefetchCompleteRestoreBlobs(plan, current, target, currentPaths, targetPaths);
		} catch (error) {
			rethrowOperationFailure(error);
			// 预取是性能优化；失败时继续走原有逐文件校验和可恢复 mutation 路径。
		} finally {
			reportRestoreTiming(options.onTiming, "apply.prefetch", t2);
		}
		const mutationIndex = new MutationPathIndex(plan.deletePaths, plan.writePaths);
		const reusableTargetPaths = new Set(
			[...targetPaths.keys()].filter((path) => !mutationIndex.affects(path)),
		);
		const t3 = performance.now();
		const preflightPromise = this.verifyKnownState(
			current, target, currentPaths, targetPaths, plan.scopePaths, reusableTargetPaths,
		).finally(() => reportRestoreTiming(options.onTiming, "apply.preflight", t3));
		const [visiblePathsValid, preflight] = await allCompleted([visiblePreflight, preflightPromise]);
		if (!visiblePathsValid) {
			return { code: "restore_failed_safe", verifiedPaths: 0, totalPaths: 0 };
		}
		if (!preflight.ok) {
			return {
				code: "restore_failed_safe",
				verifiedPaths: preflight.verifiedPaths,
				totalPaths: preflight.totalPaths,
			};
		}
		const quarantine = new QuarantineManager({
			exactFileModes: this.store.exactFileModes,
			workspaceRoot: this.requestedWorkspaceRoot,
			journal: options.mutationJournal,
			syncTargetArtifacts: !durablePackEnabled,
		});

		const mutationContext: MutationContext = {
			phase: "apply",
			ordinal: 0,
			sourceManifestId: current.manifestId,
			targetManifestId: target.manifestId,
			sourcePaths: currentPaths,
			targetPaths,
			plannedDeletePaths: new Set(plan.deletePaths),
			sourceIgnoredPaths: ignoredWorkspacePaths(current),
			mutationJournal: options.mutationJournal,
			quarantine,
		};
		try {
			const t4 = performance.now();
			await this.deletePlannedPaths(target.manifestId, targetPaths, plan.deletePaths, mutationContext);
			await this.writePlannedPaths(target.manifestId, targetPaths, plan.writePaths, mutationContext);
			reportRestoreTiming(options.onTiming, "apply.mutation", t4);
			const t5 = performance.now();
			const topologyAfter = await this.discovery.discover(this.workspaceRoot, "restore-post");
			assertUnchangedTopology(topologyBefore, topologyAfter);
			await this.assertCompleteVisibleSubset(
				topologyAfter, [target], options.mutationJournal,
				{
					topologyValidated: true,
					// assertUnchangedTopology 已确认 topologyAfter 与 topologyBefore 完全一致，
					// 且 restore 在工作区独占锁内执行，无需再次全量扫描目录。
					skipPostTopologyCheck: true,
					scopePaths: plan.scopePaths,
					ownedPaths: [targetPaths],
				},
			);
			reportRestoreTiming(options.onTiming, "apply.topologyPost", t5);
			const t6 = performance.now();
			const verification = await this.verifyTarget(
				target, currentPaths, targetPaths, plan.deletePaths, plan.scopePaths, preflight.targetAttestations,
			);
			reportRestoreTiming(options.onTiming, "apply.verify", t6);
			const result: RestoreResult = {
				code: "ok",
				verifiedPaths: verification.verifiedPaths,
				totalPaths: verification.totalPaths,
				postFingerprint: postFingerprint(target.manifestId, topologyAfter, verification.pathFingerprints),
			};
			return await this.mutationsAreClean(options.mutationJournal)
				? result
				: { code: "recovery_required", verifiedPaths: 0, totalPaths: verification.totalPaths };
		} catch (error) {
			if (isUnconfirmedExit(error)) throw error;
			return withRecoveryBudget(async () => {
				if (!await this.restorePendingMutations(mutationContext.quarantine, options.mutationJournal)) {
					return { code: "recovery_required", verifiedPaths: 0, totalPaths: currentPaths.size };
				}
				const result = await this.rollback(
					current, target, topologyBefore, currentPaths, targetPaths, options, plan.scopePaths, !durablePackEnabled,
				);
				return { ...result, failureCode: operationFailure(error) };
			});
		}
	}

	private async canUseNativeFilePlan(
		plan: RestorePlan,
		currentPaths: ReadonlyMap<string, OwnedPath>,
		targetPaths: ReadonlyMap<string, OwnedPath>,
	): Promise<boolean> {
		if (plan.deletePaths.length + plan.writePaths.length === 0) return false;
		if (process.platform === "win32" && plan.deletePaths.length > 0) return false;
		if (!plan.deletePaths.every((path) =>
			currentPaths.get(path)?.entry.kind === "file" && targetPaths.get(path) === undefined)) return false;
		if (!plan.writePaths.every((path) =>
			targetPaths.get(path)?.entry.kind === "file" &&
			(currentPaths.get(path) === undefined || currentPaths.get(path)?.entry.kind === "file"))) return false;
		const paths = [...plan.deletePaths, ...plan.writePaths];
		// 原生 pack v1 只能表示 0644/0755；其他 rwx 组合交给逐项 WAL，绝不放宽权限。
		if (this.store.exactFileModes && paths.some((path) => [currentPaths.get(path), targetPaths.get(path)].some((owned) =>
			owned !== undefined && owned.entry.mode !== 0o100644 && owned.entry.mode !== 0o100755))) return false;
		if (process.platform === "win32") return true;
		if (paths.some((path) => strictPathAncestors(path).length > 128)) return false;
		if (process.platform !== "linux") return true;
		// 只有覆盖已有文件才用 renameat2。按实际父目录判断，以覆盖工作区内的嵌套挂载；
		// 不跨操作缓存结果，预制 pack 之后挂载也可能变化。
		const parents = [...new Set(plan.writePaths.filter((path) => currentPaths.has(path))
			.map((path) => dirname(path)))];
		for (let start = 0; start < parents.length; start += RESTORE_FILE_PREPARE_CONCURRENCY) {
			checkOperation();
			const supported = await allCompleted(parents.slice(start, start + RESTORE_FILE_PREPARE_CONCURRENCY)
				.map((parent) => allowsNativeMountFastPaths(this.absolutePath(parent))));
			if (supported.includes(false)) return false;
		}
		return true;
	}

	private async applyNativeFilePlan(
		plan: RestorePlan,
		current: SnapshotManifest,
		target: SnapshotManifest,
		currentPaths: ReadonlyMap<string, OwnedPath>,
		targetPaths: ReadonlyMap<string, OwnedPath>,
		topologyBefore: RootTopology,
		options: RestoreApplyOptions,
		pack: DurablePack,
		nativeRun: (pack: DurablePack) => Promise<void>,
	): Promise<RestoreResult> {
		const t0 = performance.now();
		try {
			await nativeRun(pack);
			reportRestoreTiming(options.onTiming, "apply.nativeRun", t0);
			const t1 = performance.now();
			const topologyAfter = await this.discovery.discover(this.workspaceRoot, "restore-post");
			assertUnchangedTopology(topologyBefore, topologyAfter);
			await this.assertCompleteVisibleSubset(
				topologyAfter,
				[target],
				options.mutationJournal,
				{
					topologyValidated: true,
					// assertUnchangedTopology 已确认 topologyAfter 与 topologyBefore 完全一致，
					// 且 restore 在工作区独占锁内执行，无需再次全量扫描目录。
					skipPostTopologyCheck: true,
					extraExclusions: pack.paths().flatMap((path) => {
						const artifacts = pack.artifacts(path);
						return artifacts === undefined
							? []
							: [artifacts.source, ...(artifacts.target === null ? [] : [artifacts.target])];
					}),
					scopePaths: plan.scopePaths,
					ownedPaths: [targetPaths],
				},
			);
			reportRestoreTiming(options.onTiming, "apply.topologyPost", t1);
			const t2 = performance.now();
			const totalPaths = plan.deletePaths.length + plan.writePaths.length;
			if ((await options.mutationJournal.load()).length !== 0) {
				return { code: "recovery_required", verifiedPaths: 0, totalPaths };
			}
			reportRestoreTiming(options.onTiming, "apply.verifyNative", t2);
			return { code: "ok", verifiedPaths: totalPaths, totalPaths };
		} catch (error) {
			if (isUnconfirmedExit(error)) throw error;
			return withRecoveryBudget(async () => {
				const packedRecovery = await recoverPackedMutations({
					exactFileModes: this.store.exactFileModes,
					workspaceRoot: this.workspaceRoot,
					journal: options.mutationJournal,
					planDigest: plan.planDigest,
					decision: "rollback",
				});
				if (packedRecovery.kind !== "clean") {
					return { code: "recovery_required", verifiedPaths: 0, totalPaths: plan.deletePaths.length + plan.writePaths.length };
				}
				const result = await this.rollback(
					current, target, topologyBefore, currentPaths, targetPaths, options, plan.scopePaths, false,
				);
				return { ...result, failureCode: operationFailure(error) };
			});
		}
	}

	private async durablePackEntries(
		current: SnapshotManifest,
		target: SnapshotManifest,
		currentPaths: ReadonlyMap<string, OwnedPath>,
		targetPaths: ReadonlyMap<string, OwnedPath>,
		plan: RestorePlan,
		opId: string,
		options: DurablePackPreparationOptions = {},
	): Promise<DurablePackEntryInput[]> {
		const blobsStarted = performance.now();
		const paths = [...new Set([...plan.deletePaths, ...plan.writePaths])].sort(comparePaths);
		const useValidatedBatch = SnapshotStore.supportsValidatedBlobBatch(this.store);
		const [currentBlobBytes, targetBlobBytes] = useValidatedBatch
			? await allCompleted([
				this.readDurableBlobBytes(current.manifestId, paths, currentPaths),
				this.readDurableBlobBytes(target.manifestId, paths, targetPaths),
			])
			: [new Map<string, Uint8Array>(), new Map<string, Uint8Array>()];
		reportDurablePackTiming(options, "prepare.blobs", blobsStarted);
		const entriesStarted = performance.now();
		const result: DurablePackEntryInput[] = [];
		for (const path of paths) {
			const variants = new Map<string, DurableLeafInput>();
			const absent: DurableLeafInput = { kind: "absent", fingerprint: fingerprintAbsent(path) };
			variants.set(absent.fingerprint, absent);
			const currentLeaf = useValidatedBatch
				? this.durableLeaf(currentPaths.get(path), currentBlobBytes.get(path))
				: await this.durableLeafCompatible(current.manifestId, currentPaths.get(path));
			if (currentLeaf !== undefined) variants.set(currentLeaf.fingerprint, currentLeaf);
			const targetLeaf = useValidatedBatch
				? this.durableLeaf(targetPaths.get(path), targetBlobBytes.get(path))
				: await this.durableLeafCompatible(target.manifestId, targetPaths.get(path));
			if (targetLeaf !== undefined) variants.set(targetLeaf.fingerprint, targetLeaf);
			if (currentLeaf === undefined && targetLeaf === undefined) continue;
			const artifactId = checksum(canonicalJson({ opId, path })).slice(0, 32);
			const parts = path.split("/");
			const parent = parts.slice(0, -1).join("/");
			const artifact = (role: "source" | "target"): string =>
				`${parent === "" ? "" : `${parent}/`}.pi-undo-q2-${artifactId}-${role}`;
			result.push({
				path,
				sourceArtifact: artifact("source"),
				targetArtifact: targetLeaf?.kind === "file" ? artifact("target") : null,
				sourceFingerprint: currentLeaf?.fingerprint ?? absent.fingerprint,
				targetFingerprint: targetLeaf?.fingerprint ?? absent.fingerprint,
				variants: [...variants.values()],
			});
		}
		reportDurablePackTiming(options, "prepare.entries", entriesStarted);
		return result;
	}

	private async readDurableBlobBytes(
		manifestId: ManifestId,
		paths: readonly string[],
		ownedPaths: ReadonlyMap<string, OwnedPath>,
	): Promise<ReadonlyMap<string, Uint8Array>> {
		const files = paths.flatMap((path) => {
			const owned = ownedPaths.get(path);
			if (owned?.entry.kind !== "file") return [];
			if (owned.entry.blobId === null) {
				throw new Error(`durable pack 普通文件缺少 blob：${owned.absolutePath}`);
			}
			return [{ path, owned, blobId: owned.entry.blobId }];
		});
		if (files.length === 0) return new Map();
		const requests = files.map(({ owned, blobId }) => ({
			rootPath: owned.root.relativeRoot,
			blobId,
			relativePath: owned.entry.relativePath,
		}));
		const blobs = await SnapshotStore.readBlobs(this.store, manifestId, requests);
		if (blobs.length !== files.length) throw new Error("durable pack blob batch 数量不匹配");
		return new Map(files.map(({ path }, index) => [path, blobs[index]!]));
	}

	private async durableLeafCompatible(
		manifestId: ManifestId,
		owned: OwnedPath | undefined,
	): Promise<DurableLeafInput | undefined> {
		if (owned?.entry.kind !== "file") return this.durableLeaf(owned, undefined);
		if (owned.entry.blobId === null) {
			throw new Error(`durable pack 普通文件缺少 blob：${owned.absolutePath}`);
		}
		return this.durableLeaf(owned, await this.store.readBlob(
			manifestId,
			owned.root.relativeRoot,
			owned.entry.blobId,
			owned.entry.relativePath,
		));
	}

	private durableLeaf(
		owned: OwnedPath | undefined,
		bytes: Uint8Array | undefined,
	): DurableLeafInput | undefined {
		if (owned === undefined || owned.entry.kind === "directory") return undefined;
		if (owned.entry.kind === "symlink") {
			return {
				kind: "symlink",
				fingerprint: fingerprintSymlink(owned.absolutePath, owned.entry.linkText!),
				linkText: owned.entry.linkText!,
			};
		}
		if (owned.entry.blobId === null || bytes === undefined) {
			throw new Error(`durable pack 普通文件缺少 blob：${owned.absolutePath}`);
		}
		const mode = owned.entry.mode & 0o777;
		return {
			kind: "file",
			fingerprint: fingerprintBytes(owned.absolutePath, bytes, mode, this.store.exactFileModes),
			mode,
			bytes,
		};
	}

	private async verifySourceFiles(manifestId: ManifestId, files: readonly OwnedPath[]): Promise<boolean> {
		if (files.length === 0) return true;
		const hashWorkspaceFiles = (this.store as SnapshotStore & {
			readonly hashWorkspaceFiles?: (workspaceRoot: string, relativePaths: readonly string[]) => Promise<readonly string[]>;
		}).hashWorkspaceFiles;
		if (hashWorkspaceFiles === undefined) {
			await allCompleted(files.map((owned) => this.verifyEntry(manifestId, owned)));
			return true;
		}
		const root = files[0]!.root;
		if (files.some((owned) => owned.root.relativeRoot !== root.relativeRoot)) return false;
		const workspacePaths = files.map((owned) => owned.absolutePath);
		const before = await mapConcurrentOrdered(files, RESTORE_FILE_VERIFY_CONCURRENCY, (owned) =>
			this.sourceFileMetadata(owned));
		if (before.some((metadata) => metadata === undefined)) return false;
		await assertNoSymlinkParents(this.workspaceRoot, workspacePaths);
		const rootPath = root.relativeRoot === "."
			? this.workspaceRoot
			: join(this.workspaceRoot, ...root.relativeRoot.split("/"));
		const objectIds = await hashWorkspaceFiles.call(this.store,
			rootPath,
			files.map((owned) => owned.entry.relativePath),
		);
		if (objectIds.length !== files.length) return false;
		const after = await mapConcurrentOrdered(files, RESTORE_FILE_VERIFY_CONCURRENCY, (owned) =>
			this.sourceFileMetadata(owned));
		await assertNoSymlinkParents(this.workspaceRoot, workspacePaths);
		return files.every((owned, index) =>
			objectIds[index] === owned.entry.blobId &&
			before[index] !== undefined && after[index] !== undefined &&
			sameSourceMetadata(before[index]!, after[index]!));
	}

	private async sourceFileMetadata(owned: OwnedPath): Promise<BigIntStats | undefined> {
		try {
			const metadata = await lstat(this.absolutePath(owned.absolutePath), { bigint: true });
			const mask = this.store.exactFileModes ? 0o7777 : 0o111;
			if (!metadata.isFile() || metadata.isSymbolicLink() || owned.entry.blobId === null ||
				metadata.size !== BigInt(owned.entry.size) ||
				(metadata.mode & BigInt(mask)) !== BigInt(owned.entry.mode & mask)) {
				return undefined;
			}
			return metadata;
		} catch (error) {
			if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) return undefined;
			throw error;
		}
	}
	/** 比较精确叶子的内容、类型和权限；忽略规则不能把冲突伪装成两个“缺失”。 */
	async manifestConflicts(left: SnapshotManifest, right: SnapshotManifest, paths: readonly string[]): Promise<readonly string[]> {
		assertCompatibleManifests(left, right, new Set(paths));
		const [a, b] = await allCompleted([this.readOwnedPaths(left, paths), this.readOwnedPaths(right, paths)]);
		const ignored = [...ignoredWorkspacePaths(left), ...ignoredWorkspacePaths(right)].sort();
		return paths.filter((path) => {
			if (sortedPathOverlaps(ignored, path)) return true;
			const l = a.get(path), r = b.get(path);
			return l === undefined || r === undefined ? l !== r : !sameEntry(l.entry, r.entry);
		});
	}

	private async readOwnedPaths(
		manifest: SnapshotManifest,
		scopePaths?: readonly string[],
	): Promise<Map<string, OwnedPath>> {
		const result = new Map<string, OwnedPath>();
		for (const root of manifest.roots) {
			assertNotGitMetadata(root.relativeRoot);
			const rootScope = rootRelativeScopePaths(root.relativeRoot, scopePaths);
			if (rootScope !== undefined && rootScope.length === 0) continue;
			const entries = await this.store.listTree(manifest.manifestId, root.relativeRoot, rootScope);
			if (entries.length > 0) {
				for (const boundaryPath of rootBoundaryDirectories(root.relativeRoot)) {
					if (!result.has(boundaryPath)) {
						result.set(boundaryPath, {
							absolutePath: boundaryPath,
							entry: {
								relativePath: boundaryPath,
								kind: "directory",
								mode: 0o755,
								blobId: null,
								size: 0,
								rootHash: root.treeId ?? root.objectClosure,
							},
							root,
						});
					}
				}
			}
			for (const entry of entries) {
				const absolutePath = workspacePath(root.relativeRoot, entry.relativePath);
				assertNotGitMetadata(absolutePath);
				relativeSafePath(this.workspaceRoot, absolutePath);
				if (result.has(absolutePath)) {
					throw new Error(`restore path 被多个 root 覆盖：${absolutePath}`);
				}
				result.set(absolutePath, { absolutePath, entry, root });
			}
		}
		return result;
	}

	private async prefetchCompleteRestoreBlobs(
		plan: RestorePlan,
		current: SnapshotManifest,
		target: SnapshotManifest,
		currentPaths: ReadonlyMap<string, OwnedPath>,
		targetPaths: ReadonlyMap<string, OwnedPath>,
	): Promise<void> {
		if (plan.scopePaths !== undefined || !SnapshotStore.supportsValidatedBlobBatch(this.store)) return;
		const requestsFor = (paths: ReadonlyMap<string, OwnedPath>, extraPaths: readonly string[] = []) => {
			const requests = [];
			const requested = new Set([...plan.writePaths, ...extraPaths]);
			for (const path of requested) {
				const owned = paths.get(path);
				if (owned === undefined || owned.entry.kind !== "file" || owned.entry.blobId === null) continue;
				requests.push({
					rootPath: owned.root.relativeRoot,
					blobId: owned.entry.blobId,
					relativePath: owned.entry.relativePath,
				});
			}
			return requests;
		};
		await allCompleted([
			this.store.prefetchBlobs(current.manifestId, requestsFor(currentPaths, plan.deletePaths)),
			this.store.prefetchBlobs(target.manifestId, requestsFor(targetPaths)),
		]);
	}

	private assertCurrentTopology(
		current: SnapshotManifest,
		target: SnapshotManifest,
		actual: RootTopology,
	): void {
		if (!sameTopologyModuloIdentity(actual, current)) {
			throw new Error("apply 前 workspace topology 与 current manifest 不一致");
		}
		const currentRoots = new Map(current.roots.map((root) => [root.relativeRoot, root]));
		for (const targetRoot of target.roots) {
			const currentRoot = currentRoots.get(targetRoot.relativeRoot);
			if (currentRoot !== undefined && targetRoot.state === "active" && currentRoot.state !== "active") {
				throw new Error(`restore 不能把 inactive root 物化为 active：${targetRoot.relativeRoot}`);
			}
		}
	}

	private async verifyKnownState(
		current: SnapshotManifest,
		target: SnapshotManifest,
		currentPaths: ReadonlyMap<string, OwnedPath>,
		targetPaths: ReadonlyMap<string, OwnedPath>,
		scopePaths: readonly string[] | undefined,
		reusableTargetPaths: ReadonlySet<string>,
	): Promise<{
		ok: boolean;
		verifiedPaths: number;
		totalPaths: number;
		targetAttestations: ReadonlyMap<string, PathAttestation>;
	}> {
		const scope = scopePaths === undefined ? undefined : new Set(scopePaths);
		const paths = [...new Set([...currentPaths.keys(), ...targetPaths.keys()])]
			.filter((path) => scope === undefined || scope.has(path))
			.sort(comparePaths);
		const results: Array<boolean | undefined> = new Array(paths.length);
		let nextIndex = 0;
		let stop = false;
		let failure: unknown;
		let failureIndex: number | undefined;
		const targetAttestations = new Map<string, PathAttestation>();
		const verifyPath = async (path: string): Promise<boolean> => {
			if (await this.pathIsShadowedByTarget(target.manifestId, path, targetPaths)) return true;
			const currentPath = currentPaths.get(path);
			const targetPath = targetPaths.get(path);
			let currentVerification: EntryVerification | undefined;
			if (currentPath !== undefined) {
				try {
					currentVerification = await this.verifyEntryWithAttestation(current.manifestId, currentPath);
				} catch {
					// current 不匹配时继续验证 target；保持 apply 前拒绝未知状态的语义。
				}
			}
			if (currentVerification !== undefined) {
				if (
					targetPath !== undefined && reusableTargetPaths.has(path) &&
					entriesEquivalent(currentPath!, targetPath)
				) {
					targetAttestations.set(path, currentVerification.attestation);
				}
				return true;
			}
			if (targetPath !== undefined) {
				try {
					const targetVerification = await this.verifyEntryWithAttestation(target.manifestId, targetPath);
					if (reusableTargetPaths.has(path)) {
						targetAttestations.set(path, targetVerification.attestation);
					}
					return true;
				} catch {
					// 继续检查 absent side；若路径仍存在但内容未知，最终返回 false。
				}
			}
			const matchesAbsentSide =
				(currentPath === undefined || targetPath === undefined) &&
				await this.pathIsAbsent(path);
			return matchesAbsentSide;
		};
		const worker = async (): Promise<void> => {
			while (!stop && nextIndex < paths.length) {
				const index = nextIndex;
				nextIndex += 1;
				try {
					const ok = await verifyPath(paths[index]!);
					results[index] = ok;
					if (!ok) stop = true;
				} catch (error) {
					if (failureIndex === undefined || index < failureIndex) {
						failure = error;
						failureIndex = index;
					}
					stop = true;
				}
			}
		};
		if (paths.length > 0) {
			await Promise.all(Array.from(
				{ length: Math.min(RESTORE_FILE_VERIFY_CONCURRENCY, paths.length) },
				() => worker(),
			));
		}
		let verifiedPaths = 0;
		for (let index = 0; index < results.length; index += 1) {
			const ok = results[index];
			if (ok === false) return {
				ok: false,
				verifiedPaths,
				totalPaths: paths.length,
				targetAttestations,
			};
			if (ok === undefined) {
				if (failureIndex === index && failure !== undefined) throw failure;
				return {
					ok: false,
					verifiedPaths,
					totalPaths: paths.length,
					targetAttestations,
				};
			}
			verifiedPaths += 1;
		}
		return { ok: true, verifiedPaths, totalPaths: paths.length, targetAttestations };
	}

	private async deletePlannedPaths(
		targetManifestId: ManifestId,
		targetPaths: ReadonlyMap<string, OwnedPath>,
		deletePaths: readonly string[],
		context: MutationContext,
	): Promise<void> {
		let fileBatch: OwnedPath[] = [];
		let fileBatchRoot: string | undefined;
		const flushFiles = async (): Promise<void> => {
			if (fileBatch.length === 0) return;
			const requests: DeleteLeafRequest[] = [];
			for (const source of fileBatch) {
				context.ordinal += 1;
				const ordinal = context.ordinal;
				await this.beforeMutation?.({
					phase: context.phase,
					ordinal,
					kind: "delete",
					path: source.absolutePath,
				});
				await this.assertMutationPath(source.absolutePath);
				await this.assertMutationState(context, "delete", source.absolutePath);
				requests.push({
					path: source.absolutePath,
					sourceFingerprint: await this.expectedMutationFingerprint(context, source.absolutePath),
					targetFingerprint: fingerprintAbsent(source.absolutePath),
				});
			}
			await context.quarantine.deleteFiles(requests);
			fileBatch = [];
			fileBatchRoot = undefined;
		};
		for (const path of deletePaths) {
			checkOperation();
			if (await this.pathIsShadowedByTarget(targetManifestId, path, targetPaths)) continue;
			const source = context.sourcePaths.get(path);
			const live = await lstat(this.absolutePath(path)).catch((error) => {
				if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) return null;
				throw error;
			});
			if (live === null) continue;
			if (source?.entry.kind !== "file" || live.isSymbolicLink() || !live.isFile()) {
				await flushFiles();
				await this.deletePath(path, context);
				continue;
			}
			if (
				fileBatch.length > 0 &&
				(fileBatchRoot !== source.root.relativeRoot || fileBatch.length >= RESTORE_FILE_BATCH_MAX_ENTRIES)
			) {
				await flushFiles();
			}
			fileBatch.push(source);
			fileBatchRoot = source.root.relativeRoot;
		}
		await flushFiles();
	}

	private async deletePath(path: string, context: MutationContext): Promise<void> {
		const absolutePath = this.absolutePath(path);
		try {
			await this.assertMutationPath(path);
		} catch (error) {
			if (hasErrorCode(error, "unsafe_path")) {
				try {
					await lstat(absolutePath);
				} catch (pathError) {
					if (hasErrorCode(pathError, "ENOTDIR")) {
						return;
					}
				}
			}
			throw error;
		}
		const metadata = await lstat(absolutePath).catch((error) => {
			if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) return null;
			throw error;
		});
		if (metadata === null) {
			return;
		}
		if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
			await this.mutate(context, "delete", path, async () => {
				await rmdir(absolutePath).catch((error) => {
					if (!hasErrorCode(error, "ENOTEMPTY") && !hasErrorCode(error, "EEXIST")) {
						throw error;
					}
				});
			});
			return;
		}
		await this.mutate(context, "delete", path, async () => {
			const record = await context.quarantine.deleteLeaf({
				path,
				sourceFingerprint: await this.expectedMutationFingerprint(context, path),
				targetFingerprint: fingerprintAbsent(path),
			});
			await context.quarantine.cleanupMutation(record);
		});
	}

	private async writePath(
		manifestId: ManifestId,
		target: OwnedPath,
		context: MutationContext,
	): Promise<void> {
		const path = target.absolutePath;
		if (target.entry.kind === "directory") {
			const metadata = await lstat(this.absolutePath(path)).catch((error) => {
				if (hasErrorCode(error, "ENOENT")) return null;
				throw error;
			});
			if (metadata !== null) {
				if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
					throw new Error(`目录骨架存在类型冲突：${path}`);
				}
				return;
			}
			await this.mutate(context, "mkdir", path, () => mkdir(this.absolutePath(path)));
			return;
		}

		if (target.entry.kind === "symlink") {
			const linkText = target.entry.linkText;
			if (linkText === undefined || Buffer.from(linkText, "utf8").toString("utf8") !== linkText) {
				throw new Error(`symlink target 无法安全表示：${path}`);
			}
			const absolutePath = this.absolutePath(path);
			const metadata = await lstat(absolutePath).catch((error) => {
				if (hasErrorCode(error, "ENOENT")) return null;
				throw error;
			});
			if (metadata !== null) {
				if (metadata.isSymbolicLink() && await readlink(absolutePath) === linkText) {
					return;
				}
				throw new Error(`symlink 存在类型或内容冲突：${path}`);
			}
			await this.mutate(context, "symlink", path, async (beforeInstall) => {
				const record = await context.quarantine.replaceSymlink({
					path,
					targetLinkText: linkText,
					sourceFingerprint: await this.expectedMutationFingerprint(context, path),
					targetFingerprint: fingerprintSymlink(path, linkText),
					beforeInstall,
				});
				await context.quarantine.cleanupMutation(record);
			}, true);
			return;
		}

		if (target.entry.blobId === null) {
			throw new Error(`普通文件缺少 blob：${path}`);
		}
		const bytes = await this.store.readBlob(
			manifestId,
			target.root.relativeRoot,
			target.entry.blobId,
			target.entry.relativePath,
		);
		if (bytes.byteLength !== target.entry.size) {
			throw new Error(`普通文件 blob 大小不匹配：${path}`);
		}
		await this.mutate(
			context,
			"write",
			path,
			async (beforeInstall) => {
				const record = await context.quarantine.replaceFile({
					path,
					targetBytes: bytes,
					targetMode: target.entry.mode & 0o777,
					sourceFingerprint: await this.expectedMutationFingerprint(context, path),
					targetFingerprint: fingerprintBytes(path, bytes, target.entry.mode, this.store.exactFileModes),
					beforeInstall,
				});
				await context.quarantine.cleanupMutation(record);
			},
			true,
		);
	}

	private async rollback(
		current: SnapshotManifest,
		target: SnapshotManifest,
		topologyBefore: RootTopology,
		currentPaths: ReadonlyMap<string, OwnedPath>,
		targetPaths: ReadonlyMap<string, OwnedPath>,
		options: RestoreApplyOptions,
		scopePaths: readonly string[] | undefined,
		syncTargetArtifacts: boolean,
	): Promise<RestoreResult> {
		let rollbackPlan: RestorePlan | undefined;
		try {
			rollbackPlan = await this.plan(target, current, scopePaths);
			const context: MutationContext = {
				phase: "rollback",
				ordinal: 0,
				sourceManifestId: target.manifestId,
				targetManifestId: current.manifestId,
				sourcePaths: targetPaths,
				targetPaths: currentPaths,
				plannedDeletePaths: new Set(rollbackPlan.deletePaths),
				sourceIgnoredPaths: ignoredWorkspacePaths(target),
				mutationJournal: options.mutationJournal,
				quarantine: new QuarantineManager({
					exactFileModes: this.store.exactFileModes,
					workspaceRoot: this.requestedWorkspaceRoot,
					journal: options.mutationJournal,
					syncTargetArtifacts,
				}),
			};
			await this.deletePlannedPaths(
				current.manifestId,
				currentPaths,
				rollbackPlan.deletePaths,
				context,
			);
			await this.writePlannedPaths(current.manifestId, currentPaths, rollbackPlan.writePaths, context);
			const topologyAfter = await this.discovery.discover(this.workspaceRoot, "restore-post");
			assertUnchangedTopology(topologyBefore, topologyAfter);
			await this.assertCompleteVisibleSubset(
				topologyAfter,
				[current],
				options.mutationJournal,
				{
					topologyValidated: true,
					scopePaths,
					ownedPaths: [currentPaths],
				},
			);
			const verification = await this.verifyTarget(
				current,
				targetPaths,
				currentPaths,
				rollbackPlan.deletePaths,
				rollbackPlan.scopePaths,
			);
			const result: RestoreResult = {
				code: "restore_failed_safe",
				verifiedPaths: verification.verifiedPaths,
				totalPaths: verification.totalPaths,
				postFingerprint: postFingerprint(
					current.manifestId,
					topologyAfter,
					verification.pathFingerprints,
				),
			};
			return await this.mutationsAreClean(options.mutationJournal)
				? result
				: { code: "recovery_required", verifiedPaths: 0, totalPaths: verification.totalPaths };
		} catch {
			const pendingRestored = await this.restorePendingMutations(
				new QuarantineManager({
					exactFileModes: this.store.exactFileModes,
					workspaceRoot: this.requestedWorkspaceRoot,
					journal: options.mutationJournal,
					syncTargetArtifacts,
				}),
				options.mutationJournal,
			);
			if (!pendingRestored) {
				return { code: "recovery_required", verifiedPaths: 0, totalPaths: currentPaths.size };
			}
			if (rollbackPlan !== undefined) {
				try {
					const topologyAfter = await this.discovery.discover(this.workspaceRoot, "compensation");
					assertUnchangedTopology(topologyBefore, topologyAfter);
					await this.assertCompleteVisibleSubset(
						topologyAfter,
						[current],
						options.mutationJournal,
						{
							topologyValidated: true,
							scopePaths,
							ownedPaths: [currentPaths],
						},
					);
					const verification = await this.verifyTarget(
						current,
						targetPaths,
						currentPaths,
						rollbackPlan.deletePaths,
						rollbackPlan.scopePaths,
					);
					const result: RestoreResult = {
						code: "restore_failed_safe",
						verifiedPaths: verification.verifiedPaths,
						totalPaths: verification.totalPaths,
						postFingerprint: postFingerprint(
							current.manifestId,
							topologyAfter,
							verification.pathFingerprints,
						),
					};
					return await this.mutationsAreClean(options.mutationJournal)
						? result
						: { code: "recovery_required", verifiedPaths: 0, totalPaths: verification.totalPaths };
				} catch {
					// 完整 current 状态仍不可证明，继续返回保守的 partial/recovery 结果。
				}
			}
			let verifiedPaths = 0;
			const scope = scopePaths === undefined ? undefined : new Set(scopePaths);
			for (const [path, owned] of currentPaths) {
				if (scope !== undefined && !scope.has(path)) continue;
				try {
					await this.verifyEntry(current.manifestId, owned);
					verifiedPaths += 1;
				} catch {
					// rollback 已失败，只统计仍可证明安全的路径。
				}
			}
			return {
				code: verifiedPaths > 0 ? "partial_restore" : "recovery_required",
				verifiedPaths,
				totalPaths: scope === undefined ? currentPaths.size : scope.size,
			};
		}
	}

	private async mutate(
		context: MutationContext,
		kind: RestoreMutation["kind"],
		path: string,
		mutation: (beforeInstall: () => Promise<void>) => Promise<void>,
		deferHook = false,
	): Promise<void> {
		context.ordinal += 1;
		const ordinal = context.ordinal;
		const beforeInstall = async (): Promise<void> => {
			checkOperation();
			await this.beforeMutation?.({ phase: context.phase, ordinal, kind, path });
			checkOperation();
		};
		if (!deferHook) await beforeInstall();
		await this.assertMutationPath(path);
		await this.assertMutationState(context, kind, path);
		await mutation(deferHook ? beforeInstall : async () => {});
	}

	private async writePlannedPaths(
		manifestId: ManifestId,
		targetPaths: ReadonlyMap<string, OwnedPath>,
		writePaths: readonly string[],
		context: MutationContext,
	): Promise<void> {
		let fileBatch: OwnedPath[] = [];
		let fileBatchBytes = 0;
		let fileBatchRoot: string | undefined;
		const flushFiles = async (): Promise<void> => {
			if (fileBatch.length === 0) return;
			const pending = fileBatch.map((target) => {
				context.ordinal += 1;
				return { target, ordinal: context.ordinal };
			});
			const requests = await mapConcurrentOrdered(
				pending,
				RESTORE_FILE_PREPARE_CONCURRENCY,
				({ target, ordinal }) => this.prepareFileReplacement(manifestId, target, context, ordinal),
			);
			await context.quarantine.replaceFiles(requests);
			fileBatch = [];
			fileBatchBytes = 0;
			fileBatchRoot = undefined;
		};
		for (const kind of ["directory", "leaf"] as const) {
			for (const path of writePaths) {
				checkOperation();
				const target = targetPaths.get(path);
				if (target === undefined) {
					throw new Error(`${context.phase} plan 引用了 manifest 外路径：${path}`);
				}
				if ((target.entry.kind === "directory") !== (kind === "directory")) continue;
				if (context.sourceIgnoredPaths.has(path)) {
					await flushFiles();
					if (await this.entryMatches(manifestId, target)) continue;
					throw new Error(`${context.phase} 的 ignored-present 路径与目标内容冲突：${path}`);
				}
				if (target.entry.kind !== "file") {
					await flushFiles();
					await this.writePath(manifestId, target, context);
					continue;
				}
				if (
					fileBatch.length > 0 &&
					(fileBatchRoot !== target.root.relativeRoot ||
						fileBatch.length >= RESTORE_FILE_BATCH_MAX_ENTRIES ||
						fileBatchBytes + target.entry.size > RESTORE_FILE_BATCH_MAX_BYTES)
				) {
					await flushFiles();
				}
				fileBatch.push(target);
				fileBatchBytes += target.entry.size;
				fileBatchRoot = target.root.relativeRoot;
			}
			await flushFiles();
		}
	}

	private async prepareFileReplacement(
		manifestId: ManifestId,
		target: OwnedPath,
		context: MutationContext,
		ordinal: number,
	): Promise<ReplaceFileRequest> {
		if (target.entry.kind !== "file" || target.entry.blobId === null) {
			throw new Error(`批量普通文件缺少 blob：${target.absolutePath}`);
		}
		const bytes = await this.store.readBlob(
			manifestId,
			target.root.relativeRoot,
			target.entry.blobId,
			target.entry.relativePath,
		);
		if (bytes.byteLength !== target.entry.size) {
			throw new Error(`普通文件 blob 大小不匹配：${target.absolutePath}`);
		}
		await this.assertMutationPath(target.absolutePath);
		await this.assertMutationState(context, "write", target.absolutePath);
		return {
			path: target.absolutePath,
			targetBytes: bytes,
			targetMode: target.entry.mode & 0o777,
			sourceFingerprint: await this.expectedMutationFingerprint(context, target.absolutePath),
			targetFingerprint: fingerprintBytes(target.absolutePath, bytes, target.entry.mode, this.store.exactFileModes),
			...(this.beforeMutation === undefined ? {} : {
				beforeInstall: async () => {
					checkOperation();
					await this.beforeMutation?.({
						phase: context.phase,
						ordinal,
						kind: "write",
						path: target.absolutePath,
					});
				},
			}),
		};
	}

	private async assertMutationState(
		context: MutationContext,
		kind: RestoreMutation["kind"],
		path: string,
	): Promise<void> {
		if (
			kind === "delete" &&
			(await this.pathIsShadowedByTarget(context.targetManifestId, path, context.targetPaths) ||
				await this.pathIsShadowedByTarget(context.sourceManifestId, path, context.sourcePaths))
		) {
			return;
		}
		const source = context.sourcePaths.get(path);
		if (source !== undefined && await this.entryMatches(context.sourceManifestId, source)) {
			return;
		}
		const target = context.targetPaths.get(path);
		if (target !== undefined && await this.entryMatches(context.targetManifestId, target)) {
			return;
		}
		if (await this.pathIsAbsent(path)) {
			if (kind === "delete" || source === undefined || context.plannedDeletePaths.has(path)) {
				return;
			}
		}
		throw new Error(`${context.phase} mutation 前路径不再处于已知状态：${path}`);
	}

	private async assertCompleteVisibleSubset(
		topology: RootTopology,
		allowedManifests: readonly SnapshotManifest[],
		mutationJournal: MutationJournal | undefined,
		check: VisibleSubsetCheck,
	): Promise<void> {
		if (allowedManifests.some((manifest) => manifest.coverage !== "complete")) {
			return;
		}
		const allowedPaths = new Set<string>();
		for (const [index, manifest] of allowedManifests.entries()) {
			const paths = check.ownedPaths?.[index] ?? await this.readOwnedPaths(manifest, check.scopePaths);
			for (const [path, owned] of paths) {
				if (owned.entry.kind !== "directory") {
					allowedPaths.add(path);
				}
			}
		}

		const exclusions = new Set(check.extraExclusions ?? []);
		if (mutationJournal !== undefined) {
			for (const path of await mutationJournal.activeArtifacts()) exclusions.add(path);
		}
		const livePaths = await this.store.listVisibleLeafPaths(topology, {
			excludePaths: exclusions.size === 0 ? undefined : [...exclusions],
			includePaths: check.scopePaths,
			topologyAlreadyValidated: check.topologyValidated,
			skipPostTopologyCheck: check.skipPostTopologyCheck,
		});
		// 大多数 live 叶子已经在 tree 中。只有多出来的叶子才需要查 ignored 证明。
		let scopeIndex: MutationPathIndex | undefined;
		for (const path of livePaths) {
			if (allowedPaths.has(path)) continue;
			if (check.scopePaths === undefined || check.scopePaths.includes(".") ||
				(scopeIndex ??= new MutationPathIndex(check.scopePaths, [])).affects(path)) {
				if (allowedManifests.some((manifest) => manifest.roots.some((root) => {
					if (!isStrictWorkspaceAncestor(root.relativeRoot, path)) return false;
					const relative = root.relativeRoot === "." ? path : path.slice(root.relativeRoot.length + 1);
					return root.ignorePolicy === FILES_IGNORE_POLICY
						? sortedPathIsCovered(root.ignoredPresentPaths, relative) : sortedHasPath(root.ignoredPresentPaths, relative);
				}))) continue;
			}
			throw new Error(`complete coverage 发现 manifest 集合外路径：${path}`);
		}
	}

	private async verifyTarget(
		target: SnapshotManifest,
		currentPaths: ReadonlyMap<string, OwnedPath>,
		targetPaths: ReadonlyMap<string, OwnedPath>,
		deletePaths: readonly string[],
		scopePaths?: readonly string[],
		reusableAttestations: ReadonlyMap<string, PathAttestation> = new Map(),
	): Promise<{ verifiedPaths: number; totalPaths: number; pathFingerprints: string[] }> {
		const scope = scopePaths === undefined ? undefined : new Set(scopePaths);
		const scopedTargets = [...targetPaths].filter(([path]) => scope === undefined || scope.has(path));
		const pathFingerprints = await mapConcurrentOrdered(
			scopedTargets,
			RESTORE_FILE_VERIFY_CONCURRENCY,
			([path, owned]) => this.verifyTargetEntry(target.manifestId, owned, reusableAttestations.get(path)),
		);
		const remainingDeletes = deletePaths.filter((path) =>
			!targetPaths.has(path) &&
			currentPaths.get(path)?.entry.kind !== "directory" &&
			!hasNonDirectoryAncestor(path, targetPaths));
		await mapConcurrentOrdered(remainingDeletes, RESTORE_FILE_VERIFY_CONCURRENCY, async (path) => {
			try {
				await lstat(this.absolutePath(path));
				throw new Error(`目标应删除的路径仍然存在：${path}`);
			} catch (error) {
				if (!hasErrorCode(error, "ENOENT") && !hasErrorCode(error, "ENOTDIR")) {
					throw error;
				}
			}
		});
		return {
			verifiedPaths: pathFingerprints.length + remainingDeletes.length,
			totalPaths: pathFingerprints.length + remainingDeletes.length,
			pathFingerprints,
		};
	}

	private async entryMatches(manifestId: ManifestId, owned: OwnedPath): Promise<boolean> {
		try {
			await this.verifyEntry(manifestId, owned);
			return true;
		} catch {
			return false;
		}
	}

	private async pathIsAbsent(path: string): Promise<boolean> {
		try {
			await lstat(this.absolutePath(path));
			return false;
		} catch (error) {
			if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
				return true;
			}
			throw error;
		}
	}

	private async expectedMutationFingerprint(context: MutationContext, path: string): Promise<string> {
		for (const [manifestId, owned] of [
			[context.sourceManifestId, context.sourcePaths.get(path)],
			[context.targetManifestId, context.targetPaths.get(path)],
		] as const) {
			if (owned === undefined || owned.entry.kind === "directory") continue;
			if (!await this.entryMatches(manifestId, owned)) continue;
			if (owned.entry.kind === "symlink") {
				return fingerprintSymlink(path, owned.entry.linkText!);
			}
			if (owned.entry.blobId === null) throw new Error(`普通文件缺少 blob：${path}`);
			const bytes = await this.store.readBlob(
				manifestId,
				owned.root.relativeRoot,
				owned.entry.blobId,
				owned.entry.relativePath,
			);
			return fingerprintBytes(path, bytes, owned.entry.mode, this.store.exactFileModes);
		}
		if (await this.pathIsAbsent(path)) return fingerprintAbsent(path);
		throw new Error(`mutation 前路径不再处于已知叶子状态：${path}`);
	}

	private async mutationsAreClean(journal: MutationJournal): Promise<boolean> {
		try {
			await journal.assertCleaned();
			return true;
		} catch {
			return false;
		}
	}

	private async restorePendingMutations(
		quarantine: QuarantineManager,
		journal: MutationJournal,
	): Promise<boolean> {
		try {
			for (const record of [...await journal.load()].reverse()) {
				if (record.state !== "CLEANED") await quarantine.restoreMutation(record);
			}
			await journal.assertCleaned();
			return true;
		} catch {
			return false;
		}
	}

	private async pathIsShadowedByTarget(
		manifestId: ManifestId,
		path: string,
		targetPaths: ReadonlyMap<string, OwnedPath>,
	): Promise<boolean> {
		for (const ancestor of strictPathAncestors(path)) {
			const target = targetPaths.get(ancestor);
			if (target !== undefined && target.entry.kind !== "directory") {
				return this.entryMatches(manifestId, target);
			}
		}
		return false;
	}

	private async verifyTargetEntry(
		manifestId: ManifestId,
		owned: OwnedPath,
		attestation: PathAttestation | undefined,
	): Promise<string> {
		if (attestation !== undefined && await this.matchesAttestation(owned, attestation)) {
			return attestation.fingerprint;
		}
		return (await this.verifyEntryWithAttestation(manifestId, owned)).fingerprint;
	}

	private async verifyEntry(manifestId: ManifestId, owned: OwnedPath): Promise<string> {
		return (await this.verifyEntryWithAttestation(manifestId, owned)).fingerprint;
	}

	private async verifyEntryWithAttestation(manifestId: ManifestId, owned: OwnedPath): Promise<EntryVerification> {
		const path = owned.absolutePath;
		await assertNoSymlinkEscape(this.workspaceRoot, path);
		const metadata = await lstat(this.absolutePath(path), { bigint: true });
		if (owned.entry.kind === "directory") {
			if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
				throw new Error(`目录类型校验失败：${path}`);
			}
			return verifiedEntry(metadata, checksum(canonicalJson({ path, kind: "directory" })));
		}
		if (owned.entry.kind === "symlink") {
			const linkText = await readlink(this.absolutePath(path));
			if (!metadata.isSymbolicLink() || linkText !== owned.entry.linkText) {
				throw new Error(`symlink 校验失败：${path}`);
			}
			return verifiedEntry(
				metadata,
				checksum(canonicalJson({ path, kind: "symlink", linkText: owned.entry.linkText })),
				linkText,
			);
		}
		if (!metadata.isFile() || metadata.isSymbolicLink()) {
			throw new Error(`普通文件类型校验失败：${path}`);
		}
		const mask = this.store.exactFileModes ? 0o7777 : 0o111;
		if ((metadata.mode & BigInt(mask)) !== BigInt(owned.entry.mode & mask)) {
			throw new Error(`普通文件 mode 校验失败：${path}`);
		}
		if (owned.entry.blobId === null) {
			throw new Error(`普通文件缺少 blob：${path}`);
		}
		const [actual, expected] = await allCompleted([
			readFile(this.absolutePath(path)),
			this.store.readBlob(
				manifestId,
				owned.root.relativeRoot,
				owned.entry.blobId,
				owned.entry.relativePath,
			),
		]);
		if (!actual.equals(Buffer.from(expected))) {
			throw new Error(`普通文件内容校验失败：${path}`);
		}
		return verifiedEntry(metadata, checksum(canonicalJson({
			path,
			kind: "file",
			mode: owned.entry.mode,
			blobId: owned.entry.blobId,
		})));
	}

	private async matchesAttestation(owned: OwnedPath, attestation: PathAttestation): Promise<boolean> {
		try {
			if (attestation.fingerprint !== entryFingerprint(owned)) return false;
			const path = owned.absolutePath;
			await assertNoSymlinkEscape(this.workspaceRoot, path);
			const metadata = await lstat(this.absolutePath(path), { bigint: true });
			if (
				metadata.dev !== attestation.dev || metadata.ino !== attestation.ino ||
				metadata.mode !== attestation.mode || metadata.size !== attestation.size ||
				metadata.mtimeNs !== attestation.mtimeNs || metadata.ctimeNs !== attestation.ctimeNs
			) return false;
			if (owned.entry.kind === "directory") return metadata.isDirectory() && !metadata.isSymbolicLink();
			if (owned.entry.kind === "symlink") {
				return metadata.isSymbolicLink() && await readlink(this.absolutePath(path)) === attestation.linkText;
			}
			return metadata.isFile() && !metadata.isSymbolicLink();
		} catch {
			return false;
		}
	}

	private async assertMutationPath(path: string): Promise<void> {
		await this.assertWorkspaceRootIdentity();
		assertNotGitMetadata(path);
		relativeSafePath(this.workspaceRoot, path);
		await assertNoSymlinkEscape(this.workspaceRoot, path);
	}

	private async assertWorkspaceRootIdentity(): Promise<string> {
		const [requestedIdentity, workspaceIdentity] = await Promise.all([
			realpath(this.requestedWorkspaceRoot),
			realpath(this.workspaceRoot),
		]);
		if (requestedIdentity !== this.workspaceRoot || workspaceIdentity !== this.workspaceRoot) {
			throw new Error("restore workspace root identity 已变化");
		}
		return workspaceIdentity;
	}

	private absolutePath(path: string): string {
		return join(this.workspaceRoot, ...path.split("/"));
	}

	private canonicalScope(paths: readonly string[]): ReadonlySet<string> {
		const canonical = [...new Set(paths)].sort(comparePaths);
		for (const path of canonical) {
			assertNotGitMetadata(path);
			relativeSafePath(this.workspaceRoot, path);
		}
		return new Set(canonical);
	}
}

function reportRestoreTiming(
	onTiming: ((phase: string, durationMs: number) => void) | undefined,
	phase: string,
	startedAt: number,
): void {
	try { onTiming?.(phase, performance.now() - startedAt); } catch { /* 诊断回调不影响恢复结果。 */ }
}

function preparedPlanKey(plan: RestorePlan): string {
	return `${plan.currentManifestId}\0${plan.targetManifestId}\0${plan.planDigest}`;
}

function cloneRestorePlan(plan: RestorePlan): RestorePlan {
	return {
		currentManifestId: plan.currentManifestId,
		targetManifestId: plan.targetManifestId,
		boundaryRoots: [...plan.boundaryRoots],
		deletePaths: [...plan.deletePaths],
		writePaths: [...plan.writePaths],
		...(plan.scopePaths === undefined ? {} : { scopePaths: [...plan.scopePaths] }),
		planDigest: plan.planDigest,
	};
}

function sameEntry(left: RestorePath, right: RestorePath): boolean {
	return left.kind === right.kind &&
		left.mode === right.mode &&
		left.blobId === right.blobId &&
		left.size === right.size &&
		left.linkText === right.linkText;
}

function entriesEquivalent(left: OwnedPath | undefined, right: OwnedPath): boolean {
	return left !== undefined && sameEntry(left.entry, right.entry);
}

function entryFingerprint(owned: OwnedPath): string {
	const path = owned.absolutePath;
	if (owned.entry.kind === "directory") {
		return checksum(canonicalJson({ path, kind: "directory" }));
	}
	if (owned.entry.kind === "symlink") {
		if (owned.entry.linkText === undefined) throw new Error(`symlink 缺少 linkText：${path}`);
		return checksum(canonicalJson({ path, kind: "symlink", linkText: owned.entry.linkText }));
	}
	if (owned.entry.blobId === null) throw new Error(`普通文件缺少 blob：${path}`);
	return checksum(canonicalJson({
		path,
		kind: "file",
		mode: owned.entry.mode,
		blobId: owned.entry.blobId,
	}));
}

function verifiedEntry(metadata: BigIntStats, fingerprint: string, linkText?: string): EntryVerification {
	return {
		fingerprint,
		attestation: {
			fingerprint,
			dev: metadata.dev,
			ino: metadata.ino,
			mode: metadata.mode,
			size: metadata.size,
			mtimeNs: metadata.mtimeNs,
			ctimeNs: metadata.ctimeNs,
			...(linkText === undefined ? {} : { linkText }),
		},
	};
}

// sourceIdentity/privateRepositoryId 会随 git remote 配置漂移（例如后来补充 remote origin），
// 它们是仓库元数据而非工作区内容；restore 的内容安全由逐文件校验
// （verifyKnownState、assertCompleteVisibleSubset、verifyTarget）保证。
// 因此这里只比较结构性拓扑字段：root 集合、parentRoot、state 与 gitlinkOid。
function sameTopologyModuloIdentity(actual: RootTopology, expected: SnapshotManifest): boolean {
	if (actual.workspaceIdentity !== expected.workspaceIdentity) return false;
	const expectedRoots = new Map(expected.roots.map((root) => [root.relativeRoot, root]));
	if (actual.roots.length !== expectedRoots.size) return false;
	for (const root of actual.roots) {
		const expectedRoot = expectedRoots.get(root.relativeRoot);
		if (
			expectedRoot === undefined ||
			expectedRoot.parentRoot !== root.parentRoot ||
			expectedRoot.state !== root.state ||
			(expectedRoot.gitlinkOid ?? null) !== (root.gitlinkOid ?? null)
		) {
			return false;
		}
	}
	return true;
}

function assertCompatibleManifests(
	current: SnapshotManifest,
	target: SnapshotManifest,
	scope?: ReadonlySet<string>,
): void {
	if (current.workspaceIdentity !== target.workspaceIdentity) {
		throw new Error("restore manifest 不属于同一 workspace");
	}
	if (current.roots.some((root) => root.state === "broken") || target.roots.some((root) => root.state === "broken")) {
		const brokenRoots = [...current.roots, ...target.roots]
			.filter((root, index, all) => root.state === "broken" && all.findIndex((candidate) => candidate.relativeRoot === root.relativeRoot) === index)
			.map((root) => root.relativeRoot);
		throw new Error(`broken root 不能用于 restore: ${brokenRoots.join(", ")}`);
	}
	const scopedCoverage = scope === undefined
		? undefined
		: `paths:${checksum(canonicalJson([...scope]))}`;
	if (current.coverage === target.coverage) {
		if (
			scopedCoverage !== undefined && current.coverage !== "complete" &&
			current.coverage !== scopedCoverage
		) {
			throw new Error("restore manifest coverage 与 scope 不匹配");
		}
		return;
	}
	if (
		scopedCoverage === undefined ||
		![current.coverage, target.coverage].every(
			(coverage) => coverage === "complete" || coverage === scopedCoverage,
		)
	) {
		throw new Error("restore manifest coverage 不一致，不能推断缺失路径");
	}
}

function orderedWritePaths(
	roots: readonly SnapshotRoot[],
	paths: ReadonlyMap<string, readonly string[]>,
	targetPaths: ReadonlyMap<string, OwnedPath>,
): string[] {
	const directories = [...paths.values()].flat().filter(
		(path) => targetPaths.get(path)?.entry.kind === "directory",
	);
	const result: string[] = [];
	for (const root of roots) {
		const leaves = (paths.get(root.relativeRoot) ?? []).filter(
			(path) => targetPaths.get(path)?.entry.kind !== "directory",
		);
		result.push(...sortWritePaths(leaves));
	}
	return [...sortWritePaths(directories), ...result];
}

function appendPath(paths: Map<string, string[]>, root: string, path: string): void {
	const owned = paths.get(root);
	if (owned === undefined) {
		paths.set(root, [path]);
		return;
	}
	owned.push(path);
}

function rootRelativeScopePaths(
	root: string,
	scopePaths: readonly string[] | undefined,
): string[] | undefined {
	if (scopePaths === undefined) return undefined;
	if (scopePaths.length === 0) return [];
	const result = new Set<string>();
	for (const path of scopePaths) {
		if (path === "." || path === root || isStrictWorkspaceAncestor(path, root)) return undefined;
		if (isStrictWorkspaceAncestor(root, path)) {
			result.add(root === "." ? path : path.slice(root.length + 1));
		}
	}
	return [...result].sort(comparePaths);
}

function isStrictWorkspaceAncestor(parent: string, child: string): boolean {
	return parent === "." ? child !== "." : child.startsWith(`${parent}/`);
}

function workspacePath(root: string, path: string): string {
	return root === "." ? path : path === "." ? root : `${root}/${path}`;
}

function ignoredWorkspacePaths(manifest: SnapshotManifest): Set<string> {
	return new Set(manifest.roots.flatMap((root) =>
		root.ignoredPresentPaths.map((path) => workspacePath(root.relativeRoot, path))
	));
}

/**
 * ignored 证明的前缀索引。
 *
 * 目录判定需要回答"是否存在以 `${path}/` 开头的 ignored 路径"。逐次线性扫描
 * 整个 set 会让"目录数 × ignored 数"变成平方项，因此这里预排序一次，
 * 之后每次判定用二分下界定位第一个不小于前缀的元素。
 *
 * 语义与线性扫描完全一致：只回答存在性，不改变 fail-closed 行为，也不放宽
 * 任何 ignored 保护。非目录仍走精确 `has()`。
 */
class IgnoredProofIndex {
	private readonly exact: ReadonlySet<string>;
	private sortedPaths: readonly string[] | undefined;

	constructor(paths: ReadonlySet<string>) {
		this.exact = paths;
	}

	isProtected(path: string, kind: RestorePath["kind"]): boolean {
		if (kind !== "directory") {
			return this.exact.has(path);
		}
		if (this.exact.size === 0) return false;
		// 排序成本只在第一次目录判定时付出，纯文件计划完全不触发。
		this.sortedPaths ??= [...this.exact].sort();
		return sortedStartsWith(this.sortedPaths, `${path}/`);
	}
}

/** 排序数组中第一个以 prefix 开头的项；相同逻辑供 ignored proof 与 mutation 索引复用。 */
function sortedStartsWith(sorted: readonly string[], prefix: string): boolean {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (sorted[middle]! < prefix) low = middle + 1;
		else high = middle;
	}
	return low < sorted.length && sorted[low]!.startsWith(prefix);
}

function rootBoundaryDirectories(root: string): string[] {
	if (root === ".") {
		return [];
	}
	const parts = root.split("/");
	return parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
}

function strictPathAncestors(path: string): string[] {
	const parts = path.split("/");
	return parts.slice(0, -1).map((_part, index) => parts.slice(0, index + 1).join("/")).reverse();
}

function hasNonDirectoryAncestor(path: string, paths: ReadonlyMap<string, OwnedPath>): boolean {
	return strictPathAncestors(path).some((ancestor) => {
		const owned = paths.get(ancestor);
		return owned !== undefined && owned.entry.kind !== "directory";
	});
}

function comparePaths(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function assertNotGitMetadata(path: string): void {
	if (path.split("/").some((component) => component.toLowerCase() === ".git")) {
		throw new Error(`restore 永远不操作真实 Git metadata：${path}`);
	}
}

function assertUnchangedTopology(before: RootTopology, after: RootTopology): void {
	const rootKindsMatch = before.roots.length === after.roots.length && before.roots.every((root, index) => {
		const candidate = after.roots[index];
		return candidate !== undefined &&
			candidate.relativeRoot === root.relativeRoot &&
			candidate.gitBacked === root.gitBacked;
	});
	if (
		before.workspaceIdentity !== after.workspaceIdentity ||
		before.fingerprint !== after.fingerprint ||
		!rootKindsMatch
	) {
		throw new Error("restore 期间 workspace topology 发生变化");
	}
}

function postFingerprint(
	manifestId: ManifestId,
	topology: RootTopology,
	pathFingerprints: readonly string[],
): string {
	return checksum(canonicalJson({
		manifestId,
		topologyFingerprint: topology.fingerprint,
		paths: pathFingerprints,
	}));
}

function hasValidPlanDigest(plan: RestorePlan): boolean {
	const keys = Object.keys(plan).sort();
	const expectedKeys = [
		"boundaryRoots",
		"currentManifestId",
		"deletePaths",
		"planDigest",
		...(plan.scopePaths === undefined ? [] : ["scopePaths"]),
		"targetManifestId",
		"writePaths",
	].sort();
	if (canonicalJson(keys) !== canonicalJson(expectedKeys)) {
		return false;
	}
	try {
		return checksum(canonicalJson({
			currentManifestId: plan.currentManifestId,
			targetManifestId: plan.targetManifestId,
			boundaryRoots: plan.boundaryRoots,
			deletePaths: plan.deletePaths,
			writePaths: plan.writePaths,
			...(plan.scopePaths === undefined ? {} : { scopePaths: plan.scopePaths }),
		})) === plan.planDigest;
	} catch {
		return false;
	}
}

async function mapConcurrentOrdered<T, R>(
	values: readonly T[],
	concurrency: number,
	operation: (value: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(values.length);
	let nextIndex = 0;
	let failed = false;
	let failure: unknown;
	async function worker(): Promise<void> {
		while (!failed && nextIndex < values.length) {
			const index = nextIndex;
			nextIndex += 1;
			try {
				checkOperation();
				results[index] = await operation(values[index]!);
			} catch (error) {
				if (!failed) failure = error;
				failed = true;
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
	if (failed) throw failure;
	return results;
}

function sameSourceMetadata(left: BigIntStats, right: BigIntStats): boolean {
	return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode &&
		left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function durablePairKey(
	currentManifestId: ManifestId,
	targetManifestId: ManifestId,
	scopePaths: readonly string[],
): string {
	return `${currentManifestId}\0${targetManifestId}\0${checksum(canonicalJson([...scopePaths].sort(comparePaths)))}`;
}

function isDigest(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function parseDurableCacheIndex(value: unknown): DurableCacheIndex {
	if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.entries)) {
		throw new Error("durable cache index 无效");
	}
	const entries: DurableCacheIndexEntry[] = [];
	for (const entry of value.entries) {
		if (
			!isRecord(entry) ||
			!isDigest(entry.currentManifestId) ||
			!isDigest(entry.targetManifestId) ||
			!isDigest(entry.planDigest) ||
			!isDigest(entry.packChecksum) ||
			!Array.isArray(entry.scopePaths) ||
			entry.scopePaths.some((path) => typeof path !== "string")
		) continue;
		entries.push({
			currentManifestId: entry.currentManifestId as ManifestId,
			targetManifestId: entry.targetManifestId as ManifestId,
			scopePaths: entry.scopePaths.filter((path): path is string => typeof path === "string"),
			planDigest: entry.planDigest,
			packChecksum: entry.packChecksum,
		});
	}
	return { schemaVersion: 1, entries };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
