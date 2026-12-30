import { constants, rmSync } from "node:fs";
import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { checksum } from "./encoding.ts";
import { DEFAULT_GIT_TIMEOUT_MS, GitRunError, runSupervisedProcess } from "./git-runner.ts";
import { allowsNativeLeafCache, allowsNativeMountFastPaths, probeNativeCapabilities } from "./native-capabilities.ts";
import { nativeExecutable } from "./native-restore.ts";
import { checkOperation, configuredTimeout, OperationError, operationProcessOptions } from "./operation-context.ts";
import { LOCAL_WORKTREE_DIRS } from "./path-safety.ts";
import { ResidentScanClient } from "./resident-scan-client.ts";

export interface NativeRepositoryCandidate {
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
}

export interface NativeDirectoryScan {
	readonly directories: number;
	readonly repositories: readonly NativeRepositoryCandidate[];
	/** 常驻 helper 当前变更序号；旧 helper 或一次性扫描没有该字段。 */
	readonly changeSequence?: number;
	/** 变更序号所属的 helper 实例；重启后的序号不可比较。 */
	readonly changeInstance?: string;
}

export interface NativeChangeCursor {
	readonly sequence: number;
	readonly instance: string;
}

export interface NativeChangeSet {
	readonly files: readonly string[];
	readonly directories: readonly string[];
	readonly trusted: boolean;
	readonly sequence: number;
	readonly instance: string;
}

export type GitReadKind = "identity" | "gitlinks" | "branches";

export interface NativeDirectoryScanPort {
	scan(workspaceRoot: string): Promise<NativeDirectoryScan | undefined>;
	canBatchGit?(workspace: string): Promise<boolean>;
	canBatchWorktrees?(workspace: string): Promise<boolean>;
	retainForUndo?(): void;
	/** 每次读取现场 Git 信息；没有返回证据的根须走原有单仓查询。 */
	readGitBatch?(workspace: string, paths: readonly string[], kind: GitReadKind,
		env: Readonly<Record<string, string | undefined>>, proveIndex?: boolean): Promise<ReadonlyMap<string, readonly string[]> | undefined>;
	/** 重新排空事件并核验缓存后，返回指定子树的完整文件/符号链接名。 */
	scanLeaves?(workspaceRoot: string, roots: readonly string[]): Promise<string[] | undefined>;
	canVerifyColdLeaves?(workspaceRoot: string): Promise<boolean>;
	/** 最近一次 native 扫描对应的变更游标；未建立常驻监听时返回 undefined。 */
	changeCursor?(): NativeChangeCursor | undefined;
	/** 查询自指定变更游标以来的文件/目录变化；不可信时返回 undefined。 */
	changesSince?(workspaceRoot: string, cursor: NativeChangeCursor): Promise<NativeChangeSet | undefined>;
	/** 仅重置常驻 helper 看门狗，不触发扫描。 */
	keepAlive?(): void;
	/** 可选的会话级预热；测试替身和旧调用方无需实现。 */
	prewarm?(workspaceRoot: string): void;
	/** 运行时销毁时关闭常驻 helper，避免跨会话遗留进程。 */
	dispose?(): Promise<void>;
}

const LEAF_CACHE_MAX_PATHS = 65_536;
const LEAF_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const nativeScanCacheDirectories = new Set<string>();
let nativeScanCacheCleanupRegistered = false;

function registerNativeScanCacheDirectory(directory: string): void {
	nativeScanCacheDirectories.add(directory);
	if (nativeScanCacheCleanupRegistered) return;
	nativeScanCacheCleanupRegistered = true;
	process.once("exit", () => {
		for (const path of nativeScanCacheDirectories) {
			try { rmSync(path, { recursive: true, force: true }); } catch { /* 退出阶段尽力清理 */ }
		}
	});
}

