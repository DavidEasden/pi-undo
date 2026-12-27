import { isUtf8 } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readlink, realpath, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import ignore from "ignore";

import { checksum, topologyFingerprint } from "./encoding.ts";
import { LARGE_BLOB } from "./file-stream.ts";
import type { DiscoveryRoot } from "./model.ts";
import { checkOperation, currentOperationContext } from "./operation-context.ts";
import { relativeSafePath, sortedStartsWith } from "./path-safety.ts";
import type { RootDiscoveryReason, RootTopology, WorkspaceDiscovery } from "./root-discovery.ts";
import { mapConcurrentOrdered, SnapshotStoreError } from "./snapshot-store.ts";

const IO_CONCURRENCY = 8;
/** 仅限制需要整块读取的元数据、忽略规则和工具回执；普通文件捕获可走流式路径。 */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;

export function fileTopology(workspaceIdentity: string, gitBacked = false): RootTopology {
	const sourceIdentity = `${gitBacked ? "files-git-v1" : "files-v1"}:${workspaceIdentity}`;
	const roots: DiscoveryRoot[] = [{
		relativeRoot: ".", parentRoot: null, state: "active", gitBacked, treeId: null,
		sourceIdentity, privateRepositoryId: checksum(sourceIdentity),
	}];
	return { workspaceIdentity, roots, fingerprint: topologyFingerprint(workspaceIdentity, roots) };
}

/** 目录名以 / 结尾；重新核对本次枚举所依据的全部决定后才允许发布。 */
export interface FileVisibility {
	ignored(names: string[]): Promise<ReadonlySet<string>>;
	verify(): Promise<void>;
}

/** 文件存储不需要 Git 根扫描器或变更游标。可见性适配器只由会话绑定时注入。 */
export class FilesystemDiscovery implements WorkspaceDiscovery {
	constructor(private readonly visibility?: (cwd: string, scope: FileScope) => Promise<FileVisibility>) {}

	topology(root: string) { return fileTopology(root, !!this.visibility); }

	async discover(workspaceRoot: string, _reason?: RootDiscoveryReason): Promise<RootTopology> {
		checkOperation();
		const root = await realpath(workspaceRoot);
		if (!(await lstat(root)).isDirectory()) throw new Error("文件快照根不是目录");
		if (this.visibility) {
			const marker = await lstat(join(root, ".git"));
			if (!marker.isFile() && !marker.isDirectory()) throw new Error("无效的 Git 工作树根");
		}
		return this.topology(root);
	}

	async scan(cwd: string, scope: FileScope, excluded: ReadonlySet<string>, proof: boolean, ignored: ReadonlySet<string>,
		targets?: readonly { path: string; directory: boolean }[]) {
		const visibility = scope.empty ? undefined : await this.visibility?.(cwd, scope);
		return scanFileWorkspace(cwd, scope, excluded, proof, ignored, visibility, targets);
	}

	async scanTopology(topology: RootTopology, paths: readonly string[] | undefined, excluded: ReadonlySet<string>, proof: boolean,
		ignored: ReadonlySet<string>, targets?: readonly { path: string; directory: boolean }[]) {
		const cwd = topology.workspaceIdentity;
		const scan = await this.scan(cwd, new FileScope(cwd, paths), excluded, proof, ignored, targets);
		return { ...scan, ignoredByRoot: new Map([[".", scan.ignored]]) };
	}

	async validateTopology(topology: RootTopology, _validated: boolean) {
		const actual = await this.discover(topology.workspaceIdentity);
		return actual.workspaceIdentity === topology.workspaceIdentity && actual.fingerprint === topology.fingerprint &&
			topology.roots[0]?.gitBacked === actual.roots[0]?.gitBacked;
	}

	async dispose() {}
}

export function safeFilePath(cwd: string, path: string, allowRoot = false): string {
	relativeSafePath(cwd, path);
	if ((!allowRoot && path === ".") || path.split("/").some((part) => part.toLowerCase() === ".git") ||
		path.includes("\uFFFD")) throw new Error(`文件快照路径不安全：${path}`);
	return path;
}

/** scope 包含指定路径及其后代；遍历目录只额外访问它们的祖先。 */
export class FileScope {
	private readonly paths: Set<string> | undefined;
	private readonly ancestors = new Set<string>();

