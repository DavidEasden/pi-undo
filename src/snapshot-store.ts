import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { fsyncDirectory, writeBytesAtomic, writeContentAddressed, writeJsonAtomic } from "./atomic-fs.ts";
import {
	assertManifest,
	canonicalJson,
	checksum,
	coversPaths,
	ignoredPresentClosure,
	sameWorkspaceSnapshot,
	topologyFingerprint,
} from "./encoding.ts";
import { collectDurableCache } from "./durable-cache.ts";
import type { HomeWorkspace } from "./external-directory.ts";
import { encodeFileVersions } from "./file-history-index.ts";
import { GitFileHistory, legacyFallback } from "./git-file-history.ts";
import { GitRunError, GitRunner, type GitRunOptions } from "./git-runner.ts";
import { LARGE_BLOB } from "./git-object-analysis.ts";
import { GitObjectCompactor } from "./git-object-compactor.ts";
import { repackPending } from "./git-repack-transaction.ts";
import { addRepackStats, repackGit, repackStats, type RootReport } from "./git-repack.ts";
import { transferBlobs } from "./observation-blobs.ts";
import { checkImage, MAX_DELTA_FILE, replay, type Image } from "./operation-delta.ts";
import { encodeOperations, MAX_DEPTH, needsReplay, type Operations, type Step } from "./operation-history.ts";
import { projectTree, publishTrees, treeObjectClosure, type Projection } from "./path-snapshot.ts";
import { DELTA_PENDING } from "./delta-migration.ts";
import type { SlimHistory } from "./slim-history.ts";
import type { PhysicalHistory } from "./physical-history.ts";
import { stagedBlob } from "./native-git-delta.ts";
import { ignoredScanRoots, scanIgnoredDirectories } from "./ignored-directory-scan.ts";
import { compactManifest, compactVerifiedManifests, decodeManifest, encodeManifest, InspectionProofCache, MIN_PROOF_BYTES, PROOF_DIRECTORY, slimTarget, verifyProofStamps, type ProofStamp } from "./manifest-storage.ts";
import { allowsNativeMountFastPaths } from "./native-capabilities.ts";
import { GIT_DEPENDENCY_IGNORE_POLICY, isDependencyBoundary } from "./model.ts";
import type {
	DiscoveryRoot,
	ManifestId,
	RestorePath,
	RootTopologyIdentity,
	SnapshotManifest,
	SnapshotRoot,
} from "./model.ts";
import type { NativeMetadataEntry, NativeMetadataPort } from "./native-metadata.ts";
import { NativeMetadataInspector } from "./native-metadata.ts";
import { IDLE_MIN_BYTES, NativeObjectDedup } from "./native-object-dedup.ts";
import { allCompleted, checkOperation, configuredTimeout, OperationError, operationHasUnconfirmedExit, operationProcessOptions, reportOperationProgress, rethrowOperationFailure, withCaptureRetry, type CaptureStats } from "./operation-context.ts";
import { assertNoSymlinkEscape, assertNoSymlinkParents, pathSetsOverlap, relativeSafePath, sortedPathOverlaps } from "./path-safety.ts";
import { RootDiscovery, type RootDiscoveryReason, type RootTopology } from "./root-discovery.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLock } from "./workspace-lock.ts";
import { bytes, checkDirectory, directoryNames, measureStorage, regularFile, StorageSweep, type GlobalStorageMode, type StorageMode } from "./storage-maintenance.ts";

const SCHEMA_VERSION = 1;
const COMPLETE_COVERAGE = "complete";
const MANIFEST_SUFFIX = ".json";
const GC_METADATA_FILE = "gc.json";
const GC_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const IGNORE_POLICY = "git-check-ignore-v1";
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const MANIFEST_DIGEST_CACHE_LIMIT = 32;
const TREE_CACHE_LIMIT = 64;
const TREE_CACHE_ENTRY_LIMIT = 32_768;
const TREE_SCOPE_COMPACT_MIN_PATHS = process.platform === "win32" ? 512 : 4_096;
const TREE_SCOPE_PROBE_MAX_BYTES = 2 * 1024 * 1024;
const TREE_BLOB_MEMBERSHIP_LIMIT = 8_192;
const HASH_BATCH_MAX_PATHS = process.platform === "win32" ? 128 : 2_048;
const HASH_BATCH_MAX_ARGUMENT_BYTES = process.platform === "win32" ? 24 * 1024 : 128 * 1024;
const HASH_BATCH_CONCURRENCY = 4;
const ROOT_CAPTURE_CONCURRENCY = 4;
const SMALL_TREE_MAX_ENTRIES = 128;
const SMALL_TREE_BATCH_BYTES = 64 * 1024;
const FILE_SYSTEM_INSPECTION_CONCURRENCY = 32;
const METADATA_BATCH_MAX_PATHS = 2_048;
const IGNORED_SCAN_MIN_PATHS = 1_024;
const IGNORED_COLD_PARENT_LIMIT = 64;
const IGNORED_QUERY_ARGS = ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"] as const;
const METADATA_BATCH_HARD_MAX_PATHS = 8_192;
const METADATA_BATCH_MAX_PATH_BYTES = 1 * 1024 * 1024;
const METADATA_BATCHES_MAX_BATCHES = 32;
const METADATA_BATCHES_MAX_PATHS = 16_384;
const METADATA_BATCHES_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const INDEX_BATCH_MAX_ENTRIES = 4_096;
const INDEX_BATCH_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_BLOB_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const BLOB_CACHE_MAX_ENTRIES = 1_024;
const BLOB_BATCH_MAX_BYTES = 16 * 1024 * 1024;
const BLOB_BATCH_MAX_ENTRIES = process.platform === "win32" ? 256 : 2_048;
const RACY_CLEAN_WINDOW_NS = 2_000_000_000n;
const LEAF_CACHE_FILE = "leaf-cache.json";
const VISIBLE_LEAF_CACHE_MAX_ENTRIES = 8_192;
const VISIBLE_LEAF_CACHE_MAX_FILE_BYTES = 8 * 1024 * 1024;
interface PinRecord {
	readonly schemaVersion: 1;
	readonly manifestId: ManifestId;
	readonly reasons: readonly string[];
	readonly updatedAt: string;
}

interface StoreGcRecord {
	readonly schemaVersion: 1;
	readonly lastUsedAt: number;
	readonly cleanupPending?: boolean;
}

interface ObjectInspection {
	readonly cache?: InspectionProofCache;
	readonly proofs: Set<string>;
	readonly originals?: Map<string, string>;
}

interface ValidatedManifestDigest {
	readonly digest: string;
	stamps?: readonly ProofStamp[];
	immutable?: WeakRef<SnapshotManifest>;
}

interface CapturedTreeEntry {
	readonly mode: number;
	readonly objectId: string;
	readonly size: number;
	readonly relativePath: string;
}

interface CapturedRootResult {
	readonly treeId: string;
	readonly coverage: string;
	readonly ignorePolicy: string;
	readonly ignoredPresentPaths: readonly string[];
	readonly ignoreClosure: string;
	readonly objectClosure: string;
	readonly cacheUpdate?: VisibleLeafCacheUpdate;
}

interface VisibleLeafMetadata {
	readonly kind: "file" | "symlink" | "other";
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mode: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
}

interface VisibleLeaf {
	readonly relativePath: string;
	readonly kind: "file" | "symlink";
	readonly size?: number;
	readonly mode: number;
	readonly fingerprint: string;
	/** 不含 ctime，用于把 macOS 元数据写入与内容或路径变化区分开。 */
	readonly stableFingerprint?: string;
	readonly changedAtNs: bigint;
	readonly cacheable: boolean;
}

interface CachedVisibleLeaf extends VisibleLeaf {
	readonly objectId: string;
	readonly verifiedAtNs: bigint;
}

interface StagedWorktree {
	readonly leaves: readonly VisibleLeaf[];
	readonly objectIds: ReadonlyMap<string, string>;
	readonly verifiedAtNs: bigint;
}

interface VisibleLeafCacheUpdate {
	readonly gitDirectory: string;
	readonly staged: StagedWorktree;
	readonly inclusions: readonly string[] | null;
}

interface CachedBlob {
	readonly promise: Promise<Uint8Array>;
	size: number;
}

/** 持久化叶子缓存文件（storeDirectory/leaf-cache.json），schema 不匹配时整体忽略。 */
interface PersistedLeafCacheFile {
	readonly schemaVersion: 1;
	readonly entries: Readonly<Record<string, Readonly<Record<string, PersistedLeafCacheEntry>>>>;
}

interface PersistedLeafCacheEntry {
	readonly kind: "file" | "symlink";
	readonly mode: number;
	readonly fingerprint: string;
	readonly stableFingerprint?: string;
	readonly cacheable: boolean;
	readonly objectId: string;
	readonly changedAtNs: string;
	readonly verifiedAtNs: string;
}

export interface CaptureDiagnostic {
	readonly strategy: "full" | "incremental" | "baseline-check" | "baseline-reused" | "baseline-fallback";
	readonly rootCount: number;
	readonly directoriesVisited: number;
	readonly visibleFilesInspected: number;
	readonly baselineProbeFiles: number;
	readonly cacheHits: number;
	readonly hashFilesPlanned: number;
	readonly symlinksPlanned: number;
	readonly hashCommandsPlanned: number;
	readonly hashBytesPlanned: number;
	readonly ignoredFiles: number;
	readonly failureName?: string;
	readonly failureCode?: string;
}

interface MutableCaptureDiagnostic {
	strategy: CaptureDiagnostic["strategy"];
	rootCount: number;
	directoriesVisited: number;
	visibleFilesInspected: number;
	baselineProbeFiles: number;
	cacheHits: number;
	hashFilesPlanned: number;
	symlinksPlanned: number;
	hashCommandsPlanned: number;
	hashBytesPlanned: number;
	ignoredFiles: number;
	failureName?: string;
	failureCode?: string;
}

function createCaptureDiagnostic(
	strategy: CaptureDiagnostic["strategy"],
	rootCount: number,
	directoriesVisited: number,
): MutableCaptureDiagnostic {
	return {
		strategy, rootCount, directoriesVisited, visibleFilesInspected: 0, baselineProbeFiles: 0, cacheHits: 0,
		hashFilesPlanned: 0, symlinksPlanned: 0, hashCommandsPlanned: 0, hashBytesPlanned: 0, ignoredFiles: 0,
	};
}

function sumSaturated(left: number, right: number): number {
	return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}

function publishCaptureTiming(callback: CaptureOptions["onTiming"], phase: string, startedAt: number): void {
	try { callback?.(phase, performance.now() - startedAt); } catch { /* diagnostics cannot affect snapshot correctness */ }
}

function safeDiagnosticLabel(value: unknown): string | undefined {
	return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : undefined;
}

function publishCaptureDiagnostic(
	callback: CaptureOptions["onDiagnostics"],
	diagnostic: MutableCaptureDiagnostic,
	error?: unknown,
): void {
	if (error !== undefined) {
		const candidate = error as { name?: unknown; code?: unknown };
		const failureName = safeDiagnosticLabel(candidate.name);
		const failureCode = safeDiagnosticLabel(candidate.code);
		if (failureName !== undefined) diagnostic.failureName = failureName;
		if (failureCode !== undefined) diagnostic.failureCode = failureCode;
	}
	try { callback?.({ ...diagnostic }); } catch { /* diagnostics cannot affect snapshot correctness */ }
}

export interface SnapshotStoreOptions {
	readonly storeRoot?: string;
	/** 只在用户查看历史或按路径恢复时转存；临时观察和维护实例不继承。 */
	readonly migrateGitHistory?: boolean;
	readonly sessionsRoot?: string;
	readonly git?: GitRunner;
	readonly discovery?: RootDiscovery;
	readonly lock?: WorkspaceLock;
	readonly clock?: () => number;
	readonly nativeMetadata?: NativeMetadataPort;
	/** 仅供测试：固定 ignored-present 证明路径，跳过实测自适应。 */
	readonly ignoredProofPath?: "git" | "partition";
	/** 仅供测试或受控调优：0 禁用 blob 内存缓存。 */
	readonly blobCacheMaxBytes?: number;
	/** 持久忽略的工作区相对路径（目录按子树忽略，不进入快照、可见路径和恢复复核），用于 workspace 内的 Pi 会话文件。 */
	readonly ignoredPaths?: readonly string[];
	readonly home?: HomeWorkspace;
	/** 仅供测试或受控调优：0 禁用 loose object 合并。 */
	readonly compactMinLooseObjects?: number;
	/** 阈值持续达到多久后才真正合并；默认 5 分钟。 */
	readonly compactMinAgeMs?: number;
}

export interface CaptureOptions {
	readonly excludePaths?: readonly string[];
	/** 所有工作区读取及复核已完成；此后仅处理固定的私有数据，清单尚不一定可用。 */
	readonly onWorkspaceObserved?: () => void;
	readonly captureStats?: CaptureStats;
	/**
	 * 调用方刚完成 topology discovery 时跳过重复的入口校验；枚举或捕获结束后的校验仍然执行，
	 * 因此校验窗口内出现的漂移依然会被拒绝。仅限调用方与本次枚举之间没有文件变更时使用。
	 */
	readonly topologyAlreadyValidated?: boolean;
	/**
	 * 调用方已证明 baseline 一定不是当前状态时跳过 baseline 探测；完整 capture 仍会
	 * 重新建立对象、ignored proof 与 leaves 缓存。
	 */
	readonly skipBaselineProbe?: boolean;
	/**
	 * 跳过捕获或枚举结束后的 topology 二次校验（safety-snapshot post 扫描）。
	 * 仅在调用方已持有工作区独占锁、且刚刚完成 discover 并确认 topology 未变化时传 true。
	 */
	readonly skipPostTopologyCheck?: boolean;
	/**
	 * 作用域快速结算可跳过整份 leaf-cache 落盘；内存缓存仍会更新，
	 * 进程重启后由下一次完整 capture 重建。
	 */
	readonly persistLeafCache?: boolean;
	/** 工具路径由调用方在写入前确定，允许后续只恢复已确认的路径子集。 */
	readonly recordScope?: boolean;
	/** 结算发布后由空闲维护统一刷新缓存与整理对象，不阻塞检查点。 */
	readonly deferMaintenance?: boolean;
	/** 只报告数量和错误类型，不包含路径、文件内容或异常消息。 */
	readonly onDiagnostics?: (diagnostic: CaptureDiagnostic) => void;
	/** 报告 capture 内部 wall-time 阶段；回调失败不影响捕获。 */
	readonly onTiming?: (phase: string, durationMs: number) => void;
}

export interface VisibleLeafOptions extends CaptureOptions {
	/** 未传时枚举整个工作区；空数组不枚举，目录路径包含其子树。 */
	readonly includePaths?: readonly string[];
}

export interface SnapshotBlobRequest {
	readonly rootPath: string;
	readonly blobId: string;
	readonly relativePath?: string;
}

export type SnapshotStoreErrorCode =
	| "capture_failed"
	| "invalid_manifest_id"
	| "manifest_not_found"
	| "manifest_invalid"
	| "object_missing"
	| "root_not_found"
	| "invalid_pin";

export class SnapshotStoreError extends Error {
	readonly code: SnapshotStoreErrorCode;

	readonly retryable?: boolean;

	constructor(code: SnapshotStoreErrorCode, message: string, options?: ErrorOptions & { retryable?: boolean }) {
		super(message, options);
		this.name = "SnapshotStoreError";
		this.code = code;
		this.retryable = options?.retryable;
	}
}

export interface SnapshotMutationPath {
	readonly path: string;
	readonly directory: boolean;
	readonly removing: boolean;
	readonly fileModes: readonly number[];
}

/** 同一快照库的树合成直接引用已存在的普通文件对象，避免把大文件读入内存再写回。 */
export type SnapshotImage = import("./session-file-writes.ts").FileImage |
	{ readonly blobId: string; readonly size: number; readonly mode: number } | null;

export interface SnapshotStore {
	readonly exactFileModes?: boolean;
	capture(topology: RootTopology, scope?: readonly string[], options?: CaptureOptions): Promise<SnapshotManifest>;
	captureBaseline(
		topology: RootTopology,
		baseline: SnapshotManifest,
		scope?: readonly string[],
		options?: CaptureOptions,
	): Promise<SnapshotManifest>;
	listVisibleLeafPaths(topology: RootTopology, options?: VisibleLeafOptions): Promise<readonly string[]>;
	loadManifest(id: ManifestId, options?: { readonly immutable?: boolean }): Promise<SnapshotManifest>;
	assertComplete(id: ManifestId, scopePaths?: readonly string[]): Promise<void>;
	listTree(id: ManifestId, root: string, rootScopePaths?: readonly string[]): Promise<readonly RestorePath[]>;
	readBlob(id: ManifestId, root: string, blobId: string, relativePath?: string): Promise<Uint8Array>;
	pin(id: ManifestId, reason: string): Promise<void>;
	unpin(id: ManifestId, reason: string): Promise<void>;
	collectGarbage(): Promise<number>;
	durableCacheDirectory(): Promise<string>;
}

export class SnapshotStore {
	private readonly storeRoot: string;
	private readonly storesRoot: string;
	private readonly history?: Map<ManifestId, GitFileHistory>;
	protected readonly usesGitObjects: boolean = true;
	private gitRunner?: GitRunner;
	private gitDiscovery?: RootDiscovery;
	private get git() { return this.gitRunner ??= new GitRunner(); }
	private get discovery() { return this.gitDiscovery ??= new RootDiscovery(this.git); }
	private readonly lock: WorkspaceLock;
	private readonly clock: () => number;
	private readonly nativeMetadata: NativeMetadataPort;
	private readonly preferLocalSmallStat: boolean;
	private gitCompactor?: GitObjectCompactor;
	private readonly createCompactor: () => GitObjectCompactor;
	private get compactor() { return this.gitCompactor ??= this.createCompactor(); }
	protected readonly dedup: NativeObjectDedup;
	private readonly blobCacheMaxBytes: number;
	private readonly manifestLocations = new Map<ManifestId, string>();
	private observation?: Promise<{ store: SnapshotStore; directory: string }>;
	private readonly validatedManifestDigests = new Map<ManifestId, ValidatedManifestDigest>();
	private readonly recentManifestIds = new Map<string, ManifestId>();
	private readonly validatedManifests = new WeakSet<SnapshotManifest>();
	// Tree 与 blob 都由 object ID 内容寻址；缓存只复用已从私有 ODB 读取的不可变内容。
	private readonly fileVersions = new WeakMap<SnapshotRoot, Map<string, CapturedTreeEntry>>();
	protected readonly operations = new WeakMap<SnapshotManifest, Operations>();
	private readonly treeEntriesCache = new Map<string, Promise<CapturedTreeEntry[]>>();
	private readonly treeEntryCounts = new Map<string, number>();
	private treeEntriesCachedCount = 0;
	private readonly treeBlobMembership = new Map<string, string>();
	private readonly blobCache = new Map<string, CachedBlob>();
	private readonly visibleLeafCache = new Map<string, Map<string, CachedVisibleLeaf>>();
	/** 逐文件缓存装不下的完整根只保留一份摘要；随本次缓存替换而失效，不落盘。 */
	private readonly overflowLeafProofs = new WeakMap<ReadonlyMap<string, CachedVisibleLeaf>, {
		readonly gitDirectory: string; readonly treeId: string; readonly digest: string;
	}>();
	/** 只作性能提示。显式注入的 metadata 校验器始终按原协议检查全部候选。 */
	private readonly largeIgnoredRoots?: Set<string>;
	/**
	 * 每个 cwd 上两条证明路径的实测耗时。谁便宜取决于 git 与 readdir 的真实开销，不能只看平台：
	 * 同是 Linux，本地 ext4 上 `ls-files --ignored` 约 25 ms（比分区快），Parallels FUSE 上
	 * 却是 4,590 ms（比分区慢 20 倍）。因此初始猜测只看挂载类型，之后用采样结果收敛。
	 */
	private readonly ignoredProofCost = new Map<string, { partitionMs?: number; gitMs?: number; preferFreshNative?: boolean }>();
	/** 仅供测试：固定证明路径，跳过自适应采样。 */
	private readonly forcedIgnoredProofPath?: "git" | "partition";
	protected readonly ignoredPaths: readonly string[];
	protected readonly home?: HomeWorkspace;
	/** check-ignore 探针结果缓存；同一进程内同一 cwd 只验证一次，失败不缓存。 */
	private readonly validatedIgnoreQueries = new Set<string>();
	private readonly leafCacheDirectoriesLoaded = new Set<string>();
	private readonly configuredPrivateRepositories = new Set<string>();
	private readonly leafCacheDirtyDirectories = new Set<string>();
	private blobCacheBytes = 0;
	private nextTemporarySweep = 0;

	constructor(options: SnapshotStoreOptions = {}) {
		this.ignoredPaths = options.ignoredPaths ?? [];
		this.home = options.home;
		this.storeRoot = resolve(options.storeRoot ?? join(tmpdir(), "pi-undo-snapshot-store"));
		this.storesRoot = join(this.storeRoot, "stores");
		if (options.migrateGitHistory) this.history = new Map();
		this.dedup = new NativeObjectDedup(options.sessionsRoot);
		this.gitRunner = options.git;
		// 分区扫描是可选快路径，是否真的更快由 ignoredProofCost 的实测结果收敛；
		// Windows 保留原查询。
		if (process.platform !== "win32" && options.nativeMetadata === undefined) this.largeIgnoredRoots = new Set();
		this.forcedIgnoredProofPath = options.ignoredProofPath;
		this.gitDiscovery = options.discovery;
		this.lock = options.lock ?? new WorkspaceLock();
		this.clock = options.clock ?? Date.now;
		this.nativeMetadata = options.nativeMetadata ?? new NativeMetadataInspector();
		this.preferLocalSmallStat = process.platform === "darwin" && options.nativeMetadata === undefined;
		this.createCompactor = () => new GitObjectCompactor(this.clock, this.runGit.bind(this), cleanGitEnvironment,
			options.compactMinLooseObjects, options.compactMinAgeMs);
		this.blobCacheMaxBytes = options.blobCacheMaxBytes ?? DEFAULT_BLOB_CACHE_MAX_BYTES;
		if (!Number.isSafeInteger(this.blobCacheMaxBytes) || this.blobCacheMaxBytes < 0) {
			throw new Error("blob 内存缓存预算必须是非负整数");
		}
	}

	protected ignoredExclusions(workspaceIdentity: string): string[] {
		return captureExclusions(workspaceIdentity, this.ignoredPaths);
	}

	/** 旧快照和工具回执不能重新接管当前 Pi 会话文件。 */
	protected assertOutsideIgnoredPaths(paths: readonly string[]): void {
		this.home?.assertScope(paths);
		if (pathSetsOverlap(this.ignoredPaths, paths)) throw new Error("不能修改 Pi 会话或私有状态路径");
	}

	async assertMutablePaths(_topology: RootTopology, paths: readonly SnapshotMutationPath[]): Promise<void> {
		if (this.ignoredPaths.length) this.assertOutsideIgnoredPaths(paths.map(({ path }) => path));
	}

	static supportsValidatedBlobBatch(store: SnapshotStore): boolean {
		return store instanceof SnapshotStore &&
			store.readBlob === SnapshotStore.prototype.readBlob &&
			store.loadManifest === SnapshotStore.prototype.loadManifest;
	}

	static streamCandidate(store: SnapshotStore, size: number) {
		return size >= LARGE_BLOB && SnapshotStore.supportsValidatedBlobBatch(store) &&
			(store.readBlobOperation === SnapshotStore.prototype.readBlobOperation || !store.usesGitObjects);
	}

	private stageGitBlob(git: string, id: string, size: number) {
		return stagedBlob(git, id, size, async stdoutFile => {
			await this.runGit(["cat-file", "blob", id], { env: privateObjectEnvironment(git), stdoutFile, stdoutLimit: size });
		});
	}

	async streamBlob(id: ManifestId, rootPath: string, entry: RestorePath) {
		if (!SnapshotStore.streamCandidate(this, entry.size) || entry.kind !== "file" || !entry.blobId) return;
		const path = await this.findManifestPath(id);
		const manifest = await this.loadManifestFromPath(id, path);
		const root = manifest.roots.find((r) => r.relativeRoot === rootPath);
		if (root?.state !== "active" || !root.treeId) throw new SnapshotStoreError("object_missing", "大文件根树缺失");
		const git = this.rootGitDirectory(dirname(dirname(path)), root);
		await this.assertNoAlternates(git);
		const history = this.historyFor(id, manifest);
		if (history) {
			const member = history.member({ rootPath, relativePath: entry.relativePath, blobId: entry.blobId });
			if (member.mode !== entry.mode || member.size !== entry.size || root.treeId !== entry.rootHash) {
				throw new SnapshotStoreError("object_missing", "大文件与历史版本不符");
			}
			const copy = await history.stream(member).catch(legacyFallback);
			if (copy) return copy;
			const source = await this.stageGitBlob(git, entry.blobId, entry.size);
			try { await history.saveStream(member, source).catch(legacyFallback); }
			catch (error) { await source.close(); throw error; }
			return source;
		}
		const items = await this.versionEntries(git, root, [relativeSafePath("/", entry.relativePath)]);
		if (!items.some((v) => v.relativePath === entry.relativePath && v.objectId === entry.blobId && v.size === entry.size &&
			v.mode === entry.mode)) throw new SnapshotStoreError("object_missing", "大文件不属于指定清单路径");
		return this.stageGitBlob(git, entry.blobId, entry.size);
	}

	static async readBlobs(
		store: Pick<SnapshotStore, "readBlob">,
		id: ManifestId,
		requests: readonly SnapshotBlobRequest[],
	): Promise<readonly Uint8Array[]> {
		if (requests.length === 0) return [];
		if (store instanceof SnapshotStore && SnapshotStore.supportsValidatedBlobBatch(store)) {
			return store.readBlobsValidated(id, requests);
		}
		const result: Uint8Array[] = [];
		for (const request of requests) {
			result.push(await store.readBlob(
				id,
				request.rootPath,
				request.blobId,
				request.relativePath,
			));
		}
		return result;
	}

	async hashWorkspaceFiles(workspaceRoot: string, relativePaths: readonly string[]): Promise<readonly string[]> {
		if (relativePaths.length === 0) return [];
		const paths = relativePaths.map((path) => {
			relativeSafePath(workspaceRoot, path);
			if (path.split("/").some((part) => part.toLowerCase() === ".git")) {
				throw new SnapshotStoreError("object_missing", "不能 hash Git metadata");
			}
			return path;
		});
		const batches = workspaceHashPathBatches(paths);
		const hashed = await mapConcurrentOrdered(batches, HASH_BATCH_CONCURRENCY, async (batch) => {
			const output = await this.runGit(["hash-object", "--no-filters", "--", ...batch], {
				cwd: workspaceRoot,
				env: sourceGitEnvironment(),
			});
			return parseObjectIdLines(output, batch.length);
		});
		return hashed.flat();
	}

	async durableCacheDirectory(): Promise<string> {
		const directory = join(this.storeRoot, "durable-cache");
		await mkdir(directory, { recursive: true });
		return directory;
	}

	async capture(
		topology: RootTopology,
		scope?: readonly string[],
		options: CaptureOptions = {},
	): Promise<SnapshotManifest> {
		this.home?.assertScope(scope);
		const diagnostic = createCaptureDiagnostic("full", topology.roots.length, topology.directoriesVisited ?? 0);
		let reported = false;
		try {
			await this.assertPrivateStore(topology.workspaceIdentity);
			const lockIdentity = `snapshot-store:${await prospectiveCanonicalPath(this.storesRoot)}`;
			return await this.lock.withLock(lockIdentity, () => this.captureLocked(topology, scope, options, diagnostic));
		} catch (error) {
			reported = true;
			publishCaptureDiagnostic(options.onDiagnostics, diagnostic, error);
			throw error;
		} finally {
			if (!reported) publishCaptureDiagnostic(options.onDiagnostics, diagnostic);
		}
	}

	protected createObservationStore(directory: string): SnapshotStore {
		return new SnapshotStore({
			storeRoot: directory, discovery: this.discovery, git: this.git, compactMinLooseObjects: 0,
			ignoredPaths: this.ignoredPaths, home: this.home,
		});
	}

	protected async observationFor(id: ManifestId): Promise<SnapshotStore | undefined> {
		const scratch = (await this.observation)?.store;
		return scratch?.manifestLocations.has(id) ? scratch : undefined;
	}

