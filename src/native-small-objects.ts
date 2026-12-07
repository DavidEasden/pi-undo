import { lstat, realpath, statfs, unlink } from "node:fs/promises";
import { basename } from "node:path";

import { stageObjectBytes } from "./atomic-fs.ts";
import { GitRunError, runSupervisedProcess } from "./git-runner.ts";
import { probeNativeCapability } from "./native-capabilities.ts";
import { nativeExecutable } from "./native-restore.ts";
import { checkOperation, operationHasUnconfirmedExit, OperationError, operationProcessOptions } from "./operation-context.ts";
import { mapConcurrentOrdered } from "./snapshot-store.ts";

const CAPABILITY = "publish-small-blobs-v1";

/** 只改变私有 files-v1 小对象的刷盘顺序，摘要名、对象正文和清单格式不变。 */
export class NativeSmallObjectPublisher {
	private supported?: boolean;
	constructor(private readonly executable = nativeExecutable()) {}

	async available(directory: string): Promise<boolean> {
		if (process.platform !== "darwin" || process.env.PI_UNDO_DISABLE_NATIVE === "1" || !this.executable) return false;
		// 先按 macOS 的 APFS 类型排除其他挂载；助手还须在绑定的目录 fd 上确认 MNT_LOCAL。
		if (this.supported === false || (await statfs(directory).catch(() => undefined))?.type !== 0x1a) return false;
		return this.supported ??= await probeNativeCapability(this.executable, CAPABILITY, directory);
	}

	/** false 仅表示已确认不支持、没有发布任何对象名。错误或取消不可伪装成回退成功。 */
	async publish(directory: string, entries: ReadonlyArray<readonly [string, Buffer]>): Promise<boolean> {
		checkOperation();
		if (!this.executable) throw new Error("小对象发布助手不存在");
		const binding = await lstat(directory, { bigint: true });
		if (!binding.isDirectory() || binding.ino === 0n || await realpath(directory) !== directory) {
			throw new Error("私有对象目录绑定无效");
		}
		const stillBound = async () => {
			const current = await lstat(directory, { bigint: true });
			return current.isDirectory() && current.dev === binding.dev && current.ino === binding.ino &&
				await realpath(directory) === directory;
		};
		const staged: string[] = [];
		let stopped = true;
		try {
			await mapConcurrentOrdered(entries, 16, async ([id, bytes]) => {
				staged.push(await stageObjectBytes(directory, id, bytes));
			});
			if (!await stillBound()) throw new Error("暂存期间私有对象目录发生变化");
			const result = await runSupervisedProcess({
				command: this.executable, cwd: directory,
				args: ["--publish-small-blobs-v1", directory, String(binding.dev), String(binding.ino), ...staged.map((path) => basename(path))],
				...operationProcessOptions(), outputLimitBytes: 8_192, outputOverflow: "terminate",
				diagnosticCommand: "native:publish-small-blobs",
			});
			stopped = result.stopped;
			if (!stopped) throw new GitRunError("git_termination_failed", "小对象发布助手未能确认终止");
			checkOperation();
			if (result.outcome === "timeout") throw new OperationError("operation_timeout", "小对象发布超时");
			if (result.outcome === "cancelled") throw new OperationError("operation_cancelled", "小对象发布已取消");
			if (result.code !== 0 || result.outcome !== "exit") throw new Error(`小对象发布失败：${result.stderr.toString("utf8").trim()}`);
			if (!await stillBound()) throw new Error("发布期间私有对象目录发生变化");
			const reply = JSON.parse(result.stdout.toString("utf8"));
			if (reply?.ok === true && reply.unsupported === true && reply.processed === 0) return false;
			if (reply?.ok !== true || reply.unsupported !== undefined || reply.processed !== entries.length) throw new Error("小对象发布回执无效");
			return true;
		} finally {
			// 不清理已被替换的目录，也不与未确认退出的进程争用它仍持有的临时名字。
			if (stopped && !operationHasUnconfirmedExit() && await stillBound().catch(() => false)) {
				await Promise.allSettled(staged.map((path) => unlink(path)));
			}
		}
	}
}
