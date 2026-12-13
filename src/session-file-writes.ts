import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createEditTool, createWriteTool, type EditToolInput, type ToolCallEvent, type ToolResultEvent, type WriteToolInput } from "@earendil-works/pi-coding-agent";

import { prepareBashOutputs, verifyBashOutput, type BashOutput } from "./bash-outputs.ts";
import { canonicalJson, checksum, standaloneRootChanges } from "./encoding.ts";
import { readWorkspaceLeaf, safeFilePath } from "./filesystem-workspace.ts";
import { MAX_MANUAL_PATHS, type ManifestId, type PathVersion, type SnapshotManifest } from "./model.ts";
import { assertNoSymlinkEscape, sortedPathOverlaps } from "./path-safety.ts";
import { fileStamp } from "./manual-checkpoint.ts";
import type { RootDiscovery, SiblingCheckout } from "./root-discovery.ts";
import { SiblingWrites, type SiblingMerge, type SiblingWindow } from "./sibling-worktree.ts";
import { WriteProofError } from "./write-proof-error.ts";
import { configuredTimeout } from "./operation-context.ts";
import { DEFAULT_TOOL_WAIT_MS, WorkspaceLockError } from "./workspace-lock.ts";
import type { ToolFence, ToolScope, WorkspaceOwnership } from "./workspace-ownership.ts";

export interface FileImage { readonly bytes: Buffer; readonly mode: number }
export interface ToolWrite { readonly before: FileImage | null; readonly after: FileImage }
export interface MergeReceipt { readonly base: string; readonly stamp: string }
export interface OpaqueWitness { readonly before: ManifestId; readonly after: ManifestId; readonly head: string; readonly interrupted: boolean; readonly preceding?: string; readonly merge?: MergeReceipt; readonly confirmedStamp?: string }
export interface RunWrites {
	/** 只记工具栅栏内观察到的不明差异；null 表示无法安全保留补记候选。 */
	witnesses?: Map<string, OpaqueWitness> | null;
	/** 栅栏内曾增删的独立子根（排序）。整轮不认领与其重叠的路径，但仍使已有版本头失效。 */
	manualExcludedRoots?: readonly string[];
	incompleteWitnesses?: boolean;
	readonly files: Map<string, ToolWrite>;
	readonly versions: Map<string, PathVersion>;
	/** 多目录批次已取完现场证据；刷盘和释放跨窗口栅栏都完成后才可发布检查点。 */
	versionsReady?: Promise<void>;
	opaque: boolean;
	workspaceReview?: boolean;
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
		if (sortedPathOverlaps(excluded, path)) continue;
		candidates.add(path);
	}
	return candidates;
}

interface Call {
	readonly run: RunWrites; input?: string; path?: string; binding?: string; aliased?: boolean; before?: FileImage | null; expected?: Buffer;
	sibling?: SiblingWrites; stamp?: string; beforeStamp?: string; window?: SiblingWindow; outputs?: BashOutput[]; observedTool?: string;
}
const BYTE_LIMIT = 128 * 1024 * 1024;

export function sameImage(a: FileImage | null, b: FileImage | null): boolean {
	return a === null || b === null ? a === b : a.mode === b.mode && a.bytes.equals(b.bytes);
}

/** 只采用本地工具的可核验回执，不把监视器的路径事件当作写入者。 */
export class SessionFileWrites {
	private run?: RunWrites;
	private readonly calls = new Map<string, Call>();
	private fence?: Promise<ToolFence>;
	private failedBatch?: { id: string; reason: string };
	private batch: { path: string; before: FileImage | null; after: FileImage; run: RunWrites }[] = [];
	private readonly draining = new Set<Promise<void>>();
	private opaqueRuns = new Map<RunWrites, boolean>();
	private opaqueBefore?: Promise<SnapshotManifest | undefined>;
	private unknownPaths = new Set<string>();
	private autoObserve = false;
	private bashReceipts: Map<string, { before: string; after: string }> | null = new Map();
	private mergeShell?: { id: string; input: string; succeeded?: boolean; source?: SiblingMerge };
	private sibling?: SiblingWrites;
	private siblingProbe?: { root: string; lookup: Promise<SiblingCheckout | undefined> };
	private runSiblingRoots?: Promise<ReadonlySet<string> | undefined>;
	private retained = 0;
	private enabled = false;