	/** 同轮的局部、扩展和完整观察共用临时库，不让候选文件或中间版本进入正式历史。 */
	async observe(topology: RootTopology, scope: readonly string[] | undefined, options: CaptureOptions, baseline?: SnapshotManifest) {
		this.home?.assertScope(scope);
		const pending = this.observation ??= (async () => {
			const base = await realpath(tmpdir());
			const internal = isWithin(topology.workspaceIdentity, base);
			if (internal) await this.assertPrivateStore(topology.workspaceIdentity);
			const directory = await mkdtemp(join(internal ? this.storeRoot : base, "pi-undo-observe-"));
			return { store: this.createObservationStore(directory), directory };
		})();
		// 创建失败不能把拒绝的 Promise 留给整轮。已建库的读取失败则必须保留先前的写前凭据。
		const { store: scratch } = await pending.catch(error => {
			if (this.observation === pending) this.observation = undefined;
			throw error;
		});
		const capture = { ...options, recordScope: true, persistLeafCache: false, deferMaintenance: true };
		return baseline && scratch.manifestLocations.has(baseline.manifestId)
			? scratch.captureBaseline(topology, baseline, scope, capture) : scratch.capture(topology, scope, capture);
	}

	async isObservation(id: ManifestId) {
		return (await this.observationFor(id)) !== undefined;
	}

	async discardObservations() {
		const pending = this.observation;
		this.observation = undefined;
		const scratch = await pending;
		if (scratch && !operationHasUnconfirmedExit()) await rm(scratch.directory, { recursive: true, force: true });
	}

	/** 只发布真正归属本轮或仍在等待确认的文件。绝不从结算时的工作区重建旧版本。 */
	async persistObservation(snapshot: SnapshotManifest, scope: string[], options: {
		base?: SnapshotManifest; reuse?: ManifestId; allowDeferred?: boolean; captureStats?: CaptureStats;
	} = {}) {
		const scratch = await this.observationFor(snapshot.manifestId);
		if (!scratch) return snapshot;
		const source = await scratch.loadManifest(snapshot.manifestId, { immutable: true });
		const paths = captureExclusions(source.workspaceIdentity, scope);
		// 未观察的路径不能当成已证明不存在，否则撤销可能误删原文件。
		if (!coversPaths(source, paths)) throw new Error("发布路径超出临时快照范围");
		return this.withCaptureStoreLock(source.workspaceIdentity, async () => {
			// 私有根可能经由系统别名（如 macOS 的 /var）访问，根内目录仍须逐层拒绝重定向。
			const stores = join(await realpath(this.storeRoot), "stores");
			await checkDirectory(stores);
			const directory = join(stores, basename(this.storeDirectory(source)));
			let selected = 0;
			const versions = new Map<string, CapturedTreeEntry[]>();
			const projections = new Map<string, { git: string; from: string; tree: Projection }>();
			const files = new Map<string, CapturedTreeEntry & { root: string }>();
			const roots: SnapshotRoot[] = [];
			for (const root of source.roots) {
				checkOperation();
				// 每个叶子只属于最深的根。空根也保留身份和空树，不能把子仓库的文件写到父库。
				const local = [...ownedArtifactExclusions(source.roots, root.relativeRoot, paths)];
				selected += local.length;
				const coverage = rootCoverageFromInclusions(local.length ? local : null);
				const proof = ignoredPresentProof(coverage, []);
				if (root.state !== "active") {
					if (root.state !== "uninitialized" || local.length) throw new Error("临时快照根不可用");
					roots.push({ ...root, coverage, ...proof });
					continue;
				}
				const from = scratch.rootGitDirectory(scratch.storeDirectory(source), root);
				let entries: CapturedTreeEntry[] = [];
				if (local.length) {
					await scratch.assertNoAlternates(from);
					entries = await scratch.readTreeEntries(from, root.treeId!);
					if (root.objectClosure !== treeObjectClosure(root.treeId!, entries)) throw new Error("临时快照根树已变化");
				}
				const tree = projectTree(entries, local);
				if (!tree || local.some(p => sortedPathOverlaps(root.ignoredPresentPaths, p))) throw new Error("文件范围与临时快照不相容");
				const git = this.rootGitDirectory(directory, root);
				await this.ensurePrivateRepository(git);
				await this.assertNoAlternates(git);
				projections.set(root.relativeRoot, { git, from, tree });
				versions.set(root.relativeRoot, tree.leaves);
				for (const entry of tree.leaves) files.set(workspacePath(root.relativeRoot, entry.relativePath), { ...entry, root: root.relativeRoot });
				const objectClosure = treeObjectClosure(tree.treeId, tree.leaves);
				roots.push({ ...root, coverage, ...proof, treeId: tree.treeId, objectClosure });
			}
			if (selected !== paths.length) throw new Error("临时快照范围包含根目录");
			const content = { schemaVersion: source.schemaVersion, workspaceIdentity: source.workspaceIdentity,
				topologyFingerprint: source.topologyFingerprint, createdAt: source.createdAt, roots,
				coverage: captureCoverage(source.workspaceIdentity, paths), ...(paths.length && { scopePaths: paths }) };
			const manifest = assertManifest({ ...content, manifestId: checksum(canonicalJson(content)) });
			// 只复用范围、根、模式和对象闭包都相同的上轮结果。到达链长上限后重新锚定。
			if (options.reuse && options.reuse !== manifest.manifestId) {
				const prior = await this.loadManifest(options.reuse, { immutable: true }).catch(error => { rethrowOperationFailure(error); });
				if (prior && this.hasFileIndex(prior) && !this.isDeferred(prior) &&
					(this.operations.get(prior)?.depth ?? 0) < MAX_DEPTH && sameWorkspaceSnapshot(prior, manifest)) {
					await this.assertComplete(prior.manifestId);
					await this.touchStore(directory);
					return prior;
				}
			}
			const base = options.base;
			const left = base && this.indexedImages(base);
			const log = base && left && base.workspaceIdentity === manifest.workspaceIdentity &&
				base.topologyFingerprint === manifest.topologyFingerprint && base.coverage === manifest.coverage
				? await encodeOperations(base.manifestId, manifest, left, files, (path, image, after) => {
					const { root, relativePath } = files.get(path)!;
					return after ? scratch.readBlob(source.manifestId, root, image.objectId, relativePath)
						: this.readBlob(base.manifestId, root, image.objectId, relativePath);
				}, (this.operations.get(base)?.depth ?? 0) + 1, path => this.needsReplay(base, path), options.allowDeferred) : undefined;
			const virtual = new Set(log?.steps.filter(s => needsReplay(s) || s.deferred).map(s => s.path));
			for (const [root, { git, from, tree }] of projections) {
				const objects = join(git, "objects");
				const physical = tree.leaves.filter(e => !virtual.has(workspacePath(root, e.relativePath)));
				await transferBlobs(join(from, "objects"), objects, physical.map(e => e.objectId));
				if (!log) {
					await publishTrees(objects, tree);
					const actual = await this.readTreeEntries(git, tree.treeId);
					if (treeObjectClosure(tree.treeId, actual) !== treeObjectClosure(tree.treeId, tree.leaves)) throw new Error("路径投影根树不一致");
					await this.checkStoredObjects(git, tree.treeId, actual);
				} else if (physical.length) await this.checkStoredObjects(git, null, physical);
				for (const entry of physical) {
					if (entry.size >= IDLE_MIN_BYTES) this.dedup.remember(relative(stores, objects), entry.objectId);
				}
			}
			const path = join(directory, "manifests", manifest.manifestId + MANIFEST_SUFFIX);
			await this.commitManifest(directory, options, undefined, { path, bytes: log?.bytes ?? encodeFileVersions(manifest, versions) });
			return this.loadPublishedManifest(manifest.manifestId, path);
		});
	}

	protected loadPublishedManifest(id: ManifestId, path: string) {
		this.manifestLocations.set(id, path);
		return this.loadManifest(id, { immutable: true });
	}

	/** 回执投影只包含已逐项复核的普通文件，禁止保留范围外的旧叶子或把它们标成缺失。 */
	protected static receiptScope(baseline: SnapshotManifest, images: ReadonlyMap<string, SnapshotImage>) {
		const paths = captureExclusions(baseline.workspaceIdentity, [...images.keys()]);
		if ([...images.values()].some(image => !image || !("bytes" in image)) || baseline.roots.some(root =>
			root.state !== "active" || paths.includes(root.relativeRoot) || root.ignoredPresentPaths.some(path =>
				sortedPathOverlaps(paths, workspacePath(root.relativeRoot, path))))) throw new Error("回执范围与原快照不相容");
		return paths;
	}

	/** 默认保留基线的其他文件；仅凭回执生成写后快照时，必须同时收窄树和清单的覆盖范围。 */
	async patchFileImages(topology: RootTopology, baseline: SnapshotManifest,
		images: ReadonlyMap<string, SnapshotImage>, mode?: "receipts"): Promise<SnapshotManifest> {
		if (images.size === 0) return baseline;
		if (this.ignoredPaths.length) this.assertOutsideIgnoredPaths([...images.keys()]);
		SnapshotStore.validateManifest(this, baseline);
		const scratch = await this.observationFor(baseline.manifestId);
		// 扩展范围时，首个版本的 blob 已在同一临时库中；合成树仍须核验所有引用。
		if (scratch) return scratch.patchFileImages(topology, baseline, images, mode);
		if (!coversPaths(baseline, images.keys()) || baseline.workspaceIdentity !== topology.workspaceIdentity ||
			baseline.topologyFingerprint !== topology.fingerprint) throw new Error("写入凭据超出快照范围");
		return this.withCaptureStoreLock(topology.workspaceIdentity, async () => {
			const checked = await this.loadManifest(baseline.manifestId, { immutable: true });
			const paths = mode === "receipts" ? SnapshotStore.receiptScope(checked, images) : undefined;
			const targets = paths ?? captureExclusions(topology.workspaceIdentity, [...images.keys()]);
			const directory = this.storeDirectory(topology);
			const temp = await mkdtemp(join(directory, "transactions", "proof-"));
			try {
				const roots = await mapConcurrentOrdered(checked.roots, ROOT_CAPTURE_CONCURRENCY, async (root) => {
					const patches = ownedArtifactExclusions(topology.roots, root.relativeRoot, targets);
					if (!paths && patches.size === 0 && (!this.isOperation(checked) || !root.treeId)) return root;
					if (root.treeId === null) throw new Error("不能修正未初始化的根");
					const git = this.rootGitDirectory(directory, root);
					await this.assertNoAlternates(git);
					const env = privateGitEnvironment(git, temp, join(temp, rootStoreId(root) + ".index"));
					const entries = new Map((paths ? [] : await this.versionEntries(git, root)).map((e) => [e.relativePath, e]));
					// 合成目标是独立的事务快照，未被覆盖的增量也必须有可读的实体对象。
					for (const [path, entry] of entries) {
						if (patches.has(path) || !this.needsReplay(checked, workspacePath(root.relativeRoot, path))) continue;
						const stdin = await this.readBlob(checked.manifestId, root.relativeRoot, entry.objectId, path);
						const id = await this.runGit(["hash-object", "-w", "--stdin"], { cwd: temp, env, stdin });
						if (id.trim() !== entry.objectId) throw new Error("合成目标增量写入不一致");
					}
					for (const path of patches) {
						const image = images.get(root.relativeRoot === "." ? path : root.relativeRoot + "/" + path);
						if (image === undefined) throw new Error("缺少文件写入凭据");
						if (image === null) { entries.delete(path); continue; }
						if ("blobId" in image) {
							if (!isObjectId(image.blobId)) throw new Error("引用的文件对象 ID 无效");
							entries.set(path, { relativePath: path, mode: image.mode, size: image.size, objectId: image.blobId });
							continue;
						}
						const objectId = (await this.runGit(["hash-object", "-w", "--stdin"], { cwd: temp, env, stdin: image.bytes })).trim();
						if (!isObjectId(objectId)) throw new Error("写入凭据 blob ID 无效");
						entries.set(path, { relativePath: path, mode: image.mode, size: image.bytes.length, objectId });
					}
					const leaves = [...entries.values()].sort((a, b) => comparePaths(a.relativePath, b.relativePath));
					const { treeId } = await this.writeSnapshotTree(temp, env, false, leaves, new Map(leaves.map((e) => [e.relativePath, e.objectId])));
					const actual = await this.readTreeEntries(git, treeId);
					const objectClosure = treeObjectClosure(treeId, leaves);
					if (treeObjectClosure(treeId, actual) !== objectClosure) throw new Error("私有写入凭据树不匹配");
					await this.checkStoredObjects(git, treeId, actual);
					const coverage = paths
						? rootCaptureCoverage(root.relativeRoot, paths, topology.roots, this.ignoredExclusions(topology.workspaceIdentity))
						: root.coverage;
					return { ...root, treeId, objectClosure, coverage, ...(paths && ignoredPresentProof(coverage, [])) };
				});
				const coverage = paths ? captureCoverage(checked.workspaceIdentity, paths) : checked.coverage;
				return await this.publishManifest(topology, roots, coverage, undefined, true, paths ?? checked.scopePaths);
			} finally { await rm(temp, { recursive: true, force: true }); }
		});
	}

	/** 调用方提供覆盖整个捕获窗口的变更证明；该证明不能跨 helper 实例或退化事件使用。 */
	async captureIncremental(
		topology: RootTopology, baseline: SnapshotManifest, scope: readonly string[],
		verifyChanges: () => Promise<void>, options: CaptureOptions = {},
	): Promise<SnapshotManifest> {
		SnapshotStore.validateManifest(this, baseline);
		if (this.home || baseline.coverage !== COMPLETE_COVERAGE || baseline.workspaceIdentity !== topology.workspaceIdentity ||
			baseline.topologyFingerprint !== topology.fingerprint || scope.length === 0 ||
			scope.some((path) => relativeSafePath(topology.workspaceIdentity, path) === "." ||
				path.split("/").some((part) => part.toLowerCase() === ".git"))) {
			throw new SnapshotStoreError("capture_failed", "增量捕获缺少完整且相容的基线或精确范围");
		}
		await this.assertPrivateStore(topology.workspaceIdentity);
		const lockIdentity = `snapshot-store:${await prospectiveCanonicalPath(this.storesRoot)}`;
		const diagnostic = createCaptureDiagnostic("incremental", topology.roots.length, topology.directoriesVisited ?? 0);
		try {
			return await this.lock.withLock(lockIdentity, async () => {
				// 重新读取内容寻址清单，不能让内存对象掩盖持久化文件损坏。
				const checked = await this.loadManifest(baseline.manifestId, { immutable: true });
				await verifyChanges();
				return this.captureLocked(topology, scope, options, diagnostic, { baseline: checked, verifyChanges });
			});
		} finally {
			publishCaptureDiagnostic(options.onDiagnostics, diagnostic);
		}
	}

	/** 与捕获使用同一 store 锁；调用方还须协调工作区恢复及取消。 */
	async maintain(topology: RootTopology, canSweep?: () => Promise<boolean>): Promise<void> {
		await this.assertPrivateStore(topology.workspaceIdentity);
		const stores = await prospectiveCanonicalPath(this.storesRoot);
		await this.lock.withLock("snapshot-store:" + stores, async () => {
			checkOperation();
			await this.persistLeafCache(this.storeDirectory(topology));
			checkOperation();
			await this.compactor.compact(this.storeDirectory(topology));
			if ((!this.dedup.hasPending && this.clock() < this.nextTemporarySweep) || !canSweep || !await canSweep()) return;
			if (join(await realpath(this.storeRoot), "stores") !== stores) throw new Error("快照根目录已重定向");
			if (this.dedup.hasPending) await this.dedup.flush(stores, basename(this.storeDirectory(topology)));
			if (this.clock() < this.nextTemporarySweep) return;
			const sweep = new StorageSweep();
			await this.markTemporary(topology, stores, sweep);
			await sweep.finish(true);
			this.nextTemporarySweep = this.clock() + 60 * 60 * 1_000;
		});
	}

	/** 没有清单时只能按实际发现的工作区和根身份定位临时文件，不能推断整个库都可丢弃。 */
	protected async markTemporary(topology: RootTopology, stores: string, sweep: StorageSweep) {
		const directory = join(stores, basename(this.storeDirectory(topology)));
		const files = await directoryNames(directory).catch((e) => { if (!hasErrorCode(e, "ENOENT")) throw e; });
		if (!files?.includes("roots")) return;
		if (files.includes("pins") && (await directoryNames(join(directory, "pins"))).length &&
			(!files.includes("manifests") || !(await directoryNames(join(directory, "manifests"))).length)) return;
		for (const root of topology.roots) {
			checkOperation();
			if (root.state !== "active") continue;
			const git = this.rootGitDirectory(directory, root);
			const objects = join(git, "objects");
			const present = await lstat(objects).catch((e) => { if (!hasErrorCode(e, "ENOENT")) throw e; });
			if (!present) continue;
			await this.assertNoAlternates(git);
			await sweep.gitObjects(objects, this.clock());
		}
	}

	private async captureLocked(
		topology: RootTopology,
		scope: readonly string[] | undefined,
		options: CaptureOptions,
		diagnostic?: MutableCaptureDiagnostic,
		incremental?: { readonly baseline: SnapshotManifest; readonly verifyChanges: () => Promise<void> },
	): Promise<SnapshotManifest> {
		let transactionDirectory: string | undefined;
		try {
			if (topology.fingerprint !== topologyFingerprint(topology.workspaceIdentity, topology.roots)) {
				throw new SnapshotStoreError("capture_failed", "topology fingerprint 与 roots 不匹配", { retryable: false });
			}
			const coverage = incremental === undefined ? captureCoverage(topology.workspaceIdentity, scope) : COMPLETE_COVERAGE;
			const artifactExclusions = captureExclusions(topology.workspaceIdentity, options.excludePaths);
			if (options.topologyAlreadyValidated !== true) {
				await this.assertTopology(topology, "捕获前 topology 已变化", "safety-snapshot");
			}
			const brokenRoots = brokenRootPaths(topology);
			if (brokenRoots.length > 0) {
				throw new SnapshotStoreError("capture_failed", `broken root 不能静默进入快照: ${brokenRoots.join(", ")}`, { retryable: false });
			}

			const storeDirectory = this.storeDirectory(topology);
			// 新进程首次 capture 时从磁盘加载叶子指纹缓存，避免全量重新 hash。
			if (scope?.length !== 0) await this.loadPersistedLeafCache(storeDirectory);
			const transactionsRoot = join(storeDirectory, "transactions");
			await mkdir(transactionsRoot, { recursive: true });
			transactionDirectory = await mkdtemp(join(transactionsRoot, "capture-"));
			const activeTransactionDirectory = transactionDirectory;
			let template: Promise<string> | undefined;
			const getTemplate = () => template ??= createPrivateTemplate(activeTransactionDirectory);

			// 每个 root 使用独立私有 ODB、index 与 worktree；结果保持输入顺序，缓存仍在整个 capture
			// 持久化成功后统一发布，因此可并行缩短 nested-repository workspace 的关键路径。
			const capturedRoots = await mapConcurrentOrdered(
				topology.roots,
				ROOT_CAPTURE_CONCURRENCY,
				async (root): Promise<{ readonly root: SnapshotRoot; readonly cacheUpdate?: VisibleLeafCacheUpdate }> => {
					if (root.state !== "active") {
						const coverage = incremental === undefined
							? rootCaptureCoverage(root.relativeRoot, scope, undefined, this.ignoredExclusions(topology.workspaceIdentity))
							: COMPLETE_COVERAGE;
						return {
							root: snapshotRoot(root, {
								treeId: null,
								coverage,
								...ignoredPresentProof(coverage, []),
								objectClosure: inactiveRootClosure(root),
							}),
						};
					}
					const captured = incremental === undefined
						? await this.captureRoot(topology, root, activeTransactionDirectory, scope, artifactExclusions, getTemplate, diagnostic)
						: await this.captureIncrementalRoot(topology, root, activeTransactionDirectory, scope!, artifactExclusions,
							incremental.baseline.roots.find((candidate) => candidate.relativeRoot === root.relativeRoot)!, diagnostic);
					return {
						root: snapshotRoot(root, captured),
						cacheUpdate: captured.cacheUpdate,
					};
				},
			);
			const roots = capturedRoots.map((captured) => captured.root);

			if (options.skipPostTopologyCheck !== true) {
				await this.assertTopology(topology, "捕获期间 topology 已变化", "safety-snapshot");
			}
			await incremental?.verifyChanges();
			// 所有根均已收齐并完成最后的现场核验；随后的发布、缓存和清理只访问私有目录。
			checkOperation();
			options.onWorkspaceObserved?.();
			// 基线探测失效和异步增量结算都要求独立的发布结果，不能把旧 ID 当成新证明。
			const manifest = await this.publishManifest(topology, roots, coverage, undefined, diagnostic?.strategy === "full",
				options.recordScope && !incremental ? scope : undefined, options.onWorkspaceObserved ? options : undefined);
			for (const { root, cacheUpdate } of capturedRoots) {
				if (cacheUpdate !== undefined) this.rememberVisibleLeaves(cacheUpdate, root.treeId);
			}
			// 指纹缓存落盘：让下一个进程（新会话）的首次 capture 跳过全量内容 hash。
			if (options.persistLeafCache !== false && options.deferMaintenance !== true) await this.persistLeafCache(storeDirectory);
			return manifest;
		} catch (error) {
			if (error instanceof SnapshotStoreError) {
				throw error;
			}
			throw new SnapshotStoreError("capture_failed", errorMessage(error), { cause: error });
		} finally {
			if (transactionDirectory !== undefined) {
				await rm(transactionDirectory, { recursive: true, force: true }).catch(() => {});
			}
		}
	}

	/**
	 * 复核 warm-up 生成的 baseline；只有 topology、可见路径、文件 metadata 和 ignored proof
	 * 都能由现有证据证明未变化时，才跳过完整 capture。
	 */
	async captureBaseline(
		topology: RootTopology,
		baseline: SnapshotManifest,
		scope?: readonly string[],
		options: CaptureOptions = {},
	): Promise<SnapshotManifest> {
		this.home?.assertScope(scope);
		const diagnostic = createCaptureDiagnostic("baseline-check", topology.roots.length, topology.directoriesVisited ?? 0);
		let reported = false;
		try {
			await this.assertPrivateStore(topology.workspaceIdentity);
			const lockIdentity = `snapshot-store:${await prospectiveCanonicalPath(this.storesRoot)}`;
			return await this.lock.withLock(lockIdentity, () => this.captureBaselineLocked(topology, baseline, scope, options, diagnostic));
		} catch (error) {
			reported = true;
			publishCaptureDiagnostic(options.onDiagnostics, diagnostic, error);
			throw error;
		} finally {
			if (!reported) publishCaptureDiagnostic(options.onDiagnostics, diagnostic);
		}
	}

	private async captureBaselineLocked(
		topology: RootTopology,
		baseline: SnapshotManifest,
		scope: readonly string[] | undefined,
		options: CaptureOptions,
		diagnostic?: MutableCaptureDiagnostic,
	): Promise<SnapshotManifest> {
		try {
			if (topology.fingerprint !== topologyFingerprint(topology.workspaceIdentity, topology.roots)) {
				throw new SnapshotStoreError("capture_failed", "topology fingerprint 与 roots 不匹配", { retryable: false });
			}
			if (options.topologyAlreadyValidated !== true) {
				await this.assertTopology(topology, "捕获前 topology 已变化", "safety-snapshot");
			}
			const brokenRoots = brokenRootPaths(topology);
			if (brokenRoots.length > 0) {
				throw new SnapshotStoreError("capture_failed", `broken root 不能静默进入 baseline 校验: ${brokenRoots.join(", ")}`, { retryable: false });
			}
			const baselineValidationStartedAt = performance.now();
			let baselineFresh = false;
			try {
				// skipBaselineProbe 只由调用方对“已确定失效”的 baseline 传入；此时探测必然失败，
				// 跳过它可以把一次完整 collectVisibleLeaves + ignored proof 从结算路径上省掉。
				if (options.skipBaselineProbe !== true) {
					baselineFresh = await this.isBaselineFresh(topology, baseline, scope, options, diagnostic);
				}
			} finally {
				publishCaptureTiming(options.onTiming, "settled.baselineValidation", baselineValidationStartedAt);
			}
			if (baselineFresh) {
				if (diagnostic !== undefined) diagnostic.strategy = "baseline-reused";
				if (options.skipPostTopologyCheck !== true) {
					await this.assertTopology(topology, "捕获期间 topology 已变化", "safety-snapshot");
				}
				checkOperation();
				options.onWorkspaceObserved?.();
				await this.commitManifest(this.storeDirectory(topology), options.onWorkspaceObserved ? options : undefined);
				return baseline;
			}
			// 已完成一次捕获前 topology 校验；完整回退仍保留捕获后的校验。
			if (diagnostic !== undefined) diagnostic.strategy = "baseline-fallback";
			const fullCaptureStartedAt = performance.now();
			let captured: SnapshotManifest;
			try {
				captured = await this.captureLocked(
					topology,
					scope,
					{ ...options, topologyAlreadyValidated: true, skipPostTopologyCheck: options.skipPostTopologyCheck },
					diagnostic,
				);
			} finally {
				publishCaptureTiming(options.onTiming, "settled.fullCapture", fullCaptureStartedAt);
			}
			// 完整捕获刚写入一批 loose object；结算路径已持有 store 与 workspace 锁，
			// 是唯一可以在不打断恢复读取的情况下做维护的窗口。维护时长单独报告。
			const compactStartedAt = performance.now();
			if (options.deferMaintenance !== true) await this.compactor.compact(this.storeDirectory(topology));
			publishCaptureTiming(options.onTiming, "settled.compact", compactStartedAt);
			return captured;
		} catch (error) {
			if (error instanceof SnapshotStoreError) {
				throw error;
			}
			throw new SnapshotStoreError("capture_failed", errorMessage(error), { cause: error });
		}
	}

