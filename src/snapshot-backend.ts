import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { fsyncDirectory, writeContentAddressed } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import {
	ensureExternalDirectory, ensureSystemExternalDirectory, systemExternalCandidatePaths, systemExternalDirectory,
} from "./external-directory.ts";
import type { SessionFileIdentity } from "./model.ts";
import { assertNoSymlinkEscape } from "./path-safety.ts";
import type { SessionEntry } from "./session-state.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";

export type SnapshotBackend = "git" | "files";

function parse(value: unknown): SnapshotBackend {
	if (value !== "files" && value !== "git") throw new Error("未知快照后端，仅支持 git 或 files");
	return value;
}

function markerName(identity: SessionFileIdentity): string {
	return `snapshot-backends/${checksum(canonicalJson(identity))}`;
}

export async function recordedSnapshotBackend(privateRoot: string, identity: SessionFileIdentity): Promise<SnapshotBackend | undefined> {
	const name = markerName(identity);
	await assertNoSymlinkEscape(privateRoot, name);
	const path = join(privateRoot, name);
	try {
		const metadata = await lstat(path);
		if (!metadata.isFile() || metadata.size > 8) throw new Error("会话快照后端标记无效");
		return parse(await readFile(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** 无会话模式没有会话目录，必须选一个工作区外的私有 store。 */
export async function sessionlessPrivateRoot(sessionDir: string, workspace: string): Promise<string> {
	const configured = join(sessionDir, ".pi-undo");
	const root = await realpath(workspace);
	const candidate = await prospectiveCanonicalPath(configured);
	if (!isWithin(root, candidate)) return configured;
	const sibling = join(dirname(root), ".pi-undo-sessions");
	if (await ensureExternalDirectory(sibling, root)) return sibling;
	const external = await systemExternalDirectory(configured, root, "store");
	if (external !== undefined) return external;
	throw new Error("无法在 workspace 外选择无会话私有 store");
}

/** Pi 1.8 重开会话时 getSessionDir() 指向新会话目录，不一定是当前文件所属目录。 */
export async function sessionPrivateRoot(sessionFile: string | undefined, sessionDir: string, workspace: string,
	identity: SessionFileIdentity): Promise<string> {
	if (!sessionFile) return sessionlessPrivateRoot(sessionDir, workspace);
	const configured = join(sessionDir, ".pi-undo");
	const sibling = join(dirname(sessionFile), ".pi-undo");
	const root = await realpath(workspace), legacy = await prospectiveCanonicalPath(configured);
	if (isWithin(root, legacy)) {
		// 默认配置目录位于工作区内（例如 workspace 就是 home），改用工作区外的可写目录。
		const externalCandidates = await systemExternalCandidatePaths(configured, root, "store");
		let externalHistory: string | undefined;
		for (const candidate of externalCandidates) {
			if (await recordedSnapshotBackend(candidate, identity) !== undefined) {
				externalHistory = candidate;
				break;
			}
		}
		const adjacent = await prospectiveCanonicalPath(sibling);
		if (sibling !== configured && !isWithin(root, adjacent) && await ensureExternalDirectory(sibling, root)) {
			const adjacentHistory = await recordedSnapshotBackend(adjacent, identity) !== undefined;
			if (adjacentHistory && externalHistory !== undefined) {
				throw new Error("两个私有目录都有此会话的撤销历史，不能自动选择");
			}
			if (adjacentHistory) return sibling;
			if (externalHistory !== undefined && await ensureSystemExternalDirectory(externalHistory, root)) return externalHistory;
			return sibling;
		}
		if (externalHistory !== undefined && await ensureSystemExternalDirectory(externalHistory, root)) return externalHistory;
		const external = await systemExternalDirectory(configured, root, "store");
		if (external !== undefined) return external;
		throw new Error("无法在 workspace 外选择私有 store");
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
export async function bindSnapshotBackend(privateRoot: string, workspace: string, identity: SessionFileIdentity,
	entries: readonly Pick<SessionEntry, "type" | "customType" | "data">[], requested = process.env.PI_UNDO_SNAPSHOT_BACKEND): Promise<SnapshotBackend> {
	const explicit = requested === undefined ? undefined : parse(requested);
	const base = await prospectiveCanonicalPath(privateRoot);
	if (isWithin(await realpath(workspace), base)) throw new Error("私有 store 不能位于 workspace 内");
	const recorded = await recordedSnapshotBackend(base, identity);
	const kinds = new Set<SnapshotBackend>();
	let hasHistory = false;
	for (const entry of entries) {
		if (entry.type !== "custom" || typeof entry.customType !== "string" || !entry.customType.startsWith("pi-undo:")) continue;
		hasHistory = true;
		if (entry.customType !== "pi-undo:start") continue;
		const start = entry.data as { snapshotBackend?: unknown } | undefined;
		kinds.add(start?.snapshotBackend === undefined ? "git" : parse(start.snapshotBackend));
	}
	if (recorded !== undefined) kinds.add(recorded);
	if (kinds.size === 0 && hasHistory) kinds.add("git");
	if (explicit !== undefined) kinds.add(explicit);
	if (kinds.size > 1) throw new Error("当前会话已有不同格式的撤销历史；请用原后端恢复，或新建会话使用另一后端");
	const backend = kinds.values().next().value ?? "git";
	if (recorded === undefined) {
		// 原子硬链接只允许一个选择获胜；不能覆盖另一进程刚刚建立的历史格式。
		await writeContentAddressed(join(base, markerName(identity)), Buffer.from(backend), 0o600);
		await fsyncDirectory(base);
		await fsyncDirectory(dirname(base));
	}
	return backend;
}
