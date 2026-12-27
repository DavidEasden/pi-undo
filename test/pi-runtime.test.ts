import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { systemExternalCandidatePaths } from "../src/external-directory.ts";
import { isCheckpointAfterPending } from "../src/controller.ts";
import { prepareCheckpointDiff } from "../src/diff-view.ts";
import { GitRunner } from "../src/git-runner.ts";
import type { CheckpointRecord, CursorState, ManifestId, SessionFileIdentity } from "../src/model.ts";
import { createPiUndoRuntime as createRuntime } from "../src/pi-runtime.ts";
import { persistRecoveryBoundary } from "../src/preserved-recovery.ts";
import { JournalRecovery } from "../src/recovery.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { sessionNavigationEntry } from "../src/session-history.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";

const temporaryRoots: string[] = [];
const runtimes: Awaited<ReturnType<typeof createRuntime>>[] = [];

async function createPiUndoRuntime(...args: Parameters<typeof createRuntime>) {
	const [context, pi, options] = args;
	const runtime = await createRuntime(context, pi, {
		...options, workspaceRegistryDir: join(context.sessionManager.getSessionDir(), "test-workspaces"),
	});
	runtimes.push(runtime);
	return runtime;
}

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
	// 后台任务可能仍在写 diagnostics 等目录，直接 rm 会偶发 ENOTEMPTY；交给 Node 退避重试。
	await Promise.all(temporaryRoots.splice(0).map((root) =>
		rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })));
	vi.unstubAllEnvs();
});