	private async isBaselineFresh(
		topology: RootTopology,
		baseline: SnapshotManifest,
		scope: readonly string[] | undefined,
		options: CaptureOptions,
		diagnostic?: MutableCaptureDiagnostic,
	): Promise<boolean> {
		const knownCapture = this.validatedManifests.has(baseline);
		if (!knownCapture) {
			try {
				assertManifest(baseline);
			} catch {
				return false;
			}
		}
		const artifactExclusions = captureExclusions(topology.workspaceIdentity, options.excludePaths);
		const persistentExclusions = this.ignoredExclusions(topology.workspaceIdentity);
		if (
			baseline.workspaceIdentity !== topology.workspaceIdentity ||
			baseline.topologyFingerprint !== topology.fingerprint ||
			baseline.coverage !== captureCoverage(topology.workspaceIdentity, scope) ||
			baseline.roots.length !== topology.roots.length
		) {
			return false;
		}

		const storeDirectory = this.storeDirectory(topology);
		await this.loadPersistedLeafCache(storeDirectory);
		const transactionsRoot = join(storeDirectory, "transactions");
		await mkdir(transactionsRoot, { recursive: true });
		const transactionDirectory = await mkdtemp(join(transactionsRoot, "baseline-"));
		try {
			const baselineRoots = new Map(baseline.roots.map((root) => [root.relativeRoot, root]));
			const verifyRoot = async (root: DiscoveryRoot): Promise<boolean> => {
				const baselineRoot = baselineRoots.get(root.relativeRoot);
				if (
					baselineRoot === undefined ||
					baselineRoot.parentRoot !== root.parentRoot ||
					baselineRoot.state !== root.state ||
					baselineRoot.sourceIdentity !== root.sourceIdentity ||
					baselineRoot.privateRepositoryId !== root.privateRepositoryId ||
					(baselineRoot.gitlinkOid ?? null) !== (root.gitlinkOid ?? null) ||
					baselineRoot.coverage !== rootCaptureCoverage(root.relativeRoot, scope, topology.roots, persistentExclusions) ||
					!isGitIgnorePolicy(baselineRoot.ignorePolicy)
				) {
					return false;
				}
				if (root.state !== "active") {
					if (
						baselineRoot.treeId !== null ||
						baselineRoot.ignoredPresentPaths.length > 0 ||
						baselineRoot.objectClosure !== inactiveRootClosure(root)
					) {
						return false;
					}
					return true;
				}

				const treeId = baselineRoot.treeId;
				if (treeId === null) return false;
				const gitDirectory = this.rootGitDirectory(storeDirectory, root);
				await this.ensurePrivateRepository(gitDirectory);
				await this.assertNoAlternates(gitDirectory);
				const absoluteRoot = workspaceRootPath(topology.workspaceIdentity, root.relativeRoot);
				const indexPath = join(transactionDirectory, `${rootStoreId(root)}.index`);
				const environment = privateGitEnvironment(gitDirectory, absoluteRoot, indexPath);
				// Git 根的工作区查询读取源 index；对象检查和 hash-object 也不需要创建私有 index。
				if (!root.gitBacked) await this.runGit(["read-tree", "--empty"], { cwd: absoluteRoot, env: environment });
				await this.validateIgnoreQuery(absoluteRoot, environment, root.gitBacked);

				const requestedInclusions = rootScopePathspecs(root.relativeRoot, scope);
				const exclusions = rootExclusions(topology, root.relativeRoot, persistentExclusions);
				const exactExclusions = ownedArtifactExclusions(topology.roots, root.relativeRoot, artifactExclusions);
				const inclusions = ownedRootInclusions(requestedInclusions, exclusions);
				const entries = await this.readTreeEntries(gitDirectory, treeId);

				const leaves = await this.collectVisibleLeaves(
					absoluteRoot,
					environment,
					root.gitBacked,
					inclusions,
					exclusions,
					exactExclusions,
					transactionDirectory,
				);
				if (diagnostic !== undefined) {
					diagnostic.visibleFilesInspected += leaves.length;
					diagnostic.baselineProbeFiles += leaves.length;
				}
				if (!samePathList(
					leaves.map((leaf) => leaf.relativePath).sort(comparePaths),
					entries.map((entry) => entry.relativePath).sort(comparePaths),
				)) {
					return false;
				}
				const cache = this.visibleLeafCache.get(gitDirectory);
				if (cache === undefined) return false;
				const expectedObjectIds = new Map(entries.map((entry) => [entry.relativePath, entry.objectId]));
				const proof = this.overflowLeafProofs.get(cache);
				if (proof?.treeId === treeId && leafProofDigest(leaves, expectedObjectIds) === proof.digest) {
					if (diagnostic !== undefined) diagnostic.cacheHits += leaves.length;
				} else {
					for (const leaf of leaves) {
						const cached = cache.get(leaf.relativePath);
						if (!leaf.cacheable || cached?.cacheable !== true || cached.kind !== leaf.kind ||
							cached.mode !== leaf.mode || cached.fingerprint !== leaf.fingerprint ||
							cached.objectId !== expectedObjectIds.get(leaf.relativePath) ||
							cached.verifiedAtNs <= cached.changedAtNs + RACY_CLEAN_WINDOW_NS) return false;
						if (diagnostic !== undefined) diagnostic.cacheHits += 1;
					}
				}

				// 可见文件失配时已退出；命中时，私有对象库与工作区忽略证明独立读取。
				if (baselineRoot.objectClosure !== treeObjectClosure(treeId, entries)) return false;
				let partitionChanged = false;
				const [, ignoredPresentPaths] = await allCompleted([
					this.checkStoredObjects(gitDirectory, treeId, entries),
					this.captureIgnoredPresentPaths(absoluteRoot, environment, root.gitBacked, inclusions,
						exclusions, exactExclusions, transactionDirectory, root.relativeRoot === "." ? topology.directoriesVisited : 0,
						() => { partitionChanged = true; }),
				] as const);
				if (diagnostic !== undefined) diagnostic.ignoredFiles += ignoredPresentPaths.length;
				// 忽略集合碰巧未变也不能复用早于分区失效的可见普查：期间可能新增了可见文件。
				if (partitionChanged || gitIgnorePolicy(ignoredPresentPaths) !== baselineRoot.ignorePolicy ||
					!samePathList(ignoredPresentPaths, baselineRoot.ignoredPresentPaths)) return false;
				// 自建清单的路径与 closure 均不可变，和刚取得的路径逐项相等就不必再次哈希。
				if (!knownCapture && baselineRoot.ignoreClosure !== ignoredPresentClosure({
					coverage: baselineRoot.coverage,
					ignorePolicy: baselineRoot.ignorePolicy,
					ignoredPresentPaths,
				})) return false;
				// metadata 初检与最终复核之间若有变化，放弃 baseline，回退完整 capture。
				await this.assertVisibleLeavesUnchanged(
					absoluteRoot,
					leaves,
					transactionDirectory,
					expectedObjectIds,
					environment,
				);
				return true;
			};
			// 单根失配后不再启动新复核，已经开始的任务须退出才能删临时索引并完整回退。
			let fresh = true;
			await mapConcurrentOrdered(topology.roots, ROOT_CAPTURE_CONCURRENCY, async (root) => {
				if (!fresh) return;
				try { if (!await verifyRoot(root)) fresh = false; }
				catch (error) { rethrowOperationFailure(error); fresh = false; }
			});
			return fresh;
		} catch (error) {
			rethrowOperationFailure(error);
			// baseline 证据读取失败时不复用旧快照；完整 capture 会重新建立对象和缓存。
			return false;
		} finally {
			await rm(transactionDirectory, { recursive: true, force: true }).catch(() => {});
		}
	}

	async listVisibleLeafPaths(
		topology: RootTopology,
		options: VisibleLeafOptions = {},
	): Promise<readonly string[]> {
		this.home?.assertScope(options.includePaths);
		await this.assertPrivateStore(topology.workspaceIdentity);
		const lockIdentity = `snapshot-store:${await prospectiveCanonicalPath(this.storesRoot)}`;
		return this.lock.withLock(lockIdentity, () => this.listVisibleLeafPathsLocked(topology, options));
	}

	private async listVisibleLeafPathsLocked(
		topology: RootTopology,
		options: VisibleLeafOptions,
	): Promise<readonly string[]> {
		let transactionDirectory: string | undefined;
		try {
			if (topology.fingerprint !== topologyFingerprint(topology.workspaceIdentity, topology.roots)) {
				throw new SnapshotStoreError("capture_failed", "topology fingerprint 与 roots 不匹配", { retryable: false });
			}
			const artifactExclusions = captureExclusions(topology.workspaceIdentity, options.excludePaths);
			if (options.topologyAlreadyValidated !== true) {
				await this.assertTopology(topology, "可见路径枚举前 topology 已变化", "visible-paths-pre");
			}
			const brokenRoots = brokenRootPaths(topology);
			if (brokenRoots.length > 0) {
				throw new SnapshotStoreError("capture_failed", `broken root 不能静默进入可见路径枚举: ${brokenRoots.join(", ")}`, { retryable: false });
			}

			const storeDirectory = this.storeDirectory(topology);
			const transactionsRoot = join(storeDirectory, "transactions");
			await mkdir(transactionsRoot, { recursive: true });
			transactionDirectory = await mkdtemp(join(transactionsRoot, "visible-"));
			const includePaths = options.includePaths === undefined ? undefined : [...new Set(
				options.includePaths.map((path) => {
					const safe = relativeSafePath(topology.workspaceIdentity, path);
					if (safe.split("/").some((part) => part.toLowerCase() === ".git")) {
						throw new SnapshotStoreError("capture_failed", `可见路径 scope 不能包含 Git metadata：${path}`);
					}
					return safe;
				}),
			)].sort(comparePaths);
			const activeDirectory = transactionDirectory;
			const persistentExclusions = this.ignoredExclusions(topology.workspaceIdentity);
			const result = await mapConcurrentOrdered(topology.roots, ROOT_CAPTURE_CONCURRENCY, async (root) => {
				if (root.state !== "active") return [];
				const exclusions = rootExclusions(topology, root.relativeRoot, persistentExclusions);
				const inclusions = ownedRootInclusions(rootScopePathspecs(root.relativeRoot, includePaths), exclusions);
				if (inclusions === null) return [];
				const gitDirectory = this.rootGitDirectory(storeDirectory, root);
				await this.ensurePrivateRepository(gitDirectory);
				await this.assertNoAlternates(gitDirectory);
				const absoluteRoot = workspaceRootPath(topology.workspaceIdentity, root.relativeRoot);
				const indexPath = join(activeDirectory, `${rootStoreId(root)}.index`);
				const environment = privateGitEnvironment(gitDirectory, absoluteRoot, indexPath);
				// Git 根的可见性取自源 index；只有合成根的查询读取临时 index。
				if (!root.gitBacked) await this.runGit(["read-tree", "--empty"], { cwd: absoluteRoot, env: environment });
				await this.validateIgnoreQuery(absoluteRoot, environment, root.gitBacked);
				const exactExclusions = ownedArtifactExclusions(topology.roots, root.relativeRoot, artifactExclusions);
				const paths = await this.queryVisibleLeafPaths(
					absoluteRoot,
					environment,
					root.gitBacked,
					inclusions,
					exclusions,
					exactExclusions,
					true,
				);
				return paths.map((path) => workspaceRelativePath(root.relativeRoot, path));
			});
			if (options.skipPostTopologyCheck !== true) {
				await this.assertTopology(topology, "可见路径枚举期间 topology 已变化", "visible-paths-post");
			}
			return [...new Set(result.flat())].sort(comparePaths);
		} catch (error) {
			if (error instanceof SnapshotStoreError) throw error;
			throw new SnapshotStoreError("capture_failed", errorMessage(error), { cause: error });
		} finally {
			if (transactionDirectory !== undefined) {
				await rm(transactionDirectory, { recursive: true, force: true }).catch(() => {});
			}
		}
	}

	/** 只复用本实例验证并冻结的原件；外部清单即使 ID 相同或已冻结也要完整校验。 */
	static validateManifest(store: SnapshotStore, manifest: SnapshotManifest): void {
		if (!(store instanceof SnapshotStore) || !store.validatedManifests.has(manifest)) assertManifest(manifest);
	}

	async loadManifest(id: ManifestId, options: { readonly immutable?: boolean } = {}): Promise<SnapshotManifest> {
		return this.loadManifestFromPath(id, await this.findManifestPath(id), options.immutable === true);
	}

	/** 只读批量核验复用忽略证明，不长期持有展开的完整清单。 */
	protected async inspectManifest(id: ManifestId, cache: InspectionProofCache) {
		const path = await this.findManifestPath(id);
		const manifest = await this.loadManifestFromPath(id, path, false, { cache, proofs: new Set() });
		if (dirname(dirname(path)) !== this.storeDirectory(manifest) || manifest.roots.some(root => !isGitIgnorePolicy(root.ignorePolicy))) {
			throw new SnapshotStoreError("manifest_invalid", "清单不属于当前 Git 快照库");
		}
		return manifest;
	}

	protected validateStoredManifest(value: unknown): SnapshotManifest {
		return assertManifest(value);
	}

	private async loadManifestFromPath(id: ManifestId, manifestPath: string, immutable = true, inspection?: ObjectInspection, allowLink = true): Promise<SnapshotManifest> {
		try {
			const bytes = await readFile(manifestPath);
			const digest = checksum(bytes);
			const cached = this.validatedManifestDigests.get(id);
			const entry = cached?.digest === digest ? cached : { digest };
			// 即使有原件也必须重读磁盘字节。默认不分享对象，保留调用方可修改副本的语义。
			let manifest = immutable ? entry.immutable?.deref() : undefined;
			const directory = dirname(dirname(manifestPath));
			if (manifest && entry.stamps) await verifyProofStamps(directory, entry.stamps);
			if (manifest === undefined) {
				const decoded = await decodeManifest(directory, bytes, inspection?.cache);
				const { value, stamps } = decoded;
				const target = slimTarget(value, id);
				if (target) {
					if (!allowLink || !this.usesGitObjects) throw new Error("不支持的精简引用");
					const path = join(dirname(manifestPath), target + MANIFEST_SUFFIX);
					await regularFile(path);
					const resolved = await this.loadManifestFromPath(target, path, immutable, undefined, false);
					if (resolved.slimSourceId !== id) throw new Error("精简清单来源不匹配");
					return resolved;
				}
				manifest = entry === cached ? value as SnapshotManifest : this.validateStoredManifest(value);
				entry.stamps = stamps;
				if (manifest.manifestId !== id) {
					throw new SnapshotStoreError("manifest_invalid", "manifest 文件名与内容 ID 不一致");
				}
				if ("index" in decoded && decoded.index) {
					for (const [root, entries] of decoded.index) this.fileVersions.set(root, entries);
				}
				if ("operations" in decoded && decoded.operations) this.operations.set(manifest, decoded.operations);
				if (immutable) {
					freezeParsedJson(manifest);
					this.validatedManifests.add(manifest);
					entry.immutable = new WeakRef(manifest);
				}
			}
			this.rememberManifestDigest(id, entry);
			if (inspection) {
				if (entry.stamps) for (const stamp of entry.stamps) inspection.proofs.add(stamp.id);
				else if (bytes.length >= MIN_PROOF_BYTES) inspection.originals?.set(manifestPath, digest);
			}
			return manifest;
		} catch (error) {
			if (error instanceof SnapshotStoreError) {
				throw error;
			}
			rethrowOperationFailure(error);
			throw new SnapshotStoreError("manifest_invalid", "manifest 无法读取或校验", { cause: error });
		}
	}

	private rememberManifestDigest(id: ManifestId, entry: ValidatedManifestDigest): void {
		this.validatedManifestDigests.delete(id);
		this.validatedManifestDigests.set(id, entry);
		if (this.validatedManifestDigests.size > MANIFEST_DIGEST_CACHE_LIMIT) {
			const oldest = this.validatedManifestDigests.keys().next().value;
			if (oldest !== undefined) this.validatedManifestDigests.delete(oldest);
		}
	}

	hasFileIndex(manifest: SnapshotManifest) { return manifest.roots.every(r => r.state !== "active" || this.fileVersions.has(r)); }

	isOperation(manifest: SnapshotManifest) { return this.operations.has(manifest); }

	needsReplay(manifest: SnapshotManifest, path: string) { return needsReplay(this.operations.get(manifest)?.steps.get(path)); }

	isDeferred(manifest: SnapshotManifest) {
		const path = manifest.scopePaths?.[0];
		return !!path && this.operations.get(manifest)?.steps.get(path)?.deferred === true;
	}

	operationBaseId(manifest: SnapshotManifest) { return this.operations.get(manifest)?.base; }

	operationEntries(manifest: SnapshotManifest, root: SnapshotRoot): ReadonlyMap<string, CapturedTreeEntry> | undefined {
		return this.isOperation(manifest) ? this.fileVersions.get(root) : undefined;
	}

	private indexedImages(manifest: SnapshotManifest) {
		const files = new Map<string, Image>();
		for (const root of manifest.roots) {
			if (root.state !== "active") continue;
			const entries = this.fileVersions.get(root);
			if (!entries) return;
			for (const [path, entry] of entries) files.set(workspacePath(root.relativeRoot, path), entry);
		}
		return files;
	}

	private async operationBase(manifest: SnapshotManifest, log: Operations) {
		const base = await this.loadManifest(log.base, { immutable: true });
		const files = this.indexedImages(base);
		if (!files || this.isDeferred(base) || base.manifestId !== log.base || base.workspaceIdentity !== manifest.workspaceIdentity ||
			base.topologyFingerprint !== manifest.topologyFingerprint || base.coverage !== manifest.coverage ||
			(this.operations.get(base)?.depth ?? 0) + 1 !== log.depth) throw new Error("操作基线不匹配");
		for (const [path, step] of log.steps) {
			if (step.reuse && !this.needsReplay(base, path)) throw new Error("操作缺少可复用的增量");
			const a = files.get(path), b = step.before;
			if (a?.objectId !== b?.objectId || a?.mode !== b?.mode || a?.size !== b?.size) throw new Error("操作前文件版本不匹配");
		}
		return base;
	}

	private async replayStep(base: SnapshotManifest, root: string, path: string, step: Step, verifyDisk = false) {
		const chain = [step], key = workspacePath(root, path);
		// 每次回溯都核验深度严格递减，避免递归重读相同清单；只沿本路径依赖的补丁回溯。
		for (;;) {
			const log = this.operations.get(base), prior = log?.steps.get(key);
			if (!log || !prior || !needsReplay(prior)) break;
			chain.push(prior);
			base = await this.operationBase(base, log);
		}
		const before = chain.at(-1)!.before!;
		if (before.size > MAX_DELTA_FILE) throw new Error("操作基线超出预算");
		let bytes: Buffer;
		if (verifyDisk) {
			// 已验证基线的路径成员关系。事务前直接重读实体，不能让热缓存掩盖基线丢失。
			const git = this.rootGitDirectory(this.storeDirectory(base), base.roots.find(r => r.relativeRoot === root)!);
			await this.assertNoAlternates(git);
			bytes = Buffer.from(await this.runPrivateGitBytes(git, ["cat-file", "blob", before.objectId]));
		} else bytes = Buffer.from(await this.readBlob(base.manifestId, root, before.objectId, path));
		for (const item of chain.reverse()) {
			if (item.delta) bytes = replay(item.delta, item.before!, item.after!, bytes);
		}
		return bytes;
	}

	/** 不修改旧清单或会话绑定。只对单根普通文件树启用可验证的第二读取来源。 */
	async prepareHistoryRead(id: ManifestId) {
		if (!this.history || await this.isObservation(id)) return;
		const manifest = await this.loadManifest(id, { immutable: true });
		const root = manifest.roots[0];
		if (this.historyFor(id, manifest)) return true;
		if (manifest.roots.length !== 1 || root?.relativeRoot !== "." ||
			root.state !== "active" || !root.treeId || !isGitIgnorePolicy(root.ignorePolicy) || this.isDeferred(manifest)) return;
		try {
			const directory = this.storeDirectory(manifest);
			if (directory !== dirname(dirname(await this.findManifestPath(id)))) return;
			await this.assertPrivateStore(manifest.workspaceIdentity);
			const git = this.rootGitDirectory(directory, root);
			await this.assertNoAlternates(git);
			const history = await GitFileHistory.prepare(this.storeRoot, basename(directory), root, () => this.versionEntries(git, root));
			if (!history) return;
			this.history.set(id, history);
			while (this.history.size > 4) this.history.delete(this.history.keys().next().value!);
			return true;
		} catch (error) { legacyFallback(error); }
	}

	private historyFor(id: ManifestId, manifest: SnapshotManifest) {
		const history = this.history?.get(id);
		return history && history.closure === manifest.roots[0]?.objectClosure && !this.isDeferred(manifest) ? history : undefined;
	}

	private async verifyHistory(id: ManifestId, root: SnapshotRoot, entries: readonly CapturedTreeEntry[]) {
		for (const batch of blobReadBatches(entries)) {
			checkOperation();
			const first = batch[0]!;
			if (first.size >= LARGE_BLOB) {
				const blob = await this.streamBlob(id, ".", { ...first, blobId: first.objectId, kind: "file", rootHash: root.treeId! });
				if (!blob) return false;
				await blob.close();
			} else await this.readBlobsValidated(id, batch.map(e => ({ rootPath: ".", relativePath: e.relativePath, blobId: e.objectId })));
		}
		return true;
	}

	async assertComplete(id: ManifestId, scopePaths?: readonly string[]): Promise<void> {
		const manifestPath = await this.findManifestPath(id);
		const manifest = await this.loadManifest(id, { immutable: true });
		const storeDirectory = dirname(dirname(manifestPath));
		try {
			if (this.history && scopePaths?.length) {
				await this.prepareHistoryRead(id);
				const history = this.historyFor(id, manifest);
				if (history) {
					const root = manifest.roots[0]!;
					await this.assertNoAlternates(this.rootGitDirectory(storeDirectory, root));
					const scope = new Set(scopePaths.map(path => relativeSafePath("/", path)));
					if (await this.verifyHistory(id, root, history.entries.filter(e => treeScopeContains(scope, e.relativePath)))) return;
				}
			}
			const log = this.operations.get(manifest);
			const base = log && await this.operationBase(manifest, log);
			const checkRoot = async (root: SnapshotRoot) => {
				// loadManifest 已验证原始字节摘要及 manifest closure；这里只验证 scope 对应的 Git 对象闭包。
				if (
					!isGitIgnorePolicy(root.ignorePolicy) ||
					root.objectClosure === undefined
				) {
					throw new SnapshotStoreError("object_missing", "manifest root 元数据不受支持");
				}
				if (root.state !== "active" || root.treeId === null) {
					if (root.objectClosure !== inactiveRootClosure(root)) {
						throw new SnapshotStoreError("object_missing", "非活动 root 的对象闭包校验失败");
					}
					return;
				}
				const rootScope = rootRelativeScope(root.relativeRoot, scopePaths);
				if (rootScope !== undefined && rootScope.length === 0) return;
				const gitDirectory = this.rootGitDirectory(storeDirectory, root);
				await this.assertNoAlternates(gitDirectory);
				if (log && base) {
					const physical: CapturedTreeEntry[] = [];
					for (const entry of await this.versionEntries(gitDirectory, root, rootScope)) {
						const step = log.steps.get(workspacePath(root.relativeRoot, entry.relativePath))!;
						if (needsReplay(step)) await this.replayStep(base, root.relativeRoot, entry.relativePath, step, true);
						else physical.push(entry);
					}
					const blobs = await this.checkStoredObjects(gitDirectory, null, physical, scopePaths !== undefined);
					return blobs.length ? { gitDirectory, blobs } : undefined;
				}
				const entries = await this.readTreeEntries(gitDirectory, root.treeId, rootScope);
				const ignored = root.ignoredPresentPaths;
				const overlaps = entries.length < ignored.length && this.validatedManifests.has(manifest)
					? entries.some((entry) => sortedPathOverlaps(ignored, entry.relativePath))
					: pathSetsOverlap(ignored, entries.map((entry) => entry.relativePath));
				if (overlaps) {
					throw new SnapshotStoreError("object_missing", "ignored-present proof 与 root tree 冲突");
				}
				const blobs = await this.checkStoredObjects(gitDirectory, root.treeId, entries, scopePaths !== undefined);
				if (rootScope === undefined && root.objectClosure !== treeObjectClosure(root.treeId, entries)) {
					throw new SnapshotStoreError("object_missing", "root tree 对象闭包校验失败");
				}
				return blobs.length === 0 ? undefined : { gitDirectory, blobs };
			};
			// 只保留一批根的冷对象列表；元数据并行查，内容逐根读，不放大在途 blob 预算。
			for (let i = 0; i < manifest.roots.length; i += ROOT_CAPTURE_CONCURRENCY) {
				checkOperation();
				const coldReads = await allCompleted(manifest.roots.slice(i, i + ROOT_CAPTURE_CONCURRENCY).map(checkRoot));
				for (const read of coldReads) {
					if (read === undefined) continue;
					await this.assertNoAlternates(read.gitDirectory);
					await this.readBlobBatches(read.gitDirectory, read.blobs);
				}
			}
		} catch (error) {
			if (error instanceof SnapshotStoreError) {
				throw error;
			}
			rethrowOperationFailure(error);
			throw new SnapshotStoreError("object_missing", "manifest 引用的 Git 对象不完整", { cause: error });
		}
	}

	async listTree(
		id: ManifestId,
		rootPath: string,
		rootScopePaths?: readonly string[],
	): Promise<readonly RestorePath[]> {
		relativeSafePath("/", rootPath);
		const manifestPath = await this.findManifestPath(id);
		const manifest = await this.loadManifest(id, { immutable: true });
		const root = manifest.roots.find((candidate) => candidate.relativeRoot === rootPath);
		if (root === undefined) {
			throw new SnapshotStoreError("root_not_found", "manifest 中不存在指定 root");
		}
		if (root.state !== "active" || root.treeId === null) {
			return [];
		}

		const storeDirectory = dirname(dirname(manifestPath));
		const gitDirectory = this.rootGitDirectory(storeDirectory, root);
		try {
			const history = this.historyFor(id, manifest);
			const scope = history && rootScopePaths && new Set(rootScopePaths.map(path => relativeSafePath("/", path)));
			const treeEntries = history ? history.entries.filter(e => !scope || treeScopeContains(scope, e.relativePath))
				: await this.versionEntries(gitDirectory, root, rootScopePaths);
			const directories = treeDirectoryPaths(treeEntries);
			const symlinkEntries = treeEntries.filter((entry) => entry.mode === 0o120000);
			if (symlinkEntries.length > 0) await this.preloadBlobBytes(gitDirectory, symlinkEntries);

			const result: RestorePath[] = directories.map((relativePath) => ({
				relativePath,
				kind: "directory",
				mode: 0o755,
				blobId: null,
				size: 0,
				rootHash: root.treeId as string,
			}));
			for (const entry of treeEntries) {
				const symlink = entry.mode === 0o120000;
				result.push({
					relativePath: entry.relativePath,
					kind: symlink ? "symlink" : "file",
					mode: entry.mode,
					blobId: entry.objectId,
					size: entry.size,
					rootHash: root.treeId,
					...(symlink ? { linkText: await this.readBlobText(gitDirectory, entry.objectId) } : {}),
				});
			}
			return result.sort((left, right) => comparePaths(left.relativePath, right.relativePath));
		} catch (error) {
			if (error instanceof SnapshotStoreError) {
				throw error;
			}
			throw new SnapshotStoreError("object_missing", "root tree 无法读取", { cause: error });
		}
	}

	async readBlob(
		id: ManifestId,
		rootPath: string,
		blobId: string,
		relativePath?: string,
	): Promise<Uint8Array> {
		return (await this.readBlobOperation(id, [{ rootPath, blobId, relativePath }], false))[0]!;
	}

	/** 按 root 批量预取普通文件 blob；membership 与 manifest 校验仍走只读路径。 */
	async prefetchBlobs(id: ManifestId, requests: readonly SnapshotBlobRequest[]): Promise<void> {
		if (requests.length === 0) return;
		for (const request of requests) {
			relativeSafePath("/", request.rootPath);
			if (!isObjectId(request.blobId)) {
				throw new SnapshotStoreError("object_missing", "blob ID 无效");
			}
			if (request.relativePath === undefined) {
				throw new SnapshotStoreError("object_missing", "blob 预取必须提供 root-relative path");
			}
		}
		const manifestPath = await this.findManifestPath(id);
		const manifest = await this.loadManifest(id);
		const roots = new Map(manifest.roots.map((root) => [root.relativeRoot, root]));
		const storeDirectory = dirname(dirname(manifestPath));
		const byRoot = new Map<string, SnapshotBlobRequest[]>();
		for (const request of requests) {
			const grouped = byRoot.get(request.rootPath) ?? [];
			grouped.push(request);
			byRoot.set(request.rootPath, grouped);
		}
		try {
			const history = this.historyFor(id, manifest);
			if (history && await this.verifyHistory(id, manifest.roots[0]!, requests.map(r => history.member(r)))) return;
			const grouped = new Map<string, Map<string, CapturedTreeEntry>>();
			for (const [rootPath, rootRequests] of byRoot) {
				const root = roots.get(rootPath);
				if (root === undefined) {
					throw new SnapshotStoreError("root_not_found", "manifest 中不存在指定 root");
				}
				if (root.state !== "active" || root.treeId === null) {
					throw new SnapshotStoreError("object_missing", "指定 root 没有可读取的 tree");
				}
				const gitDirectory = this.rootGitDirectory(storeDirectory, root);
				const byPath = this.fileVersions.get(root) ?? new Map((await this.readTreeEntries(gitDirectory, root.treeId))
					.map((entry) => [entry.relativePath, entry]));
				const unique = grouped.get(gitDirectory) ?? new Map<string, CapturedTreeEntry>();
				for (const request of rootRequests) {
					const safeRelativePath = relativeSafePath("/", request.relativePath!);
					const entry = byPath.get(safeRelativePath);
					if (entry === undefined || entry.objectId !== request.blobId) {
						throw new SnapshotStoreError("object_missing", "blob 不属于指定 root tree path");
					}
					if (!this.needsReplay(manifest, workspacePath(rootPath, safeRelativePath))) {
						unique.set(entry.objectId, entry);
					}
				}
				grouped.set(gitDirectory, unique);
			}
			for (const [gitDirectory, unique] of grouped) {
				await this.preloadBlobBytes(gitDirectory, [...unique.values()]);
			}
		} catch (error) {
			if (error instanceof SnapshotStoreError) throw error;
			rethrowOperationFailure(error);
			throw new SnapshotStoreError("object_missing", "blob 无法预取", { cause: error });
		}
	}

	private readBlobsValidated(
		id: ManifestId,
		requests: readonly SnapshotBlobRequest[],
	): Promise<readonly Uint8Array[]> {
		return this.readBlobOperation(id, requests, true);
	}

