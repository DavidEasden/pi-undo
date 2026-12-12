import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createWriteToolDefinition, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "../src/atomic-fs.ts";
import { hasDurablePack } from "../src/durable-pack.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { FileVersions } from "../src/file-versions.ts";
import { FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import { IdleMaintenance } from "../src/idle-maintenance.ts";
import { JournalStore } from "../src/journal.ts";
import * as nativeSync from "../src/native-sync.ts";
import { nativeExecutable } from "../src/native-restore.ts";
import { probeNativeCapability } from "../src/native-capabilities.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { WorkspaceLock, workspaceLockPath } from "../src/workspace-lock.ts";
import { WorkspaceOwnership } from "../src/workspace-ownership.ts";
import { createGitRepo } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, delay, setUpRun, waitForRecoveryDrain, type SdkHarness } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function setup(backend: string) {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const t = await createTempRoot();
	const sub = join(t.workspace, "sub");
	await mkdir(sub);
	for (const p of ["A", "B", "sub/B"]) await writeFile(join(t.workspace, p), "0");
	const windows: SdkHarness[] = [];
	const open = async (cwd = t.workspace, file?: string, extension?: (pi: ExtensionAPI) => void) => {
		const h = await createHarness({ workspace: cwd, agentDir: t.agentDir, tools: ["read", "edit", "write", "bash"],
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

it.each(["files", "git"])("%s 基线在工具写入之后才报错，不重采新现场、不漏报、重启不误撤上一轮", async (backend) => {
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
		expect(failures).toBe(1);
		expect(h.notices.filter((n) => n.text.includes("模拟迟到的输入快照错误"))).toHaveLength(1);
		await refuses(h, "undo", "history_paused");
		const file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
		await refuses(h, "undo", "history_paused");
		expect(await t.disk("A")).toBe("本轮");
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
		lease = await other.acquireToolFence();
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

it("两个独立项目的内置写入可并发，未知范围的 Shell 仍等本地写入结束", async () => {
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
		const fence = vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence");
		shell = call(b, "bash", { command: "printf 1 > X" });
		await vi.waitFor(() => expect(fence).toHaveBeenCalled());
		expect(await Promise.race([shell.then(() => true), delay(100).then(() => false)])).toBe(false);
		release(); await Promise.all([active, shell]);
		expect(await t.disk("A")).toBe("甲");
		expect(await readFile(join(otherRoot, "X"), "utf8")).toBe("1");
	} finally { release(); await Promise.allSettled([active, independent, shell]); await t.dispose(); }
});

it.each([false, true])("不同项目共享在用锁：工具自动继续或由 Esc 取消，模型断流不占锁；取消=%s", async (cancel) => {
	const t = await setup("files");
	const otherRoot = join(t.root, "另一个项目");
	await mkdir(otherRoot); await writeFile(join(otherRoot, "目标"), "原文");
	let entered!: () => void, release!: () => void;
	const ready = new Promise<void>((ok) => { entered = ok; }), gate = new Promise<void>((ok) => { release = ok; });
	let long: Promise<void> | undefined, writing: Promise<void> | undefined;
	try {
		const a = await t.open(t.workspace, undefined, (pi) => pi.on("tool_call", async (e) => {
			if (e.toolName === "bash") { entered(); await gate; }
		})), b = await t.open(otherRoot);
		long = call(a, "bash", { command: "pwd" });
		await Promise.race([ready, long.then(() => { throw new Error("未进入持锁工具"); })]);
		// 缩短普通等待时限，锁文件、宿主 signal 和回执均使用真实实现。
		const lock = new WorkspaceLock({ lockRoot: join(t.agentDir, "pi-undo-workspaces-v1", "locks"), acquireTimeoutMs: 50, retryMs: 5 });
		const fence = vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence").mockImplementation((wait) => lock.acquire("tool-writes-v1", wait));
		b.faux.setResponses([fauxAssistantMessage(fauxToolCall("write", { path: "目标", content: "已写" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated: other side closed (UND_ERR_SOCKET)" })]);
		writing = b.session.prompt("写目标");
		await vi.waitFor(() => expect(b.notices.filter((n) => n.text.includes("自动继续"))).toHaveLength(1), { timeout: 5_000 });
		expect(await readFile(join(otherRoot, "目标"), "utf8")).toBe("原文");
		if (cancel) {
			const stopped = await Promise.race([b.session.abort().then(() => true), delay(2_000).then(() => false)]);
			expect(stopped, "持锁工具仍在运行时，本窗口就应响应取消").toBe(true);
			await writing;
			expect((await lstat(workspaceLockPath(join(t.agentDir, "pi-undo-workspaces-v1", "locks"), "tool-writes-v1"))).isDirectory()).toBe(true);
		}
		release(); await Promise.all([long, writing]);
		expect(fence).toHaveBeenCalledTimes(1);
		fence.mockRestore();
		expect(await readFile(join(otherRoot, "目标"), "utf8")).toBe(cancel ? "原文" : "已写");
		if (!cancel) {
			expect(b.session.messages.some((m) => m.role === "assistant" && m.errorMessage?.includes("UND_ERR_SOCKET"))).toBe(true);
			expect(paths(b)).toEqual(["目标"]);
		}
		await write(a, "A", "下一轮"); expect(paths(a)).toEqual(["A"]);
		await write(b, "目标", "继续使用"); expect(paths(b)).toEqual(["目标"]);
		await b.session.prompt("/undo");
		expect(await readFile(join(otherRoot, "目标"), "utf8")).toBe(cancel ? "原文" : "已写");
		if (!cancel) {
			await b.session.prompt("/undo"); expect(await readFile(join(otherRoot, "目标"), "utf8")).toBe("原文");
		}
		expect(await t.disk("A")).toBe("下一轮");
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
			expect((await lstat(workspaceLockPath(join(t.agentDir, "pi-undo-workspaces-v1", "locks"), "tool-writes-v1"))).isDirectory()).toBe(true);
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
	it.each([false, true])("跨目录版本尚未刷完可做结算取证，不能发布检查点或让另一窗口写入；失败=%s", async (fail) => {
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
			const fence = vi.spyOn(WorkspaceOwnership.prototype, "acquireToolFence");
			other = write(b, "B", "乙");
			await vi.waitFor(() => expect(fence).toHaveBeenCalled(), { timeout: 5_000 });
			expect(await t.disk("B")).toBe("0");
			expect((await lstat(workspaceLockPath(join(t.agentDir, "pi-undo-workspaces-v1", "tool-scopes-v1"), t.workspace.normalize("NFC").toUpperCase().normalize("NFC")))).isDirectory()).toBe(true);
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
				await Promise.race([reached, task.then(() => { throw new Error("撤销未等到索引同步"); })]);
				expect((await journal.loadPending()).map((p) => p.state.phase)).toEqual(["CURSOR_COMMITTED"]);
				expect((await lstat(workspaceLockPath(join(registry, "locks"), "tool-writes-v1"))).isDirectory()).toBe(true);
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

	it.each([false, true])("普通 input 基线失败仍执行，但不能撤回或重做旧轮；重启及下一轮后仍不越界，已有 redo=%s", async (redo) => {
		const t = await setup(backend);
		try {
			let h = await t.open(); await write(h, "A", "1");
			if (redo) await h.session.prompt("/undo");
			await waitForRecoveryDrain(t.sessionDir);
			const fail = vi.spyOn((backend === "files" ? FilesystemDiscovery : RootDiscovery).prototype, "discover").mockRejectedValue(new Error("测试输入前捕获失败"));
			try { await write(h, "A", "2"); } finally { fail.mockRestore(); }
			expect(await t.disk("A")).toBe("2");
			await refuses(h, "undo", "history_paused"); await refuses(h, "redo", "history_paused");
			let file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
			await refuses(h, "undo", "history_paused");
			if (!redo) {
				await h.session.prompt("/diff"); expect(h.notices.at(-1)?.text).toContain("A");
				expect(h.runtime().controller.history().undoCount).toBe(0);
			}
			await write(h, "A", "3"); file = h.session.sessionFile!; await t.close(h); h = await t.open(t.workspace, file);
			expect(h.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("2");
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("2");
		} finally { await t.dispose(); }
	});

	it("内置 edit 按真实 BOM、换行和路径取证；旧检查点保持可读不默认覆盖", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open(); const original = "\ufeff第一行\r\n第二行\r\n";
			await writeFile(join(t.workspace, "A"), original);
			await call(h, "edit", { path: "@A", edits: [{ oldText: "第二行", newText: "新行" }] });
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

	it("同一批次并行改写同一文件仍暂停，不能当作串行回执", async () => {
		const t = await setup(backend);
		try {
			const h = await t.open();
			h.faux.setResponses([fauxAssistantMessage(["甲", "乙"].map((content) =>
				fauxToolCall("write", { path: "A", content })), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("同时修改同一文件");
			const live = await t.disk("A"); expect(["甲", "乙"]).toContain(live);
			await refuses(h, "undo", "history_paused"); expect(await t.disk("A")).toBe(live);
		} finally { await t.dispose(); }
	});

	it("Shell 写入可见产物待确认；撤销时列出路径，检查点不保存正文或命令", async () => {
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
