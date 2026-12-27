import { spawn, type ChildProcess } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { logicalPath } from "./platform-fs.ts";
import { type OperationContext, configuredTimeout, currentOperationContext, isOperationTimeoutReason, markProcessExitUnconfirmed, reportProcessDiagnostic } from "./operation-context.ts";

export const DEFAULT_STDERR_LIMIT = 64 * 1024;
/** 防止 Git 单次 stdout 触发 Node 字符串/Buffer 上限；正常 blob 读取按批次拆分。 */
export const DEFAULT_STDOUT_LIMIT = 256 * 1024 * 1024;
/** Git 单次调用的默认预算；调用链上的 deadline 可进一步收紧它。 */
export const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const TERMINATION_GRACE_MS = 50;
const PROCESS_TREE_EXIT_TIMEOUT_MS = 1_000;
const PROCESS_TREE_POLL_MS = 10;
const TASKKILL_TIMEOUT_MS = 5_000;
const activeProcessGroups = new Set<number>();

process.once("exit", () => {
	for (const processGroup of activeProcessGroups) {
		try {
			process.kill(-processGroup, "SIGKILL");
		} catch {
			// 进程组已经结束时无需处理。
		}
	}
});

export interface GitRunOptions {
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly stdin?: string | Uint8Array;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
	readonly stderrLimit?: number;
	readonly stdoutLimit?: number;
	/** 按背压写入调用方的私有临时句柄；仍受 stdoutLimit 限制，不在结果中保留正文。 */
	readonly stdoutFile?: FileHandle;
}

export interface GitRunResult {
	readonly stdout: string;
	readonly stdoutBytes: Uint8Array;
	readonly stderr: string;
	readonly code: number | null;
	readonly killed: boolean;
	readonly timedOut: boolean;
	readonly aborted: boolean;
}

export type GitRunErrorCode = "git_failed" | "git_spawn_failed" | "git_termination_failed" | "git_output_limit";

export class GitRunError extends Error {
	readonly code: GitRunErrorCode;
	readonly result?: GitRunResult;

	constructor(code: GitRunErrorCode, message: string, result?: GitRunResult, options?: ErrorOptions) {
		super(message, options);
		this.name = "GitRunError";
		this.code = code;
		this.result = result;
	}
}

/** Git for Windows 在读取仓库配置前就限制显式 GIT_DIR 的长度。只重定位调用方指定的私有库，
 * 不改源仓库的 -C、rev-parse --git-dir 或用户全局配置。 */