	protected async readBlobOperation(
		id: ManifestId,
		requests: readonly SnapshotBlobRequest[],
		revalidateManifest: boolean,
		gitOnly = false,
	): Promise<readonly Uint8Array[]> {
		for (const request of requests) {
			relativeSafePath("/", request.rootPath);
			if (!isObjectId(request.blobId)) {
				throw new SnapshotStoreError("object_missing", "blob ID 无效");
			}
		}
		const manifestPath = await this.findManifestPath(id);
		const manifest = revalidateManifest
			? await this.loadManifestFromPath(id, manifestPath)
			: await this.loadManifest(id, { immutable: true });
		const roots = new Map(manifest.roots.map((root) => [root.relativeRoot, root]));
		const storeDirectory = dirname(dirname(manifestPath));
		try {
			const history = !gitOnly && this.historyFor(id, manifest);
			if (history) {
				const members = requests.map(request => history.member(request));
				const result: (Uint8Array | undefined)[] = await mapConcurrentOrdered(members, 4, entry => history.read(entry).catch(legacyFallback));
				const missing = members.flatMap((_, i) => result[i] ? [] : [i]);
				if (missing.length) {
					const source = await this.readBlobOperation(id, missing.map(i => requests[i]!), true, true);
					await mapConcurrentOrdered([...missing.entries()], 4, async ([i, index]) => {
						const entry = members[index]!, bytes = source[i]!;
						checkImage(entry, bytes);
						await history.save(entry, bytes).catch(legacyFallback);
						result[index] = bytes;
					});
				}
				if (revalidateManifest) await this.loadManifestFromPath(id, manifestPath);
				return result.map(bytes => bytes!);
			}
			// 先完成全部 membership 校验，再按 gitDirectory 分组；同一个私有 ODB 的多个 blob
			// 合并成一次 cat-file --batch，省掉每次进程启动的固定开销。
			const pending: { readonly gitDirectory: string; readonly objectId: string; bytes?: Buffer }[] = [];
			const log = this.operations.get(manifest);
			let base: SnapshotManifest | undefined;
			// membership 缓存有上限；大批量请求被淘汰的路径按 tree 合并成一次 ls-tree，
			// 避免逐路径启动 git 进程。查询结果只在本次请求内使用，不依赖缓存是否保留。
			const fetchedMembership = new Map<string, string>();
			const missingByTree = new Map<string, { gitDirectory: string; treeId: string; paths: string[] }>();
			for (const request of requests) {
				const root = roots.get(request.rootPath);
				if (root === undefined || root.state !== "active" || root.treeId === null || request.relativePath === undefined || this.fileVersions.has(root)) continue;
				const gitDirectory = this.rootGitDirectory(storeDirectory, root);
				const safeRelativePath = relativeSafePath("/", request.relativePath);
				const knownKey = treeBlobMembershipKey(gitDirectory, root.treeId, safeRelativePath);
				const known = this.treeBlobMembership.get(knownKey);
				if (known !== undefined) {
					// 先记入本次请求的局部表：后续批量 ls-tree 可能把它从有界缓存中淘汰。
					fetchedMembership.set(knownKey, known);
					continue;
				}
				const treeKey = `${gitDirectory}\0${root.treeId}`;
				let group = missingByTree.get(treeKey);
				if (group === undefined) {
					group = { gitDirectory, treeId: root.treeId, paths: [] };
					missingByTree.set(treeKey, group);
				}
				group.paths.push(safeRelativePath);
			}
			for (const group of missingByTree.values()) {
				const entries = await this.readTreeEntries(group.gitDirectory, group.treeId, group.paths);
				for (const entry of entries) {
					fetchedMembership.set(treeBlobMembershipKey(group.gitDirectory, group.treeId, entry.relativePath), entry.objectId);
				}
			}
			for (const request of requests) {
				const root = roots.get(request.rootPath);
				if (root === undefined) {
					throw new SnapshotStoreError("root_not_found", "manifest 中不存在指定 root");
				}
				if (root.state !== "active" || root.treeId === null) {
					throw new SnapshotStoreError("object_missing", "指定 root 没有可读取的 tree");
				}
				const gitDirectory = this.rootGitDirectory(storeDirectory, root);
				const safeRelativePath = request.relativePath === undefined
					? undefined
					: relativeSafePath("/", request.relativePath);
				const versions = this.fileVersions.get(root);
				if (versions && safeRelativePath !== undefined) {
					if (versions.get(safeRelativePath)?.objectId !== request.blobId) {
						throw new SnapshotStoreError("object_missing", "blob 不属于指定文件版本");
					}
				} else if (safeRelativePath === undefined) {
					const entries = await this.versionEntries(gitDirectory, root);
					if (!entries.some((entry) => entry.objectId === request.blobId)) {
						throw new SnapshotStoreError("object_missing", "blob 不属于指定 root tree");
					}
				} else {
					const membershipKey = treeBlobMembershipKey(gitDirectory, root.treeId, safeRelativePath);
					let ownedBlobId = this.treeBlobMembership.get(membershipKey) ?? fetchedMembership.get(membershipKey);
					if (ownedBlobId === undefined) {
						await this.readTreeEntries(gitDirectory, root.treeId, [safeRelativePath]);
						ownedBlobId = this.treeBlobMembership.get(membershipKey);
					}
					if (ownedBlobId !== request.blobId) {
						throw new SnapshotStoreError("object_missing", "blob 不属于指定 root tree path");
					}
				}
				const local = log && (safeRelativePath ?? [...versions!.values()].find(e => e.objectId === request.blobId)?.relativePath);
				const step = log && local && log.steps.get(workspacePath(root.relativeRoot, local));
				if (log && local && step && needsReplay(step)) {
					base ??= await this.operationBase(manifest, log);
					const bytes = await this.replayStep(base, root.relativeRoot, local, step, gitOnly);
					pending.push({ gitDirectory, objectId: request.blobId, bytes });
				} else pending.push({ gitDirectory, objectId: request.blobId });
			}
			const bytesById = new Map<string, Uint8Array>();
			// 同一 ODB 的对象 ID 去重必须用 Set：10k 个唯一 blob 时 Array.includes 是 O(n²)。
			const byGitDirectory = new Map<string, Set<string>>();
			for (const { gitDirectory, objectId, bytes } of pending) {
				if (bytes) continue;
				let ids = byGitDirectory.get(gitDirectory);
				if (ids === undefined) {
					ids = new Set<string>();
					byGitDirectory.set(gitDirectory, ids);
				}
				ids.add(objectId);
			}
			for (const [gitDirectory, objectIds] of byGitDirectory) {
				for (const objectId of objectIds) {
					const cached = gitOnly ? undefined : this.blobCache.get(blobCacheKey(gitDirectory, objectId));
					if (cached === undefined) continue;
					bytesById.set(objectId, await cached.promise);
				}
				const missing = [...objectIds].filter((objectId) => !bytesById.has(objectId));
				if (missing.length === 0) continue;
				// batch 头部自带长度，无需预先知道 size；按响应自身长度解析后逐条校验。
				const loaded = parseBatchBlobOutputByOrder(
					await this.runGitBytes(["cat-file", "--batch"], {
						env: privateObjectEnvironment(gitDirectory),
						stdin: `${missing.join("\n")}\n`,
					}),
					missing,
				);
				for (const [objectId, bytes] of loaded) {
					this.rememberBlobBytes(gitDirectory, objectId, bytes);
					bytesById.set(objectId, bytes);
				}
			}
			const result = pending.map(({ objectId, bytes: replayed }) => {
				const bytes = replayed ?? bytesById.get(objectId);
				if (bytes === undefined) throw new SnapshotStoreError("object_missing", "blob 无法读取");
				return new Uint8Array(bytes);
			});
			if (revalidateManifest) await this.loadManifestFromPath(id, manifestPath);
			return result;
		} catch (error) {
			if (error instanceof SnapshotStoreError) {
				throw error;
			}
			rethrowOperationFailure(error);
			throw new SnapshotStoreError("object_missing", "blob 无法读取", { cause: error });
		}
	}

	async pin(id: ManifestId, reason: string): Promise<void> {
		const lockIdentity = `snapshot-store:${await prospectiveCanonicalPath(this.storesRoot)}`;
		return this.lock.withLock(lockIdentity, () => this.pinLocked(id, reason));
	}

	/** 原生存储在同一锁内固定一对清单；自定义 pin 仍走原有的逐项接口。 */
	static async pinPair(store: Pick<SnapshotStore, "pin" | "unpin">, first: ManifestId, second: ManifestId, reason: string): Promise<void> {
		if (first === second) return store.pin(first, reason);
		if (!(store instanceof SnapshotStore) || store.pin !== SnapshotStore.prototype.pin || store.unpin !== SnapshotStore.prototype.unpin) {
			await store.pin(first, reason);
			try { await store.pin(second, reason); }
			catch (error) { await store.unpin(first, reason).catch(() => {}); throw error; }
			return;
		}
		const lockIdentity = `snapshot-store:${await prospectiveCanonicalPath(store.storesRoot)}`;
		await store.lock.withLock(lockIdentity, async () => {
			const batch = { touches: new Map<string, Promise<void>>(), added: new Set<ManifestId>() };
			try {
				await allCompleted([store.pinLocked(first, reason, batch), store.pinLocked(second, reason, batch)]);
			} catch (error) {
				// 只回收本批确已写入的新 reason；清理失败宁可留 pin，不能收走原有引用。
				for (const id of batch.added) await store.unpinLocked(id, reason).catch(() => {});
				throw error;
			}
		});
	}

	private async pinLocked(id: ManifestId, reason: string,
		batch?: { touches: Map<string, Promise<void>>; added: Set<ManifestId> }): Promise<void> {
		assertPinReason(reason);
		const manifestPath = await this.findManifestPath(id);
		await this.loadManifest(id, { immutable: true });
		const pinPath = join(dirname(dirname(manifestPath)), "pins", `${id}${MANIFEST_SUFFIX}`);
		const current = await readPin(pinPath, id);
		const reasons = [...new Set([...(current?.reasons ?? []), reason])].sort(comparePaths);
		const directory = dirname(dirname(manifestPath));
		const touch = batch?.touches.get(directory) ?? this.touchStore(directory);
		batch?.touches.set(directory, touch);
		// 两项写入全部结束后才释放 store 锁；失败可能遗留 pin，不能留下迟到写入。
		await allCompleted([
			writeJsonAtomic(pinPath, {
				schemaVersion: SCHEMA_VERSION,
				manifestId: id,
				reasons,
				updatedAt: new Date(this.clock()).toISOString(),
			} satisfies PinRecord).then(() => {
				if (batch && !current?.reasons.includes(reason)) batch.added.add(id);
			}),
			touch,
		]);
	}

	async unpin(id: ManifestId, reason: string): Promise<void> {
		const lockIdentity = `snapshot-store:${await prospectiveCanonicalPath(this.storesRoot)}`;
		return this.lock.withLock(lockIdentity, () => this.unpinLocked(id, reason));
	}

	private async unpinLocked(id: ManifestId, reason: string): Promise<void> {
		assertPinReason(reason);
		const manifestPath = await this.findManifestPath(id);
		const pinPath = join(dirname(dirname(manifestPath)), "pins", `${id}${MANIFEST_SUFFIX}`);
		const current = await readPin(pinPath, id);
		// 现场恢复完成后也会尝试释放 recovery reason；若只有缓存 pin，不应重写它。
		if (current === null || (current.reasons.length > 0 && !current.reasons.includes(reason))) {
			return;
		}
		const reasons = current.reasons.filter((candidate) => candidate !== reason);
		if (reasons.length === 0) {
			await this.touchStore(dirname(dirname(manifestPath)));
			await rm(pinPath, { force: true });
			await fsyncDirectory(dirname(pinPath));
			return;
		}
		await writeJsonAtomic(pinPath, {
			...current,
			reasons,
			updatedAt: new Date(this.clock()).toISOString(),
		});
		await this.touchStore(dirname(dirname(manifestPath)));
	}

	/** 命令只清理由当前工作区全部清单证明无引用的对象。无 pin 并不能证明会话已删除。 */
	async sweepObjects(workspace: string, execute: boolean, deadlineMs: number, mode: StorageMode = "objects"): Promise<string> {
		const stores = await prospectiveCanonicalPath(this.storesRoot);
		const sweep = new StorageSweep();
		let count = 0, saved = 0;
		const preview = execute ? undefined : new Set<string>();
		const targets = new Map<string, undefined>();
		const finish = () => mode === "compact"
			? (execute ? "已压缩 " : "预计可压缩 ") + count + " 份清单，节省 " + bytes(saved)
			: sweep.finish(execute);
		if (isWithin(workspace, stores)) await this.assertPrivateStore(workspace);
		return this.lock.withLock("snapshot-store:" + stores, async () => {
			const base = await realpath(this.storeRoot).catch((e) => {
				if (hasErrorCode(e, "ENOENT")) return undefined;
				throw e;
			});
			if (!base) return finish();
			if (join(base, "stores") !== stores) throw new Error("快照根目录已重定向");
			const names = await directoryNames(stores).catch((e) => {
				if (hasErrorCode(e, "ENOENT")) return [];
				throw e;
			});
			let current: RootTopology | undefined;
			for (const name of names) {
				checkOperation();
				if (!/^[a-f0-9]{64}$/.test(name)) continue;
				const directory = join(stores, name);
				const files = await directoryNames(directory);
				if (files.includes(DELTA_PENDING)) continue;
				const entries = files.includes("manifests") ? await directoryNames(join(directory, "manifests")) : [];
				if (mode === "temp" || !entries.length) {
					if (mode === "compact" || mode === "dedup" || !this.usesGitObjects || !files.includes("roots")) continue;
					current ??= await this.discovery.discover(workspace);
					if (current.workspaceIdentity !== workspace) throw new Error("工作区身份已变化");
					if (basename(this.storeDirectory(current)) === name) await this.markTemporary(current, stores, sweep);
					continue;
				}
				if (mode === "compact") {
					for (const [index, file] of entries.entries()) {
						checkOperation();
						reportOperationProgress((execute ? "压缩清单 " : "预估清单 ") + (index + 1) + "/" + entries.length);
						if (!/^[a-f0-9]{64}\.json$/.test(file)) throw new Error("存在未完成或未知快照清单");
						const path = join(directory, "manifests", file);
						const delta = await compactManifest(path, (value) => {
							const m = this.validateStoredManifest(value);
							if (m.manifestId !== file.slice(0, -5) || basename(this.storeDirectory(m)) !== name) throw new Error("快照清单与路径不匹配");
							return m.workspaceIdentity === workspace ? m : undefined;
						}, preview);
						if (delta !== undefined) { count++; saved += delta; }
					}
					continue;
				}
				const index = await this.inspectObjectStore(directory, workspace, entries, files.includes("pins"));
				if (!index) continue;
				const { trees, proofs } = index;
				if (mode === "dedup") {
					for (const db of await this.objectDirectories(directory, trees.keys())) targets.set(db, undefined);
					continue;
				}
				await this.markOrphans(directory, workspace, trees, sweep, index.blobs);
				if (files.includes(PROOF_DIRECTORY)) {
					const dir = join(directory, PROOF_DIRECTORY);
					for (const file of await directoryNames(dir)) {
						if (/^[a-f0-9]{64}\.gz$/.test(file) && !proofs.has(file.slice(0, -3))) await sweep.consider(join(dir, file));
					}
				}
				if (files.includes(LEAF_CACHE_FILE)) await sweep.consider(join(directory, LEAF_CACHE_FILE));
			}
			if (mode === "dedup") return this.dedup.run(stores, targets, execute);
			return finish();
		}, { deadlineMs, label: "快照存储锁" });
	}

	private async readObjectManifest(directory: string, file: string, inspection?: ObjectInspection) {
		if (!/^[a-f0-9]{64}\.json$/.test(file)) throw new Error("存在未完成或未知快照清单");
		const path = join(directory, "manifests", file);
		await regularFile(path);
		const manifest = await this.loadManifestFromPath(file.slice(0, -5) as ManifestId, path, false, inspection);
		if (basename(this.storeDirectory(manifest)) !== basename(directory)) throw new Error("快照清单与目录不匹配");
		return manifest;
	}

	// 不保留展开后的清单：几千份重复路径可能占用数十 GiB，回收只需 ID 和树。
	private async inspectObjectStore(directory: string, workspace: string, entries: string[], hasPins: boolean,
		originals?: Map<string, string>, closures?: Map<string, string>, slim?: SlimHistory, physical?: PhysicalHistory) {
		const pins = hasPins ? await directoryNames(join(directory, "pins")) : [];
		const pinned = new Set(pins);
		const manifests = new Set<ManifestId>(), proofs = new Set<string>();
		const cache = slim || physical ? new InspectionProofCache() : undefined;
		let excluded = false;
		const trees = new Map<string, Set<string>>(), blobs = new Map<string, Set<string>>();
		for (const [index, file] of entries.entries()) {
			checkOperation();
			reportOperationProgress("核对清单 " + (index + 1) + "/" + entries.length);
			const manifest = await this.readObjectManifest(directory, file, { proofs, originals, cache });
			if (manifest.workspaceIdentity !== workspace) return;
			const fileId = file.slice(0, -5) as ManifestId;
			manifests.add(fileId);
			// 旧 ID 的引用和新清单都要可读，树及统计只登记一次。
			if (manifest.manifestId !== fileId) {
				slim?.delta?.links.set(fileId, manifest.manifestId);
				continue;
			}
			// 旧精简器只认识实体树，不能把操作依赖当作孤立对象。
			if ((slim || physical) && this.isOperation(manifest)) return { trees, blobs, proofs, excluded: true };
			slim?.observe(manifest, manifest.roots.map(rootStoreId), pinned.has(file));
			for (const root of manifest.roots) {
				if (physical?.excluded(root.relativeRoot)) excluded = true;
				if (root.state !== "active" || !root.treeId) continue;
				const key = rootStoreId(root);
				const ids = trees.get(key) ?? new Set<string>();
				trees.set(key, ids);
				const versions = this.operationEntries(manifest, root);
				if (versions) {
					// 日志的树 ID 是逻辑闭包，不能 ls-tree。单独保护已存在的文件对象（含首次撤销后的正文）。
					const retained = blobs.get(key) ?? new Set<string>();
					for (const entry of versions.values()) retained.add(entry.objectId);
					blobs.set(key, retained);
					continue;
				}
				if (closures) {
					const known = closures.get(root.treeId);
					if (!root.objectClosure || (known && known !== root.objectClosure)) throw new Error("清单根树校验值冲突");
					closures.set(root.treeId, root.objectClosure);
				}
				ids.add(root.treeId);
			}
		}
		if (!manifests.size) return;
		if (hasPins) {
			for (const file of pins) {
				checkOperation();
				const id = file.slice(0, -5) as ManifestId;
				const path = join(directory, "pins", file);
				await regularFile(path);
				if (!file.endsWith(".json") || !manifests.has(id) || !await readPin(path, id)) throw new Error("快照引用无法核验");
			}
		}
		return { trees, blobs, proofs, excluded };
	}

	/** 失效库初筛不依赖目录名推断原路径；真正回收时调用方持有事务锁和存储锁，逐份重验。 */
	async historyOwner(name: string) {
		if (!/^[a-f0-9]{64}$/.test(name)) throw new Error("快照库名无效");
		const directory = join(this.storesRoot, name);
		if (!(await directoryNames(directory)).includes("manifests")) return;
		const [first] = await directoryNames(join(directory, "manifests"));
		if (first) return (await this.readObjectManifest(directory, first)).workspaceIdentity;
	}

	async verifyHistoryOwner(name: string, workspace: string) {
		if (await this.historyOwner(name) !== workspace) throw new Error("快照库归属已变化");
		const directory = join(this.storesRoot, name);
		const entries = await directoryNames(join(directory, "manifests"));
		const index = await this.inspectObjectStore(directory, workspace, entries, false);
		if (!index) throw new Error("无法确认全部清单归属");
		const roots = await directoryNames(join(directory, "roots"));
		if (roots.some(id => id !== ".DS_Store" && !index.trees.has(id))) throw new Error("存在未归属的根");
		for (const db of await this.objectDirectories(directory, index.trees.keys())) await checkDirectory(db);
		return entries.map(file => file.slice(0, -5));
	}

	/** 首份清单只用来选锁。锁内重读清单；仅显式基线比对和增量迁移会只读打开原项目文件。 */
	async maintainHistoryStore(name: string, mode: GlobalStorageMode | "resume", execute: boolean, ready: (workspace: string) => Promise<boolean>, memory = 512,
		report?: RootReport, packPool?: Map<string, string>, slim?: SlimHistory, physical?: PhysicalHistory, preview?: Map<string, string>) {
		if (!/^[a-f0-9]{64}$/.test(name)) throw new Error("快照库名无效");
		const directory = join(this.storesRoot, name);
		const manifests = join(directory, "manifests");
		if (!(await directoryNames(directory)).includes("manifests")) return "empty";
		const [first] = await directoryNames(manifests);
		if (!first) return "empty";
		if (mode === "dedup-all" && !await this.dedup.available(this.storesRoot)) return "unsupported";
		if ((mode === "physical-all") !== !!physical) throw new Error("缺少全局物理优化计划");
		const { workspaceIdentity: workspace } = await this.readObjectManifest(directory, first);
		if (physical && physical.excluded(workspace)) return "excluded";
		if (physical && !await physical.pool.helper(this.storesRoot)) return "unsupported";
		if (!isAbsolute(workspace) || resolve(workspace) !== workspace || workspace.includes("\0") ||
			isWithin(workspace, this.storesRoot) || isWithin(this.storesRoot, workspace)) throw new Error("工作区身份无效");
		const deadlineMs = Date.now() + COMMAND_LOCK_WAIT_MS;
		if (mode === "cache-all") {
			const cache = join(this.storeRoot, "durable-cache");
			const limit = { deadlineMs, label: "恢复缓存锁" };
			return this.lock.withLock(workspace, () => this.lock.withLock("durable-cache:" + cache, () =>
				this.lock.withLock("snapshot-store:" + this.storesRoot, async () => {
					if (!await ready(workspace)) return "pending" as const;
					const files = await directoryNames(directory);
					await checkDirectory(manifests);
					const pins = join(directory, "pins");
					const pinned = new Set(files.includes("pins") ? await directoryNames(pins) : []);
					const result = await collectDurableCache(cache, directory, execute, async (id, scope) => {
						const file = id + MANIFEST_SUFFIX;
						const source = await this.readObjectManifest(directory, file);
						const paths = captureExclusions(workspace, scope);
						if (source.workspaceIdentity !== workspace || !paths.length ||
							(!coversPaths(source, paths) && source.coverage !== captureCoverage(workspace, paths))) {
							throw new Error("恢复缓存归属不一致");
						}
						if (pinned.has(file)) {
							await regularFile(join(pins, file));
							await readPin(join(pins, file), id);
						}
						this.manifestLocations.set(id, join(manifests, file));
						// 同时核验缓存实际依赖的树和文件对象，原件缺失时不能把预制包当成冗余。
						await this.assertComplete(id, paths);
					}, async (id, reason) => {
						if (pinned.has(id + MANIFEST_SUFFIX)) await this.unpinLocked(id, reason);
					});
					return { cache: result };
				}, limit), limit), limit, true);
		}
		return this.lock.withLock(workspace, () => this.lock.withLock("snapshot-store:" + this.storesRoot, async () => {
			const files = await directoryNames(directory);
			if ((mode !== "delta-all" && files.includes(DELTA_PENDING)) || !await ready(workspace)) return "pending";
			const plan = mode === "optimize-all" || mode === "deep-all"
				? { originals: new Map<string, string>(), sweep: new StorageSweep() } : undefined;
			if ((mode === "slim-all" || mode === "baseline-all" || mode === "delta-all") !== !!slim ||
				(mode === "delta-all") !== !!slim?.delta) throw new Error("精简需先核验全局历史");
			const entries = await directoryNames(manifests);
			if (slim) {
				await slim.references.protectIndexes(this.storeRoot);
				await slim.track(directory, files.includes("pins"), entries, files.includes(PROOF_DIRECTORY));
			}
			const gitMode = (!!physical || !!slim || mode === "deep-all" || mode === "repack-all" || mode === "usage-all" || mode === "resume") &&
				this.objectDirectories === SnapshotStore.prototype.objectDirectories;
			const closures = new Map<string, string>();
			const index = await this.inspectObjectStore(directory, workspace, entries, files.includes("pins"),
				plan?.originals, gitMode ? closures : undefined, slim, physical);
			if (index?.excluded) return "excluded";
			if (!index) throw new Error("快照库归属已变化");
			const targets = new Map<string, undefined>();
			for (const db of await this.objectDirectories(directory, index.trees.keys(), plan?.sweep)) {
				await checkDirectory(db);
				targets.set(db, undefined);
			}
			if (mode === "dedup-all") {
				const shared = await this.dedup.share(this.storesRoot, targets, execute, undefined, preview);
				return shared ? { shared } : "unsupported";
			}
			const before = plan ? (await measureStorage(directory)).total : 0;
			const git = repackStats();
			if (gitMode) {
				const action = mode === "resume" ? "resume" : mode === "usage-all" ? "usage" : execute ? "collect" : "preview";
				const verify = (tree: string, entries: CapturedTreeEntry[]) => {
					entries.sort((a, b) => comparePaths(a.relativePath, b.relativePath));
					const closure = treeObjectClosure(tree, entries);
					if (closure !== closures.get(tree)) throw new Error("清单与 Git 树内容不一致");
					return closure;
				};
				if (slim) {
					for (const root of index.trees.keys()) {
						if (!targets.has(join(directory, "roots", root, "git", "objects"))) throw new Error("私有 Git 根不匹配");
					}
					await slim.inspect(memory, verify, execute, workspace);
					return { git, shared: undefined };
				}
				for (const [root, trees] of index.trees) {
					const objects = join(directory, "roots", root, "git", "objects");
					if (!targets.has(objects)) throw new Error("私有 Git 根不匹配");
					const part = repackStats();
					const retained = mode === "deep-all" && packPool ? new Map<string, number>() : undefined;
					try {
						const reason = await repackGit(objects, trees, action, memory, part, verify, retained,
							physical && ((sources, info, helper) =>
								physical.track(workspace, this.storesRoot, objects, sources, info, helper)));
						if (!reason && retained && packPool) {
							const shared = await this.dedup.sharePacks(this.storesRoot, objects, retained, packPool, execute);
							part.packClones = shared.count;
							part.cloneBytes = shared.size;
						}
						addRepackStats(git, part);
						report?.(root, part, reason);
					} catch (error) {
						// 原生错误可能含绝对路径或 stderr，不直接转发到终端。
						const reason = error instanceof Error && /^[\p{Script=Han} Git]{2,60}$/u.test(error.message)
							? error.message : "对象核验或重打包失败";
						report?.(root, part, reason);
						throw error;
					}
				}
			}
			if (!plan) return { git, shared: undefined };
			const compact = await compactVerifiedManifests(plan.originals, execute);
			checkOperation();
			const temporary = plan.sweep.gitTemporary;
			if (execute && temporary.count) {
				reportOperationProgress("清理 Git 临时文件");
				await plan.sweep.finish(true);
			}
			const shared = await this.dedup.share(this.storesRoot, targets, execute, undefined, preview);
			return { shared, git, optimization: { before, compact, temporary } };
		}, { deadlineMs, label: "快照存储锁" }), { deadlineMs, label: "工作区事务锁" }, true);
	}

	protected async objectDirectories(directory: string, roots: Iterable<string>, temporary?: StorageSweep) {
		const targets = [];
		for (const root of roots) {
			const git = join(directory, "roots", root, "git");
			await this.assertNoAlternates(git);
			const objects = join(git, "objects");
			// 只有清单证明归属的 Git 根能进入临时文件扫描；不传可达集，绝不回收正式对象。
			if (temporary) {
				reportOperationProgress("检查 Git 临时文件");
				await temporary.gitObjects(objects, this.clock());
			}
			targets.push(objects);
		}
		return targets;
	}

	/** 私有 Git 库没有 refs，全部已发布清单的根树都是保留起点。pack 始终原样保留。 */
	protected async markOrphans(directory: string, _workspace: string, trees: ReadonlyMap<string, Set<string>>, sweep: StorageSweep,
		blobs: ReadonlyMap<string, Set<string>>) {
		for (const [root, ids] of trees) {
			const git = join(directory, "roots", root, "git");
			const objects = join(git, "objects");
			await checkDirectory(objects);
			if (await repackPending(objects)) throw new Error("请先完成私有 Git 重打包事务");
			await this.assertNoAlternates(git);
			const reachable = new Set(ids);
			for (const id of blobs.get(root) ?? []) reachable.add(id);
			for (const id of ids) {
				checkOperation();
				const tree = await this.runPrivateGit(git, ["--no-replace-objects", "ls-tree", "-r", "-t", "-z", "--full-tree", id]);
				if (tree && !tree.endsWith("\0")) throw new Error("私有 Git 树输出不完整");
				for (const line of tree.split("\0")) {
					if (!line) continue;
					const match = /^[0-7]+ (?:blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(line);
					if (!match) throw new Error("私有 Git 树无法核验");
					reachable.add(match[1]!);
				}
			}
			await sweep.gitObjects(objects, this.clock(), reachable);
		}
	}

	async collectGarbage(): Promise<number> {
		const lockIdentity = `snapshot-store:${await prospectiveCanonicalPath(this.storesRoot)}`;
		return this.lock.withLock(lockIdentity, () => this.collectGarbageLocked());
	}

	private async collectGarbageLocked(): Promise<number> {
		let stores;
		try {
			stores = await readdir(this.storesRoot, { withFileTypes: true });
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) {
				return 0;
			}
			throw error;
		}
		const cutoff = this.clock() - GC_RETENTION_MS;
		let removed = 0;
		for (const store of stores) {
			if (!store.isDirectory() || store.isSymbolicLink()) {
				continue;
			}
			const storeDirectory = join(this.storesRoot, store.name);
			if (await hasPinnedManifest(storeDirectory)) {
				continue;
			}
			const metadata = await readGcRecord(join(storeDirectory, GC_METADATA_FILE));
			const lastUsedAt = metadata?.lastUsedAt ?? (await statMtime(storeDirectory));
			if (lastUsedAt > cutoff) {
				continue;
			}
			try {
				await rm(storeDirectory, { recursive: true, force: true });
				this.recentManifestIds.clear();
				removed += 1;
				for (const [id, path] of this.manifestLocations) {
					if (path.startsWith(`${storeDirectory}${sep}`)) {
						this.manifestLocations.delete(id);
						this.validatedManifestDigests.delete(id);
					}
				}
				for (const gitDirectory of this.visibleLeafCache.keys()) {
					if (gitDirectory.startsWith(`${storeDirectory}${sep}`)) this.visibleLeafCache.delete(gitDirectory);
				}
			} catch (error) {
				await writeJsonAtomic(join(storeDirectory, GC_METADATA_FILE), {
					schemaVersion: SCHEMA_VERSION,
					lastUsedAt,
					cleanupPending: true,
				} satisfies StoreGcRecord).catch(() => {});
			}
		}
		return removed;
	}

