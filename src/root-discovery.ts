import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { DirectoryListingCache, type DirectoryJournal } from "./directory-listing-cache.ts";
import { checksum, topologyFingerprint } from "./encoding.ts";
import { GitRunError, GitRunner } from "./git-runner.ts";
import { MAX_MANUAL_PATHS, type DiscoveryRoot } from "./model.ts";
import {
	NativeDirectoryScanner,
	type NativeChangeCursor,
	type NativeChangeSet,
	type NativeDirectoryScanPort,
	type NativeRepositoryCandidate,
} from "./native-directory-scan.ts";
import { allCompleted, checkOperation, currentOperationContext, type OperationContext, OperationError, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { LOCAL_WORKTREE_DIRS, pathSetsOverlap } from "./path-safety.ts";
import { directoryJournal } from "./volume-capabilities.ts";

const DIRECTORY_SCAN_CONCURRENCY = 16;
const REPOSITORY_READ_CONCURRENCY = 4;
const MIN_GIT_BATCH_ROOTS = 8;
const NATIVE_SCAN_MIN_DIRECTORIES = 64;
const GIT_POINTER_MAX_BYTES = 4096;

export function localWorktree(cwd: string, root: string): boolean {
	const path = workspaceRelativePath(cwd, root);
	return resolve(root) === root && LOCAL_WORKTREE_DIRS.some(dir => path.startsWith(dir + "/")) &&
		!path.split("/").some(part => part.toLowerCase() === ".git");
}

interface RepositoryInfo {
	readonly absoluteRoot: string;
	readonly commonGitDir: string;
	readonly sourceIdentity: string;
	readonly treeId: string | null;
}

type RepositoryInspection =
	| { readonly kind: "active"; readonly repository: RepositoryInfo }
	| { readonly kind: "broken"; readonly absoluteRoot: string }
	| { readonly kind: "stale"; readonly absoluteRoot: string }
	| { readonly kind: "absent" };

interface DiscoveredRoot {
	readonly absoluteRoot: string;
	readonly commonGitDir?: string;
	readonly relativeRoot: string;
	readonly gitBacked: boolean;
	readonly state: DiscoveryRoot["state"];
	readonly sourceIdentity: string;
	readonly privateRepositoryId: string;
	readonly treeId: string | null;
	readonly gitlinkOid?: string;
}

/** 旁置或项目内临时工作树只作写入证据来源，不加入主工作区的快照或恢复作用域。 */
export interface SiblingCheckout {
	readonly root: string; readonly key: string; readonly branch: string; readonly common: string;
	readonly mainDir: string; readonly sourceDir: string; readonly mainHead: string; readonly sourceHead: string;
}

export interface RootTopology {
	readonly workspaceIdentity: string;
	readonly roots: readonly DiscoveryRoot[];
	readonly fingerprint: string;
	/** 本次扫描检查的目录数，仅供性能诊断，不参与 identity/fingerprint。 */
	readonly directoriesVisited?: number;
	/** 仅限主根按文件捕获；这些经过核验的检出目录仍须从 Git 普查及忽略分区中排除。 */
	readonly excludedWorktrees?: readonly string[];
}

/**
 * discover 调用原因：区分安全快照、恢复前、可见路径枚举、恢复后与补偿路径。
 * 同次操作的恢复前后可传递索引证明；标签本身不构成复用依据。
 */
export type RootDiscoveryReason =
	| "safety-snapshot"
	| "restore-pre"
	| "visible-paths-pre"
	| "visible-paths-post"
	| "restore-post"
	| "compensation"
	| "settled-capture"
	| "unspecified";

export type RootDiscoveryErrorCode = "workspace_not_found" | "discovery_failed";

export class RootDiscoveryError extends Error {
	readonly code: RootDiscoveryErrorCode;

	constructor(code: RootDiscoveryErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "RootDiscoveryError";
		this.code = code;
	}
}

/** 恢复只依赖工作区身份；仅多根工作区需要额外核验旁置工作树。 */
export interface WorkspaceDiscovery {
	discover(workspaceRoot: string, reason?: RootDiscoveryReason): Promise<RootTopology>;
	mainWorktreeTopology?(topology: RootTopology, paths?: readonly string[]): Promise<RootTopology>;
	dispose(): Promise<void>;
}

export class RootDiscovery implements WorkspaceDiscovery {
	private readonly git: GitRunner;
	private readonly useGitBatch: boolean;
	private lastDirectoryCount: number | undefined;
	private readonly nativeScan: NativeDirectoryScanPort;
	/** 最近一次 discover 实际使用 native 扫描时的变更游标；TS 回退必须视为不可用。 */
	private lastChangeCursor: NativeChangeCursor | undefined;
	private lastTopology: RootTopology | undefined;
	/** 只在同一操作的恢复前后传递一次，不进入拓扑、快照或跨操作缓存。 */
	private readonly noGitlinkProofs = new WeakMap<OperationContext, ReadonlyMap<string, string>>();
	/** 共享盘 TypeScript 扫描的目录项缓存；ignored 扫描与恢复前后发现复用同一份。 */
	readonly listingCache = new DirectoryListingCache();

	constructor(git?: GitRunner, nativeScan: NativeDirectoryScanPort = new NativeDirectoryScanner(), private readonly rootOnly = false) {
		this.git = git ?? new GitRunner();
		this.useGitBatch = git === undefined;
		this.nativeScan = nativeScan;
	}

	/** 常驻扫描预热：仅对后续会选择 native 的大目录树启动 helper。 */
	warmScanCache(workspaceRoot: string): void {
		if (this.lastDirectoryCount === undefined || this.lastDirectoryCount < NATIVE_SCAN_MIN_DIRECTORIES) return;
		this.nativeScan.prewarm?.(workspaceRoot);
	}

	async canVerifyColdLeaves(workspaceRoot: string): Promise<boolean> {
		return await this.nativeScan.canVerifyColdLeaves?.(workspaceRoot) ?? false;
	}

	/** ignored 分区与拓扑发现共享常驻目录缓存，但每次请求都重新核验事件。 */
	async scanIgnoredLeaves(workspaceRoot: string, roots: readonly string[]): Promise<string[] | undefined> {
		return this.nativeScan.scanLeaves?.(workspaceRoot, roots);
	}

	/** 最近一次 native 拓扑扫描的变更游标；旧 helper 或 TS 扫描返回 undefined。 */
	changeCursor(): NativeChangeCursor | undefined {
		return this.lastChangeCursor;
	}

	/** 查询自基线捕获以来的可信文件/目录变化；不可用时返回 undefined。 */
	async changesSince(workspaceRoot: string, cursor: NativeChangeCursor) {
		const canonical = await canonicalWorkspaceRoot(workspaceRoot);
		return this.nativeScan.changesSince?.(canonical, cursor);
	}

	/** 仅重置常驻 helper 看门狗；失败不影响结算。 */
	keepAlive(): void {
		this.nativeScan.keepAlive?.();
	}

	retainForUndo(): void {
		this.nativeScan.retainForUndo?.();
	}

	/** 关闭 native 常驻扫描客户端。 */
	async dispose(): Promise<void> {
		await this.nativeScan.dispose?.();
	}

	async discover(workspaceRoot: string, reason: RootDiscoveryReason = "unspecified"): Promise<RootTopology> {
		checkOperation();
		reportOperationProgress(`discover_roots:${reason}`);
		const context = currentOperationContext();
		const previous = context && reason === "restore-post" ? this.noGitlinkProofs.get(context) : undefined;
		if (context) this.noGitlinkProofs.delete(context);
		const workspaceIdentity = await canonicalWorkspaceRoot(workspaceRoot);
		checkOperation();
		// 多仓批读时直接重新扫描候选只需一次助手往返；逐根身份和 index 仍从现场读取。
		if (reason === "restore-pre" && !(this.useGitBatch && (this.lastTopology?.roots.length ?? 0) >= MIN_GIT_BATCH_ROOTS &&
			await this.nativeScan.canBatchGit?.(workspaceIdentity))) {
			const reused = await this.reuseRestoreTopology(workspaceIdentity);
			if (reused !== undefined) return reused;
		}
		const activeRoots = new Map<string, DiscoveredRoot>();
		const nestedRoots = new Map<string, DiscoveredRoot>();
		// 主仓探测和目录扫描并行；同仓工作树可使用本次主仓探测结果，最后按外层优先解析 gitlink。
		const outer = this.inspectRepository(workspaceIdentity, workspaceIdentity);
		const [outerRepository, branches] = await allCompleted([
			outer,
			// 主目录只检查根本身；不能为了一个文件枚举所有子项目或建立递归监听。
			this.rootOnly ? undefined : this.scanDirectory(workspaceIdentity, workspaceIdentity, nestedRoots, outer, !!previous),
		] as const);
		if (outerRepository.kind === "active") {
			activeRoots.set(
				outerRepository.repository.absoluteRoot,
				this.activeRoot(workspaceIdentity, outerRepository.repository),
			);
		} else if (outerRepository.kind === "broken" || outerRepository.kind === "stale") {
			activeRoots.set(outerRepository.absoluteRoot, brokenRoot(workspaceIdentity, outerRepository.absoluteRoot));
		} else {
			activeRoots.set(workspaceIdentity, syntheticRoot(workspaceIdentity));
		}

		for (const [path, root] of nestedRoots) activeRoots.set(path, root);
		checkOperation();
		reportOperationProgress("discover_gitlinks");
		const proofs = context && reason === "restore-pre" && branches ? new Map<string, string>() : undefined;
		const gitlinkRoots = this.rootOnly ? new Map<string, DiscoveredRoot>() :
			await this.discoverGitlinks(workspaceIdentity, activeRoots, proofs, previous, branches);
		checkOperation();
		const roots = buildRoots([...activeRoots.values(), ...gitlinkRoots.values()]);
		const topology: RootTopology = {
			workspaceIdentity,
			roots,
			fingerprint: topologyFingerprint(workspaceIdentity, roots),
			directoriesVisited: this.lastDirectoryCount ?? 0,
		};
		if (context && proofs?.size) this.noGitlinkProofs.set(context, proofs);
		this.lastTopology = topology;
		return topology;
	}

	private async reuseRestoreTopology(workspaceIdentity: string): Promise<RootTopology | undefined> {
		const previous = this.lastTopology;
		const cursor = this.lastChangeCursor;
		if (previous === undefined || previous.workspaceIdentity !== workspaceIdentity || cursor === undefined ||
			previous.roots.length === 0 || previous.roots.some((root) =>
				!root.gitBacked || root.state !== "active" || root.gitlinkOid !== undefined)) return undefined;
		const readChanges = async () => {
			try {
				return await this.nativeScan.changesSince?.(workspaceIdentity, cursor);
			} catch {
				checkOperation();
				return undefined;
			}
		};
		const changes = await readChanges();
		if (!topologyChangeSetIsStable(changes, cursor)) return undefined;

		const activeRoots = new Map<string, DiscoveredRoot>();
		for (let index = 0; index < previous.roots.length; index += REPOSITORY_READ_CONCURRENCY) {
			checkOperation();
			const inspections = await allCompleted(previous.roots.slice(index, index + REPOSITORY_READ_CONCURRENCY).map(async (root) => {
				const absoluteRoot = root.relativeRoot === "."
					? workspaceIdentity : join(workspaceIdentity, root.relativeRoot);
				return { absoluteRoot, inspection: await this.inspectRepository(absoluteRoot, workspaceIdentity) };
			}));
			for (const { absoluteRoot, inspection } of inspections) {
				if (inspection.kind !== "active" || inspection.repository.absoluteRoot !== absoluteRoot) return undefined;
				activeRoots.set(absoluteRoot, this.activeRoot(workspaceIdentity, inspection.repository));
			}
		}
		const gitlinkRoots = await this.discoverGitlinks(workspaceIdentity, activeRoots);
		if (gitlinkRoots.size > 0 || [...activeRoots.values()].some((root) => root.gitlinkOid !== undefined)) {
			return undefined;
		}
		const finalChanges = await readChanges();
		if (!topologyChangeSetIsStable(finalChanges, cursor)) return undefined;
		this.lastChangeCursor = { sequence: finalChanges!.sequence, instance: finalChanges!.instance };
		const roots = buildRoots([...activeRoots.values()]);
		const topology: RootTopology = {
			workspaceIdentity,
			roots,
			fingerprint: topologyFingerprint(workspaceIdentity, roots),
			directoriesVisited: previous.directoriesVisited,
		};
		this.lastTopology = topology;
		return topology;
	}

	private async scanDirectory(
		workspaceIdentity: string,
		directory: string,
		activeRoots: Map<string, DiscoveredRoot>,
		outer: Promise<RepositoryInspection>,
		verifyIndexes: boolean,
	) {
		let level: Array<{ readonly path: string; readonly inspect: boolean }> = [{ path: directory, inspect: false }];
		let scanned = 0;
		reportOperationProgress("scan_directories");
		// 上次规模只选择执行器；小工作区仍完整重扫，目录增长后会重新使用 native。
		const native = this.lastDirectoryCount !== undefined && this.lastDirectoryCount < NATIVE_SCAN_MIN_DIRECTORIES
			? undefined : await this.nativeScan.scan(workspaceIdentity);
		this.lastChangeCursor = native?.changeSequence === undefined || native.changeInstance === undefined
			? undefined
			: { sequence: native.changeSequence, instance: native.changeInstance };
		if (native !== undefined) {
			this.lastDirectoryCount = native.directories;
			const shared = await this.sharedWorktrees(workspaceIdentity, native.repositories.map(r => r.path), outer, native.repositories, verifyIndexes);
			for (let index = 0; index < native.repositories.length; index += DIRECTORY_SCAN_CONCURRENCY) {
				const batch = native.repositories.slice(index, index + DIRECTORY_SCAN_CONCURRENCY);
				if (!shared) await allCompleted(batch.map((candidate) => assertNativeCandidate(join(workspaceIdentity, candidate.path), candidate)));
				const identities = shared?.identities ?? await this.readGitBatch(workspaceIdentity, batch.map((c) => c.path), "identity");
				await allCompleted(batch.map(async (candidate) => {
					checkOperation();
					const path = join(workspaceIdentity, candidate.path);
					const inspection = this.batchIdentity(workspaceIdentity, path, identities?.get(candidate.path)) ??
						await this.inspectRepository(path, workspaceIdentity);
					await assertNativeCandidate(path, candidate);
					this.recordInspection(workspaceIdentity, inspection, activeRoots);
				}));
			}
			reportOperationProgress(`scan_directories:${native.directories}`);
			return shared?.branches;
		}
		// 小目录树不额外启动进程。一个游标只对应本次扫描的工作区卷。
		const journal = process.platform === "win32" && (this.lastDirectoryCount ?? 0) >= NATIVE_SCAN_MIN_DIRECTORIES
			? await directoryJournal(workspaceIdentity) : undefined;
		while (level.length > 0) {
			checkOperation();
			const next: Array<{ readonly path: string; readonly inspect: true }> = [];
			for (let index = 0; index < level.length; index += DIRECTORY_SCAN_CONCURRENCY) {
				checkOperation();
				const children = await allCompleted(level.slice(index, index + DIRECTORY_SCAN_CONCURRENCY).map(
					(candidate) => this.scanDirectoryNode(workspaceIdentity, candidate, activeRoots, journal),
				));
				for (const group of children) next.push(...group);
				scanned += children.length;
				reportOperationProgress(`scan_directories:${scanned}`);
			}
			level = next;
		}
		this.lastDirectoryCount = scanned;
	}

	private async scanDirectoryNode(
		workspaceIdentity: string,
		candidate: { readonly path: string; readonly inspect: boolean },
		activeRoots: Map<string, DiscoveredRoot>,
		journal?: DirectoryJournal,
	): Promise<Array<{ readonly path: string; readonly inspect: true }>> {
		checkOperation();
		// 缓存层每次都 lstat，并在 dev/ino/mtime/ctime 不变时复用目录项；真实路径边界每次仍复核。
		const listing = await this.listingCache.list(candidate.path, journal);
		if (listing === undefined ||
			!isWithin(workspaceIdentity, await realpath(candidate.path).catch(() => ""))) return [];
		const entries = listing.entries;
		// 使用这次枚举识别候选；遇到大小写变体仍由文件系统对 .git 的实际查找决定。
		if (candidate.inspect && entries.some((entry) => entry.name.toLowerCase() === ".git")) {
			checkOperation();
			const inspection = await this.inspectRepository(candidate.path, workspaceIdentity);
			if (!await isSafeDirectory(candidate.path, workspaceIdentity)) return [];
			this.recordInspection(workspaceIdentity, inspection, activeRoots);
		}
		return entries
			.filter((entry) => entry.name !== ".git" && entry.kind === "directory")
			.map((entry) => ({ path: join(candidate.path, entry.name), inspect: true as const }));
	}

	private recordInspection(
		workspaceIdentity: string,
		inspection: RepositoryInspection,
		activeRoots: Map<string, DiscoveredRoot>,
	): void {
		if (inspection.kind === "active") {
			activeRoots.set(inspection.repository.absoluteRoot, this.activeRoot(workspaceIdentity, inspection.repository));
		} else if (inspection.kind === "broken") {
			activeRoots.set(inspection.absoluteRoot, brokenRoot(workspaceIdentity, inspection.absoluteRoot));
		} else if (inspection.kind === "stale") {
			activeRoots.set(inspection.absoluteRoot, staleWorktreeRoot(workspaceIdentity, inspection.absoluteRoot));
		}
	}

	/** 只对标准同仓工作树共享一次现场配置和登记表。索引证明也仅在整组核验通过后返回。 */
	private async sharedWorktrees(cwd: string, paths: readonly string[], outer?: Promise<RepositoryInspection>,
		candidates?: readonly NativeRepositoryCandidate[], verifyIndexes = false) {
		if (!this.useGitBatch || paths.length < MIN_GIT_BATCH_ROOTS || paths.length > MAX_MANUAL_PATHS ||
			!paths.every(path => localWorktree(cwd, join(cwd, path))) || process.env.GIT_CONFIG !== undefined ||
			!await this.nativeScan.canBatchWorktrees?.(cwd)) return;
		if (candidates) {
			for (let i = 0; i < candidates.length; i += DIRECTORY_SCAN_CONCURRENCY) {
				await allCompleted(candidates.slice(i, i + DIRECTORY_SCAN_CONCURRENCY).map(c => assertNativeCandidate(join(cwd, c.path), c)));
			}
		}
		const [main, keys, records, branches] = await allCompleted([
			outer ?? this.inspectRepository(cwd, cwd),
			this.gitOutput(["-C", cwd, "config", "--null", "--name-only", "--list", "--includes"], 256 * 1024),
			this.registeredWorktrees(cwd),
			this.nativeScan.readGitBatch?.(cwd, paths, "branches", cleanGitEnvironment(), verifyIndexes),
		] as const);
		// 条件引入和工作树私有配置会使同仓的远端或检出位置不同，不能从主仓推断。
		if (main.kind !== "active" || main.repository.commonGitDir !== join(cwd, ".git") || !main.repository.treeId ||
			!keys?.endsWith("\0") || keys.includes("\ufffd") || keys.split("\0").some(key =>
				key.toLowerCase() !== "extensions.worktreeconfig" && /^(?:include(?:if)?\.|extensions\.|core\.worktree$)/i.test(key)) ||
			!records || branches?.size !== paths.length) return;
		const base = worktreeEntry(records.get(cwd));
		if (!base || base.head !== main.repository.treeId) return;
		const identities = new Map<string, readonly string[]>();
		for (const path of paths) {
			const entry = worktreeEntry(records.get(join(cwd, path)));
			if (!entry || entry.branch === base.branch || entry.branch !== branches.get(path)?.[0]) return;
			identities.set(path, [entry.head, main.repository.sourceIdentity, "worktree"]);
		}
		return { identities, mainHead: base.head, branches };
	}

	private async readGitBatch(workspace: string, paths: readonly string[], kind: "identity" | "gitlinks", proveIndex = false) {
		if (this.useGitBatch && paths.length >= MIN_GIT_BATCH_ROOTS) return this.nativeScan.readGitBatch?.(workspace, paths, kind, cleanGitEnvironment(), proveIndex);
		return undefined;
	}

	private batchIdentity(workspace: string, absoluteRoot: string, fields?: readonly string[]): RepositoryInspection | undefined {
		if (fields === undefined) return undefined;
		// 仅 v2 双向核验的项目内检出与主仓共享 Git 目录，不从回执接受任意路径。
		const commonGitDir = join(fields[2] === "worktree" ? workspace : absoluteRoot, ".git");
		return { kind: "active", repository: { absoluteRoot, commonGitDir, sourceIdentity: fields[1]!.trim() ||
			`git:${commonGitDir}`, treeId: fields[0]! } };
	}

	private async inspectRepository(candidate: string, workspaceIdentity: string): Promise<RepositoryInspection> {
		const marker = await gitMarkerState(candidate);
		if (marker === "absent") {
			return { kind: "absent" };
		}

		let absoluteRoot: string;
		try {
			absoluteRoot = await realpath(candidate);
		} catch {
			return { kind: "broken", absoluteRoot: resolve(candidate) };
		}
		if (!isWithin(workspaceIdentity, absoluteRoot)) {
			return { kind: "absent" };
		}
		if (marker === "invalid") {
			return { kind: "broken", absoluteRoot };
		}
		if (await deadWorktreePointer(absoluteRoot)) {
			return { kind: "stale", absoluteRoot };
		}

		const details = await this.gitOutput([
			"-C",
			absoluteRoot,
			"rev-parse",
			"--show-toplevel",
			"--git-dir",
			"--git-common-dir",
			"HEAD",
		]);
		if (details === null) {
			// unborn repository 没有 HEAD；保留旧行为：root 仍可作为 active，但 treeId 为空。
			const metadata = await this.gitOutput([
				"-C",
				absoluteRoot,
				"rev-parse",
				"--show-toplevel",
				"--git-dir",
				"--git-common-dir",
			]);
			if (metadata === null) return { kind: "broken", absoluteRoot };
			const metadataLines = metadata.trimEnd().split("\n");
			if (metadataLines.length < 3) return { kind: "broken", absoluteRoot };
			const remote = await this.gitOutput(["-C", absoluteRoot, "config", "--get", "remote.origin.url"]);
			return {
				kind: "active",
				repository: {
					absoluteRoot,
					commonGitDir: resolve(absoluteRoot, metadataLines[2]),
					sourceIdentity: remote?.trim() || `git:${resolve(absoluteRoot, metadataLines[2])}`,
					treeId: null,
				},
			};
		}
		const lines = details.trimEnd().split("\n");
		if (lines.length < 3) {
			return { kind: "broken", absoluteRoot };
		}
		try {
			if ((await realpath(lines[0])) !== absoluteRoot) {
				return { kind: "broken", absoluteRoot };
			}
		} catch {
			return { kind: "broken", absoluteRoot };
		}

		const commonGitDir = resolve(absoluteRoot, lines[2]);
		const remote = await this.gitOutput(["-C", absoluteRoot, "config", "--get", "remote.origin.url"]);
		const head = lines[3] !== undefined && /^[0-9a-f]{40,64}$/.test(lines[3]) ? lines[3] : null;
		return {
			kind: "active",
			repository: {
				absoluteRoot,
				commonGitDir,
				sourceIdentity: remote?.trim() || `git:${commonGitDir}`,
				treeId: head?.trim() || null,
			},
		};
	}

	private activeRoot(workspaceIdentity: string, repository: RepositoryInfo): DiscoveredRoot {
		return {
			absoluteRoot: repository.absoluteRoot,
			commonGitDir: repository.commonGitDir,
			relativeRoot: workspaceRelativePath(workspaceIdentity, repository.absoluteRoot),
			gitBacked: true,
			state: "active",
			sourceIdentity: repository.sourceIdentity,
			privateRepositoryId: checksum(repository.sourceIdentity),
			treeId: repository.treeId,
		};
	}

	private async discoverGitlinks(
		workspaceIdentity: string,
		activeRoots: Map<string, DiscoveredRoot>,
		proofs?: Map<string, string>,
		previous?: ReadonlyMap<string, string>,
		branches?: ReadonlyMap<string, readonly string[]>,
	): Promise<Map<string, DiscoveredRoot>> {
		const result = new Map<string, DiscoveredRoot>();
		// 仅跳过已证明仍无 gitlink 的关联检出。主仓、未核验和变更的索引始终由 Git 读取。
		const roots = [...activeRoots.values()].filter(root => {
			if (!root.gitBacked || root.state !== "active") return false;
			const digest = previous?.get(root.absoluteRoot);
			return !digest || digest !== branches?.get(root.relativeRoot)?.[1];
		});
		const indexes = await this.readGitBatch(workspaceIdentity, roots.map(r => r.relativeRoot), "gitlinks", !!proofs);
		if (proofs && indexes) {
			for (const [path, fields] of indexes) {
				if (fields[0] === "" && fields[1]) proofs.set(join(workspaceIdentity, path), fields[1]);
			}
		}
		for (let index = 0; index < roots.length; index += REPOSITORY_READ_CONCURRENCY) {
			checkOperation();
			// 独立 index 限量并行读取；全部结束后仍按原顺序合并 gitlink，失败也不能留下在途进程。
			const stages = await allCompleted(roots.slice(index, index + REPOSITORY_READ_CONCURRENCY).map(async (root) => ({
				root,
				stage: indexes?.get(root.relativeRoot)?.[0] ?? await this.gitOutput(["-C", root.absoluteRoot, "ls-files", "--stage", "-z"]),
			})));
			for (const { root, stage } of stages) {
				checkOperation();
				if (stage === null) {
					throw new RootDiscoveryError("discovery_failed", "无法读取 Git index");
				}
				for (const gitlink of parseGitlinks(stage)) {
					const absolutePath = resolve(root.absoluteRoot, gitlink.relativePath);
					if (!isWithin(workspaceIdentity, absolutePath)) {
						continue;
					}
					const relativeRoot = workspaceRelativePath(workspaceIdentity, absolutePath);
					const existing = [...activeRoots.entries()].find(([, candidate]) => candidate.relativeRoot === relativeRoot);
					if (existing !== undefined) {
						activeRoots.set(existing[0], { ...existing[1], gitlinkOid: gitlink.oid });
						continue;
					}
					const state = await gitlinkState(absolutePath);
					const sourceIdentity = `${root.sourceIdentity}:${relativeRoot}`;
					result.set(relativeRoot, {
						absoluteRoot: absolutePath,
						relativeRoot,
						gitBacked: true,
						state,
						sourceIdentity,
						privateRepositoryId: checksum(sourceIdentity),
						treeId: null,
						gitlinkOid: gitlink.oid,
					});
				}
			}
		}
		return result;
	}

	/** 只收窄主工作区的文件级观察。独立仓库、子模块、嵌套子根、未登记或交叠的范围均沿用完整拓扑。 */
	async mainWorktreeTopology(topology: RootTopology, paths?: readonly string[]): Promise<RootTopology> {
		const { workspaceIdentity: cwd, roots } = topology, outer = roots[0];
		if (roots.length < 2 || outer?.relativeRoot !== "." || !outer.commonGitDir || !outer.treeId ||
			paths?.includes(".") || roots.length > MAX_MANUAL_PATHS + 1) return topology;
		const others = roots.slice(1);
		if (others.some(r => r.parentRoot !== "." || r.state !== "active" || r.gitlinkOid !== undefined ||
			r.commonGitDir !== outer.commonGitDir || !localWorktree(cwd, join(cwd, r.relativeRoot)))) return topology;
		const excludedWorktrees = others.map(r => r.relativeRoot);
		const fold = (p: string) => p.normalize("NFC").toUpperCase().normalize("NFC");
		try {
			if (paths && pathSetsOverlap(paths.map(fold), excludedWorktrees.map(fold))) return topology;
			// 多工作树只读一次主索引和登记表，分批限流核验各自的 HEAD、目录身份和反向指针。
			// 拓扑对象可能已过期。重新核对登记、分支和指针，不能拿发现阶段的证据直接排除子根。
			const shared = outer.commonGitDir === join(cwd, ".git") && await this.sharedWorktrees(cwd, excludedWorktrees);
			if (shared) {
				if (shared.mainHead !== outer.treeId || others.some(r => shared.identities.get(r.relativeRoot)?.[0] !== r.treeId) ||
					!await this.untrackedWorktrees(cwd, excludedWorktrees)) return topology;
				return { ...topology, roots: [outer], fingerprint: topologyFingerprint(cwd, [outer]), excludedWorktrees };
			}
			const lookup = await this.checkoutReader(cwd, excludedWorktrees);
			if (!lookup) return topology;
			for (let i = 0; i < others.length; i += REPOSITORY_READ_CONCURRENCY) {
				const checked = await allCompleted(others.slice(i, i + REPOSITORY_READ_CONCURRENCY).map(async child => {
					const info = await lookup(join(cwd, child.relativeRoot));
					return info && info.common === outer.commonGitDir && info.mainHead === outer.treeId && info.sourceHead === child.treeId;
				}));
				if (!checked.every(Boolean)) return topology;
			}
		} catch (error) { rethrowOperationFailure(error); return topology; }
		return { ...topology, roots: [outer], fingerprint: topologyFingerprint(cwd, [outer]), excludedWorktrees };
	}

	/** 保留锁定、可剪枝及分离 HEAD 的登记；只有数据完整时，缺席才能作为回收依据。 */
	async registeredWorktrees(cwd: string) {
		const list = await this.gitOutput(["-C", cwd, "worktree", "list", "--porcelain", "-z"], 256 * 1024);
		if (!list?.endsWith("\0\0") || list.includes("\ufffd")) return;
		const records = new Map<string, string[]>();
		for (const record of list.slice(0, -2).split("\0\0")) {
			const [field, ...attributes] = record.split("\0");
			if (!field?.startsWith("worktree ") || !attributes.length) return;
			const path = field.slice(9).replaceAll("/", sep);
			if (!isAbsolute(path) || resolve(path) !== path || records.has(path)) return;
			records.set(path, attributes);
		}
		if (records.has(cwd)) return records;
	}

	/** 在每轮开始时记录同级目录名称和已登记工作树，拒绝把已有路径当作本轮新建的工作树。 */
	async siblingPathsAtStart(cwd: string): Promise<ReadonlySet<string> | undefined> {
		const records = await this.registeredWorktrees(cwd);
		if (!records) return;
		const parent = dirname(cwd);
		const entries = await readdir(parent, { withFileTypes: true });
		if (entries.length > MAX_MANUAL_PATHS * 16) return;
		const roots = new Set(entries.map((entry) => join(parent, entry.name)));
		const groups = await allCompleted(LOCAL_WORKTREE_DIRS.map(async name => {
			const local = join(cwd, name);
			const dir = await lstat(local).catch(error => { if (!hasErrorCode(error, "ENOENT")) throw error; });
			if (!dir) return [];
			if (!dir.isDirectory() || await realpath(local) !== local) return [local];
			const names = await readdir(local);
			if (names.length > MAX_MANUAL_PATHS * 16) return;
			return names.map(child => join(local, child));
		}));
		for (const group of groups) {
			if (!group) return;
			for (const path of group) roots.add(path);
		}
		for (const path of records.keys()) roots.add(path);
		return roots;
	}

	/** 仅在成功创建工作树的工具窗口中使用；不能把启动前存在的普通目录当作新来源。 */
	async newSibling(cwd: string, previous: ReadonlySet<string>) {
		const records = await this.registeredWorktrees(cwd);
		if (!records) return;
		const roots = [...records.keys()].filter(root => {
			if (previous.has(root)) return false;
			if (dirname(root) === dirname(cwd)) return true;
			// 仅接受本轮新建的目录树，不能把原有分组里的普通目录当作本轮新来源。
			if (!localWorktree(cwd, root)) return false;
			const [dir, group] = relative(cwd, root).split(sep);
			const local = join(cwd, dir!);
			return !previous.has(local) && !previous.has(join(local, group!));
		});
		if (roots.length !== 1) return;
		const info = await this.siblingCheckout(cwd, roots[0]!);
		if (!info || info.mainHead === info.sourceHead) return info;
		// 同一条 Bash 可能新建工作树、生成文件并提交。只有新 HEAD 日志能证明从主提交
		// 起步且仅追加了一次普通提交，才允许后续快进；不能接收已有分支的历史差量。
		const log = await this.gitOutput(["--no-replace-objects", "-C", info.root, "reflog", "show",
			"--format=%H%x09%gs", "-n", "4", "HEAD"], 16 * 1024);
		const entries = log?.split(/\r?\n/);
		if (entries?.length === 4 && entries[0]?.startsWith(info.sourceHead + "\tcommit: ") &&
			entries[1] === info.mainHead + "\treset: moving to HEAD" && entries[2] === info.mainHead + "\t" && entries[3] === "") return info;
	}

	/** 检查尚未提交的旁置产物，包含暂存、新增和删除，不展开忽略目录。 */
	async siblingChanges(root: string) {
		const git = ["--no-replace-objects", "-C", root];
		const names = await allCompleted([
			this.gitOutput([...git, "diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", "HEAD", "--"], 256 * 1024),
			this.gitOutput([...git, "ls-files", "--others", "--exclude-standard", "-z"], 256 * 1024),
		]);
		const paths = new Set<string>();
		for (const list of names) {
			if (list === null || list.includes("\ufffd") || (list && !list.endsWith("\0"))) return;
			for (const path of list.split("\0")) if (path) paths.add(path);
		}
		if (paths.size <= MAX_MANUAL_PATHS) return [...paths].sort();
	}

	/** 先从本仓库的登记表选出可用检出目录，再核验双方 Git 目录及反向指针；不去其他项目探测仓库。 */
	async siblingCheckout(cwd: string, root: string): Promise<SiblingCheckout | undefined> {
		const local = localWorktree(cwd, root);
		if (root === cwd || (!local && dirname(root) !== dirname(cwd))) return;
		const lookup = await this.checkoutReader(cwd, local ? [relative(cwd, root)] : []);
		return lookup?.(root);
	}

	private async untrackedWorktrees(cwd: string, local: readonly string[]) {
		// 不能把主仓索引管理的内容（包括 gitlink）解释为可忽略的工作树。
		return await this.gitOutput(["--literal-pathspecs", "-C", cwd, "ls-files", "-z", "--", ...local], 16 * 1024) === "";
	}

	private async checkoutReader(cwd: string, local: readonly string[]) {
		if (local.length && !await this.untrackedWorktrees(cwd, local)) return;
		const records = await this.registeredWorktrees(cwd);
		if (!records) return;
		const nativePath = (path: string) => sep === "/" ? path : path.replaceAll("/", sep);
		const main = worktreeEntry(records.get(cwd));
		if (!main) return;
		const describe = async (dir: string) => (await this.gitOutput(["-C", dir, "rev-parse", "--path-format=absolute",
			"--show-toplevel", "--absolute-git-dir", "--git-common-dir", "HEAD"], 16 * 1024))?.trimEnd().split(/\r?\n/).map(nativePath);
		const a = await describe(cwd);
		if (a?.length !== 4 || a[0] !== cwd || a[3] !== main.head) return;
		const mainDir = a[1]!, common = a[2]!;
		return async (root: string): Promise<SiblingCheckout | undefined> => {
			const source = worktreeEntry(records.get(root));
			if (!source || main.branch === source.branch || await realpath(root) !== root) return;
			const marker = join(root, ".git"), pointer = await lstat(marker);
			if (!pointer.isFile() || !pointer.size || pointer.size > GIT_POINTER_MAX_BYTES) return;
			const b = await describe(root);
			if (b?.length !== 4 || b[0] !== root || b[3] !== source.head) return;
			const sourceDir = b[1]!;
			if (common !== b[2] || mainDir === sourceDir || dirname(sourceDir) !== join(common, "worktrees") ||
				(mainDir !== common && dirname(mainDir) !== join(common, "worktrees"))) return;
			const ids: string[] = [];
			for (const path of [cwd, root, common, mainDir, sourceDir]) {
				const st = await lstat(path, { bigint: true });
				if (!st.isDirectory() || !st.ino || await realpath(path) !== path) return;
				ids.push(`${st.dev}:${st.ino}:${st.birthtimeNs}`);
			}
			const backlink = await open(join(sourceDir, "gitdir"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
			try {
				const st = await backlink.stat();
				if (!st.isFile() || !st.size || st.size > GIT_POINTER_MAX_BYTES) return;
				const bytes = Buffer.alloc(st.size + 1);
				if ((await backlink.read(bytes, 0, bytes.length, 0)).bytesRead !== st.size ||
					nativePath(bytes.toString("utf8", 0, st.size).replace(/\r?\n$/, "")) !== marker) return;
			} finally { await backlink.close(); }
			return { root, branch: source.branch, common, mainDir, sourceDir, mainHead: main.head, sourceHead: source.head,
				key: checksum(JSON.stringify([root, main.branch, source.branch, mainDir, sourceDir, ids])) };
		};
	}

	/** 只查不可变提交的祖先关系和原始 blob 差量；不执行外部 diff、替换对象或修改真实索引。 */
	async fastForwardFiles(cwd: string, from: string, to: string) {
		const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
		if (from === to || from.length !== to.length || !oid.test(from) || !oid.test(to)) return;
		const git = ["--no-replace-objects", "-C", cwd];
		if (await this.gitOutput([...git, "merge-base", "--is-ancestor", from, to]) !== "") return;
		const output = await this.gitOutput([...git, "diff-tree", "--no-commit-id", "-r", "--raw", "-z", "--no-abbrev",
			"--no-renames", "--no-ext-diff", "--no-textconv", from, to, "--"], 256 * 1024);
		if (!output?.endsWith("\0") || output.includes("\ufffd")) return;
		const fields = output.slice(0, -1).split("\0");
		if (fields.length % 2 || fields.length > 2 * MAX_MANUAL_PATHS) return;
		const files = new Map<string, { oldMode: number; newMode: number; oldId: string; newId: string }>();
		for (let i = 0; i < fields.length; i += 2) {
			const m = /^:(000000|100644|100755) (000000|100644|100755) ([0-9a-f]+) ([0-9a-f]+) ([AMD])$/.exec(fields[i]!);
			const path = fields[i + 1]!;
			if (!m || m[3]!.length !== from.length || m[4]!.length !== from.length ||
				(m[1] === "000000") !== (m[5] === "A") || (m[5] === "A") !== /^0+$/.test(m[3]!) ||
				(m[2] === "000000") !== (m[5] === "D") || (m[5] === "D") !== /^0+$/.test(m[4]!) ||
				!path || files.has(path)) return;
			files.set(path, { oldMode: parseInt(m[1]!, 8), newMode: parseInt(m[2]!, 8), oldId: m[3]!, newId: m[4]! });
		}
		return files;
	}

	private async gitOutput(args: readonly string[], stdoutLimit?: number): Promise<string | null> {
		try {
			const result = await this.git.run(["-c", "core.fsmonitor=false", ...args], {
				env: cleanGitEnvironment(), stdoutLimit,
			});
			if (result.aborted || result.timedOut) {
				// 取消/超时不应被当成"仓库损坏"；有 context 时在这里重新抛出具体原因。
				checkOperation();
			}
			return result.killed ? null : result.stdout;
		} catch (error) {
			if (error instanceof GitRunError && error.code === "git_termination_failed") {
				// 无法证明子进程已停止：上层必须保留 lease 并走恢复，不能继续扫描。
				throw error;
			}
			if (error instanceof OperationError) {
				throw error;
			}
			return null;
		}
	}
}

function worktreeEntry(fields: readonly string[] | undefined) {
	if (fields?.length !== 2) return;
	const head = /^HEAD ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(fields[0]!)?.[1];
	const branch = /^branch refs\/heads\/([^\x00-\x20\x7f]+)$/.exec(fields[1]!)?.[1];
	return head && branch && !/^0+$/.test(head) ? { head, branch } : undefined;
}

function topologyChangeSetIsStable(
	changes: NativeChangeSet | undefined,
	cursor: NativeChangeCursor,
): changes is NativeChangeSet {
	return changes !== undefined && changes.trusted && changes.instance === cursor.instance &&
		changes.sequence >= cursor.sequence && changes.directories.length === 0 &&
		!changes.files.some((path) => path.split("/").at(-1)?.toLowerCase() === ".git");
}

async function assertNativeCandidate(path: string, candidate: NativeRepositoryCandidate): Promise<void> {
	try {
		const metadata = await lstat(path, { bigint: true });
		if (!metadata.isDirectory() || metadata.dev !== candidate.dev || metadata.ino !== candidate.ino ||
			await realpath(path) !== path) {
			throw new RootDiscoveryError("discovery_failed", `native 扫描后仓库目录身份发生变化：${candidate.path}`);
		}
	} catch (error) {
		if (error instanceof RootDiscoveryError) throw error;
		throw new RootDiscoveryError("discovery_failed", `无法复核 native 仓库候选：${candidate.path}`, { cause: error });
	}
}

/** 空作用域没有任何待认领的文件或 Git 根，只绑定工作区本身。不能用于非空捕获。 */
export function emptyScopeTopology(workspaceIdentity: string): RootTopology {
	const roots = buildRoots([syntheticRoot(workspaceIdentity)]);
	return { workspaceIdentity, roots, fingerprint: topologyFingerprint(workspaceIdentity, roots) };
}

function syntheticRoot(workspaceIdentity: string): DiscoveredRoot {
	return {
		absoluteRoot: workspaceIdentity,
		relativeRoot: ".",
		gitBacked: false,
		state: "active",
		sourceIdentity: workspaceIdentity,
		privateRepositoryId: checksum(workspaceIdentity),
		treeId: null,
	};
}

function brokenRoot(workspaceIdentity: string, absoluteRoot: string): DiscoveredRoot {
	const relativeRoot = workspaceRelativePath(workspaceIdentity, absoluteRoot);
	const sourceIdentity = `broken:${absoluteRoot}`;
	return {
		absoluteRoot,
		relativeRoot,
		gitBacked: false,
		state: "broken",
		sourceIdentity,
		privateRepositoryId: checksum(sourceIdentity),
		treeId: null,
	};
}

// git worktree 的 .git 文件是 "gitdir: <path>" 指针；项目从其他机器/位置搬移后，
// 指针常指向本机不存在的 gitdir（例如虚拟机共享目录的绝对路径）。这种可证明失效的
// 指针不再代表可用仓库，按未初始化根处理：内容不进入快照，也不会被 restore 触碰。
async function deadWorktreePointer(absoluteRoot: string): Promise<boolean> {
	const pointerPath = join(absoluteRoot, ".git");
	let content: string;
	try {
		const marker = await lstat(pointerPath);
		if (!marker.isFile()) return false;
		content = await readFile(pointerPath, "utf8");
	} catch {
		return false;
	}
	if (content.length > GIT_POINTER_MAX_BYTES) return false;
	const firstLine = content.split("\n", 1)[0] ?? "";
	const match = /^gitdir: (.+)$/.exec(firstLine.trimEnd());
	if (match === null) return false;
	const gitDirectory = isAbsolute(match[1]) ? resolve(match[1]) : resolve(absoluteRoot, match[1]);
	try {
		await stat(gitDirectory);
		return false;
	} catch (error) {
		return hasErrorCode(error, "ENOENT");
	}
}

function staleWorktreeRoot(workspaceIdentity: string, absoluteRoot: string): DiscoveredRoot {
	const relativeRoot = workspaceRelativePath(workspaceIdentity, absoluteRoot);
	const sourceIdentity = `stale-worktree:${absoluteRoot}`;
	return {
		absoluteRoot,
		relativeRoot,
		gitBacked: true,
		state: "uninitialized",
		sourceIdentity,
		privateRepositoryId: checksum(sourceIdentity),
		treeId: null,
	};
}

function buildRoots(discovered: readonly DiscoveredRoot[]): DiscoveryRoot[] {
	const unique = new Map<string, DiscoveredRoot>();
	for (const root of discovered) {
		unique.set(root.relativeRoot, root);
	}
	const paths = [...unique.keys()].sort(comparePaths);
	return paths.map((relativeRoot) => {
		const root = unique.get(relativeRoot) as DiscoveredRoot;
		const parentRoot = paths
			.filter((candidate) => isStrictAncestor(candidate, relativeRoot))
			.sort((left, right) => right.length - left.length || comparePaths(left, right))[0] ?? null;
		return {
			relativeRoot,
			parentRoot,
			state: root.state,
			sourceIdentity: root.sourceIdentity,
			privateRepositoryId: root.privateRepositoryId,
			treeId: root.treeId,
			gitBacked: root.gitBacked,
			...(root.commonGitDir === undefined ? {} : { commonGitDir: root.commonGitDir }),
			...(root.gitlinkOid === undefined ? {} : { gitlinkOid: root.gitlinkOid }),
		};
	});
}

async function canonicalWorkspaceRoot(workspaceRoot: string): Promise<string> {
	try {
		return await realpath(workspaceRoot);
	} catch {
		throw new RootDiscoveryError("workspace_not_found", "workspace 根目录不存在");
	}
}

async function gitMarkerState(candidate: string): Promise<"absent" | "safe" | "invalid"> {
	try {
		const marker = await lstat(join(candidate, ".git"));
		if (marker.isSymbolicLink()) {
			return "invalid";
		}
		return marker.isDirectory() || marker.isFile() ? "safe" : "invalid";
	} catch (error) {
		return hasErrorCode(error, "ENOENT") ? "absent" : "invalid";
	}
}

async function isSafeDirectory(directory: string, workspaceIdentity: string): Promise<boolean> {
	try {
		const metadata = await lstat(directory);
		if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
			return false;
		}
		return isWithin(workspaceIdentity, await realpath(directory));
	} catch {
		return false;
	}
}

async function gitlinkState(absolutePath: string): Promise<DiscoveryRoot["state"]> {
	try {
		await lstat(absolutePath);
	} catch {
		return "uninitialized";
	}
	// git worktree / 部分 checkout 会为 gitlink 留下空目录骨架（可能含指向共享依赖的 symlink）；
	// 内容寻址快照只跟踪文件，不含任何文件的目录与未初始化等价，避免整个 workspace 无法快照。
	return (await directoryTreeContainsFile(absolutePath)) ? "broken" : "uninitialized";
}

const SKELETON_NOISE_FILES = new Set([".DS_Store", "desktop.ini", "Thumbs.db"]);

async function directoryTreeContainsFile(directory: string): Promise<boolean> {
	checkOperation();
	let entries;
	try {
		entries = await readdir(directory, { withFileTypes: true });
	} catch {
		return true;
	}
	for (const entry of entries) {
		if (entry.isDirectory()) {
			if (await directoryTreeContainsFile(join(directory, entry.name))) return true;
		} else if (entry.isSymbolicLink() || SKELETON_NOISE_FILES.has(entry.name)) {
			// symlink 不适随也不计内容：uninitialized 根下的内容不被捕获也不会被 restore 触碰，
			// 原样保留不会丢失；OS 噪音文件不应让整个 workspace 无法快照。
			continue;
		} else {
			return true;
		}
	}
	return false;
}

export function cleanGitEnvironment(): Readonly<Record<string, string | undefined>> {
	return {
		GIT_DIR: undefined,
		GIT_WORK_TREE: undefined,
		GIT_INDEX_FILE: undefined,
		GIT_COMMON_DIR: undefined,
		GIT_OBJECT_DIRECTORY: undefined,
		GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
		GIT_NAMESPACE: undefined,
		GIT_OPTIONAL_LOCKS: "0",
		GIT_CONFIG_COUNT: undefined,
		GIT_CONFIG_PARAMETERS: undefined,
		GIT_CONFIG_SYSTEM: undefined,
		GIT_CONFIG_GLOBAL: undefined,
		GIT_CONFIG_NOSYSTEM: undefined,
		GIT_ATTR_NOSYSTEM: undefined,
	};
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function parseGitlinks(stage: string): Array<{ oid: string; relativePath: string }> {
	const gitlinks: Array<{ oid: string; relativePath: string }> = [];
	for (const entry of stage.split("\0")) {
		if (entry.length === 0) {
			continue;
		}
		const separator = entry.indexOf("\t");
		if (separator < 0) {
			continue;
		}
		const metadata = entry.slice(0, separator).split(" ");
		if (metadata[0] !== "160000" || metadata.length < 2) {
			continue;
		}
		gitlinks.push({ oid: metadata[1], relativePath: entry.slice(separator + 1) });
	}
	return gitlinks;
}

function workspaceRelativePath(workspaceIdentity: string, absolutePath: string): string {
	const value = relative(workspaceIdentity, absolutePath);
	return value.length === 0 ? "." : value.split(sep).join("/");
}

function isWithin(parent: string, candidate: string): boolean {
	const value = relative(parent, candidate);
	return value.length === 0 || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
}

function isStrictAncestor(parent: string, child: string): boolean {
	return parent === "." ? child !== "." : child.startsWith(`${parent}/`);
}

function comparePaths(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