	constructor(cwd: string, paths?: readonly string[]) {
		if (paths === undefined) return;
		const set = new Set(paths.map((path) => safeFilePath(cwd, path, true)));
		if (set.has(".")) return;
		this.paths = set;
		for (const path of set) {
			for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) this.ancestors.add(path.slice(0, i));
		}
	}

	get empty(): boolean { return this.paths?.size === 0; }

	includes(path: string): boolean {
		if (this.paths === undefined || this.paths.has(path)) return true;
		for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
			if (this.paths.has(path.slice(0, i))) return true;
		}
		return false;
	}

	intersects(path: string): boolean { return this.ancestors.has(path) || this.includes(path); }
}

function sameBinding(left: BigIntStats, right: BigIntStats): boolean {
	return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode && left.size === right.size &&
		left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function assertParentBound(absolute: string): Promise<void> {
	if (await realpath(dirname(absolute)) !== dirname(absolute)) throw new Error("文件快照父目录绑定已变化");
}

async function inspectLeaf(cwd: string, path: string) {
	const absolute = join(cwd, safeFilePath(cwd, path));
	const [, stat] = await Promise.all([assertParentBound(absolute), lstat(absolute, { bigint: true })]);
	return { absolute, stat };
}

export async function readWorkspaceLeaf(cwd: string, path: string, symlink: boolean, maxBytes = MAX_FILE_BYTES) {
	return readInspectedLeaf(await inspectLeaf(cwd, path), path, symlink, maxBytes);
}

const SMALL_LEAF_BATCH = 16, SMALL_LEAF_BYTES = 64 * 1024;
type LeafBytes = { bytes: Buffer; stat: BigIntStats };

/** 仅在枚举后读取已知路径时，文件消失才是可从头重采的竞争。普通读文件仍保留 ENOENT 语义。 */
function scanRace(error: unknown): never {
	const code = (error as NodeJS.ErrnoException)?.code;
	if (code === "ENOENT" || code === "ENOTDIR") {
		throw new SnapshotStoreError("capture_failed", "枚举后工作区路径发生变化", { cause: error });
	}
	throw error;
}

/** 用真实 lstat 划分小批次，打开前后仍复核同一 inode；混有大文件时不扩大原来的在途字节预算。 */
export async function captureWorkspaceLeaves<T>(cwd: string, candidates: readonly FileCandidate[], fileIO: number,
	consume: (candidate: FileCandidate, leaf: LeafBytes) => Promise<T>,
	stream?: (candidate: FileCandidate, handle: FileHandle, stat: BigIntStats) => Promise<T>): Promise<T[]> {
	const capture = async (c: FileCandidate, binding: Awaited<ReturnType<typeof inspectLeaf>>, small = false) => {
		const { stat, absolute } = binding;
		if (stream && !c.symlink && stat.isFile() && stat.size >= BigInt(LARGE_BLOB)) {
			const result = await withBoundFile(binding, c.path, handle => stream(c, handle, stat)).catch(scanRace);
			await verifyLeaf(absolute, c.path, stat).catch(scanRace);
			return result;
		}
		return consume(c, await readInspectedLeaf(binding, c.path, c.symlink, MAX_FILE_BYTES, small).catch(scanRace));
	};
	if (candidates.length < SMALL_LEAF_BATCH) {
		return mapConcurrentOrdered(candidates, fileIO, async c => capture(c, await inspectLeaf(cwd, c.path).catch(scanRace)));
	}
	const results: T[] = [];
	for (let i = 0; i < candidates.length; i += SMALL_LEAF_BATCH) {
		const batch = candidates.slice(i, i + SMALL_LEAF_BATCH);
		const inspected = await mapConcurrentOrdered(batch, SMALL_LEAF_BATCH, async (c) => ({ c, binding: await inspectLeaf(cwd, c.path).catch(scanRace) }));
		const small = inspected.every(({ c, binding }) => !c.symlink && binding.stat.isFile() && binding.stat.size <= BigInt(SMALL_LEAF_BYTES));
		results.push(...await mapConcurrentOrdered(inspected, small ? SMALL_LEAF_BATCH : fileIO, ({ c, binding }) => capture(c, binding, small)));
	}
	return results;
}

async function readBounded(handle: FileHandle, size: number): Promise<Buffer> {
	const bytes = Buffer.allocUnsafe(size + 1);
	let offset = 0;
	while (offset < bytes.length) {
		checkOperation();
		const read = await handle.read(bytes, offset, bytes.length - offset, offset);
		if (!read.bytesRead) break;
		offset += read.bytesRead;
	}
	return bytes.subarray(0, offset);
}

async function withBoundFile<T>({ absolute, stat }: { absolute: string; stat: BigIntStats }, path: string,
	read: (handle: FileHandle) => Promise<T>): Promise<T> {
	checkOperation();
	const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		if (!sameBinding(stat, await handle.stat({ bigint: true }))) throw new SnapshotStoreError("capture_failed", `文件打开期间发生变化：${path}`);
		const result = await read(handle);
		if (!sameBinding(stat, await handle.stat({ bigint: true }))) throw new SnapshotStoreError("capture_failed", `文件读取期间发生变化：${path}`);
		return result;
	} finally { await handle.close(); }
}