	private async captureRoot(
		topology: RootTopology,
		root: DiscoveryRoot,
		transactionDirectory: string,
		scope: readonly string[] | undefined,
		artifactExclusions: readonly string[],
		getTemplate: () => Promise<string>,
		diagnostic?: MutableCaptureDiagnostic,
	): Promise<CapturedRootResult> {
		const gitDirectory = this.rootGitDirectory(this.storeDirectory(topology), root);
		const absoluteRoot = workspaceRootPath(topology.workspaceIdentity, root.relativeRoot);
		const indexPath = join(transactionDirectory, `${rootStoreId(root)}.index`);
		const environment = privateGitEnvironment(gitDirectory, absoluteRoot, indexPath);
		const requestedInclusions = rootScopePathspecs(root.relativeRoot, scope);
		const exclusions = rootExclusions(topology, root.relativeRoot, this.ignoredExclusions(topology.workspaceIdentity));
		const exactExclusions = ownedArtifactExclusions(topology.roots, root.relativeRoot, artifactExclusions);
		const inclusions = ownedRootInclusions(requestedInclusions, exclusions);
		const captureTree = async (retry = false) => {
			await this.ensurePrivateRepository(gitDirectory, getTemplate);
			await this.assertNoAlternates(gitDirectory);
			// mkdtemp 下从未创建的私有 index 就是空索引；只有分区失效重建时可能已有条目。
			if (retry) await this.runGit(["read-tree", "--empty"], { cwd: absoluteRoot, env: environment });
			if (inclusions !== null) await this.validateIgnoreQuery(absoluteRoot, environment, root.gitBacked);
			const staged = await this.stageWorktree(absoluteRoot, environment, root.gitBacked, inclusions, exclusions,
				exactExclusions, this.visibleLeafCache.get(gitDirectory), transactionDirectory, diagnostic);
			const { treeId, batch } = await this.writeSnapshotTree(absoluteRoot, environment, root.gitBacked,
				staged.leaves, staged.objectIds, topology.roots.length > 1 ? gitDirectory : undefined);
			const entries = batch?.entries ?? await this.readTreeEntries(gitDirectory, treeId);
			if (batch !== undefined) await batch.verify();
			else await this.checkStoredObjects(gitDirectory, treeId, entries);
			return { staged, treeId, entries };
		};
		const directories = root.relativeRoot === "." ? topology.directoriesVisited ?? 0 : 0;
		let partitionChanged = false;
		const captureIgnored = () => this.captureIgnoredPresentPaths(absoluteRoot, environment, root.gitBacked,
			inclusions, exclusions, exactExclusions, transactionDirectory, directories, () => { partitionChanged = true; });
		// 大型 Git 根的分区只读源 index，建树只写私有 index；前后仍校验忽略规则及可见普查。
		const previousProof = this.ignoredProofCost.get(absoluteRoot);
		const overlap = process.platform === "darwin" && root.gitBacked && directories >= 2_048 && inclusions?.length === 0 &&
			this.forcedIgnoredProofPath === undefined && this.largeIgnoredRoots !== undefined &&
			(previousProof === undefined || previousProof.preferFreshNative === true);
		const [candidate, ignoredPresentPaths] = overlap ? await allCompleted([captureTree(), captureIgnored()] as const)
			: [await captureTree(), await captureIgnored()] as const;
		// 分区前后发现规则/index/目录已变时，精确 Git 查询取得了新的忽略集合；不能拼上旧的可见 tree。
		const { staged, treeId, entries } = partitionChanged ? await captureTree(true) : candidate;
		if (overlap) {
			const census = await this.queryVisibleLeafPaths(absoluteRoot, environment, true, inclusions, exclusions, exactExclusions, true);
			if (!samePathList([...new Set(census)].sort(comparePaths), entries.map((entry) => entry.relativePath))) {
				throw new SnapshotStoreError("capture_failed", "并行捕获期间可见路径已变化");
			}
		}
		// 建树与忽略规则取证可能先后发生，不能发布同时声明某子树可见和不透明的清单。
		const boundaries = ignoredPresentPaths.filter(isDependencyBoundary);
		if (boundaries.length && entries.some((entry) => sortedPathOverlaps(boundaries, entry.relativePath))) {
			throw new SnapshotStoreError("capture_failed", "捕获期间依赖目录的可见性已变化");
		}
		await this.assertVisibleLeavesUnchanged(absoluteRoot, staged.leaves, transactionDirectory, staged.objectIds, environment);
		const coverage = rootCoverageFromInclusions(inclusions);
		if (diagnostic !== undefined) diagnostic.ignoredFiles += ignoredPresentPaths.length;
		return {
			treeId,
			coverage,
			...ignoredPresentProof(coverage, ignoredPresentPaths),
			objectClosure: treeObjectClosure(treeId, entries),
			cacheUpdate: { gitDirectory, staged, inclusions },
		};
	}

	private async captureIncrementalRoot(
		topology: RootTopology, root: DiscoveryRoot, transactionDirectory: string,
		scope: readonly string[], artifactExclusions: readonly string[], baseline: SnapshotRoot,
		diagnostic?: MutableCaptureDiagnostic,
	): Promise<CapturedRootResult> {
		if (baseline?.treeId === null || baseline?.treeId === undefined || baseline.coverage !== COMPLETE_COVERAGE) {
			throw new SnapshotStoreError("capture_failed", "增量 root 缺少完整 tree");
		}
		const gitDirectory = this.rootGitDirectory(this.storeDirectory(topology), root);
		await this.assertNoAlternates(gitDirectory);
		const exclusions = rootExclusions(topology, root.relativeRoot, this.ignoredExclusions(topology.workspaceIdentity));
		const inclusions = ownedRootInclusions(rootScopePathspecs(root.relativeRoot, scope), exclusions);
		const affected = (path: string) => inclusions !== null &&
			(inclusions.length === 0 || inclusions.some((item) => isPathAtOrBelow(item, path)));
		const before = await this.readTreeEntries(gitDirectory, baseline.treeId);
		const cwd = workspaceRootPath(topology.workspaceIdentity, root.relativeRoot);
		const environment = privateGitEnvironment(gitDirectory, cwd, join(transactionDirectory, `${rootStoreId(root)}.merge.index`));
		const exactExclusions = ownedArtifactExclusions(topology.roots, root.relativeRoot, artifactExclusions);
		const census = () => this.queryVisibleLeafPaths(cwd, environment, root.gitBacked, [], exclusions, exactExclusions, true);
		// 只对小型 Git 根中已有的精确文件尝试合并：先查完整源 index/工作树，再取范围内叶子。
		// 枚举与旧树不一致、目录/特殊路径或非默认 pathspec 语义时仍使用原 scoped 查询。
		let firstCensus: string[] | undefined;
		let staged: StagedWorktree | undefined;
		if (inclusions !== null) {
			await this.validateIgnoreQuery(cwd, environment, root.gitBacked);
			let pathsFromCensus: readonly string[] | undefined;
			if (process.platform === "darwin" && topology.roots.length > 1 && root.gitBacked && inclusions.length > 0 &&
				isSmallFlatFileTree(before) && usesDefaultGitPathspecs() &&
				inclusions.every((name) => before.some((entry) => entry.relativePath === name))) {
				const live = (await census()).sort(comparePaths);
				if (samePathList(live, before.map((entry) => entry.relativePath))) pathsFromCensus = inclusions;
				firstCensus = [...new Set(live)];
			}
			// 只生成范围内的 blob，不为临时 delta 创建 index/tree；完整索引在普查后写一次。
			staged = await this.stageWorktree(cwd, environment, root.gitBacked, inclusions, exclusions, exactExclusions,
				this.visibleLeafCache.get(gitDirectory), transactionDirectory, diagnostic, pathsFromCensus);
		}
		const retained = before.filter((entry) => !affected(entry.relativePath));
		const leaves = [...retained, ...(staged?.leaves ?? [])].sort((a, b) => comparePaths(a.relativePath, b.relativePath));
		const expectedPaths = leaves.map((entry) => entry.relativePath);
		// 当前 Git 规则/index 仍全量取证，避免 .git 内配置变化扩大可见集合时漏项。
		if (!samePathList(firstCensus ?? [...new Set(await census())].sort(comparePaths), expectedPaths)) {
			throw new SnapshotStoreError("capture_failed", "增量范围之外的可见路径已变化");
		}
		// 受信任 scope 内的 ignored proof 可局部更新；规则文件与 .git 配置变化会在调用方转完整捕获。
		// 作用域落入依赖目录时，从根重新判定边界；不能把局部叶子拼到旧的目录证明下面。
		const recheckBoundaries = inclusions?.some((path) => path.split("/").includes("node_modules")) === true;
		const ignoredDelta = inclusions === null ? [] : await this.captureIgnoredPresentPaths(
			cwd, environment, root.gitBacked, recheckBoundaries ? [] : inclusions, exclusions, exactExclusions, transactionDirectory);
		const ignoredPresentPaths = recheckBoundaries ? ignoredDelta : inclusions === null ? [...baseline.ignoredPresentPaths]
			: [...baseline.ignoredPresentPaths.filter((path) => !affected(path)), ...ignoredDelta].sort(comparePaths);
		if (diagnostic !== undefined) diagnostic.ignoredFiles += ignoredDelta.length;
		// census 必须使用空 index，synthetic root 不能把合成索引当成源 index。
		if (!samePathList([...new Set(await census())].sort(comparePaths), expectedPaths)) {
			throw new SnapshotStoreError("capture_failed", "增量捕获期间可见路径已变化");
		}
		let treeId = baseline.treeId;
		let entries = before;
		let verifyBatch: (() => Promise<void>) | undefined;
		if (staged !== undefined) {
			const objectIds = new Map(retained.map((entry) => [entry.relativePath, entry.objectId]));
			for (const [path, id] of staged.objectIds) objectIds.set(path, id);
			const written = await this.writeSnapshotTree(cwd, environment, root.gitBacked, leaves, objectIds,
				topology.roots.length > 1 ? gitDirectory : undefined);
			treeId = written.treeId;
			entries = written.batch?.entries ?? await this.readTreeEntries(gitDirectory, treeId);
			verifyBatch = written.batch?.verify;
			if (entries.length !== leaves.length || entries.some((entry, index) =>
				entry.relativePath !== expectedPaths[index] || entry.mode !== leaves[index]!.mode ||
				entry.objectId !== objectIds.get(entry.relativePath))) {
				throw new SnapshotStoreError("capture_failed", "增量合并后的 Git tree 与预期不一致");
			}
			await this.assertVisibleLeavesUnchanged(cwd, staged.leaves, transactionDirectory, staged.objectIds, environment);
		}
		if (verifyBatch !== undefined) await verifyBatch();
		else await this.checkStoredObjects(gitDirectory, treeId, entries);
		return {
			treeId, coverage: COMPLETE_COVERAGE,
			...ignoredPresentProof(COMPLETE_COVERAGE, ignoredPresentPaths),
			objectClosure: treeObjectClosure(treeId, entries),
			...(staged === undefined ? {} : { cacheUpdate: { gitDirectory, staged, inclusions } }),
		};
	}

	private async writeSnapshotTree(
		cwd: string, env: GitRunOptions["env"], gitBacked: boolean,
		leaves: readonly Pick<VisibleLeaf, "relativePath" | "mode" | "size">[], objectIds: ReadonlyMap<string, string>,
		multiRootDirectory?: string,
	): Promise<{ treeId: string; batch?: { entries: CapturedTreeEntry[]; verify: () => Promise<void> } }> {
		// 仅直建小型平坦 Git 根的普通文件树。合成根的忽略查询会读私有 index；
		// 特殊名字、同名项、符号链接和子树保留 Git 索引自己的路径校验与合并语义。
		const flat = process.platform !== "win32" && gitBacked && isSmallFlatFileTree(leaves);
		const batches = indexInfoBatches(leaves, objectIds, flat);
		let output: string;
		if (flat && batches.length === 1) {
			output = await this.runGit(["mktree", "-z"], { cwd, env, stdin: batches[0] });
		} else {
			for (const input of batches) await this.runGit(["update-index", "-z", "--index-info"], { cwd, env, stdin: input });
			output = await this.runGit(["write-tree"], { cwd, env });
		}
		const treeId = output.trim();
		if (!isObjectId(treeId)) throw new SnapshotStoreError("capture_failed", "私有 Git tree ID 无效");
		if (flat && multiRootDirectory !== undefined && process.platform === "darwin" && this.blobCacheMaxBytes > 0 &&
			(treeId.length === 40 || treeId.length === 64) && leaves.every((leaf) => (leaf.size ?? Infinity) <= SMALL_TREE_BATCH_BYTES)) {
			const entries = leaves.map(({ relativePath, mode, size }) => ({
				relativePath, mode, size: size!, objectId: objectIds.get(relativePath)!,
			})).sort((a, b) => comparePaths(a.relativePath, b.relativePath));
			const verify = this.prepareFlatTreeCheck(multiRootDirectory, treeId, entries);
			if (verify !== undefined) return { treeId, batch: { entries, verify } };
		}
		return { treeId };
	}

	/** 构造精确有界的批读请求；到调用方原有的磁盘校验点才执行。 */
	private prepareFlatTreeCheck(gitDirectory: string, treeId: string, entries: CapturedTreeEntry[]): (() => Promise<void>) | undefined {
		// 此处路径已由 mktree 快路径限制为 ASCII 普通文件，字符串顺序就是 Git 的字节顺序。
		const unique = new Map<string, CapturedTreeEntry>();
		const parts: Buffer[] = [];
		for (const entry of entries) {
			if (entry.objectId.length !== treeId.length || (unique.get(entry.objectId)?.size ?? entry.size) !== entry.size) {
				throw new SnapshotStoreError("object_missing", "私有 tree 中的 blob ID 或长度不一致");
			}
			unique.set(entry.objectId, entry);
			parts.push(Buffer.from(`${entry.mode.toString(8)} ${entry.relativePath}\0`), Buffer.from(entry.objectId, "hex"));
		}
		const body = Buffer.concat(parts);
		const prefix = Buffer.concat([Buffer.from(`${treeId} tree ${body.length}\n`), body, Buffer.from("\n")]);
		const blobs = [...unique.values()];
		const stdoutLimit = blobs.reduce((n, entry) => n + entry.size + `${entry.objectId} blob ${entry.size}\n\n`.length, prefix.length);
		if (stdoutLimit > SMALL_TREE_BATCH_BYTES) return undefined;
		return async () => {
			const output = await this.runGitBytes(["cat-file", "--batch"], {
				env: privateObjectEnvironment(gitDirectory), stdin: `${[treeId, ...unique.keys()].join("\n")}\n`, stdoutLimit,
			});
			const hash = (type: string, bytes: Uint8Array) => createHash(treeId.length === 40 ? "sha1" : "sha256")
				.update(`${type} ${bytes.length}\0`).update(bytes).digest("hex");
			if (!prefix.equals(output.subarray(0, prefix.length)) || hash("tree", body) !== treeId) {
				throw new SnapshotStoreError("object_missing", "私有 Git tree 内容与写入条目不匹配");
			}
			const loaded = parseBatchBlobOutput(output.subarray(prefix.length), blobs);
			for (const [id, bytes] of loaded) {
				if (hash("blob", bytes) !== id) throw new SnapshotStoreError("object_missing", "私有 Git blob 内容摘要不匹配");
			}
			for (const [id, bytes] of loaded) this.rememberBlobBytes(gitDirectory, id, bytes);
			const key = `${gitDirectory}\0${treeId}\0*`;
			const verified = Promise.resolve(entries);
			this.treeEntriesCache.set(key, verified);
			this.cacheTreeEntries(key, verified, entries.length);
			this.rememberTreeMembership(gitDirectory, treeId, entries);
		};
	}

	private async captureIgnoredPresentPaths(
		cwd: string,
		environment: Readonly<Record<string, string | undefined>>,
		gitBacked: boolean,
		inclusions: readonly string[] | null,
		exclusions: readonly string[],
		exactExclusions: ReadonlySet<string>,
		requestDirectory: string,
		directoriesVisited = 0,
		onPartitionChanged?: () => void,
	): Promise<string[]> {
		if (inclusions === null || exclusions.includes(".")) return [];
		const proofStartedAt = performance.now();
		const fullRoot = inclusions.length === 0 && exclusions.length === 0;
		const measured = this.ignoredProofCost.get(cwd);
		let preferPartition: boolean;
		if (this.forcedIgnoredProofPath !== undefined) {
			preferPartition = this.forcedIgnoredProofPath === "partition";
		} else if (measured?.gitMs !== undefined && measured.partitionMs !== undefined) {
			// 两个样本齐全：要求分区明显更快，避免在噪声区间反复摇摆。
			preferPartition = measured.partitionMs * 1.1 < measured.gitMs;
		} else if (measured?.gitMs === undefined) {
			// 还没有任何样本：FUSE 上 Git 精确查询慢两个数量级，直接上分区；
			// 其他平台先采样 Git（它通常不慢）。
			preferPartition = !await allowsNativeMountFastPaths(cwd);
		} else {
			// 已有 gitMs、缺 partitionMs：轮到采样分区。
			preferPartition = true;
		}
		const partitionAllowed = inclusions.length === 0 && this.largeIgnoredRoots !== undefined && usesDefaultGitPathspecs();
		// 上次原生分区覆盖绝大多数忽略叶子时，继续现场验证，不为采样在下一次结算强制整根 Git 普查。
		// 提示不携带路径或证明；助手能力、规则、index 和目录绑定每次重查，失效即走精确查询。
		const freshNative = partitionAllowed && directoriesVisited >= 2_048 && (measured === undefined || measured.preferFreshNative === true) &&
			this.forcedIgnoredProofPath === undefined && await this.discovery.canVerifyColdLeaves(cwd);
		const partitionEligible = freshNative || (fullRoot && partitionAllowed && preferPartition && this.largeIgnoredRoots!.has(cwd));
		const gitOptions = { cwd, env: gitBacked ? sourceGitEnvironment() : environment };
		const prefix = gitBacked ? ["-c", "core.fsmonitor=false"] : [];
		const query = (pathspecs: readonly string[]) => this.runGitBytes([...prefix, ...IGNORED_QUERY_ARGS, "--", ...pathspecs], gitOptions);
		let partition: { leaves: string[]; output: Uint8Array } | undefined;
		if (partitionEligible || (partitionAllowed && this.forcedIgnoredProofPath === undefined)) {
			const plan = await optionalIgnoredProbe(() => this.scanWhollyIgnoredDirectories(gitOptions, prefix, exclusions,
				exactExclusions, freshNative, !partitionEligible));
			if (plan !== undefined) {
				// 用正向路径避免 Git 进入已扫描的子树；空余集不能变成无 pathspec 的全根查询。
				const output = plan.rest.length === 0 ? new Uint8Array() : await query([
					...plan.rest.map(literalPathspec), ...exclusions.map(excludeLiteralPathspec),
				]);
				if (await optionalIgnoredProbe(plan.isCurrent)) partition = { leaves: plan.leaves, output };
				else onPartitionChanged?.();
			}
		}
		const output = partition?.output ?? await query([
			...(inclusions.length === 0 ? ["."] : inclusions.map(literalPathspec)), ...exclusions.map(excludeLiteralPathspec),
		]);
		const candidates: string[] = [];
		const seen = new Set<string>();
		for (const relativePath of parseNulPaths(output)) {
			if (
				exclusions.some((excluded) => isPathAtOrBelow(excluded, relativePath)) ||
				exactExclusions.has(relativePath)
			) {
				continue;
			}
			if (seen.has(relativePath)) {
				throw new SnapshotStoreError("capture_failed", `ignored-present proof 包含重复路径：${relativePath}`);
			}
			seen.add(relativePath);
			candidates.push(relativePath);
		}
		// ignored build/vendor trees 常含数万叶子；复用同一批量 metadata 协议，避免逐路径重复
		// 遍历父目录。Native 与 fallback 都在叶子扫描前后复核共享父目录。
		// 目录项缓存已能证明类型时（共享盘稳态的常见情况）不再启动 native 进程。
		const cachedKinds = await this.ignoredKindsFromListings(cwd, candidates);
		const nativeEntries = cachedKinds === undefined
			? await this.inspectNativeMetadataBatches(cwd, candidates, requestDirectory)
			: undefined;
		const kinds = cachedKinds ?? (nativeEntries === undefined
			? await this.collectIgnoredPresentKindsFallback(cwd, candidates)
			: nativeEntries.map((entry) => entry.kind));
		const result = partition?.leaves.filter((path) => !exactExclusions.has(path)) ?? [];
		for (let index = 0; index < candidates.length; index += 1) {
			const relativePath = candidates[index]!;
			const kind = kinds[index]!;
			if (kind === "absent") continue;
			if (kind !== "file" && kind !== "symlink") {
				throw new SnapshotStoreError("capture_failed", `ignored-present proof 只接受叶子路径：${relativePath}`);
			}
			result.push(relativePath);
		}
		if (fullRoot && this.largeIgnoredRoots !== undefined) {
			if (result.length >= IGNORED_SCAN_MIN_PATHS) this.largeIgnoredRoots.add(cwd);
			else this.largeIgnoredRoots.delete(cwd);
		}
		result.sort(comparePaths);
		if (fullRoot && this.forcedIgnoredProofPath === undefined) {
			// 两侧都计到完整证明就绪；尝试分区后回退的代价也归分区，不能算成纯 Git 样本。
			this.ignoredProofCost.set(cwd, {
				...measured,
				preferFreshNative: gitBacked && freshNative && partition !== undefined &&
					partition.leaves.length >= IGNORED_SCAN_MIN_PATHS && partition.leaves.length >= 3 * candidates.length,
				[partitionEligible ? "partitionMs" : "gitMs"]: performance.now() - proofStartedAt,
			});
		}
		return result;
	}

