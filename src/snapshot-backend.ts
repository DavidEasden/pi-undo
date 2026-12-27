import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { fsyncDirectory, writeContentAddressed } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { externalDirectory, type HomeWorkspace } from "./external-directory.ts";
import { GitFilesDiscovery } from "./git-files-workspace.ts";
import { GitRunError, GitRunner } from "./git-runner.ts";
import type { SessionFileIdentity } from "./model.ts";
import { rethrowOperationFailure } from "./operation-context.ts";
import { assertNoSymlinkEscape } from "./path-safety.ts";
import { logicalPath } from "./platform-fs.ts";
import { cleanGitEnvironment } from "./root-discovery.ts";
import type { SessionEntry } from "./session-state.ts";
import { isWithin, mapConcurrentOrdered, prospectiveCanonicalPath } from "./snapshot-store.ts";

export type SnapshotBackend = "git" | "files";
/** 会话标记同时固定内容格式和可见性规则，不能在重启后悄悄扩大范围。 */
export type SnapshotProfile = SnapshotBackend | "files-git";

/** 多根属于 files-git 的另一种可见范围，不是可传入的环境变量值。 */
type MultiRoot = "files-git-v2" | "files-mix-v2";
export type SnapshotSelection = SnapshotProfile | MultiRoot;
export function multiRoot(value: unknown): value is MultiRoot {
	return value === "files-git-v2" || value === "files-mix-v2";
}
export function snapshotProfile(selection: SnapshotSelection): SnapshotProfile {
	return multiRoot(selection) ? "files-git" : selection;
}

function parse(value: unknown): SnapshotProfile {
	if (value !== "files" && value !== "git" && value !== "files-git") throw new Error("未知快照后端，仅支持 git、files 或 files-git，新会话也可指定 auto");
	return value;
}