	constructor(private readonly ownership: WorkspaceOwnership, private readonly exactModes: boolean,
		private readonly snapshot: () => Promise<SnapshotManifest>,
		private readonly changed: (a: SnapshotManifest, b: SnapshotManifest) => Promise<readonly string[]>,
		private readonly compareGap: (a: ManifestId, b: ManifestId, paths: readonly string[], excludedRoots: readonly string[]) => Promise<readonly string[]>,
		private readonly beforeFileTool?: (signal?: AbortSignal) => Promise<void>,
		private readonly verifyMerge?: (run: RunWrites, before: SnapshotManifest, after: SnapshotManifest,
			unknown: ReadonlySet<string>, sibling?: SiblingMerge) => Promise<ReadonlyMap<string, MergeReceipt> | undefined>,
		private readonly siblingDiscovery?: RootDiscovery,
		private readonly sameCheckout?: (before: SnapshotManifest, after: SnapshotManifest) => boolean) {}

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

	private async observeOpaque(run: RunWrites, workspaceWide = false) {
		this.opaqueRuns.set(run, workspaceWide && this.opaqueRuns.get(run) !== false);
		await (this.opaqueBefore ??= this.snapshot().catch(() => undefined));
	}

	enable(): void { this.enabled = true; }
	begin(): void {
		if (!this.enabled) return;
		this.failedBatch = undefined;
		this.run = { files: new Map(), versions: new Map(), opaque: false };
		this.sibling = undefined;
		this.runSiblingRoots = this.siblingDiscovery?.siblingPathsAtStart(this.ownership.workspace).catch(() => undefined);
		this.retained = 0;
	}

	private async observe(path: string, call: Call, retained = this.retained): Promise<FileImage | null> {
		const cwd = call.sibling?.binding.root ?? this.ownership.workspace;
		const leaf = await readWorkspaceLeaf(cwd, path, false, BYTE_LIMIT - retained).catch(async (error) => {
			if (error.code !== "ENOENT") throw error;
			await assertNoSymlinkEscape(cwd, path);
			return undefined;
		});
		if (leaf === undefined) return null;
		if (call.sibling) {
			call.stamp = await fileStamp(cwd, path, true, leaf.stat);
			if (!call.stamp) throw new WriteProofError("file_replaced", [path]);
		}
		const binding = `${leaf.stat.dev}:${leaf.stat.ino}:${leaf.stat.birthtimeNs}`;
		if (call.binding !== undefined && call.binding !== binding) throw new WriteProofError("file_replaced", [path]);
		call.binding = binding;
		if (leaf.stat.nlink !== 1n) call.aliased = true;
		const bits = Number(leaf.stat.mode & 0o7777n);
		if ((bits & 0o7000) !== 0) throw new Error("不支持特殊权限位");
		return { bytes: leaf.bytes, mode: 0o100000 | (this.exactModes ? bits : bits & 0o111 ? 0o755 : 0o644) };
	}