	private async scanWhollyIgnoredDirectories(
		gitOptions: GitRunOptions & { cwd: string }, prefix: readonly string[], exclusions: readonly string[],
		exactExclusions: ReadonlySet<string>, nativeOnly: boolean, dependenciesOnly: boolean,
	): Promise<{ leaves: string[]; rest: string[]; isCurrent: () => Promise<boolean> } | undefined> {
		const { cwd } = gitOptions;
		// --directory 的输出只作为拆分位置提示。超限或失败时仍可沿用顶层分区。
		const hints = await optionalIgnoredProbe(async () => {
			const output = await this.runGitBytes([...prefix, ...IGNORED_QUERY_ARGS, "--directory", "--", ".", ...exclusions.map(excludeLiteralPathspec)],
				{ ...gitOptions, stdoutLimit: 64 * 1024 });
			return new Set(splitNulRecords(output).map((record) => decodeUtf8(record))
				.filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1)));
		}) ?? new Set<string>();
		if (dependenciesOnly) {
			for (const name of hints) if (!isDependencyBoundary(name)) hints.delete(name);
			if (!hints.size) return undefined;
		}
		const root = await ignoredScanRoots(cwd, hints);
		if (root === undefined || root.directories.length === 0) return undefined;
		// 必须查询目录本身，不附加 /。dir/* 可以匹配 dir/，却允许 !dir/keep 重新纳入叶子。
		// ./ 消除以冒号开头的路径歧义；实际目录的类型由 Git 判定。
		const requests = root.directories.filter((name) => (!dependenciesOnly || isDependencyBoundary(name)) &&
			!exclusions.some((p) => isPathAtOrBelow(name, p) || isPathAtOrBelow(p, name)) &&
			!(isDependencyBoundary(name) && [...exactExclusions].some((p) => isPathAtOrBelow(name, p))))
			.map((name) => `./${name}`);
		if (!requests.length) return undefined;
		const classify = async (): Promise<Set<string>> => {
			const output = await this.runGitBytes([...prefix, "check-ignore", "--stdin", "-z"], {
				...gitOptions, stdin: `${requests.join("\0")}\0`,
			});
			const allowed = new Set(requests);
			const names = splitNulRecords(output).map((record) => decodeUtf8(record));
			if (names.some((name) => !allowed.has(name))) throw new Error("Git 返回未知的忽略目录");
			return new Set(names.map((name) => name.slice(2)));
		};
		const ignored = await classify();
		if (ignored.size === 0) return undefined;
		const hasIndexedEntries = async () => (await this.runGitBytes([
			...prefix, "ls-files", "--cached", "-z", "--", ...[...ignored].map((name) => `:(icase,literal)${name}`),
		], { ...gitOptions, stdoutLimit: 64 * 1024 })).length !== 0;
		if (await hasIndexedEntries()) return undefined;
		const rest = root.names.filter((name) => !ignored.has(name) && !exclusions.some((path) => isPathAtOrBelow(path, name)));
		// 只复用本次请求已复核的目录叶子；忽略规则、index 与分区绑定仍在前后检查。
		// 已由 Git 确认整目录忽略、无索引条目且不跨子根。依赖只保存边界，不枚举其叶子。
		const boundaries = [...ignored].filter(isDependencyBoundary);
		const exact = [...ignored].filter((name) => !isDependencyBoundary(name));
		const nativeLeaves = exact.length ? await this.discovery.scanIgnoredLeaves(cwd, exact) : [];
		if (nativeOnly && nativeLeaves === undefined) return undefined;
		const leaves = boundaries.concat(nativeLeaves ?? await scanIgnoredDirectories(cwd, exact, this.discovery.listingCache));
		const isCurrent = async () => {
			const after = await ignoredScanRoots(cwd, hints);
			return after !== undefined && samePathList(root.names, after.names) && samePathList(root.directories, after.directories) &&
				samePathList(root.bindings, after.bindings) && samePathList([...ignored].sort(), [...await classify()].sort()) &&
				!await hasIndexedEntries();
		};
		return { leaves, rest, isCurrent };
	}

	private async inspectNativeMetadataBatches(
		cwd: string,
		paths: readonly string[],
		requestDirectory: string,
	): Promise<readonly NativeMetadataEntry[] | undefined> {
		// 空路径不得触发 native inspect；首批 unsupported 才整体回退，中途变化必须 fail closed。
		if (paths.length === 0) return [];
		// 小批量在本进程 lstat 更快；调用方仍照常前后核验父路径。
		if (this.preferLocalSmallStat && paths.length <= 16) return undefined;
		const batches = metadataPathBatches(paths, configuredMetadataBatchMaxPaths());
		const inspectBatches = this.nativeMetadata.inspectBatches;
		if (inspectBatches !== undefined) {
			const groupedBatches = metadataInspectRequestGroups(batches, cwd);
			const groupedResult: NativeMetadataEntry[] = [];
			let usedGroupedProtocol = false;
			for (const group of groupedBatches) {
				const inspected = await inspectBatches.call(this.nativeMetadata, cwd, group, requestDirectory);
				if (inspected === undefined) {
					if (usedGroupedProtocol) {
						throw new SnapshotStoreError("capture_failed", "native metadata 批次协议在请求间变化");
					}
					break;
				}
				usedGroupedProtocol = true;
				if (inspected.length !== group.length || inspected.some((entries, index) => entries.length !== group[index]!.length)) {
					throw new SnapshotStoreError("capture_failed", "native metadata 批次响应数量不匹配");
				}
				for (const entries of inspected) groupedResult.push(...entries);
			}
			if (usedGroupedProtocol) return groupedResult;
		}
		const result: NativeMetadataEntry[] = [];
		for (const batch of batches) {
			const inspected = await this.nativeMetadata.inspect(cwd, batch, requestDirectory);
			if (inspected === undefined) {
				if (result.length > 0) {
					throw new SnapshotStoreError("capture_failed", "native metadata 能力在批次间变化");
				}
				return undefined;
			}
			result.push(...inspected);
		}
		return result;
	}

	/**
	 * 目录项列表仍稳定时，用缓存证明忽略叶子类型，跳过 metadata 进程。
	 * 任一父目录不可信（缓存缺失、枚举期间变化、仍在 racy 窗口）就整体回退。
	 */
	private async ignoredKindsFromListings(
		cwd: string,
		paths: readonly string[],
	): Promise<readonly (NativeMetadataEntry["kind"] | "directory")[] | undefined> {
		if (paths.length === 0) return [];
		const parents = new Set<string>();
		let coldParents = 0;
		for (const relativePath of paths) {
			const separator = relativePath.lastIndexOf("/");
			const directory = separator < 0 ? "" : relativePath.slice(0, separator);
			if (parents.has(directory)) continue;
			parents.add(directory);
			// 原生拓扑扫描不会填充 TS 目录缓存。不要为了“复用”它而逐一枚举数千个冷目录。
			if (!this.discovery.listingCache.hasListing(this.absolutePath(cwd, directory)) &&
				++coldParents >= IGNORED_COLD_PARENT_LIMIT) return undefined;
		}
		const directories = [...parents];
		// 祖先链按目录粒度检查一次；父目录自身由 list() 的 lstat 拒绝 symlink。
		// 根目录（空键）没有相对路径形式，不能传给路径校验。
		const guardedDirectories = directories.filter((directory) => directory !== "");
		await assertNoSymlinkParents(cwd, guardedDirectories);
		const listings = new Map<string, {
			readonly dev: bigint;
			readonly ino: bigint;
			readonly kinds: Map<string, "directory" | "file" | "symlink" | "other">;
		}>();
		for (const directory of directories) {
			const listing = await this.discovery.listingCache.list(this.absolutePath(cwd, directory));
			// 不稳定的枚举或仍处于 racy 窗口的列表不能作为类型证据。
			if (listing === undefined || !listing.stable || !listing.settled) return undefined;
			listings.set(directory, {
				dev: listing.dev,
				ino: listing.ino,
				kinds: new Map(listing.entries.map((entry) => [entry.name, entry.kind])),
			});
		}
		const kinds = paths.map((relativePath) => {
			const separator = relativePath.lastIndexOf("/");
			const directory = separator < 0 ? "" : relativePath.slice(0, separator);
			const name = separator < 0 ? relativePath : relativePath.slice(separator + 1);
			// 列表已证明不存在时按 absent 处理；调用方会跳过该路径。
			return listings.get(directory)?.kinds.get(name) ?? "absent";
		});
		// 复核以目录为单位，而不是为每条叶子重走祖先链。
		await assertNoSymlinkParents(cwd, guardedDirectories);
		for (const directory of directories) {
			const listing = listings.get(directory)!;
			const metadata = await lstat(this.absolutePath(cwd, directory), { bigint: true }).catch(() => undefined);
			if (
				metadata === undefined || metadata.isSymbolicLink() || !metadata.isDirectory() ||
				metadata.dev !== listing.dev || metadata.ino !== listing.ino
			) return undefined;
		}
		return kinds;
	}

	private absolutePath(cwd: string, relativeDirectory: string): string {
		return relativeDirectory === "" ? cwd : join(cwd, ...relativeDirectory.split("/"));
	}

	private async collectIgnoredPresentKindsFallback(
		cwd: string,
		paths: readonly string[],
	): Promise<readonly NativeMetadataEntry["kind"][]> {
		const result: NativeMetadataEntry["kind"][] = [];
		for (const batch of metadataPathBatches(paths, configuredMetadataBatchMaxPaths())) {
			await assertNoSymlinkParents(cwd, batch);
			const kinds = await mapConcurrentOrdered(batch, FILE_SYSTEM_INSPECTION_CONCURRENCY, async (relativePath) => {
				const metadata = await lstat(join(cwd, ...relativePath.split("/"))).catch((error) => {
					if (hasErrorCode(error, "ENOENT")) return null;
					throw error;
				});
				return metadata === null
					? "absent" as const
					: metadata.isFile() ? "file" as const
					: metadata.isSymbolicLink() ? "symlink" as const
					: "other" as const;
			});
			await assertNoSymlinkParents(cwd, batch);
			result.push(...kinds);
		}
		return result;
	}

	private async stageWorktree(
		cwd: string,
		environment: Readonly<Record<string, string | undefined>>,
		gitBacked: boolean,
		inclusions: readonly string[] | null,
		exclusions: readonly string[],
		exactExclusions: ReadonlySet<string>,
		cache: ReadonlyMap<string, CachedVisibleLeaf> | undefined,
		requestDirectory: string,
		diagnostic?: MutableCaptureDiagnostic,
		pathsFromCensus?: readonly string[],
	): Promise<StagedWorktree> {
		const leaves = await this.collectVisibleLeaves(
			cwd,
			environment,
			gitBacked,
			inclusions,
			exclusions,
			exactExclusions,
			requestDirectory,
			pathsFromCensus,
		);
		if (diagnostic !== undefined) diagnostic.visibleFilesInspected += leaves.length;
		const proof = inclusions?.length === 0 && cache !== undefined ? this.overflowLeafProofs.get(cache) : undefined;
		if (proof !== undefined) {
			try {
				const entries = await this.readTreeEntries(proof.gitDirectory, proof.treeId);
				const ids = new Map(entries.map((entry) => [entry.relativePath, entry.objectId]));
				if (leafProofDigest(leaves, ids) === proof.digest) {
					// 不把已丢失的 blob 当成命中；随后建树、忽略证明和最后一次现场复核仍照常执行。
					await this.checkStoredObjects(proof.gitDirectory, proof.treeId, entries);
					if (diagnostic !== undefined) diagnostic.cacheHits += leaves.length;
					return { leaves, objectIds: ids, verifiedAtNs: BigInt(Date.now()) * 1_000_000n };
				}
			} catch (error) { rethrowOperationFailure(error); }
		}
		const objectIds = new Map<string, string>();
		const uncached: VisibleLeaf[] = [];
		let cacheHits = 0;
		for (const leaf of leaves) {
			const cached = cache?.get(leaf.relativePath);
			if (
				leaf.cacheable && cached?.cacheable === true && cached.kind === leaf.kind &&
				cached.mode === leaf.mode && cached.fingerprint === leaf.fingerprint &&
				cached.verifiedAtNs > cached.changedAtNs + RACY_CLEAN_WINDOW_NS
			) {
				objectIds.set(leaf.relativePath, cached.objectId);
				cacheHits += 1;
			} else {
				uncached.push(leaf);
			}
		}
		const hashBatches = hashPathBatches(uncached.filter((leaf) => leaf.kind === "file"));
		const hashedFileLeaves = uncached.filter((leaf) => leaf.kind === "file");
		const hashedSymlinkCount = uncached.length - hashedFileLeaves.length;
		if (diagnostic !== undefined) {
			diagnostic.cacheHits += cacheHits;
			diagnostic.hashFilesPlanned += hashedFileLeaves.length;
			diagnostic.symlinksPlanned += hashedSymlinkCount;
			diagnostic.hashCommandsPlanned += hashBatches.length + hashedSymlinkCount;
			diagnostic.hashBytesPlanned = sumSaturated(diagnostic.hashBytesPlanned, hashedFileLeaves.reduce(
				(total, leaf) => sumSaturated(total, leaf.size ?? 0), 0,
			));
		}
		const hashedBatches = await mapConcurrentOrdered(hashBatches, HASH_BATCH_CONCURRENCY, async (batch) => {
			await this.assertVisibleLeavesUnchanged(cwd, batch);
			const output = await this.runGit([
				"hash-object",
				"-w",
				"--no-filters",
				"--",
				...batch.map((leaf) => leaf.relativePath),
			], { cwd, env: environment });
			const hashes = parseObjectIdLines(output, batch.length);
			const batchObjectIds = new Map(batch.map((leaf, index) => [leaf.relativePath, hashes[index]!]));
			await this.assertVisibleLeavesUnchanged(cwd, batch, undefined, batchObjectIds, environment);
			return batch.map((leaf, index) => [leaf.relativePath, hashes[index]!] as const);
		});
		for (const batch of hashedBatches) {
			for (const [relativePath, objectId] of batch) objectIds.set(relativePath, objectId);
		}
		for (const leaf of uncached) {
			if (leaf.kind !== "symlink") continue;
			await assertNoSymlinkEscape(cwd, leaf.relativePath);
			await this.assertVisibleLeafUnchanged(cwd, leaf);
			const linkText = await readlink(join(cwd, ...leaf.relativePath.split("/")), { encoding: "buffer" });
			decodeUtf8(linkText, "symlink target 不是可无损表示的 UTF-8");
			if (diagnostic !== undefined) {
				diagnostic.hashBytesPlanned = sumSaturated(diagnostic.hashBytesPlanned, linkText.byteLength);
			}
			const objectId = (await this.runGit(["hash-object", "-w", "--stdin"], {
				cwd,
				env: environment,
				stdin: linkText,
			})).trim();
			if (!isObjectId(objectId)) {
				throw new SnapshotStoreError("capture_failed", `文件对象 materialize 失败：${leaf.relativePath}`);
			}
			await assertNoSymlinkEscape(cwd, leaf.relativePath);
			await this.assertVisibleLeafUnchanged(cwd, leaf, objectId, environment);
			objectIds.set(leaf.relativePath, objectId);
		}
		return {
			leaves,
			objectIds,
			verifiedAtNs: BigInt(Date.now()) * 1_000_000n,
		};
	}

	private rememberVisibleLeaves(update: VisibleLeafCacheUpdate, treeId: string | null): void {
		const { gitDirectory, staged, inclusions } = update;
		const previous = this.visibleLeafCache.get(gitDirectory);
		const cache = inclusions !== null && inclusions.length === 0
			? new Map<string, CachedVisibleLeaf>()
			: new Map(previous);
		let available = VISIBLE_LEAF_CACHE_MAX_ENTRIES - (
			[...this.visibleLeafCache.entries()]
				.filter(([directory]) => directory !== gitDirectory)
				.reduce((total, [, entries]) => total + entries.size, 0) + cache.size
		);
		if (inclusions !== null && inclusions.length > 0) {
			for (const relativePath of cache.keys()) {
				if (inclusions.some((inclusion) => isPathAtOrBelow(inclusion, relativePath))) {
					cache.delete(relativePath);
					available += 1;
				}
			}
		}
		for (const leaf of staged.leaves) {
			const objectId = staged.objectIds.get(leaf.relativePath);
			if (objectId === undefined) continue;
			if ((leaf.size ?? 0) >= IDLE_MIN_BYTES) this.dedup.remember(relative(this.storesRoot, join(gitDirectory, "objects")), objectId);
			if (!leaf.cacheable) {
				if (cache.delete(leaf.relativePath)) available += 1;
				continue;
			}
			if (!cache.has(leaf.relativePath) && available <= 0) continue;
			if (!cache.has(leaf.relativePath)) available -= 1;
			cache.set(leaf.relativePath, { ...leaf, objectId, verifiedAtNs: staged.verifiedAtNs });
		}
		this.visibleLeafCache.set(gitDirectory, cache);
		if (treeId !== null && inclusions?.length === 0 && cache.size < staged.leaves.length &&
			staged.leaves.every((leaf) => staged.verifiedAtNs > leaf.changedAtNs + RACY_CLEAN_WINDOW_NS)) {
			const digest = leafProofDigest(staged.leaves, staged.objectIds);
			if (digest !== undefined) this.overflowLeafProofs.set(cache, { gitDirectory, treeId, digest });
		}
		for (const storeDirectory of this.trimVisibleLeafCache()) {
			this.leafCacheDirtyDirectories.add(storeDirectory);
		}
		if (!samePersistedLeafCache(previous, cache)) {
			this.leafCacheDirtyDirectories.add(storeDirectoryForGitDirectory(gitDirectory));
		}
	}

	private trimVisibleLeafCache(): Set<string> {
		let count = [...this.visibleLeafCache.values()].reduce((total, cache) => total + cache.size, 0);
		const changedDirectories = new Set<string>();
		while (count > VISIBLE_LEAF_CACHE_MAX_ENTRIES) {
			let removed = false;
			for (const [gitDirectory, cache] of this.visibleLeafCache) {
				const oldest = cache.keys().next().value as string | undefined;
				if (oldest === undefined) continue;
				cache.delete(oldest);
				count -= 1;
				changedDirectories.add(storeDirectoryForGitDirectory(gitDirectory));
				removed = true;
				break;
			}
			if (!removed) break;
		}
		return changedDirectories;
	}

	/** 从 storeDirectory 读取持久化叶子缓存并合并进内存；进程内已有条目优先。 */
	private async loadPersistedLeafCache(storeDirectory: string): Promise<void> {
		if (this.leafCacheDirectoriesLoaded.has(storeDirectory)) return;
		this.leafCacheDirectoriesLoaded.add(storeDirectory);
		let file: unknown;
		try {
			const metadata = await lstat(join(storeDirectory, LEAF_CACHE_FILE));
			if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > VISIBLE_LEAF_CACHE_MAX_FILE_BYTES) return;
			file = JSON.parse(await readFile(join(storeDirectory, LEAF_CACHE_FILE), "utf8"));
		} catch {
			return; // 缺失或损坏：忽略，本次 capture 走冷路径并重建缓存。
		}
		if (!isPersistedLeafCacheFile(file)) return;
		const prefix = `${storeDirectory}${sep}`;
		let remaining = VISIBLE_LEAF_CACHE_MAX_ENTRIES -
			[...this.visibleLeafCache.values()].reduce((total, cache) => total + cache.size, 0);
		for (const [gitDirectory, entries] of Object.entries(file.entries)) {
			if (remaining <= 0) break;
			if (!gitDirectory.startsWith(prefix) || this.visibleLeafCache.has(gitDirectory)) continue;
			const cache = new Map<string, CachedVisibleLeaf>();
			for (const [relativePath, entry] of Object.entries(entries)) {
				if (remaining <= 0) break;
				cache.set(relativePath, {
					relativePath,
					kind: entry.kind,
					mode: entry.mode,
					fingerprint: entry.fingerprint,
					stableFingerprint: entry.stableFingerprint,
					cacheable: entry.cacheable,
					changedAtNs: BigInt(entry.changedAtNs),
					objectId: entry.objectId,
					verifiedAtNs: BigInt(entry.verifiedAtNs),
				});
				remaining -= 1;
			}
			this.visibleLeafCache.set(gitDirectory, cache);
		}
	}

	/** 把当前 storeDirectory 范围内的叶子缓存原子写入磁盘（best-effort）。 */
	private async persistLeafCache(storeDirectory: string): Promise<void> {
		if (!this.leafCacheDirtyDirectories.has(storeDirectory)) return;
		const prefix = `${storeDirectory}${sep}`;
		const entries: Record<string, Record<string, PersistedLeafCacheEntry>> = {};
		for (const [gitDirectory, cache] of this.visibleLeafCache) {
			if (!gitDirectory.startsWith(prefix)) continue;
			const rootEntries: Record<string, PersistedLeafCacheEntry> = {};
			for (const [relativePath, leaf] of cache) {
				rootEntries[relativePath] = {
					kind: leaf.kind,
					mode: leaf.mode,
					fingerprint: leaf.fingerprint,
					stableFingerprint: leaf.stableFingerprint,
					cacheable: leaf.cacheable,
					objectId: leaf.objectId,
					changedAtNs: leaf.changedAtNs.toString(),
					verifiedAtNs: leaf.verifiedAtNs.toString(),
				};
			}
			entries[gitDirectory] = rootEntries;
		}
		try {
			// 用普通 JSON 序列化（非 canonicalJson）：缓存只在本机消费，避免大规模排序开销。
			await writeBytesAtomic(
				join(storeDirectory, LEAF_CACHE_FILE),
				Buffer.from(JSON.stringify({ schemaVersion: 1, entries }), "utf8"),
				0o600,
			);
			this.leafCacheDirtyDirectories.delete(storeDirectory);
		} catch {
			// 缓存写入是 best-effort：失败只影响下次性能，不影响正确性。
		}
	}

	private async assertVisibleLeavesUnchanged(
		cwd: string,
		leaves: readonly VisibleLeaf[],
		requestDirectory?: string,
		expectedObjectIds?: ReadonlyMap<string, string>,
		environment?: Readonly<Record<string, string | undefined>>,
	): Promise<void> {
		if (leaves.length === 0) return;
		const paths = leaves.map((leaf) => leaf.relativePath);
		if (requestDirectory !== undefined) {
			// 分批 inspect 只核验当前批次祖先；全部可见路径必须在批次前后各包一层父目录检查。
			await assertNoSymlinkParents(cwd, paths);
			const inspected = await this.inspectNativeMetadataBatches(cwd, paths, requestDirectory);
			if (inspected !== undefined) {
				const contentChecks: VisibleLeaf[] = [];
				for (let index = 0; index < leaves.length; index += 1) {
					const leaf = leaves[index]!;
					const metadata = nativeVisibleLeafMetadata(inspected[index]!);
					if (metadata === null || visibleLeafStableFingerprint(metadata) !== leaf.stableFingerprint) {
						throw new SnapshotStoreError("capture_failed", `捕获期间工作区叶子已变化：${leaf.relativePath}`);
					}
					if (visibleLeafFingerprint(metadata) !== leaf.fingerprint) contentChecks.push(leaf);
				}
				await mapConcurrentOrdered(contentChecks, FILE_SYSTEM_INSPECTION_CONCURRENCY, (leaf) =>
					this.assertVisibleLeafContentUnchanged(
						cwd,
						leaf,
						expectedObjectIds?.get(leaf.relativePath),
						environment,
					));
				await assertNoSymlinkParents(cwd, paths);
				return;
			}
			await mapConcurrentOrdered(leaves, FILE_SYSTEM_INSPECTION_CONCURRENCY, (leaf) =>
				this.assertVisibleLeafUnchanged(
					cwd,
					leaf,
					expectedObjectIds?.get(leaf.relativePath),
					environment,
				));
			await assertNoSymlinkParents(cwd, paths);
			return;
		}
		await assertNoSymlinkParents(cwd, paths);
		await mapConcurrentOrdered(leaves, FILE_SYSTEM_INSPECTION_CONCURRENCY, (leaf) =>
			this.assertVisibleLeafUnchanged(
				cwd,
				leaf,
				expectedObjectIds?.get(leaf.relativePath),
				environment,
			));
	}

	private async assertVisibleLeafUnchanged(
		cwd: string,
		leaf: VisibleLeaf,
		expectedObjectId?: string,
		environment?: Readonly<Record<string, string | undefined>>,
	): Promise<void> {
		const metadata = await lstat(join(cwd, ...leaf.relativePath.split("/")), { bigint: true }).catch((error) => {
			if (hasErrorCode(error, "ENOENT")) return null;
			throw error;
		});
		if (metadata === null) {
			throw new SnapshotStoreError("capture_failed", `捕获期间工作区叶子已变化：${leaf.relativePath}`);
		}
		const visibleMetadata = visibleLeafMetadataFromStats(metadata);
		if (visibleLeafFingerprint(visibleMetadata) === leaf.fingerprint) return;
		if (visibleLeafStableFingerprint(visibleMetadata) !== leaf.stableFingerprint) {
			throw new SnapshotStoreError("capture_failed", `捕获期间工作区叶子已变化：${leaf.relativePath}`);
		}
		// 首次 hash 前还没有可信对象 ID；稳定元数据不变时先继续，hash 后再做内容证明。
		if (expectedObjectId === undefined || environment === undefined) return;
		await this.assertVisibleLeafContentUnchanged(cwd, leaf, expectedObjectId, environment);
	}

	/** ctime 单独变化时重新核验内容，并确认内容核验期间稳定元数据没有漂移。 */
	private async assertVisibleLeafContentUnchanged(
		cwd: string,
		leaf: VisibleLeaf,
		expectedObjectId: string | undefined,
		environment: Readonly<Record<string, string | undefined>> | undefined,
	): Promise<void> {
		if (expectedObjectId === undefined || environment === undefined) {
			throw new SnapshotStoreError("capture_failed", `捕获期间工作区叶子已变化：${leaf.relativePath}`);
		}
		let objectId: string;
		if (leaf.kind === "symlink") {
			await assertNoSymlinkEscape(cwd, leaf.relativePath);
			const linkText = await readlink(join(cwd, ...leaf.relativePath.split("/")), { encoding: "buffer" });
			decodeUtf8(linkText, "symlink target 不是可无损表示的 UTF-8");
			objectId = (await this.runGit(["hash-object", "--stdin"], {
				cwd,
				env: environment,
				stdin: linkText,
			})).trim();
		} else {
			objectId = (await this.runGit(["hash-object", "--no-filters", "--", leaf.relativePath], {
				cwd,
				env: environment,
			})).trim();
		}
		if (!isObjectId(objectId) || objectId !== expectedObjectId) {
			throw new SnapshotStoreError("capture_failed", `捕获期间工作区叶子已变化：${leaf.relativePath}`);
		}
		const finalMetadata = await lstat(join(cwd, ...leaf.relativePath.split("/")), { bigint: true }).catch((error) => {
			if (hasErrorCode(error, "ENOENT")) return null;
			throw error;
		});
		if (
			finalMetadata === null ||
			visibleLeafStableFingerprint(visibleLeafMetadataFromStats(finalMetadata)) !== leaf.stableFingerprint
		) {
			throw new SnapshotStoreError("capture_failed", `捕获期间工作区叶子已变化：${leaf.relativePath}`);
		}
	}

	private async queryVisibleLeafPaths(
		cwd: string,
		environment: Readonly<Record<string, string | undefined>>,
		gitBacked: boolean,
		inclusions: readonly string[] | null,
		exclusions: readonly string[],
		exactExclusions: ReadonlySet<string>,
		excludeDeleted = false,
	): Promise<string[]> {
		if (inclusions === null || exclusions.includes(".")) return [];
		const pathspecs = inclusions.length === 0 ? ["."] : inclusions.map(literalPathspec);
		for (const excluded of exclusions) pathspecs.push(excludeLiteralPathspec(excluded));
		const queryEnvironment = gitBacked ? sourceGitEnvironment() : environment;
		// 同一次 index 查询返回可见项和已删除项；-t 的 R 记录会抵消同名的缓存项。
		const tagged = gitBacked && excludeDeleted;
		const output = await this.runGitBytes([
			...(gitBacked ? ["-c", "core.fsmonitor=false"] : []),
			"ls-files", ...(gitBacked ? ["--cached"] : []), "--others", "--exclude-standard",
			...(tagged ? ["--deleted", "-t"] : []), "-z", "--", ...pathspecs,
		], { cwd, env: queryEnvironment });
		return parseNulPaths(output, tagged).filter((relativePath) =>
			!exclusions.some((excluded) => isPathAtOrBelow(excluded, relativePath)) &&
			!exactExclusions.has(relativePath));
	}

	private async collectVisibleLeaves(
		cwd: string,
		environment: Readonly<Record<string, string | undefined>>,
		gitBacked: boolean,
		inclusions: readonly string[] | null,
		exclusions: readonly string[],
		exactExclusions: ReadonlySet<string>,
		requestDirectory: string,
		pathsFromCensus?: readonly string[],
	): Promise<VisibleLeaf[]> {
		const paths = pathsFromCensus ?? await this.queryVisibleLeafPaths(
			cwd,
			environment,
			gitBacked,
			inclusions,
			exclusions,
			exactExclusions,
		);
		if (paths.length === 0) return [];
		// 分批 inspect 只核验当前批次祖先；全部可见路径必须在批次前后各包一层父目录检查。
		await assertNoSymlinkParents(cwd, paths);
		const nativeEntries = await this.inspectNativeMetadataBatches(cwd, paths, requestDirectory);
		const metadataEntries = nativeEntries === undefined
			? await this.collectVisibleLeafMetadataFallback(cwd, paths)
			: nativeEntries.map((entry) => nativeVisibleLeafMetadata(entry));
		await assertNoSymlinkParents(cwd, paths);
		const leaves: VisibleLeaf[] = [];
		for (let index = 0; index < paths.length; index += 1) {
			const relativePath = paths[index]!;
			const metadata = metadataEntries[index]!;
			if (metadata === null) continue;
			if (metadata.kind === "other") {
				throw new SnapshotStoreError("capture_failed", `不支持的工作区文件类型：${relativePath}`, { retryable: false });
			}
			const cacheable = visibleLeafMetadataCacheable(metadata);
			leaves.push({
				relativePath,
				kind: metadata.kind,
				size: Number(metadata.size > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : metadata.size),
				mode: metadata.kind === "symlink"
					? 0o120000
					: (metadata.mode & 0o111n) === 0n ? 0o100644 : 0o100755,
				fingerprint: visibleLeafFingerprint(metadata),
				stableFingerprint: visibleLeafStableFingerprint(metadata),
				changedAtNs: metadata.mtimeNs > metadata.ctimeNs ? metadata.mtimeNs : metadata.ctimeNs,
				cacheable,
			});
		}
		return leaves;
	}

	private async collectVisibleLeafMetadataFallback(
		cwd: string,
		paths: readonly string[],
	): Promise<readonly (VisibleLeafMetadata | null)[]> {
		await assertNoSymlinkParents(cwd, paths);
		return mapConcurrentOrdered(paths, FILE_SYSTEM_INSPECTION_CONCURRENCY, async (relativePath) => {
			relativeSafePath(cwd, relativePath);
			const metadata = await lstat(join(cwd, ...relativePath.split("/")), { bigint: true }).catch((error) => {
				if (hasErrorCode(error, "ENOENT")) return null;
				throw error;
			});
			return metadata === null ? null : visibleLeafMetadataFromStats(metadata);
		});
	}

	private async validateIgnoreQuery(
		cwd: string,
		environment: Readonly<Record<string, string | undefined>>,
		gitBacked: boolean,
	): Promise<void> {
		// check-ignore 是探针：只验证忽略查询机制在当前 cwd 可用，不产生数据。
		// 同一进程内同一 cwd 的 git 环境不会变，重复启动进程没有任何信息价值；
		// 小工作区里这个固定开销占比很高。失败不缓存，仍会在下次重试。
		const cacheKey = `${cwd}\0${gitBacked ? "1" : "0"}`;
		if (this.validatedIgnoreQueries.has(cacheKey)) return;
		try {
			await this.runGit([
				...(gitBacked ? ["-c", "core.fsmonitor=false"] : []),
				"check-ignore",
				"--quiet",
				"--no-index",
				"--",
				".gitignore",
			], { cwd, env: gitBacked ? sourceGitEnvironment() : environment });
		} catch (error) {
			if (gitExitCode(error) !== 1) {
				throw error;
			}
		}
		this.validatedIgnoreQueries.add(cacheKey);
	}

	private async ensurePrivateRepository(gitDirectory: string, getTemplate?: () => Promise<string>): Promise<void> {
		try {
			const metadata = await lstat(join(gitDirectory, "objects"));
			if (metadata.isDirectory()) {
				await this.configurePrivateRepository(gitDirectory);
				return;
			}
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) {
				throw error;
			}
		}
		await mkdir(dirname(gitDirectory), { recursive: true });
		// Git 不覆盖旧库配置；只有排他建成的新目录才可依靠模板一次装好两个配置项。
		const fresh = getTemplate !== undefined && await mkdir(gitDirectory, { mode: 0o700 }).then(() => true, (error) => {
			if (hasErrorCode(error, "EEXIST")) return false;
			throw error;
		});
		if (process.platform === "win32" && !getTemplate) await mkdir(gitDirectory, { recursive: true, mode: 0o700 });
		const template = fresh ? [`--template=${await getTemplate!()}`] : [];
		await this.runGit(["init", "--bare", "--quiet", ...template, gitDirectory], { env: cleanGitEnvironment() });
		this.visibleLeafCache.delete(gitDirectory);
		if (fresh) this.configuredPrivateRepositories.add(gitDirectory);
		else {
			this.configuredPrivateRepositories.delete(gitDirectory);
			await this.configurePrivateRepository(gitDirectory);
		}
	}

	private async configurePrivateRepository(gitDirectory: string): Promise<void> {
		if (this.configuredPrivateRepositories.has(gitDirectory)) return;
		const environment = cleanGitEnvironment();
		await this.runGit(["--git-dir", gitDirectory, "config", "gc.auto", "0"], { env: environment });
		await this.runGit(["--git-dir", gitDirectory, "config", "maintenance.auto", "false"], { env: environment });
		this.configuredPrivateRepositories.add(gitDirectory);
	}

	private async assertNoAlternates(gitDirectory: string): Promise<void> {
		try {
			await lstat(join(gitDirectory, "objects", "info", "alternates"));
			throw new SnapshotStoreError("object_missing", "私有 Git object database 不能使用 alternates");
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) {
				throw error;
			}
		}
	}

	/** 文件表已重算逻辑树；没有文件表的旧记录才需要从 Git 枚举。 */
	private async versionEntries(git: string, root: SnapshotRoot, paths?: readonly string[]) {
		const versions = this.fileVersions.get(root);
		if (!versions) return this.readTreeEntries(git, root.treeId!, paths);
		const scope = paths && new Set(paths.map(path => relativeSafePath("/", path)));
		const entries = [...versions.values()];
		return scope ? entries.filter(e => treeScopeContains(scope, e.relativePath)) : entries;
	}

	private async readTreeEntries(
		gitDirectory: string,
		treeId: string,
		rootScopePaths?: readonly string[],
	): Promise<CapturedTreeEntry[]> {
		const scope = rootScopePaths === undefined
			? undefined
			: [...new Set(rootScopePaths.map((path) => relativeSafePath("/", path)))].sort(comparePaths);
		const key = `${gitDirectory}\0${treeId}\0${scope === undefined ? "*" : checksum(canonicalJson(scope))}`;
		const cached = this.treeEntriesCache.get(key);
		if (cached !== undefined) {
			this.treeEntriesCache.delete(key);
			this.treeEntriesCache.set(key, cached);
			return cached;
		}
		const pending = (async () => {
			// 小型平坦 tree 只有根 tree 和直属 blob；作用域筛选不遮蔽任何中间 tree 的磁盘读取。
			const completeKey = `${gitDirectory}\0${treeId}\0*`;
			const complete = scope === undefined || scope.length > 128 ? undefined : this.treeEntriesCache.get(completeKey);
			if (complete !== undefined && (this.treeEntryCounts.get(completeKey) ?? Infinity) <= 512) {
				const all = await complete;
				if (all.every((entry) => !entry.relativePath.includes("/"))) {
					const set = new Set(scope);
					return all.filter((entry) => treeScopeContains(set, entry.relativePath));
				}
			}
			const queryScope = scope === undefined || scope.length < TREE_SCOPE_COMPACT_MIN_PATHS
				? scope
				: await this.compactTreeQueryScope(gitDirectory, treeId, scope);
			const output = await this.runPrivateGitBytes(gitDirectory, [
				"ls-tree", "-r", "-l", "-z", treeId,
				...(queryScope === undefined ? [] : ["--", ...queryScope.map(literalPathspec)]),
			]);
			const scopeSet = queryScope === scope ? undefined : new Set(scope);
			// 查询范围合并只是优化提示；缓存和 path ownership 仍受原始 scope 约束。
			const entries = parseTreeEntries(output).filter((entry) =>
				scopeSet === undefined || treeScopeContains(scopeSet, entry.relativePath));
			this.rememberTreeMembership(gitDirectory, treeId, entries);
			return entries;
		})();
		this.treeEntriesCache.set(key, pending);
		while (this.treeEntriesCache.size > TREE_CACHE_LIMIT) {
			const oldest = this.treeEntriesCache.keys().next().value as string | undefined;
			if (oldest === undefined || oldest === key) break;
			this.dropTreeEntriesCache(oldest);
		}
		try {
			const entries = await pending;
			this.cacheTreeEntries(key, pending, entries.length);
			return entries;
		} catch (error) {
			if (this.treeEntriesCache.get(key) === pending) this.dropTreeEntriesCache(key);
			throw error;
		}
	}

	private rememberTreeMembership(gitDirectory: string, treeId: string, entries: readonly CapturedTreeEntry[]): void {
		for (const entry of entries) {
			const membershipKey = treeBlobMembershipKey(gitDirectory, treeId, entry.relativePath);
			this.treeBlobMembership.delete(membershipKey);
			this.treeBlobMembership.set(membershipKey, entry.objectId);
		}
		while (this.treeBlobMembership.size > TREE_BLOB_MEMBERSHIP_LIMIT) {
			const oldest = this.treeBlobMembership.keys().next().value as string | undefined;
			if (oldest === undefined) break;
			this.treeBlobMembership.delete(oldest);
		}
	}

	private cacheTreeEntries(key: string, pending: Promise<CapturedTreeEntry[]>, count: number): void {
		if (this.treeEntriesCache.get(key) !== pending) return;
		if (count > TREE_CACHE_ENTRY_LIMIT) {
			this.dropTreeEntriesCache(key);
			return;
		}
		const previous = this.treeEntryCounts.get(key) ?? 0;
		this.treeEntryCounts.set(key, count);
		this.treeEntriesCachedCount += count - previous;
		while (this.treeEntriesCache.size > TREE_CACHE_LIMIT || this.treeEntriesCachedCount > TREE_CACHE_ENTRY_LIMIT) {
			const oldestKey = this.treeEntriesCache.keys().next().value as string | undefined;
			if (oldestKey === undefined || oldestKey === key) break;
			this.dropTreeEntriesCache(oldestKey);
		}
	}

	private dropTreeEntriesCache(key: string): void {
		this.treeEntriesCache.delete(key);
		this.treeEntriesCachedCount -= this.treeEntryCounts.get(key) ?? 0;
		this.treeEntryCounts.delete(key);
	}

	private async compactTreeQueryScope(
		gitDirectory: string,
		treeId: string,
		scope: readonly string[],
	): Promise<readonly string[] | undefined> {
		// 只探测 scope 的公共父目录，避免为合并路径而遍历无关子树。
		let parent = scope[0]!.slice(0, Math.max(0, scope[0]!.lastIndexOf("/")));
		for (const path of scope) {
			while (parent !== "" && !path.startsWith(`${parent}/`)) {
				parent = parent.slice(0, Math.max(0, parent.lastIndexOf("/")));
			}
		}
		let output: Uint8Array;
		try {
			output = await this.runGitBytes([
				"ls-tree", "-r", "--name-only", "-z", treeId,
				...(parent === "" ? [] : ["--", literalPathspec(parent)]),
			], {
				env: privateObjectEnvironment(gitDirectory),
				// 稀疏 scope 不应为优化提示枚举无界 tree；超限后使用原始精确查询。
				stdoutLimit: Math.min(TREE_SCOPE_PROBE_MAX_BYTES,
					Math.max(64 * 1024, scope.reduce((bytes, path) => bytes + Buffer.byteLength(path) + 1, 0) * 4)),
			});
		} catch (error) {
			if (error instanceof GitRunError && (error.code === "git_output_limit" || error.code === "git_failed")) return scope;
			throw error;
		}
		let paths: string[];
		try {
			paths = splitNulRecords(output).map((record) => relativeSafePath("/", decodeUtf8(record)));
		} catch {
			// 提示不能扩大校验范围：范围外的非法路径仍由原始精确查询处理。
			return scope;
		}
		const included = new Set(scope);
		const blocked = new Set<string>();
		// 未探测的祖先不能用作合并目标。
		if (parent !== "") {
			blocked.add(".");
			for (let end = parent.indexOf("/"); end >= 0; end = parent.indexOf("/", end + 1)) {
				blocked.add(parent.slice(0, end));
			}
		}
		for (const path of paths) {
			if (treeScopeContains(included, path)) continue;
			blocked.add(".");
			for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1)) {
				blocked.add(path.slice(0, end));
			}
		}
		if (!blocked.has(".")) return undefined;
		const compacted = new Set<string>();
		for (const path of scope) {
			let candidate = path;
			for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1)) {
				const parent = path.slice(0, end);
				if (!blocked.has(parent)) { candidate = parent; break; }
			}
			compacted.add(candidate);
		}
		return [...compacted].sort(comparePaths);
	}

	/** 默认检查全部对象；预读模式返回仍须从磁盘读取并校验的冷 blob。 */
	private async checkStoredObjects(
		gitDirectory: string,
		treeId: string | null,
		entries: readonly CapturedTreeEntry[],
		preloadBlobs = false,
	): Promise<CapturedTreeEntry[]> {
		const unique = new Map(entries.map((entry) => [entry.objectId, entry]));
		const toRead: CapturedTreeEntry[] = [];
		const toCheck: string[] = [];
		for (const entry of unique.values()) {
			if (preloadBlobs && !this.blobCache.has(blobCacheKey(gitDirectory, entry.objectId))) {
				toRead.push(entry);
			} else {
				toCheck.push(entry.objectId);
			}
		}
		// 冷 blob 由 --batch 的 ID、类型、长度和完整响应校验建立证据；
		// 缓存命中的 blob 仍查磁盘，避免内存内容掩盖对象缺失。分组只做一次。
		const expected = [
			...(treeId ? [{ objectId: treeId, type: "tree" }] : []),
			...toCheck.map((objectId) => ({ objectId, type: "blob" })),
		];
		if (!expected.length) return toRead;
		const output = await this.runGit(["cat-file", "--batch-check"], {
			env: privateObjectEnvironment(gitDirectory),
			stdin: `${expected.map((object) => object.objectId).join("\n")}\n`,
		});
		const lines = output.endsWith("\n") ? output.slice(0, -1).split("\n") : output.split("\n");
		if (lines.length !== expected.length) throw new Error("Git object batch-check 输出数量不匹配");
		for (let index = 0; index < expected.length; index += 1) {
			const object = expected[index]!;
			const expectedSize = unique.get(object.objectId)?.size;
			const match = lines[index]!.match(/^([0-9a-f]{40,64}) (blob|tree) ([0-9]+)$/);
			if (
				match === null ||
				match[1] !== object.objectId ||
				match[2] !== object.type ||
				!Number.isSafeInteger(Number(match[3])) ||
				(expectedSize !== undefined && Number(match[3]) !== expectedSize)
			) {
				throw new Error(`Git object batch-check 校验失败：${object.objectId}`);
			}
		}
		// 调用方不能再次按缓存过滤：即使其他请求已填入缓存，仍须完成这次磁盘校验。
		return toRead;
	}

	private async preloadBlobBytes(
		gitDirectory: string,
		entries: readonly CapturedTreeEntry[],
	): Promise<void> {
		const unique = new Map<string, CapturedTreeEntry>();
		for (const entry of entries) {
			if (!this.blobCache.has(blobCacheKey(gitDirectory, entry.objectId))) unique.set(entry.objectId, entry);
		}
		await this.readBlobBatches(gitDirectory, [...unique.values()]);
	}

	private async readBlobBatches(gitDirectory: string, entries: readonly CapturedTreeEntry[]): Promise<void> {
		const remaining: CapturedTreeEntry[] = [];
		for (const entry of entries) {
			if (entry.size >= LARGE_BLOB && entry.mode !== 0o120000) {
				const blob = await this.stageGitBlob(gitDirectory, entry.objectId, entry.size);
				await blob.close();
				continue;
			}
			remaining.push(entry);
		}
		const batches = blobReadBatches(remaining);
		// 只并行小批次：两个在途 payload 合计不超过原来的单批字节预算。
		// 存在大批次或超限单文件时保持串行，失败后等待所有在途任务退出。
		const concurrency = batches.every((batch) =>
			batch.reduce((bytes, entry) => bytes + entry.size, 0) <= BLOB_BATCH_MAX_BYTES / 2) ? 2 : 1;
		await mapConcurrentOrdered(batches, concurrency, async (batch) => {
			const loaded = parseBatchBlobOutput(
				await this.runGitBytes(["cat-file", "--batch"], {
					env: privateObjectEnvironment(gitDirectory),
					stdin: `${batch.map((entry) => entry.objectId).join("\n")}\n`,
				}),
				batch,
			);
			for (const [objectId, bytes] of loaded) this.rememberBlobBytes(gitDirectory, objectId, bytes);
		});
	}

	private async readBlobText(gitDirectory: string, objectId: string): Promise<string> {
		return decodeUtf8(
			await this.readBlobBytes(gitDirectory, objectId),
			"symlink target 不是可无损表示的 UTF-8",
		);
	}

	private async readBlobBytes(gitDirectory: string, objectId: string): Promise<Uint8Array> {
		const key = blobCacheKey(gitDirectory, objectId);
		const cached = this.blobCache.get(key);
		if (cached !== undefined) {
			this.blobCache.delete(key);
			this.blobCache.set(key, cached);
			return cached.promise;
		}
		const entry: CachedBlob = {
			promise: this.runPrivateGitBytes(gitDirectory, ["cat-file", "blob", objectId]),
			size: 0,
		};
		this.blobCache.set(key, entry);
		try {
			const bytes = await entry.promise;
			this.finishBlobCacheEntry(key, entry, bytes.byteLength);
			return bytes;
		} catch (error) {
			if (this.blobCache.get(key) === entry) this.blobCache.delete(key);
			throw error;
		}
	}

	private rememberBlobBytes(gitDirectory: string, objectId: string, bytes: Uint8Array): void {
		const key = blobCacheKey(gitDirectory, objectId);
		if (this.blobCacheMaxBytes === 0 || this.blobCache.has(key) || bytes.byteLength > this.blobCacheMaxBytes) return;
		const entry: CachedBlob = { promise: Promise.resolve(bytes), size: 0 };
		this.blobCache.set(key, entry);
		this.finishBlobCacheEntry(key, entry, bytes.byteLength);
	}

	private finishBlobCacheEntry(key: string, entry: CachedBlob, size: number): void {
		if (this.blobCache.get(key) !== entry) return;
		if (this.blobCacheMaxBytes === 0 || size > this.blobCacheMaxBytes) {
			this.blobCache.delete(key);
			return;
		}
		entry.size = size;
		this.blobCacheBytes += size;
		while (this.blobCacheBytes > this.blobCacheMaxBytes || this.blobCache.size > BLOB_CACHE_MAX_ENTRIES) {
			const oldestKey = this.blobCache.keys().next().value as string | undefined;
			if (oldestKey === undefined) break;
			const oldest = this.blobCache.get(oldestKey)!;
			this.blobCache.delete(oldestKey);
			this.blobCacheBytes -= oldest.size;
		}
	}

	private runPrivateGit(gitDirectory: string, args: readonly string[]): Promise<string> {
		return this.runGit(args, { env: privateObjectEnvironment(gitDirectory) });
	}

	private runPrivateGitBytes(gitDirectory: string, args: readonly string[]): Promise<Uint8Array> {
		return this.runGitBytes(args, { env: privateObjectEnvironment(gitDirectory) });
	}

	private async runGit(args: readonly string[], options: GitRunOptions = {}): Promise<string> {
		const budgeted = injectOperationBudget(options);
		const result = await this.git.run(args, budgeted);
		if (result.killed) {
			throw new OperationError(result.timedOut ? "operation_timeout" : "operation_cancelled",
				gitStoppedMessage(result.timedOut, budgeted.timeoutMs));
		}
		return result.stdout;
	}

	private async runGitBytes(args: readonly string[], options: GitRunOptions = {}): Promise<Uint8Array> {
		const budgeted = injectOperationBudget(options);
		const result = await this.git.run(args, budgeted);
		if (result.killed) {
			throw new OperationError(result.timedOut ? "operation_timeout" : "operation_cancelled",
				gitStoppedMessage(result.timedOut, budgeted.timeoutMs));
		}
		return result.stdoutBytes;
	}

	private async assertTopology(
		expected: RootTopology,
		message: string,
		reason: RootDiscoveryReason,
	): Promise<void> {
		const actual = await this.discovery.discover(expected.workspaceIdentity, reason);
		const rootKindsMatch = actual.roots.length === expected.roots.length && actual.roots.every((root, index) => {
			const expectedRoot = expected.roots[index];
			return expectedRoot !== undefined &&
				root.relativeRoot === expectedRoot.relativeRoot &&
				root.gitBacked === expectedRoot.gitBacked;
		});
		if (
			actual.workspaceIdentity !== expected.workspaceIdentity ||
			actual.fingerprint !== expected.fingerprint ||
			!rootKindsMatch
		) {
			throw new SnapshotStoreError("capture_failed", message);
		}
	}

	private async assertPrivateStore(workspaceIdentity: string): Promise<void> {
		const targets = [this.storeRoot, this.storesRoot];
		if (this.home && isWithin(workspaceIdentity, this.storeRoot)) {
			await this.home.check();
			if (!this.home.coversStore(workspaceIdentity, this.storeRoot, this.ignoredPaths) ||
				await prospectiveCanonicalPath(this.storesRoot) !== this.storesRoot) {
				throw new SnapshotStoreError("capture_failed", "主目录私有库未隔离或已重定向", { retryable: false });
			}
			await mkdir(this.storesRoot, { recursive: true, mode: 0o700 });
			if (await realpath(this.storesRoot) !== this.storesRoot) throw new Error("主目录私有库已重定向");
			return;
		}
		if (targets.some((target) => isWithin(workspaceIdentity, target))) {
			throw new SnapshotStoreError("capture_failed", "私有 store 不能位于 workspace 内", { retryable: false });
		}
		const prospectiveTargets = await Promise.all(targets.map(prospectiveCanonicalPath));
		if (prospectiveTargets.some((target) => isWithin(workspaceIdentity, target))) {
			throw new SnapshotStoreError("capture_failed", "私有 store 不能位于 workspace 内", { retryable: false });
		}

		await mkdir(this.storesRoot, { recursive: true });
		const canonicalTargets = await Promise.all(targets.map((target) => realpath(target)));
		if (canonicalTargets.some((target) => isWithin(workspaceIdentity, target))) {
			throw new SnapshotStoreError("capture_failed", "私有 store 不能位于 workspace 内", { retryable: false });
		}
	}

	/** Git 与文件后端共用清单格式、原子发布、持久 pin 和 GC 锁。 */
	protected async withCaptureStoreLock<T>(workspace: string, capture: () => Promise<T>): Promise<T> {
		await this.assertPrivateStore(workspace);
		return this.lock.withLock(`snapshot-store:${await prospectiveCanonicalPath(this.storesRoot)}`, capture);
	}

	/** 放行输入后只允许重发已冻结的私有内容；其他采集由外层在原窗口内重试，避免嵌套放大。 */
	protected async commitManifest(directory: string, retry?: { captureStats?: CaptureStats }, persistObjects?: () => Promise<void>,
		manifest?: { path: string; bytes: Uint8Array }): Promise<void> {
		const publish = async () => {
			const ready = persistObjects === undefined ? this.touchStore(directory)
				: allCompleted([persistObjects(), this.touchStore(directory)]);
			if (!manifest) { await ready; return; }
			// 先刷临时文件，依赖对象与 GC 元数据耐久后才发布名字；失败也等整批退出。
			await allCompleted([ready, writeContentAddressed(manifest.path, manifest.bytes, 0o600, {
				beforeLink: () => ready, deferDirectorySync: true,
			})]);
			// 上次可能止于 link 之后。即使重试命中相同字节，也必须重新确认目录耐久。
			await fsyncDirectory(dirname(manifest.path));
		};
		return retry ? withCaptureRetry(publish, { phase: "publish", stats: retry.captureStats }) : publish();
	}

	protected async publishManifest(topology: Pick<RootTopology, "workspaceIdentity" | "fingerprint"> & { roots: readonly RootTopologyIdentity[] },
		roots: SnapshotRoot[], coverage: string,
		persistObjects?: () => Promise<void>, reuse = true, scope?: readonly string[], retry?: { captureStats?: CaptureStats }): Promise<SnapshotManifest> {
		const storeDirectory = this.storeDirectory(topology);
		const scopePaths = scope?.length && coverage !== COMPLETE_COVERAGE ? Object.freeze([...new Set(scope)].sort()) : undefined;
		// 摘要仅查找近期候选。仍须重读磁盘、比较完整路径并完成这次捕获的对象持久化。
		const key = checksum(canonicalJson({ workspace: topology.workspaceIdentity, topology: topology.fingerprint, coverage, recorded: !!scopePaths,
			roots: roots.map(({ ignoredPresentPaths: _, ...metadata }) => metadata) }));
		const previous = this.recentManifestIds.get(key);
		if (reuse && previous) {
			const disk = await this.loadManifest(previous, { immutable: true });
			if (sameWorkspaceSnapshot(disk, { ...disk, roots, coverage, workspaceIdentity: topology.workspaceIdentity,
				topologyFingerprint: topology.fingerprint })) {
				await this.commitManifest(storeDirectory, retry, persistObjects);
				// 工具取证用对象身份绑定本次观察到的 HEAD，不能把上次的对象实例再交给调用方。
				const snapshot = Object.freeze({ ...disk });
				this.validatedManifests.add(snapshot);
				return snapshot;
			}
		}
		const content = {
			schemaVersion: SCHEMA_VERSION as 1,
			workspaceIdentity: topology.workspaceIdentity,
			topologyFingerprint: topology.fingerprint,
			coverage,
			...(scopePaths && { scopePaths }),
			roots,
			createdAt: new Date(this.clock()).toISOString(),
		};
		let manifestId = checksum(canonicalJson(content)) as ManifestId;
		// 禁止复用的相邻边界可能在同一毫秒发布，尤其是两侧都投影成空树时。
		if (!reuse && manifestId === previous) {
			content.createdAt = new Date(Date.parse(content.createdAt) + 1).toISOString();
			manifestId = checksum(canonicalJson(content)) as ManifestId;
		}
		const manifest: SnapshotManifest = { ...content, manifestId };
		assertManifest(manifest);

		const manifestPath = join(storeDirectory, "manifests", `${manifestId}${MANIFEST_SUFFIX}`);
		const { bytes, stamps } = await encodeManifest(storeDirectory, manifest);
		await this.commitManifest(storeDirectory, retry, persistObjects, { path: manifestPath, bytes });
		this.manifestLocations.set(manifestId, manifestPath);
		// 只冻结 capture 自建的清单及其嵌套容器；弱集合不会延长路径列表的生命周期。
		for (const root of roots) {
			Object.freeze(root.ignoredPresentPaths);
			Object.freeze(root);
		}
		Object.freeze(roots);
		this.validatedManifests.add(Object.freeze(manifest));
		// 首次撤销会立刻加载刚发布的清单。可复用已校验原件，但每次加载仍须重读、比对磁盘字节。
		this.rememberManifestDigest(manifestId, { digest: checksum(bytes), stamps, immutable: new WeakRef(manifest) });
		this.recentManifestIds.set(key, manifestId);
		if (this.recentManifestIds.size > MANIFEST_DIGEST_CACHE_LIMIT) {
			this.recentManifestIds.delete(this.recentManifestIds.keys().next().value!);
		}
		return manifest;
	}

	protected storeDirectory(topology: { workspaceIdentity: string; roots: readonly RootTopologyIdentity[] }): string {
		const outer = topology.roots.find((root) => root.relativeRoot === ".");
		if (outer === undefined) {
			throw new SnapshotStoreError("capture_failed", "topology 缺少 workspace root", { retryable: false });
		}
		const storeId = checksum(canonicalJson({
			schemaVersion: SCHEMA_VERSION,
			workspaceIdentity: topology.workspaceIdentity,
			sourceIdentity: outer.sourceIdentity,
		}));
		return join(this.storesRoot, storeId);
	}

	private rootGitDirectory(storeDirectory: string, root: RootTopologyIdentity): string {
		return join(storeDirectory, "roots", rootStoreId(root), "git");
	}

	private async findManifestPath(id: ManifestId): Promise<string> {
		assertManifestId(id);
		const known = this.manifestLocations.get(id) ?? (await this.observation)?.store.manifestLocations.get(id);
		if (known !== undefined) {
			return known;
		}
		let stores;
		try {
			stores = await readdir(this.storesRoot, { withFileTypes: true });
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) {
				throw new SnapshotStoreError("manifest_not_found", "manifest 不存在");
			}
			throw error;
		}
		for (const store of stores) {
			if (!store.isDirectory() || store.isSymbolicLink()) {
				continue;
			}
			const candidate = join(this.storesRoot, store.name, "manifests", `${id}${MANIFEST_SUFFIX}`);
			try {
				const metadata = await lstat(candidate);
				if (metadata.isFile() && !metadata.isSymbolicLink()) {
					this.manifestLocations.set(id, candidate);
					return candidate;
				}
			} catch (error) {
				if (!hasErrorCode(error, "ENOENT")) {
					throw error;
				}
			}
		}
		throw new SnapshotStoreError("manifest_not_found", "manifest 不存在");
	}

	protected async touchStore(storeDirectory: string): Promise<void> {
		await writeJsonAtomic(join(storeDirectory, GC_METADATA_FILE), {
			schemaVersion: SCHEMA_VERSION,
			lastUsedAt: this.clock(),
		} satisfies StoreGcRecord);
	}
}

