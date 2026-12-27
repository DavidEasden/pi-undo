import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createEditTool, createWriteTool, type EditToolInput, type ToolCallEvent, type ToolResultEvent, type WriteToolInput } from "@earendil-works/pi-coding-agent";

import { follows, planBashWrite, type BashLaunch, type BashProof, type BashSample } from "./bash-handoff.ts";
import { prepareBashOutputs, verifyBashOutput, type BashOutput } from "./bash-outputs.ts";
import { canonicalJson, checksum, standaloneRootChanges } from "./encoding.ts";
import type { HomeWorkspace } from "./external-directory.ts";
import { readWorkspaceLeaf, safeFilePath } from "./filesystem-workspace.ts";
import { MAX_MANUAL_PATHS, type ManifestId, type PathVersion, type SnapshotManifest } from "./model.ts";
import { filePermissions, logicalPath } from "./platform-fs.ts";
import { assertNoSymlinkEscape, sortedPathOverlaps } from "./path-safety.ts";
import { fileIdentity, fileStamp } from "./manual-checkpoint.ts";
import { localWorktree, type RootDiscovery, type SiblingCheckout } from "./root-discovery.ts";
import { SiblingWrites, type SiblingHistory, type SiblingMerge, type SiblingWindow } from "./sibling-worktree.ts";
import { FRAGMENT_BYTES } from "./text-fragments.ts";
import { changesNeedFullCapture } from "./settlement-scope.ts";
import { WriteProofError } from "./write-proof-error.ts";
import { allCompleted, configuredTimeout, isUnconfirmedExit, operationFailure, rethrowOperationFailure, withCaptureRetry, type CaptureStats } from "./operation-context.ts";
import { DEFAULT_TOOL_WAIT_MS, WorkspaceLockError } from "./workspace-lock.ts";
import type { ToolFence, ToolScope, WorkspaceOwnership } from "./workspace-ownership.ts";

export interface FileImage { readonly bytes: Buffer; readonly mode: number }
export interface ToolWrite { readonly before: FileImage | null; readonly after: FileImage; readonly append?: true; readonly stamp?: string }
export interface MergeReceipt { readonly base: string; readonly stamp: string }
export interface OpaqueWitness {
	readonly before: ManifestId;
	readonly after: ManifestId;
	readonly head: string;
	readonly interrupted: boolean;
	readonly preceding?: string;
	readonly merge?: MergeReceipt;
	readonly stamp?: string;
	readonly confirmedStamp?: string;
	readonly tail?: ToolWrite;
}
export interface RunWrites {
	readonly captureStats?: CaptureStats;
	/** 只记工具栅栏内观察到的不明差异；null 表示无法安全保留补记候选。 */
	witnesses?: Map<string, OpaqueWitness> | null;
	/** 栅栏内曾增删的独立子根（排序）。整轮不认领与其重叠的路径，但仍使已有版本头失效。 */
	manualExcludedRoots?: readonly string[];
	incompleteWitnesses?: boolean;
	unverified?: Set<string>;
	/** 取证缺口不等于版本发布失败。仅可沿用独立回执，不能跨窗口重采缺失的快照。 */
	captureFailure?: WriteProofError;
	uncaptured?: number;
	/** 即使轮前、轮后快照都不是本次写入版本，也需单独物化已核验的交接。 */
	handoffs?: Map<string, ToolWrite>;
	readonly files: Map<string, ToolWrite>;
	readonly versions: Map<string, PathVersion>;
	/** 多目录批次已取完现场证据；刷盘和释放跨窗口栅栏都完成后才可发布检查点。 */
	versionsReady?: Promise<void>;
	opaque: boolean;
	workspaceReview?: boolean;
	/** 所有不透明写入均来自显式信任的子代理调度器；仅在独占工作区观察窗口内置位。 */
	trustedObservedDelegation?: boolean;
	aliasedWrite?: boolean;
	failure?: WriteProofError;
}
/** 缺回执可以由用户认领；其他失败必须优先，不能借较早的归属告警绕过。 */
function fail(run: RunWrites, error: WriteProofError): void {
	if (!run.failure || run.failure.code === "unattributed_paths") run.failure = error;
}
function excludeUnstableRoots(run: RunWrites, changes: readonly string[] | undefined): void {
	if (run.witnesses === null || changes?.length === 0) return;
	if (!changes) { run.witnesses = null; return; }
	const roots = [...new Set([...(run.manualExcludedRoots ?? []), ...changes])].sort();
	if (roots.length > MAX_MANUAL_PATHS) { run.witnesses = null; return; }
	run.manualExcludedRoots = roots;
	if (run.witnesses) for (const path of run.witnesses.keys()) if (sortedPathOverlaps(roots, path)) run.witnesses.delete(path);
}

function manualCandidates(run: RunWrites, unknown: ReadonlySet<string>): Set<string> | undefined {
	if (run.witnesses === null) return;
	const excluded = run.manualExcludedRoots ?? [], candidates = new Set<string>();
	for (const path of unknown) {
		if (run.unverified?.has(path) || sortedPathOverlaps(excluded, path)) continue;
		candidates.add(path);
	}
	return candidates;
}

interface BashImage { before: FileImage | null; bytes: Buffer; append: boolean; launch?: BashLaunch }
interface Call {
	scopedInput?: string;
	readonly run: RunWrites; lease?: ToolFence; unproven?: boolean; optimistic?: boolean; input?: string; path?: string; binding?: string; aliased?: boolean; before?: FileImage | null; expected?: Buffer;
	sibling?: SiblingWrites; stamp?: string; beforeStamp?: string; window?: SiblingWindow; outputs?: BashOutput[]; launched?: boolean; bashCollected?: boolean;
}
const BYTE_LIMIT = 128 * 1024 * 1024;

export function sameImage(a: FileImage | null, b: FileImage | null): boolean {
	return a === null || b === null ? a === b : a.mode === b.mode && a.bytes.equals(b.bytes);
}

/** 只采用本地工具的可核验回执，不把监视器的路径事件当作写入者。 */
export class SessionFileWrites {
	private run?: RunWrites;
	private readonly calls = new Map<string, Call>();
	private readonly nested = new Map<string, Call>();
	private fence?: Promise<ToolFence>;
	private failedBatch?: { id: string; reason: string };
	private readonly queuedTargets = new Map<string, Promise<string[] | undefined>>();
	private batch: { path: string; before: FileImage | null; after: FileImage; run: RunWrites }[] = [];
	private readonly draining = new Set<Promise<void>>();
	private opaqueRuns = new Map<RunWrites, { workspaceWide: boolean; observedDelegation: boolean }>();
	private opaqueBefore?: Promise<SnapshotManifest>;
	private unknownPaths = new Set<string>();
	private bashReceipts: Map<string, { before: string; after: string } | null> | null = new Map();
	private bashWrites = new Map<string, BashImage>();
	private mergeShell?: { id: string; input: string; succeeded?: boolean; source?: SiblingMerge };
	private sibling?: SiblingWrites;
	private resumeSibling?: Promise<void>;
	private siblingProbe?: { root: string; lookup: Promise<SiblingCheckout | undefined> };
	private runSiblingRoots?: Promise<ReadonlySet<string> | undefined>;
	private retained = 0;
	private readonly limitedPaths = new Set<string>();
	private enabled = false;

