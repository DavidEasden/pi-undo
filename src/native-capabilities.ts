import { statfs } from "node:fs/promises";

import { GitRunError, runSupervisedProcess } from "./git-runner.ts";
import { checkOperation, OperationError, operationProcessOptions, rethrowOperationFailure } from "./operation-context.ts";
import { unixVolumeName } from "./platform-fs.ts";

/** 旧 Windows 助手虽报告 restore-v1，但安装后不能核验硬链接身份，必须在写入前走逐项日志。 */
export function allowsNativeRestore(platform = process.platform): boolean {
	return platform !== "win32" && process.env.PI_UNDO_DISABLE_NATIVE !== "1";
}

const LINUX_FUSE_SUPER_MAGIC = 0x65735546;

/** Linux FUSE 不保证支持防覆盖 rename，也不保证宿主机变更会产生客户机 inotify 事件。 */
export async function allowsNativeMountFastPaths(directory: string): Promise<boolean> {
	if (process.platform !== "linux") return true;
	try {
		return (await statfs(directory)).type !== LINUX_FUSE_SUPER_MAGIC;
	} catch {
		return false;
	}
}

/** 叶子缓存目前只在已验证事件行为的本地 APFS/ext 文件系统上启用。 */
export async function allowsNativeLeafCache(directory: string): Promise<boolean> {
	try {
		const { type } = await statfs(directory);
		const volume = unixVolumeName(type);
		return volume === "apfs" || volume === "ext";
	} catch {
		return false;
	}
}

/** 在私有目录探测，防止旧 helper 把 --capabilities 当成工作区里的请求文件。 */
export async function probeNativeCapabilities(
	executable: string,
	isolatedDirectory: string,
): Promise<ReadonlySet<string>> {
	const budget = operationProcessOptions(5_000);
	try {
		const result = await runSupervisedProcess({
			command: executable,
			args: ["--capabilities"],
			cwd: isolatedDirectory,
			...budget,
			outputLimitBytes: 64 * 1024,
			outputOverflow: "terminate",
			diagnosticCommand: "native:capabilities",
		});
		if (!result.stopped) throw new GitRunError("git_termination_failed", "native 能力探测进程未能确认终止");
		if (result.outcome === "cancelled") {
			checkOperation();
			throw new OperationError("operation_cancelled", "native 能力探测已被取消");
		}
		checkOperation();
		if (result.outcome !== "exit" || result.code !== 0) return new Set();
		const value: unknown = JSON.parse(result.stdout.toString("utf8"));
		if (typeof value !== "object" || value === null || !("ok" in value) || value.ok !== true ||
			!("capabilities" in value) || !Array.isArray(value.capabilities)) return new Set();
		return new Set(value.capabilities.filter((entry): entry is string => typeof entry === "string"));
	} catch (error) {
		rethrowOperationFailure(error);
		return new Set();
	}
}

export async function probeNativeCapability(
	executable: string,
	capability: string,
	isolatedDirectory: string,
): Promise<boolean> {
	return (await probeNativeCapabilities(executable, isolatedDirectory)).has(capability);
}
