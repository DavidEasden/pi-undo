import { GitRunError, runSupervisedProcess } from "./git-runner.ts";
import { probeNativeCapability } from "./native-capabilities.ts";
import { nativeExecutable } from "./native-restore.ts";
import { checkOperation, operationProcessOptions } from "./operation-context.ts";

/** 不认识协议的旧助手不能接收路径。进程异常退出并不代表操作未生效，绝不重复交换。 */
export async function nativeHistory(capability: "exchange-directories-v1" | "clone-directory-v1",
	cwd: string, from: string, to: string): Promise<boolean> {
	const command = nativeExecutable();
	if (!command || process.env.PI_UNDO_DISABLE_NATIVE === "1" || !await probeNativeCapability(command, capability, cwd)) return false;
	const result = await runSupervisedProcess({ command, cwd, args: ["--" + capability, from, to],
		...operationProcessOptions(120_000), outputLimitBytes: 4096, outputOverflow: "terminate",
		diagnosticCommand: "native:" + capability });
	if (!result.stopped) throw new GitRunError("git_termination_failed", "原生目录操作未能确认退出");
	checkOperation();
	if (result.outcome === "exit" && result.code === 0) {
		if (result.stdout.toString() === "ok\n") return true;
		if (result.stdout.toString() === "unsupported\n") return false;
	}
	throw new Error("原生目录操作结果无法确认，保留现场");
}