async function verifyLeaf(absolute: string, path: string, stat: BigIntStats) {
	const [, current] = await Promise.all([assertParentBound(absolute), lstat(absolute, { bigint: true })]);
	if (!sameBinding(stat, current)) throw new SnapshotStoreError("capture_failed", `文件读取后绑定变化：${path}`);
}

async function readInspectedLeaf({ absolute, stat }: { absolute: string; stat: BigIntStats }, path: string, symlink: boolean,
	maxBytes: number, bounded = false): Promise<LeafBytes> {
	checkOperation();
	let bytes: Buffer;
	if (symlink) {
		if (!stat.isSymbolicLink()) throw new Error(`符号链接类型已变化：${path}`);
		bytes = await readlink(absolute, { encoding: "buffer" });
		if (!isUtf8(bytes)) throw new Error(`符号链接目标不是 UTF-8：${path}`);
	} else {
		if (!stat.isFile() || stat.size > BigInt(Math.min(MAX_FILE_BYTES, maxBytes))) throw new Error(`文件类型或大小不支持快照：${path}`);
		bytes = await withBoundFile({ absolute, stat }, path, handle => bounded
			? readBounded(handle, Number(stat.size)) : handle.readFile({ signal: currentOperationContext()?.signal }));
		if (BigInt(bytes.length) !== stat.size) throw new SnapshotStoreError("capture_failed", `文件读取期间发生变化：${path}`);
	}
	await verifyLeaf(absolute, path, stat);
	return { bytes, stat };
}

interface RuleSet { prefix: string; rules: ReturnType<typeof ignore>; }
interface Directory { path: string; rules: readonly RuleSet[]; hidden?: boolean; }
export interface FileCandidate { path: string; symlink: boolean; }

function isIgnored(path: string, directory: boolean, rules: readonly RuleSet[]): boolean {
	// 最近目录的最后一条匹配规则优先；已忽略的父目录不能由子目录的规则重新纳入。
	for (let i = rules.length - 1; i >= 0; i--) {
		const { prefix, rules: matcher } = rules[i]!;
		const result = matcher.test(path.slice(prefix.length) + (directory ? "/" : ""));
		if (result.ignored || result.unignored) return result.ignored;
	}
	return false;
}

