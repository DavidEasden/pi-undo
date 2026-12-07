import { lstat, realpath, statfs } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { DurablePack } from "./durable-pack.ts";
import { probeNativeCapability } from "./native-capabilities.ts";
import { nativeExecutable, runNative } from "./native-restore.ts";
import { checkOperation, operationProcessOptions } from "./operation-context.ts";

const SYNC_TIMEOUT_MS = 120_000;

/** 仅对本地 APFS 有界普通文件批次使用同设备完整刷新；没有回执不得放行清理。 */
export async function syncPackedTargets(workspace: string, pack: DurablePack, exactModes: boolean): Promise<boolean> {
	if (process.platform !== "darwin" || process.env.PI_UNDO_DISABLE_NATIVE === "1") return false;
	const paths = pack.paths();
	if (paths.length < 32 || paths.length > 128 || paths.some((path) => !pack.artifacts(path)?.target)) return false;
	const executable = nativeExecutable(), isolated = dirname(pack.storagePath);
	if (!executable || (await statfs(workspace).catch(() => undefined))?.type !== 0x1a ||
		(await lstat(pack.storagePath)).size > 8 * 1024 * 1024 ||
		!await probeNativeCapability(executable, "sync-pack-targets-v1", isolated)) return false;
	const binding = await lstat(workspace, { bigint: true });
	if (!binding.isDirectory() || binding.ino === 0n) throw new Error("收尾工作区绑定无效");
	const result = await runNative(executable, ["--sync-pack-targets-v1", workspace, pack.storagePath, pack.opId,
		pack.planDigest, pack.packChecksum, String(binding.dev), String(binding.ino), exactModes ? "exact" : "git"],
		paths.length, operationProcessOptions(SYNC_TIMEOUT_MS), { directory: isolated, command: "native:sync-pack-targets" });
	checkOperation();
	return result;
}

export async function canSyncVersionShards(directory: string): Promise<boolean> {
	if (process.platform !== "darwin" || process.env.PI_UNDO_DISABLE_NATIVE === "1" || basename(directory) !== "file-versions-v1") return false;
	const executable = nativeExecutable();
	return executable !== undefined && (await statfs(directory).catch(() => undefined))?.type === 0x1a &&
		await probeNativeCapability(executable, "sync-version-shards-v1", directory);
}

/** 回执只证明临时 inode 内容耐久；版本头的 rename、索引目录同步仍由栅栏内的调用方完成。 */
export async function syncVersionShards(directory: string,
	shards: readonly { temporary: string; digest: string; mode: number }[]): Promise<boolean> {
	const executable = nativeExecutable();
	if (!executable || process.env.PI_UNDO_DISABLE_NATIVE === "1") return false;
	const binding = await lstat(directory, { bigint: true });
	if (!binding.isDirectory() || binding.ino === 0n || await realpath(directory) !== directory) throw new Error("版本索引目录绑定无效");
	const result = await runNative(executable, ["--sync-version-shards-v1", directory, String(binding.dev), String(binding.ino),
		...shards.flatMap((s) => [basename(s.temporary), s.digest, String(s.mode)])], shards.length, operationProcessOptions(SYNC_TIMEOUT_MS),
		{ directory, command: "native:sync-version-shards" });
	checkOperation();
	const current = await lstat(directory, { bigint: true });
	if (!current.isDirectory() || current.dev !== binding.dev || current.ino !== binding.ino || await realpath(directory) !== directory) {
		throw new Error("版本索引目录在刷盘期间发生变化");
	}
	return result;
}