	constructor(private readonly ownership: WorkspaceOwnership, private readonly storage: { backend: "files" | "git"; exactModes: boolean; home?: HomeWorkspace },
		private readonly snapshot: (paths?: readonly string[]) => Promise<SnapshotManifest>,
		private readonly changed: (a: SnapshotManifest, b: SnapshotManifest) => Promise<readonly string[]>,
		private readonly compareGap: (a: ManifestId, b: ManifestId, paths: readonly string[], excludedRoots: readonly string[]) => Promise<readonly string[]>,
		private readonly beforeFileTool?: (signal?: AbortSignal, paths?: readonly string[]) => Promise<void>,
		private readonly verifyMerge?: (run: RunWrites, before: SnapshotManifest, after: SnapshotManifest,
			unknown: ReadonlySet<string>, sibling?: SiblingMerge) => Promise<ReadonlyMap<string, MergeReceipt> | undefined>,
		private readonly siblingDiscovery?: RootDiscovery,
		private readonly siblingHistory?: SiblingHistory,
		private readonly excludedWorktrees?: (snapshot: SnapshotManifest) => readonly string[],
		private readonly saveProgress?: (run: RunWrites, paths: readonly string[]) => Promise<void>) {}

	async saveSibling(checkpoint: string) {
		if (this.siblingHistory && this.sibling) await this.sibling.save(this.siblingHistory, checkpoint);
	}

	private acceptSource(info: SiblingCheckout) {
		return process.env.PI_UNDO_FULL_CAPTURE !== "1" || dirname(info.root) === dirname(this.ownership.workspace);
	}

	private localWorktreePath(absolute: string) {
		const root = this.sibling?.binding.root;
		if (!root || !localWorktree(this.ownership.workspace, root)) return;
		const path = relative(root, absolute).split(sep).join("/");
		if (path && path !== ".." && !path.startsWith("../") && !isAbsolute(path)) return safeFilePath(root, path);
	}

	private async siblingTarget(absolute: string, run: RunWrites) {
		const discovery = this.siblingDiscovery, cwd = this.ownership.workspace;
		if (!discovery || this.run !== run) return;
		const parts = relative(dirname(cwd), absolute).split(sep);
		if (parts.length < 2 || !parts[0] || parts[0] === ".." || isAbsolute(parts[0])) return;
		const root = join(dirname(cwd), parts[0]);
		const path = safeFilePath(root, parts.slice(1).join("/"));
		if (this.sibling && this.sibling.binding.root !== root) return;
		if (this.siblingProbe?.root !== root) this.siblingProbe = { root, lookup: discovery.siblingCheckout(cwd, root) };
		const [binding, roots] = await Promise.all([this.siblingProbe.lookup, this.runSiblingRoots]);
		if (!binding) return;
		const createdInRun = roots !== undefined && !roots.has(root) && binding.mainHead === binding.sourceHead;
		const sibling = this.sibling ??= new SiblingWrites(binding, cwd, discovery, this.ownership.versions.forWorkspace(root), createdInRun);
		if (sibling.binding.key !== binding.key) { sibling.invalid = true; return; }
		return { sibling, path };
	}

	/** 只信任宿主已核对的整批内置工具参数，不能用命令片段推断范围，也不缩小写入栅栏。 */
	private async capturePaths(event: ToolCallEvent, builtin: boolean, scope?: ToolScope, batchId?: string) {
		if (!builtin || !scope || (!this.storage.home && process.env.PI_UNDO_FULL_CAPTURE === "1")) return;
		const requested = "workspacePaths" in scope
			? event.toolName === "bash" && !event.parentToolCallId && !scope.workspacePaths.length ? scope.captureTargets : undefined
			: scope;
		if (!requested?.length || requested.length > 512 || requested.some((p) => p.includes("//"))) return;
		const paths = requested.map((p) => p.replace(/^(?:\.\/)+/, ""));
		// 同一消息并发预检时仅合并尚未开始的整批核验。开始读现场前摘队，绝不复用先前的检查结果。
		const inspect = () => this.ownership.localTargets(paths, this.ownership.workspace, true);
		const key = batchId && paths.length > 1 && !event.parentToolCallId ? JSON.stringify([batchId, paths]) : undefined;
		let pending = key && this.queuedTargets.get(key);
		if (key && !pending) {
			pending = new Promise<void>(done => setImmediate(done)).then(() => {
				this.queuedTargets.delete(key);
				return inspect();
			});
			this.queuedTargets.set(key, pending);
		}
		const local = await (pending || inspect());
		if (!local || changesNeedFullCapture(local) ||
			local.some(p => this.localWorktreePath(join(this.ownership.workspace, p)))) return;
		const targets = new Set(local);
		if (process.platform === "darwin" && this.storage.backend === "git") {
			for (const path of local) targets.add(path.normalize("NFC"));
		}
		if (this.storage.home) {
			if (this.storage.home.overlaps([...targets])) return;
			// controller 在并集合计超限时会退回整树；此处只放弃超限的批次。
			if (new Set([...this.limitedPaths, ...targets]).size > 512) return;
			for (const path of targets) this.limitedPaths.add(path);
		}
		return [...targets].sort();
	}

	private async observeOpaque(run: RunWrites, workspaceWide = false, signal?: AbortSignal, observedDelegation = false,
		paths?: readonly string[]) {
		const previous = this.opaqueRuns.get(run);
		this.opaqueRuns.set(run, {
			workspaceWide: workspaceWide && previous?.workspaceWide !== false,
			observedDelegation: observedDelegation && (previous?.observedDelegation ?? true),
		});
		// 同批工具共用一次预检。失败不阻止工具执行，但保留原始拒绝，结算时不能用新现场补采 before。
		this.opaqueBefore ??= withCaptureRetry(() => this.snapshot(paths), { signal, phase: "before", stats: run.captureStats });
		await this.opaqueBefore.catch(() => {});
	}

