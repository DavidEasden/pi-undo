import { constants } from "node:fs";
import { access, lstat, mkdir, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { checksum } from "./encoding.ts";
import { pathSetsOverlap } from "./path-safety.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";

type Namespace = "store" | "workspace-registry";
const fold = (path: string) => path.normalize("NFC").toUpperCase().normalize("NFC");

function disjoint(workspace: string, directory: string): boolean {
	const left = fold(workspace), right = fold(directory);
	return !isWithin(left, right) && !isWithin(right, left);
}

/** 只计算路径。macOS 的 /var、/tmp 可能是别名，TMPDIR 也可能就在工作区内。 */
export async function systemExternalCandidatePaths(preferred: string, workspace: string, namespace: Namespace): Promise<string[]> {
	const root = await realpath(workspace);
	const key = checksum(await prospectiveCanonicalPath(preferred));
	const user = typeof process.getuid === "function" ? `u${process.getuid()}` : "user";
	const candidates = new Set<string>();
	for (const base of process.platform === "win32" ? [tmpdir()] : ["/var/tmp", tmpdir(), "/tmp"]) {
		const canonical = await realpath(base).catch(() => undefined);
		if (!canonical) continue;
		const container = join(canonical, `pi-undo-external-v1-${user}`);
		if (disjoint(root, container)) candidates.add(join(container, `${namespace}-${key}`));
	}
	return [...candidates];
}

/** 共享临时目录下逐级创建和核验，不能穿过预先存在的链接，也不能接管其他用户的目录。 */
async function privateDirectory(path: string, create: boolean, legacy = false): Promise<boolean> {
	try {
		if (create) {
			await mkdir(path, { mode: 0o700 }).catch((error) => {
				if (error.code !== "EEXIST") throw error;
			});
		}
		const metadata = await lstat(path);
		if (!metadata.isDirectory() || await realpath(path) !== path) return false;
		// 会话旁的旧 .pi-undo 可能沿用默认 umask；只有命中此会话标记才会复用。
		if (typeof process.getuid === "function" && (metadata.uid !== process.getuid() || (metadata.mode & (legacy ? 0o022 : 0o077)) !== 0)) return false;
		await access(path, constants.R_OK | constants.W_OK | constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** 只给真实主目录和文件系统根目录授权，不能由任意 ignoredPaths 反向授予库内写权限。 */
export class HomeWorkspace {
	private protectedPaths: readonly string[] = [];
	private readonly bindings = new Map<Namespace, { path: string; identity: string }>();

	private constructor(readonly root: string, private readonly agent: string, private readonly configured: string) {}

	static async detect(cwd: string, agentDir: string): Promise<HomeWorkspace | undefined> {
		const root = await realpath(cwd);
		const home = await realpath(homedir()).catch(() => resolve(homedir()));
		if (root !== home && dirname(root) !== root) return;
		// 只规范化 HOME 本身的别名（如 macOS 的 /var）；其下的重定向不应得到授权。
		const agent = isWithin(homedir(), agentDir) ? resolve(home, relative(homedir(), agentDir)) : resolve(agentDir);
		return new HomeWorkspace(root, agent, resolve(agentDir));
	}

	async directory(preferred: string, kind: Namespace, create: boolean): Promise<string | undefined> {
		if (!isWithin(this.configured, preferred) || !isWithin(this.root, this.agent)) return;
		const path = resolve(this.agent, relative(this.configured, preferred));
		const valid = kind === "store"
			? path === join(this.agent, ".pi-undo") || (isWithin(join(this.agent, "sessions"), path) && path === join(dirname(path), ".pi-undo"))
			: path === join(this.agent, "pi-undo-workspaces-v1");
		if (!valid || await prospectiveCanonicalPath(path) !== path) return;
		if (create) {
			try { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); }
			catch { return; }
		}
		if (!await privateDirectory(path, create)) return;
		const stat = await lstat(path, { bigint: true });
		this.bindings.set(kind, { path, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` });
		return path;
	}

	allows(workspace: string, path: string, kind: Namespace = "store"): boolean {
		return workspace === this.root && this.bindings.get(kind)?.path === path;
	}

	protect(paths: readonly string[]): void {
		this.protectedPaths = paths.map(fold);
	}

	overlaps(paths: readonly string[]): boolean {
		return paths.includes(".") || pathSetsOverlap(this.protectedPaths, paths.map(fold));
	}

	assertScope(paths?: readonly string[]): void {
		if (!paths || this.overlaps(paths)) throw new Error("主目录安全模式禁止完整扫描或操作 Pi 内部状态");
	}

	coversStore(workspace: string, target: string, ignoredPaths: readonly string[]): boolean {
		const base = this.bindings.get("store")?.path;
		return workspace === this.root && !!base && isWithin(base, target) &&
			ignoredPaths.some((p) => p !== "." && isWithin(join(workspace, p), base));
	}

	async check(): Promise<void> {
		for (const { path, identity } of this.bindings.values()) {
			const stat = await lstat(path, { bigint: true });
			if (!await privateDirectory(path, false) || identity !== `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`) throw new Error("主目录私有存储身份或权限已变化");
		}
	}
}

/** 先匹配已有历史，再尝试主目录私有位置。兄弟目录通常位于不可写的 /Users 或 /home 下。 */
export async function externalDirectory(preferred: string, workspace: string, namespace: Namespace,
	sibling?: string, hasHistory?: (candidate: string) => Promise<boolean>, home?: HomeWorkspace): Promise<string> {
	const internal = await home?.directory(preferred, namespace, false);
	const candidates = await systemExternalCandidatePaths(preferred, workspace, namespace);
	if (sibling && disjoint(workspace, sibling) && !candidates.includes(sibling)) candidates.unshift(sibling);
	const usable = async (path: string, create: boolean) => {
		if (path === sibling) return privateDirectory(path, create, !create && !!hasHistory);
		return await privateDirectory(dirname(path), create) && await privateDirectory(path, create);
	};
	let history = internal && await hasHistory?.(internal) ? internal : undefined;
	for (const path of candidates) {
		if (!await usable(path, false)) continue;
		if (!hasHistory) return path;
		if (await hasHistory(path)) {
			if (history !== undefined) throw new Error("两个私有目录都有此会话的撤销历史，不能自动选择");
			history = path;
		}
	}
	if (history !== undefined) return history;
	const local = internal ?? await home?.directory(preferred, namespace, true);
	if (local) return local;
	for (const path of candidates) {
		if (await usable(path, true)) return path;
	}
	throw new Error(`无法在 workspace 外选择${namespace === "store" ? "私有 store" : "工作区登记目录"}`);
}
