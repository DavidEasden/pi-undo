import { lstat, mkdir, readdir, readFile, rename, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createWriteToolDefinition, SessionManager, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "../src/atomic-fs.ts";
import { hasDurablePack } from "../src/durable-pack.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { FileVersions } from "../src/file-versions.ts";
import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import { GitRunner } from "../src/git-runner.ts";
import { IdleMaintenance } from "../src/idle-maintenance.ts";
import * as journalModule from "../src/journal.ts";
import { JournalStore } from "../src/journal.ts";
import * as nativeSync from "../src/native-sync.ts";
import { nativeExecutable } from "../src/native-restore.ts";
import { probeNativeCapability } from "../src/native-capabilities.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { SessionFileWrites } from "../src/session-file-writes.ts";
import { SnapshotStore, SnapshotStoreError } from "../src/snapshot-store.ts";
import { WorkspaceLock } from "../src/workspace-lock.ts";
import { WorkspaceOwnership } from "../src/workspace-ownership.ts";
import { createGitRepo } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, delay, setUpRun, waitForRecoveryDrain, type SdkHarness } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const [major, minor] = VERSION.split(".").map(Number);
const literalPaths = major > 1 || (major === 1 && minor >= 11);

async function setup(backend: string) {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const t = await createTempRoot();
	const sub = join(t.workspace, "sub");
	await mkdir(sub);
	for (const p of ["A", "B", "sub/B"]) await writeFile(join(t.workspace, p), "0");
	const windows: SdkHarness[] = [];
	const open = async (cwd = t.workspace, file?: string, extension?: (pi: ExtensionAPI) => void, extraTools: string[] = []) => {
		const h = await createHarness({ workspace: cwd, agentDir: t.agentDir, tools: ["read", "edit", "write", "bash", ...extraTools],
			sessionManager: file ? SessionManager.open(file) : SessionManager.create(cwd, t.sessionDir),
			additionalExtensions: extension ? [extension] : [] });
		windows.push(h); return h;
	};
	const disk = (p: string) => readFile(join(t.workspace, p), "utf8");
	const close = (h: SdkHarness) => closeHarness(h, t.sessionDir);
	return { ...t, sub, open, disk, close, dispose: async () => { for (const h of windows) await close(h); } };
}