export function windowsGitInvocation(args: readonly string[], options: GitRunOptions) {
	const prefix = ["-c", "core.longpaths=true"];
	// 私有裸库目录在调用前已经创建。避免 init 把长绝对路径写入 GIT_DIR。
	const target = args.at(-1);
	if (args[0] === "init" && args[1] === "--bare" && args[2] === "--quiet" && target && isAbsolute(target)) {
		return { args: [...prefix, "-C", target, ...args.slice(0, -1), "."], options };
	}
	const explicit = args[0] === "--git-dir";
	const directory = explicit ? args[1] : options.env?.GIT_DIR;
	if (!directory || !isAbsolute(directory)) return { args: [...prefix, ...args], options };
	prefix.push("-C", directory, "--git-dir", ".");
	if (explicit) return { args: [...prefix, ...args.slice(2)], options };
	options = { ...options, env: { ...options.env, GIT_DIR: "." } };
	// hash-object 按进程当前目录而非 GIT_WORK_TREE 解析文件名。用标准输入传绝对路径，
	// 避免每个文件都在命令行上重复工作区前缀。Windows 文件名不允许换行和双引号。
	const end = args.indexOf("--");
	if (args[0] === "hash-object" && end > 0 && args.slice(0, end).includes("--no-filters")) {
		if (!options.cwd || options.stdin !== undefined) throw new Error("私有 Git 文件批次缺少独立工作目录或输入");
		const cwd = options.cwd;
		const paths = args.slice(end + 1).map(path => logicalPath(resolve(cwd, path)));
		if (paths.some(path => /[\r\n"]/.test(path))) throw new Error("文件名无法安全传给 Git");
		return { args: [...prefix, ...args.slice(0, end), "--stdin-paths"], options: { ...options, stdin: paths.join("\n") + "\n" } };
	}
	return { args: [...prefix, ...args], options };
}

export interface GitRunner {
	run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult>;
}

export class GitRunner {
	async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitRunResult> {
		const started = performance.now();
		// 仅记录已知子命令名，不保留路径、环境、stdin 或 stderr。
		const commands = new Set(["cat-file", "ls-files", "ls-tree", "hash-object", "mktree", "read-tree", "write-tree", "update-index", "rev-parse", "check-ignore", "config", "init"]);
		const command = `git:${args.find((argument) => commands.has(argument)) ?? "other"}`;
		let outcome = "failed";
		let exitCode: number | null = null;
		try {
			const invocation = process.platform === "win32" ? windowsGitInvocation(args, options) : { args, options };
			const result = await this.runCommand(invocation.args, invocation.options, command);
			outcome = result.timedOut ? "timeout" : result.aborted ? "cancelled" : "exit";
			exitCode = result.code;
			return result;
		} catch (error) {
			if (error instanceof GitRunError) {
				outcome = error.code;
				exitCode = error.result?.code ?? null;
			}
			throw error;
		} finally {
			reportProcessDiagnostic({ command, durationMs: Math.round(performance.now() - started), outcome, exitCode });
		}
	}

	private async runCommand(args: readonly string[], options: GitRunOptions, command: string): Promise<GitRunResult> {
		const stderrLimit = options.stderrLimit ?? DEFAULT_STDERR_LIMIT;
		const stdoutLimit = options.stdoutLimit ?? DEFAULT_STDOUT_LIMIT;
		if (!Number.isInteger(stderrLimit) || stderrLimit < 0) {
			throw new RangeError("stderrLimit 必须是非负整数");
		}
		if (!Number.isInteger(stdoutLimit) || stdoutLimit < 0) {
			throw new RangeError("stdoutLimit 必须是非负整数");
		}
		if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0)) {
			throw new RangeError("timeoutMs 必须是非负有限数字");
		}
		const context = currentOperationContext();
		const signal = combineAbortSignals(options.signal, context?.signal);
		const budget = resolveTimeoutBudget(options.timeoutMs, context);
		if (signal?.aborted === true) {
			const timedOut = isOperationTimeoutReason(signal.reason);
			return killedResult({ aborted: !timedOut, timedOut });
		}
		if (budget.expired) {
			return killedResult({ aborted: false, timedOut: true });
		}

		return new Promise<GitRunResult>((resolve, reject) => {
			const environment = mergeEnvironment(options.env);
			let child;
			try {
				child = spawn("git", [...args], {
					cwd: options.cwd,
					detached: process.platform !== "win32",
					env: environment,
					shell: false,
					stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
				});
			} catch (error) {
				reject(new GitRunError("git_spawn_failed", errorMessage(error), undefined, { cause: error }));
				return;
			}
			trackProcessGroup(child);

			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			let stderrBytes = 0;
			let stdoutBytes = 0;
			let outputLimitExceeded = false;
			let killed = false;
			let timedOut = false;
			let aborted = false;
			let settled = false;
			let timeout: NodeJS.Timeout | undefined;
			let forceKill: NodeJS.Timeout | undefined;
			let closeResult: { code: number | null; signal: NodeJS.Signals | null } | undefined;
			let terminationFinalized = false;
			let terminationFailed = false;

			let writing = false, writeError: Error | undefined;
			if (!options.stdoutFile) child.stdout?.on("data", (chunk: Buffer | string) => {
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				const remaining = stdoutLimit - stdoutBytes;
				if (bytes.length > remaining) {
					if (remaining > 0) stdout.push(bytes.subarray(0, remaining));
					stdoutBytes = stdoutLimit;
					outputLimitExceeded = true;
					terminate("output_limit");
					return;
				}
				stdout.push(bytes);
				stdoutBytes += bytes.length;
			});
			child.stderr?.on("data", (chunk: Buffer | string) => {
				if (stderrBytes >= stderrLimit) {
					return;
				}
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				const remaining = stderrLimit - stderrBytes;
				const captured = bytes.length > remaining ? bytes.subarray(0, remaining) : bytes;
				stderr.push(captured);
				stderrBytes += captured.length;
			});
			let inputError: Error | undefined;
			if (options.stdin !== undefined) {
				// 大批文件名可能还未写完 Git 就已经退出。等待 close，优先保留 Git 本身的诊断。
				child.stdin?.on("error", error => { inputError = error; });
				child.stdin?.end(typeof options.stdin === "string" ? options.stdin : Buffer.from(options.stdin));
			}

			const finishTermination = (stopped: boolean): void => {
				if (writing) child.stdout?.destroy();
				terminationFailed = !stopped;
				terminationFinalized = true;
				finish();
			};

			const terminate = (reason: "timeout" | "abort" | "output_limit" | "write_error"): void => {
				if (settled || killed) {
					return;
				}
				killed = true;
				timedOut = reason === "timeout";
				aborted = reason === "abort";
				if (process.platform === "win32") {
					void forceTerminateProcessTree(child).then(finishTermination);
					return;
				}
				signalProcessTree(child, "SIGTERM");
				// 宽限期后升级为 SIGKILL，并确认进程组真的退出；只有确认后才结束 Promise，
				// 否则上层无法安全释放 lease。
				forceKill = setTimeout(() => {
					void forceTerminateProcessTree(child).then(finishTermination);
				}, TERMINATION_GRACE_MS);
			};

			const onAbort = (): void => terminate(isOperationTimeoutReason(signal?.reason) ? "timeout" : "abort");
			const cleanUp = (): void => {
				settled = true;
				if (timeout) {
					clearTimeout(timeout);
				}
				if (forceKill) {
					clearTimeout(forceKill);
				}
				if (!terminationFailed) untrackProcessGroup(child);
				signal?.removeEventListener("abort", onAbort);
			};

			const finish = (): void => {
				if (settled || writing) return;
				// 被终止时先等终止确认；确认进程组已退出后即便 close 一直不到达也必须结束，
				// 避免强杀后无限等待 close。
				if (killed && !terminationFinalized) {
					return;
				}
				if (closeResult === undefined && !terminationFinalized) {
					return;
				}
				cleanUp();
				const exit = closeResult ?? { code: null, signal: null };
				const stdoutBuffer = Buffer.concat(stdout);
				const result: GitRunResult = {
					stdout: stdoutBuffer.toString("utf8"),
					stdoutBytes: new Uint8Array(stdoutBuffer),
					stderr: Buffer.concat(stderr).toString("utf8"),
					code: exit.code,
					killed: killed || exit.signal !== null,
					timedOut,
					aborted,
				};
				if (terminationFailed) {
					markProcessExitUnconfirmed();
					reject(new GitRunError("git_termination_failed", "Git 进程组未能完全终止", result));
					return;
				}
				if (outputLimitExceeded) {
					reject(new GitRunError("git_output_limit", `Git stdout 超过 ${stdoutLimit} 字节上限`, result));
					return;
				}
				if (writeError && !timedOut && !aborted) {
					reject(new GitRunError("git_failed", writeError.message, result, { cause: writeError }));
					return;
				}
				if (!killed && exit.code !== 0) {
					reject(new GitRunError(
						"git_failed",
						formatGitFailure(command, exit.code, result.stderr),
						result,
					));
					return;
				}
				if (!killed && inputError) {
					reject(new GitRunError("git_failed", inputError.message, result));
					return;
				}
				resolve(result);
			};

			const output = options.stdoutFile;
			if (output && child.stdout) {
				const pipe = child.stdout;
				writing = true;
				void (async () => {
					try {
						for await (const chunk of pipe) {
							if (killed) break;
							if (chunk.length > stdoutLimit - stdoutBytes) {
								outputLimitExceeded = true;
								terminate("output_limit");
								break;
							}
							await output.writeFile(chunk);
							stdoutBytes += chunk.length;
						}
					} catch (error) {
						writeError = error instanceof Error ? error : new Error(String(error));
						terminate("write_error");
					} finally { writing = false; finish(); }
				})();
			}

			child.once("error", (error) => {
				if (settled) {
					return;
				}
				cleanUp();
				reject(new GitRunError("git_spawn_failed", error.message, undefined, { cause: error }));
			});

			child.once("close", (code, signalValue) => {
				if (settled) {
					return;
				}
				closeResult = { code, signal: signalValue };
				if (!killed && signalValue !== null) {
					// 父进程被外部信号终止时也清理后代，避免其在失败返回后继续写入。
					void forceTerminateProcessTree(child).then(finishTermination);
					return;
				}
				if (!killed) {
					terminationFinalized = true;
				}
				finish();
			});

			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) onAbort();
			timeout = setTimeout(() => terminate("timeout"), budget.timeoutMs);
		});
	}
}