describe("Pi runtime restart", () => {
	it.skipIf(process.platform === "win32")("主目录同步输入不依赖 message_end，按写入回执建立撤销点", async () => {
		const f = await liveOperationFixture({ sessionInsideWorkspace: true });
		vi.stubEnv("HOME", f.workspace);
		vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
		const runtime = await createRuntime(f.context as any, f.pi as any);
		runtimes.push(runtime);
		const { controller, toolWrites } = runtime;
		expect(await controller.prepareInput("创建文件", { streaming: false })).toEqual({ action: "continue" });
		await controller.beforeAgentStart();
		const start = f.manager.getLeafId();
		expect(f.manager.getEntry(start!)?.customType).toBe("pi-undo:start");
		f.appendSessionEntry({ type: "message", id: "u", parentId: start, message: { role: "user", content: "创建文件" } });
		const event = { type: "tool_call", toolName: "write", toolCallId: "create", input: { path: "created.txt", content: "正文" } } as const;
		expect(await toolWrites!.before(event, true, undefined, undefined, [event.input.path])).toBeUndefined();
		const file = join(f.workspace, event.input.path);
		await writeFile(file, event.input.content);
		await toolWrites!.result({ ...event, isError: false });
		f.appendSessionEntry({ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [] } });
		await controller.agentSettled();
		expect(controller.listCheckpoints().at(-1)?.changedPaths).toEqual([event.input.path]);
		runtime.setCommandContext(f.commandContext as any);
		expect(await controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
		await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.for(["git", "files"])("%s 后端在 workspace 包含会话目录时仍能在工作区外初始化并撤销", async (backend) => {
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
		const fixture = await liveOperationFixture({ sessionInsideWorkspace: true });
		await writeFile(join(fixture.root, ".pi-undo-workspaces-v1"), "占位");
		await writeFile(join(fixture.root, ".pi-undo-sessions"), "占位");
		const sessionDir = fixture.context.sessionManager.getSessionDir();
		const externalDirs = [
			...await systemExternalCandidatePaths(join(sessionDir, ".pi-undo"), fixture.workspace, "store"),
			...await systemExternalCandidatePaths(join(sessionDir, "test-workspaces"), fixture.workspace, "workspace-registry"),
		];
		let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
		try {
			runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
			expect(runtime.controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
			expect(await runtime.controller.prepareInput("创建文件", { streaming: false })).toEqual({ action: "continue" });
			await runtime.controller.beforeAgentStart();
			const startEntryId = fixture.manager.getLeafId();
			fixture.appendSessionEntry({
				type: "message", id: "user-home", parentId: startEntryId,
				message: { role: "user", content: "创建文件" },
			});
			await writeFile(join(fixture.workspace, "created.txt"), "created\n");
			fixture.appendSessionEntry({
				type: "message", id: "assistant-home", parentId: "user-home",
				message: { role: "assistant", content: [] },
			});
			await runtime.controller.agentSettled();
			expect(runtime.controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
			expect(runtime.controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["created.txt"]);
			runtime.setCommandContext(fixture.commandContext as any);
			expect(await runtime.controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
			await expect(readFile(join(fixture.workspace, "created.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
			const sessionText = await readFile(join(sessionDir, "session.jsonl"), "utf8");
			expect(sessionText).toContain('"user-home"');
			expect(sessionText).toContain('"assistant-home"');
			expect(sessionText).toContain('"pi-undo:cursor"');
		} finally {
			if (runtime !== undefined) await disposeRuntime(runtime);
			for (const directory of externalDirs) await rm(directory, { recursive: true, force: true });
		}
	});

	it("无会话模式在 home 父目录不可写时选用外部目录并跨重启撤销", async () => {
		const { root, workspace } = await liveOperationFixture();
		const agentDir = join(workspace, ".pi", "agent");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const blockers = [join(root, ".pi-undo-sessions"), join(root, ".pi-undo-workspaces-v1")];
		for (const path of blockers) await writeFile(path, "占位");
		const externalDirs = [
			...await systemExternalCandidatePaths(join(agentDir, ".pi-undo"), workspace, "store"),
			...await systemExternalCandidatePaths(join(agentDir, "pi-undo-workspaces-v1"), workspace, "workspace-registry"),
		];
		let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
		try {
			const first = await sessionlessProcessFixture(workspace, "home-1");
			runtime = await createRuntime(first.context as any, first.pi as any);
			await runSessionlessWrite(runtime, first, workspace, "created.txt", "created\n", "创建文件");
			await runtime.dispose();
			runtime = undefined;
			for (const path of blockers) await rm(path);
			const second = await sessionlessProcessFixture(workspace, "home-2");
			runtime = await createRuntime(second.context as any, second.pi as any);
			expect(runtime.controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
			runtime.setCommandContext(second.commandContext as any);
			expect(await runtime.controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
			await expect(readFile(join(workspace, "created.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await runtime?.dispose();
			for (const directory of externalDirs) await rm(directory, { recursive: true, force: true, maxRetries: 5 });
		}
	});

	it("无会话模式可在工作区外写入 cursor 并完成撤销、重做", async () => {
		const fixture = await liveOperationFixture();
		vi.spyOn(fixture.manager, "getSessionFile").mockReturnValue(undefined as unknown as string);
		vi.stubEnv("PI_CODING_AGENT_DIR", fixture.workspace);
		const runtime = await createRuntime(fixture.context as any, fixture.pi as any);
		runtimes.push(runtime);
		expect(await runtime.controller.prepareInput("创建文件", { streaming: false })).toEqual({ action: "continue" });
		await runtime.controller.beforeAgentStart();
		const startEntryId = fixture.manager.getLeafId();
		fixture.appendSessionEntry({
			type: "message", id: "user-sessionless", parentId: startEntryId,
			message: { role: "user", content: "创建文件" },
		});
		await writeFile(join(fixture.workspace, "created.txt"), "created\n");
		fixture.appendSessionEntry({
			type: "message", id: "assistant-sessionless", parentId: "user-sessionless",
			message: { role: "assistant", content: [] },
		});
		await runtime.controller.agentSettled();

		expect(runtime.controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
		runtime.setCommandContext(fixture.commandContext as any);
		expect(await runtime.controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
		await expect(readFile(join(fixture.workspace, "created.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await runtime.controller.redo()).toMatchObject({ code: "ok", changedFiles: 1 });
		expect(await readFile(join(fixture.workspace, "created.txt"), "utf8")).toBe("created\n");

		const privateRoot = join(dirname(fixture.workspace), ".pi-undo-sessions");
		await expect(readdir(join(dirname(fixture.workspace), ".pi-undo-workspaces-v1"))).resolves.toBeDefined();
		const sessionDirectory = join(privateRoot, "sessionless-v1");
		const sessionFiles = await readdir(sessionDirectory);
		expect(sessionFiles.length).toBe(1);
		const sessionLines = (await readFile(join(sessionDirectory, sessionFiles[0]!), "utf8"))
			.trim().split("\n").map((line) => JSON.parse(line));
		expect(sessionLines[0]).toMatchObject({ type: "session" });
		expect(sessionLines.some((entry) => entry.customType === "pi-undo:checkpoint")).toBe(true);
		expect(sessionLines.some((entry) => entry.customType === "pi-undo:cursor")).toBe(true);
	});

	it("无会话模式跨重启保留历史并恢复撤销与重做", async () => {
		const base = await liveOperationFixture();
		vi.stubEnv("PI_CODING_AGENT_DIR", base.workspace);
		const workspace = base.workspace;

		const first = await sessionlessProcessFixture(workspace, "restart-p1");
		const firstRuntime = await createPiUndoRuntime(first.context as any, first.pi as any);
		await runSessionlessWrite(firstRuntime, first, workspace, "restart.txt", "saved\n", "创建文件");
		expect(firstRuntime.controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
		await disposeRuntime(firstRuntime);

		const second = await sessionlessProcessFixture(workspace, "restart-p2");
		const secondRuntime = await createPiUndoRuntime(second.context as any, second.pi as any);
		expect(secondRuntime.controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
		secondRuntime.setCommandContext(second.commandContext as any);
		const undone = await secondRuntime.controller.undo();
		expect(undone).toMatchObject({ code: "ok", changedFiles: 1 });
		expect(undone.message).toContain("仅更新文件");
		await expect(readFile(join(workspace, "restart.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(secondRuntime.controller.history()).toMatchObject({ undoCount: 0, redoCount: 1, locked: false });
		await disposeRuntime(secondRuntime);

		const third = await sessionlessProcessFixture(workspace, "restart-p3");
		const thirdRuntime = await createPiUndoRuntime(third.context as any, third.pi as any);
		expect(thirdRuntime.controller.history()).toMatchObject({ undoCount: 0, redoCount: 1, locked: false });
		thirdRuntime.setCommandContext(third.commandContext as any);
		const redone = await thirdRuntime.controller.redo();
		expect(redone).toMatchObject({ code: "ok", changedFiles: 1 });
		expect(await readFile(join(workspace, "restart.txt"), "utf8")).toBe("saved\n");
		expect(thirdRuntime.controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("无会话模式重启后的新轮次可接在旧历史上继续撤销", async () => {
		const base = await liveOperationFixture();
		vi.stubEnv("PI_CODING_AGENT_DIR", base.workspace);
		const workspace = base.workspace;

		const first = await sessionlessProcessFixture(workspace, "continue-p1");
		const firstRuntime = await createPiUndoRuntime(first.context as any, first.pi as any);
		await runSessionlessWrite(firstRuntime, first, workspace, "old.txt", "old\n", "旧轮次");
		await disposeRuntime(firstRuntime);

		const second = await sessionlessProcessFixture(workspace, "continue-p2");
		const secondRuntime = await createPiUndoRuntime(second.context as any, second.pi as any);
		expect(secondRuntime.controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
		secondRuntime.setCommandContext(second.commandContext as any);
		await runSessionlessWrite(secondRuntime, second, workspace, "new.txt", "new\n", "新轮次");
		expect(secondRuntime.controller.history()).toMatchObject({ undoCount: 2, redoCount: 0, locked: false });

		expect(await secondRuntime.controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
		await expect(readFile(join(workspace, "new.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(workspace, "old.txt"), "utf8")).toBe("old\n");
		expect(await secondRuntime.controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
		await expect(readFile(join(workspace, "old.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(secondRuntime.controller.history()).toMatchObject({ undoCount: 0, redoCount: 2, locked: false });

		expect(await secondRuntime.controller.redo()).toMatchObject({ code: "ok", changedFiles: 1 });
		expect(await readFile(join(workspace, "old.txt"), "utf8")).toBe("old\n");
		expect(await secondRuntime.controller.redo()).toMatchObject({ code: "ok", changedFiles: 1 });
		expect(await readFile(join(workspace, "new.txt"), "utf8")).toBe("new\n");
		expect(secondRuntime.controller.history()).toMatchObject({ undoCount: 2, redoCount: 0, locked: false });
	});

	it.each([false, true])("400 轮历史只读取常数次条目，脱离分支的损坏记录不能覆盖可信检查点，交错重做=%s", async (detached) => {
		const { context, pi } = await runtimeFixture("checkpoint");
		const manager = context.sessionManager;
		const identity = sessionIdentity(manager.getSessionFile(), manager.getHeader());
		const entries = manager.getEntries();
		for (let i = 2; i <= 400; i++) {
			const cp = checkpointRecord(identity, i);
			if (detached) {
				const prior = entries.at(-1).data;
				entries.push({ type: "custom", id: "redo-" + i, parentId: prior.endLeafId, customType: "pi-undo:cursor",
					data: cursorState(identity, { opId: "redo-operation-" + i, action: "redo", toLogicalLeaf: prior.endLeafId,
						undoHead: prior.checkpointId, redoStack: [], rollbackManifestId: prior.beforeManifestId }) });
			}
			entries.push(
				{ type: "custom", id: cp.startEntryId, parentId: entries.at(-1).id, customType: "pi-undo:start",
					data: { sourceLogicalLeaf: "assistant-" + (i - 1) } },
				{ type: "message", id: cp.userEntryId, parentId: cp.startEntryId, message: { role: "user" } },
				{ type: "message", id: cp.endLeafId, parentId: cp.userEntryId, message: { role: "assistant" } },
				{ type: "custom", id: "cp-" + i, parentId: cp.endLeafId, customType: "pi-undo:checkpoint", data: cp },
			);
		}
		entries.push({ ...entries.at(-1), id: "broken", data: { ...entries.at(-1).data, checksum: "0".repeat(64) } });
		manager.getLeafId = () => "cp-400";
		const reads = vi.spyOn(manager, "getEntries");
		const runtime = await createPiUndoRuntime(context as any, pi as any, { deferRootDiscovery: true });
		expect(runtime.controller.listCheckpoints().map(cp => cp.checkpointId))
			.toEqual(Array.from({ length: 400 }, (_, i) => "checkpoint-" + (i + 1)));
		expect(reads.mock.calls.length).toBeLessThan(25);
		reads.mockClear();
		entries.push({ type: "message", id: "follow-up", parentId: "user-400", message: { role: "user" } });
		expect(sessionNavigationEntry(manager as any, "user-400")).toBe("follow-up");
		expect(reads).toHaveBeenCalledTimes(1);
	});

	it("游标不能通过重复的检查点编号恢复不明确的分支", async () => {
		const { context, pi } = await runtimeFixture("cursor");
		const entries = context.sessionManager.getEntries();
		entries.push({ ...entries[3], id: "duplicate" });
		await expect(createPiUndoRuntime(context as any, pi as any)).rejects.toThrow("cursor checkpoint 不可信");
	});

	it("物理父链无环但旧游标反向引用后续检查点时拒绝循环历史", async () => {
		const { context, pi } = await runtimeFixture("redo-cursor-then-run");
		const manager = context.sessionManager;
		const cursor = manager.getEntry("redo-cursor-entry");
		cursor.data = cursorState(sessionIdentity(manager.getSessionFile(), manager.getHeader()), {
			opId: "redo-operation-1", action: "redo", toLogicalLeaf: "assistant-1",
			undoHead: "checkpoint-2", redoStack: [], rollbackManifestId: "d".repeat(64) as ManifestId,
		});
		await expect(createPiUndoRuntime(context as any, pi as any)).rejects.toThrow("会话逻辑历史存在循环");
	});

	it.each(["checkpoint", "two-cursors", "redo-cursor-then-run", "barrier", "pending-input"] as const)(
		"保留现场的持久边界屏蔽旧 %s，重启不恢复旧历史或暂停状态", async (scenario) => {
			const fixture = await runtimeFixture(scenario);
			const manager = fixture.context.sessionManager;
			const identity = sessionIdentity(manager.getSessionFile(), manager.getHeader());
			await persistRecoveryBoundary(join(manager.getSessionDir(), ".pi-undo"), identity, manager.getEntries().at(-1)!.id);
			const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
			expect(runtime.controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
			expect(await runtime.controller.undo()).toMatchObject({ code: "noop" });
			expect(await runtime.controller.redo()).toMatchObject({ code: "noop" });
			const manifests = vi.spyOn(SnapshotStore.prototype, "loadManifest");
			try {
			await expect(runtime.controller.beforeTree({ targetLeafId: "assistant-1" })).resolves.toEqual({ cancel: true, sessionOnlyAvailable: true });
				expect(manifests).not.toHaveBeenCalled();
			} finally { manifests.mockRestore(); }
		},
	);

	it("恢复边界不屏蔽其后新增的可信检查点", async () => {
		const fixture = await runtimeFixture("redo-cursor-then-run");
		const manager = fixture.context.sessionManager;
		await persistRecoveryBoundary(join(manager.getSessionDir(), ".pi-undo"),
			sessionIdentity(manager.getSessionFile(), manager.getHeader()), "redo-cursor-entry");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
		expect(runtime.controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		expect(runtime.controller.listCheckpoints().map((checkpoint) => checkpoint.checkpointId)).toEqual(["checkpoint-2"]);
	});

	it("从当前 branch 的可信 checkpoint 恢复 undo 栈", async () => {
		const fixture = await runtimeFixture("checkpoint");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(runtime.controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("从 undo cursor 前缀恢复 checkpoint 对应的 redo safety manifest", async () => {
		const fixture = await runtimeFixture("cursor");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(runtime.controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
	});

	it("barrier 比最后 checkpoint 新时保持 history paused", async () => {
		const fixture = await runtimeFixture("barrier");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(await runtime.controller.undo()).toEqual({ code: "history_paused", changedFiles: 0 });
	});

	it.each(["pending-input", "durable-start"] as const)("新输入尚未结算就退出，重启后不得误撤上一轮：%s", async (scenario) => {
		const fixture = await runtimeFixture(scenario);
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(await runtime.controller.undo()).toEqual({ code: "history_paused", changedFiles: 0 });
	});

	it("未结算的取消输入之后已有新检查点，重启不再暂停历史", async () => {
		const fixture = await runtimeFixture("pending-input-then-run");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(runtime.controller.history().undoCount).toBe(1);
		// 夹具没有真实 manifest，已解除暂停后会在捕获安全快照时失败，而不是 history_paused。
		expect((await runtime.controller.undo()).code).toBe("capture_failed");
	});

	it("从连续 undo cursor 前缀恢复完整 redo frontier", async () => {
		const fixture = await runtimeFixture("two-cursors");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(runtime.controller.history()).toEqual({ undoCount: 0, redoCount: 2, locked: false });
	});

	it("忽略 fork 或 import 复制来的旧 session cursor", async () => {
		const fixture = await runtimeFixture("foreign-cursor");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(runtime.controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("redo cursor 与 checkpoint entry 为 sibling 时仍从可信 checkpoint branch 重建 undo frontier", async () => {
		const fixture = await runtimeFixture("redo-cursor");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(runtime.controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("redo 后继续新 run，重启时保留 detached checkpoint frontier", async () => {
		const fixture = await runtimeFixture("redo-cursor-then-run");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(runtime.controller.history()).toEqual({ undoCount: 2, redoCount: 0, locked: false });
		expect(runtime.controller.listCheckpoints().map((checkpoint) => checkpoint.checkpointId))
			.toEqual(["checkpoint-1", "checkpoint-2"]);
	});

	it("runtime 启动阶段完成 recovery 后 controller.recover 不重复执行", async () => {
		const fixture = await runtimeFixture("checkpoint");
		const recovery = vi.spyOn(JournalRecovery.prototype, "recover");
		try {
			const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
			await runtime.controller.recover();
			expect(recovery).toHaveBeenCalledTimes(1);
		} finally {
			recovery.mockRestore();
		}
	});
});

describe("Pi runtime cursor durability", () => {
	// 这里验证 Git 根发现、原生变更游标及延迟构树。
	beforeEach(() => { vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git"); });

	it("workspace snapshot 完全相同时 settled 跳过昂贵的 tree plan", async () => {
		const fixture = await liveOperationFixture();
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
		expect(await runtime.controller.prepareInput("只读 run", { streaming: false })).toEqual({ action: "continue" });
		await runtime.controller.beforeAgentStart();
		const startEntryId = fixture.manager.getLeafId();
		fixture.appendSessionEntry({
			type: "message",
			id: "user-readonly",
			parentId: startEntryId,
			message: { role: "user", content: "只读 run" },
		});
		fixture.appendSessionEntry({
			type: "message",
			id: "assistant-readonly",
			parentId: "user-readonly",
			message: { role: "assistant", content: [] },
		});
		const plan = vi.spyOn(RestoreEngine.prototype, "plan");

		await runtime.controller.agentSettled();

		expect(plan).not.toHaveBeenCalled();
		plan.mockRestore();
		expect(runtime.controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
	});

	it("无变化 settled 复用 baseline，不 write-tree/hash-object/update-index", async () => {
		const fixture = await liveOperationFixture();
		await writeFile(join(fixture.workspace, "stable.txt"), "stable\n");
		// 叶子缓存采用 2s racily-clean 窗口；文件必须早于首次 capture 的 verifiedAt。
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
		expect(await runtime.controller.prepareInput("只读 run", { streaming: false })).toEqual({ action: "continue" });
		await runtime.controller.beforeAgentStart();
		const startEntryId = fixture.manager.getLeafId();
		fixture.appendSessionEntry({
			type: "message",
			id: "user-stable",
			parentId: startEntryId,
			message: { role: "user", content: "只读 run" },
		});
		fixture.appendSessionEntry({
			type: "message",
			id: "assistant-stable",
			parentId: "user-stable",
			message: { role: "assistant", content: [] },
		});
		const git = vi.spyOn(GitRunner.prototype, "run");
		try {
			await runtime.controller.agentSettled();
			const expensive = git.mock.calls.filter(([args]) =>
				args.includes("write-tree") || args.includes("hash-object") || args.includes("update-index"));
			expect(expensive).toEqual([]);
		} finally {
			git.mockRestore();
		}
		const checkpoint = runtime.controller.listCheckpoints().at(-1);
		expect(checkpoint?.changedPaths).toEqual([]);
		expect(checkpoint?.beforeManifestId).toBe(checkpoint?.afterManifestId);
	});

	it.skipIf(process.platform !== "darwin")("native 可信空变更结算直接复用 before，不调用 captureBaseline", async () => {
		const fixture = await liveOperationFixture();
		// 让后续 discovery 继续选择 native 扫描，从而拿到变更序号。
		await Promise.all(Array.from({ length: 70 }, (_, index) =>
			mkdir(join(fixture.workspace, `dir-${index}`), { recursive: true })));
		await writeFile(join(fixture.workspace, "stable.txt"), "stable\n");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
		const captureBaseline = vi.spyOn(SnapshotStore.prototype, "captureBaseline");
		try {
			expect(await runtime.controller.prepareInput("只读 run", { streaming: false })).toEqual({ action: "continue" });
			await runtime.controller.beforeAgentStart();
			const startEntryId = fixture.manager.getLeafId();
			fixture.appendSessionEntry({
				type: "message",
				id: "user-fast-settle",
				parentId: startEntryId,
				message: { role: "user", content: "只读 run" },
			});
			fixture.appendSessionEntry({
				type: "message",
				id: "assistant-fast-settle",
				parentId: "user-fast-settle",
				message: { role: "assistant", content: [] },
			});

			await runtime.controller.agentSettled();

			expect(captureBaseline).not.toHaveBeenCalled();
			const checkpoint = runtime.controller.listCheckpoints().at(-1);
			expect(checkpoint?.changedPaths).toEqual([]);
			expect(checkpoint?.beforeManifestId).toBe(checkpoint?.afterManifestId);
			const diagnosticPath = join(fixture.context.sessionManager.getSessionDir(),
				".pi-undo", "diagnostics", "session-live-settlement-diagnostic.json");
			await vi.waitFor(async () => {
				const diagnostic = JSON.parse(await readFile(diagnosticPath, "utf8"));
				expect(diagnostic.backend).toBe("git");
				expect(diagnostic.settlement.fastPath).toBe("no_changes");
				expect(diagnostic.settlement.timings).toEqual(expect.arrayContaining([
					expect.objectContaining({ phase: "settled.changeProbe" }),
				]));
				expect(diagnostic.settlement.timings).not.toEqual(expect.arrayContaining([
					expect.objectContaining({ phase: "settled.capture" }),
				]));
			});
		} finally {
			captureBaseline.mockRestore();
		}
	});

	it.skipIf(process.platform !== "darwin")("native 文件变更使用输入 topology 做作用域捕获", async () => {
		const fixture = await liveOperationFixture();
		await Promise.all(Array.from({ length: 70 }, (_, index) =>
			mkdir(join(fixture.workspace, `dir-${index}`), { recursive: true })));
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
		const captureIncremental = vi.spyOn(SnapshotStore.prototype, "captureIncremental");
		const captureBaseline = vi.spyOn(SnapshotStore.prototype, "captureBaseline");
		try {
			expect(await runtime.controller.prepareInput("写入 run", { streaming: false })).toEqual({ action: "continue" });
			await runtime.controller.beforeAgentStart();
			const startEntryId = fixture.manager.getLeafId();
			fixture.appendSessionEntry({
				type: "message",
				id: "user-write-settle",
				parentId: startEntryId,
				message: { role: "user", content: "写入 run" },
			});
			fixture.appendSessionEntry({
				type: "message",
				id: "assistant-write-settle",
				parentId: "user-write-settle",
				message: { role: "assistant", content: [] },
			});
			await writeFile(join(fixture.workspace, "tracked.txt"), "after\n");
			await new Promise((resolve) => setTimeout(resolve, 50));

			await runtime.controller.agentSettled();

			expect(captureBaseline).not.toHaveBeenCalled();
			const checkpoint = runtime.controller.listCheckpoints().at(-1);
			expect(checkpoint?.changedPaths).toEqual(["tracked.txt"]);
			expect(checkpoint?.beforeManifestId).toBe(checkpoint?.afterManifestId);
			expect(isCheckpointAfterPending(checkpoint!)).toBe(true);
			const diagnosticPath = join(fixture.context.sessionManager.getSessionDir(),
				".pi-undo", "diagnostics", "session-live-settlement-diagnostic.json");
			await vi.waitFor(async () => {
				const diagnostic = JSON.parse(await readFile(diagnosticPath, "utf8"));
				expect(diagnostic.settlement.fastPath).toBe("pending_delta");
				expect(diagnostic.settlement.timings).toEqual(expect.arrayContaining([
					expect.objectContaining({ phase: "settled.changeProbe" }),
				]));
				expect(diagnostic.settlement.timings).not.toEqual(expect.arrayContaining([
					expect.objectContaining({ phase: "settled.deltaCapture" }),
				]));
			});
			runtime.setCommandContext(fixture.commandContext as any);
			expect(await runtime.controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
			expect(captureIncremental.mock.calls.some(([, , scope]) => scope.includes("tracked.txt"))).toBe(true);
			await expect(readFile(join(fixture.workspace, "tracked.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await runtime.controller.redo()).toMatchObject({ code: "ok", changedFiles: 1 });
			expect(await readFile(join(fixture.workspace, "tracked.txt"), "utf8")).toBe("after\n");
		} finally {
			captureBaseline.mockRestore();
			captureIncremental.mockRestore();
		}
	});

	it.skipIf(process.platform !== "darwin")("pending after 可由 /diff 路径按需物化", async () => {
		const fixture = await liveOperationFixture();
		await Promise.all(Array.from({ length: 70 }, (_, index) =>
			mkdir(join(fixture.workspace, `dir-${index}`), { recursive: true })));
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
		expect(await runtime.controller.prepareInput("写入 run", { streaming: false })).toEqual({ action: "continue" });
		await runtime.controller.beforeAgentStart();
		const startEntryId = fixture.manager.getLeafId();
		fixture.appendSessionEntry({
			type: "message",
			id: "user-diff-pending",
			parentId: startEntryId,
			message: { role: "user", content: "写入 run" },
		});
		fixture.appendSessionEntry({
			type: "message",
			id: "assistant-diff-pending",
			parentId: "user-diff-pending",
			message: { role: "assistant", content: [] },
		});
		await writeFile(join(fixture.workspace, "tracked.txt"), "after\n");
		await new Promise((resolve) => setTimeout(resolve, 50));
		await runtime.controller.agentSettled();

		const checkpoint = runtime.controller.listCheckpoints().at(-1)!;
		expect(isCheckpointAfterPending(checkpoint)).toBe(true);
		const afterManifestId = await runtime.controller.materializeAfter?.(checkpoint);
		expect(afterManifestId).toBeDefined();
		const resolved = runtime.controller.listCheckpoints().at(-1)!;
		expect(isCheckpointAfterPending(resolved)).toBe(false);
		const diff = await prepareCheckpointDiff(runtime.diffSource!, {
			beforeManifestId: resolved.beforeManifestId,
			afterManifestId: afterManifestId!,
			changedPaths: resolved.changedPaths,
		});
		expect(diff.files.map((file) => file.path)).toContain("tracked.txt");
	});

	it.skipIf(process.platform !== "darwin")("最新 pending 检查点允许树导航", async () => {
		const fixture = await liveOperationFixture();
		await Promise.all(Array.from({ length: 70 }, (_, index) =>
			mkdir(join(fixture.workspace, `dir-${index}`), { recursive: true })));
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
		expect(await runtime.controller.prepareInput("写入 run", { streaming: false })).toEqual({ action: "continue" });
		await runtime.controller.beforeAgentStart();
		const startEntryId = fixture.manager.getLeafId();
		fixture.appendSessionEntry({
			type: "message",
			id: "user-tree-pending",
			parentId: startEntryId,
			message: { role: "user", content: "写入 run" },
		});
		fixture.appendSessionEntry({
			type: "message",
			id: "assistant-tree-pending",
			parentId: "user-tree-pending",
			message: { role: "assistant", content: [] },
		});
		await writeFile(join(fixture.workspace, "tracked.txt"), "after\n");
		await new Promise((resolve) => setTimeout(resolve, 50));
		await runtime.controller.agentSettled();

		const treePreparation = await runtime.controller.beforeTree({ targetLeafId: "assistant-tree-pending" });
		expect(treePreparation).toBeUndefined();
		await runtime.controller.afterTree({ newLeafId: "assistant-tree-pending" });
		expect(runtime.controller.history().undoCount).toBe(1);
	});

	it.each([true, false])("settled 按变更证明选择增量或完整捕获，两者均可撤销、重做（可信游标=%s）", async (trusted) => {
		const fixture = await liveOperationFixture();
		await writeFile(join(fixture.workspace, "tracked.txt"), "before\n");
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);
		const cursor = { sequence: 1, instance: "test" };
		using cursorSpy = vi.spyOn(RootDiscovery.prototype, "changeCursor").mockReturnValue(trusted ? cursor : undefined);
		using changes = vi.spyOn(RootDiscovery.prototype, "changesSince").mockResolvedValue({
			...cursor, sequence: 2, trusted: true, files: ["tracked.txt"], directories: [],
		});
		expect(await runtime.controller.prepareInput("改文件", { streaming: false })).toEqual({ action: "continue" });
		await runtime.controller.beforeAgentStart();
		const startEntryId = fixture.manager.getLeafId();
		fixture.appendSessionEntry({
			type: "message",
			id: "user-changed",
			parentId: startEntryId,
			message: { role: "user", content: "改文件" },
		});
		await writeFile(join(fixture.workspace, "tracked.txt"), "after\n");
		fixture.appendSessionEntry({
			type: "message",
			id: "assistant-changed",
			parentId: "user-changed",
			message: { role: "assistant", content: [] },
		});
		const captureBaseline = vi.spyOn(SnapshotStore.prototype, "captureBaseline");
		const git = vi.spyOn(GitRunner.prototype, "run");
		try {
			await runtime.controller.agentSettled();
			const checkpoint = runtime.controller.listCheckpoints().at(-1);
			expect(checkpoint?.changedPaths).toEqual(["tracked.txt"]);
			expect(cursorSpy).toHaveBeenCalled();
			expect(changes.mock.calls.length > 0).toBe(trusted);
			expect(isCheckpointAfterPending(checkpoint!)).toBe(trusted);
			expect(captureBaseline).toHaveBeenCalledTimes(trusted ? 0 : 1);
			runtime.setCommandContext(fixture.commandContext as any);
			expect(await runtime.controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
			expect(captureBaseline).toHaveBeenCalledTimes(trusted ? 0 : 1);
			expect(git.mock.calls.some(([args]) => args.includes("write-tree"))).toBe(true);
			expect(await readFile(join(fixture.workspace, "tracked.txt"), "utf8")).toBe("before\n");
			expect(await runtime.controller.redo()).toMatchObject({ code: "ok", changedFiles: 1 });
			expect(await readFile(join(fixture.workspace, "tracked.txt"), "utf8")).toBe("after\n");
		} finally {
			git.mockRestore();
			captureBaseline.mockRestore();
		}
	});

	it("append cursor 后使用最新 leaf 校验当前 branch", async () => {
		const fixture = await liveOperationFixture();
		const runtime = await createPiUndoRuntime(fixture.context as any, fixture.pi as any);

		expect(await runtime.controller.prepareInput("创建文件", { streaming: false })).toEqual({ action: "continue" });
		await runtime.controller.beforeAgentStart();
		const startEntryId = fixture.manager.getLeafId();
		fixture.appendSessionEntry({
			type: "message",
			id: "user-live",
			parentId: startEntryId,
			message: { role: "user", content: "创建文件" },
		});
		await writeFile(join(fixture.workspace, "created.txt"), "created\n");
		fixture.appendSessionEntry({
			type: "message",
			id: "assistant-live",
			parentId: "user-live",
			message: { role: "assistant", content: [] },
		});
		await runtime.controller.agentSettled();
		runtime.setCommandContext(fixture.commandContext as any);

		expect(await runtime.controller.undo()).toMatchObject({ code: "ok", changedFiles: 1, refillPrompt: "创建文件" });
		expect(runtime.controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
	});
});

async function disposeRuntime(runtime: Awaited<ReturnType<typeof createRuntime>>): Promise<void> {
	const index = runtimes.indexOf(runtime);
	if (index >= 0) runtimes.splice(index, 1);
	await runtime.dispose();
}

async function sessionlessProcessFixture(workspace: string, prefix: string) {
	const entries: any[] = [];
	let leafId: string | null = null;
	const header = { type: "session", id: `${prefix}-session`, timestamp: new Date().toISOString(), cwd: workspace };
	const appendSessionEntry = (entry: any) => {
		entries.push(entry);
		leafId = entry.id;
	};
	const manager = {
		getEntries: () => entries,
		getLeafId: () => leafId,
		getEntry: (id: string) => entries.find((entry) => entry.id === id),
		getSessionFile: () => undefined,
		getSessionDir: () => join(workspace, ".unused-session-dir"),
		getSessionId: () => header.id,
		getHeader: () => header,
	};
	const context = {
		cwd: workspace,
		mode: "tui",
		sessionManager: manager,
		isIdle: () => true,
		abort: () => {},
		ui: {
			setStatus: () => {},
			notify: () => {},
			getEditorText: () => "",
			setEditorText: () => {},
		},
	};
	const pi = {
		appendEntry(customType: string, data: unknown) {
			appendSessionEntry({
				type: "custom", id: `${prefix}-entry-${entries.length}`, parentId: leafId, customType, data,
			});
		},
	};
	const commandContext = {
		async navigateTree(targetId: string) {
			const target = manager.getEntry(targetId);
			leafId = target?.message?.role === "user" ? target.parentId : targetId;
			return { cancelled: false };
		},
	};
	return { context, pi, manager, commandContext, appendSessionEntry };
}

async function runSessionlessWrite(
	runtime: Awaited<ReturnType<typeof createRuntime>>,
	process: Awaited<ReturnType<typeof sessionlessProcessFixture>>,
	workspace: string,
	file: string,
	content: string,
	prompt: string,
): Promise<void> {
	expect(await runtime.controller.prepareInput(prompt, { streaming: false })).toEqual({ action: "continue" });
	await runtime.controller.beforeAgentStart();
	const startEntryId = process.manager.getLeafId();
	const userId = `${process.manager.getSessionId()}-user-${file}`;
	process.appendSessionEntry({
		type: "message", id: userId, parentId: startEntryId,
		message: { role: "user", content: prompt },
	});
	await writeFile(join(workspace, file), content);
	process.appendSessionEntry({
		type: "message", id: `${process.manager.getSessionId()}-assistant-${file}`, parentId: userId,
		message: { role: "assistant", content: [] },
	});
	await runtime.controller.agentSettled();
}

async function liveOperationFixture(options: { readonly sessionInsideWorkspace?: boolean } = {}) {
	const root = await mkdtemp(join(tmpdir(), "pi-undo-runtime-live-"));
	temporaryRoots.push(root);
	const workspace = join(root, "workspace");
	const sessionDir = options.sessionInsideWorkspace ? join(workspace, ".pi", "agent", "sessions") : join(root, "sessions");
	await mkdir(workspace, { recursive: true });
	await mkdir(sessionDir, { recursive: true });
	const sessionFile = join(sessionDir, "session.jsonl");
	const header = { type: "session", id: "session-live", timestamp: "2026-07-26T00:00:00.000Z", cwd: workspace };
	await writeFile(sessionFile, `${JSON.stringify(header)}\n`);
	const entries: any[] = [];
	let leafId: string | null = null;
	const appendSessionEntry = (entry: any) => {
		entries.push(entry);
		leafId = entry.id;
		appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
	};
	const manager = {
		getEntries: () => entries,
		getLeafId: () => leafId,
		getEntry: (id: string) => entries.find((entry) => entry.id === id),
		getSessionFile: () => sessionFile,
		getSessionDir: () => sessionDir,
		getSessionId: () => "session-live",
		getHeader: () => header,
	};
	const context = {
		cwd: workspace,
		mode: "tui",
		sessionManager: manager,
		isIdle: () => true,
		abort: () => {},
		ui: {
			setStatus: () => {},
			notify: () => {},
			getEditorText: () => "",
			setEditorText: () => {},
		},
	};
	const pi = {
		appendEntry(customType: string, data: unknown) {
			appendSessionEntry({
				type: "custom",
				id: `entry-${entries.length}`,
				parentId: leafId,
				customType,
				data,
			});
		},
	};
	const commandContext = {
		async navigateTree(targetId: string) {
			const target = manager.getEntry(targetId);
			leafId = target?.message?.role === "user" ? target.parentId : targetId;
			return { cancelled: false };
		},
	};
	return { root, workspace, context, pi, manager, commandContext, appendSessionEntry };
}

async function runtimeFixture(
	scenario: "checkpoint" | "cursor" | "barrier" | "pending-input" | "durable-start" | "pending-input-then-run" | "two-cursors" | "foreign-cursor" | "redo-cursor" | "redo-cursor-then-run",
) {
	const root = await mkdtemp(join(tmpdir(), "pi-undo-runtime-"));
	temporaryRoots.push(root);
	const workspace = join(root, "workspace");
	const sessionDir = join(root, "sessions");
	await Promise.all([mkdir(workspace, { recursive: true }), mkdir(sessionDir, { recursive: true })]);
	const sessionFile = join(sessionDir, "session.jsonl");
	const header = { type: "session", id: "session-1", timestamp: "2026-07-25T00:00:00.000Z", cwd: workspace };
	await writeFile(sessionFile, `${JSON.stringify(header)}\n`);
	const identity = sessionIdentity(sessionFile, header);
	const checkpoint = checkpointRecord(identity, 1);
	const entries: any[] = [
		{ type: "custom", id: "start-1", parentId: null, customType: "pi-undo:start", data: {} },
		{ type: "message", id: "user-1", parentId: "start-1", message: { role: "user", content: "prompt" } },
		{ type: "message", id: "assistant-1", parentId: "user-1", message: { role: "assistant", content: [] } },
		{ type: "custom", id: "checkpoint-entry", parentId: "assistant-1", customType: "pi-undo:checkpoint", data: checkpoint },
	];
	let leafId = "checkpoint-entry";
	if (scenario === "cursor") {
		entries.push({
			type: "custom",
			id: "cursor-entry",
			parentId: "start-1",
			customType: "pi-undo:cursor",
			data: cursorState(identity, {
				opId: "undo-operation-1",
				redoStack: [checkpoint.checkpointId],
				rollbackManifestId: "d".repeat(64) as ManifestId,
			}),
		});
		leafId = "cursor-entry";
	} else if (scenario === "barrier") {
		entries.push({
			type: "custom",
			id: "barrier-entry",
			parentId: "checkpoint-entry",
			customType: "pi-undo:barrier",
			data: { reason: "settled_capture_failed" },
		});
		leafId = "barrier-entry";
	} else if (scenario === "pending-input" || scenario === "pending-input-then-run" || scenario === "durable-start") {
		entries.push(
			{
				type: "custom", id: "start-pending", parentId: "checkpoint-entry", customType: "pi-undo:start",
				data: { schemaVersion: 1, sourceLogicalLeaf: "assistant-1",
					...(scenario === "durable-start" ? { beforeManifestId: checkpoint.beforeManifestId } : { inputCapturePending: true }) },
			},
			{ type: "message", id: "user-pending", parentId: "start-pending", message: { role: "user", content: "取消输入" } },
			{ type: "message", id: "assistant-pending", parentId: "user-pending", message: { role: "assistant", content: [], stopReason: "aborted" } },
		);
		leafId = "assistant-pending";
		if (scenario === "pending-input-then-run") {
			entries.push(
				{ type: "custom", id: "start-2", parentId: leafId, customType: "pi-undo:start", data: {} },
				{ type: "message", id: "user-2", parentId: "start-2", message: { role: "user", content: "后续输入" } },
				{ type: "message", id: "assistant-2", parentId: "user-2", message: { role: "assistant", content: [] } },
				{ type: "custom", id: "checkpoint-2-entry", parentId: "assistant-2", customType: "pi-undo:checkpoint", data: checkpointRecord(identity, 2) },
			);
			leafId = "checkpoint-2-entry";
		}
	} else if (scenario === "two-cursors") {
		const secondCheckpoint = checkpointRecord(identity, 2);
		entries.push(
			{ type: "custom", id: "start-2", parentId: "checkpoint-entry", customType: "pi-undo:start", data: {} },
			{ type: "message", id: "user-2", parentId: "start-2", message: { role: "user", content: "prompt 2" } },
			{ type: "message", id: "assistant-2", parentId: "user-2", message: { role: "assistant", content: [] } },
			{ type: "custom", id: "checkpoint-entry-2", parentId: "assistant-2", customType: "pi-undo:checkpoint", data: secondCheckpoint },
			{
				type: "custom",
				id: "cursor-entry-1",
				parentId: "start-2",
				customType: "pi-undo:cursor",
				data: cursorState(identity, {
					opId: "undo-operation-1",
					undoHead: checkpoint.checkpointId,
					redoStack: [secondCheckpoint.checkpointId],
					rollbackManifestId: "e".repeat(64) as ManifestId,
				}),
			},
			{
				type: "custom",
				id: "cursor-entry-2",
				parentId: "start-1",
				customType: "pi-undo:cursor",
				data: cursorState(identity, {
					opId: "undo-operation-2",
					redoStack: [secondCheckpoint.checkpointId, checkpoint.checkpointId],
					rollbackManifestId: "f".repeat(64) as ManifestId,
				}),
			},
		);
		leafId = "cursor-entry-2";
	} else if (scenario === "foreign-cursor") {
		const foreignIdentity = { ...identity, path: join(sessionDir, "old-session.jsonl") };
		entries.push({
			type: "custom",
			id: "foreign-cursor-entry",
			parentId: "checkpoint-entry",
			customType: "pi-undo:cursor",
			data: cursorState(foreignIdentity, {
				opId: "foreign-undo-operation",
				redoStack: [checkpoint.checkpointId],
				rollbackManifestId: "d".repeat(64) as ManifestId,
			}),
		});
		leafId = "foreign-cursor-entry";
	} else if (scenario === "redo-cursor-then-run") {
		const secondCheckpoint = checkpointRecord(identity, 2);
		entries.push(
			{
				type: "custom",
				id: "redo-cursor-entry",
				parentId: "assistant-1",
				customType: "pi-undo:cursor",
				data: cursorState(identity, {
					opId: "redo-operation-1",
					action: "redo",
					toLogicalLeaf: "assistant-1",
					undoHead: checkpoint.checkpointId,
					redoStack: [],
					rollbackManifestId: "d".repeat(64) as ManifestId,
				}),
			},
			{
				type: "custom",
				id: "start-2",
				parentId: "redo-cursor-entry",
				customType: "pi-undo:start",
				data: { schemaVersion: 1, sourceLogicalLeaf: "assistant-1" },
			},
			{ type: "message", id: "user-2", parentId: "start-2", message: { role: "user", content: "prompt 2" } },
			{ type: "message", id: "assistant-2", parentId: "user-2", message: { role: "assistant", content: [] } },
			{ type: "custom", id: "checkpoint-entry-2", parentId: "assistant-2", customType: "pi-undo:checkpoint", data: secondCheckpoint },
		);
		leafId = "checkpoint-entry-2";
	} else if (scenario === "redo-cursor") {
		entries.push({
			type: "custom",
			id: "redo-cursor-entry",
			parentId: "assistant-1",
			customType: "pi-undo:cursor",
			data: cursorState(identity, {
				opId: "redo-operation-1",
				action: "redo",
				toLogicalLeaf: "assistant-1",
				undoHead: checkpoint.checkpointId,
				redoStack: [],
				rollbackManifestId: "d".repeat(64) as ManifestId,
			}),
		});
		leafId = "redo-cursor-entry";
	}

	const manager = {
		getEntries: () => entries,
		getLeafId: () => leafId,
		getEntry: (id: string) => entries.find((entry) => entry.id === id),
		getSessionFile: () => sessionFile,
		getSessionDir: () => sessionDir,
		getSessionId: () => "session-1",
		getHeader: () => header,
	};
	const context = {
		cwd: workspace,
		mode: "tui",
		sessionManager: manager,
		isIdle: () => true,
		abort: () => {},
		ui: {
			setStatus: () => {},
			notify: () => {},
			getEditorText: () => "",
			setEditorText: () => {},
		},
	};
	const pi = {
		appendEntry(customType: string, data: unknown) {
			const id = `entry-${entries.length}`;
			entries.push({ type: "custom", id, parentId: leafId, customType, data });
			leafId = id;
		},
	};
	return { context, pi };
}

function sessionIdentity(sessionFile: string, header: { id: string; timestamp: string; cwd: string }): SessionFileIdentity {
	return {
		path: resolve(sessionFile),
		headerChecksum: checksum(canonicalJson({ id: header.id, timestamp: header.timestamp, cwd: header.cwd })),
	};
}

function checkpointRecord(identity: SessionFileIdentity, index: number): CheckpointRecord {
	const payload = {
		schemaVersion: 1 as const,
		checkpointId: `checkpoint-${index}`,
		runId: `run-${index}`,
		sessionIdentity: identity,
		startEntryId: `start-${index}`,
		userEntryId: `user-${index}`,
		endLeafId: `assistant-${index}`,
		rawPrompt: `prompt ${index}`,
		beforeManifestId: (index === 1 ? "a" : "b").repeat(64) as ManifestId,
		afterManifestId: (index === 1 ? "b" : "c").repeat(64) as ManifestId,
		changedPaths: [`file-${index}.txt`],
	};
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}

function cursorState(
	identity: SessionFileIdentity,
	options: {
		readonly opId: string;
		readonly action?: "undo" | "redo";
		readonly toLogicalLeaf?: string | null;
		readonly undoHead?: string | null;
		readonly redoStack: readonly string[];
		readonly rollbackManifestId: ManifestId;
	},
): CursorState {
	const payload = {
		schemaVersion: 1 as const,
		opId: options.opId,
		action: options.action ?? "undo",
		sessionIdentity: identity,
		fromLogicalLeaf: "assistant-1",
		toLogicalLeaf: options.toLogicalLeaf ?? null,
		targetManifestId: "a".repeat(64) as ManifestId,
		rollbackManifestId: options.rollbackManifestId,
		undoHead: options.undoHead ?? null,
		redoStack: options.redoStack,
		descriptorChecksum: "c".repeat(64),
	};
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}
