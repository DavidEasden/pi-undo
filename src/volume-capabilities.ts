import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, readFile, realpath, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { GitRunError, runSupervisedProcess } from "./git-runner.ts";
import { probeNativeCapabilities } from "./native-capabilities.ts";
import { nativeExecutable } from "./native-restore.ts";
import { checkOperation, operationProcessOptions, rethrowOperationFailure } from "./operation-context.ts";
import { unixVolumeName } from "./platform-fs.ts";

export type VolumeName = "apfs" | "ext4" | "xfs" | "btrfs" | "ntfs" | "refs" | "unknown";
export type Sharing = "link" | "clone" | "none";
export interface VolumeCapabilities {
	readonly name: VolumeName;
	readonly device: bigint;
	readonly sharing: Sharing;
}

/** 选最长的完整挂载点，不根据设备名、盘符或工作区所在卷猜测。 */
export function ext4Mount(path: string, mounts: string): boolean {
	let length = 0, found = false;
	for (const line of mounts.split("\n")) {
		const [fields, fs] = line.split(" - ");
		const mount = fields?.split(" ")[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
		if (!mount || mount.length < length || !(mount === "/" || path === mount || path.startsWith(mount + "/"))) continue;
		found = mount.length !== length && fs?.split(" ")[0] === "ext4";
		length = mount.length;
	}
	return found;
}

export function windowsVolume(reply: unknown): Pick<VolumeCapabilities, "name" | "sharing"> {
	const data = reply as { name?: unknown; links?: unknown; clone?: unknown } | null;
	const name = typeof data?.name === "string" ? data.name.toLowerCase() : "";
	if (name === "ntfs") return { name, sharing: data?.links === true ? "link" : "none" };
	if (name === "refs") return { name, sharing: data?.clone === true ? "clone" : "none" };
	return { name: "unknown", sharing: "none" };
}

// 探测旧助手必须隔离；不在每次查询时建删目录，否则查询本身就会推进 USN。
let windowsHelper: { command: string; features: ReadonlySet<string> } | undefined;
async function supports(command: string, action: string) {
	if (windowsHelper?.command !== command) {
		const cwd = await mkdtemp(join(tmpdir(), "pi-undo-volume-"));
		try { windowsHelper = { command, features: await probeNativeCapabilities(command, cwd) }; }
		finally { await rm(cwd, { recursive: true, force: true }); }
	}
	return windowsHelper.features.has(action);
}

/** 只对池内随机暂存名操作。结果不明时不重试，也不删除正式文件。 */
export async function nativeVolumeAction(action: "replace-stage-v1" | "clone-extents-v1", cwd: string, from: string, to: string) {
	const command = nativeExecutable();
	if (process.platform !== "win32" || !command || process.env.PI_UNDO_DISABLE_NATIVE === "1" ||
		!await supports(command, action)) return false;
	const result = await runSupervisedProcess({ command, cwd, args: ["--" + action, from, to],
		...operationProcessOptions(30000), outputLimitBytes: 4096, outputOverflow: "terminate", diagnosticCommand: "native:" + action });
	if (!result.stopped) throw new GitRunError("git_termination_failed", "共享助手未能确认退出");
	checkOperation();
	return result.outcome === "exit" && result.code === 0 && result.stdout.toString().trim() === "ok";
}

/** 与普通复制不同：后台去重仅在实际克隆成功时才值得替换原件。 */
export async function cloneForSharing(source: string, stage: string, volume: VolumeCapabilities) {
	if (volume.sharing !== "clone" || process.env.PI_UNDO_DISABLE_NATIVE === "1") return false;
	if (volume.name === "refs") return nativeVolumeAction("clone-extents-v1", dirname(stage), source, stage);
	if (process.platform !== "linux" || (volume.name !== "btrfs" && volume.name !== "xfs")) return false;
	// libuv 在 Linux 用 FICLONE；FORCE 禁止静默回退到逐字节复制。
	await copyFile(source, stage, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
	return true;
}

async function queryWindows(action: "volume-v1" | "journal-v1", path: string) {
	const command = nativeExecutable();
	if (!command || process.platform !== "win32" || process.env.PI_UNDO_DISABLE_NATIVE === "1" || !await supports(command, action)) return;
	const result = await runSupervisedProcess({ command, cwd: dirname(command), args: ["--" + action, path],
		...operationProcessOptions(5000), outputLimitBytes: 4096, outputOverflow: "terminate", diagnosticCommand: "native:" + action });
	if (!result.stopped) throw new GitRunError("git_termination_failed", "卷探测进程未能确认退出");
	checkOperation();
	if (result.outcome === "exit" && result.code === 0) return result.stdout.toString().trim();
}

/** 只比较卷、日志实例和游标是否完全一致，不把卷日志当作可裁剪文件范围的证据。 */
export async function directoryJournal(path: string) {
	try {
		const token = await queryWindows("journal-v1", path);
		if (!token || !/^\\\\\?\\Volume\{[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}(?::[\da-f]{16}){2}$/i.test(token)) return;
		const { dev: device } = await lstat(path, { bigint: true });
		if (device) return { device, token };
	} catch (error) { rethrowOperationFailure(error); }
}

/** 只定义可以尝试的操作；调用方仍要核对同卷、实际系统调用结果及发布内容。 */
export async function volumeCapabilities(directory: string): Promise<VolumeCapabilities> {
	const path = await realpath(directory);
	const { dev: device } = await lstat(path, { bigint: true });
	try {
		if (process.platform === "win32") return { device, ...windowsVolume(JSON.parse(await queryWindows("volume-v1", path) ?? "null")) };
		const name = unixVolumeName((await statfs(path)).type);
		if (name === "ext" && ext4Mount(path, await readFile("/proc/self/mountinfo", "utf8"))) {
			return { device, name: "ext4", sharing: "link" };
		}
		if (name === "btrfs" || name === "xfs" || name === "apfs") return { device, name, sharing: "clone" };
	} catch (error) { rethrowOperationFailure(error); }
	return { device, name: "unknown", sharing: "none" };
}