	enable(): void { this.enabled = true; }
	begin(captureStats?: CaptureStats): void {
		if (!this.enabled) return;
		this.failedBatch = undefined;
		this.limitedPaths.clear();
		this.run = { files: new Map(), versions: new Map(), opaque: false, captureStats };
		this.sibling = undefined;
		this.siblingProbe = undefined;
		const run = this.run;
		this.resumeSibling = this.siblingDiscovery && this.siblingHistory
			? SiblingWrites.resume(this.siblingHistory, this.ownership.workspace, this.siblingDiscovery, this.ownership.versions)
				.then((source) => {
					if (source && this.run === run && this.acceptSource(source.binding)) this.sibling = source;
				}).catch(() => {})
			: undefined;
		this.runSiblingRoots = this.siblingDiscovery?.siblingPathsAtStart(this.ownership.workspace).catch(() => undefined);
		this.retained = 0;
	}

	private async observe(path: string, call: Call, retained = this.retained, result = false): Promise<FileImage | null> {
		const cwd = call.sibling?.binding.root ?? this.ownership.workspace;
		const leaf = await withCaptureRetry(async () => {
			try { return await readWorkspaceLeaf(cwd, path, false, BYTE_LIMIT - retained); }
			catch (error) {
				// 新文件的写前缺失是有效观察，不能记为采集失败。
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				await assertNoSymlinkEscape(cwd, path);
				return undefined;
			}
		}, { phase: "verify", stats: call.run.captureStats });
		if (leaf === undefined) return null;
		if (call.sibling || call.optimistic || (result && leaf.stat.nlink === 1n)) {
			call.stamp = await withCaptureRetry(() => fileStamp(cwd, path, true, leaf.stat), { phase: "verify", stats: call.run.captureStats });
			if (!call.stamp) throw new WriteProofError("file_replaced", [path]);
		}
		const binding = `${leaf.stat.dev}:${leaf.stat.ino}:${leaf.stat.birthtimeNs}`;
		if (call.binding !== undefined && call.binding !== binding) throw new WriteProofError("file_replaced", [path]);
		call.binding = binding;
		if (leaf.stat.nlink !== 1n) call.aliased = true;
		const bits = Number(leaf.stat.mode & 0o7777n);
		if ((bits & 0o7000) !== 0) throw new Error("不支持特殊权限位");
		return { bytes: leaf.bytes, mode: 0o100000 | filePermissions(bits, this.storage.exactModes) };
	}

	/** macOS 上文件枚举保留卷内拼写，Git 通常组合为 NFC；只有确认指向同一普通文件才能换用快照拼写。 */
	private async editPath(cwd: string, path: string) {
		if (process.platform !== "darwin" || path.normalize("NFC") === path.normalize("NFD")) return path;
		await assertNoSymlinkEscape(cwd, path);
		const absolute = join(cwd, path);
		const entry = await realpath(absolute);
		const candidate = this.storage.backend === "files" ? relative(cwd, entry) : path.normalize("NFC");
		if (candidate === path || candidate.normalize("NFC") !== path.normalize("NFC") || !(await lstat(absolute)).isFile()) return path;
		return await realpath(join(cwd, candidate)).catch(() => undefined) === entry ? safeFilePath(cwd, candidate) : path;
	}

	private async predict(event: ToolCallEvent, call: Call) {
		await this.ownership.checkIdentity();
		call.input = checksum(canonicalJson(event.input));
		const cwd = this.ownership.workspace;
		const read = async (absolute: string) => {
			const path = relative(cwd, absolute).split(sep).join("/");
			const local = this.localWorktreePath(absolute);
			if (local) {
				const source = this.sibling!, root = source.binding.root;
				// 同一轮也可能先移除工作树，再在原位置创建普通目录。不能按旧路径继续记入来源。
				if (this.siblingProbe?.root !== root) this.siblingProbe = { root, lookup: this.siblingDiscovery!.siblingCheckout(cwd, root) };
				if ((await this.siblingProbe.lookup)?.key !== source.binding.key) {
					source.invalid = true;
					call.path = safeFilePath(cwd, path);
				} else { call.sibling = source; call.path = local; }
			} else if (!path || isAbsolute(path) || path === ".." || path.startsWith("../")) {
				const target = await this.siblingTarget(absolute, call.run);
				if (!target) throw new Error("目标在工作区外");
				call.sibling = target.sibling; call.path = target.path;
			} else {
				call.path = safeFilePath(cwd, path);
				if (event.toolName === "edit") call.path = await this.editPath(cwd, call.path);
			}
			call.before = await this.observe(call.path, call);
			call.beforeStamp = call.stamp;
		};
		const write = async (absolute: string, content: string) => {
			if (call.before === undefined) await read(absolute);
			if (Buffer.byteLength(content) + (call.before?.bytes.length ?? 0) + this.retained > BYTE_LIMIT) throw new Error("写入凭据超出预算");
			call.expected = Buffer.from(content);
		};
		// 在内存中使用同版内置工具解析路径和 edit 内容（含 BOM、CRLF、批量替换）；不写真实文件。
		if (event.toolName === "write" && typeof event.input.path === "string" && typeof event.input.content === "string" &&
			/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(event.input.path) && !event.input.path.split("/").some((part) => part === ".." || part === ".")) {
			await write(join(cwd, event.input.path), event.input.content);
		} else if (event.toolName === "write") {
			await createWriteTool(cwd, { operations: { mkdir: async () => {}, writeFile: write } })
				.execute(event.toolCallId, event.input as WriteToolInput);
		} else {
			// 与本地 SDK 一样，只在目录项确实缺失时尝试下一种拼写；悬空链接也要停止。
			await createEditTool(cwd, { operations: { access: async (absolute) => { await lstat(absolute); }, writeFile: write,
				readFile: async (absolute) => { await read(absolute); if (!call.before) throw new Error("编辑文件缺失"); return call.before.bytes; },
			} }).execute(event.toolCallId, event.input as EditToolInput);
		}
	}

	/** 只预演已核验的单目标。读取、edit 匹配和差异计算期间不阻塞其他窗口落盘。 */
	private async preview(event: ToolCallEvent, run: RunWrites, path: string) {
		const [local] = await this.ownership.localTargets([path]) ?? [];
		if (!local || this.localWorktreePath(join(this.ownership.workspace, local))) return;
		const head = await this.ownership.versions.head(local);
		const candidate: Call = { run, optimistic: true };
		await this.predict(event, candidate);
		if (candidate.path !== local || !candidate.expected || candidate.aliased || candidate.sibling) return;
		const stamp = candidate.beforeStamp ?? (candidate.before === null ? await fileStamp(this.ownership.workspace, local, false) : undefined);
		if (stamp) return { candidate, stamp, head, path: local };
	}