async function write(h: SdkHarness, path: string, content: string) {
	setUpRun(h.faux, path, content, "完成");
	await h.session.prompt(`写 ${path}`);
}
async function call(h: SdkHarness, tool: string, input: Parameters<typeof fauxToolCall>[1]) {
	h.faux.setResponses([fauxAssistantMessage(fauxToolCall(tool, input), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
	await h.session.prompt(`调用 ${tool}`);
}
const paths = (h: SdkHarness) => h.runtime().controller.listCheckpoints().at(-1)?.changedPaths;

async function outcomes(dir: string, h: SdkHarness) {
	const raw = await readFile(join(dir, ".pi-undo", "diagnostics", h.session.sessionManager.getSessionId() + "-outcomes.json"), "utf8");
	expect(raw.length).toBeLessThan(1024);
	return JSON.parse(raw);
}

async function expectBlocked(t: { agentDir: string; workspace: string }, path: string) {
	const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
	await expect(owner.acquireToolFence({ deadlineMs: Date.now() + 100, label: "验证互斥" }, [path]))
		.rejects.toMatchObject({ code: "lock_timeout" });
}

async function expectUnknownBlocked(t: { agentDir: string; workspace: string }) {
	const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
	await expect(owner.acquireToolFence({ deadlineMs: Date.now() + 100, label: "验证未知工具互斥" }))
		.rejects.toMatchObject({ code: "lock_timeout" });
}

async function expectOnlyTargetBlocked(t: { agentDir: string; workspace: string }, path: string) {
	const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
	await (await owner.acquireToolFence({ deadlineMs: Date.now() + 500, label: "验证独立目标" }, ["独立目标"])).release();
	await expectBlocked(t, path);
}

async function refuses(h: SdkHarness, action: "undo" | "redo", code: string) {
	const history = h.runtime().controller.history(), leaf = h.session.sessionManager.getLeafId();
	const prepare = vi.spyOn(JournalStore.prototype, "prepare");
	try {
		await h.session.prompt("/" + action);
		expect(h.notices.at(-1)?.text).toContain(code);
		expect(prepare).not.toHaveBeenCalled();
		expect(h.session.sessionManager.getLeafId()).toBe(leaf);
		expect(h.runtime().controller.history()).toEqual(history);
	} finally { prepare.mockRestore(); }
}

async function expectSettlement(dir: string, h: SdkHarness, expected: object) {
	const path = join(dir, ".pi-undo", "diagnostics", h.session.sessionManager.getSessionId() + "-settlement-diagnostic.json");
	await vi.waitFor(async () => expect(JSON.parse(await readFile(path, "utf8")).settlement).toMatchObject(expected));
}

it.each(["files", "git"])("%s 放行后私有写入连续争用，只重发冻结字节，重启可恢复写前内容", async backend => {
	const t = await setup(backend);
	let release!: () => void, task: Promise<void> | undefined;
	const gate = new Promise<void>(resolve => { release = resolve; });
	try {
		if (backend === "git") await createGitRepo(t.workspace);
		let h = await t.open();
		await writeFile(join(t.workspace, "A"), "个人的中间态");
		const original = atomic.writeContentAddressed;
		let target: string | undefined;
		const attempts: string[] = [];
		const fault = vi.spyOn(atomic, "writeContentAddressed").mockImplementation(async (...args) => {
			if (!target && (backend === "git" ? basename(dirname(args[0])) === "manifests" : args[0].endsWith(join("blobs", checksum("个人的中间态"))))) target = args[0];
			if (args[0] === target) {
				attempts.push(checksum(args[1]));
				await gate;
				if (attempts.length <= 2) throw Object.assign(new Error("私有文件繁忙"), { code: "EBUSY" });
			}
			return original(...args);
		});
		task = write(h, "A", "本轮");
		await vi.waitFor(async () => expect(await t.disk("A")).toBe("本轮"), { timeout: 5_000 });
		release(); await task; fault.mockRestore();
		expect(attempts).toHaveLength(3);
		expect(new Set(attempts).size).toBe(1);
		await expectSettlement(t.sessionDir, h, { outcome: "ok", changedFiles: 1, captureStats: {
			input: { total: 1, retries: 0, failed: 0 }, publish: { firstFailures: 1, retries: 2, failed: 0 },
		} });
		const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
		await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("个人的中间态");
		await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("本轮");
	} finally { release(); await task?.catch(() => {}); await t.dispose(); }
});

it.each(["files", "git"])("%s 基线在工具写入后持续报错，重启从回执恢复写前个人版本，不误撤上一轮", async (backend) => {
	const t = await setup(backend);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	let task: Promise<void> | undefined;
	try {
		if (backend === "git") await createGitRepo(t.workspace);
		let h = await t.open();
		await write(h, "A", "上一轮");
		await writeFile(join(t.workspace, "A"), "个人的中间态");
		let failures = 0;
		const original = atomic.writeContentAddressed;
		const fault = vi.spyOn(atomic, "writeContentAddressed").mockImplementation(async (...args) => {
			if (backend === "git" ? basename(dirname(args[0])) === "manifests" : args[0].endsWith(join("blobs", checksum("个人的中间态")))) {
				failures++;
				await gate;
				throw Object.assign(new Error("模拟迟到的输入快照错误"), { name: "SnapshotStoreError", code: "capture_failed" });
			}
			await original(...args);
		});
		task = write(h, "A", "本轮");
		await vi.waitFor(async () => expect(await t.disk("A")).toBe("本轮"), { timeout: 5_000 });
		const entries = h.session.sessionManager.getEntries();
		const start = entries.filter((e) => e.type === "custom" && e.customType === "pi-undo:start").at(-1)!;
		expect(start).toMatchObject({ data: { inputCapturePending: true } });
		expect(entries.some((e) => e.parentId === start.id && e.type === "message" && e.message.role === "user")).toBe(true);
		release(); await task; fault.mockRestore();
		// 放行后绝不重读输入。Git 复核现场时重新建清单；文件后端仅在修补私有写前版本时再次遇到该对象。
		expect(failures).toBe(backend === "git" ? 7 : 2);
		await expectSettlement(t.sessionDir, h, { outcome: "failed", failureStage: "settled.input", captureStats: {
			input: { total: 1, retries: 0, failed: 1 }, publish: { retries: 0 },
			receipt: { total: 1, retries: backend === "git" ? 5 : 0, failed: backend === "git" ? 1 : 0 },
		} });
		expect(h.notices.filter((n) => n.text.includes("模拟迟到的输入快照错误"))).toHaveLength(1);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(true);
		const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
		await h.session.prompt("/undo");
		expect(h.notices.at(-1)?.text, JSON.stringify(h.notices)).toContain("ok files:1");
		expect(await t.disk("A")).toBe("个人的中间态");
		expect(h.runtime().controller.history()).toMatchObject({ undoCount: 1, redoCount: 1 });
		await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("本轮");
	} finally { release(); await task?.catch(() => {}); await t.dispose(); }
});

it.each(["files", "git"])("%s 长工具持锁时，纯对话可撤销与重做；文件撤销快速返回后仍可继续输入", async (backend) => {
	const t = await setup(backend);
	let lease: Awaited<ReturnType<WorkspaceOwnership["acquireToolFence"]>> | undefined, pending: Promise<void> | undefined;
	try {
		const a = await t.open(); await write(a, "A", "本轮");
		a.faux.setResponses([fauxAssistantMessage("纯对话")]);
		await a.session.prompt("只回答问题"); expect(paths(a)).toEqual([]);
		const other = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.sub);
		lease = await other.acquireToolFence(undefined, ["A"]);
		const prompt = async (text: string) => {
			pending = a.session.prompt(text);
			expect(await Promise.race([pending.then(() => true), delay(2_000).then(() => false)]), "命令不应拖到写工具结束").toBe(true);
		};
		await prompt("/undo"); expect(a.runtime().controller.history()).toMatchObject({ undoCount: 1, redoCount: 1 });
		await prompt("/redo"); expect(a.runtime().controller.history()).toMatchObject({ undoCount: 2, redoCount: 0 });
		await prompt("/undo");
		const history = a.runtime().controller.history(), leaf = a.session.sessionManager.getLeafId();
		const prepare = vi.spyOn(JournalStore.prototype, "prepare");
		await prompt("/undo");
		expect(a.notices.at(-1)?.text).toMatch(/busy.*工具写入锁/);
		expect(prepare).not.toHaveBeenCalled(); expect(a.session.sessionManager.getLeafId()).toBe(leaf);
		expect(a.runtime().controller.history()).toEqual(history); expect(await t.disk("A")).toBe("本轮");
		prepare.mockRestore();
		// 仍不释放另一窗口的工具锁：本窗口已经可以开始和结算新的纯对话。
		a.faux.setResponses([fauxAssistantMessage("可以继续")]); await prompt("下一条输入");
		expect(a.runtime().controller.history()).toMatchObject({ undoCount: 2, redoCount: 0 });
		await lease.release(); lease = undefined;
		expect(await t.disk("A")).toBe("本轮");
		await a.session.prompt("/undo"); await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
	} finally { await lease?.release(); await pending?.catch(() => {}); await t.dispose(); }
});

it("重新打开子会话时祖先登记也受命令预算约束，超时不移动游标，释放后重试成功", async () => {
	const t = await setup("files");
	try {
		const parent = await t.open();
		let child = await t.open(t.sub);
		await write(child, "B", "子");
		const file = child.session.sessionFile!;
		await t.close(child);
		await parent.session.prompt("/undo reclaim sub");
		child = await t.open(t.sub, file);
		const lock = new WorkspaceLock({ lockRoot: join(t.agentDir, "pi-undo-workspaces-v1", "locks") });
		const held = await lock.acquire(t.workspace.normalize("NFC").toUpperCase().normalize("NFC"));
		const pending = refuses(child, "undo", "busy");
		try {
			expect(await Promise.race([pending.then(() => true), delay(1800).then(() => false)])).toBe(true);
			expect(child.notices.at(-1)?.text).toContain("归属锁");
			expect(await t.disk("sub/B")).toBe("子");
		} finally { await held.release(); await pending; }
		await child.session.prompt("/undo");
		expect(await t.disk("sub/B")).toBe("0");
	} finally { await t.dispose(); }
});

it("树导航在移动会话前检查文件锁，争用不写日志、不移动叶子，纯对话不等全局锁", async () => {
	const t = await setup("files");
	try {
		const h = await t.open();
		await write(h, "A", "新");
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		h.faux.setResponses([fauxAssistantMessage("纯对话")]);
		await h.session.prompt("只回答");
		const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
		const held = await owner.acquireToolFence(undefined, ["A"]);
		const prepare = vi.spyOn(JournalStore.prototype, "prepare");
		try {
			const leaf = h.session.sessionManager.getLeafId();
			expect((await h.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(true);
			expect(h.session.sessionManager.getLeafId()).toBe(leaf);
			expect(h.notices.at(-1)?.text).toMatch(/busy.*工具写入锁/);
			expect(prepare).not.toHaveBeenCalled();
			expect((await h.session.navigateTree(cp.endLeafId, { summarize: false })).cancelled).toBe(false);
			expect(h.runtime().controller.history().locked).toBe(false);
			expect(await t.disk("A")).toBe("新");
		} finally { await held.release(); }
		expect((await h.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(false);
		expect(await t.disk("A")).toBe("0");
	} finally { await t.dispose(); }
}, 8_000);

it("显式恢复时注销和重新登记共用时限，注销争用后仍可读、不可裸写，重试不残留旧会话", async () => {
	const t = await setup("files");
	try {
		const h = await t.open();
		const registry = join(t.agentDir, "pi-undo-workspaces-v1");
		const stat = await lstat(t.workspace, { bigint: true });
		const key = "sessions-" + checksum(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`);
		const held = await new WorkspaceLock({ lockRoot: join(registry, "locks") }).acquire(key);
		const attempt = h.session.prompt("/undo-recover");
		try {
			expect(await Promise.race([attempt.then(() => true), delay(1800).then(() => false)])).toBe(true);
			expect(h.notices.at(-1)?.text).toMatch(/busy.*会话登记锁/);
		} finally { await held.release(); await attempt; }
		await call(h, "read", { path: "A" });
		expect(h.session.messages.filter((m) => m.role === "toolResult").at(-1)?.isError).toBe(false);
		await write(h, "A", "不能写入");
		expect(await t.disk("A")).toBe("0");
		const acquire = vi.spyOn(WorkspaceLock.prototype, "acquire");
		await h.session.prompt("/undo-recover");
		const budgets = acquire.mock.calls.filter(([id]) => id === key || id === t.workspace).map(([, opts]) => opts?.deadlineMs);
		expect(budgets).toHaveLength(3);
		expect(budgets[0]).toBeTypeOf("number");
		expect(new Set(budgets).size).toBe(1);
		expect(JSON.parse(await readFile(join(registry, key + ".json"), "utf8")).active).toHaveLength(1);
		await write(h, "A", "成功");
		expect(await t.disk("A")).toBe("成功");
	} finally { await t.dispose(); }
});

it("补记和显式恢复争用时返回 busy，不放行缺少保护的写入，重试能完成", async () => {
	vi.stubEnv("PI_UNDO_BASH_REVIEW", "1");
	const t = await setup("files");
	try {
		const h = await t.open();
		await call(h, "bash", { command: "printf 新 > A" });
		const preview = h.runtime().controller.manualPreview!()!;
		const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
		const global = await owner.acquireToolFence(undefined, ["A"]);
		try {
			await h.session.prompt("/undo checkpoint " + preview.id + " all");
			expect(h.notices.at(-1)?.text).toMatch(/busy.*工具写入锁/);
			expect(h.runtime().controller.manualPreview!()?.id).toBe(preview.id);
		} finally { await global.release(); }
		await h.session.prompt("/undo checkpoint " + preview.id + " all");
		expect(paths(h)).toEqual(["A"]);
		const held = await new WorkspaceLock().acquire(t.workspace);
		try {
			await h.session.prompt("/undo-recover");
			expect(h.notices.some((n) => /busy.*事务锁/.test(n.text))).toBe(true);
		} finally { await held.release(); }
		await write(h, "B", "不能写入");
		expect(await t.disk("B")).toBe("0");
		await h.session.prompt("/undo-recover");
		await write(h, "B", "写入成功");
		expect(await t.disk("B"), JSON.stringify(h.notices.slice(-3))).toBe("写入成功");
	} finally { await t.dispose(); }
}, 10_000);

it.each(["工作区事务锁", "工作区归属锁", "工具写入锁", "后台收尾"])("%s 争用时快速交还控制，不启动迟到的事务，重试后可重做", async (kind) => {
	const t = await setup("files");
	let release: (() => Promise<void>) | undefined, pending: Promise<void> | undefined;
	try {
		const h = await t.open(); await write(h, "A", "新"); await h.session.prompt("/undo");
		if (kind === "后台收尾") {
			let finish!: () => void;
			const gate = new Promise<void>((ok) => { finish = ok; });
			vi.spyOn(IdleMaintenance.prototype, "pause").mockImplementationOnce(() => gate);
			release = async () => finish();
		} else {
			const lockRoot = join(t.agentDir, "pi-undo-workspaces-v1", "locks");
			const lock = kind === "工作区事务锁" ? new WorkspaceLock() : new WorkspaceLock({ lockRoot });
			const key = kind === "工作区事务锁" ? t.workspace : kind === "工具写入锁" ? "tool-writes-v1"
				: t.workspace.normalize("NFC").toUpperCase().normalize("NFC");
			const held = await lock.acquire(key); release = () => held.release();
		}
		pending = refuses(h, "redo", "busy");
		expect(await Promise.race([pending.then(() => true), delay(2_000).then(() => false)])).toBe(true);
		expect(h.notices.at(-1)?.text).toContain(kind);
		await release(); release = undefined;
		expect(h.runtime().controller.history()).toMatchObject({ undoCount: 0, redoCount: 1 });
		expect(await t.disk("A")).toBe("0");
		await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("新");
	} finally { await release?.(); await pending?.catch(() => {}); await t.dispose(); }
});

it.each([true, false])("自定义调度同步等待第二个 SDK 会话时不循环等待，已确认纯调度=%s", async (trusted) => {
	const t = await setup("files"), target = join(t.root, "另一个项目");
	await mkdir(target);
	if (trusted) vi.stubEnv("PI_UNDO_DELEGATE_TOOLS", "dispatch");
	else vi.stubEnv("PI_UNDO_DELEGATE_TOOLS", "");
	try {
		const child = await t.open(target);
		const parent = await t.open(t.workspace, undefined, (pi) => pi.registerTool({
			...createWriteToolDefinition(t.workspace), name: "dispatch",
			execute: async () => {
				await write(child, "C", "子会话");
				return { content: [{ type: "text", text: "完成" }], details: undefined };
			},
		}), ["dispatch"]);
		await call(parent, "dispatch", { path: "A", content: "独立任务" });
		expect(paths(parent)).toEqual([]);
		expect(await readFile(join(target, "C"), "utf8")).toBe("子会话");
		expect(paths(child)).toEqual(["C"]);
		await write(child, "C", "下一轮");
		expect(await readFile(join(target, "C"), "utf8")).toBe("下一轮");
	} finally { await t.dispose(); }
}, 8_000);

it.each(["files", "git"])("%s 受信任的并行子代理写入可完整撤销与重做", async (backend) => {
	const t = await setup(backend);
	vi.stubEnv("PI_UNDO_OBSERVED_DELEGATE_TOOLS", "subagent");
	let start!: () => void, resume!: () => void;
	const started = new Promise<void>((resolve) => { start = resolve; });
	const gate = new Promise<void>((resolve) => { resume = resolve; });
	try {
		if (backend === "git") await createGitRepo(t.workspace);
		const parent = await t.open(t.workspace, undefined, (pi) => pi.registerTool({
			...createWriteToolDefinition(t.workspace), name: "subagent",
			execute: async () => {
				start();
				await gate;
				await Promise.all([
					writeFile(join(t.workspace, "A"), "代理 A"),
					writeFile(join(t.workspace, "B"), "代理 B"),
				]);
				return { content: [{ type: "text", text: "两个子代理已完成" }], details: undefined };
			},
		}), ["subagent"]);

		const pending = call(parent, "subagent", { path: "A", content: "并行任务" });
		try {
			await started;
			await expectBlocked(t, "A");
			await expectUnknownBlocked(t);
		} finally {
			resume();
		}
		await pending;
		expect(paths(parent)).toEqual(["A", "B"]);
		await parent.session.prompt("/undo");
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["0", "0"]);
		await parent.session.prompt("/redo");
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["代理 A", "代理 B"]);
	} finally { await t.dispose(); }
}, 10_000);

it("同批并发预检合并尚未开始的路径查询，读现场后到达的调用重新核验", async () => {
	const t = await setup("files");
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", "0");
	const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
	const unused = async (): Promise<never> => { throw new Error("不应开始写入"); };
	const captured = vi.fn(async () => {});
	const writes = new SessionFileWrites(owner, { backend: "files", exactModes: true }, unused, unused, unused, captured);
	writes.enable();
	const check = (toolCallId: string, batch = "同批") => writes.before({ type: "tool_call", toolName: "write", toolCallId,
		input: { path: "A", content: "1" } }, true, AbortSignal.abort(), undefined, ["A", "B"], batch);
	const inspect = vi.spyOn(owner, "localTargets").mockImplementationOnce(async () => {
		await check("迟到");
		return ["A", "B"];
	}).mockResolvedValue(undefined);
	try {
		await Promise.all([check("一"), check("二"), check("三", "另一批")]);
		expect(inspect).toHaveBeenCalledTimes(3);
		expect(captured.mock.calls.map(args => args.at(1)).filter(Boolean)).toEqual([["A", "B"], ["A", "B"]]);
	} finally { await t.dispose(); }
});

it("同一批写入超时后不逐项重排、不补执行，下一批可重试", async () => {
	const t = await setup("files");
	vi.stubEnv("PI_UNDO_TOOL_WAIT_MS", "120");
	try {
		const h = await t.open();
		const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
		const held = await owner.acquireToolFence(undefined, ["A"]);
		const fence = vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence");
		try {
			h.faux.setResponses([fauxAssistantMessage(["A", "B"].map((path) => fauxToolCall("write", { path, content: "被阻塞" })),
				{ stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("一批写入");
			expect(fence).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(h.session.messages)).toMatch(/等待写入锁超时.*PID/);
		} finally { await held.release(); }
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["0", "0"]);
		await write(h, "B", "成功");
		expect(await t.disk("B")).toBe("成功");
	} finally { await t.dispose(); }
});

it("仅显式信任且带只读提示的自定义和 MCP 工具可跳过写锁，混合批次仅保护真实写入", async () => {
	const t = await setup("files");
	const query = "mcp__example__query";
	const fence = vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence");
	try {
		const h = await t.open(t.workspace, undefined, (pi) => {
			for (const name of [query, "lookup", "unknown"]) pi.registerTool({
				...createWriteToolDefinition(t.workspace), name,
				annotations: { readOnlyHint: name !== "unknown" },
				execute: async () => ({ content: [{ type: "text", text: "只读结果" }], details: undefined }),
			});
		}, [query, "lookup", "unknown"]);
		const args = { path: "A", content: "未写入" };
		vi.stubEnv("PI_UNDO_TRUSTED_READ_ONLY_TOOLS", "lookup,unknown");
		await call(h, query, args);
		await call(h, "unknown", args);
		expect(fence.mock.calls.map(([, paths]) => paths)).toEqual([undefined, undefined]);
		fence.mockClear();
		vi.stubEnv("PI_UNDO_TRUSTED_READ_ONLY_TOOLS", "lookup," + query);
		await call(h, query, args);
		expect(JSON.stringify(h.session.messages)).toContain("只读结果");
		expect(fence).not.toHaveBeenCalled();
		h.faux.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: "A" }), fauxToolCall("lookup", args),
			fauxToolCall("write", { path: "B", content: "修改" })], { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
		await h.session.prompt("读取并写入");
		expect(fence.mock.calls.map(([, paths]) => paths)).toEqual([["B"]]);
		expect(paths(h)).toEqual(["B"]);
		await h.session.prompt("/undo");
		expect(await t.disk("B")).toBe("0");
	} finally { await t.dispose(); }
});

it("内置工具搜索和只读 codemode 不持锁，嵌套写入仍须等待并能独立撤销", async () => {
	const t = await setup("files");
	vi.stubEnv("PI_UNDO_TOOL_WAIT_MS", "200");
	try {
		const h = await t.open(t.workspace, undefined, undefined, ["codemode", "tool_search"]);
		const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
		const held = await owner.acquireToolFence(undefined, ["A"]);
		const fence = vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence");
		const nested = { code: 'return await tools.write({ path: "A", content: "嵌套写入" })' };
		try {
			await call(h, "tool_search", { query: "read" });
			await call(h, "codemode", { code: 'await tools.read({ path: "A" }); return "读完"' });
			expect(fence).not.toHaveBeenCalled();
			expect(h.session.messages.filter((m) => m.role === "toolResult").map((m) => m.isError)).toEqual([false, false]);
			await call(h, "codemode", nested);
			expect(fence).toHaveBeenCalledTimes(1);
			expect(fence.mock.calls[0]?.[0]).toMatchObject({ tool: "write" });
			expect(await t.disk("A")).toBe("0");
		} finally { await held.release(); }
		await call(h, "codemode", nested);
		expect(await t.disk("A")).toBe("嵌套写入");
		expect(paths(h)).toEqual(["A"]);
		await h.session.prompt("/undo");
		expect(await t.disk("A")).toBe("0");
	} finally { await t.dispose(); }
});

it.each(["files", "git"])("%s：内置 codemode 同时派发多个目标，不等无关文件锁并保留同文件顺序", async (backend) => {
	const t = await setup(backend);
	vi.stubEnv("PI_UNDO_TOOL_WAIT_MS", "700");
	try {
		const h = await t.open(t.workspace, undefined, undefined, ["codemode"]);
		const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
		const held = await owner.acquireToolFence(undefined, ["隔离"]);
		const fence = vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence");
		try {
			await call(h, "codemode", { code: `
				const results = await Promise.allSettled([
					tools.write({ path: "A", content: "甲" }),
					tools.edit({ path: ${JSON.stringify(join(t.workspace, "B"))}, edits: [{ oldText: "0", newText: "乙" }] }),
					tools.write({ path: "sub/B", content: "丙" })
				]);
				await tools.edit({ path: "A", edits: [{ oldText: "甲", newText: "最终" }] });
				return results;
			` });
			expect(fence.mock.calls.map(([, scope]) => scope)).toEqual(expect.arrayContaining([["A"], [join(t.workspace, "B")], ["sub/B"]]));
			expect(fence.mock.calls.every(([, scope]) => Array.isArray(scope) && scope.length === 1)).toBe(true);
			expect(paths(h), JSON.stringify(h.notices)).toEqual(["A", "B", "sub/B"]);
		} finally { await held.release(); }
		const files = ["A", "B", "sub/B"];
		expect(await Promise.all(files.map(t.disk))).toEqual(["最终", "乙", "丙"]);
		await h.session.prompt("/undo"); expect(await Promise.all(files.map(t.disk))).toEqual(["0", "0", "0"]);
		await h.session.prompt("/redo"); expect(await Promise.all(files.map(t.disk))).toEqual(["最终", "乙", "丙"]);
	} finally { await t.dispose(); }
});

it("codemode 内的单文件等待不占用同批其他目标，完成的目标立即交还", async () => {
	const t = await setup("files");
	const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
	const gate = await owner.acquireToolFence(undefined, ["A"]);
	let task: Promise<void> | undefined, released = false;
	try {
		const h = await t.open(t.workspace, undefined, undefined, ["codemode"]);
		task = call(h, "codemode", { code: 'return await Promise.allSettled([tools.write({path:"A",content:"甲"}), tools.write({path:"B",content:"乙"})])' });
		await vi.waitFor(async () => expect(await t.disk("B")).toBe("乙"), { timeout: 3500 });
		expect(await t.disk("A")).toBe("0");
		await (await owner.acquireToolFence({ deadlineMs: Date.now() + 1000, label: "独立交还" }, ["B"])).release();
		await gate.release(); released = true; await task;
		expect(paths(h)).toEqual(["A", "B"]);
		await h.session.prompt("/undo"); expect(await Promise.all(["A", "B"].map(t.disk))).toEqual(["0", "0"]);
	} finally { if (!released) await gate.release(); await task?.catch(() => {}); await t.dispose(); }
});

it("同根不同文件的真实工具能够并行执行，版本头独立撤回，绝对路径也受保护", async () => {
	const t = await setup("files");
	let start!: () => void, release!: () => void;
	const entered = new Promise<void>((ok) => { start = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let first: Promise<void> | undefined, second: Promise<void> | undefined;
	try {
		const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_call", async (event) => {
			if (event.toolName === "write") { start(); await gate; }
		})), b = await t.open();
		first = write(a, join(t.workspace, "A"), "甲");
		await Promise.race([entered, first.then(() => { throw new Error("工具未执行"); })]);
		second = write(b, "B", "乙");
		expect(await Promise.race([second.then(() => true), delay(3000).then(() => false)])).toBe(true);
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["0", "乙"]);
		release(); await first;
		await a.session.prompt("/undo");
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["0", "乙"]);
		await b.session.prompt("/undo");
		expect(await t.disk("B")).toBe("0");
	} finally { release(); await Promise.allSettled([first, second]); await t.dispose(); }
});

it.each(["write", "edit"])("同文件 %s 在另一窗口预检期间可完成，先落盘的版本可独立撤销、重做", async (name) => {
	const t = await setup("files");
	let start!: () => void, release!: () => void;
	const entered = new Promise<void>((ok) => { start = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let first: Promise<void> | undefined, second: Promise<void> | undefined;
	try {
		await writeFile(join(t.workspace, "A"), "左 右");
		const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_call", async (event) => {
			if (event.toolName === name) { start(); await gate; }
		})), b = await t.open();
		first = call(a, name, { path: join(t.workspace, "A"), ...(name === "write" ? { content: "甲 乙" } :
			{ edits: [{ oldText: "左", newText: "甲" }] }) });
		await Promise.race([entered, first.then(() => { throw new Error("未进入预检"); })]);
		second = call(b, "edit", { path: "A", edits: [{ oldText: "右", newText: "乙" }] });
		expect(await Promise.race([second.then(() => true), delay(3000).then(() => false)])).toBe(true);
		expect(await t.disk("A")).toBe("左 乙");
		release(); await first;
		expect(await t.disk("A")).toBe("甲 乙");
		await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("左 乙");
		await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("左 右");
		await b.session.prompt("/redo"); await a.session.prompt("/redo");
		expect(await t.disk("A")).toBe("甲 乙");
	} finally { release(); await Promise.allSettled([first, second]); await t.dispose(); }
});

it.runIf(literalPaths)("edit 候选拼写与实际文件共用跨窗口锁，等待超时不写入", async () => {
	const t = await setup("files");
	const actual = "shot 1\u202fPM.txt";
	try {
		await writeFile(join(t.workspace, actual), "旧");
		const h = await t.open();
		const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
		const held = await owner.acquireToolFence(undefined, [actual]);
		vi.stubEnv("PI_UNDO_TOOL_WAIT_MS", "200");
		const input = { path: "shot 1 PM.txt", edits: [{ oldText: "旧", newText: "新" }] };
		try {
			await call(h, "edit", input);
			expect(await t.disk(actual)).toBe("旧"); expect(paths(h)).toEqual([]);
			expect(JSON.stringify(h.session.messages)).toContain("等待写入锁超时");
		} finally { await held.release(); }
		await call(h, "edit", input); expect(paths(h)).toEqual([actual]);
		await h.session.prompt("/undo"); expect(await t.disk(actual)).toBe("旧");
	} finally { await t.dispose(); }
});

it.runIf(literalPaths)("codemode 的 edit 等待候选锁后重新选择，精确拼写优先且不认领另一窗口的文件", async () => {
	const t = await setup("files");
	try {
		const path = "shot 1 PM.txt", alternative = "shot 1\u202fPM.txt";
		await writeFile(join(t.workspace, alternative), "旧");
		const h = await t.open(t.workspace, undefined, undefined, ["codemode"]);
		const acquire = WorkspaceOwnership.prototype.acquireToolFence;
		vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence").mockImplementationOnce(async function (this: WorkspaceOwnership, ...args) {
			await writeFile(join(t.workspace, path), "旧文件");
			return acquire.apply(this, args);
		});
		await call(h, "codemode", { code: 'return await tools.edit({path: "shot 1 PM.txt", edits: [{oldText: "旧", newText: "新"}]})' });
		expect(paths(h)).toEqual([path]); expect(await t.disk(path)).toBe("新文件");
		await h.session.prompt("/undo"); expect(await t.disk(path)).toBe("旧文件"); expect(await t.disk(alternative)).toBe("旧");
	} finally { await t.dispose(); }
});

it.runIf(literalPaths)("同批候选拼写与精确拼写按调用顺序执行，保留首尾版本", async () => {
	const t = await setup("files");
	try {
		const actual = "shot 1\u202fPM.txt";
		await writeFile(join(t.workspace, actual), "旧");
		const h = await t.open();
		h.faux.setResponses([fauxAssistantMessage([
			fauxToolCall("edit", { path: "shot 1 PM.txt", edits: [{ oldText: "旧", newText: "中" }] }),
			fauxToolCall("edit", { path: actual, edits: [{ oldText: "中", newText: "新" }] }),
			fauxToolCall("write", { path: "B", content: "另一份" }),
		], { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
		await h.session.prompt("连续修改");
		expect(await t.disk(actual)).toBe("新"); expect(paths(h)).toEqual(["B", actual]);
		await h.session.prompt("/undo"); expect(await t.disk(actual)).toBe("旧"); expect(await t.disk("B")).toBe("0");
		await h.session.prompt("/redo"); expect(await t.disk(actual)).toBe("新");
	} finally { await t.dispose(); }
});

it.each(["write", "edit"])("同文件 %s 的锁外预演过期时，拒绝全文覆盖或重匹配独立片段", async (tool) => {
	const t = await setup("files");
	let start!: () => void, release!: () => void;
	const entered = new Promise<void>((ok) => { start = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let first: Promise<void> | undefined;
	try {
		await writeFile(join(t.workspace, "A"), "左 右");
		const a = await t.open(), b = await t.open();
		const acquire = WorkspaceOwnership.prototype.acquireToolFence;
		const read = vi.spyOn(FileVersions.prototype, "head");
		vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence").mockImplementationOnce(async function (this: WorkspaceOwnership, ...args) {
			start(); await gate;
			return acquire.apply(this, args);
		});
		first = call(a, tool, tool === "write" ? { path: "A", content: "过期" } :
			{ path: "A", edits: [{ oldText: "左", newText: "甲" }] });
		await Promise.race([entered, first.then(() => { throw new Error("未准备文件写入"); })]);
		expect(read).toHaveBeenCalledWith("A");
		await write(b, "A", "左 乙");
		release(); await first;
		if (tool === "write") {
			expect(paths(a)).toEqual([]);
			expect(a.session.messages.filter((m) => m.role === "toolResult" && m.isError)).toHaveLength(1);
		} else {
			expect(paths(a)).toEqual(["A"]);
			expect(await t.disk("A")).toBe("甲 乙");
			await a.session.prompt("/undo");
		}
		expect(await t.disk("A")).toBe("左 乙");
		await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("左 右");
	} finally { release(); await first?.catch(() => {}); await t.dispose(); }
});

it("两个窗口同时编辑同一文件的不同片段，实际顺序下均可独立撤销", async () => {
	const t = await setup("files");
	try {
		const a = await t.open(), b = await t.open();
		await writeFile(join(t.workspace, "A"), "左\n右\n");
		await Promise.all([
			call(a, "edit", { path: "A", edits: [{ oldText: "左", newText: "甲" }] }),
			call(b, "edit", { path: "A", edits: [{ oldText: "右", newText: "乙" }] }),
		]);
		expect(await t.disk("A")).toBe("甲\n乙\n");
		const diagnostics = [a, b].map((h) => ({
			notices: h.notices,
			barriers: h.session.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === "pi-undo:barrier"),
		}));
		expect([paths(a), paths(b)], JSON.stringify(diagnostics)).toEqual([["A"], ["A"]]);
		await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("左\n乙\n");
		await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("左\n右\n");
		await b.session.prompt("/redo"); expect(await t.disk("A")).toBe("左\n乙\n");
		await a.session.prompt("/redo"); expect(await t.disk("A")).toBe("甲\n乙\n");
	} finally { await t.dispose(); }
});

it.each(["undo", "redo"])("同根 /%s 的 A 事务停在 PREPARED，另一会话可启动、提交 B 并写入其他文件", async (action) => {
	const t = await setup("files");
	let start!: () => void, release!: () => void;
	const entered = new Promise<void>((ok) => { start = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let first: Promise<void> | undefined;
	try {
		const a = await t.open(), b = await t.open();
		await write(a, "A", "甲"); await write(b, "B", "乙");
		if (action === "redo") { await a.session.prompt("/undo"); await b.session.prompt("/undo"); }
		const original = JournalStore.prototype.prepare;
		vi.spyOn(JournalStore.prototype, "prepare").mockImplementationOnce(async function (this: JournalStore, descriptor, plan) {
			await original.call(this, descriptor, plan);
			start(); await gate;
		});
		first = a.session.prompt("/" + action);
		await Promise.race([entered, first.then(() => { throw new Error("未开始 A 事务"); })]);
		await expectOnlyTargetBlocked(t, "A");
		await b.session.prompt("/" + action);
		expect(b.notices.at(-1)?.text).toContain("ok files:1");
		expect(await t.disk("B")).toBe(action === "undo" ? "0" : "乙");
		const c = await t.open();
		expect(c.runtime().controller.history().locked).toBe(false);
		await write(c, "C", "丙"); expect(paths(c)).toEqual(["C"]);
		release(); await first;
		expect(a.notices.at(-1)?.text).toContain("ok files:1");
		expect(await t.disk("A")).toBe(action === "undo" ? "0" : "甲");
		await c.session.prompt("/undo"); await expect(t.disk("C")).rejects.toMatchObject({ code: "ENOENT" });
	} finally { release(); await first?.catch(() => {}); await t.dispose(); }
});

it("同文件撤销和重做可并行规划，提交时按最新版本保留各自的片段", async () => {
	const t = await setup("files");
	try {
		await writeFile(join(t.workspace, "A"), "甲0\n乙0\n");
		const a = await t.open(), b = await t.open();
		await write(a, "A", "甲1\n乙0\n"); await write(b, "A", "甲1\n乙1\n");
		const plan = RestoreEngine.prototype.plan;
		for (const action of ["undo", "redo"]) {
			let ready!: () => void, started = 0;
			const both = new Promise<void>((ok) => { ready = ok; });
			const hook = vi.spyOn(RestoreEngine.prototype, "plan").mockImplementation(async function (this: RestoreEngine, ...args) {
				if (args[2]?.includes("A") && !args[3]) {
					if (++started === 2) ready();
					await Promise.race([both, delay(1500).then(() => { throw new Error("第二个窗口无法进入规划"); })]);
				}
				return plan.apply(this, args);
			});
			await Promise.all([a.session.prompt("/" + action), b.session.prompt("/" + action)]);
			hook.mockRestore();
			expect(started).toBeGreaterThanOrEqual(2);
			for (const h of [a, b]) expect(h.notices.at(-1)?.text).toContain("ok files:1");
			expect(await t.disk("A")).toBe(action === "undo" ? "甲0\n乙0\n" : "甲1\n乙1\n");
		}
	} finally { await t.dispose(); }
});

it("撤销在锁外合成片段期间允许同文件提交，过期计划不得复活另一窗口已撤销的内容", async () => {
	const t = await setup("files");
	let start!: () => void, release!: () => void;
	const entered = new Promise<void>((ok) => { start = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let first: Promise<void> | undefined;
	try {
		const a = await t.open(), b = await t.open();
		await writeFile(join(t.workspace, "A"), "左\n右\n");
		await write(a, "A", "甲\n右\n"); await write(b, "A", "甲\n乙\n");
		const rebase = FileVersions.prototype.rebase;
		vi.spyOn(FileVersions.prototype, "rebase").mockImplementationOnce(async function (this: FileVersions, ...args) {
			const result = await rebase.apply(this, args);
			start(); await gate;
			return result;
		});
		first = a.session.prompt("/undo");
		await Promise.race([entered, first.then(() => { throw new Error("没有进入片段合成"); })]);
		await b.session.prompt("/undo"); expect(b.notices.at(-1)?.text).toContain("ok files:1");
		expect(await t.disk("A")).toBe("甲\n右\n");
		release(); await first;
		expect(a.notices.at(-1)?.text).toContain("ok files:1"); expect(await t.disk("A")).toBe("左\n右\n");
	} finally { release(); await first?.catch(() => {}); await t.dispose(); }
});

it("重启恢复在读游标期间不占同文件租约，提交前拒绝插入的新版本", async () => {
	const t = await setup("files");
	let start!: () => void, release!: () => void;
	const entered = new Promise<void>((ok) => { start = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let restart: Promise<SdkHarness> | undefined;
	try {
		const a = await t.open(), b = await t.open();
		await write(a, "A", "甲");
		const file = a.session.sessionFile!;
		const failure = vi.spyOn(JournalStore.prototype, "markCommitted").mockRejectedValueOnce(new Error("模拟提交中断"));
		await a.session.prompt("/undo"); failure.mockRestore(); await t.close(a);
		const inspect = journalModule.inspectCursorMarkers;
		vi.spyOn(journalModule, "inspectCursorMarkers").mockImplementationOnce(async (...args) => {
			const cursor = await inspect(...args);
			start(); await gate;
			return cursor;
		});
		restart = t.open(t.workspace, file);
		await Promise.race([entered, restart.then(() => { throw new Error("未进入恢复预读"); })]);
		vi.stubEnv("PI_UNDO_TOOL_WAIT_MS", "750");
		await write(b, "A", "乙"); expect(await t.disk("A")).toBe("乙");
		release();
		const again = await restart;
		expect(again.runtime().controller.history().locked).toBe(true);
		expect(await t.disk("A")).toBe("乙");
	} finally { release(); await restart?.catch(() => {}); await t.dispose(); }
});

it("重启补交 A 的事务期间可独立撤销 B，另一窗口不会把恢复中的事务当成遗留", async () => {
	const t = await setup("files");
	let start!: () => void, release!: () => void;
	const entered = new Promise<void>((ok) => { start = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let restart: Promise<SdkHarness> | undefined;
	try {
		const a = await t.open(), b = await t.open();
		await write(a, "A", "甲"); await write(b, "B", "乙");
		const file = a.session.sessionFile!;
		const failure = vi.spyOn(JournalStore.prototype, "markCommitted").mockRejectedValueOnce(new Error("模拟最终提交失败"));
		await a.session.prompt("/undo");
		expect(a.runtime().controller.history().locked).toBe(true);
		failure.mockRestore(); await t.close(a);
		const settle = JournalStore.prototype.settleRecovery;
		const replay = vi.spyOn(JournalStore.prototype, "settleRecovery").mockImplementationOnce(async function (this: JournalStore, ...args) {
			start(); await gate;
			return settle.apply(this, args);
		});
		restart = t.open(t.workspace, file);
		await Promise.race([entered, restart.then(() => { throw new Error("没有重放 A 的事务"); })]);
		await expectOnlyTargetBlocked(t, "A");
		await b.session.prompt("/undo");
		expect(await t.disk("B")).toBe("0");
		const other = await t.open();
		expect(other.runtime().controller.history().locked).toBe(false);
		release();
		const again = await restart;
		expect(replay).toHaveBeenCalledTimes(1);
		await again.session.prompt("/redo"); await b.session.prompt("/redo");
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["甲", "乙"]);
	} finally { release(); await restart?.catch(() => {}); await t.dispose(); }
});

it("两个原会话同时重启时，共享日志目录里的 A、B 两份遗留事务能独立恢复", async () => {
	const t = await setup("files");
	let release!: () => void;
	const gate = new Promise<void>((ok) => { release = ok; });
	let restarts: Promise<SdkHarness>[] = [];
	try {
		const a = await t.open(), b = await t.open();
		await write(a, "A", "甲"); await write(b, "B", "乙");
		const files = [a.session.sessionFile!, b.session.sessionFile!];
		const failure = vi.spyOn(JournalStore.prototype, "markCommitted").mockRejectedValue(new Error("模拟提交中断"));
		for (const h of [a, b]) {
			await h.session.prompt("/undo");
			expect(h.runtime().controller.history().locked).toBe(true);
			await t.close(h);
		}
		failure.mockRestore();
		const journal = new JournalStore({ transactionsRoot: join(t.sessionDir, ".pi-undo", "transactions") });
		const pending = await journal.loadPending();
		expect(pending).toHaveLength(2);
		const settle = JournalStore.prototype.settleRecovery;
		const replay = vi.spyOn(JournalStore.prototype, "settleRecovery").mockImplementation(async function (this: JournalStore, ...args) {
			await gate;
			return settle.apply(this, args);
		});
		restarts = files.map((file) => t.open(t.workspace, file));
		await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(2), { timeout: 3_000 });
		expect(replay.mock.calls.map(([id]) => id).sort()).toEqual(pending.map((item) => item.descriptor.opId).sort());
		release();
		const resumed = await Promise.all(restarts);
		expect(await journal.loadPending()).toEqual([]);
		for (const h of resumed) {
			expect(h.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			await h.session.prompt("/redo");
		}
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["甲", "乙"]);
	} finally { release(); await Promise.allSettled(restarts); await t.dispose(); }
});

it("独立项目的 Bash 能在另一项目写入期间完成执行和自动结算", async () => {
	const t = await setup("files"), otherRoot = join(t.root, "另一个项目");
	await mkdir(otherRoot);
	let entered!: () => void, release!: () => void;
	const ready = new Promise<void>((ok) => { entered = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let active: Promise<void> | undefined, shell: Promise<void> | undefined, independent: Promise<void> | undefined;
	try {
		const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_call", async (e) => {
			if (e.toolName === "write") { entered(); await gate; }
		})), b = await t.open(otherRoot);
		active = write(a, "A", "甲");
		await Promise.race([ready, active.then(() => { throw new Error("未进入工具"); })]);
		independent = write(b, "中文 文件.txt", "乙");
		expect(await Promise.race([independent.then(() => true), delay(3000).then(() => false)])).toBe(true);
		expect(await t.disk("A")).toBe("0");
		expect(await readFile(join(otherRoot, "中文 文件.txt"), "utf8")).toBe("乙");
		shell = call(b, "bash", { command: "printf 1 > X" });
		expect(await Promise.race([shell.then(() => true), delay(3000).then(() => false)])).toBe(true);
		expect(paths(b)).toEqual(["X"]);
		expect(await t.disk("A")).toBe("0");
		release(); await active;
		expect(await t.disk("A")).toBe("甲");
		expect(await readFile(join(otherRoot, "X"), "utf8")).toBe("1");
	} finally { release(); await Promise.allSettled([active, independent, shell]); await t.dispose(); }
});

it.each(["files", "git"])("%s 长 Bash 不阻塞独立项目的写入和 Bash，两个窗口分别直接撤销", async (backend) => {
	const t = await setup(backend), otherRoot = join(t.root, "独立项目");
	await mkdir(otherRoot);
	let start!: () => void, release!: () => void;
	const ready = new Promise<void>((ok) => { start = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let long: Promise<void> | undefined, work: Promise<void> | undefined;
	try {
		const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_call", async (event) => {
			if (event.toolName === "bash") { start(); await gate; }
		})), b = await t.open(otherRoot);
		long = call(a, "bash", { command: "printf 甲 > A" });
		await Promise.race([ready, long.then(() => { throw new Error("未进入 Bash"); })]);
		work = write(b, "A", "乙").then(() => call(b, "bash", { command: "printf 丙 > A" }));
		expect(await Promise.race([work.then(() => true), delay(5000).then(() => false)])).toBe(true);
		expect(await t.disk("A")).toBe("0");
		expect(await readFile(join(otherRoot, "A"), "utf8")).toBe("丙");
		release(); await long;
		for (const h of [a, b]) {
			expect(paths(h)).toEqual(["A"]);
			await h.session.prompt("/undo");
		}
		expect(await t.disk("A")).toBe("0");
		expect(await readFile(join(otherRoot, "A"), "utf8")).toBe("乙");
	} finally { release(); await Promise.allSettled([long, work]); await t.dispose(); }
});

it("嵌套 Bash 执行后遇到一次快照撕裂，只重采现场，不重跑命令或认领外部变化", async () => {
	const t = await setup("git");
	try {
		await writeFile(join(t.workspace, ".DS_Store"), "旧");
		const h = await t.open(t.workspace, undefined, undefined, ["codemode"]);
		const original = GitRunner.prototype.run;
		let injected = false;
		vi.spyOn(GitRunner.prototype, "run").mockImplementation(async function (this: GitRunner, args, options) {
			const result = await original.call(this, args, options);
			// 私有树已生成、现场叶子尚未复核时，模拟 Finder 改写目录元数据。
			if (!injected && options?.cwd === t.workspace && args.includes("write-tree") && await t.disk("A") === "0X") {
				injected = true;
				await writeFile(join(t.workspace, ".DS_Store"), "外部变化");
			}
			return result;
		});
		await call(h, "codemode", { code: 'return await tools.bash({ command: "printf X >> A" })' });
		expect(injected).toBe(true);
		expect(await t.disk("A")).toBe("0X");
		expect(paths(h), JSON.stringify(h.notices)).toEqual(["A"]);
		await h.session.prompt("/undo");
		expect(await t.disk("A")).toBe("0");
		expect(await t.disk(".DS_Store")).toBe("外部变化");
	} finally { await t.dispose(); }
});

it.each([
	{ stage: "before", notice: "执行前采集失败", observations: Array(5).fill("0") },
	{ stage: "after", notice: "执行后采集失败", observations: ["0", ...Array(5).fill("0X")] },
	{ stage: "compare", notice: "快照差异计算失败", observations: ["0", "0X"] },
])("工具快照 $stage 持续失败不跨窗口补采，诊断不泄露异常原文", async ({ stage, notice, observations }) => {
	const t = await setup("files");
	try {
		const h = await t.open();
		const original = FilesystemSnapshotStore.prototype.capture, seen: string[] = [];
		vi.spyOn(FilesystemSnapshotStore.prototype, "capture").mockImplementation(async function (this: FilesystemSnapshotStore, topology, scope, options) {
			if (!options?.onWorkspaceObserved && (scope === undefined || (scope.length === 1 && scope[0] === "A"))) {
				const value = await t.disk("A");
				seen.push(value);
				if (stage === "before" || (stage === "after" && value !== "0")) {
					throw new SnapshotStoreError("capture_failed", "不应输出的现场路径");
				}
			}
			return original.call(this, topology, scope, options);
		});
		const plan = vi.spyOn(RestoreEngine.prototype, "plan");
		if (stage === "compare") plan.mockRejectedValue(new Error("不应输出的现场路径"));
		await call(h, "bash", { command: "printf X >> A" });
		expect(seen).toEqual(observations);
		plan.mockRestore();
		expect(await t.disk("A")).toBe("0X");
		expect(paths(h), JSON.stringify(h.notices)).toEqual(["A"]);
		expect(h.notices.at(-1)?.text).toContain(notice);
		expect(JSON.stringify(h.notices)).not.toContain("不应输出的现场路径");
		const diagnostic = join(t.sessionDir, ".pi-undo", "diagnostics", h.session.sessionManager.getSessionId() + "-settlement-diagnostic.json");
		await vi.waitFor(async () => {
			const raw = await readFile(diagnostic, "utf8");
			expect(raw).not.toContain("不应输出的现场路径");
			expect(JSON.parse(raw).settlement).toMatchObject({
				failureCode: "opaque_capture_failed", toolSnapshot: stage === "compare" ? { stage } : { stage, failureCode: "capture_failed" },
			});
		});
		vi.restoreAllMocks();
		await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
		await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("0X");
	} finally { await t.dispose(); }
});

function interceptSnapshots(backend: string, check: (scope?: readonly string[]) => Promise<void>) {
	if (backend === "git") {
		const observe = SnapshotStore.prototype.observe;
		vi.spyOn(SnapshotStore.prototype, "observe").mockImplementation(async function (this: SnapshotStore, ...args) {
			await check(args[1]); return observe.apply(this, args);
		});
	} else {
		const store = FilesystemSnapshotStore.prototype, capture = store.capture, baseline = store.captureBaseline;
		vi.spyOn(store, "capture").mockImplementation(async function (this: FilesystemSnapshotStore, ...args) {
			await check(args[1]); return capture.apply(this, args);
		});
		vi.spyOn(store, "captureBaseline").mockImplementation(async function (this: FilesystemSnapshotStore, ...args) {
			await check(args[2]); return baseline.apply(this, args);
		});
	}
}

it.each(["files", "git"].flatMap(backend => ["bash", "codemode"].map(tool => ({ backend, tool }))))(
	"$backend $tool 工具写后和轮末快照都持续失败，仍从原始回执发布一次可重做的检查点", async ({ backend, tool }) => {
	const t = await setup(backend);
	try {
		let h = await t.open(t.workspace, undefined, undefined, ["codemode"]);
		let failures = 0;
		interceptSnapshots(backend, async () => {
			if (await t.disk("A") !== "0") {
				failures++;
				throw new SnapshotStoreError("capture_failed", "写后读取持续受干扰");
			}
		});
		await call(h, tool, tool === "bash" ? { command: "printf X >> A" }
			: { code: 'return await tools.bash({ command: "printf X >> A" })' });
		vi.restoreAllMocks();
		expect(failures).toBeGreaterThan(0);
		expect(await t.disk("A")).toBe("0X");
		expect(h.runtime().controller.isHistoryPaused!(), JSON.stringify(h.notices)).toBe(false);
		expect(paths(h)).toEqual(["A"]);
		await expectSettlement(t.sessionDir, h, { outcome: "ok", changedFiles: 1, toolSnapshot: { stage: "after" },
			captureStats: { after: { failed: 1 }, settled: { failed: 1 }, receipt: { failed: 0 } } });
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		expect((await h.runtime().diffSource!.loadManifest(cp.afterManifestId)).scopePaths).toEqual(["A"]);
		const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
		expect(h.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
		await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("0X");
	} finally { await t.dispose(); }
});

it.each(["files", "git"].flatMap(backend => [false, true].map(local => ({ backend, local }))))(
	"$backend 只有脚本候选时保留工具观察供确认，局部复核也失败=$local", async ({ backend, local }) => {
	const t = await setup(backend);
	try {
		const seen: (readonly string[] | undefined)[] = [];
		let h = await t.open(t.workspace, undefined, pi => pi.on("tool_result", async e => {
			if (e.toolName !== "bash") return;
			await writeFile(join(t.workspace, "B"), "外部变化");
			interceptSnapshots(backend, async scope => {
				seen.push(scope);
				if (local || !scope) throw new SnapshotStoreError("capture_failed", "现场重复读取失败");
			});
		}));
		await call(h, "bash", { command: "printf XX | tr X Q >> A" });
		vi.restoreAllMocks();
		expect(seen.length).toBeGreaterThan(0);
		for (const scope of seen) expect(scope).toEqual(["A"]);
		expect(h.runtime().controller.isHistoryPaused!(), JSON.stringify(h.notices)).toBe(false);
		expect(paths(h)).toEqual([]);
		const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
		const preview = h.runtime().controller.manualPreview!();
		expect(preview?.files).toEqual([{ path: "A", status: "修改" }]);
		await h.session.prompt(`/undo ${preview!.id} all`);
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["0", "外部变化"]);
		await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("0QQ");
	} finally { await t.dispose(); }
});

it.each(["替换", "隐藏"])("写后连续采集失败时，%s的文件不能凭旧回执直接发布", async kind => {
	const t = await setup("files");
	try {
		const h = await t.open(t.workspace, undefined, pi => pi.on("tool_result", async e => {
			if (e.toolName !== "write") return;
			if (kind === "替换") {
				await writeFile(join(t.root, "替身"), "本轮");
				await rename(join(t.root, "替身"), join(t.workspace, "A"));
			} else await writeFile(join(t.workspace, ".gitignore"), "A\n");
			vi.spyOn(FilesystemSnapshotStore.prototype, "captureBaseline").mockRejectedValue(new SnapshotStoreError("capture_failed", "繁忙"));
			vi.spyOn(FilesystemSnapshotStore.prototype, "capture").mockRejectedValue(new Error("无法读取"));
		}));
		const patch = vi.spyOn(FilesystemSnapshotStore.prototype, "patchFileImages");
		await write(h, "A", "本轮");
		expect(patch).not.toHaveBeenCalled();
		expect(h.runtime().controller.isHistoryPaused!()).toBe(true);
		expect(paths(h)).toBeUndefined();
		expect(await t.disk("A")).toBe("本轮");
	} finally { await t.dispose(); }
});

it("混合轮次复核反复遇到扫描竞争，自动保留独立写入，不认领脚本产物", async () => {
	const t = await setup("files");
	try {
		const original = FilesystemSnapshotStore.prototype.capture;
		let failures = 0;
		let h = await t.open(t.workspace, undefined, pi => pi.on("tool_result", e => {
			if (e.toolName !== "bash") return;
			vi.spyOn(FilesystemSnapshotStore.prototype, "capture").mockImplementation(async function (this: FilesystemSnapshotStore, topology, scope, options) {
				if (!scope || scope.includes("B")) {
					failures++;
					throw new SnapshotStoreError("capture_failed", "模拟脚本候选持续变动");
				}
				return original.call(this, topology, scope, options);
			});
		}));
		const calls = [fauxToolCall("write", { path: "A", content: "本轮" }),
			fauxToolCall("bash", { command: "printf XX | tr X Q > B" })];
		h.faux.setResponses(calls.map(c => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("混合修改"); vi.restoreAllMocks();
		expect(failures).toBe(6);
		expect(paths(h), JSON.stringify(h.notices)).toEqual(["A"]);
		await expectSettlement(t.sessionDir, h, { outcome: "ok", failureCode: "settled_capture_failed", unverifiedCount: 1,
			captureStats: { review: { total: 1, firstFailures: 1, retries: 5, failed: 1 }, receipt: { total: 1, failed: 0 } } });
		const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
		await h.session.prompt("/undo");
		expect(h.notices.at(-1)?.text).toMatch(/partial files:1.*1 项/);
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["0", "QQ"]);
		await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("本轮");
	} finally { await t.dispose(); }
});

it("混合轮次结算快照不可用，重启只撤回独立回执并报告未核验脚本产物", async () => {
	const t = await setup("files");
	try {
		let h = await t.open(t.workspace, undefined, pi => pi.on("tool_result", e => {
			if (e.toolName === "bash") vi.spyOn(FilesystemDiscovery.prototype, "discover").mockRejectedValue(new Error("结算不可用"));
		}));
		await write(h, "上一轮", "保留");
		const calls = [fauxToolCall("write", { path: "A", content: "本轮" }),
			fauxToolCall("bash", { command: "printf XX | tr X Q > B" })];
		h.faux.setResponses(calls.map(c => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("混合修改"); vi.restoreAllMocks();
		expect(h.notices.some(n => n.text.includes("下一条消息前运行 /undo"))).toBe(true);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(true);
		const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
		await h.session.prompt("/undo");
		expect(h.notices.at(-1)?.text, JSON.stringify(h.notices)).toMatch(/partial files:1.*1 项/);
		expect(await Promise.all([t.disk("A"), t.disk("B"), t.disk("上一轮")])).toEqual(["0", "QQ", "保留"]);
		await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("本轮");
	} finally { await t.dispose(); }
});

it("中断回执逐文件复核：时间变化仍可恢复，替换和删除不重建，不影响上一轮", async () => {
	const t = await setup("files");
	const pending = async () => (await readdir(join(t.sessionDir, ".pi-undo"))).filter(n => n.startsWith("tool-progress-"));
	try {
		let h = await t.open();
		await write(h, "上一轮", "旧");
		expect(await pending()).toEqual([]);
		const fail = vi.spyOn(FilesystemDiscovery.prototype, "discover").mockRejectedValue(new Error("模拟基线与结算都不可用"));
		const steps = ["A", "B", "C"].map(path => fauxToolCall("write", { path, content: "本轮" }));
		h.faux.setResponses([fauxAssistantMessage(steps, { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
		try { await h.session.prompt("分开核验"); } finally { fail.mockRestore(); }
		expect(h.runtime().controller.isHistoryPaused!()).toBe(true);
		const file = h.session.sessionFile!; await t.close(h);
		expect(await pending()).toHaveLength(1);
		await utimes(join(t.workspace, "A"), new Date(), new Date(Date.now() + 5000));
		await writeFile(join(t.root, "换入"), "本轮"); await rename(join(t.root, "换入"), join(t.workspace, "B"));
		await unlink(join(t.workspace, "C"));
		h = await t.open(t.workspace, file); await h.session.prompt("/undo");
		expect(h.notices.at(-1)?.text, JSON.stringify(h.notices)).toMatch(/partial files:1.*2 项/);
		expect(await t.disk("A")).toBe("0"); expect(await pending()).toEqual([]);
		await h.session.prompt("/undo"); await expect(t.disk("上一轮")).rejects.toMatchObject({ code: "ENOENT" });
		await h.session.prompt("/redo"); await h.session.prompt("/redo");
		expect(await Promise.all(["A", "B", "上一轮"].map(t.disk))).toEqual(["本轮", "本轮", "旧"]);
		await expect(t.disk("C")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await outcomes(t.sessionDir, h)).toMatchObject({
			undo: { files: 1, partial: 1, retainedItems: 2, changedFiles: 2, sessionOnly: 0 },
			redo: { files: 1, partial: 1, retainedItems: 2, changedFiles: 2, sessionOnly: 0 },
		});
	} finally { await t.dispose(); }
});

it.each(["write", "bash"])("同字节外部替换后再由 %s 改写，撤回新写入不能重新授权旧版本", async tool => {
	const t = await setup("files");
	try {
		const h = await t.open();
		await write(h, "A", "one");
		await writeFile(join(t.root, "换入"), "one"); await rename(join(t.root, "换入"), join(t.workspace, "A"));
		if (tool === "write") await write(h, "A", "two");
		else await call(h, "bash", { command: "printf two > A" });
		await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("one");
		await refuses(h, "undo", "write_conflict"); expect(await t.disk("A")).toBe("one");
		expect(await outcomes(t.sessionDir, h)).toMatchObject({ undo: { files: 1, failed: 1, changedFiles: 1 } });
	} finally { await t.dispose(); }
});

it("纯对话与被后续写入遮盖的版本分别统计，不计入文件恢复", async () => {
	const t = await setup("files");
	try {
		const a = await t.open(), b = await t.open();
		await write(a, "A", "甲"); await write(b, "A", "乙");
		a.faux.setResponses([fauxAssistantMessage("回答")]); await a.session.prompt("纯对话");
		await a.session.prompt("/undo"); expect(a.notices.at(-1)?.text).toContain("仅切换对话");
		await a.session.prompt("/undo"); expect(a.notices.at(-1)?.text).toContain("生效状态");
		expect(await t.disk("A")).toBe("乙");
		expect(await outcomes(t.sessionDir, a)).toMatchObject({ undo: { files: 0, changedFiles: 0, versionOnly: 1, sessionOnly: 1, failed: 0 } });
	} finally { await t.dispose(); }
});

it.each([false, true])("百次 Bash 长轮次：第 81 次写后采集持续失败=%s，重启后撤销重做全部已核验文件", async persistent => {
	const t = await setup("files");
	try {
		let h = await t.open();
		await write(h, "A", "上一轮");
		const names = Array.from({ length: 100 }, (_, i) => "F" + String(i + 1).padStart(3, "0"));
		const original = FilesystemSnapshotStore.prototype.capture;
		let failures = 0, completed = 0, burst = 0;
		const baseline = FilesystemSnapshotStore.prototype.captureBaseline;
		let settlementFailures = 0;
		const settle = vi.spyOn(FilesystemSnapshotStore.prototype, "captureBaseline").mockImplementation(async function (this: FilesystemSnapshotStore, topology, before, scope, options) {
			if (!persistent && !options?.onWorkspaceObserved && settlementFailures < 4) {
				settlementFailures++;
				throw Object.assign(new Error("模拟结算阶段文件繁忙"), { code: "EBUSY" });
			}
			return baseline.call(this, topology, before, scope, options);
		});
		const fault = vi.spyOn(FilesystemSnapshotStore.prototype, "capture").mockImplementation(async function (this: FilesystemSnapshotStore, topology, scope, options) {
			// 排除多文件输入基线扩展，只向 Bash 的写前、写后采集注入故障。
			if (!options?.onWorkspaceObserved && (!scope || scope.length === 1)) {
				const inject = persistent ? !scope && failures < 5 && await t.disk("F081").catch(() => "") === "QQ"
					: completed % 20 < 2 && burst < 3;
				if (inject) {
					burst++; failures++;
					throw new SnapshotStoreError("capture_failed", "模拟连续采集失败");
				}
				burst = 0; completed++;
			}
			return original.call(this, topology, scope, options);
		});
		const calls = names.map(path => fauxAssistantMessage(fauxToolCall("bash", {
			command: persistent && path === "F081" ? "printf XX | tr X Q > F081" : "printf " + path + " > " + path,
		}), { stopReason: "toolUse" }));
		h.faux.setResponses([...calls, fauxAssistantMessage("完成")]);
		await h.session.prompt("分批生成一百个文件");
		fault.mockRestore(); settle.mockRestore();
		expect(failures).toBe(persistent ? 5 : 60);
		expect(settlementFailures).toBe(persistent ? 0 : 4);
		const verified = names.filter(p => !persistent || p !== "F081");
		const recovered = { total: 100, firstFailures: 10, retries: 30, failed: 0 };
		await expectSettlement(t.sessionDir, h, { outcome: "ok", changedFiles: verified.length,
			...(persistent ? { unverifiedCount: 1, captureStats: { after: { firstFailures: 1, retries: 4, failed: 1 } } }
				: { captureStats: { before: recovered, after: recovered, settled: { total: 1, firstFailures: 1, retries: 4, failed: 0 } } }) });
		expect(paths(h), JSON.stringify(h.notices)).toEqual(verified);
		const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
		await h.session.prompt("/undo");
		expect(h.notices.at(-1)?.text, JSON.stringify(h.notices)).toContain(persistent ? "partial files:99" : "ok files:100");
		if (persistent) expect(await t.disk("F081")).toBe("QQ");
		for (const path of verified) await expect(t.disk(path)).rejects.toMatchObject({ code: "ENOENT" });
		await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
		await h.session.prompt("/redo"); await h.session.prompt("/redo");
		expect(await t.disk("A")).toBe("上一轮");
		if (persistent) expect(await t.disk("F081")).toBe("QQ");
		expect(await Promise.all(verified.map(t.disk))).toEqual(verified);
	} finally { await t.dispose(); }
}, 180_000);

it.each(["Bash 在前", "写工具在前", "嵌套"])("%s：内置 Bash 不因混合已知工具或 codemode 退回全局", async (kind) => {
	const t = await setup("files"), otherRoot = join(t.root, "独立项目");
	await mkdir(otherRoot);
	const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), otherRoot);
	const held = await owner.acquireToolFence(undefined, ["A"]);
	vi.stubEnv("PI_UNDO_TOOL_WAIT_MS", "500");
	try {
		const h = await t.open(t.workspace, undefined, undefined, ["codemode"]);
		if (kind === "嵌套") await call(h, "codemode", { code: 'return await tools.bash({ command: "printf 新 > B" })' });
		else {
			const tools = [fauxToolCall("bash", { command: "printf 新 > B" }), fauxToolCall("write", { path: "A", content: "写" })];
			if (kind === "写工具在前") tools.reverse();
			h.faux.setResponses([fauxAssistantMessage(tools, { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("写入并生成文件");
			expect(await t.disk("A")).toBe("写");
		}
		expect(await t.disk("B")).toBe("新");
		expect(paths(h)).toEqual(kind === "嵌套" ? ["B"] : ["A", "B"]);
	} finally { await held.release(); await t.dispose(); }
});

it("同名自定义 bash 和混合未知工具不再等待其它窗口的局部锁", async () => {
	const t = await setup("files"), otherRoot = join(t.root, "独立项目");
	await mkdir(otherRoot);
	const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), otherRoot);
	const held = await owner.acquireToolFence(undefined, ["A"]);
	vi.stubEnv("PI_UNDO_TOOL_WAIT_MS", "150");
	try {
		const custom = (name: string) => (pi: ExtensionAPI) => pi.registerTool({ ...createWriteToolDefinition(t.workspace), name });
		const h = await t.open(t.workspace, undefined, custom("bash"));
		await call(h, "bash", { path: "A", content: "覆盖" });
		const mixed = await t.open(t.workspace, undefined, custom("custom"), ["custom"]);
		mixed.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "printf 新 > B" }),
			fauxToolCall("custom", { path: "A", content: "覆盖" })], { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
		await mixed.session.prompt("混合未知写入");
		for (const session of [h, mixed]) expect(JSON.stringify(session.session.messages)).not.toContain("等待写入锁超时");
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["覆盖", "新"]);
	} finally { await held.release(); await t.dispose(); }
});

it.each(["同根", "父先", "子先", "子先跨界"])("%s 的两个真实 Bash 重叠执行并独立结算，不把对方的文件带入撤销", async (kind) => {
	const t = await setup("files");
	const started = join(t.root, "开始"), done = join(t.root, "完成");
	let active: Promise<void> | undefined, second: Promise<void> | undefined;
	try {
		const a = await t.open(kind.startsWith("子先") ? t.sub : t.workspace);
		const b = await t.open(kind === "父先" ? t.sub : t.workspace);
		const target = kind === "子先跨界" ? "sub/B" : "B";
		const onDisk = kind === "父先" ? "sub/B" : target;
		active = call(a, "bash", { command: `printf 甲 > X && touch '${started}' && while [ ! -f '${done}' ]; do sleep 0.05; done` });
		await vi.waitFor(async () => expect((await lstat(started)).isFile()).toBe(true), { timeout: 5_000 });
		second = call(b, "bash", { command: "printf 乙 > " + target });
		expect(await Promise.race([second.then(() => true), delay(4_000).then(() => false)])).toBe(true);
		expect(await t.disk(onDisk)).toBe("乙");
		expect(paths(b)).toEqual([target]);
		await writeFile(done, "结束"); await active;
		expect(paths(a)).toEqual(["X"]);
		if (kind === "子先跨界") {
			// 父窗口的命令本身不等待；子窗口结算并正式登记边界后，父窗口不能恢复其下文件。
			await refuses(b, "undo", "nested_workspace_conflict");
			await a.session.prompt("/undo");
			await expect(t.disk("sub/X")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await t.disk("sub/B")).toBe("乙");
			return;
		}
		for (const h of [a, b]) {
			expect(h.runtime().controller.manualPreview!()).toBeUndefined();
			expect(h.notices.some((n) => /待确认|undo checkpoint|等待写入锁/.test(n.text))).toBe(false);
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("ok files:1");
			if (h === a) expect(await t.disk(onDisk)).toBe("乙");
		}
		await expect(t.disk(kind === "子先" ? "sub/X" : "X")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await t.disk(onDisk)).toBe("0");
		await b.session.prompt("/redo"); await a.session.prompt("/redo");
		expect(await t.disk(kind === "子先" ? "sub/X" : "X")).toBe("甲");
		expect(await t.disk(onDisk)).toBe("乙");
		await call(b, "bash", { command: "printf 丙 > " + target });
		expect(paths(b)).toEqual([target]);
		await b.session.prompt("/undo");
		expect(await t.disk(onDisk)).toBe("乙");
	} finally {
		await writeFile(done, "结束"); await Promise.allSettled([active, second]); await t.dispose();
	}
});

it.each(["files", "git"])("%s：并发 Bash 在回执前覆盖共同文件，按真实写入而非退出顺序撤销和重做", async (backend) => {
	const t = await setup(backend);
	const ready = join(t.root, "先写完"), done = join(t.root, "后写完");
	let active: Promise<void> | undefined;
	try {
		const a = await t.open(), b = await t.open();
		active = call(a, "bash", { command: `printf 一 > 共同 && printf 甲 > A && touch '${ready}' && while [ ! -f '${done}' ]; do sleep 0.05; done` });
		await vi.waitFor(async () => expect((await lstat(ready)).isFile()).toBe(true), { timeout: 5000 });
		await call(b, "bash", { command: "printf 二 > 共同 && printf 乙 > B" });
		await writeFile(done, "结束"); await active;
		expect([paths(a), paths(b)]).toEqual([["A", "共同"], ["B", "共同"]]);
		const version = (h: SdkHarness) => h.runtime().controller.listCheckpoints().at(-1)?.writeVersions?.find((v) => v.path === "共同");
		expect(version(a)?.after).toBe(version(b)?.before);
		await refuses(a, "undo", "write_conflict");
		expect(await Promise.all(["A", "B", "共同"].map(t.disk))).toEqual(["甲", "乙", "二"]);
		const file = a.session.sessionFile!; await t.close(a);
		const again = await t.open(t.workspace, file);
		await b.session.prompt("/undo");
		expect(await Promise.all(["A", "B", "共同"].map(t.disk))).toEqual(["甲", "0", "一"]);
		await again.session.prompt("/undo");
		await expect(t.disk("共同")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await t.disk("A")).toBe("0");
		await again.session.prompt("/redo"); expect(await t.disk("共同")).toBe("一");
		await b.session.prompt("/redo");
		expect(await Promise.all(["A", "B", "共同"].map(t.disk))).toEqual(["甲", "乙", "二"]);
	} finally { await writeFile(done, "结束"); await active?.catch(() => {}); await t.dispose(); }
});

it.each(["files", "git"])("%s：并发 Bash 在另一窗口预检期间写入，迟启动的窗口以实际输入为基线", async (backend) => {
	const t = await setup(backend);
	let entered!: () => void, release!: () => void;
	const ready = new Promise<void>((ok) => { entered = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let active: Promise<void> | undefined;
	try {
		const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_call", async (e) => {
			if (e.toolName === "bash") { entered(); await gate; }
		})), b = await t.open();
		active = call(a, "bash", { command: "printf 甲 > A && printf 一 > 共同" });
		await Promise.race([ready, active.then(() => { throw new Error("未进入 Bash"); })]);
		await call(b, "bash", { command: "printf 乙 > B && printf 二 > 共同" });
		expect(paths(b)).toEqual(["B", "共同"]);
		release(); await active;
		expect(paths(a)).toEqual(["A", "共同"]);
		const file = b.session.sessionFile!; await t.close(b);
		const again = await t.open(t.workspace, file);
		await refuses(again, "undo", "write_conflict");
		await a.session.prompt("/undo");
		expect(await Promise.all(["A", "B", "共同"].map(t.disk))).toEqual(["0", "乙", "二"]);
		await again.session.prompt("/undo");
		await expect(t.disk("共同")).rejects.toMatchObject({ code: "ENOENT" });
		await again.session.prompt("/redo"); await a.session.prompt("/redo");
		expect(await Promise.all(["A", "B", "共同"].map(t.disk))).toEqual(["甲", "乙", "一"]);
	} finally { release(); await Promise.allSettled([active]); await t.dispose(); }
});

it("并发 Bash 写同一文件，即使字节回到老版本，老检查点也不能覆盖", async () => {
	const t = await setup("git");
	let entered!: () => void, release!: () => void;
	const ready = new Promise<void>((ok) => { entered = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let active: Promise<void> | undefined;
	try {
		const original = await t.open();
		await write(original, "A", "原版本");
		const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_call", async (event) => {
			if (event.toolName === "bash") { entered(); await gate; }
		})), b = await t.open();
		active = call(a, "bash", { command: "printf 原版本 > A" });
		await Promise.race([ready, active.then(() => { throw new Error("未进入 Bash"); })]);
		await call(b, "bash", { command: "printf 乙 > A" });
		expect(await t.disk("A")).toBe("乙");
		release(); await active;
		for (const h of [a, b]) {
			expect(paths(h)).toEqual(["A"]);
			expect(h.runtime().controller.manualPreview!()).toBeUndefined();
		}
		const originalHead = original.runtime().controller.listCheckpoints().at(-1)!.writeVersions![0]!.after;
		expect(a.runtime().controller.listCheckpoints().at(-1)!.writeVersions![0]!.after).not.toBe(originalHead);
		await original.session.prompt("/undo");
		expect(original.notices.at(-1)?.text).toContain("ok files:0");
		expect(await t.disk("A")).toBe("原版本");
		await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("乙");
		await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
	} finally { release(); await Promise.allSettled([active]); await t.dispose(); }
});

it("同文件交接后被外部换入同字节文件，不能由最后写入者撤销", async () => {
	const t = await setup("files");
	const ready = join(t.root, "先写"), done = join(t.root, "返回");
	let active: Promise<void> | undefined;
	try {
		const a = await t.open(), b = await t.open(t.workspace, undefined, (pi) => pi.on("tool_result", async (event) => {
			if (event.toolName !== "bash") return;
			await writeFile(join(t.root, "替换"), "乙");
			await rename(join(t.root, "替换"), join(t.workspace, "A"));
		}));
		active = call(a, "bash", { command: `printf 甲 > A && touch '${ready}' && while [ ! -f '${done}' ]; do sleep 0.05; done` });
		await vi.waitFor(async () => expect((await lstat(ready)).isFile()).toBe(true), { timeout: 5_000 });
		await call(b, "bash", { command: "printf 乙 > A && printf 独立 > B" });
		await writeFile(done, "结束"); await active;
		expect(paths(b)).toEqual(["B"]);
		await b.session.prompt("/undo");
		expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["乙", "0"]);
	} finally { await writeFile(done, "结束"); await active?.catch(() => {}); await t.dispose(); }
});

it.each(["甲", "乙"])("两个窗口同时提交单条重定向，%s 先落盘，建立两条相邻版本", async (earlier) => {
	const t = await setup("files");
	try {
		// 两个窗口均完成预检再放行。等待第一笔真实落盘，避免把调度抖动当作交接失败。
		const launch = SessionFileWrites.prototype.launchBash;
		const entered = new Set<string>();
		vi.spyOn(SessionFileWrites.prototype, "launchBash").mockImplementation(async function (this: SessionFileWrites, id, input) {
			const { command } = input as { command: string };
			entered.add(command);
			await vi.waitFor(() => expect(entered.size).toBe(2), { timeout: 5_000 });
			if (command !== "printf " + earlier + " > A") {
				await vi.waitFor(async () => expect(await t.disk("A")).toBe(earlier), { timeout: 5_000 });
			}
			await launch.call(this, id, input);
		});
		const a = await t.open(), b = await t.open();
		await Promise.all([call(a, "bash", { command: "printf 甲 > A" }), call(b, "bash", { command: "printf 乙 > A" })]);
		const final = await t.disk("A");
		expect(final).toBe(earlier === "甲" ? "乙" : "甲");
		const [first, last, middle] = final === "乙" ? [a, b, "甲"] as const : [b, a, "乙"] as const;
		expect([paths(first), paths(last)], JSON.stringify([a.notices, b.notices])).toEqual([["A"], ["A"]]);
		await last.session.prompt("/undo"); expect(await t.disk("A")).toBe(middle);
		await first.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
		await first.session.prompt("/redo"); await last.session.prompt("/redo"); expect(await t.disk("A")).toBe(final);
	} finally { await t.dispose(); }
});

it.each(["普通", "嵌套"])("%s Bash 交错追加，撤销前一段保留后一段，重启后仍可重做", async (kind) => {
	const t = await setup("files");
	const ready = join(t.root, "已经追加"), done = join(t.root, "返回");
	let active: Promise<void> | undefined;
	try {
		const a = await t.open(), b = await t.open(t.workspace, undefined, undefined, kind === "嵌套" ? ["codemode"] : []);
		await writeFile(join(t.workspace, "A"), "初始\n");
		active = call(a, "bash", { command: `echo 甲 >> A && touch '${ready}' && while [ ! -f '${done}' ]; do sleep 0.05; done` });
		await vi.waitFor(async () => expect((await lstat(ready)).isFile()).toBe(true), { timeout: 5_000 });
		if (kind === "嵌套") await call(b, "codemode", { code: 'return await tools.bash({ command: "echo 乙 >> ./A" })' });
		else await call(b, "bash", { command: "echo 乙 >> A" });
		expect(await t.disk("A")).toBe("初始\n甲\n乙\n");
		await writeFile(done, "结束"); await active;
		for (const h of [a, b]) {
			expect(paths(h)).toEqual(["A"]);
			expect(h.notices.some((n) => /待确认|undo checkpoint/.test(n.text))).toBe(false);
		}
		await a.session.prompt("/undo"); expect(await t.disk("A"), JSON.stringify(a.notices)).toBe("初始\n乙\n");
		const file = a.session.sessionFile!; await t.close(a);
		const again = await t.open(t.workspace, file);
		await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("初始\n");
		await again.session.prompt("/redo"); expect(await t.disk("A")).toBe("初始\n甲\n");
		await b.session.prompt("/redo"); expect(await t.disk("A")).toBe("初始\n甲\n乙\n");
	} finally { await writeFile(done, "结束"); await active?.catch(() => {}); await t.dispose(); }
});

it.each(["先写先退", "后写先退", "分开结算", "相同后缀", "夹入第三段"])("两条 Bash 均启动后才追加，只接受唯一顺序：%s", async (kind) => {
	const t = await setup("files");
	const mark = (name: string) => join(t.root, name);
	const signal = (name: string) => writeFile(mark(name), "继续");
	const wait = (name: string) => "while [ ! -f '" + mark(name) + "' ]; do sleep 0.02; done";
	const script = (id: string, value: string) => ["touch '" + mark(id) + "'", wait("写" + id),
		"printf " + value + " >> A", wait("退" + id)].join(" && ");
	let left: Promise<void> | undefined, right: Promise<void> | undefined;
	try {
		const a = await t.open(), b = await t.open();
		const suffix = kind === "相同后缀" ? "甲" : "乙乙";
		left = call(a, "bash", { command: script("甲", "甲") });
		right = call(b, "bash", { command: script("乙", suffix) });
		for (const id of ["甲", "乙"]) await vi.waitFor(async () => expect((await lstat(mark(id))).isFile()).toBe(true), { timeout: 5_000 });
		await signal("写甲");
		await vi.waitFor(async () => expect(await t.disk("A")).toBe("0甲"));
		if (kind === "分开结算") { await signal("退甲"); await left; }
		if (kind === "夹入第三段") await writeFile(join(t.workspace, "A"), "0甲外");
		await signal("写乙");
		const final = (kind === "夹入第三段" ? "0甲外" : "0甲") + suffix;
		await vi.waitFor(async () => expect(await t.disk("A")).toBe(final));
		if (kind === "先写先退") { await signal("退甲"); await left; }
		await signal("退乙"); await right;
		await signal("退甲"); await left;
		if (kind === "相同后缀" || kind === "夹入第三段") {
			expect([paths(a), paths(b)]).toEqual([[], []]);
			await a.session.prompt("/undo"); await b.session.prompt("/undo"); expect(await t.disk("A")).toBe(final);
			return;
		}
		expect([paths(a), paths(b)], JSON.stringify([a.notices, b.notices])).toEqual([["A"], ["A"]]);
		await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("0乙乙");
		await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
		await b.session.prompt("/redo"); expect(await t.disk("A")).toBe("0乙乙");
		await a.session.prompt("/redo"); expect(await t.disk("A")).toBe(final);
	} finally {
		await Promise.all(["写甲", "写乙", "退甲", "退乙"].map(signal));
		await Promise.allSettled([left, right]); await t.dispose();
	}
});

it.each(["未知脚本", "换入相同内容", "未观测到中间版本"])("并发 Bash 无法证明交接时不认领：%s", async (kind) => {
	const t = await setup("files");
	const ready = join(t.root, "已启动"), done = join(t.root, "继续");
	let active: Promise<void> | undefined;
	try {
		const a = await t.open(), b = await t.open();
		const wait = `touch '${ready}' && while [ ! -f '${done}' ]; do sleep 0.05; done`;
		active = call(a, "bash", { command: kind === "未观测到中间版本" ? wait + " && printf 甲 > A" : "printf 甲 > A && " + wait });
		await vi.waitFor(async () => expect((await lstat(ready)).isFile()).toBe(true), { timeout: 5_000 });
		if (kind === "换入相同内容") {
			await writeFile(join(t.root, "替换"), "甲");
			await rename(join(t.root, "替换"), join(t.workspace, "A"));
		}
		await call(b, "bash", { command: kind === "未知脚本" ? 'p=A; printf 乙 > "$p"' : "printf 乙 > A" });
		await writeFile(done, "结束"); await active;
		for (const h of [a, b]) {
			expect(paths(h), JSON.stringify(h.notices)).toEqual([]);
			expect(h.runtime().controller.manualPreview!()).toBeUndefined();
			await h.session.prompt("/undo");
		}
		expect(await t.disk("A")).toBe(kind === "未观测到中间版本" ? "甲" : "乙");
	} finally { await writeFile(done, "结束"); await active?.catch(() => {}); await t.dispose(); }
});

it.each(["同根", "父子"])("%s：在途 Bash 不阻塞文件写入，双方分别结算", async (kind) => {
		const t = await setup("files");
		const isChild = kind === "父子";
		const root = isChild ? t.sub : t.workspace;
		let entered!: () => void, release!: () => void;
		const ready = new Promise<void>((ok) => { entered = ok; }), gate = new Promise<void>((ok) => { release = ok; });
		let long: Promise<void> | undefined, writing: Promise<void> | undefined;
		try {
			const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_call", async (e) => {
				if (e.toolName === "bash") { entered(); await gate; }
			})), b = await t.open(root);
			long = call(a, "bash", { command: "printf 甲 > X" });
			await Promise.race([ready, long.then(() => { throw new Error("未进入 Bash"); })]);
			writing = write(b, "B", "乙");
			expect(await Promise.race([writing.then(() => true), delay(3_000).then(() => false)])).toBe(true);
			expect(await readFile(join(root, "B"), "utf8")).toBe("乙");
			expect(paths(b)).toEqual(["B"]);
			release(); await Promise.all([long, writing]);
			expect(paths(a)).toEqual(["X"]);
			await a.session.prompt("/undo");
			await expect(t.disk("X")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readFile(join(root, "B"), "utf8")).toBe("乙");
			await b.session.prompt("/undo");
			expect(await readFile(join(root, "B"), "utf8")).toBe("0");
		} finally { release(); await Promise.allSettled([long, writing]); await t.dispose(); }
	});

it.skipIf(process.platform !== "darwin" || process.env.PI_UNDO_DISABLE_NATIVE === "1")(
	"32 个硬链接目标未获刷盘回执时保留隔离材料和写入栅栏；重启从磁盘补完", async (ctx) => {
		const t = await setup("files");
		const executable = nativeExecutable();
		let release!: () => void;
		const gate = new Promise<void>((ok) => { release = ok; });
		let task: Promise<void> | undefined;
		try {
			if (!executable || !await probeNativeCapability(executable, "sync-pack-targets-v1", t.agentDir)) return ctx.skip();
			const names = Array.from({ length: 32 }, (_, i) => "d" + i % 8 + "/f" + i);
			await Promise.all(Array.from({ length: 8 }, (_, i) => mkdir(join(t.workspace, "d" + i))));
			await Promise.all(names.map((p) => writeFile(join(t.workspace, p), "旧:" + p)));
			let h = await t.open();
			h.faux.setResponses([fauxAssistantMessage(names.map((p) => fauxToolCall("write", { path: p, content: "新:" + p })),
				{ stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("修改八个目录的文件");
			expect(paths(h)).toEqual([...names].sort());
			const journal = new JournalStore({ transactionsRoot: join(t.sessionDir, ".pi-undo", "transactions") });
			const sync = nativeSync.syncPackedTargets;
			let entered!: (supported: boolean) => void;
			const ready = new Promise<boolean>((ok) => { entered = ok; });
			const fault = vi.spyOn(nativeSync, "syncPackedTargets").mockImplementationOnce(async (...args) => {
				const supported = await sync(...args); entered(supported);
				if (!supported) return false;
				await gate; throw new Error("模拟回复丢失");
			});
			task = h.session.prompt("/undo");
			if (!await Promise.race([ready, task.then(() => { throw new Error("未等到刷盘屏障"); })])) return ctx.skip();
			const [p] = await journal.loadPending();
			expect(p?.state.phase).toBe("CURSOR_COMMITTED");
			await expectOnlyTargetBlocked(t, names[0]!);
			release(); await task;
			expect(h.runtime().controller.history().locked).toBe(true);
			const records = await journal.mutationJournal(p!.descriptor.opId).load();
			expect(records).toHaveLength(32);
			for (const m of records) {
				expect(m.state).toBe("TARGET_VERIFIED");
				expect((await lstat(join(t.workspace, m.targetArtifact!), { bigint: true })).ino)
					.toBe((await lstat(join(t.workspace, m.path), { bigint: true })).ino);
			}
			fault.mockRestore();
			const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
			expect((await journal.load(p!.descriptor.opId)).state.phase).toBe("COMMITTED");
			expect(await Promise.all(names.map(t.disk))).toEqual(names.map((p) => "旧:" + p));
			expect(h.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			await h.session.prompt("/redo"); await waitForRecoveryDrain(t.sessionDir);
			expect(await Promise.all(names.map(t.disk))).toEqual(names.map((p) => "新:" + p));
		} finally { release(); await task?.catch(() => {}); await t.dispose(); }
	});

describe.each(["files", "git"])("实际窗口写入归属 / %s", (backend) => {
	it.each(["聊天", "只读", "只读 Bash"])("撤回文件再进行%s，重启重做不切走当前对话，下一次撤回可逆", async (kind) => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			const file = h.session.sessionFile!;
			const restart = async () => { await t.close(h); h = await t.open(t.workspace, file); };
			await write(h, "A", "改动"); await h.session.prompt("/undo");
			if (kind === "聊天") {
				h.faux.setResponses([fauxAssistantMessage("这是新对话")]); await h.session.prompt("你刚才改了什么？");
			} else if (kind === "只读") await call(h, "read", { path: "A" });
			else await call(h, "bash", { command: "pwd" });
			const chat = h.runtime().controller.listCheckpoints().at(-1)!;
			expect(chat.changedPaths).toEqual([]);
			expect(h.runtime().controller.history().redoCount).toBe(1);
			await restart();
			expect(h.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
			await h.session.prompt("/redo");
			expect(await t.disk("A"), JSON.stringify(h.notices)).toBe("改动");
			expect(h.session.sessionManager.getBranch().some((e) => e.id === chat.endLeafId)).toBe(true);
			expect(h.runtime().controller.listCheckpoints().map((cp) => cp.changedPaths)).toEqual([[], ["A"]]);
			h.faux.setResponses([fauxAssistantMessage("又一轮")]); await h.session.prompt("解释原因");
			await restart();
			expect(h.runtime().controller.listCheckpoints().map((cp) => cp.changedPaths)).toEqual([[], ["A"], []]);
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("改动");
			await restart(); await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			expect(h.session.sessionManager.getBranch().some((e) => e.id === chat.endLeafId)).toBe(true);
			await h.session.prompt("/undo"); expect(h.runtime().controller.history().undoCount).toBe(0);
		} finally { await t.dispose(); }
	});

	it("连续撤回中夹有纯聊天，新问题只保留两次文件重做；真正修改后分叉", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			await write(h, "A", "第一次");
			h.faux.setResponses([fauxAssistantMessage("纯聊天")]); await h.session.prompt("询问");
			await write(h, "A", "第二次");
			for (let i = 0; i < 3; i++) await h.session.prompt("/undo");
			expect(await t.disk("A")).toBe("0");
			h.faux.setResponses([fauxAssistantMessage("独立回答")]); await h.session.prompt("另一个问题");
			expect(h.runtime().controller.history().redoCount).toBe(2);
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("第一次");
			const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("第二次");
			await h.session.prompt("/undo"); await write(h, "B", "新分支");
			expect(h.runtime().controller.history().redoCount).toBe(0);
			await t.close(h); h = await t.open(t.workspace, file);
			expect(h.runtime().controller.history().redoCount).toBe(0);
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("第一次");
		} finally { await t.dispose(); }
	});

	it.each(["write", "bash"])("同一文件就地格式化后，只撤回本轮内容，重启重做保留排版：%s", async (tool) => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			const path = join(t.workspace, "A");
			await writeFile(path, "const n=0;\n");
			if (tool === "write") await write(h, "A", "const n=1;\n");
			else await call(h, "bash", { command: "printf 'const n=1;\\n' > A" });
			await writeFile(path, "const n = 1;\n");
			await h.session.prompt("/undo");
			expect(await t.disk("A"), JSON.stringify(h.notices)).toBe("const n = 0;\n");
			const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
			await h.session.prompt("/redo"); expect(await t.disk("A"), JSON.stringify(h.notices)).toBe("const n = 1;\n");
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("const n = 0;\n");
		} finally { await t.dispose(); }
	});

	it.each(["相同内容", "仅改其他行", "删除"])("外部替换或删除后，重启也不能借片段身份撤销：%s", async (kind) => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			const path = join(t.workspace, "A");
			await writeFile(path, "x=0\ny=0\n"); await write(h, "A", "x=1\ny=0\n");
			const file = h.session.sessionFile!; await t.close(h);
			const content = kind === "相同内容" ? "x=1\ny=0\n" : "x=1\ny=2\n";
			if (kind === "删除") await rename(path, join(t.root, "移出"));
			else { await writeFile(join(t.root, "替换"), content); await rename(join(t.root, "替换"), path); }
			h = await t.open(t.workspace, file);
			await refuses(h, "undo", "write_conflict");
			if (kind === "删除") await expect(t.disk("A")).rejects.toMatchObject({ code: "ENOENT" });
			else expect(await t.disk("A")).toBe(content);
		} finally { await t.dispose(); }
	});

	it.each(["write", "bash"])("手改其他行时三方合并，重启重做保留手改：%s", async (tool) => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			const path = join(t.workspace, "A");
			await writeFile(path, "foo=0\nbar=0\n");
			if (tool === "write") await write(h, "A", "foo=1\nbar=0\n");
			else await call(h, "bash", { command: "printf 'foo=1\\nbar=0\\n' > A" });
			expect(await t.disk("A")).toBe("foo=1\nbar=0\n");
			await writeFile(path, "foo=1\nbar=2\n");
			await h.session.prompt("/undo");
			expect(await t.disk("A"), JSON.stringify(h.notices)).toBe("foo=0\nbar=2\n");
			const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
			await h.session.prompt("/redo"); expect(await t.disk("A"), JSON.stringify(h.notices)).toBe("foo=1\nbar=2\n");
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("foo=0\nbar=2\n");
		} finally { await t.dispose(); }
	});

	it.each([false, true])("冲突默认原子拒绝，显式部分撤回只重做已撤路径，游标后中断=%s", async (interrupt) => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			const steps = ["A", "B", "新建"].map((path) => fauxToolCall("write", { path, content: "本轮" }));
			h.faux.setResponses([fauxAssistantMessage(steps, { stopReason: "toolUse" }), fauxAssistantMessage("结束")]);
			await h.session.prompt("批量写入");
			await writeFile(join(t.workspace, "A"), "用户修改");
			await refuses(h, "undo", "write_conflict");
			expect(h.notices.at(-1)?.text).toContain("/undo partial");
			expect(await t.disk("新建")).toBe("本轮");
			const file = h.session.sessionFile!;
			const fault = interrupt ? vi.spyOn(JournalStore.prototype, "markCommitted").mockRejectedValueOnce(new Error("模拟中断")) : undefined;
			await h.session.prompt("/undo partial"); fault?.mockRestore();
			if (!interrupt) expect(h.notices.at(-1)?.text).toMatch(/partial files:2.*1 项.*保留/);
			else expect(h.runtime().controller.history().locked).toBe(true);
			await t.close(h); h = await t.open(t.workspace, file);
			expect(await Promise.all(["A", "B"].map(t.disk))).toEqual(["用户修改", "0"]);
			await expect(t.disk("新建")).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo");
			expect(await Promise.all(["A", "B", "新建"].map(t.disk))).toEqual(["用户修改", "本轮", "本轮"]);
			await t.close(h); h = await t.open(t.workspace, file);
			expect(paths(h)).toEqual(["B", "新建"]);
			await h.session.prompt("/undo"); expect(await t.disk("B")).toBe("0");
			expect(await t.disk("A")).toBe("用户修改");
		} finally { await t.dispose(); }
	});

	it("部分撤回后聊天再重启，只重做已撤文件并保留新对话", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			const file = h.session.sessionFile!;
			const steps = ["A", "B"].map((path) => fauxToolCall("write", { path, content: "本轮" }));
			h.faux.setResponses([fauxAssistantMessage(steps, { stopReason: "toolUse" }), fauxAssistantMessage("结束")]);
			await h.session.prompt("改两个文件");
			await writeFile(join(t.workspace, "A"), "用户修改");
			await h.session.prompt("/undo partial");
			expect(await Promise.all(["A", "B"].map(t.disk))).toEqual(["用户修改", "0"]);
			h.faux.setResponses([fauxAssistantMessage("新对话")]); await h.session.prompt("解释修改");
			const chat = h.runtime().controller.listCheckpoints().at(-1)!;
			await t.close(h); h = await t.open(t.workspace, file);
			await h.session.prompt("/redo");
			expect(paths(h)).toEqual(["B"]);
			expect(await Promise.all(["A", "B"].map(t.disk))).toEqual(["用户修改", "本轮"]);
			await t.close(h); h = await t.open(t.workspace, file);
			await h.session.prompt("/undo");
			expect(await Promise.all(["A", "B"].map(t.disk))).toEqual(["用户修改", "0"]);
			expect(h.session.sessionManager.getBranch().some((e) => e.id === chat.endLeafId)).toBe(true);
		} finally { await t.dispose(); }
	});

	it("所有路径冲突或重复行对齐不唯一时，显式部分撤回也不移动历史", async () => {
		const t = await setup(backend);
		try {
			const h = await t.open();
			await writeFile(join(t.workspace, "A"), "a\na\nb\n");
			await write(h, "A", "a\nb\n");
			await writeFile(join(t.workspace, "A"), "a\nc\n");
			await h.session.prompt("/undo partial");
			expect(h.notices.at(-1)?.text).toContain("write_conflict");
			expect(await t.disk("A")).toBe("a\nc\n");
			expect(h.runtime().controller.history().undoCount).toBe(1);
		} finally { await t.dispose(); }
	});

	it.each([false, true])("跨目录版本尚未刷完可做结算取证，其他窗口只能写不相交的路径；失败=%s", async (fail) => {
		const t = await setup(backend);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let first: Promise<void> | undefined, other: Promise<void> | undefined;
		try {
			const a = await t.open(), b = await t.open();
			await write(a, "A", "上一轮");
			const original = FileVersions.prototype.record;
			vi.spyOn(FileVersions.prototype, "record").mockImplementation(async function (this: FileVersions, writes) {
				if (writes.length === 2) {
					await gate;
					if (fail) throw new Error("模拟落盘失败");
				}
				return original.call(this, writes);
			});
			const claim = vi.spyOn(WorkspaceOwnership.prototype, "claim");
			a.faux.setResponses([fauxAssistantMessage(["A", "sub/B"].map((path) =>
				fauxToolCall("write", { path, content: "甲" })), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			first = a.session.prompt("一起修改两个目录");
			await vi.waitFor(() => expect(claim).toHaveBeenCalled(), { timeout: 5_000 });
			expect(a.runtime().controller.history().undoCount).toBe(1);
			await expectBlocked(t, "sub/B");
			other = write(b, "B", "乙");
			await vi.waitFor(async () => expect(await t.disk("B")).toBe("乙"), { timeout: 5_000 });
			await expectBlocked(t, "A");
			release(); await Promise.all([first, other]);
			if (fail) {
				await refuses(a, "undo", "history_paused");
				expect(await Promise.all([t.disk("A"), t.disk("sub/B")])).toEqual(["甲", "甲"]);
			} else {
				expect(paths(a)).toEqual(["A", "sub/B"]);
				await a.session.prompt("/undo");
				expect(await Promise.all([t.disk("A"), t.disk("sub/B")])).toEqual(["上一轮", "0"]);
			}
			expect(await t.disk("B")).toBe("乙");
		} finally { release(); await Promise.allSettled([first, other]); await t.dispose(); }
	});

	it("同根两个窗口交错修改不同文件；各自撤销、重做、树导航都不碰对方或个人笔记", async () => {
		const t = await setup(backend);
		try {
			const b = await t.open();
			const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_result", async (e) => {
				if (e.toolName === "write") await write(b, "B", "乙");
			}));
			await write(a, "A", "甲");
			expect(paths(a)).toEqual(["A"]); expect(paths(b)).toEqual(["B"]);
			const cp = a.runtime().controller.listCheckpoints().at(-1)!;
			await writeFile(join(t.workspace, "个人笔记"), "保留");
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("甲");
			await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			await b.session.prompt("/redo"); await a.session.prompt("/redo");
			expect((await a.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(false);
			expect(await Promise.all([t.disk("A"), t.disk("B"), t.disk("个人笔记")])).toEqual(["0", "乙", "保留"]);
		} finally { await t.dispose(); }
	});

	it.each(["先于甲工具", "晚于甲工具"])("同根同文件：乙的写入%s，重启仍遵循实际版本顺序", async (when) => {
		const t = await setup(backend);
		try {
			const b = await t.open();
			let a = await t.open(t.workspace, undefined, (pi) => {
				if (when === "先于甲工具") pi.on("message_end", async (e) => { if (e.message.role === "user") await write(b, "A", "乙"); });
				else pi.on("tool_result", async (e) => { if (e.toolName === "write") await write(b, "A", "乙"); });
			});
			await write(a, "A", "甲");
			expect(paths(a)).toEqual(["A"]); expect(paths(b)).toEqual(["A"]);
			const file = a.session.sessionFile!; await t.close(a); a = await t.open(t.workspace, file);
			const [first, last, middle, final] = when === "先于甲工具" ? [b, a, "乙", "甲"] as const : [a, b, "甲", "乙"] as const;
			expect(await t.disk("A")).toBe(final);
			await first.session.prompt("/undo"); expect(first.notices.at(-1)?.text).toContain("ok files:0");
			expect(await t.disk("A")).toBe(final);
			expect(first.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			await last.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			await last.session.prompt("/redo"); expect(await t.disk("A")).toBe(final);
			await first.session.prompt("/redo"); expect(first.notices.at(-1)?.text).toContain("ok files:0");
			expect(await t.disk("A")).toBe(final);
			await last.session.prompt("/undo"); expect(await t.disk("A")).toBe(middle);
			await last.session.prompt("/redo"); expect(await t.disk("A")).toBe(final);
			await last.session.prompt("/undo"); await waitForRecoveryDrain(t.sessionDir);
			await writeFile(join(t.workspace, "A"), "手改");
			await refuses(last, "redo", "write_conflict"); expect(await t.disk("A")).toBe("手改");
		} finally { await t.dispose(); }
	});

	it("跨目录版本同步失败时不提交；原生隔离材料留存，重启补完后可重做", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			h.faux.setResponses([fauxAssistantMessage(["A", "sub/B"].map((path) =>
				fauxToolCall("write", { path, content: "修改" })), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("一起修改两个目录");
			expect(paths(h)).toEqual(["A", "sub/B"]);
			const registry = join(t.agentDir, "pi-undo-workspaces-v1");
			const journal = new JournalStore({ transactionsRoot: join(t.sessionDir, ".pi-undo", "transactions") });
			let entered!: () => void, release!: () => void;
			const reached = new Promise<void>((resolve) => { entered = resolve; });
			const gate = new Promise<void>((resolve) => { release = resolve; });
			const sync = atomic.fsyncDirectory;
			const fault = vi.spyOn(atomic, "fsyncDirectory").mockImplementation(async (path) => {
				if (path === join(registry, "file-versions-v1")) { entered(); await gate; throw new Error("模拟索引同步中断"); }
				await sync(path);
			});
			const task = h.session.prompt("/undo");
			try {
				await Promise.race([reached, task.then(() => { throw new Error("撤销未等到索引同步：" + h.notices.at(-1)?.text); })]);
				expect((await journal.loadPending()).map((p) => p.state.phase)).toEqual(["CURSOR_COMMITTED"]);
				await expectOnlyTargetBlocked(t, "A");
			} finally { release(); try { await task; } finally { fault.mockRestore(); } }
			expect(h.runtime().controller.history().locked).toBe(true);
			const [pending] = await journal.loadPending();
			expect(pending?.state.phase).toBe("CURSOR_COMMITTED");
			const mutations = journal.mutationJournal(pending!.descriptor.opId);
			if (await hasDurablePack(mutations)) {
				const records = await mutations.load();
				expect(records.map((m) => m.state)).toEqual(["TARGET_VERIFIED", "TARGET_VERIFIED"]);
				for (const m of records) {
					expect((await lstat(join(t.workspace, m.targetArtifact!), { bigint: true })).ino)
						.toBe((await lstat(join(t.workspace, m.path), { bigint: true })).ino);
				}
			}
			const file = h.session.sessionFile!;
			await t.close(h); h = await t.open(t.workspace, file);
			expect((await journal.load(pending!.descriptor.opId)).state.phase).toBe("COMMITTED");
			expect(h.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			expect(await Promise.all([t.disk("A"), t.disk("sub/B")])).toEqual(["0", "0"]);
			await h.session.prompt("/redo");
			expect(await Promise.all([t.disk("A"), t.disk("sub/B")])).toEqual(["修改", "修改"]);
		} finally { await t.dispose(); }
	});

	it("被覆盖的片段与自己的其他改动分开撤回；跨会话目录、后端及重启仍可追溯", async () => {
		const t = await setup(backend), otherDir = join(t.root, "乙的会话");
		await mkdir(otherDir);
		let b: SdkHarness | undefined;
		try {
			let a = await t.open();
			vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend === "git" ? "files" : "git");
			b = await createHarness({ workspace: t.workspace, agentDir: t.agentDir, sessionManager: SessionManager.create(t.workspace, otherDir) });
			await writeFile(join(t.workspace, "A"), "x=A;y=0;z=0");
			await write(a, "A", "x=B;y=1;z=0"); await write(b, "A", "x=C;y=1;z=2");
			await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("x=C;y=0;z=2");
			const af = a.session.sessionFile!, bf = b.session.sessionFile!;
			await closeHarness(b, otherDir); await t.close(a);
			b = await createHarness({ workspace: t.workspace, agentDir: t.agentDir, sessionManager: SessionManager.open(bf) });
			vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
			a = await t.open(t.workspace, af);
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("x=A;y=0;z=0");
			await b.session.prompt("/redo"); expect(await t.disk("A")).toBe("x=C;y=0;z=2");
			await a.session.prompt("/redo"); expect(await t.disk("A")).toBe("x=C;y=1;z=2");
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("x=B;y=1;z=0");
		} finally { if (b) await closeHarness(b, otherDir); await t.dispose(); }
	});

	it("零文件修改事务在游标落盘后中断，恢复要补交片段开关", async () => {
		const t = await setup(backend);
		try {
			let a = await t.open(); const b = await t.open();
			await write(a, "A", "B"); await write(b, "A", "C");
			const fault = vi.spyOn(FileVersions.prototype, "advance").mockRejectedValueOnce(new Error("模拟版本提交中断"));
			try { await a.session.prompt("/undo"); } finally { fault.mockRestore(); }
			expect(a.runtime().controller.history().locked).toBe(true);
			expect(await t.disk("A")).toBe("C");
			const file = a.session.sessionFile!; await t.close(a); a = await t.open(t.workspace, file);
			expect(a.runtime().controller.history()).toEqual({undoCount: 0, redoCount: 1, locked: false});
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			await a.session.prompt("/redo"); expect(await t.disk("A")).toBe("B");
		} finally { await t.dispose(); }
	});

	it("同文件独立片段交错撤销、重做与重启不覆盖另一窗口", async () => {
		const t = await setup(backend);
		const value = (x: number, y: number) => `foo=${x}\nbar=${y}\n`;
		try {
			await writeFile(join(t.workspace, "A"), value(0, 0));
			let a = await t.open(); const b = await t.open();
			await call(a, "edit", { path: "A", edits: [{ oldText: "foo=0", newText: "foo=1" }] });
			await write(b, "A", value(1, 2));
			await a.session.prompt("/undo"); expect(await t.disk("A"), JSON.stringify(a.notices)).toBe(value(0, 2));
			const file = a.session.sessionFile!; await t.close(a); a = await t.open(t.workspace, file);
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe(value(0, 0));
			await a.session.prompt("/redo"); expect(await t.disk("A"), JSON.stringify(a.notices)).toBe(value(1, 0));
			await b.session.prompt("/redo"); expect(await t.disk("A")).toBe(value(1, 2));
		} finally { await t.dispose(); }
	});

	it("同一行内不同字符片段分别撤销和重做，保留 Unicode 内容", async () => {
		const t = await setup(backend);
		try {
			const a = await t.open(), b = await t.open();
			await writeFile(join(t.workspace, "A"), "主色=红；图标=🌱");
			await write(a, "A", "主色=蓝；图标=🌱"); await write(b, "A", "主色=蓝；图标=🌳");
			await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("主色=红；图标=🌳");
			await a.session.prompt("/redo"); expect(await t.disk("A")).toBe("主色=蓝；图标=🌳");
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("主色=蓝；图标=🌱");
		} finally { await t.dispose(); }
	});

	it("删除两个重复字符中的一个无法唯一对齐，不猜测该撤哪个", async () => {
		const t = await setup(backend);
		try {
			const a = await t.open(), b = await t.open();
			await writeFile(join(t.workspace, "A"), "foo=aa;bar=0");
			await write(a, "A", "foo=a;bar=0"); await write(b, "A", "foo=a;bar=1");
			await refuses(a, "undo", "write_conflict");
			expect(await t.disk("A")).toBe("foo=a;bar=1");
		} finally { await t.dispose(); }
	});

	it("同一行被乙改回甲的字节时，甲不能借用乙的片段身份", async () => {
		const t = await setup(backend);
		try {
			const a = await t.open(), b = await t.open();
			await writeFile(join(t.workspace, "A"), "foo=0\nbar=0\n");
			await write(a, "A", "foo=1\nbar=0\n");
			await write(b, "A", "foo=3\nbar=2\n"); await write(b, "A", "foo=1\nbar=2\n");
			await a.session.prompt("/undo"); expect(a.notices.at(-1)?.text).toContain("ok files:0");
			expect(await t.disk("A")).toBe("foo=1\nbar=2\n");
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("foo=3\nbar=2\n");
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("foo=0\nbar=0\n");
		} finally { await t.dispose(); }
	});

	it("多文件检查点中独立片段和未被动过的新文件一起撤销，重做不回滚对方", async () => {
		const t = await setup(backend);
		try {
			const a = await t.open(), b = await t.open();
			await writeFile(join(t.workspace, "A"), "foo=0\nbar=0\n");
			a.faux.setResponses([fauxAssistantMessage([
				fauxToolCall("write", { path: "A", content: "foo=1\nbar=0\n" }),
				fauxToolCall("write", { path: "新文件", content: "独立内容" }),
			], { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await a.session.prompt("同时修改两个文件"); await write(b, "A", "foo=1\nbar=2\n");
			await a.session.prompt("/undo");
			expect(await t.disk("A")).toBe("foo=0\nbar=2\n");
			await expect(t.disk("新文件")).rejects.toMatchObject({code: "ENOENT"});
			await a.session.prompt("/redo");
			expect(await t.disk("A")).toBe("foo=1\nbar=2\n"); expect(await t.disk("新文件")).toBe("独立内容");
		} finally { await t.dispose(); }
	});

	it("相同字节属于不同版本；撤销中间版本后只显露仍生效的来源", async () => {
		const t = await setup(backend);
		try {
			const a = await t.open(), b = await t.open();
			await write(a, "A", "1"); await write(b, "A", "2"); await write(b, "A", "1");
			await a.session.prompt("/undo"); expect(a.notices.at(-1)?.text).toContain("ok files:0");
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("2");
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			await a.session.prompt("/redo"); expect(await t.disk("A")).toBe("1");
		} finally { await t.dispose(); }
	});

	it.each([false, true])("结算前移动受管目录或只移出 B；父撤销不删除 B，移出单个文件=%s", async (leafOnly) => {
		const t = await setup(backend);
		try {
			const child = await t.open(t.sub); await write(child, "B", "子写"); await t.close(child);
			const moved = leafOnly ? "moved-B" : "renamed/B";
			let once = true;
			const parent = await t.open(t.workspace, undefined, (pi) => pi.on("tool_result", async (e) => {
				if (once && e.toolName === "write") {
					once = false;
					await rename(leafOnly ? join(t.sub, "B") : t.sub, join(t.workspace, leafOnly ? moved : "renamed"));
				}
			}));
			await write(parent, "A", "父写"); expect(paths(parent)).toEqual(["A"]);
			await parent.session.prompt("/undo");
			expect(await t.disk("A")).toBe("0"); expect(await t.disk(moved)).toBe("子写");
			if (!leafOnly) {
				await write(parent, moved, "父工具写受管目录"); expect(paths(parent)).toEqual([]);
				await mkdir(t.sub); await writeFile(join(t.sub, "B"), "新目录");
				await write(parent, "sub/B", "新目录父写"); expect(paths(parent)).toEqual(["sub/B"]);
				await parent.session.prompt("/undo"); expect(await t.disk("sub/B")).toBe("新目录");
			}
		} finally { await t.dispose(); }
	});

	it("只打开、只查看或写回同内容不接管；父窗口只读也不影响子历史", async () => {
		const t = await setup(backend);
		try {
			const p = await t.open(); await write(p, "sub/B", "父写");
			const child = await t.open(t.sub); await call(child, "read", { path: "B" }); await call(child, "bash", { command: "pwd" });
			await write(child, "B", "父写"); expect(paths(child)).toEqual([]);
			await p.session.prompt("/undo"); expect(await t.disk("sub/B")).toBe("0");
			await p.session.prompt("/redo"); expect(await t.disk("sub/B")).toBe("父写");
			await write(child, "B", "子写"); await call(p, "read", { path: "sub/B" });
			await child.session.prompt("/undo"); expect(await t.disk("sub/B")).toBe("父写");
			await child.session.prompt("/redo"); expect(await t.disk("sub/B")).toBe("子写");
		} finally { await t.dispose(); }
	});

	it.each([false, true])("普通 input 基线持续失败，撤销按回执补全当前轮，重启可重做，已有 redo=%s", async (redo) => {
		const t = await setup(backend);
		try {
			let h = await t.open(); await write(h, "A", "1");
			if (redo) await h.session.prompt("/undo");
			await waitForRecoveryDrain(t.sessionDir);
			const fail = vi.spyOn((backend === "files" ? FilesystemDiscovery : RootDiscovery).prototype, "discover").mockRejectedValue(new Error("测试输入前捕获失败"));
			try { await write(h, "A", "2"); } finally { fail.mockRestore(); }
			expect(await t.disk("A")).toBe("2");
			await refuses(h, "redo", "history_paused");
			await h.session.prompt("/undo"); expect(await t.disk("A"), JSON.stringify(h.notices)).toBe(redo ? "0" : "1");
			const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("2");
			await write(h, "A", "3");
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("2");
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe(redo ? "0" : "1");
		} finally { await t.dispose(); }
	});

	it("内置 edit 的候选拼写只归属实际目标，保留原始字节并直接撤销重做", async () => {
		const t = await setup(backend);
		try {
			const original = "\ufeff第一行\r\n第二行\r\n", updated = original.replace("第二行", "新行");
			const cases = [
				["shot 1 PM.txt", "shot 1\u202fPM.txt"],
				["d'ecran.txt", "d’ecran.txt"],
				["会\u3000议.txt", "会 议.txt"],
			] as const;
			for (const [, actual] of cases) await writeFile(join(t.workspace, actual), original);
			const h = await t.open();
			for (const [path, actual] of cases) {
				await call(h, "edit", { path, edits: [{ oldText: "第二行", newText: "新行" }] });
				// 1.10 的 edit 只把特殊空格换成普通空格，不回退到截图名和弯引号。
				if (!literalPaths && !path.includes("\u3000")) {
					expect(await t.disk(actual)).toBe(original);
					expect(paths(h)).toEqual([]);
					continue;
				}
				expect(await t.disk(actual)).toBe(updated);
				expect(paths(h), JSON.stringify(h.notices)).toEqual([actual]);
				await h.session.prompt("/diff"); expect(h.notices.at(-1)?.text).toContain("1 file(s), +1 -1");
				await h.session.prompt("/undo"); expect(await t.disk(actual)).toBe(original);
				await h.session.prompt("/redo"); expect(await t.disk(actual)).toBe(updated);
			}
		} finally { await t.dispose(); }
	});

	it.runIf(literalPaths)("内置 edit 的文件 URL 和 NFD 候选只恢复命中的文件", async () => {
		const t = await setup(backend);
		try {
			const actual = "Cafe\u0301 d’ici.txt";
			await writeFile(join(t.workspace, actual), "原文");
			const h = await t.open();
			const path = pathToFileURL(join(t.workspace, "Café d'ici.txt")).href;
			await call(h, "edit", { path, edits: [{ oldText: "原文", newText: "修改" }] });
			expect(await t.disk(actual)).toBe("修改");
			expect(paths(h)?.map((p) => p.normalize("NFD")), JSON.stringify(h.notices)).toEqual([actual]);
			await h.session.prompt("/undo"); expect(await t.disk(actual), JSON.stringify(h.notices)).toBe("原文");
			await h.session.prompt("/redo"); expect(await t.disk(actual)).toBe("修改");
			await call(h, "edit", { path: actual, edits: [{ oldText: "修改", newText: "再次修改" }] });
			expect(await t.disk(actual)).toBe("再次修改");
			await h.session.prompt("/undo"); expect(await t.disk(actual), JSON.stringify(h.notices)).toBe("修改");
		} finally { await t.dispose(); }
	});

	it("内置 edit 与 write 分别遵循宿主的 @ 前缀和 Unicode 空格语义，不改同名文件", async () => {
		const t = await setup(backend);
		try {
			const given = "@会\u3000议.txt", plain = "会 议.txt";
			const target = literalPaths ? given : plain, other = literalPaths ? "@会 议.txt" : given;
			await writeFile(join(t.workspace, other), "保留");
			const h = await t.open();
			await write(h, given, "原文"); expect(paths(h)).toEqual([target]);
			await call(h, "edit", { path: given, edits: [{ oldText: "原文", newText: "修改" }] });
			expect(paths(h)).toEqual([target]); expect(await t.disk(target)).toBe("修改");
			await h.session.prompt("/undo"); expect(await t.disk(target)).toBe("原文");
			await h.session.prompt("/undo"); await expect(t.disk(target)).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo"); await h.session.prompt("/redo");
			expect(await t.disk(target)).toBe("修改"); expect(await t.disk(other)).toBe("保留");
		} finally { await t.dispose(); }
	});

	it("内置 edit 按真实 BOM、换行和路径取证；旧检查点保持可读不默认覆盖", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open(); const original = "\ufeff第一行\r\n第二行\r\n";
			await writeFile(join(t.workspace, "A"), original);
			await call(h, "edit", { path: "@A", edits: [{ oldText: "第二行", newText: "新行" }] });
			if (literalPaths) {
				expect(await t.disk("A")).toBe(original); expect(paths(h)).toEqual([]);
				await call(h, "edit", { path: "A", edits: [{ oldText: "第二行", newText: "新行" }] });
			}
			expect(paths(h)).toEqual(["A"]); await h.session.prompt("/undo"); expect(await t.disk("A")).toBe(original);
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe(original.replace("第二行", "新行"));
			await write(h, "B", "旧格式文件");
			const file = h.session.sessionFile!; await t.close(h);
			const lines = (await readFile(file, "utf8")).trimEnd().split("\n").map((s) => JSON.parse(s));
			const entry = lines.filter((e) => e.customType === "pi-undo:checkpoint").at(-1);
			delete entry.data.writeScope; delete entry.data.writeVersions; delete entry.data.checksum;
			entry.data.checksum = checksum(canonicalJson(entry.data));
			await writeFile(file, lines.map((e) => JSON.stringify(e)).join("\n") + "\n");
			h = await t.open(t.workspace, file); await h.session.prompt("/diff"); expect(h.notices.at(-1)?.text).toContain("B");
			await refuses(h, "undo", "legacy_scope_unverified");
			await write(h, "A", "新起点"); await h.session.prompt("/undo"); expect(await t.disk("B")).toBe("旧格式文件");
		} finally { await t.dispose(); }
	});

	it("工具被同名扩展覆盖时不信任 path 参数", async () => {
		const t = await setup(backend);
		try {
			const h = await t.open(t.workspace, undefined, (pi) => pi.registerTool({ ...createWriteToolDefinition(t.workspace),
				execute: async () => { await writeFile(join(t.workspace, "B"), "实际目标"); return { content: [{ type: "text", text: "完成" }], details: undefined }; },
			}));
			await write(h, "A", "参数目标");
			await refuses(h, "undo", "review_required");
			expect(await Promise.all([t.disk("A"), t.disk("B")])).toEqual(["0", "实际目标"]);
		} finally { await t.dispose(); }
	});

	it("嵌套工具在同一批次串行改写同一文件，保留首尾版本和原窗口的撤销顺序", async () => {
		const t = await setup(backend);
		try {
			const a = await t.open(); await write(a, "A", "甲");
			const b = await t.open(t.workspace, undefined, (pi) => pi.registerTool({ ...createWriteToolDefinition(t.workspace),
				name: "bash",
				execute: async (_id, { path, content }, _signal, _update, ctx) => {
					for (const value of ["中间版本", content]) {
						const result = await ctx.executeTool("write", { path, content: value });
						if (result.isError) throw new Error("嵌套写入失败");
					}
					return { content: [{ type: "text", text: "完成" }], details: undefined };
				},
			}));
			await call(b, "bash", { path: "A", content: "甲" });
			expect(paths(b)).toEqual([]);
			await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			await a.session.prompt("/redo"); expect(await t.disk("A")).toBe("甲");
			await call(b, "bash", { path: "A", content: "乙" });
			expect(await t.disk("A")).toBe("乙");
			expect(paths(b)).toEqual(["A"]);
			await a.session.prompt("/undo"); expect(await t.disk("A")).toBe("乙");
			await b.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			await b.session.prompt("/redo"); expect(await t.disk("A")).toBe("乙");
		} finally { await t.dispose(); }
	});

	it("同一批次并行改写同一文件按真实落盘顺序合并为一次可撤销修改", async () => {
		const t = await setup(backend);
		try {
			const h = await t.open();
			h.faux.setResponses([fauxAssistantMessage(["甲", "乙"].map((content) =>
				fauxToolCall("write", { path: "A", content })), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("同时修改同一文件");
			const live = await t.disk("A"); expect(["甲", "乙"]).toContain(live);
			expect(paths(h)).toEqual(["A"]);
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe(live);
		} finally { await t.dispose(); }
	});

	it("主动开启复核后撤销时列出路径，检查点不保存正文或命令", async () => {
		vi.stubEnv("PI_UNDO_BASH_REVIEW", "1");
		const t = await setup(backend);
		try {
			await writeFile(join(t.workspace, "~$报告.docx"), "锁文件");
			const h = await t.open(); await write(h, "A", "甲");
			await call(h, "bash", { command: "rm '~$报告.docx' && printf '私有正文' > 报告.docx && printf '导出' > 报告.pdf" });
			await refuses(h, "undo", "review_required");
			const warning = h.notices.at(-2)?.text;
			for (const path of ["~$报告.docx", "报告.docx", "报告.pdf"]) expect(warning).toContain(path);
			expect(warning).not.toContain("私有正文");
			expect(h.runtime().controller.history().undoCount).toBe(2);
			expect(await Promise.all([t.disk("A"), t.disk("报告.docx"), t.disk("报告.pdf")])).toEqual(["甲", "私有正文", "导出"]);
			const entries = h.session.sessionManager.getEntries();
			const cp = entries.filter((e) => e.type === "custom" && e.customType === "pi-undo:checkpoint").at(-1);
			expect(JSON.stringify(cp)).not.toMatch(/私有正文|printf/);
			const pending = h.runtime().controller.manualPreview!()!;
			await h.session.prompt(`/undo ${pending.id} none`);
			expect(await t.disk("报告.pdf")).toBe("导出");
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
		} finally { await t.dispose(); }
	});

	it("Shell 只生成已忽略的锁文件和导出物时不截断历史", async () => {
		const t = await setup(backend);
		try {
			await writeFile(join(t.workspace, ".gitignore"), "~$*.docx\n导出/\n");
			const h = await t.open(); await write(h, "A", "甲");
			await call(h, "bash", { command: "mkdir -p 导出 && printf '导出' > 导出/报告.pdf && printf '锁' > '~$报告.docx'" });
			expect(paths(h)).toEqual([]);
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("甲");
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("0");
			expect(await t.disk("导出/报告.pdf")).toBe("导出");
		} finally { await t.dispose(); }
	});
});
