import { isUtf8 } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readlink, realpath, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import ignore from "ignore";

import { checksum, topologyFingerprint } from "./encoding.ts";
import type { DiscoveryRoot } from "./model.ts";
import { checkOperation, currentOperationContext } from "./operation-context.ts";
import { relativeSafePath } from "./path-safety.ts";
import { RootDiscovery, type RootTopology } from "./root-discovery.ts";
import { mapConcurrentOrdered, SnapshotStoreError } from "./snapshot-store.ts";

const IO_CONCURRENCY = 8;
/** 与现有有界对象读取一样，超限时报错，不发布缺少文件的检查点。 */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;

export function fileTopology(workspaceIdentity: string): RootTopology {
	const sourceIdentity = `files-v1:${workspaceIdentity}`;
	const roots: DiscoveryRoot[] = [{
		relativeRoot: ".", parentRoot: null, state: "active", gitBacked: false, treeId: null,
		sourceIdentity, privateRepositoryId: checksum(sourceIdentity),
	}];
	return { workspaceIdentity, roots, fingerprint: topologyFingerprint(workspaceIdentity, roots) };
}

/** 文件后端只复核规范工作区根，不启动 Git 根扫描器或依赖变更游标。 */
export class FilesystemDiscovery extends RootDiscovery {
	override async discover(workspaceRoot: string): Promise<RootTopology> {
		checkOperation();
		const root = await realpath(workspaceRoot);
		if (!(await lstat(root)).isDirectory()) throw new Error("文件快照根不是目录");
		return fileTopology(root);
	}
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
	consume: (candidate: FileCandidate, leaf: LeafBytes) => Promise<T>): Promise<T[]> {
	if (candidates.length < SMALL_LEAF_BATCH) {
		return mapConcurrentOrdered(candidates, fileIO, async (c) => consume(c, await readWorkspaceLeaf(cwd, c.path, c.symlink).catch(scanRace)));
	}
	const results: T[] = [];
	for (let i = 0; i < candidates.length; i += SMALL_LEAF_BATCH) {
		const batch = candidates.slice(i, i + SMALL_LEAF_BATCH);
		const inspected = await mapConcurrentOrdered(batch, SMALL_LEAF_BATCH, async (c) => ({ c, binding: await inspectLeaf(cwd, c.path).catch(scanRace) }));
		const small = inspected.every(({ c, binding }) => !c.symlink && binding.stat.isFile() && binding.stat.size <= BigInt(SMALL_LEAF_BYTES));
		results.push(...await mapConcurrentOrdered(inspected, small ? SMALL_LEAF_BATCH : fileIO, async ({ c, binding }) =>
			consume(c, await readInspectedLeaf(binding, c.path, c.symlink, MAX_FILE_BYTES, small).catch(scanRace))));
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
		const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			if (!sameBinding(stat, await handle.stat({ bigint: true }))) throw new SnapshotStoreError("capture_failed", `文件打开期间发生变化：${path}`);
			bytes = bounded ? await readBounded(handle, Number(stat.size)) : await handle.readFile({ signal: currentOperationContext()?.signal });
			if (BigInt(bytes.length) !== stat.size || !sameBinding(stat, await handle.stat({ bigint: true }))) {
				throw new SnapshotStoreError("capture_failed", `文件读取期间发生变化：${path}`);
			}
		} finally { await handle.close(); }
	}
	const [, current] = await Promise.all([assertParentBound(absolute), lstat(absolute, { bigint: true })]);
	if (!sameBinding(stat, current)) throw new SnapshotStoreError("capture_failed", `文件读取后绑定变化：${path}`);
	return { bytes, stat };
}

interface RuleSet { prefix: string; rules: ReturnType<typeof ignore>; }
interface Directory { path: string; rules: readonly RuleSet[]; }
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
	ignoredPaths: ReadonlySet<string> = new Set(),
) {
	const visible: FileCandidate[] = [];
	const ignored: string[] = [];
	const bindings = new Map<string, BigIntStats>();
	const rulesByDirectory = new Map<string, readonly RuleSet[]>();
	let directoriesVisited = 0;
	let level: Directory[] = scope.empty ? [] : [{ path: ".", rules: [] }];
	while (level.length > 0) {
		const next: Directory[] = [];
		await mapConcurrentOrdered(level, IO_CONCURRENCY, async (directory) => {
			const absolute = join(cwd, directory.path);
			const binding = await lstat(absolute, { bigint: true });
			if (!binding.isDirectory() || await realpath(absolute) !== absolute) throw new Error("文件快照目录绑定已变化");
			bindings.set(absolute, binding);
			directoriesVisited++;
			const entries = await readdir(absolute, { withFileTypes: true });
			const prefix = directory.path === "." ? "" : directory.path + "/";
			let rules = directory.rules;
			if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
				const { bytes, stat } = await readWorkspaceLeaf(cwd, prefix + ".gitignore", false);
				if (!isUtf8(bytes)) throw new Error(".gitignore 不是 UTF-8，无法证明可见范围");
				bindings.set(join(absolute, ".gitignore"), stat);
				rules = [...rules, { prefix, rules: ignore({ ignorecase: false }).add(bytes.toString("utf8")) }];
			}
			rulesByDirectory.set(directory.path, rules);
			for (const entry of entries) {
				if (entry.name.toLowerCase() === ".git") continue;
				const path = safeFilePath(cwd, prefix + entry.name);
				if (!scope.intersects(path)) continue;
				const dir = entry.isDirectory();
				if (ignoredPaths.has(path)) continue;
				if (isIgnored(path, dir, rules)) {
					// 记录实际遇到的边界，不宣称知道其内容；恢复不能修改边界两侧未共同管理的子树。
					if (needIgnoredProof && !excluded.has(path)) ignored.push(path);
				} else if (dir) {
					next.push({ path, rules });
				} else if (scope.includes(path) && !excluded.has(path)) {
					if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error(`不能快照特殊文件：${path}`);
					visible.push({ path, symlink: entry.isSymbolicLink() });
				}
			}
		}).catch(scanRace);
		level = next;
	}
	const verify = async () => {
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