	async before(event: ToolCallEvent, builtin: boolean, signal?: AbortSignal,
		onWait?: (pid: number, detail?: string) => void, scope?: ToolScope, batchId?: string,
		exclusiveObservation = false, observedDelegation = false): Promise<{ block: true; reason: string } | undefined> {
		if (!this.enabled) return;
		// Pi 逐项预检。一次争用失败后，同一条助手消息的其余写入不能各自再排一轮队。
		if (batchId && this.failedBatch?.id === batchId) return { block: true, reason: this.failedBatch.reason };
		// 不能先取工具栅栏再等输入快照的工作区锁：恢复事务使用相反的取锁顺序。
		await this.resumeSibling;
		const paths = await this.capturePaths(event, builtin, scope, batchId);
		const skipCapture = !!this.storage.home && !paths;
		if (!skipCapture) await this.beforeFileTool?.(signal, paths);
		if (signal?.aborted) return { block: true, reason: "pi-undo：本次工具调用已取消" };
		const run = this.run ?? { files: new Map(), versions: new Map(), opaque: false } as RunWrites;
		if (this.calls.has(event.toolCallId) || this.nested.has(event.toolCallId)) {
			fail(run, new WriteProofError("duplicate_tool_call"));
			return { block: true, reason: "pi-undo：重复的工具调用标识" };
		}
		const call: Call = { run };
		if (paths && event.toolName === "bash") call.scopedInput = checksum(canonicalJson(event.input));
		// 外层未知扩展有自己的栅栏，子调用须复用。独立沙箱则按每次真实调用登记，
		// 不持有 A 等待 B，也不要求后来加入的目标包含在第一个调用的范围中。
		let independent = !!event.parentToolCallId && !this.calls.has(event.parentToolCallId) &&
			builtin && Array.isArray(scope) && scope.length > 0 && (event.toolName === "write" || event.toolName === "edit");
		let checkout: string | undefined;
		if (independent && Array.isArray(scope)) {
			const candidates = scope.map((path: string) => path.startsWith("./") ? resolve(this.ownership.workspace, path) : path);
			scope = candidates;
			if (!await this.ownership.localTargets(candidates)) {
				const target = candidates.length === 1 && await this.siblingTarget(resolve(this.ownership.workspace, candidates[0]), run).catch(() => undefined);
				if (target) {
					checkout = target.sibling.binding.root;
					scope = [target.path];
				} else independent = false;
			}
		}
		const pending = independent ? this.nested : this.calls;
		pending.set(event.toolCallId, call);
		const preview = !skipCapture && !checkout && !this.fence && Array.isArray(scope) && scope.length === 1 && builtin &&
			(event.toolName === "write" || event.toolName === "edit") && scope[0] === event.input.path
			? await this.preview(event, run, scope[0]).catch(() => undefined) : undefined;
		let held: ToolFence;
		try {
			// Pi 并行批次先发出全部 tool_call 才执行工具；同一批共用一把锁，不能逐调用等自己的锁。
			const startedAt = Date.now(), deadlineMs = startedAt + configuredTimeout("PI_UNDO_TOOL_WAIT_MS", DEFAULT_TOOL_WAIT_MS);
			const tool = /^[\p{L}\p{N}_.:-]{1,96}$/u.test(event.toolName) ? event.toolName : "tool";
			if (scope && "workspacePaths" in scope && this.sibling) scope = { ...scope, sibling: this.sibling.binding.root };
			const acquire = () => this.ownership.acquireToolFence({
				signal: signal ?? new AbortController().signal, onWait, deadlineMs, startedAt, tool, custom: !builtin, label: "工具写入锁",
			}, scope, checkout, exclusiveObservation);
			held = independent ? call.lease = await acquire() : await (this.fence ??= acquire());
			if (held.localPaths || held.workspaceWide) {
				const path = "path" in event.input ? event.input.path : undefined;
				const root = checkout ?? this.ownership.workspace;
				// codemode 可在执行中并发追加调用。未知工具或越界写入不能借用已取得的较小范围。
				const covered = held.workspaceWide
					? (observedDelegation && exclusiveObservation) || (builtin && (event.toolName === "bash" || (!held.finishObservation && (event.toolName === "write" || event.toolName === "edit") &&
						typeof path === "string" && await this.ownership.localTargets([path]) !== undefined)))
					: Array.isArray(scope) && typeof path === "string" && scope.every((p: string) =>
						held.localPaths!.includes(logicalPath(relative(root, resolve(root, p)))));
				if (!covered) {
					await this.releaseCall(event.toolCallId);
					return { block: true, reason: "pi-undo：批次的实际目标与预检范围不符，未执行工具。" };
				}
			}
		} catch (error) {
			pending.delete(event.toolCallId);
			await call.lease?.release();
			if (!independent && this.calls.size === 0) this.fence = undefined;
			if (signal?.aborted) return { block: true, reason: "pi-undo：本次工具调用已取消" };
			const reason = error instanceof WorkspaceLockError
				? error.code === "lock_timeout"
					? `pi-undo：等待写入锁超时（${error.message}），本批未执行的写入已取消。请检查持锁窗口或嵌套调用，不要手动删锁。`
					: `pi-undo：lock_compromised（${error.message}），无法安全执行本批写入。`
				: "pi-undo：无法安全取得写入锁，本次工具未执行。请检查锁记录、等待时限及 Pi 配置目录权限。";
			if (batchId) this.failedBatch = { id: batchId, reason };
			return { block: true, reason };
		}
		if (signal?.aborted) {
			await this.releaseCall(event.toolCallId);
			return { block: true, reason: "pi-undo：本次工具调用已取消" };
		}
		// 仍持有原工具栅栏直至 result/end；不预读目标，也不让未知写入扩大已取得的快照范围。
		if (skipCapture) {
			run.uncaptured = (run.uncaptured ?? 0) + 1;
			return;
		}
		// 快进候选仍要求单独执行的内置 Bash；合并路径由 Git 提交和文件回执证明。
		if (builtin && event.toolName === "bash" && this.calls.size === 1) {
			this.mergeShell = { id: event.toolCallId, input: checksum(canonicalJson(event.input)) };
			if (/\bworktree\s+add\b/.test(String(event.input.command))) await this.runSiblingRoots;
			if (this.sibling) {
				try { call.window = await this.sibling.window(); } catch {
					await this.releaseCall(event.toolCallId);
					return { block: true, reason: "pi-undo：工作树核验被中断，本次工具未执行。" };
				}
			}
		} else if (!independent) this.mergeShell = undefined;
		if (!builtin || (event.toolName !== "write" && event.toolName !== "edit")) {
			await this.observeOpaque(run, held.workspaceWide || exclusiveObservation, signal,
				observedDelegation && exclusiveObservation, paths);
			if (process.env.PI_UNDO_BASH_REVIEW !== "1" && builtin && held.workspaceWide && event.toolName === "bash") {
				call.input = checksum(canonicalJson(event.input));
				call.outputs = await prepareBashOutputs(this.ownership.workspace, event.input.command);
			} else this.bashReceipts = null;
			return;
		}
		if (preview) {
			const current = held.localPaths?.includes(preview.path) && await allCompleted([
				fileStamp(this.ownership.workspace, preview.path, undefined), this.ownership.versions.head(preview.path),
			] as const).catch(() => undefined);
			if (current && current[0] === preview.stamp && current[1] === preview.head &&
				preview.candidate.input === checksum(canonicalJson(event.input))) {
				Object.assign(call, preview.candidate, { optimistic: false });
			} else if (!current || event.toolName === "write") {
				// 全文覆盖无法合并过期输入，不能让迟到的写入抹掉刚刚提交的版本。
				await this.releaseCall(event.toolCallId);
				return { block: true, reason: "pi-undo：准备写入期间文件版本已变化，未覆盖新内容。请重新读取后重试。" };
			}
		}
		try {
			// edit 允许在最新版本上重新匹配；片段已变化或不唯一时仍由同版 SDK 拒绝。
			if (!call.expected) await this.predict(event, call);
			if ([...pending.values()].some((other) => other !== call && other.sibling === call.sibling && other.path === call.path)) {
				if (call.sibling) call.sibling.invalid = true;
				else fail(run, new WriteProofError("overlapping_writes", call.path ? [call.path] : []));
			}
			const bytes = (call.before?.bytes.length ?? 0) + (call.expected?.length ?? 0);
			if (call.sibling && this.retained + bytes > BYTE_LIMIT) throw new Error("写入凭据超出预算");
			this.retained += bytes;
		} catch {
			// 匹配失败发生在预演阶段。已读到原文件时先让 SDK 报错，等实际回执核对是否确实没写。
			if (call.sibling && event.toolName === "edit" && call.before && call.beforeStamp && !call.expected) return;
			if (call.sibling) call.sibling.invalid = true;
			if (independent) {
				// 未匹配的 edit 由 SDK 报原错误；连输入都无法核验时则不能无凭据执行。
				if (call.before !== undefined) return;
				await this.releaseCall(event.toolCallId);
				return { block: true, reason: "pi-undo：无法核验嵌套写入目标，未执行工具。" };
			}
			this.bashReceipts = null;
			await this.observeOpaque(run, false, signal, false, paths);
		}
	}