/** 仅为新会话探测。普通目录不启动 Git，仓库边界不确定时保留原多根语义。 */
async function candidateBackend(root: string, rootOnly: boolean): Promise<SnapshotSelection> {
	let repository = false;
	for (let path = root; ; path = dirname(path)) {
		try {
			const marker = await lstat(join(path, ".git"));
			if (path !== root || rootOnly) return "git";
			if (marker.isFile()) return "files-git-v2";
			if (!marker.isDirectory()) return "git";
			repository = true;
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (dirname(path) === path) break;
	}
	if (rootOnly) return "files";
	if (repository) for (const name of ["worktrees", "modules", "commondir"]) {
		try { await lstat(join(root, ".git", name)); return "files-git-v2"; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	// 已知工作树超过单根探测预算时，交给完整根发现，不能当作普通单根。
	const directories = [root];
	let entries = 0;
	for (const path of directories) {
		if (await realpath(path) !== path) return "git";
		for await (const entry of await opendir(path)) {
			if (++entries > 8192) return repository ? "files-git-v2" : "git";
			if (entry.name.toLowerCase() === ".git") {
				if (repository && path === root && entry.name === ".git" && entry.isDirectory()) continue;
				if (path === root || entry.name !== ".git" || (!entry.isFile() && !entry.isDirectory())) return "git";
				return repository ? "files-git-v2" : "files-mix-v2";
			}
			if (repository && path === root && entry.name.toLowerCase() === ".gitmodules") return "files-git-v2";
			if (!entry.isDirectory()) continue;
			if (directories.length >= 256) return repository ? "files-git-v2" : "git";
			directories.push(join(path, entry.name));
		}
	}
	return repository ? "files-git" : "files";
}

/** 自动绑定前核对实际工作树根和每个独立索引，包含 gitfile 指向的子模块及关联检出。 */
async function repositorySelection(root: string, git: GitRunner, explicit = false): Promise<SnapshotSelection> {
	const options = { cwd: root, env: cleanGitEnvironment(), ...(!explicit && { timeoutMs: 5000, stdoutLimit: 2 * 1024 ** 2 }) };
	if (!explicit) {
		const info = await git.run(["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--absolute-git-dir"], options);
		const [inside, top, dir, end, ...rest] = info.stdout.split("\n");
		if (info.code !== 0 || info.killed || info.stderr || inside !== "true" || top !== logicalPath(root) ||
			!dir || end !== "" || rest.length || logicalPath(await realpath(dir)) !== dir) return "git";
		if ((await lstat(join(root, ".git"))).isDirectory() && dir !== logicalPath(join(root, ".git"))) return "git";
		try { await lstat(join(dir, "info/sparse-checkout")); return "git"; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	const index = await git.run(["-c", "core.fsmonitor=false", "ls-files", "--stage", "-z"], options);
	if (index.code !== 0 || index.killed || index.stderr || index.stdout.includes("\uFFFD")) return "git";
	const records = index.stdout.split("\0");
	if (records.pop() !== "" || records.some(record => !/^(100644|100755|120000|160000) (?:[a-f0-9]{40}|[a-f0-9]{64}) 0\t./s.test(record))) return "git";
	return records.some(record => record.startsWith("160000 ") || record.slice(record.indexOf("\t") + 1).toLowerCase() === ".gitmodules")
		? "files-git-v2" : "files-git";
}

async function verifiedMultiRoot(root: string, git: GitRunner, selection: MultiRoot) {
	const discovery = new GitFilesDiscovery(selection === "files-git-v2");
	try {
		const { roots } = await discovery.discover(root);
		const active = roots.filter(r => r.state === "active" && r.gitBacked);
		if (!active.length || roots.some(r => r.state !== "active" && !r.gitlinkOid)) return false;
		const selected = await mapConcurrentOrdered(active, 4, r => repositorySelection(join(root, r.relativeRoot), git));
		return selected.every(kind => kind !== "git");
	} finally { await discovery.dispose(); }
}

async function autoBackend(root: string, rootOnly: boolean): Promise<SnapshotSelection> {
	const candidate = await candidateBackend(root, rootOnly).catch(() => "git" as const);
	if (candidate === "files") return candidate;
	const git = new GitRunner();
	try {
		const result = await git.run(["--version"], { timeoutMs: 5000 });
		if (result.code !== 0 || result.killed) throw new Error("Git 探测未完成，无法选择快照后端");
	} catch (error) {
		// 只有可执行文件缺失才允许退回；权限、超时和仓库损坏都不是无 Git 的证明。
		if (error instanceof GitRunError && error.code === "git_spawn_failed" &&
			(error.cause as NodeJS.ErrnoException)?.code === "ENOENT") return "files";
		throw error;
	}
	if (candidate === "git") return "git";
	try {
		const selected = candidate === "files-git" ? await repositorySelection(root, git) : candidate;
		if (!multiRoot(selected)) return selected;
		return await verifiedMultiRoot(root, git, selected) ? selected : "git";
	} catch (error) { rethrowOperationFailure(error); return "git"; }
}

function markerName(identity: SessionFileIdentity): string {
	return `snapshot-backends/${checksum(canonicalJson(identity))}`;
}

export async function recordedSnapshotSelection(privateRoot: string, identity: SessionFileIdentity): Promise<SnapshotSelection | undefined> {
	const name = markerName(identity);
	await assertNoSymlinkEscape(privateRoot, name);
	const path = join(privateRoot, name);
	try {
		const metadata = await lstat(path);
		if (!metadata.isFile() || metadata.size > 12) throw new Error("会话快照后端标记无效");
		const value = await readFile(path, "utf8");
		return multiRoot(value) ? value : parse(value);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function recordedSnapshotBackend(privateRoot: string, identity: SessionFileIdentity) {
	const selection = await recordedSnapshotSelection(privateRoot, identity);
	return selection && snapshotProfile(selection);
}

/** 无会话模式用工作区身份找回旧 JSONL，不能因主目录现在可写就另起空历史。 */
export async function sessionlessPrivateRoot(sessionDir: string, workspace: string, home?: HomeWorkspace): Promise<string> {
	const configured = join(sessionDir, ".pi-undo");
	const root = await realpath(workspace);
	const candidate = await prospectiveCanonicalPath(configured);
	if (!isWithin(root, candidate)) return configured;
	const key = checksum(root.normalize("NFC").toUpperCase().normalize("NFC"));
	return externalDirectory(configured, root, "store", join(dirname(root), ".pi-undo-sessions"), home && (async (path) => {
		const file = `sessionless-v1/${key}.jsonl`;
		await assertNoSymlinkEscape(path, file);
		return lstat(join(path, file)).then(() => true, (error) => {
			if (error.code === "ENOENT") return false;
			throw error;
		});
	}), home);
}

/** Pi 1.8 重开会话时 getSessionDir() 指向新会话目录，不一定是当前文件所属目录。 */
export async function sessionPrivateRoot(sessionFile: string | undefined, sessionDir: string, workspace: string,
	identity: SessionFileIdentity, home?: HomeWorkspace): Promise<string> {
	if (!sessionFile) return sessionlessPrivateRoot(sessionDir, workspace, home);
	const configured = join(sessionDir, ".pi-undo");
	const sibling = join(dirname(sessionFile), ".pi-undo");
	const root = await realpath(workspace), legacy = await prospectiveCanonicalPath(configured);
	if (isWithin(root, legacy)) {
		// 先检查工作区边界，不能因为会话与配置同目录就直接返回工作区内的 store。
		const adjacent = sibling === configured ? undefined : join(await prospectiveCanonicalPath(dirname(sessionFile)), ".pi-undo");
		return externalDirectory(configured, root, "store", adjacent,
			async (path) => await recordedSnapshotBackend(path, identity) !== undefined, home);
	}
	if (sibling === configured) return configured;
	const adjacent = await prospectiveCanonicalPath(sibling);
	if (isWithin(root, adjacent)) return configured; // 显式把会话文件放在项目中时仍使用私有目录。
	// 新会话仍用原配置。只有已有标记与当前 JSONL 的路径和头部校验和吻合才沿用其快照目录。
	if (legacy === adjacent || await recordedSnapshotBackend(adjacent, identity) === undefined) return configured;
	if (await recordedSnapshotBackend(legacy, identity) !== undefined) {
		throw new Error("两个私有目录都有此会话的撤销历史，不能自动选择");
	}
	return sibling;
}

/** 会话固定一种格式。标记与首个 start 分别防止并发选择和重启时把旧历史猜成另一种格式。 */
export async function bindSnapshotSelection(privateRoot: string, workspace: string, identity: SessionFileIdentity,
	entries: readonly Pick<SessionEntry, "type" | "customType" | "data">[], requested = process.env.PI_UNDO_SNAPSHOT_BACKEND,
	home?: HomeWorkspace, onAutoFiles?: () => void): Promise<SnapshotSelection> {
	const explicit = requested === undefined || requested === "auto" ? undefined : parse(requested);
	const base = await prospectiveCanonicalPath(privateRoot);
	const root = await realpath(workspace);
	if (isWithin(root, base) && !home?.allows(root, base)) throw new Error("私有 store 不能位于 workspace 内");
	const recorded = await recordedSnapshotSelection(base, identity);
	const kinds = new Set<SnapshotSelection>();
	let hasHistory = false;
	for (const entry of entries) {
		if (entry.type !== "custom" || typeof entry.customType !== "string" || !entry.customType.startsWith("pi-undo:")) continue;
		hasHistory = true;
		if (entry.customType !== "pi-undo:start") continue;
		const start = entry.data as { snapshotBackend?: unknown; snapshotRoots?: unknown } | undefined;
		const profile = start?.snapshotBackend === undefined ? "git" : parse(start.snapshotBackend);
		if (start?.snapshotRoots === undefined) kinds.add(profile);
		else if (profile === "files-git" && multiRoot(start.snapshotRoots)) kinds.add(start.snapshotRoots);
		else throw new Error("未知快照根版本");
	}
	if (recorded !== undefined) kinds.add(recorded);
	if (kinds.size === 0 && hasHistory) kinds.add("git");
	if (explicit !== undefined && ![...kinds].some(kind => snapshotProfile(kind) === explicit)) kinds.add(explicit);
	if (kinds.size > 1) throw new Error("当前会话已有不同格式的撤销历史；请用原后端恢复，或新建会话使用另一后端");
	const auto = kinds.size === 0 && requested === "auto";
	let backend = kinds.values().next().value ?? (auto ? await autoBackend(root, !!home) : "git");
	if (home && multiRoot(backend)) throw new Error("主目录安全模式不能递归扫描多仓库");
	if (recorded === undefined) {
		if (backend === "files-git" && !hasHistory && !auto) {
			const marker = await lstat(join(root, ".git")).catch(() => undefined);
			const candidate = home ? "files-git" : await candidateBackend(root, false);
			if (multiRoot(candidate)) backend = candidate;
			else if (!marker?.isDirectory() && !marker?.isFile()) throw new Error("files-git 需要从 Git 工作树根目录启动");
			else if (!home && await repositorySelection(root, new GitRunner(), true) !== "files-git") backend = "files-git-v2";
		}
		// 原子硬链接只允许一个选择获胜；不能覆盖另一进程刚刚建立的历史格式。
		await writeContentAddressed(join(base, markerName(identity)), Buffer.from(backend), 0o600);
		await fsyncDirectory(base);
		await fsyncDirectory(dirname(base));
	}
	if (auto && backend === "files") onAutoFiles?.();
	return backend;
}

export async function bindSnapshotBackend(...args: Parameters<typeof bindSnapshotSelection>) {
	return snapshotProfile(await bindSnapshotSelection(...args));
}