export async function scanFileWorkspace(
	cwd: string, scope: FileScope, excluded: ReadonlySet<string>, needIgnoredProof: boolean,
	ignoredPaths: ReadonlySet<string> = new Set(), visibility?: FileVisibility,
	targets?: readonly { path: string; directory: boolean }[], boundaries?: readonly string[],
) {
	const visible: FileCandidate[] = [];
	const ignored: string[] = [];
	const bindings = new Map<string, BigIntStats>();
	const rulesByDirectory = new Map<string, readonly RuleSet[]>();
	let directoriesVisited = 0;
	let level: Directory[] = scope.empty ? [] : [{ path: ".", rules: [] }];
	while (level.length > 0) {
		const next: Directory[] = [];
		const batches = await mapConcurrentOrdered(level, IO_CONCURRENCY, async (directory) => {
			const absolute = join(cwd, directory.path);
			const binding = await lstat(absolute, { bigint: true });
			if (!binding.isDirectory() || await realpath(absolute) !== absolute) throw new Error("文件快照目录绑定已变化");
			bindings.set(absolute, binding);
			directoriesVisited++;
			const entries = await readdir(absolute, { withFileTypes: true });
			const prefix = directory.path === "." ? "" : directory.path + "/";
			let rules = directory.rules;
			if ((visibility || boundaries) && prefix && entries.some(entry => entry.name.toLowerCase() === ".git")) {
				if (boundaries) throw new SnapshotStoreError("capture_failed", "扫描期间出现未登记的 Git 根");
				// 子仓库和另一个检出目录不受外层仓库的忽略规则管辖。
				if (needIgnoredProof) ignored.push(directory.path);
				return [];
			}
			if (!visibility && entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
				const { bytes, stat } = await readWorkspaceLeaf(cwd, prefix + ".gitignore", false);
				if (!isUtf8(bytes)) throw new Error(".gitignore 不是 UTF-8，无法证明可见范围");
				bindings.set(join(absolute, ".gitignore"), stat);
				rules = [...rules, { prefix, rules: ignore({ ignorecase: false }).add(bytes.toString("utf8")) }];
			}
			rulesByDirectory.set(directory.path, rules);
			return entries.flatMap(entry => {
				if (entry.name.toLowerCase() === ".git") return [];
				const path = safeFilePath(cwd, prefix + entry.name);
				return scope.intersects(path) && !ignoredPaths.has(path) ? [{ path, entry, rules, inherited: directory.hidden }] : [];
			});
		}).catch(scanRace);
		// 同层目录共用一次忽略查询，不能因为目录多就逐个启动 Git。
		const hidden = await visibility?.ignored(batches.flatMap(batch => batch.map(({ path, entry }) => entry.isDirectory() ? path + "/" : path)));
		for (const batch of batches) for (const { path, entry, rules, inherited } of batch) {
			const dir = entry.isDirectory();
			if (hidden ? hidden.has(dir ? path + "/" : path) : inherited || isIgnored(path, dir, rules)) {
				// 被忽略的目录深处可能另有独立仓库。沿祖先拆开证明，不能把子根也标为忽略。
				if (dir && boundaries && sortedStartsWith(boundaries, path + "/")) {
					next.push({ path, rules, hidden: true });
					continue;
				}
				// 只记录边界，不接管任一侧排除的子树。
				if (needIgnoredProof && !excluded.has(path)) ignored.push(path);
			} else if (dir) {
				next.push({ path, rules });
			} else if (scope.includes(path) && !excluded.has(path)) {
				if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`不能快照特殊文件：${path}`);
				visible.push({ path, symlink: entry.isSymbolicLink() });
			}
		}
		level = next;
	}
	const protectedTargets = targets && await visibility?.ignored(targets.map(({ path, directory }) => directory ? path + "/" : path));
	const verify = async () => {
		await visibility?.verify();
		await mapConcurrentOrdered([...bindings], IO_CONCURRENCY, async ([path, before]) => {
			if (await realpath(path) !== path) throw new Error("文件快照目录绑定已变化");
			const after = await lstat(path, { bigint: true });
			if (!sameBinding(before, after)) {
				throw new SnapshotStoreError("capture_failed", `枚举期间目录或忽略规则发生变化：${path}`, {
					retryable: before.dev === after.dev && before.ino === after.ino && before.mode === after.mode,
				});
			}
		}).catch(scanRace);
	};
	// 还不存在的写入目标也要按已读取的规则判断，包括尚未创建的中间目录。
	const excludesTarget = (path: string, directory: boolean): boolean => {
		if (protectedTargets) return protectedTargets.has(directory ? path + "/" : path);
		let parent = ".";
		let rules = rulesByDirectory.get(parent) ?? [];
		const parts = path.split("/");
		for (let i = 0; i < parts.length; i++) {
			const child = parent === "." ? parts[i]! : parent + "/" + parts[i]!;
			if (isIgnored(child, i + 1 < parts.length || directory, rules)) return true;
			parent = child;
			rules = rulesByDirectory.get(parent) ?? rules;
		}
		return false;
	};
	return { visible, ignored: ignored.sort(), verify, excludesTarget, directoriesVisited };
}