	/** Pi 完成全部预检后才真正启动 Bash。此时重新读文件，避免把等待预检期间别人的版本当成本轮输入。 */
	async launchBash(id: string, input: unknown) {
		const call = this.calls.get(id);
		if (call?.scopedInput && call.scopedInput !== checksum(canonicalJson(input))) {
			throw new Error("pi-undo：Bash 参数在范围取证后发生变化，未执行命令");
		}
		if (!call?.outputs || !this.bashReceipts || call.input !== checksum(canonicalJson(input))) return;
		const held = await this.fence;
		if (!held) return;
		// SDK 的启动回调也覆盖混合批次和旁置工作树；跨窗口交接只是可选的额外凭据。
		if (this.calls.size !== 1) { call.launched = true; return; }
		for (let attempt = 0; attempt < 2; attempt++) {
			// 如果两边恰好一起启动，给首次重定向一次采样间隔；期间不持任何发布锁。
			if (attempt) { this.bashWrites.clear(); await delay(25); }
			const publication = held.launchBash ? await this.ownership.acquirePublication() : undefined;
			try {
				const launches: BashLaunch[] = [];
				let budget = BYTE_LIMIT - this.retained;
				for (const [i, output] of call.outputs.entries()) {
					if (!output.redirect || !output.bytes) continue;
					const { path } = output;
					const candidate: Call = { run: call.run, optimistic: true };
					if (budget < output.bytes.length) continue;
					const before = await this.observe(path, candidate, BYTE_LIMIT - Math.min(FRAGMENT_BYTES, budget - output.bytes.length)).catch(() => undefined);
					if (before === undefined || candidate.aliased) continue;
					const stamp = candidate.stamp ?? await fileStamp(this.ownership.workspace, path, false);
					if (!stamp) continue;
					const bytes = output.append ? Buffer.concat([before?.bytes ?? Buffer.alloc(0), output.append]) : output.bytes;
					budget -= bytes.length + (before?.bytes.length ?? 0);
					if (budget < 0) break;
					const { head, continuous } = await this.ownership.versions.readHead(path, stamp);
					const launch = { ...planBashWrite(path, stamp, before, bytes, continuous ? head : undefined, output.append), head: head ?? null };
					launches.push(launch);
					call.outputs[i] = { ...output, before: stamp, bytes };
					this.bashWrites.set(path, { before, bytes, append: !!output.append, launch });
				}
				if (!held.launchBash || await held.launchBash(launches, attempt === 0)) break;
			} finally { await publication?.release(); }
		}
		call.launched = true;
	}