/** 终止共享子进程：先 SIGTERM，宽限期后 SIGKILL，并返回进程组是否已确认退出。 */
async function terminateProcessTree(child: ChildProcess): Promise<boolean> {
	// Windows 的 SIGTERM 只杀父进程，taskkill /T 将无法再通过它找到子进程。
	if (process.platform === "win32") return forceTerminateProcessTree(child);
	signalProcessTree(child, "SIGTERM");
	if (await waitForProcessTreeExit(child, TERMINATION_GRACE_MS)) {
		return true;
	}
	return forceTerminateProcessTree(child);
}

async function forceTerminateProcessTree(child: ChildProcess): Promise<boolean> {
	if (process.platform === "win32" && child.pid !== undefined) {
		if (processTreeExitConfirmed(child)) return false;
		const taskkilled = await runTaskkill(child.pid);
		if (!taskkilled) {
			try {
				child.kill("SIGKILL");
			} catch {
				// 已经退出时无需处理。
			}
		}
		if (taskkilled) return waitForProcessTreeExit(child, PROCESS_TREE_EXIT_TIMEOUT_MS);
		await waitForProcessTreeExit(child, PROCESS_TREE_EXIT_TIMEOUT_MS);
		// 只证明父进程退出不足以证明其后代退出。
		return false;
	}
	signalProcessTree(child, "SIGKILL");
	return waitForProcessTreeExit(child, PROCESS_TREE_EXIT_TIMEOUT_MS);
}