/** JSON.parse 的对象没有环或访问器；清单允许额外字段，它们也必须不可变。 */
function freezeParsedJson(value: object): void {
	for (const child of Object.values(value)) {
		if (child !== null && typeof child === "object") freezeParsedJson(child);
	}
	Object.freeze(value);
}

export function captureCoverage(workspaceIdentity: string, scope: readonly string[] | undefined): string {
	if (scope === undefined) {
		return COMPLETE_COVERAGE;
	}
	const paths = [...new Set(scope.map((path) => relativeSafePath(workspaceIdentity, path)))].sort(comparePaths);
	if (paths.includes(".")) {
		return COMPLETE_COVERAGE;
	}
	return `paths:${checksum(canonicalJson(paths))}`;
}

export function captureExclusions(
	workspaceIdentity: string,
	excludePaths: readonly string[] | undefined,
): string[] {
	if (excludePaths === undefined) {
		return [];
	}
	const result = new Set<string>();
	for (const path of excludePaths) {
		const safe = relativeSafePath(workspaceIdentity, path);
		if (safe === "." || safe.split("/").some((part) => part.toLowerCase() === ".git")) {
			throw new SnapshotStoreError("capture_failed", `artifact exclusion 路径无效：${path}`, { retryable: false });
		}
		result.add(safe);
	}
	return [...result].sort(comparePaths);
}

function ownedArtifactExclusions(
	roots: readonly RootTopologyIdentity[],
	rootPath: string,
	exclusions: readonly string[],
): ReadonlySet<string> {
	const result: string[] = [];
	for (const exclusion of exclusions) {
		const owner = roots
			.filter((candidate) => (
				candidate.relativeRoot === "." ||
				exclusion === candidate.relativeRoot ||
				isStrictRootAncestor(candidate.relativeRoot, exclusion)
			))
			.sort((left, right) => right.relativeRoot.length - left.relativeRoot.length)[0];
		if (owner?.relativeRoot !== rootPath || exclusion === rootPath) {
			continue;
		}
		result.push(rootRelativePath(rootPath, exclusion));
	}
	return new Set(result);
}

export function rootRelativeScope(rootPath: string, scope: readonly string[] | undefined): string[] | undefined {
	const inclusions = rootScopePathspecs(rootPath, scope);
	if (inclusions === null) return [];
	return inclusions.length === 0 ? undefined : inclusions;
}

function rootScopePathspecs(rootPath: string, scope: readonly string[] | undefined): string[] | null {
	if (scope === undefined) return [];
	if (scope.length === 0) return null;
	const result = new Set<string>();
	for (const path of scope) {
		if (path === "." || path === rootPath || isStrictRootAncestor(path, rootPath)) {
			return [];
		}
		if (isStrictRootAncestor(rootPath, path)) {
			result.add(rootRelativePath(rootPath, path));
		}
	}
	return result.size === 0 ? null : [...result].sort(comparePaths);
}

export function rootExclusions(topology: { roots: readonly RootTopologyIdentity[]; excludedWorktrees?: readonly string[] },
	root: string, ignoredPaths: readonly string[]): string[] {
	// 会话目录中的嵌套仓库是独立根，不能只在外层 Git 查询中排除它。
	if (ignoredPaths.some((path) => isPathAtOrBelow(path, root))) return ["."];
	const exclusions = new Set(topology.roots.filter(r => isStrictRootAncestor(root, r.relativeRoot))
		.map(r => rootRelativePath(root, r.relativeRoot)));
	if (root === "." && topology.excludedWorktrees) for (const path of topology.excludedWorktrees) exclusions.add(path);
	for (const directory of ignoredPaths) {
		if (isStrictRootAncestor(root, directory)) exclusions.add(rootRelativePath(root, directory));
	}
	return [...exclusions];
}

function ownedRootInclusions(
	inclusions: readonly string[] | null,
	exclusions: readonly string[],
): string[] | null {
	// 全量捕获的根即使没有受管文件，覆盖范围也仍是 complete。
	if (inclusions === null || !inclusions.length) return inclusions === null ? null : [];
	if (exclusions.includes(".")) return null;
	const owned = inclusions.filter(
		(path) => !exclusions.some((excluded) => isPathAtOrBelow(excluded, path)),
	);
	return owned.length === 0 ? null : owned;
}

function rootCaptureCoverage(
	rootPath: string,
	scope: readonly string[] | undefined,
	roots?: readonly RootTopologyIdentity[],
	ignoredPaths: readonly string[] = [],
): string {
	const requestedInclusions = rootScopePathspecs(rootPath, scope);
	const exclusions = rootExclusions({ roots: roots ?? [] }, rootPath, ignoredPaths);
	return rootCoverageFromInclusions(ownedRootInclusions(requestedInclusions, exclusions));
}

function rootCoverageFromInclusions(inclusions: readonly string[] | null): string {
	if (inclusions === null) {
		return "none";
	}
	if (inclusions.length === 0) {
		return COMPLETE_COVERAGE;
	}
	return `paths:${checksum(canonicalJson([...inclusions].sort(comparePaths)))}`;
}

export function snapshotRoot(
	root: RootTopologyIdentity,
	capture: {
		readonly treeId: string | null;
		readonly coverage: string;
		readonly ignorePolicy: string;
		readonly ignoredPresentPaths: readonly string[];
		readonly ignoreClosure: string;
		readonly objectClosure: string;
	},
): SnapshotRoot {
	return {
		relativeRoot: root.relativeRoot,
		parentRoot: root.parentRoot,
		state: root.state,
		sourceIdentity: root.sourceIdentity,
		privateRepositoryId: root.privateRepositoryId,
		treeId: capture.treeId,
		coverage: capture.coverage,
		ignorePolicy: capture.ignorePolicy,
		ignoredPresentPaths: capture.ignoredPresentPaths,
		ignoreClosure: capture.ignoreClosure,
		objectClosure: capture.objectClosure,
		...(root.gitlinkOid === undefined ? {} : { gitlinkOid: root.gitlinkOid }),
	};
}

function isGitIgnorePolicy(policy: string): boolean {
	return policy === IGNORE_POLICY || policy === GIT_DEPENDENCY_IGNORE_POLICY;
}

function gitIgnorePolicy(paths: readonly string[]): string {
	return paths.some(isDependencyBoundary) ? GIT_DEPENDENCY_IGNORE_POLICY : IGNORE_POLICY;
}