function isPathInside(root: string, candidate: string): boolean {
	const child = relative(resolve(root), resolve(candidate));
	return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

/** 原生 helper 能力之外，目录快照只在逐目录元数据仍可证明时复用。 */
export class NativeDirectoryScanner implements NativeDirectoryScanPort {
	private readonly executable: string | undefined;
	private capabilities: Promise<ReadonlySet<string>> | undefined;
	private cacheDirectory: Promise<string> | undefined;
	private resident: {
		readonly workspaceRoot: string;
		readonly cachePath: string | undefined;
		readonly client: ResidentScanClient;
		lastSequence?: number;
		lastInstance?: string;
		lastLeaves?: { readonly roots: readonly string[]; readonly paths: readonly string[]; readonly digest: string };
	} | undefined;
	private prewarmInFlight: { readonly workspaceRoot: string; readonly promise: Promise<void> } | undefined;

	constructor(executable = nativeExecutable()) {
		this.executable = process.env.PI_UNDO_DISABLE_NATIVE === "1" || process.platform === "win32"
			? undefined : executable;
	}

	/**
	 * 会话初始化时只预热常驻扫描，不触发一次性 helper。
	 * 正式 discover 会等待这次预热完成，然后请求同一个 serve 缓存，保证变化仍被事件失效检查覆盖。
	 */
	prewarm(workspaceRoot: string): void {
		if (this.executable === undefined || this.prewarmInFlight?.workspaceRoot === workspaceRoot) return;
		const promise = this.prewarmResident(workspaceRoot).catch(() => undefined).finally(() => {
			if (this.prewarmInFlight?.promise === promise) this.prewarmInFlight = undefined;
		});
		this.prewarmInFlight = { workspaceRoot, promise };
	}

	/** 运行时销毁时关闭常驻 helper。 */
	async dispose(): Promise<void> {
		await this.prewarmInFlight?.promise;
		await this.resident?.client.close();
		this.resident = undefined;
	}

	private async prewarmResident(workspaceRoot: string): Promise<void> {
		// discovery 用 canonical identity 建立 resident；预热也必须使用同一路径，
		// 否则符号链接（macOS 的 /var → /private/var）会导致 helper 被重建。
		const canonicalRoot = await realpath(workspaceRoot).catch(() => workspaceRoot);
		if (!await allowsNativeMountFastPaths(canonicalRoot)) return;
		const temporaryRoot = await realpath(tmpdir()).catch(() => undefined);
		if (temporaryRoot === undefined || isPathInside(canonicalRoot, temporaryRoot)) return;
		const requestDirectory = await mkdtemp(join(temporaryRoot, "pi-undo-native-serve-probe-"));
		try {
			const capabilities = await this.probeCapabilities(requestDirectory);
			if (!capabilities.has("scan-serve-v1")) return;
			const cachePath = capabilities.has("scan-serve-cache-v1")
				? await this.directoryCachePath(canonicalRoot, temporaryRoot, requestDirectory)
				: undefined;
			const client = this.ensureResident(canonicalRoot, cachePath);
			if (client !== undefined) await client.prewarm();
		} finally {
			await rm(requestDirectory, { recursive: true, force: true }).catch(() => {});
		}
	}

	private ensureResident(workspaceRoot: string, cachePath: string | undefined): ResidentScanClient | undefined {
		if (this.executable === undefined) return undefined;
		if (this.resident?.workspaceRoot === workspaceRoot && this.resident.cachePath === cachePath) {
			return this.resident.client;
		}
		if (this.resident !== undefined) void this.resident.client.close();
		const client = new ResidentScanClient(
			this.executable,
			workspaceRoot,
			configuredTimeout("PI_UNDO_OPERATION_TIMEOUT_MS", 300_000),
			cachePath,
		);
		this.resident = { workspaceRoot, cachePath, client };
		return client;
	}

	async scan(workspaceRoot: string): Promise<NativeDirectoryScan | undefined> {
		checkOperation();
		if (this.executable === undefined || !await allowsNativeMountFastPaths(workspaceRoot)) return undefined;
		const pendingPrewarm = this.prewarmInFlight;
		if (pendingPrewarm?.workspaceRoot === workspaceRoot) await pendingPrewarm.promise;
		checkOperation();
		// TMPDIR 可能通过符号链接指向工作区；先核验真实路径，再创建任何请求或缓存。
		const temporaryRoot = await realpath(tmpdir()).catch(() => undefined);
		if (temporaryRoot === undefined || isPathInside(workspaceRoot, temporaryRoot)) return undefined;
		const requestDirectory = await mkdtemp(join(temporaryRoot, "pi-undo-native-scan-"));
		try {
			const capabilities = await this.probeCapabilities(requestDirectory);
			const version = capabilities.has("scan-directories-v2") ? "v2"
				: capabilities.has("scan-directories-v1") ? "v1" : undefined;
			if (version === undefined) return undefined;

			// 旧 helper 不认识握手里的 cachePath（deny_unknown_fields）；能力未声明时不发送。
			const cachePath = version === "v2" && capabilities.has("scan-serve-cache-v1")
				? await this.directoryCachePath(workspaceRoot, temporaryRoot, requestDirectory) : undefined;
			if (capabilities.has("scan-serve-v1")) {
				const client = this.ensureResident(workspaceRoot, cachePath);
				if (client !== undefined) {
					const response = await client.scan();
					checkOperation();
					if (response !== undefined) {
						const parsed = parseResidentResponse(response);
						if (parsed !== undefined) {
							const resident = this.resident;
							if (resident !== undefined) {
								resident.lastSequence = parsed.changeSequence;
								resident.lastInstance = parsed.changeInstance;
							}
							return parsed;
						}
						client.reset();
					}
				}
				// serve 失败或协议无效：继续使用一次性 helper。
			}

			const budget = operationProcessOptions(configuredTimeout("PI_UNDO_OPERATION_TIMEOUT_MS", 300_000));
			const requestPath = join(requestDirectory, "request.json");
			await writeFile(requestPath, JSON.stringify({
				schemaVersion: version === "v2" ? 2 : 1,
				workspaceRoot,
				...(cachePath === undefined ? {} : { cachePath }),
			}), { mode: 0o600, flag: "wx" });
			const result = await runSupervisedProcess({
				command: this.executable,
				args: ["--scan-directories", requestPath],
				...budget,
				outputLimitBytes: 32 * 1024 * 1024,
				outputOverflow: "terminate",
				diagnosticCommand: "native:scan-directories",
			});
			if (!result.stopped) throw new GitRunError("git_termination_failed", "native 目录扫描进程未能确认终止");
			if (result.outcome === "cancelled") {
				checkOperation();
				throw new OperationError("operation_cancelled", "native 目录扫描已被取消");
			}
			if (result.outcome === "timeout") throw new OperationError("operation_timeout", "native 目录扫描超时");
			if (result.outcome !== "exit" || result.code !== 0) {
				throw new Error(`native 目录扫描失败：${result.stderr.toString("utf8").trim() || result.outcome}`);
			}
			checkOperation();
			return parseScanResponse(result.stdout.toString("utf8"));
		} finally {
			await rm(requestDirectory, { recursive: true, force: true }).catch(() => {});
		}
	}

	async canBatchGit(workspace: string): Promise<boolean> {
		return process.platform === "darwin" && this.executable !== undefined &&
			(await this.capabilities)?.has("git-read-batch-v1") === true && await allowsNativeLeafCache(workspace);
	}

	async canBatchWorktrees(workspace: string): Promise<boolean> {
		const capabilities = await this.capabilities;
		return capabilities?.has("git-worktree-branches-v1") === true && capabilities.has("git-read-batch-v2") &&
			await this.canBatchGit(workspace);
	}

	async readGitBatch(workspace: string, paths: readonly string[], kind: GitReadKind,
		env: Readonly<Record<string, string | undefined>>, proveIndex = false): Promise<ReadonlyMap<string, readonly string[]> | undefined> {
		if (!this.executable || !await this.canBatchGit(workspace)) return undefined;
		const v2 = (await this.capabilities)?.has("git-read-batch-v2") === true;
		if (kind === "branches" && (!v2 || !(await this.capabilities)?.has("git-worktree-branches-v1"))) return undefined;
		const proof = proveIndex && kind !== "identity" && v2 && (await this.capabilities)?.has("git-index-proof-v1");
		const request = proof ? kind + "-proof" : kind;
		const rows = new Map<string, readonly string[]>();
		for (let i = 0; i < paths.length; i += 32) {
			const batch = paths.slice(i, i + 32);
			if (batch.reduce((n, p) => n + Buffer.byteLength(p), 0) > 32 * 1024 ||
				batch.some((p) => p !== "." && p.split("/").some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git"))) continue;
			const result = await runSupervisedProcess({
				command: this.executable, args: [v2 ? "--git-read-batch-v2" : "--git-read-batch-v1", request, workspace, ...batch], env,
				...operationProcessOptions(configuredTimeout("PI_UNDO_GIT_TIMEOUT_MS", DEFAULT_GIT_TIMEOUT_MS)), diagnosticCommand: `native:git-${kind}`,
				outputLimitBytes: 4 * 1024 * 1024, outputOverflow: "terminate", confirmExitGroup: true,
			});
			if (!result.stopped) throw new GitRunError("git_termination_failed", "Git 批读进程组未确认退出");
			checkOperation();
			if (result.outcome === "timeout") throw new OperationError("operation_timeout", "Git 批读超时");
			if (result.outcome === "cancelled") throw new OperationError("operation_cancelled", "Git 批读已取消");
			if (result.outcome !== "exit" || result.code !== 0) throw new Error("Git 批读失败");
			const value: unknown = JSON.parse(result.stdout.toString("utf8"));
			if (!isRecord(value) || value.ok !== true || value.kind !== request || !Array.isArray(value.rows) ||
				value.rows.length !== batch.length) throw new Error("Git 批读回执不完整");
			for (const [j, row] of value.rows.entries()) {
				if (!Array.isArray(row) || row.length !== 2 || row[0] !== batch[j]) throw new Error("Git 批读根不匹配");
				const fields: unknown = row[1];
				if (fields === null) continue;
				const local = v2 && LOCAL_WORKTREE_DIRS.some(dir => batch[j].startsWith(dir + "/"));
				if (!Array.isArray(fields) || fields.some(v => typeof v !== "string")) throw new Error("Git 批读记录无效");
				if (kind === "identity") {
					const linked = local && fields.length === 3 && fields[2] === "worktree";
					if ((!linked && fields.length !== 2) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(fields[0])) throw new Error("Git 批读记录无效");
				} else {
					const proved = proof && local && fields.length === 2 && /^[0-9a-f]{64}$/.test(fields[1]) &&
						(kind === "branches" || fields[0] === "");
					if ((!proved && fields.length !== 1) || (kind === "branches" ? !local || !/^[^\x00-\x20\x7f\ufffd]+$/.test(fields[0]) :
						!validGitlinkRecords(fields[0]))) throw new Error("Git 批读记录无效");
				}
				rows.set(row[0], fields);
			}
		}
		return rows;
	}

	async canVerifyColdLeaves(workspaceRoot: string): Promise<boolean> {
		return process.platform === "darwin" && this.resident?.workspaceRoot === workspaceRoot &&
			(await this.capabilities)?.has("scan-serve-fresh-leaves-v1") === true && await allowsNativeLeafCache(workspaceRoot);
	}

	async scanLeaves(workspaceRoot: string, roots: readonly string[]): Promise<string[] | undefined> {
		checkOperation();
		const resident = this.resident;
		// 复用 discovery 已建立的监听；旧 helper、其他根和不可靠挂载保持原枚举。
		if (resident?.workspaceRoot !== workspaceRoot ||
			!await allowsNativeMountFastPaths(workspaceRoot) || !await allowsNativeLeafCache(workspaceRoot)) return undefined;
		const capabilities = await this.capabilities;
		if (!capabilities?.has("scan-serve-leaves-v1")) return undefined;
		const conditional = capabilities.has("scan-serve-leaf-digest-v1");
		const requested = [...roots];
		const previous = resident.lastLeaves;
		const cached = previous !== undefined && previous.roots.length === requested.length && requested.every((root, i) => root === previous.roots[i])
			? previous : undefined;
		const response = cached === undefined ? await resident.client.scan(undefined, requested)
			: await resident.client.scan(undefined, requested, cached.digest);
		checkOperation();
		if (response === undefined) return undefined;
		const parsed = parseResidentResponse(response);
		if (parsed === undefined) {
			resident.client.reset();
			return undefined;
		}
		resident.lastSequence = parsed.changeSequence;
		resident.lastInstance = parsed.changeInstance;
		if (response.matchedLeafDigest !== undefined) {
			// 只有本次确实发过的摘要可以替代完整结果，不能接受主动回送或含糊的响应。
			if (cached !== undefined && response.matchedLeafDigest === cached.digest && response.leaves === undefined) {
				return [...cached.paths];
			}
			resident.client.reset();
			return undefined;
		}
		// null 表示子树含仓库标记、特殊项或超过预算，必须改由 Git 精确枚举。
		if (response.leaves === null) return undefined;
		const paths = response.leaves;
		const seen = new Set<string>();
		let pathBytes = 0;
		if (!Array.isArray(paths) || paths.length > 262_144 || paths.some((path) => {
			if (typeof path !== "string" || path.includes("\0") ||
				path.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git") ||
				!requested.some((root) => path.startsWith(`${root}/`)) || seen.has(path)) return true;
			seen.add(path);
			if (conditional) pathBytes += Buffer.byteLength(path) + 1;
			return false;
		})) {
			resident.client.reset();
			return undefined;
		}
		if (conditional) {
			resident.lastLeaves = undefined;
			if (paths.length > 0 && paths.length <= LEAF_CACHE_MAX_PATHS && pathBytes <= LEAF_CACHE_MAX_BYTES &&
				requested.length <= 512 && requested.reduce((n, root) => n + Buffer.byteLength(root) + 1, 0) <= 24 * 1024) {
				// 保留原生响应顺序，避免 UTF-16 与 UTF-8 排序差异；不与调用方共享数组。
				resident.lastLeaves = { roots: requested, paths: [...paths], digest: checksum(`${paths.join("\0")}\0`) };
			}
		}
		return paths as string[];
	}

	changeCursor(): NativeChangeCursor | undefined {
		const resident = this.resident;
		return resident?.lastSequence === undefined || resident.lastInstance === undefined
			? undefined
			: { sequence: resident.lastSequence, instance: resident.lastInstance };
	}

	async changesSince(workspaceRoot: string, cursor: NativeChangeCursor): Promise<NativeChangeSet | undefined> {
		checkOperation();
		const resident = this.resident;
		if (resident?.workspaceRoot !== workspaceRoot || this.executable === undefined ||
			!await allowsNativeMountFastPaths(workspaceRoot)) return undefined;
		const capabilities = this.capabilities === undefined ? undefined : await this.capabilities;
		if (capabilities?.has("scan-serve-changes-v1") !== true) return undefined;
		const response = await resident.client.changesSince(cursor.sequence, cursor.instance);
		checkOperation();
		if (response === undefined) return undefined;
		const parsed = parseChangesResponse(response);
		if (parsed === undefined) {
			resident.client.reset();
			return undefined;
		}
		// 实例不匹配只说明 helper 重启过；保留新 helper 的游标，下一次仍可正常工作。
		resident.lastSequence = parsed.sequence;
		resident.lastInstance = parsed.instance;
		return parsed;
	}

	retainForUndo(): void {
		this.resident?.client.retainForUndo();
	}

	keepAlive(): void {
		const resident = this.resident;
		if (resident === undefined || this.capabilities === undefined) return;
		void this.capabilities.then((capabilities) => {
			if (capabilities.has("scan-serve-changes-v1")) void resident.client.keepAlive().catch(() => undefined);
		}).catch(() => undefined);
	}

	private async probeCapabilities(directory: string): Promise<ReadonlySet<string>> {
		try {
			await access(this.executable!, constants.X_OK);
		} catch {
			return new Set<string>();
		}
		if (this.capabilities === undefined) {
			const probe = probeNativeCapabilities(this.executable!, directory).catch((error) => {
				// 取消或未确认退出不能污染后续操作的能力缓存；普通的不支持结果由
				// probeNativeCapabilities 返回空集合并可安全缓存。
				this.capabilities = undefined;
				throw error;
			});
			this.capabilities = probe;
		}
		return await this.capabilities;
	}

	private async directoryCachePath(
		workspaceRoot: string,
		temporaryRoot: string,
		requestDirectory: string,
	): Promise<string> {
		try {
			if (this.cacheDirectory === undefined) {
				this.cacheDirectory = mkdtemp(join(temporaryRoot, "pi-undo-native-scan-cache-")).catch((error) => {
					this.cacheDirectory = undefined;
					throw error;
				});
			}
			const directory = await this.cacheDirectory;
			if (isPathInside(workspaceRoot, directory)) {
				// 工作区切换后不再把该目录当成本实例可以删除的私有缓存。
				nativeScanCacheDirectories.delete(directory);
				this.cacheDirectory = undefined;
				return join(requestDirectory, "directories.json");
			}
			registerNativeScanCacheDirectory(directory);
			return join(directory, "directories.json");
		} catch {
			this.cacheDirectory = undefined;
			return join(requestDirectory, "directories.json");
		}
	}
}

function validGitlinkRecords(value: string): boolean {
	return value === "" || (value.endsWith("\0") && value.slice(0, -1).split("\0")
		.every((line) => /^160000 (?:[0-9a-f]{40}|[0-9a-f]{64}) [0-3]\t[\s\S]+$/.test(line)));
}

function parseScanResponse(text: string): NativeDirectoryScan | undefined {
	const value: unknown = JSON.parse(text);
	// 深度上限是执行器的资源边界；此时丢弃部分结果，由 TypeScript 从根完整重扫。
	if (isRecord(value) && value.ok === false && value.code === "depth_limit") return undefined;
	if (!isRecord(value) || value.ok !== true || !Number.isSafeInteger(value.directories) ||
		(value.directories as number) < 1 || !Array.isArray(value.repositories) ||
		value.repositories.length >= (value.directories as number)) {
		throw new Error("native 目录扫描响应无效");
	}
	const seen = new Set<string>();
	const repositories = value.repositories.map((candidate): NativeRepositoryCandidate => {
		if (!isRecord(candidate) || typeof candidate.path !== "string" || candidate.path.includes("\0") ||
			candidate.path.split("/").some((part) => part === "" || part === "." || part === ".." || part === ".git") ||
			seen.has(candidate.path)) {
			throw new Error("native 仓库候选路径无效");
		}
		seen.add(candidate.path);
		return { path: candidate.path, dev: parseIdentity(candidate.dev), ino: parseIdentity(candidate.ino) };
	});
	const changeSequence = parseChangeSequence(value.changeSeq);
	const changeInstance = parseChangeInstance(value.changeInstance);
	return {
		directories: value.directories as number,
		repositories,
		...(changeSequence === undefined ? {} : { changeSequence }),
		...(changeInstance === undefined ? {} : { changeInstance }),
	};
}

function parseResidentResponse(value: Record<string, unknown>): NativeDirectoryScan | undefined {
	try {
		return parseScanValue(value);
	} catch {
		return undefined;
	}
}

function parseScanValue(value: unknown): NativeDirectoryScan | undefined {
	if (!isRecord(value) || value.ok !== true || !Number.isSafeInteger(value.directories) ||
		(value.directories as number) < 1 || !Array.isArray(value.repositories) ||
		value.repositories.length >= (value.directories as number)) {
		throw new Error("native 目录扫描响应无效");
	}
	const seen = new Set<string>();
	const repositories: NativeRepositoryCandidate[] = [];
	for (const candidate of value.repositories) {
		if (!isRecord(candidate) || typeof candidate.path !== "string" || candidate.path.includes("\0") ||
			candidate.path.split("/").some((part) => part === "" || part === "." || part === ".." || part === ".git") ||
			seen.has(candidate.path)) {
			throw new Error("native 仓库候选路径无效");
		}
		seen.add(candidate.path);
		repositories.push({ path: candidate.path, dev: parseIdentity(candidate.dev), ino: parseIdentity(candidate.ino) });
	}
	const changeSequence = parseChangeSequence(value.changeSeq);
	const changeInstance = parseChangeInstance(value.changeInstance);
	return {
		directories: value.directories as number,
		repositories,
		...(changeSequence === undefined ? {} : { changeSequence }),
		...(changeInstance === undefined ? {} : { changeInstance }),
	};
}

function parseChangesResponse(value: Record<string, unknown>): NativeChangeSet | undefined {
	try {
		const sequence = parseChangeSequence(value.changeSeq);
		const instance = parseChangeInstance(value.changeInstance);
		if (value.ok !== true || value.supported !== true ||
			sequence === undefined || instance === undefined) return undefined;
		const files = parseChangePaths(value.changedFiles);
		const directories = parseChangePaths(value.changedDirs);
		if (files === undefined || directories === undefined) return undefined;
		return { files, directories, trusted: value.trusted === true, sequence, instance };
	} catch {
		return undefined;
	}
}

function parseChangePaths(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.length > 65_536) return undefined;
	const paths: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string" || entry.length === 0 || entry.includes("\0") ||
			entry.split("/").some((part) => part === "" || part === "." || part === ".." ||
				part.toLowerCase() === ".git")) return undefined;
		paths.push(entry);
	}
	return paths;
}

function parseChangeSequence(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseChangeInstance(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 128 && !value.includes("\0")
		? value
		: undefined;
}

function parseIdentity(value: unknown): bigint {
	if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > (1n << 64n) - 1n) {
		throw new Error("native 目录身份字段无效");
	}
	return BigInt(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