async function waitForProcessTreeExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (processTreeExitConfirmed(child)) {
			return true;
		}
		if (Date.now() >= deadline) {
			return false;
		}
		await delay(PROCESS_TREE_POLL_MS);
	}
}

function processTreeExitConfirmed(child: ChildProcess): boolean {
	if (process.platform === "win32") {
		return child.exitCode !== null || child.signalCode !== null;
	}
	if (child.pid === undefined) {
		return true;
	}
	return !processGroupExists(child.pid);
}

function runTaskkill(pid: number): Promise<boolean> {
	return new Promise((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
		} catch {
			resolve(false);
			return;
		}
		let settled = false;
		const finish = (killed: boolean): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeout);
			resolve(killed);
		};
		// taskkill 本身也可能挂住；超时后放弃它并回退到直接 SIGKILL。
		const timeout = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// 已经退出时无需处理。
			}
			finish(false);
		}, TASKKILL_TIMEOUT_MS);
		timeout.unref();
		child.once("error", () => finish(false));
		child.once("close", (code) => finish(code === 0));
	});
}

function processGroupExists(processGroup: number): boolean {
	try {
		process.kill(-processGroup, 0);
		return true;
	} catch (error) {
		return !hasErrorCode(error, "ESRCH");
	}
}

function trackProcessGroup(child: ChildProcess): void {
	if (process.platform !== "win32" && child.pid !== undefined) {
		activeProcessGroups.add(child.pid);
	}
}

function untrackProcessGroup(child: ChildProcess): void {
	if (child.pid !== undefined) {
		activeProcessGroups.delete(child.pid);
	}
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (process.platform !== "win32" && child.pid !== undefined) {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch (error) {
			if (!hasErrorCode(error, "ESRCH")) {
				child.kill(signal);
			}
			return;
		}
	}
	child.kill(signal);
}