	async result(event: Pick<ToolResultEvent, "toolCallId" | "toolName" | "input" | "isError">): Promise<void> {
		const call = this.calls.get(event.toolCallId) ?? this.nested.get(event.toolCallId);
		if (call === undefined) return;
		try {
			const { path, before, run } = call;
			if (call.outputs && (event.toolName !== "bash" || call.input !== checksum(canonicalJson(event.input)))) this.bashReceipts = null;
			const shell = this.mergeShell;
			if (shell?.id === event.toolCallId) {
				shell.succeeded = !event.isError && shell.input === checksum(canonicalJson(event.input));
				if (shell.succeeded) {
					shell.source = await call.window?.finish();
					if (!this.sibling && this.siblingDiscovery && event.toolName === "bash" &&
						/\bworktree\s+add\b/.test(String(event.input.command))) {
						const roots = await this.runSiblingRoots;
						const info = roots && await this.siblingDiscovery.newSibling(this.ownership.workspace, roots).catch(() => undefined);
						if (info && this.acceptSource(info)) {
							this.sibling = new SiblingWrites(info, this.ownership.workspace, this.siblingDiscovery,
								this.ownership.versions.forWorkspace(info.root), dirname(info.root) === dirname(this.ownership.workspace));
							await this.sibling.observeOutputs().catch(() => { this.sibling!.invalid = true; });
						}
					}
				}
				// 无关的测试失败不能销毁整轮来源；下一个窗口仍逐项复查 HEAD、版本和文件戳。
			}
			await this.collectBash(call);
			if (path === undefined || before === undefined) return;
			// 逐文件恢复日志必须绑定工具实际读回的 inode，不能等结算时再签发文件戳。
			const live = await this.observe(path, call, 0, true);
			if (call.input !== checksum(canonicalJson(event.input))) throw new WriteProofError("input_changed", [path]);
			// 预演未生成写入内容时，除字节和权限外还要求编辑确实失败、文件戳完全未变。
			if (call.sibling && !call.expected && (!event.isError || event.toolName !== "edit" || !call.beforeStamp || call.stamp !== call.beforeStamp)) {
				throw new WriteProofError("receipt_mismatch", [path]);
			}
			if (sameImage(live, before)) {
				// 工具声称编辑成功却没有改动预演目标，不能把候选切换误报为纯对话。
				if (!event.isError && event.toolName === "edit" && before && call.expected && !call.expected.equals(before.bytes)) {
					throw new WriteProofError("receipt_mismatch", [path]);
				}
				return;
			}
			if (live === null || !call.expected?.equals(live.bytes) || (before !== null && live.mode !== before.mode)) throw new WriteProofError("receipt_mismatch", [path]);
			const after = { mode: live.mode, bytes: call.expected };
			if (call.sibling) {
				if (event.isError || call.aliased || !call.stamp) call.sibling.invalid = true;
				else await call.sibling.record(path, before, after, call.beforeStamp, call.stamp);
				return;
			}
			if (call.aliased) { run.aliasedWrite = true; throw new WriteProofError("hardlinked_file", [path]); }
			const previous = run.files.get(path), witness = run.witnesses?.get(path);
			if (witness) {
				// 脚本之后继续编辑：保留脚本两端的观察，首尾在结算时分别衔接。未经确认不授予恢复权。
				const expected = witness.tail?.stamp ?? witness.stamp;
				if (witness.interrupted || !call.stamp || !expected ||
					(before ? fileIdentity(expected) !== fileIdentity(call.stamp) : !expected.endsWith("/absent")) ||
					(witness.tail && !sameImage(witness.tail.after, before)) ||
					await this.ownership.versions.head(path) !== witness.head) throw new WriteProofError("interleaved_writes", [path]);
				run.witnesses!.set(path, { ...witness, merge: undefined, confirmedStamp: undefined,
					tail: { before: witness.tail ? witness.tail.before : before, after, stamp: call.stamp } });
				return;
			}
			if (previous && !sameImage(previous.after, before)) throw new WriteProofError("interleaved_writes", [path]);
			run.files.set(path, { before: previous ? previous.before : before, after, stamp: call.stamp });
			if (call.lease) await this.recordDistinctPaths([{ path, run, before, after }]);
			else this.batch.push({ path, run, before, after });
		} catch (error) {
			this.missingProof(call, error instanceof WriteProofError ? error : new WriteProofError("file_observation_failed", call.path ? [call.path] : []));
		} finally { await this.releaseCall(event.toolCallId); }
	}

	// 超时、取消、非零退出均可能已完成部分写入。只有实际启动并逐项核验的输出才能加入版本链。
	private async collectBash(call: Call) {
		if (call.bashCollected || !call.launched || !call.outputs || !this.bashReceipts) return;
		call.bashCollected = true;
		for (const output of call.outputs) {
			const after = await verifyBashOutput(this.ownership.workspace, output);
			if (!this.bashReceipts) break;
			this.bashReceipts.set(output.path, !after || this.bashReceipts.has(output.path) ? null : { before: output.before, after });
		}
	}

	async end(id: string): Promise<void> {
		const call = this.calls.get(id) ?? this.nested.get(id);
		if (!call) return;
		try {
			await this.collectBash(call);
			// 后续扩展拦截或 Pi 在执行前取消可能只有 end、没有 result。不能把未确认的落盘当成没执行。
			if ((call.sibling && !call.expected) ||
				(call.path && call.before !== undefined && !sameImage(call.before, await this.observe(call.path, call, 0)))) {
				throw new Error("工具缺少结果回执");
			}
		} catch {
			this.missingProof(call, new WriteProofError("missing_tool_result", call.path ? [call.path] : []));
		} finally { await this.releaseCall(id); }
	}

	private missingProof(call: Call, error: WriteProofError) {
		if (call.sibling) { call.sibling.invalid = true; return; }
		if (call.path && !call.aliased && error.code !== "input_changed") {
			(call.run.unverified ??= new Set()).add(call.path);
		} else fail(call.run, error);
		if (call.lease) call.unproven = true;
		else if (call.path) this.unknownPaths.add(call.path);
	}