	async before(event: ToolCallEvent, builtin: boolean, signal?: AbortSignal,
		onWait?: (pid: number, detail?: string) => void, scope?: ToolScope, batchId?: string): Promise<{ block: true; reason: string } | undefined> {
		if (!this.enabled) return;
		// Pi 逐项预检。一次争用失败后，同一条助手消息的其余写入不能各自再排一轮队。
		if (batchId && this.failedBatch?.id === batchId) return { block: true, reason: this.failedBatch.reason };
		// 不能先取工具栅栏再等输入快照的工作区锁：恢复事务使用相反的取锁顺序。
		await this.beforeFileTool?.(signal);
		if (signal?.aborted) return { block: true, reason: "pi-undo：本次工具调用已取消" };
		const run = this.run ?? { files: new Map(), versions: new Map(), opaque: false } as RunWrites;
		if (this.calls.has(event.toolCallId)) {
			fail(run, new WriteProofError("duplicate_tool_call"));
			return { block: true, reason: "pi-undo：重复的工具调用标识" };
		}
		const call: Call = { run };
		this.calls.set(event.toolCallId, call);
		let held: ToolFence;
		try {
			// Pi 并行批次先发出全部 tool_call 才执行工具；同一批共用一把锁，不能逐调用等自己的锁。
			const startedAt = Date.now(), deadlineMs = startedAt + configuredTimeout("PI_UNDO_TOOL_WAIT_MS", DEFAULT_TOOL_WAIT_MS);
			const tool = /^[\p{L}\p{N}_.:-]{1,96}$/u.test(event.toolName) ? event.toolName : "tool";
			if (scope && "workspacePaths" in scope && this.sibling) scope = { ...scope, sibling: this.sibling.binding.root };
			held = await (this.fence ??= this.ownership.acquireToolFence({
				signal: signal ?? new AbortController().signal, onWait, deadlineMs, startedAt, tool, custom: !builtin, label: "工具写入锁",
			}, scope));
			if (held.localPaths || held.workspaceWide) {
				const path = "path" in event.input ? event.input.path : undefined;
				const target = typeof path === "string" && isAbsolute(path) ? relative(this.ownership.workspace, path).split(sep).join("/") : path;
				// codemode 可在执行中并发追加调用。未知工具或越界写入不能借用已取得的较小范围。
				const covered = held.workspaceWide
					? builtin && (event.toolName === "bash" || (!held.finishObservation && (event.toolName === "write" || event.toolName === "edit") &&
						typeof path === "string" && await this.ownership.localTargets([path]) !== undefined))
					: Array.isArray(scope) && typeof target === "string" && held.localPaths!.includes(target);
				if (!covered) {
					await this.releaseCall(event.toolCallId);
					return { block: true, reason: "pi-undo：批次的实际目标与预检范围不符，未执行工具。" };
				}
			}
		} catch (error) {
			this.calls.delete(event.toolCallId);
			if (this.calls.size === 0) this.fence = undefined;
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
		// 快进候选仍要求单独执行的内置 Bash；合并路径由 Git 提交和文件回执证明。
		if (builtin && event.toolName === "bash" && this.calls.size === 1) {
			this.mergeShell = { id: event.toolCallId, input: checksum(canonicalJson(event.input)) };
			if (this.sibling) {
				try { call.window = await this.sibling.window(); } catch {
					await this.releaseCall(event.toolCallId);
					return { block: true, reason: "pi-undo：工作树核验被中断，本次工具未执行。" };
				}
			}
		} else this.mergeShell = undefined;
		if (!builtin || (event.toolName !== "write" && event.toolName !== "edit")) {
			await this.observeOpaque(run, held.workspaceWide);
			if (process.env.PI_UNDO_BASH_REVIEW !== "1" && (builtin && held.workspaceWide && event.toolName === "bash" ||
				!builtin && !["write", "edit", "bash"].includes(event.toolName))) {
				call.observedTool = event.toolName;
				call.input = checksum(canonicalJson(event.input));
				if (builtin && event.toolName === "bash") call.outputs = await prepareBashOutputs(this.ownership.workspace, event.input.command);
				// 批次中确实有动态工具才接纳额外候选。任一回执失败都不能降级成按目录差异全选。
				if (!call.outputs) this.autoObserve = true;
			} else this.bashReceipts = null;
			return;
		}
		try {
			await this.ownership.checkIdentity();
			call.input = checksum(canonicalJson(event.input));
			const cwd = this.ownership.workspace;
			const read = async (absolute: string) => {
				const path = relative(cwd, absolute).split(sep).join("/");
				if (!path || isAbsolute(path) || path === ".." || path.startsWith("../")) {
					const target = await this.siblingTarget(absolute, run);
					if (!target) throw new Error("目标在工作区外");
					call.sibling = target.sibling; call.path = target.path;
				} else call.path = safeFilePath(cwd, path);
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
				await createEditTool(cwd, { operations: { access: async () => {}, writeFile: write,
					readFile: async (absolute) => { await read(absolute); if (!call.before) throw new Error("编辑文件缺失"); return call.before.bytes; },
				} }).execute(event.toolCallId, event.input as EditToolInput);
			}
			if ([...this.calls.values()].some((other) => other !== call && other.sibling === call.sibling && other.path === call.path)) {
				if (call.sibling) call.sibling.invalid = true;
				else fail(run, new WriteProofError("overlapping_writes", call.path ? [call.path] : []));
			}
			const bytes = (call.before?.bytes.length ?? 0) + (call.expected?.length ?? 0);
			if (call.sibling && this.retained + bytes > BYTE_LIMIT) throw new Error("写入凭据超出预算");
			this.retained += bytes;
		} catch {
			if (call.sibling) call.sibling.invalid = true;
			this.bashReceipts = null;
			await this.observeOpaque(run);
		}
	}

	async result(event: Pick<ToolResultEvent, "toolCallId" | "toolName" | "input" | "isError">): Promise<void> {
		const call = this.calls.get(event.toolCallId);
		if (call === undefined) return;
		try {
			const { path, before, run } = call;
			if (call.observedTool && (event.isError || event.toolName !== call.observedTool ||
				call.input !== checksum(canonicalJson(event.input)))) this.bashReceipts = null;
			const shell = this.mergeShell;
			if (shell?.id === event.toolCallId) {
				shell.succeeded = !event.isError && shell.input === checksum(canonicalJson(event.input));
				if (shell.succeeded) shell.source = await call.window?.finish();
			}
			if (call.outputs && this.bashReceipts) {
				if (event.isError || event.toolName !== "bash" || call.input !== checksum(canonicalJson(event.input))) this.bashReceipts = null;
				else for (const output of call.outputs) {
					const after = await verifyBashOutput(this.ownership.workspace, output);
					if (!after || !this.bashReceipts || this.bashReceipts.has(output.path)) { this.bashReceipts = null; break; }
					this.bashReceipts.set(output.path, { before: output.before, after });
				}
			}
			if (path === undefined || before === undefined) return;
			const live = await this.observe(path, call, 0);
			if (call.input !== checksum(canonicalJson(event.input))) throw new WriteProofError("input_changed", [path]);
			if (sameImage(live, before)) return;
			if (live === null || !call.expected?.equals(live.bytes) || (before !== null && live.mode !== before.mode)) throw new WriteProofError("receipt_mismatch", [path]);
			const after = { mode: live.mode, bytes: call.expected };
			if (call.sibling) {
				if (event.isError || call.aliased || !call.stamp) call.sibling.invalid = true;
				else await call.sibling.record(path, before, after, call.beforeStamp, call.stamp);
				return;
			}
			if (call.aliased) { run.aliasedWrite = true; throw new WriteProofError("hardlinked_file", [path]); }
			const previous = run.files.get(path);
			if (previous && !sameImage(previous.after, before)) throw new WriteProofError("interleaved_writes", [path]);
			run.files.set(path, { before: previous ? previous.before : before, after });
			this.batch.push({ path, run, before, after });
		} catch (error) {
			this.missingProof(call, error instanceof WriteProofError ? error : new WriteProofError("file_observation_failed", call.path ? [call.path] : []));
		} finally { await this.releaseCall(event.toolCallId); }
	}

	async end(id: string): Promise<void> {
		const call = this.calls.get(id);
		if (!call) return;
		try {
			if (call.observedTool) this.bashReceipts = null;
			// 后续扩展拦截或 Pi 在执行前取消可能只有 end、没有 result。不能把未确认的落盘当成没执行。
			if (call.path && call.before !== undefined && !sameImage(call.before, await this.observe(call.path, call, 0))) {
				throw new Error("工具缺少结果回执");
			}
		} catch {
			this.missingProof(call, new WriteProofError("missing_tool_result", call.path ? [call.path] : []));
		} finally { await this.releaseCall(id); }
	}

	private missingProof(call: Call, error: WriteProofError) {
		if (call.sibling) { call.sibling.invalid = true; return; }
		fail(call.run, error);
		if (call.path) this.unknownPaths.add(call.path);
	}

	private async releaseCall(id: string): Promise<void> {
		const window = this.calls.get(id)?.window;
		if (window) await window.close().catch(() => { if (this.mergeShell?.id === id) this.mergeShell = undefined; });
		if (!this.calls.delete(id) || this.calls.size !== 0) return;
		this.siblingProbe = undefined;
		const lease = this.fence;
		this.fence = undefined;
		const batch = this.batch, opaque = this.opaqueRuns, baseline = this.opaqueBefore, unknown = this.unknownPaths;
		const mergeShell = this.mergeShell; this.mergeShell = undefined;
		const bashReceipts = this.bashReceipts; this.bashReceipts = new Map();
		let autoObserve = this.autoObserve && bashReceipts !== null; this.autoObserve = false;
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
			let observation: { before: ManifestId; after: ManifestId } | undefined;
			let mergeReceipts: ReadonlyMap<string, MergeReceipt> | undefined;
			if (baseline !== undefined) {
				try {
					const before = await baseline;
					if (before === undefined) throw new Error("不明工具缺少输入基线");
					const after = await this.snapshot();
					// 局部工具取证失败也不能使并行窗口的目标失效或进入本窗口的补记列表。
					const scope = (await lease)?.localPaths;
					const delta = (await this.changed(before, after)).filter((p) => !scope || scope.includes(p));
					observation = { before: before.manifestId, after: after.manifestId };
					const explained = new Set(batch.map((b) => b.path));
					for (const path of delta) if (!explained.has(path) && !batch.some((b) => b.path.startsWith(path + "/"))) unknown.add(path);
					const rootChanges = standaloneRootChanges(before, after);
					// 不用普通脚本的候选回退绕过工作树合并所需的提交与来源核验。
					autoObserve &&= !this.sibling && !run?.manualExcludedRoots?.length && rootChanges?.length === 0 &&
						(this.sameCheckout?.(before, after) ?? true);
					for (const [run, workspaceWide] of opaque) {
						excludeUnstableRoots(run, rootChanges);
						if (unknown.size) {
							// 只按确有未解释差异的批次决定结算范围。无变化的外部调用不能让后续 Bash 重新等待全局锁。
							run.workspaceReview = workspaceWide && run.workspaceReview !== false;
							run.failure ??= new WriteProofError("unattributed_paths", [...unknown]);
						} else if (delta.length) run.opaque = true;
					}
					if (mergeShell?.succeeded && run && opaque.has(run) && (run.manualExcludedRoots?.length || mergeShell.source) &&
						run.witnesses !== null && unknown.size && run.failure?.code === "unattributed_paths") {
						mergeReceipts = await this.verifyMerge?.(run, before, after, unknown, mergeShell.source);
					}
				} catch { for (const run of opaque.keys()) fail(run, new WriteProofError("opaque_capture_failed")); }
			}
			if (unknown.size) {
				const owner = run && opaque.has(run) && run.failure?.code === "unattributed_paths" ? run : undefined;
				const candidates = owner && observation ? manualCandidates(owner, unknown) : undefined;
				// 共享 Bash 可以同时触及父子根中的同一物理分片；只在索引读改写期间互斥。
				const shared = (await lease)?.finishObservation;
				const publication = shared ? await this.ownership.acquirePublication() : undefined;
				let heads;
				try { heads = await this.ownership.versions.invalidate([...unknown], candidates); }
				finally { await publication?.release(); }
				const stamps = new Map<string, string>();
				if (autoObserve) for (const path of heads.keys()) {
					if (bashReceipts?.has(path)) continue;
					const stamp = await fileStamp(this.ownership.workspace, path, undefined);
					if (stamp) stamps.set(path, stamp);
				}
				const concurrent = shared && !await shared();
				if (candidates?.size && owner && observation) {
					const records = owner.witnesses ??= new Map<string, OpaqueWitness>();
					// 两批之间没有持栅栏。只比较首尾会吃掉另一窗口插入的版本；
					// 版本头可识别同字节复现，快照比较可识别未登记的外部手改。
					const interrupted = new Set<string>(), gaps = new Map<ManifestId, string[]>();
					for (const [path, head] of heads) {
						const previous = records.get(path);
						if (!previous) continue;
						if (previous.interrupted || previous.head !== head.previous) { interrupted.add(path); continue; }
						const group = gaps.get(previous.after) ?? []; group.push(path); gaps.set(previous.after, group);
					}
					for (const [id, paths] of gaps) for (const path of await this.compareGap(id, observation.before, paths, owner.manualExcludedRoots ?? [])) interrupted.add(path);
					// 父目录可能被整体删除，无法留下版本头；这时补记列表并不代表全部不明差异。
					if (heads.size !== candidates.size) owner.incompleteWitnesses = true;
					for (const [path, head] of heads) {
						const previous = records.get(path), receipt = !previous ? mergeReceipts?.get(path) : undefined;
						const output = bashReceipts?.get(path);
						const confirmedStamp = output ? (!previous || previous.confirmedStamp === output.before ? output.after : undefined)
							: (!previous || previous.confirmedStamp ? stamps.get(path) : undefined);
						records.set(path, { before: previous?.before ?? observation.before, after: observation.after, confirmedStamp,
							head: head.invalid, interrupted: concurrent || interrupted.has(path), preceding: previous ? previous.preceding : head.previous,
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
		const versions = await this.ownership.versions.record(batch.map((b) => ({ ...b,
			collapse: sameImage(b.run.files.get(b.path)!.before, b.after) ? b.run.versions.get(b.path) : undefined,
		})));
		for (const { path, run } of batch) {
			const v = versions.get(path)!, old = run.versions.get(path);
			if (old !== undefined && old.after !== v.before) fail(run, new WriteProofError("interleaved_writes", [path]));
			run.versions.set(path, old ? { ...v, before: old.before } : v);
		}
	}

	async take(): Promise<RunWrites | undefined> {
		const run = this.run;
		// agent_settled 保证执行已结束，收走嵌套调用因拦截而缺失的生命周期末端。
		for (const id of [...this.calls.keys()]) await this.end(id).catch(() => { if (run) fail(run, new WriteProofError("version_record_failed")); });
		this.run = undefined;
		this.sibling = undefined;
		this.runSiblingRoots = undefined;
		this.retained = 0;
		return run;
	}

	async dispose(): Promise<void> {
		if (this.calls.size !== 0) throw new Error("仍有文件工具尚未结束，不能提前释放其写入锁");
		await Promise.all(this.draining);
		this.run = undefined;
		this.sibling = undefined;
		this.runSiblingRoots = undefined;
	}
}