export interface SupervisedProcessRequest {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly signal?: AbortSignal;
	readonly timeoutMs: number;
	readonly outputLimitBytes: number;
	/** 仅用于诊断的稳定命令标签，不包含路径或其他敏感参数。 */
	readonly diagnosticCommand?: string;
	/** 输出超过限制时：truncate 只停止捕获，terminate 先终止进程组。 */
	readonly outputOverflow?: "truncate" | "terminate";
	/** 启动子进程的 Unix 助手必须在成功回执后也证明整个组已退出。 */
	readonly confirmExitGroup?: boolean;
}

export interface SupervisedProcessResult {
	readonly outcome: "exit" | "timeout" | "cancelled" | "output_overflow";
	readonly code: number | null;
	readonly stdout: Buffer;
	readonly stderr: Buffer;
	/** 非 exit 结果下进程组是否已确认退出；false 表示调用方必须保留 lease。 */
	readonly stopped: boolean;
}

/**
 * native helper 等非 Git 子进程共用同一套进程组终止语义：超时/取消先终止进程组，
 * 确认退出后才返回，避免"已取消但仍在后台写入"。
 */
export async function runSupervisedProcess(request: SupervisedProcessRequest): Promise<SupervisedProcessResult> {
	const started = performance.now();
	let outcome = "failed";
	let exitCode: number | null = null;
	let outputBytes: number | undefined;
	try {
		const result = await superviseProcess(request);
		outputBytes = result.stdout.byteLength + result.stderr.byteLength;
		outcome = result.stopped ? result.outcome : "process_exit_unconfirmed";
		exitCode = result.code;
		return result;
	} finally {
		reportProcessDiagnostic({
			command: request.diagnosticCommand ?? "native-helper",
			durationMs: Math.round(performance.now() - started),
			outcome,
			exitCode,
			...(outputBytes === undefined ? {} : { outputBytes }),
		});
	}
}