	private async releaseCall(id: string): Promise<void> {
		const nested = this.nested.get(id);
		if (nested) {
			this.nested.delete(id);
			if (!this.nested.size) this.siblingProbe = undefined;
			try {
				if (nested.unproven && nested.path) await this.ownership.versions.invalidate([nested.path]);
			} finally { await nested.lease?.release(); }
			return;
		}
		const window = this.calls.get(id)?.window;
		if (window) await window.close().catch(() => { if (this.mergeShell?.id === id) this.mergeShell = undefined; });
		if (!this.calls.delete(id) || this.calls.size !== 0) return;
		this.siblingProbe = undefined;
		const lease = this.fence;
		this.fence = undefined;
		const batch = this.batch, opaque = this.opaqueRuns, baseline = this.opaqueBefore, unknown = this.unknownPaths;
		const mergeShell = this.mergeShell; this.mergeShell = undefined;
		const bashWrites = this.bashWrites; this.bashWrites = new Map();
		const bashReceipts = this.bashReceipts; this.bashReceipts = new Map();

		this.batch = []; this.opaqueRuns = new Map(); this.opaqueBefore = undefined; this.unknownPaths = new Set();
		const run = this.run;
		if (run && run.failure === undefined && baseline === undefined && !unknown.size && !opaque.size &&
			batch.length > 1 && batch.every((b) => b.run === run) &&
			batch.some((b) => dirname(b.path) !== dirname(batch[0]!.path))) {
			// 只放行模型；下一批工具以及其他窗口仍须取得同一把栅栏，不能越过本批版本发布。
			const ready = this.recordBatch(batch).finally(async () => { await (await lease)?.release(); })
				.catch(() => { fail(run, new WriteProofError("version_record_failed")); });
			this.draining.add(ready);
			run.versionsReady = ready;
			void ready.then(() => this.draining.delete(ready));
			return;
		}
		try {
			const previousFailure = run?.failure;
			let fallback = false;
			let observation: { before: ManifestId; after: ManifestId } | undefined;
			let mergeReceipts: ReadonlyMap<string, MergeReceipt> | undefined;
			if (baseline !== undefined) {
				let stage: WriteProofError["snapshotStage"] = "before";
				try {
					const before = await baseline;
					stage = "after";
					const after = await withCaptureRetry(() => this.snapshot(before.scopePaths), { phase: "after", stats: run?.captureStats });
					stage = "compare";
					// 局部工具取证失败也不能使并行窗口的目标失效或进入本窗口的补记列表。
					const scope = (await lease)?.localPaths;
					const delta = (await withCaptureRetry(() => this.changed(before, after), { phase: "compare", stats: run?.captureStats }))
						.filter((p) => !scope || scope.includes(p));
					observation = { before: before.manifestId, after: after.manifestId };
					const explained = new Set(batch.map((b) => b.path));
					for (const path of delta) if (!explained.has(path) && !batch.some((b) => b.path.startsWith(path + "/"))) unknown.add(path);
					const rootChanges = standaloneRootChanges(before, after);
					const left = this.excludedWorktrees?.(before) ?? [], right = this.excludedWorktrees?.(after) ?? [];
					const boundaryChanged = left.length !== right.length || left.some((path, i) => path !== right[i]);
					for (const [run, observation] of opaque) {
						run.trustedObservedDelegation = observation.observedDelegation;
						// 同一轮可能先创建工作树，再用另一个工具修改；只沿用本轮栅栏内确认的独立根。
						excludeUnstableRoots(run, rootChanges && [...rootChanges, ...left, ...right]);
						const unexplained = run.witnesses === null ? [...unknown]
							: [...unknown].filter((path) => !sortedPathOverlaps(run.manualExcludedRoots ?? [], path));
						if (unexplained.length) {
							// 只按确有未解释差异的批次决定结算范围。无变化的外部调用不能让后续 Bash 重新等待全局锁。
							run.workspaceReview = observation.workspaceWide && run.workspaceReview !== false;
							// 主根投影不再体现临时检出的增删。不能让同一命令夹带的未归属主目录写入借此获得确认。
							if (boundaryChanged && !mergeShell?.source) fail(run, new WriteProofError("topology_changed"));
							else run.failure ??= new WriteProofError("unattributed_paths", unexplained);
						} else if (delta.length) run.opaque = true;
					}
					if (mergeShell?.succeeded && run && opaque.has(run) && (run.manualExcludedRoots?.length || mergeShell.source) &&
						run.witnesses !== null && unknown.size && run.failure?.code === "unattributed_paths") {
						stage = "merge";
						mergeReceipts = await this.verifyMerge?.(run, before, after, unknown, mergeShell.source);
						if (boundaryChanged && !mergeReceipts?.size) fail(run, new WriteProofError("topology_changed"));
					}
				} catch (cause) {
					const failure = new WriteProofError("opaque_capture_failed", [], { stage, cause });
					for (const current of opaque.keys()) {
						if (isUnconfirmedExit(cause) || operationFailure(cause) || cause instanceof WorkspaceLockError) {
							fail(current, failure);
							continue;
						}
						fallback = true;
						current.captureFailure ??= failure;
						if (!observation) {
							// 保留启动前读数和真实结束回执，仍须经过并发分区、文件戳和版本头核验。
							for (const path of bashWrites.keys()) unknown.add(path);
							current.uncaptured = (current.uncaptured ?? 0) + 1;
						}
					}
				}
			}
			if (unknown.size || bashWrites.size) {
				// 即使两次写入的净差异为零，后继仍应记录它实际覆盖的前驱版本。
				const shared = (await lease)?.finishObservation;
				const ambiguous = new Set<string>();
				const owner = run && opaque.has(run) && run.failure?.code === "unattributed_paths" ? run : undefined;
				const publication = shared ? await this.ownership.acquirePublication() : undefined;
				let heads, candidates;
				try {
					const verified = new Map<string, BashSample>();
					if (run && bashReceipts) for (const [path, write] of bashWrites) {
						const receipt = bashReceipts.get(path);
						if (!receipt && !write.append) continue;
						const check: Call = { run, optimistic: true };
						const maxBytes = write.bytes.length + (write.append ? FRAGMENT_BYTES : 0);
						const live = await this.observe(path, check, BYTE_LIMIT - maxBytes).catch(() => undefined);
						if (!live || !check.stamp) continue;
						if (live.bytes.equals(write.bytes) && check.stamp === receipt?.after) verified.set(path, { stamp: check.stamp, mode: live.mode });
						else if (write.append && live.bytes.length > write.bytes.length) {
							verified.set(path, { stamp: check.stamp, mode: live.mode, combinedBytes: live.bytes });
						}
					}
					const publish: BashLaunch[] = [];
					if (shared) await shared((partition, proofs) => {
						for (const path of unknown) {
							const role = partition(path);
							if (role === "foreign") unknown.delete(path);
							else if (role === "ambiguous") ambiguous.add(path);
						}
						for (const [path, proof] of proofs) {
							// 是否已经交接取决于实际文件版本，不取决于脚本最后的退出码。
							if (proof.handed) unknown.delete(path);
							const write = bashWrites.get(path);
							if (!write || !run || !bashReceipts || (!observation && !fallback) || !opaque.has(run)) continue;
							if (!proof.handed) publish.push(proof.publish ?? proof.launch);
							unknown.delete(path);
							const image = proof.combined ? { before: { mode: proof.mode, bytes: proof.combined.before },
								bytes: proof.combined.after, append: true } : write;
							this.retainBashWrite(run, image, proof, verified.get(path)?.stamp);
						}
					}, verified);
					// 没有同路径交接时也在本批结束即发布版本。后续 Edit/Write 读取的就是这条边的终点。
					if (run && (observation || fallback) && opaque.has(run)) for (const [path, sample] of verified) {
						const write = bashWrites.get(path), launch = write?.launch;
						if (!write || !launch || !unknown.has(path) || ambiguous.has(path) || sample.combinedBytes ||
							sortedPathOverlaps(run.manualExcludedRoots ?? [], path) || run.witnesses?.has(path) ||
							launch.before === launch.after || !follows(launch, sample.stamp, sample.mode)) continue;
						if (!this.retainBashWrite(run, write, { launch, mode: sample.mode, handed: false }, sample.stamp)) continue;
						publish.push(launch);
						unknown.delete(path);
					}
					await this.ownership.versions.publishBash(publish, verified);
					if (!observation && run?.uncaptured && bashWrites.size && !unknown.size &&
						publish.length === bashWrites.size && mergeShell?.succeeded && bashReceipts?.size === bashWrites.size) run.uncaptured--;
					if (!unknown.size && owner && !previousFailure) owner.failure = undefined;
					candidates = owner && observation ? manualCandidates(owner, unknown) : undefined;
					heads = await this.ownership.versions.invalidate([...unknown], candidates);
				} finally { await publication?.release(); }

				if (run && bashWrites.size) await this.saveProgress?.(run, [...bashWrites.keys()]).catch(() => {});
				if (candidates?.size && owner && observation) {
					const records = owner.witnesses ??= new Map<string, OpaqueWitness>();
					// 两批之间没有持栅栏。只比较首尾会吃掉另一窗口插入的版本；
					// 版本头可识别同字节复现，快照比较可识别未登记的外部手改。
					const interrupted = new Set<string>(), gaps = new Map<ManifestId, string[]>();
					for (const [path, head] of heads) {
						const previous = records.get(path);
						if (!previous) continue;
						if (previous.tail || previous.interrupted || previous.head !== head.previous) { interrupted.add(path); continue; }
						const group = gaps.get(previous.after) ?? []; group.push(path); gaps.set(previous.after, group);
					}
					for (const [id, paths] of gaps) {
						const conflicts = await withCaptureRetry(() => this.compareGap(id, observation!.before, paths, owner.manualExcludedRoots ?? []),
							{ phase: "compare", stats: owner.captureStats });
						for (const path of conflicts) interrupted.add(path);
					}
					// 父目录可能被整体删除，无法留下版本头；这时补记列表并不代表全部不明差异。
					if (heads.size !== candidates.size) owner.incompleteWitnesses = true;
					for (const [path, head] of heads) {
						const previous = records.get(path), receipt = !previous ? mergeReceipts?.get(path) : undefined;
						const output = bashReceipts?.get(path);
						const confirmedStamp = output && (!previous || previous.confirmedStamp === output.before) ? output.after : undefined;
						// 在工具栅栏内绑定候选。结算期间换入的同字节副本也不能被「全部」选中。
						const stamp = receipt?.stamp ?? output?.after ?? await fileStamp(this.ownership.workspace, path, undefined)
							.catch(error => { rethrowOperationFailure(error); return undefined; });
						records.set(path, { before: previous?.before ?? observation.before, after: observation.after, stamp, confirmedStamp,
							head: head.invalid, interrupted: ambiguous.has(path) || interrupted.has(path), preceding: previous ? previous.preceding : head.previous,
							...(receipt ? { merge: { stamp: receipt.stamp, base: head.previous?.startsWith(receipt.base + ":")
								? head.previous : receipt.base } } : {}) });
					}
				}
			}
			await this.recordBatch(batch);
		} catch (error) {
			for (const failed of [...opaque.keys(), ...batch.map((b) => b.run)]) fail(failed, new WriteProofError("version_record_failed"));
			throw error;
		} finally {
			try { await (await lease)?.release(); } catch (error) {
				if (run) fail(run, new WriteProofError("version_record_failed"));
				throw error;
			}
		}
	}

