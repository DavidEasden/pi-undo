import { constants } from "node:fs";
import { access, lstat, mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { checksum } from "./encoding.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";

type Namespace = "store" | "workspace-registry";

function disjoint(workspace: string, directory: string): boolean {
	const fold = (path: string) => path.normalize("NFC").toUpperCase().normalize("NFC");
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

/** 先沿用已有的安全目录，再按顺序尝试创建。兄弟目录通常位于不可写的 /Users 或 /home 下。 */
export async function externalDirectory(preferred: string, workspace: string, namespace: Namespace,
	sibling?: string, hasHistory?: (candidate: string) => Promise<boolean>): Promise<string> {
	const candidates = await systemExternalCandidatePaths(preferred, workspace, namespace);
	if (sibling && disjoint(workspace, sibling) && !candidates.includes(sibling)) candidates.unshift(sibling);
	const usable = async (path: string, create: boolean) => {
		if (path === sibling) return privateDirectory(path, create, !create && !!hasHistory);
		return await privateDirectory(dirname(path), create) && await privateDirectory(path, create);
	};
	let history: string | undefined;
	for (const path of candidates) {
		if (!await usable(path, false)) continue;
		if (!hasHistory) return path;
		if (await hasHistory(path)) {
			if (history !== undefined) throw new Error("两个私有目录都有此会话的撤销历史，不能自动选择");
			history = path;
		}
	}
	if (history !== undefined) return history;
	for (const path of candidates) {
		if (await usable(path, true)) return path;
	}
	throw new Error(`无法在 workspace 外选择${namespace === "store" ? "私有 store" : "工作区登记目录"}`);
}