function superviseProcess(request: SupervisedProcessRequest): Promise<SupervisedProcessResult> {
	if (!Number.isFinite(request.timeoutMs) || request.timeoutMs < 0) {
		return Promise.reject(new RangeError("timeoutMs 必须是非负有限数字"));
	}
	if (!Number.isInteger(request.outputLimitBytes) || request.outputLimitBytes < 0) {
		return Promise.reject(new RangeError("outputLimitBytes 必须是非负整数"));
	}
	if (request.signal?.aborted === true) {
		return Promise.resolve({
			outcome: "cancelled",
			code: null,
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
			stopped: true,
		});
	}
	return new Promise<SupervisedProcessResult>((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = spawn(request.command, [...request.args], {
				cwd: request.cwd,
				env: mergeEnvironment(request.env),
				detached: process.platform !== "win32",
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			reject(error);
			return;
		}
		trackProcessGroup(child);

		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let outputBytes = 0;
		let outcome: SupervisedProcessResult["outcome"] = "exit";
		let closeCode: number | null = null;
		let closeArrived = false;
		let stopped = false;
		let settled = false;
		let timeout: NodeJS.Timeout | undefined;
		let termination: Promise<boolean> | undefined;

		const cleanUp = (): void => {
			settled = true;
			if (timeout) {
				clearTimeout(timeout);
			}
			if ((outcome === "exit" && termination === undefined) || stopped) untrackProcessGroup(child);
			request.signal?.removeEventListener("abort", onAbort);
		};

		const finish = (): void => {
			if (settled) {
				return;
			}
			cleanUp();
			resolve({
				outcome,
				code: closeCode,
				stdout: Buffer.concat(stdout),
				stderr: Buffer.concat(stderr),
				stopped: termination === undefined ? closeArrived : stopped,
			});
		};

		const stopGroup = (): void => {
			termination = terminateProcessTree(child).then((value) => {
				if (!value) markProcessExitUnconfirmed();
				stopped = value;
				finish();
				return value;
			});
		};

		const beginTermination = (reason: SupervisedProcessResult["outcome"]): void => {
			if (settled || termination !== undefined || outcome !== "exit") {
				return;
			}
			outcome = reason;
			stopGroup();
		};

		function onAbort(): void {
			beginTermination("cancelled");
		}

		const capture = (target: Buffer[]) => (chunk: Buffer | string): void => {
			if (settled) {
				return;
			}
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			const remaining = request.outputLimitBytes - outputBytes;
			if (bytes.length > remaining) {
				if (remaining > 0) {
					target.push(bytes.subarray(0, remaining));
					outputBytes += remaining;
				}
				if (request.outputOverflow === "terminate") {
					beginTermination("output_overflow");
				} else {
					outputBytes = request.outputLimitBytes;
				}
				return;
			}
			target.push(bytes);
			outputBytes += bytes.length;
		};
		child.stdout?.on("data", capture(stdout));
		child.stderr?.on("data", capture(stderr));

		child.once("error", (error) => {
			if (settled) {
				return;
			}
			cleanUp();
			reject(error);
		});
		child.once("close", (code) => {
			closeCode = code;
			closeArrived = true;
			if (termination === undefined && request.confirmExitGroup && process.platform !== "win32" && !processTreeExitConfirmed(child)) {
				// 助手退出不代表它启动的 Git 已停止；丢弃回执并等待清理，不允许下一批或租约释放抢跑。
				closeCode = null;
				stopGroup();
			} else if (termination === undefined) finish();
		});

		request.signal?.addEventListener("abort", onAbort, { once: true });
		if (request.signal?.aborted) onAbort();
		timeout = setTimeout(() => beginTermination("timeout"), request.timeoutMs);
	});
}

export function createGitRunner(): GitRunner {
	return new GitRunner();
}

function killedResult(options: { readonly aborted: boolean; readonly timedOut: boolean }): GitRunResult {
	return {
		stdout: "",
		stdoutBytes: new Uint8Array(),
		stderr: "",
		code: null,
		killed: true,
		timedOut: options.timedOut,
		aborted: options.aborted,
	};
}

/** context.signal 与调用方 signal 都要能终止子进程；两者取并集。 */
function combineAbortSignals(
	own: AbortSignal | undefined,
	context: AbortSignal | undefined,
): AbortSignal | undefined {
	if (own === undefined) {
		return context;
	}
	if (context === undefined || own === context) {
		return own;
	}
	return AbortSignal.any([own, context]);
}

function resolveTimeoutBudget(
	explicitTimeoutMs: number | undefined,
	context: OperationContext | undefined,
): { readonly timeoutMs: number; readonly expired: boolean } {
	const defaultTimeoutMs = configuredTimeout("PI_UNDO_GIT_TIMEOUT_MS", DEFAULT_GIT_TIMEOUT_MS);
	if (context === undefined) {
		return { timeoutMs: explicitTimeoutMs ?? defaultTimeoutMs, expired: false };
	}
	const remaining = context.deadline - Date.now();
	if (remaining <= 0) {
		return { timeoutMs: 0, expired: true };
	}
	const timeoutMs = explicitTimeoutMs === undefined
		? Math.min(defaultTimeoutMs, remaining)
		: Math.min(explicitTimeoutMs, remaining);
	return { timeoutMs, expired: false };
}

function mergeEnvironment(overrides: Readonly<Record<string, string | undefined>> | undefined): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = { ...process.env };
	if (process.platform === "win32" && overrides) {
		const replaced = new Set(Object.keys(overrides).map(key => key.toUpperCase()));
		for (const key of Object.keys(environment)) if (replaced.has(key.toUpperCase())) delete environment[key];
	}
	for (const [key, value] of Object.entries(overrides ?? {})) {
		if (value === undefined) {
			delete environment[key];
		} else {
			environment[key] = value;
		}
	}
	return environment;
}

function formatGitFailure(command: string, code: number | null, stderr: string): string {
	const detail = stderr
		.replace(/[\u0000-\u001F\u007F]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 512);
	return `${command} 退出码为 ${String(code)}${detail.length === 0 ? "" : `: ${detail}`}`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