function ignoredPresentProof(coverage: string, ignoredPresentPaths: readonly string[]) {
	const proof = {
		coverage,
		ignorePolicy: gitIgnorePolicy(ignoredPresentPaths),
		ignoredPresentPaths,
	};
	return {
		ignorePolicy: proof.ignorePolicy,
		ignoredPresentPaths,
		ignoreClosure: ignoredPresentClosure(proof),
	};
}

function brokenRootPaths(topology: Pick<RootTopology, "roots">): string[] {
	return topology.roots.filter((root) => root.state === "broken").map((root) => root.relativeRoot);
}

export function inactiveRootClosure(root: Pick<RootTopologyIdentity, "relativeRoot" | "state">): string {
	return checksum(canonicalJson({
		relativeRoot: root.relativeRoot,
		state: root.state,
		treeId: null,
	}));
}

function workspaceRootPath(workspaceIdentity: string, rootPath: string): string {
	const safe = relativeSafePath(workspaceIdentity, rootPath);
	return safe === "." ? workspaceIdentity : join(workspaceIdentity, ...safe.split("/"));
}

function workspaceRelativePath(rootPath: string, relativePath: string): string {
	return rootPath === "." ? relativePath : `${rootPath}/${relativePath}`;
}

async function createPrivateTemplate(transactionDirectory: string): Promise<string> {
	const template = join(transactionDirectory, "git-template");
	await mkdir(template, { mode: 0o700 });
	await writeFile(join(template, "config"), "[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n", { flag: "wx", mode: 0o600 });
	return template;
}

export function rootStoreId(root: RootTopologyIdentity): string {
	return checksum(canonicalJson({
		relativeRoot: root.relativeRoot,
		sourceIdentity: root.sourceIdentity,
		privateRepositoryId: root.privateRepositoryId,
	}));
}

function gitStoppedMessage(timedOut: boolean, timeoutMs?: number): string {
	if (!timedOut) return "Git 命令已取消";
	const budget = timeoutMs === undefined ? "" : `（预算 ${timeoutMs}ms）`;
	return `Git 命令超时${budget}；可调 PI_UNDO_GIT_TIMEOUT_MS / PI_UNDO_OPERATION_TIMEOUT_MS`;
}

/** 为 GitRunner 调用注入 operation 预算：调用方 budget 优先，否则取当前 context 的剩余预算。 */
function injectOperationBudget(options: GitRunOptions): GitRunOptions {
	if (options.timeoutMs !== undefined) return options;
	const budget = operationProcessOptions(configuredTimeout("PI_UNDO_GIT_TIMEOUT_MS", 120_000));
	return {
		...options,
		timeoutMs: budget.timeoutMs,
		...(options.signal === undefined && budget.signal !== undefined ? { signal: budget.signal } : {}),
	};
}

function privateGitEnvironment(
	gitDirectory: string,
	workTree: string,
	indexFile: string,
): Readonly<Record<string, string | undefined>> {
	return {
		...privateObjectEnvironment(gitDirectory),
		GIT_WORK_TREE: workTree,
		GIT_INDEX_FILE: indexFile,
		GIT_COMMON_DIR: undefined,
		GIT_OPTIONAL_LOCKS: "0",
	};
}

function workspacePath(root: string, path: string) { return root === "." ? path : root + "/" + path; }

function privateObjectEnvironment(gitDirectory: string): Readonly<Record<string, string | undefined>> {
	return {
		GIT_DIR: gitDirectory,
		GIT_WORK_TREE: undefined,
		GIT_INDEX_FILE: undefined,
		GIT_COMMON_DIR: undefined,
		GIT_OBJECT_DIRECTORY: undefined,
		GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
		GIT_NAMESPACE: undefined,
		GIT_TERMINAL_PROMPT: "0",
		...isolatedGitConfiguration(),
	};
}

function cleanGitEnvironment(): Readonly<Record<string, string | undefined>> {
	return {
		GIT_DIR: undefined,
		GIT_WORK_TREE: undefined,
		GIT_INDEX_FILE: undefined,
		GIT_COMMON_DIR: undefined,
		GIT_OBJECT_DIRECTORY: undefined,
		GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
		GIT_NAMESPACE: undefined,
		GIT_OPTIONAL_LOCKS: "0",
		...isolatedGitConfiguration(),
	};
}

function sourceGitEnvironment(): Readonly<Record<string, string | undefined>> {
	return {
		GIT_DIR: undefined,
		GIT_WORK_TREE: undefined,
		GIT_INDEX_FILE: undefined,
		GIT_COMMON_DIR: undefined,
		GIT_OBJECT_DIRECTORY: undefined,
		GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
		GIT_NAMESPACE: undefined,
		GIT_OPTIONAL_LOCKS: "0",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: undefined,
		GIT_CONFIG_PARAMETERS: undefined,
		GIT_CONFIG_SYSTEM: undefined,
		GIT_CONFIG_GLOBAL: undefined,
		GIT_CONFIG_NOSYSTEM: undefined,
		GIT_ATTR_NOSYSTEM: undefined,
	};
}

function isolatedGitConfiguration(): Readonly<Record<string, string | undefined>> {
	return {
		GIT_CONFIG_COUNT: undefined,
		GIT_CONFIG_PARAMETERS: undefined,
		GIT_CONFIG_SYSTEM: undefined,
		GIT_CONFIG_GLOBAL: NULL_DEVICE,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ATTR_NOSYSTEM: "1",
	};
}

function treeBlobMembershipKey(gitDirectory: string, treeId: string, relativePath: string): string {
	return `${gitDirectory}\0${treeId}\0${relativePath}`;
}

function blobCacheKey(gitDirectory: string, objectId: string): string {
	return `${gitDirectory}\0${objectId}`;
}

function storeDirectoryForGitDirectory(gitDirectory: string): string {
	return dirname(dirname(dirname(gitDirectory)));
}

function samePersistedLeafCache(
	left: ReadonlyMap<string, CachedVisibleLeaf> | undefined,
	right: ReadonlyMap<string, CachedVisibleLeaf>,
): boolean {
	if (left === undefined) return right.size === 0;
	if (left.size !== right.size) return false;
	for (const [path, entry] of right) {
		const existing = left.get(path);
		const existingTrusted = existing !== undefined &&
			existing.verifiedAtNs > existing.changedAtNs + RACY_CLEAN_WINDOW_NS;
		const entryTrusted = entry.verifiedAtNs > entry.changedAtNs + RACY_CLEAN_WINDOW_NS;
		if (
			existing === undefined ||
			existing.kind !== entry.kind ||
			existing.mode !== entry.mode ||
			existing.fingerprint !== entry.fingerprint ||
			existing.stableFingerprint !== entry.stableFingerprint ||
			existing.cacheable !== entry.cacheable ||
			existing.objectId !== entry.objectId ||
			existing.changedAtNs !== entry.changedAtNs ||
			existingTrusted !== entryTrusted
		) return false;
	}
	return true;
}

function blobReadBatches(entries: readonly CapturedTreeEntry[]): CapturedTreeEntry[][] {
	const result: CapturedTreeEntry[][] = [];
	let batch: CapturedTreeEntry[] = [];
	let bytes = 0;
	for (const entry of entries) {
		if (
			batch.length > 0 &&
			(batch.length >= BLOB_BATCH_MAX_ENTRIES || bytes + entry.size > BLOB_BATCH_MAX_BYTES)
		) {
			result.push(batch);
			batch = [];
			bytes = 0;
		}
		batch.push(entry);
		bytes += entry.size;
	}
	if (batch.length > 0) result.push(batch);
	return result;
}

function parseBatchBlobOutput(
	output: Uint8Array,
	expected: readonly CapturedTreeEntry[],
): Map<string, Uint8Array> {
	const result = new Map<string, Uint8Array>();
	let offset = 0;
	for (const entry of expected) {
		const lineEnd = output.indexOf(0x0a, offset);
		if (lineEnd < 0) throw new SnapshotStoreError("object_missing", "Git blob batch header 不完整");
		const header = decodeUtf8(output.subarray(offset, lineEnd));
		const match = header.match(/^([0-9a-f]{40,64}) blob ([0-9]+)$/);
		if (match === null || match[1] !== entry.objectId || Number(match[2]) !== entry.size) {
			throw new SnapshotStoreError("object_missing", `Git blob batch header 无效：${entry.objectId}`);
		}
		const contentStart = lineEnd + 1;
		const contentEnd = contentStart + entry.size;
		if (contentEnd >= output.length || output[contentEnd] !== 0x0a) {
			throw new SnapshotStoreError("object_missing", `Git blob batch 内容不完整：${entry.objectId}`);
		}
		result.set(entry.objectId, output.slice(contentStart, contentEnd));
		offset = contentEnd + 1;
	}
	if (offset !== output.length) {
		throw new SnapshotStoreError("object_missing", "Git blob batch 输出包含多余内容");
	}
	return result;
}

function parseBatchBlobOutputByOrder(
	output: Uint8Array,
	expected: readonly string[],
): Map<string, Uint8Array> {
	const result = new Map<string, Uint8Array>();
	let offset = 0;
	for (const objectId of expected) {
		const lineEnd = output.indexOf(0x0a, offset);
		if (lineEnd < 0) throw new SnapshotStoreError("object_missing", "Git blob batch header 不完整");
		const header = decodeUtf8(output.subarray(offset, lineEnd));
		const match = header.match(/^([0-9a-f]{40,64}) blob ([0-9]+)$/);
		if (match === null || match[1] !== objectId) {
			throw new SnapshotStoreError("object_missing", `Git blob batch header 无效：${objectId}`);
		}
		const size = Number(match[2]);
		if (!Number.isSafeInteger(size) || size < 0) {
			throw new SnapshotStoreError("object_missing", `Git blob batch 长度无效：${objectId}`);
		}
		const contentStart = lineEnd + 1;
		const contentEnd = contentStart + size;
		if (contentEnd >= output.length || output[contentEnd] !== 0x0a) {
			throw new SnapshotStoreError("object_missing", `Git blob batch 内容不完整：${objectId}`);
		}
		result.set(objectId, output.slice(contentStart, contentEnd));
		offset = contentEnd + 1;
	}
	if (offset !== output.length) {
		throw new SnapshotStoreError("object_missing", "Git blob batch 输出包含多余内容");
	}
	return result;
}

function usesDefaultGitPathspecs(): boolean {
	return !["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"].some((key) => process.env[key] !== undefined);
}

function isSmallFlatFileTree(leaves: readonly Pick<VisibleLeaf, "relativePath" | "mode">[]): boolean {
	return leaves.length > 0 && leaves.length <= SMALL_TREE_MAX_ENTRIES &&
		leaves.every(({ relativePath, mode }) => (mode === 0o100644 || mode === 0o100755) &&
			(relativePath === ".gitignore" || /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(relativePath)) &&
			!relativePath.endsWith(".")) && new Set(leaves.map((leaf) => leaf.relativePath.toLowerCase())).size === leaves.length;
}

function indexInfoBatches(
	leaves: readonly Pick<VisibleLeaf, "relativePath" | "mode">[],
	objectIds: ReadonlyMap<string, string>,
	explicitBlobType = false,
): Buffer[] {
	const result: Buffer[] = [];
	let records: string[] = [];
	let bytes = 0;
	for (const leaf of leaves) {
		const objectId = objectIds.get(leaf.relativePath);
		if (objectId === undefined) {
			throw new SnapshotStoreError("capture_failed", `文件对象 materialize 结果缺失：${leaf.relativePath}`);
		}
		const record = `${leaf.mode.toString(8)} ${explicitBlobType ? "blob " : ""}${objectId}\t${leaf.relativePath}\0`;
		const recordBytes = Buffer.byteLength(record, "utf8");
		if (
			records.length > 0 &&
			(records.length >= INDEX_BATCH_MAX_ENTRIES || bytes + recordBytes > INDEX_BATCH_MAX_BYTES)
		) {
			result.push(Buffer.from(records.join(""), "utf8"));
			records = [];
			bytes = 0;
		}
		records.push(record);
		bytes += recordBytes;
	}
	if (records.length > 0) result.push(Buffer.from(records.join(""), "utf8"));
	return result;
}

function visibleLeafMetadataFromStats(metadata: BigIntStats): VisibleLeafMetadata {
	return {
		kind: metadata.isSymbolicLink() ? "symlink" : metadata.isFile() ? "file" : "other",
		dev: metadata.dev,
		ino: metadata.ino,
		mode: metadata.mode,
		size: metadata.size,
		mtimeNs: metadata.mtimeNs,
		ctimeNs: metadata.ctimeNs,
	};
}

function nativeVisibleLeafMetadata(entry: NativeMetadataEntry): VisibleLeafMetadata | null {
	if (entry.kind === "absent") return null;
	if (
		entry.dev === undefined || entry.ino === undefined || entry.mode === undefined ||
		entry.size === undefined || entry.mtimeNs === undefined || entry.ctimeNs === undefined
	) {
		throw new SnapshotStoreError("capture_failed", `native metadata 缺少字段：${entry.path}`);
	}
	return {
		kind: entry.kind,
		dev: entry.dev,
		ino: entry.ino,
		mode: entry.mode,
		size: entry.size,
		mtimeNs: entry.mtimeNs,
		ctimeNs: entry.ctimeNs,
	};
}

function isPersistedLeafCacheFile(value: unknown): value is PersistedLeafCacheFile {
	if (typeof value !== "object" || value === null) return false;
	const file = value as { schemaVersion?: unknown; entries?: unknown };
	if (file.schemaVersion !== 1 || typeof file.entries !== "object" || file.entries === null) return false;
	for (const entries of Object.values(file.entries as Record<string, unknown>)) {
		if (typeof entries !== "object" || entries === null) return false;
		for (const entry of Object.values(entries as Record<string, unknown>)) {
			if (typeof entry !== "object" || entry === null) return false;
			const candidate = entry as Partial<PersistedLeafCacheEntry>;
			if (
				(candidate.kind !== "file" && candidate.kind !== "symlink") ||
				typeof candidate.mode !== "number" ||
				typeof candidate.fingerprint !== "string" ||
				typeof candidate.cacheable !== "boolean" ||
				(typeof candidate.stableFingerprint !== "undefined" && typeof candidate.stableFingerprint !== "string") ||
				typeof candidate.objectId !== "string" ||
				typeof candidate.changedAtNs !== "string" ||
				typeof candidate.verifiedAtNs !== "string" ||
				!/^[0-9]+$/.test(candidate.changedAtNs) ||
				!/^[0-9]+$/.test(candidate.verifiedAtNs)
			) {
				return false;
			}
		}
	}
	return true;
}

/** 摘要绑定路径、包含 ctime 的现场指纹和已验证的 blob；不能仅凭路径集合或旧 tree ID 命中。 */
function leafProofDigest(leaves: readonly VisibleLeaf[], ids: ReadonlyMap<string, string>): string | undefined {
	if (leaves.length !== ids.size) return undefined;
	const hash = createHash("sha256");
	for (const leaf of [...leaves].sort((a, b) => comparePaths(a.relativePath, b.relativePath))) {
		const id = ids.get(leaf.relativePath);
		if (!leaf.cacheable || id === undefined) return undefined;
		hash.update(`${leaf.relativePath}\0${leaf.fingerprint}\0${id}\0`);
	}
	return hash.digest("hex");
}

function visibleLeafStableFingerprint(metadata: VisibleLeafMetadata): string {
	return checksum(canonicalJson({
		kind: metadata.kind,
		dev: metadata.dev.toString(),
		ino: metadata.ino.toString(),
		mode: metadata.mode.toString(),
		size: metadata.size.toString(),
		mtimeNs: metadata.mtimeNs.toString(),
	}));
}

function visibleLeafFingerprint(metadata: VisibleLeafMetadata): string {
	return checksum(canonicalJson({
		kind: metadata.kind,
		dev: metadata.dev.toString(),
		ino: metadata.ino.toString(),
		mode: metadata.mode.toString(),
		size: metadata.size.toString(),
		mtimeNs: metadata.mtimeNs.toString(),
		ctimeNs: metadata.ctimeNs.toString(),
	}));
}

function visibleLeafMetadataCacheable(metadata: VisibleLeafMetadata): boolean {
	// dev/ino/ctime 缺失时无法证明路径仍指向同一未修改对象，必须回退内容 hash。
	return metadata.dev !== 0n && metadata.ino !== 0n && metadata.ctimeNs > 0n;
}

export async function mapConcurrentOrdered<T, R>(
	values: readonly T[],
	concurrency: number,
	operation: (value: T) => Promise<R>,
): Promise<R[]> {
	const result = new Array<R>(values.length);
	let nextIndex = 0;
	let failed = false;
	let failure: unknown;
	async function worker(): Promise<void> {
		while (!failed && nextIndex < values.length) {
			const index = nextIndex;
			nextIndex += 1;
			try {
				checkOperation();
				result[index] = await operation(values[index]!);
			} catch (error) {
				if (!failed) failure = error;
				failed = true;
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
	if (failed) throw failure;
	return result;
}

function metadataPathBatches(paths: readonly string[], maxPaths: number): string[][] {
	const result: string[][] = [];
	let batch: string[] = [];
	let pathBytes = 0;
	for (const path of paths) {
		const nextPathBytes = Buffer.byteLength(path, "utf8") + 1;
		if (
			batch.length > 0 &&
			(batch.length >= maxPaths || pathBytes + nextPathBytes > METADATA_BATCH_MAX_PATH_BYTES)
		) {
			result.push(batch);
			batch = [];
			pathBytes = 0;
		}
		batch.push(path);
		pathBytes += nextPathBytes;
	}
	if (batch.length > 0) result.push(batch);
	return result;
}

function configuredMetadataBatchMaxPaths(): number {
	const raw = process.env.PI_UNDO_METADATA_BATCH_MAX_PATHS;
	if (raw === undefined || raw === "") return METADATA_BATCH_MAX_PATHS;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0 || value > METADATA_BATCH_HARD_MAX_PATHS) {
		throw new Error(`PI_UNDO_METADATA_BATCH_MAX_PATHS 必须是 1-${METADATA_BATCH_HARD_MAX_PATHS} 的整数`);
	}
	return value;
}

function metadataInspectRequestGroups(
	batches: readonly string[][],
	workspaceRoot: string,
): string[][][] {
	const result: string[][][] = [];
	let group: string[][] = [];
	for (const batch of batches) {
		const candidate = [...group, batch];
		const pathCount = candidate.reduce((total, paths) => total + paths.length, 0);
		const requestBytes = Buffer.byteLength(JSON.stringify({
			schemaVersion: 1,
			workspaceRoot,
			batches: candidate,
		}), "utf8");
		if (
			group.length > 0 &&
			(candidate.length > METADATA_BATCHES_MAX_BATCHES ||
				pathCount > METADATA_BATCHES_MAX_PATHS ||
				requestBytes > METADATA_BATCHES_MAX_REQUEST_BYTES)
		) {
			result.push(group);
			group = [batch];
			continue;
		}
		group = candidate;
	}
	if (group.length > 0) result.push(group);
	return result;
}

function hashPathBatches(leaves: readonly VisibleLeaf[]): VisibleLeaf[][] {
	const result: VisibleLeaf[][] = [];
	let current: VisibleLeaf[] = [];
	let argumentBytes = 0;
	for (const leaf of leaves) {
		const leafBytes = Buffer.byteLength(leaf.relativePath, "utf8") + 1;
		if (
			current.length > 0 &&
			(current.length >= HASH_BATCH_MAX_PATHS || argumentBytes + leafBytes > HASH_BATCH_MAX_ARGUMENT_BYTES)
		) {
			result.push(current);
			current = [];
			argumentBytes = 0;
		}
		current.push(leaf);
		argumentBytes += leafBytes;
	}
	if (current.length > 0) result.push(current);
	return result;
}

function workspaceHashPathBatches(paths: readonly string[]): string[][] {
	const result: string[][] = [];
	let current: string[] = [];
	let argumentBytes = 0;
	for (const path of paths) {
		const pathBytes = Buffer.byteLength(path, "utf8") + 1;
		if (
			current.length > 0 &&
			(current.length >= HASH_BATCH_MAX_PATHS || argumentBytes + pathBytes > HASH_BATCH_MAX_ARGUMENT_BYTES)
		) {
			result.push(current);
			current = [];
			argumentBytes = 0;
		}
		current.push(path);
		argumentBytes += pathBytes;
	}
	if (current.length > 0) result.push(current);
	return result;
}

function parseObjectIdLines(output: string, expectedCount: number): string[] {
	const lines = output.endsWith("\n") ? output.slice(0, -1).split("\n") : output.split("\n");
	if (lines.length !== expectedCount || lines.some((line) => !isObjectId(line))) {
		throw new SnapshotStoreError("capture_failed", "git hash-object 批量输出无效");
	}
	return lines;
}

function treeDirectoryPaths(entries: readonly CapturedTreeEntry[]): string[] {
	const directories: string[] = [];
	let previousParts: readonly string[] = [];
	let previousPrefixes: string[] = [];
	for (const entry of entries) {
		const parts = entry.relativePath.split("/");
		let common = 0;
		while (common < previousParts.length && common < parts.length && previousParts[common] === parts[common]) {
			common += 1;
		}
		for (let index = common; index < parts.length - 1; index += 1) {
			const prefix = index === 0 ? parts[0]! : `${previousPrefixes[index - 1]!}/${parts[index]!}`;
			directories.push(prefix);
			previousPrefixes[index] = prefix;
		}
		previousParts = parts;
		previousPrefixes.length = Math.max(0, parts.length - 1);
	}
	return directories;
}

function treeScopeContains(scope: ReadonlySet<string>, path: string): boolean {
	if (scope.has(".") || scope.has(path)) return true;
	for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1)) {
		if (scope.has(path.slice(0, end))) return true;
	}
	return false;
}

export function parseTreeEntries(output: Uint8Array): CapturedTreeEntry[] {
	const entries: CapturedTreeEntry[] = [];
	for (const record of splitNulRecords(output)) {
		const tab = record.indexOf(0x09);
		if (tab < 0) {
			throw new SnapshotStoreError("object_missing", "git ls-tree 输出格式无效");
		}
		const [modeText, type, objectId, sizeText] = decodeUtf8(record.subarray(0, tab)).split(/\s+/);
		const mode = Number.parseInt(modeText, 8);
		const size = Number.parseInt(sizeText, 10);
		if (type !== "blob" || !Number.isInteger(mode) || !isObjectId(objectId) || !Number.isInteger(size) || size < 0) {
			throw new SnapshotStoreError("object_missing", "root tree 包含不支持或损坏的对象");
		}
		const relativePath = decodeUtf8(record.subarray(tab + 1));
		relativeSafePath("/", relativePath);
		entries.push({ mode, objectId, size, relativePath });
	}
	return entries.sort((left, right) => comparePaths(left.relativePath, right.relativePath));
}

function parseNulPaths(output: Uint8Array, tagged = false): string[] {
	const paths: string[] = [];
	const deleted = tagged ? new Set<string>() : undefined;
	for (const record of splitNulRecords(output)) {
		const text = decodeUtf8(record);
		if (tagged && !/^[HSMR?] /.test(text)) {
			throw new SnapshotStoreError("capture_failed", "git ls-files 路径状态无效");
		}
		const path = tagged ? text.slice(2) : text;
		// git 在嵌套仓库边界会输出折叠的目录项（如 "dir/"）；该目录由 root discovery
		// 作为独立 root 捕获，不属于本仓库的路径枚举，直接跳过。
		if (path.endsWith("/")) continue;
		relativeSafePath("/", path);
		if (deleted !== undefined && text[0] === "R") deleted.add(path);
		else paths.push(path);
	}
	return deleted === undefined || deleted.size === 0 ? paths : paths.filter((path) => !deleted.has(path));
}

function splitNulRecords(output: Uint8Array): Uint8Array[] {
	if (output.length === 0) {
		return [];
	}
	const records: Uint8Array[] = [];
	let start = 0;
	for (let index = 0; index < output.length; index += 1) {
		if (output[index] !== 0) {
			continue;
		}
		if (index === start) {
			throw new SnapshotStoreError("capture_failed", "Git NUL 路径输出包含空记录");
		}
		records.push(output.slice(start, index));
		start = index + 1;
	}
	if (start !== output.length) {
		throw new SnapshotStoreError("capture_failed", "Git NUL 路径输出不完整");
	}
	return records;
}

function decodeUtf8(bytes: Uint8Array, message = "工作区路径不是可无损表示的 UTF-8"): string {
	const buffer = Buffer.from(bytes);
	const value = buffer.toString("utf8");
	if (!Buffer.from(value, "utf8").equals(buffer)) {
		throw new SnapshotStoreError("capture_failed", message);
	}
	return value;
}

export async function readPin(path: string, expectedManifestId: ManifestId): Promise<PinRecord | null> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		if (!isPinRecord(value) || value.manifestId !== expectedManifestId) {
			throw new SnapshotStoreError("invalid_pin", "pin 记录无效");
		}
		return value;
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return null;
		}
		throw error;
	}
}

async function hasPinnedManifest(storeDirectory: string): Promise<boolean> {
	const pinsDirectory = join(storeDirectory, "pins");
	let entries;
	try {
		entries = await readdir(pinsDirectory, { withFileTypes: true });
	} catch (error) {
		return hasErrorCode(error, "ENOENT") ? false : true;
	}
	for (const entry of entries) {
		if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(MANIFEST_SUFFIX)) {
			continue;
		}
		try {
			const value: unknown = JSON.parse(await readFile(join(pinsDirectory, entry.name), "utf8"));
			if (!isPinRecord(value) || value.reasons.length > 0) {
				return true;
			}
		} catch {
			return true;
		}
	}
	return false;
}

async function readGcRecord(path: string): Promise<StoreGcRecord | null> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		if (
			typeof value === "object" &&
			value !== null &&
			!Array.isArray(value) &&
			(value as Record<string, unknown>).schemaVersion === SCHEMA_VERSION &&
			typeof (value as Record<string, unknown>).lastUsedAt === "number"
		) {
			return value as StoreGcRecord;
		}
		return null;
	} catch {
		return null;
	}
}

async function statMtime(path: string): Promise<number> {
	return (await stat(path).catch(() => null))?.mtimeMs ?? 0;
}

function isPinRecord(value: unknown): value is PinRecord {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	return (
		record.schemaVersion === SCHEMA_VERSION &&
		typeof record.manifestId === "string" &&
		Array.isArray(record.reasons) &&
		record.reasons.every((reason) => typeof reason === "string" && reason.length > 0) &&
		typeof record.updatedAt === "string"
	);
}

function assertManifestId(id: ManifestId): void {
	if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
		throw new SnapshotStoreError("invalid_manifest_id", "manifest ID 必须是 SHA-256");
	}
}

function assertPinReason(reason: string): void {
	if (typeof reason !== "string" || reason.trim().length === 0 || reason.includes("\0")) {
		throw new SnapshotStoreError("invalid_pin", "pin reason 不能为空");
	}
}

function rootRelativePath(parent: string, child: string): string {
	return parent === "." ? child : child.slice(parent.length + 1);
}

/** 只允许丢弃优化提示；取消、超时与未确认退出不能触发新的 Git 查询。 */
async function optionalIgnoredProbe<T>(probe: () => Promise<T>): Promise<T | undefined> {
	try {
		return await probe();
	} catch (error) {
		rethrowOperationFailure(error);
		checkOperation();
		return undefined;
	}
}

function literalPathspec(path: string): string {
	return `:(top,literal)${path}`;
}

function excludeLiteralPathspec(path: string): string {
	return `:(top,exclude,literal)${path}`;
}

function isPathAtOrBelow(parent: string, candidate: string): boolean {
	return candidate === parent || candidate.startsWith(`${parent}/`);
}

function isStrictRootAncestor(parent: string, child: string): boolean {
	return parent === "." ? child !== "." : child.startsWith(`${parent}/`);
}

export function isWithin(parent: string, candidate: string): boolean {
	const value = relative(parent, candidate);
	return value.length === 0 || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
}

export async function prospectiveCanonicalPath(path: string): Promise<string> {
	const target = resolve(path);
	let ancestor = target;
	while (true) {
		try {
			const canonicalAncestor = await realpath(ancestor);
			return resolve(canonicalAncestor, relative(ancestor, target));
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) {
				throw error;
			}
		}
		const parent = dirname(ancestor);
		if (parent === ancestor) {
			throw new SnapshotStoreError("capture_failed", "无法解析私有 store 路径");
		}
		ancestor = parent;
	}
}

function isObjectId(value: string | undefined): value is string {
	return typeof value === "string" && /^[0-9a-f]{40,64}$/.test(value);
}

function gitExitCode(error: unknown): number | null | undefined {
	if (typeof error !== "object" || error === null || !("result" in error)) {
		return undefined;
	}
	const result = error.result;
	return typeof result === "object" && result !== null && "code" in result && typeof result.code === "number"
		? result.code
		: undefined;
}

function samePathList(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((path, index) => path === right[index]);
}

function comparePaths(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