	private retainBashWrite(run: RunWrites, write: BashImage, proof: BashProof, stamp?: string) {
		const { path, before, after } = proof.launch;
		const old = run.versions.get(path), previous = run.files.get(path);
		const size = (write.before?.bytes.length ?? 0) + write.bytes.length;
		if (this.retained + size > BYTE_LIMIT || run.witnesses?.has(path) ||
			(old && (old.after !== before || !previous || !sameImage(previous.after, write.before)))) {
			run.handoffs?.delete(path);
			run.files.delete(path);
			return;
		}
		this.retained += size;
		const image: ToolWrite = { before: previous ? previous.before : write.before,
			stamp: proof.publish ? (proof.combined ? stamp : undefined) : proof.handed ? undefined : stamp,
			after: { bytes: write.bytes, mode: proof.mode }, ...(write.append && (!previous || previous.append) ? { append: true } : {}) };
		// 保持在常规回执中，便于同轮后续 write/edit 继续衔接；仅复核不明差异时才分离。
		run.files.set(path, image);
		(run.handoffs ??= new Map()).set(path, image);
		run.versions.set(path, { path, before: old?.before ?? before, after });
		return true;
	}

	private async recordBatch(batch: typeof this.batch): Promise<void> {
		// 外层工具未结束时，串行子调用的回执会积在同一批。版本索引按路径返回结果；
		// 遇到重复路径就先发布前一段，不能拿最后一次写入的版本头核验所有回执。
		const seen = new Set<string>();
		let start = 0;
		for (let i = 0; i < batch.length; i++) {
			const path = batch[i]!.path;
			if (seen.has(path)) {
				await this.recordDistinctPaths(batch.slice(start, i));
				start = i; seen.clear();
			}
			seen.add(path);
		}
		await this.recordDistinctPaths(start === 0 ? batch : batch.slice(start));
	}

	private async recordDistinctPaths(batch: typeof this.batch): Promise<void> {
		const versions = await this.ownership.versions.record(batch.map((b) => ({ ...b, stamp: b.run.files.get(b.path)!.stamp,
			collapse: sameImage(b.run.files.get(b.path)!.before, b.after) ? b.run.versions.get(b.path) : undefined,
		})));
		for (const { path, run } of batch) {
			const v = versions.get(path)!, old = run.versions.get(path);
			if (old !== undefined && old.after !== v.before) (run.unverified ??= new Set()).add(path);
			run.versions.set(path, old ? { ...v, before: old.before } : v);
		}
		if (batch.length) await this.saveProgress?.(batch[0]!.run, batch.map(b => b.path)).catch(() => {});
	}

	async take(): Promise<RunWrites | undefined> {
		const run = this.run;
		// agent_settled 保证执行已结束，收走嵌套调用因拦截而缺失的生命周期末端。
		for (const id of [...this.calls.keys(), ...this.nested.keys()]) await this.end(id).catch(() => { if (run) fail(run, new WriteProofError("version_record_failed")); });
		await this.resumeSibling;
		if (run?.unverified) for (const path of run.unverified) {
			run.files.delete(path); run.handoffs?.delete(path); run.witnesses?.delete(path);
		}
		if (run?.handoffs) for (const path of run.handoffs.keys()) {
			const write = run.files.get(path);
			if (!write || run.witnesses?.has(path)) { run.handoffs.delete(path); continue; }
			// 最终输出被外部同字节替换时，内容摘要不足以证明归属。已交给下一版本的前驱不比对现场。
			const replaced = write.stamp && await withCaptureRetry(async () =>
				fileIdentity(await fileStamp(this.ownership.workspace, path, true)) !== fileIdentity(write.stamp) &&
				await this.ownership.versions.head(path) === run.versions.get(path)?.after, { phase: "verify", stats: run.captureStats });
			if (replaced) {
				const live = await this.observe(path, { run }, BYTE_LIMIT - write.after.bytes.length).catch(() => undefined);
				if (live && sameImage(live, write.after)) {
					(run.unverified ??= new Set()).add(path);
					run.files.delete(path); run.handoffs.delete(path); continue;
				}
			}
			if (run.failure) { run.handoffs.set(path, write); run.files.delete(path); }
		}
		this.run = undefined;
		this.resumeSibling = undefined;
		this.runSiblingRoots = undefined;
		this.retained = 0;
		return run;
	}

	async dispose(): Promise<void> {
		if (this.calls.size !== 0 || this.nested.size !== 0) throw new Error("仍有文件工具尚未结束，不能提前释放其写入锁");
		await Promise.all(this.draining);
		this.run = undefined;
		this.sibling = undefined;
		this.runSiblingRoots = undefined;
	}
}
