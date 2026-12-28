import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { systemExternalCandidatePaths } from "../src/external-directory.ts";
import { GitRunner } from "../src/git-runner.ts";
import { JournalStore } from "../src/journal.ts";
import { checkOperation, currentOperationContext } from "../src/operation-context.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { createGitRepo } from "./fixtures.ts";
import {
	closeHarness,
	createFreshHarness,
	createHarness,
	createTempRoot,
	delay,
	readSessionEntries,
	readValue,
	setUpRun,
	waitForRecoveryDrain,
} from "./pi-sdk.fixture.ts";

/**
 * 真实 Pi SDK + faux provider 回归（夹具见 pi-sdk.fixture.ts）。
 *
 * 覆盖：普通 undo/redo 与重启重建、第二轮 settled 检查点未完成时的撤销归属、
 * 原生 tree 用户目标（含 pi-undo:start 物理父节点）与带 summary 的导航。
 */

describe("真实 Pi SDK", () => {
	it.for(["git", "files"])("%s 主目录安全模式重开外置历史，重启后仍能撤销与重做", async (backend, { onTestFinished }) => {
		const { workspace, root } = await createTempRoot();
		const agentDir = join(workspace, ".pi", "agent");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
		onTestFinished(() => { vi.unstubAllEnvs(); });
		const manager = SessionManager.create(workspace);
		const sessionDir = manager.getSessionDir();
		const store = join(sessionDir, ".pi-undo"), registry = join(agentDir, "pi-undo-workspaces-v1");
		const external = [
			...await systemExternalCandidatePaths(store, workspace, "store"),
			...await systemExternalCandidatePaths(registry, workspace, "workspace-registry"),
		];
		onTestFinished(async () => {
			for (const dir of external) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
		});
		const sibling = join(root, ".pi-undo-workspaces-v1");
		await writeFile(sibling, "占位");
		await writeFile(join(workspace, "value.txt"), "修改前");
		let h = await createHarness({ workspace, agentDir, sessionManager: manager });
		try {
			setUpRun(h.faux, "value.txt", "修改后", "完成");
			await h.session.prompt("修改文件");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["value.txt"]);
			const file = h.session.sessionFile!;
			await closeHarness(h, sessionDir);
			// 模拟旧版已在外部创建历史；进入主目录安全模式后也不能改用一个空的登记目录。
			await rm(sibling);
			vi.stubEnv("HOME", workspace);
			h = await createHarness({ workspace, agentDir, sessionManager: SessionManager.open(file) });
			await h.session.prompt("/undo");
			expect(await readValue(workspace)).toBe("修改前");
			await h.session.prompt("/redo");
			expect(await readValue(workspace)).toBe("修改后");
			expect(await readFile(file, "utf8")).toContain('"pi-undo:cursor"');
			for (const path of [store, registry, sibling]) await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
		} finally { await closeHarness(h, sessionDir); }
	});

	it("旧 Git 会话开启按需转存，跨重启复用已查看的历史并完成撤销、重做", async ({ onTestFinished }) => {
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
		onTestFinished(() => { vi.unstubAllEnvs(); });
		const { temp, harness } = await createFreshHarness();
		let file: string;
		try {
			setUpRun(harness.faux, "value.txt", "after\n", "完成");
			await harness.session.prompt("改写文件");
			file = harness.session.sessionFile!;
		} finally { await closeHarness(harness, temp.sessionDir); }
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", undefined);
		vi.stubEnv("PI_UNDO_MIGRATE_GIT_HISTORY", "1");
		for (const reopened of [false, true]) {
			const h = await createHarness({ workspace: temp.workspace, agentDir: temp.agentDir, sessionManager: SessionManager.open(file) });
			try {
				const git = vi.spyOn(GitRunner.prototype, "run");
				try {
					await h.session.prompt("/diff");
					expect(h.notices.at(-1)?.text).toContain("+1 -1");
					if (reopened) expect(git.mock.calls.filter(([args]) => args.includes("ls-tree") || args.includes("cat-file"))).toEqual([]);
				} finally { git.mockRestore(); }
				const archive = join(temp.sessionDir, ".pi-undo", "files-v1", "git-history-v1");
				expect(await readdir(join(archive, (await readdir(archive))[0]!, "blobs"))).toHaveLength(2);
				if (!reopened) continue;
				await h.session.prompt("/undo");
				expect(await readValue(temp.workspace)).toBe("before\n");
				await h.session.prompt("/redo");
				expect(await readValue(temp.workspace)).toBe("after\n");
			} finally { await closeHarness(h, temp.sessionDir); }
		}
	});

	it("--no-session 重启后恢复历史并在新轮次继续撤销、重做", async ({ onTestFinished }) => {
		const temp = await createTempRoot();
		await writeFile(join(temp.workspace, "value.txt"), "before\n");
		vi.stubEnv("PI_CODING_AGENT_DIR", temp.agentDir);
		onTestFinished(() => { vi.unstubAllEnvs(); });
		const options = {
			workspace: temp.workspace,
			agentDir: temp.agentDir,
			tools: ["write"],
		};
		let h = await createHarness({ ...options, sessionManager: SessionManager.inMemory(temp.workspace) });
		try {
			setUpRun(h.faux, "value.txt", "after\n", "完成");
			await h.session.prompt("第一轮");
			expect(h.runtime().controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
			await closeHarness(h, temp.sessionDir);

			h = await createHarness({ ...options, sessionManager: SessionManager.inMemory(temp.workspace) });
			expect(h.runtime().controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });
			await h.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect(h.runtime().controller.history()).toMatchObject({ undoCount: 0, redoCount: 1, locked: false });
			await h.session.prompt("/redo");
			expect(await readValue(temp.workspace)).toBe("after\n");
			expect(h.runtime().controller.history()).toMatchObject({ undoCount: 1, redoCount: 0, locked: false });

			setUpRun(h.faux, "second.txt", "second\n", "第二轮完成");
			await h.session.prompt("第二轮");
			expect(h.runtime().controller.history()).toMatchObject({ undoCount: 2, redoCount: 0, locked: false });
			await h.session.prompt("/undo");
			await expect(readFile(join(temp.workspace, "second.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readValue(temp.workspace)).toBe("after\n");
			await h.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect(h.runtime().controller.history()).toMatchObject({ undoCount: 0, redoCount: 2, locked: false });
			await h.session.prompt("/redo");
			expect(await readValue(temp.workspace)).toBe("after\n");
			await h.session.prompt("/redo");
			expect(await readFile(join(temp.workspace, "second.txt"), "utf8")).toBe("second\n");
			expect(h.runtime().controller.history()).toMatchObject({ undoCount: 2, redoCount: 0, locked: false });
		} finally {
			await closeHarness(h, temp.sessionDir);
		}
	});

	it.for(["files", "git"])("%s 纯图片输入建立独立撤销点，重做只恢复第二轮文件", async (backend, { onTestFinished }) => {
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
		onTestFinished(() => { vi.unstubAllEnvs(); });
		const { temp, harness: h } = await createFreshHarness();
		const other = join(temp.workspace, "other.txt");
		try {
			setUpRun(h.faux, "value.txt", "第一轮", "已改");
			await h.session.prompt("改第一份文件");
			setUpRun(h.faux, "other.txt", "第二轮", "已写");
			await h.session.prompt("", { images: [{ type: "image", mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] });
			expect(h.runtime().controller.history().undoCount).toBe(2);
			await h.session.prompt("/diff");
			expect(h.notices.at(-1)?.text).toContain("other.txt");
			await h.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("第一轮");
			await expect(readFile(other)).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo");
			expect(await readFile(other, "utf8")).toBe("第二轮");
		} finally { await closeHarness(h, temp.sessionDir); }
	});

	it.for(["files", "git"])("%s 工具写入后到回复结束前拒绝重建运行时", async (backend, { onTestFinished }) => {
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
		onTestFinished(() => { vi.unstubAllEnvs(); });
		let entered!: () => void, release!: () => void;
		const ready = new Promise<void>((resolve) => { entered = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const { temp, harness: h } = await createFreshHarness([(pi) => pi.on("message_end", async (event) => {
			if (event.message.role === "toolResult") { entered(); await gate; }
		})]);
		const previous = h.runtime();
		setUpRun(h.faux, "value.txt", "已写", "结束");
		const task = h.session.prompt("改文件");
		try {
			await Promise.race([ready, task.then(() => { throw new Error("没有工具回执"); })]);
			expect(h.session.isIdle).toBe(false);
			await h.session.prompt("/undo-recover");
			expect(h.runtime()).toBe(previous);
			expect(h.notices.at(-1)?.text).toContain("请等待");
			release();
			await task;
			await h.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("before\n");
		} finally { release(); await task; await closeHarness(h, temp.sessionDir); }
	});

	it("手动复核的轮次不自动跨越；显式仅切换对话后文件不变、重启不接回原栈", async ({ onTestFinished }) => {
		vi.stubEnv("PI_UNDO_BASH_REVIEW", "1"); onTestFinished(() => { vi.unstubAllEnvs(); });
		const { temp, harness } = await createFreshHarness(undefined, { tools: ["bash", "write"] });
		let h = harness;
		try {
			setUpRun(h.faux, "value.txt", "第一轮", "完成"); await h.session.prompt("第一轮");
			const target = h.runtime().controller.listCheckpoints()[0]!.endLeafId;
			h.faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "printf 第二轮 > value.txt" }),
				{ stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("第二轮");
			expect((await h.session.navigateTree(target, { summarize: false })).cancelled).toBe(true);
			expect(h.notices.at(-1)?.text).toContain("/undo tree");
			await h.session.prompt("/undo tree " + target);
			expect(h.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
			expect(await readValue(temp.workspace)).toBe("第二轮");
			const file = h.session.sessionFile!; await closeHarness(h, temp.sessionDir);
			h = await createHarness({ ...temp, sessionManager: SessionManager.open(file) });
			expect(h.runtime().controller.history().undoCount).toBe(0);
			setUpRun(h.faux, "value.txt", "第三轮", "完成"); await h.session.prompt("第三轮");
			await h.session.prompt("/undo"); expect(await readValue(temp.workspace)).toBe("第二轮");
			expect(h.runtime().controller.history().undoCount).toBe(0);
		} finally { await closeHarness(h, temp.sessionDir); }
	});

	it("交互式树导航遇到外部修改：取消保留历史，确认后仅移动对话", async () => {
		const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		const { temp, harness: h } = await createFreshHarness(undefined, { mode: "tui", uiConfirm: confirm });
		try {
			setUpRun(h.faux, "value.txt", "已修改", "完成");
			await h.session.prompt("修改"); await h.runtime().controller.agentSettled();
			const cp = h.runtime().controller.listCheckpoints()[0]!;
			await writeFile(join(temp.workspace, "value.txt"), "手改");
			expect((await h.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(true);
			expect(h.runtime().controller.history().undoCount).toBe(1);
			expect((await h.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(false);
			expect(confirm).toHaveBeenCalledTimes(2);
			expect(await readValue(temp.workspace)).toBe("手改");
			expect(h.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
		} finally { await closeHarness(h, temp.sessionDir); }
	});

	it("摘要失败没有 session_tree 事件时终结 PREPARED，后续 undo 可用", async () => {
		const { temp, harness } = await createFreshHarness();
		try {
			setUpRun(harness.faux, "value.txt", "after\n", "完成");
			await harness.session.prompt("修改文件");
			const checkpoint = harness.runtime().controller.listCheckpoints().at(-1)!;
			const cancellation = vi.spyOn(harness.runtime().controller, "cancelTree");
			harness.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "注入摘要失败" })]);
			await expect(harness.session.navigateTree(checkpoint.userEntryId, { summarize: true })).rejects.toThrow("注入摘要失败");
			await vi.waitFor(() => expect(cancellation).toHaveBeenCalled());
			await cancellation.mock.results[0]!.value;
			await waitForRecoveryDrain(temp.sessionDir);
			expect(await readValue(temp.workspace)).toBe("after\n");
			await harness.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect(harness.runtime().controller.history().locked).toBe(false);
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	});

	it("后续扩展取消导航时清理准备事务，保留文件和历史", async () => {
		let cancel = true;
		const { temp, harness } = await createFreshHarness([
			(pi) => pi.on("session_before_tree", async () => cancel ? { cancel: true } : undefined),
		]);
		try {
			setUpRun(harness.faux, "value.txt", "after\n", "完成");
			await harness.session.prompt("修改文件");
			const checkpoint = harness.runtime().controller.listCheckpoints().at(-1)!;
			const cancellation = vi.spyOn(harness.runtime().controller, "cancelTree");
			expect((await harness.session.navigateTree(checkpoint.userEntryId, { summarize: false })).cancelled).toBe(true);
			await vi.waitFor(() => expect(cancellation).toHaveBeenCalled());
			await cancellation.mock.results[0]!.value;
			await waitForRecoveryDrain(temp.sessionDir);
			expect(await readValue(temp.workspace)).toBe("after\n");
			expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
			cancel = false;
			await harness.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("before\n");
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	});

	it.for(["files", "files-git", "git"])("%s 首次写入前撤销会取消慢扫描，不会撤回上一轮文件", async (backend, { onTestFinished }) => {
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
		onTestFinished(() => { vi.unstubAllEnvs(); });
		const temp = await createTempRoot();
		if (backend === "files-git") await createGitRepo(temp.workspace);
		const h = await createHarness({ ...temp, sessionManager: SessionManager.create(temp.workspace, temp.sessionDir), mode: "tui" });
		let release!: () => void, entered!: (signal: AbortSignal) => void;
		const gate = new Promise<void>(r => { release = r; });
		const ready = new Promise<AbortSignal>(r => { entered = r; });
		let run: Promise<void> | undefined, undo: Promise<void> | undefined;
		try {
			setUpRun(h.faux, "value.txt", "上一轮", "完成");
			await h.session.prompt("第一轮");
			await h.runtime().controller.agentSettled();
			// 模拟等到取消才退出的扫描；测试本身不依赖磁盘速度。
			using scan = vi.spyOn(SnapshotStore.prototype, "observe").mockImplementationOnce(async () => {
				const signal = currentOperationContext()!.signal;
				signal.addEventListener("abort", release, { once: true });
				entered(signal);
				await gate;
				checkOperation();
				throw new Error("扫描未收到取消信号");
			});
			setUpRun(h.faux, "value.txt", "不能写入", "完成");
			run = h.session.prompt("中断第二轮");
			const signal = await ready;
			if (backend === "git") await h.session.abort();
			undo = h.session.prompt("/undo");
			await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 3_000 });
			await Promise.all([run, undo]);
			expect(h.notices.at(-1)?.text).toContain("ok files:0");
			expect(h.runtime().controller.captureFailed()).toBe(false);
			expect(h.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
			expect(await readValue(temp.workspace)).toBe("上一轮");
			await h.session.prompt("/redo");
			expect(h.runtime().controller.listCheckpoints().at(-1)).toMatchObject({ rawPrompt: "中断第二轮", changedPaths: [] });
			expect(await readValue(temp.workspace)).toBe("上一轮");
		} finally {
			release(); await Promise.allSettled([run, undo]); await closeHarness(h, temp.sessionDir);
		}
	});

	describe.each(["files", "git"])("%s 重做后的逻辑历史", (backend) => {
		it.for(["重启", "/undo-recover"])("连续两轮重做后%s仍可撤回到最初状态", async (mode, { onTestFinished }) => {
			vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
			onTestFinished(() => { vi.unstubAllEnvs(); });
			const { temp, harness } = await createFreshHarness();
			let h = harness;
			const restart = async () => {
				const file = h.session.sessionFile!;
				await closeHarness(h, temp.sessionDir);
				h = await createHarness({ ...temp, sessionManager: SessionManager.open(file) });
			};
			try {
				for (const value of ["A", "B"]) {
					setUpRun(h.faux, "value.txt", value, "完成");
					await h.session.prompt(value);
					await h.session.prompt("/undo");
					await h.session.prompt("/redo");
					expect(await readValue(temp.workspace)).toBe(value);
				}
				const before = h.runtime().controller.listCheckpoints();
				expect(before.map(cp => cp.rawPrompt)).toEqual(["A", "B"]);
				if (mode === "重启") await restart();
				else await h.session.prompt(mode);
				expect(h.runtime().controller.listCheckpoints()).toEqual(before);
				await h.session.prompt("/undo");
				expect(await readValue(temp.workspace)).toBe("A");
				await restart();
				expect(h.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
				await h.session.prompt("/undo");
				expect(await readValue(temp.workspace)).toBe("before\n");
				expect(h.session.messages.filter(m => m.role === "user")).toHaveLength(0);
				await restart();
				for (const value of ["A", "B"]) {
					await h.session.prompt("/redo");
					expect(await readValue(temp.workspace)).toBe(value);
				}
				expect(h.session.messages.filter(m => m.role === "user")).toHaveLength(2);
			} finally { await closeHarness(h, temp.sessionDir); }
		});

		it("部分撤回后跨对话重做，tree 游标在重启后保留路径子集和新对话", async ({ onTestFinished }) => {
			vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
			onTestFinished(() => { vi.unstubAllEnvs(); });
			const { temp, harness } = await createFreshHarness();
			let h = harness;
			try {
				const writes = ["value.txt", "owned.txt"].map(path => fauxToolCall("write", { path, content: "原轮次" }));
				h.faux.setResponses([fauxAssistantMessage(writes, { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
				await h.session.prompt("写两个文件");
				await writeFile(join(temp.workspace, "value.txt"), "手动改动");
				await h.session.prompt("/undo partial");
				h.faux.setResponses([fauxAssistantMessage("新对话")]);
				await h.session.prompt("解释修改");
				await h.session.prompt("/redo");
				const expected = h.runtime().controller.listCheckpoints();
				expect(expected).toMatchObject([{ changedPaths: [] }, { changedPaths: ["owned.txt"], filesOnly: true }]);
				setUpRun(h.faux, "owned.txt", "后续", "完成");
				await h.session.prompt("再次写入");
				const last = h.runtime().controller.listCheckpoints().at(-1)!;
				expect((await h.session.navigateTree(last.userEntryId, { summarize: false })).cancelled).toBe(false);
				expect(await readFile(join(temp.workspace, "owned.txt"), "utf8")).toBe("原轮次");
				const file = h.session.sessionFile!;
				await closeHarness(h, temp.sessionDir);
				h = await createHarness({ ...temp, sessionManager: SessionManager.open(file) });
				expect(h.runtime().controller.listCheckpoints()).toEqual(expected);
				await h.session.prompt("/undo");
				await expect(readFile(join(temp.workspace, "owned.txt"))).rejects.toMatchObject({ code: "ENOENT" });
				expect(await readValue(temp.workspace)).toBe("手动改动");
				expect(h.session.sessionManager.getBranch().some(e => e.id === expected[0]!.endLeafId)).toBe(true);
			} finally { await closeHarness(h, temp.sessionDir); }
		});

		it.for(["other.txt", "value.txt"])("tree 往返第二轮输入和结束节点，仅切换第二轮对 %s 的修改", async (path, { onTestFinished }) => {
			vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
			onTestFinished(() => { vi.unstubAllEnvs(); });
			const { temp, harness: h } = await createFreshHarness();
			const { session, faux } = h;
			try {
				setUpRun(faux, "value.txt", "A", "完成");
				await session.prompt("第一轮");
				await session.prompt("/undo");
				await session.prompt("/redo");
				setUpRun(faux, path, "B", "完成");
				await session.prompt("第二轮");
				const [a, b] = h.runtime().controller.listCheckpoints();
				expect((await session.navigateTree(b!.userEntryId, { summarize: false })).cancelled).toBe(false);
				expect(await readValue(temp.workspace)).toBe("A");
				if (path !== "value.txt") await expect(readFile(join(temp.workspace, path))).rejects.toMatchObject({ code: "ENOENT" });
				expect(session.sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "user").map(e => e.id))
					.toEqual([a!.userEntryId]);
				expect(h.runtime().controller.listCheckpoints()).toEqual([a]);
				const entries = await readSessionEntries(session.sessionFile!);
				expect(entries.get(session.sessionManager.getLeafId()!)).toMatchObject({ customType: "pi-undo:cursor",
					data: { action: "tree", undoHead: a!.checkpointId, toLogicalLeaf: a!.endLeafId, redoStack: [] } });
				expect((await session.navigateTree(b!.endLeafId, { summarize: false })).cancelled).toBe(false);
				expect(await readFile(join(temp.workspace, path), "utf8")).toBe("B");
				expect(h.runtime().controller.listCheckpoints()).toEqual([a, b]);
				await session.prompt("/undo");
				expect(await readValue(temp.workspace)).toBe("A");
			} finally { await closeHarness(h, temp.sessionDir); }
		});
	});

	it("普通 undo / redo / 重启后重建历史保持文件与会话一致", async () => {
		const { temp, harness } = await createFreshHarness();
		const { session } = harness;
		const faux = harness.faux;

		await setUpRun(faux, "value.txt", "after\n", "第一轮完成");
		await session.prompt("把 value.txt 改为 after");
		expect(await readValue(temp.workspace)).toBe("after\n");
		expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });

		await session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
		expect(harness.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });

		// 重启：以同一个 session JSONL 打开新会话，pi-undo 必须重建出 redo 栈。
		const sessionFile = session.sessionFile;
		const sessionId = session.sessionId;
		expect(sessionFile).toBeDefined();
		await closeHarness(harness, temp.sessionDir);
		const restarted = await createHarness({
			workspace: temp.workspace,
			agentDir: temp.agentDir,
			sessionManager: SessionManager.open(sessionFile!),
		});
		try {
			expect(restarted.session.sessionId).toBe(sessionId);
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });

			await restarted.session.prompt("/redo");
			expect(await readValue(temp.workspace)).toBe("after\n");
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		} finally {
			await closeHarness(restarted, temp.sessionDir);
		}
	});

	it.each([false, true])("另一会话一次 /undo-recover 处理遗留事务并保留原 redo 历史，清理后失败=%s", async (afterCleanup) => {
		const { temp, harness: owner } = await createFreshHarness();
		const original = JournalStore.prototype.setPhases;
		const injected = afterCleanup
			? vi.spyOn(JournalStore.prototype, "markCommitted").mockRejectedValue(new Error("注入清理后终结失败"))
			: vi.spyOn(JournalStore.prototype, "setPhases").mockImplementation(async function (this: JournalStore, opId, transitions) {
				if (transitions.some((transition) => transition.phase === "FILES_VERIFIED")) {
					throw new Error("注入 cursor 后相位提交失败");
				}
				await original.call(this, opId, transitions);
			});
		let current: Awaited<ReturnType<typeof createHarness>> | undefined;
		let resumed: Awaited<ReturnType<typeof createHarness>> | undefined;
		try {
			setUpRun(owner.faux, "value.txt", "after\n", "完成");
			await owner.session.prompt("修改文件");
			await owner.session.prompt("/undo");
			await vi.waitFor(() => expect(owner.runtime().controller.history().locked).toBe(true));
			const ownerFile = owner.session.sessionFile!;
			injected.mockRestore();
			await closeHarness(owner, temp.sessionDir);
			current = await createHarness({
				workspace: temp.workspace, agentDir: temp.agentDir,
				sessionManager: SessionManager.create(temp.workspace, temp.sessionDir),
			});
			expect(current.runtime().controller.recoveryReason?.()).toBe("session_identity_mismatch");
			const currentId = current.session.sessionId;
			await current.session.prompt("/undo-compact --gc");
			expect(current.notices.at(-1)?.text).toContain("请先完成恢复事务");
			await current.session.prompt("/undo-recover");
			expect(current.runtime().controller.history().locked).toBe(false);
			expect(current.session.sessionId).toBe(currentId);
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect(current.notices.some((notice) => notice.text.includes("recovery complete"))).toBe(true);
			setUpRun(current.faux, "value.txt", "new\n", "新一轮完成");
			await current.session.prompt("继续编辑");
			await current.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("before\n");
			await closeHarness(current, temp.sessionDir);
			resumed = await createHarness({
				workspace: temp.workspace, agentDir: temp.agentDir, sessionManager: SessionManager.open(ownerFile),
			});
			expect(resumed.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			await resumed.session.prompt("/redo");
			expect(await readValue(temp.workspace)).toBe("after\n");
		} finally {
			injected.mockRestore();
			await closeHarness(owner, temp.sessionDir);
			if (current !== undefined) await closeHarness(current, temp.sessionDir);
			if (resumed !== undefined) await closeHarness(resumed, temp.sessionDir);
		}
	});

	it.each([
		{ label: "合并相位写入前", writeBeforeFailure: false, phase: "APPLYING" },
		{ label: "合并相位写入后", writeBeforeFailure: true, phase: "CURSOR_COMMITTED" },
	])("cursor 已持久化但$label失败，重启后补完并可 redo", async ({ writeBeforeFailure, phase }) => {
		const { temp, harness } = await createFreshHarness();
		const original = JournalStore.prototype.setPhases;
		const injected = vi.spyOn(JournalStore.prototype, "setPhases").mockImplementation(async function (this: JournalStore, opId, transitions) {
			if (transitions.some((transition) => transition.phase === "FILES_VERIFIED")) {
				if (writeBeforeFailure) await original.call(this, opId, transitions);
				throw new Error("注入 cursor 后相位提交失败");
			}
			await original.call(this, opId, transitions);
		});
		let restarted: Awaited<ReturnType<typeof createHarness>> | undefined;
		try {
			setUpRun(harness.faux, "value.txt", "after\n", "完成");
			await harness.session.prompt("修改文件");
			await harness.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect(harness.runtime().controller.history().locked).toBe(true);
			const journals = await new JournalStore({
				transactionsRoot: join(temp.sessionDir, ".pi-undo", "transactions"),
			}).loadPending();
			expect(journals).toHaveLength(1);
			expect(journals[0]?.state.phase).toBe(phase);
			const sessionFile = harness.session.sessionFile!;
			injected.mockRestore();
			await closeHarness(harness, temp.sessionDir);
			restarted = await createHarness({
				workspace: temp.workspace,
				agentDir: temp.agentDir,
				sessionManager: SessionManager.open(sessionFile),
			});
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			await waitForRecoveryDrain(temp.sessionDir);
			await restarted.session.prompt("/redo");
			expect(await readValue(temp.workspace)).toBe("after\n");
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		} finally {
			injected.mockRestore();
			await closeHarness(harness, temp.sessionDir);
			if (restarted !== undefined) await closeHarness(restarted, temp.sessionDir);
		}
	});
});

describe("真实 Pi SDK：Git 捕获时序", () => {
	// 以下门闩和调用次数断言针对 RootDiscovery 与 Git SnapshotStore。
	beforeEach(() => { vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git"); });
	afterEach(() => { vi.unstubAllEnvs(); });

	it("第二轮 settled 检查点未完成时 undo 必须等待，完成后回到 after 而不是 before", async () => {
		const { temp, harness } = await createFreshHarness();
		const { session } = harness;
		const faux = harness.faux;

		await setUpRun(faux, "value.txt", "after\n", "第一轮完成");
		await session.prompt("把 value.txt 改为 after");
		expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });

		// 用 RootDiscovery.prototype.discover gate 卡住第二轮 settled 的 capture 关键路径，
		// 稳定复现"Pi 已空闲、本轮检查点尚未入栈"的窗口。
		const originalDiscover = RootDiscovery.prototype.discover;
		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
		let markPreparing: () => void = () => {};
		const preparing = new Promise<void>((resolve) => { markPreparing = resolve; });
		RootDiscovery.prototype.discover = async function (...args: Parameters<typeof originalDiscover>) {
			// settled capture 入口用专属 reason "settled-capture"，与输入前 capture 区分。
			if (args[1] === "settled-capture") {
				markPreparing();
				await gate;
			}
			return originalDiscover.apply(this, args);
		};

		let duringGateValue = "";
		let afterGateValue = "";
		try {
			try {
				faux.setResponses([
					fauxAssistantMessage(fauxToolCall("write", { path: "value.txt", content: "second\n" }), { stopReason: "toolUse" }),
					fauxAssistantMessage("第二轮完成"),
				]);
				const secondRun = session.prompt("把 value.txt 改为 second");
				await preparing;
				// 复现前提：Pi 已经认为自己空闲，但本轮 settled 检查点仍在处理中。
				expect(session.isIdle).toBe(true);

				const undoCommand = session.prompt("/undo");
				await delay(400);
				duringGateValue = await readValue(temp.workspace);

				releaseGate();
				await undoCommand;
				await secondRun;
				afterGateValue = await readValue(temp.workspace);
			} finally {
				releaseGate();
				RootDiscovery.prototype.discover = originalDiscover;
			}

			expect(duringGateValue, "settled 检查点完成前 undo 不得改动工作区").toBe("second\n");
			expect(afterGateValue, "undo 必须撤回第二轮 settled 检查点，回到 after").toBe("after\n");
			expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	});

	it.each([
		{ mode: "tui", previousRun: false }, { mode: "rpc", previousRun: false },
		{ mode: "tui", previousRun: true }, { mode: "rpc", previousRun: true },
	] as const)("首次可写工具前 Esc，立即 undo 只等本轮空清单（$mode，已有历史=$previousRun）", async ({ mode, previousRun }) => {
		let intercept = false, entered!: () => void, releaseUser!: () => void;
		const ready = new Promise<void>((resolve) => { entered = resolve; });
		const userGate = new Promise<void>((resolve) => { releaseUser = resolve; });
		const { temp, harness } = await createFreshHarness([(pi) => pi.on("message_end", async (event) => {
			if (event.message.role === "user" && intercept) { entered(); await userGate; }
		})], { mode });
		if (previousRun) {
			setUpRun(harness.faux, "value.txt", "上一轮\n", "上一轮完成");
			await harness.session.prompt("上一轮修改文件");
			await harness.runtime().controller.agentSettled();
		}
		const originalValue = previousRun ? "上一轮\n" : "before\n";
		const originalCalls = harness.faux.state.callCount;
		const originalCount = previousRun ? 1 : 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const scan = vi.spyOn(RootDiscovery.prototype, "discover");
		const original = SnapshotStore.prototype.capture;
		const capture = vi.spyOn(SnapshotStore.prototype, "capture").mockImplementation(async function (this: SnapshotStore, ...args) {
			if (args[1]?.length === 0) await gate;
			return original.apply(this, args);
		});
		let run: Promise<void> | undefined;
		let abort: Promise<void> | undefined;
		let undo: Promise<void> | undefined;
		let restarted: Awaited<ReturnType<typeof createHarness>> | undefined;
		try {
			harness.faux.setResponses([fauxAssistantMessage("不应在取消后开始输出")]);
			intercept = true;
			run = harness.session.prompt("取消输入快照");
			await ready;
			await vi.waitFor(() => expect(harness.session.agent.signal).toBeDefined());
			abort = harness.session.abort();
			releaseUser();
			const stopped = await Promise.race([abort.then(() => true), delay(500).then(() => false)]);
			expect(stopped, "快照仍被 gate 阻塞时，Pi 必须响应 Esc 并结束 run").toBe(true);
			expect(harness.faux.state.callCount).toBe(originalCalls);
			await run;
			expect(harness.session.isIdle).toBe(true);
			expect(harness.runtime().controller.captureFailed()).toBe(false);
			let undone = false;
			undo = harness.session.prompt("/undo").then(() => { undone = true; });
			await delay(50);
			expect(undone, "空清单未持久化时不能返回 noop 或误撤上一轮").toBe(false);
			expect(await readValue(temp.workspace)).toBe(originalValue);
			release();
			await undo;
			expect(scan).not.toHaveBeenCalled();
			expect(capture.mock.calls.map(([, paths]) => paths)).toEqual([[]]);
			expect(await readValue(temp.workspace)).toBe(originalValue);
			expect(harness.runtime().controller.history()).toEqual({ undoCount: originalCount, redoCount: 1, locked: false });
			expect(harness.notices.some(({ text }) => text.startsWith("ok files:0"))).toBe(true);
			expect(harness.session.messages.filter((message) => message.role === "user")).toHaveLength(originalCount);
			expect(harness.notices.filter(({ type }) => type === "extension_error")).toEqual([]);

			// 重启后仍可重做被取消的输入，证明检查点拥有正确的持久化会话边界。
			const sessionFile = harness.session.sessionFile!;
			await closeHarness(harness, temp.sessionDir);
			restarted = await createHarness({
				workspace: temp.workspace, agentDir: temp.agentDir,
				sessionManager: SessionManager.open(sessionFile), mode,
			});
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: originalCount, redoCount: 1, locked: false });
			await restarted.session.prompt("/redo");
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: originalCount + 1, redoCount: 0, locked: false });
			expect(restarted.session.messages.filter((message) => message.role === "user")).toHaveLength(originalCount + 1);
			expect(await readValue(temp.workspace)).toBe(originalValue);
			// redo cursor 与原 checkpoint 是兄弟节点，重启不能因此误判为输入未结算。
			await closeHarness(restarted, temp.sessionDir);
			restarted = await createHarness({
				workspace: temp.workspace, agentDir: temp.agentDir,
				sessionManager: SessionManager.open(sessionFile), mode,
			});
			await restarted.session.prompt("/undo");
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: originalCount, redoCount: 1, locked: false });

			// 取消后的旧扫描不得影响下一轮工具调用及其撤销记录。
			setUpRun(restarted.faux, "value.txt", "after\n", "取消后的下一轮完成");
			await restarted.session.prompt("取消后修改文件");
			await restarted.runtime().controller.agentSettled();
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: originalCount + 1, redoCount: 0, locked: false });
			expect(await readValue(temp.workspace)).toBe("after\n");
			await restarted.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe(originalValue);
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: originalCount, redoCount: 1, locked: false });
			expect(restarted.notices.filter(({ type }) => type === "extension_error")).toEqual([]);
		} finally {
			releaseUser(); release();
			await Promise.allSettled([run, abort, undo]);
			capture.mockRestore(); scan.mockRestore();
			await closeHarness(harness, temp.sessionDir);
			if (restarted !== undefined) await closeHarness(restarted, temp.sessionDir);
		}
	});

	it("首个写工具等待文件基线时按 Esc，不放行写入也不阻塞中断", async () => {
		const { temp, harness } = await createFreshHarness();
		let entered!: () => void, release!: () => void;
		const ready = new Promise<void>((r) => { entered = r; }), gate = new Promise<void>((r) => { release = r; });
		const original = RootDiscovery.prototype.discover;
		using scan = vi.spyOn(RootDiscovery.prototype, "discover").mockImplementation(async function (this: RootDiscovery, ...args) {
			entered(); await gate; return original.apply(this, args);
		});
		let run: Promise<void> | undefined, abort: Promise<void> | undefined;
		try {
			setUpRun(harness.faux, "value.txt", "不能写入", "完成");
			run = harness.session.prompt("发起写工具但立即取消");
			await ready;
			abort = harness.session.abort();
			expect(await Promise.race([abort.then(() => true), delay(1_500).then(() => false)])).toBe(true);
			expect(await readValue(temp.workspace)).toBe("before\n");
			release();
			await run; await harness.runtime().controller.agentSettled();
			expect(harness.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
			await harness.session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect(harness.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
		} finally { release(); await Promise.allSettled([run, abort]); await closeHarness(harness, temp.sessionDir); }
	});

	it("TUI 的正常 settled 快照也不阻塞 prompt 和后续 Esc", async () => {
		const { temp, harness } = await createFreshHarness(undefined, { mode: "tui" });
		const controller = harness.runtime().controller;
		const originalAgentSettled = controller.agentSettled.bind(controller);
		let releaseGate: () => void = () => {};
		const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
		let settledEntered = false;
		const settledSpy = vi.spyOn(controller, "agentSettled").mockImplementation(async () => {
			settledEntered = true;
			await gate;
			await originalAgentSettled();
		});
		try {
			setUpRun(harness.faux, "value.txt", "after\n", "完成");
			let promptReturned = false;
			const prompt = harness.session.prompt("修改文件").finally(() => { promptReturned = true; });
			await vi.waitFor(() => expect(settledEntered).toBe(true));
			await delay(100);
			expect(promptReturned, "TUI prompt 不得等待后台 settled 快照").toBe(true);
			expect(harness.session.isIdle).toBe(true);
			await harness.session.prompt("/undo-recover");
			expect(harness.runtime().controller).toBe(controller);
			expect(harness.notices.at(-1)?.text).toContain("检查点结算");
			releaseGate();
			await prompt;
			await vi.waitFor(() =>
				expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false }),
			);
		} finally {
			releaseGate();
			settledSpy.mockRestore();
			await closeHarness(harness, temp.sessionDir);
		}
	}, 30_000);

	it("中断的 run 在 settled 快照进行中时 abort 立即返回，检查点随后仍完整入栈", async () => {
		const { temp, harness } = await createFreshHarness(undefined, { tokensPerSecond: 2_000 });
		const { session } = harness;
		const faux = harness.faux;
		try {
			await setUpRun(faux, "value.txt", "after\n", "第一轮完成");
			await session.prompt("把 value.txt 改为 after");
			expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });

			// 用 gate 只拦截中断后的 settled 快照 discover（第 3 次：两次输入前捕获之后）；
			// 前两次分别是两个 run 的输入前捕获，不能拦截。
			const originalDiscover = RootDiscovery.prototype.discover;
			let releaseGate: () => void = () => {};
			const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
			let gatedCalls = 0;
			RootDiscovery.prototype.discover = async function (...args: Parameters<typeof originalDiscover>) {
				gatedCalls += 1;
				if (gatedCalls >= 3) await gate;
				return originalDiscover.apply(this, args);
			};
			try {
				// 慢速流式让 abort 落在 run 中途，而不是等文本瞬间输出完。
				faux.setResponses([fauxAssistantMessage("慢速输出".repeat(2_000))]);
				const runPromise = session.prompt("慢慢输出");
				await vi.waitFor(() => expect(session.isIdle).toBe(false), { timeout: 5_000 });
				await delay(200);

				const abortStarted = performance.now();
				await session.abort();
				const abortMs = performance.now() - abortStarted;
				expect(abortMs, "abort 必须在快照完成前返回").toBeLessThan(1_500);

				releaseGate();
				await runPromise;
				// 中断路径下检查点在后台完成，稍等它入栈后再断言。
				await vi.waitFor(() =>
					expect(harness.runtime().controller.history()).toEqual({ undoCount: 2, redoCount: 0, locked: false }),
					{ timeout: 10_000 });
				await session.prompt("/undo");
				expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
			} finally {
				releaseGate();
				RootDiscovery.prototype.discover = originalDiscover;
			}
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	}, 30_000);

	it("中断后立即 /undo 会等待检查点并继续恢复文件，而不是停在旧内容", async () => {
		// 场景：第一轮正常完成，第二轮运行期间用户按了 Esc 中断。
		// Pi 返回空闲后用户立即输入 /undo。
		// 预期：/undo 应等待第二轮检查点完成再恢复（回到 after），
		// 而不是撤回第一轮（回到 before）。
		const { temp, harness } = await createFreshHarness(undefined, { tokensPerSecond: 2_000 });
		const { session } = harness;
		const faux = harness.faux;
		try {
			await setUpRun(faux, "value.txt", "after\n", "第一轮完成");
			await session.prompt("把 value.txt 改为 after");
			expect(await readValue(temp.workspace)).toBe("after\n");
			expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });

			// gate 卡住第二轮 settled 的 topology discovery，使检查点尚未入栈时可立即触发 undo。
			const originalDiscover = RootDiscovery.prototype.discover;
			let releaseGate: () => void = () => {};
			let markGated: () => void = () => {};
			const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
			const gated = new Promise<void>((resolve) => { markGated = resolve; });
			let secondRunStarted = false;
			RootDiscovery.prototype.discover = async function (...args: Parameters<typeof originalDiscover>) {
				// settled capture 入口用专属 reason "settled-capture"，与输入前 capture 区分。
				if (secondRunStarted && args[1] === "settled-capture") {
					markGated();
					await gate;
				}
				return originalDiscover.apply(this, args);
			};
			try {
				// 第二轮：先写文件，再慢速输出（使得 abort 落在输出期间）。
				faux.setResponses([
					fauxAssistantMessage(fauxToolCall("write", { path: "value.txt", content: "intermediate\n" }), { stopReason: "toolUse" }),
					fauxAssistantMessage("慢速输出".repeat(2_000)),
				]);
				secondRunStarted = true;
				const runPromise = session.prompt("慢慢输出");
				await vi.waitFor(() => expect(session.isIdle).toBe(false), { timeout: 5_000 });
				// 等待 write 工具真正落盘，避免输入前快照耗时变化导致 abort 早于写入。
				await vi.waitFor(async () => expect(await readValue(temp.workspace)).toBe("intermediate\n"), { timeout: 5_000 });

				// 中断后立即发起 /undo；gate 连第二轮检查点入栈也平行防护。
				await session.abort();
				const undoPromise = session.prompt("/undo");

				// 等到第二轮 settled capture 被阻塞，此时用户立即输入 undo。
				await Promise.race([gated, delay(5_000)]);
				expect(await readValue(temp.workspace)).toBe("intermediate\n");

				// 放开 gate，允许第二轮检查点入栈；undo 应等待并撤回第二轮（intermediate → after）。
				releaseGate();
				await Promise.all([runPromise, undoPromise]);
				expect(await readValue(temp.workspace)).toBe("after\n");
				expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
			} finally {
				releaseGate();
				RootDiscovery.prototype.discover = originalDiscover;
			}
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	}, 30_000);

	it("连续 Esc 后立即 /undo 仍撤回刚中断的 run", async () => {
		const { temp, harness } = await createFreshHarness(undefined, { tokensPerSecond: 2_000, mode: "tui" });
		const { session } = harness;
		const originalDiscover = RootDiscovery.prototype.discover;
		let secondRunStarted = false;
		let releaseGate: () => void = () => {};
		let markGated: () => void = () => {};
		const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
		const gated = new Promise<void>((resolve) => { markGated = resolve; });
		RootDiscovery.prototype.discover = async function (...args: Parameters<typeof originalDiscover>) {
			if (secondRunStarted && args[1] === "settled-capture") {
				markGated();
				await gate;
			}
			return originalDiscover.apply(this, args);
		};
		try {
			setUpRun(harness.faux, "value.txt", "after\n", "第一轮完成");
			await session.prompt("完成第一轮");
			await vi.waitFor(() => expect(harness.runtime().controller.history()).toEqual({
				undoCount: 1, redoCount: 0, locked: false,
			}));

			harness.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("write", { path: "value.txt", content: "intermediate\n" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("慢速输出".repeat(2_000)),
			]);
			secondRunStarted = true;
			const runPromise = session.prompt("中断第二轮");
			await vi.waitFor(async () => expect(await readValue(temp.workspace)).toBe("intermediate\n"), { timeout: 5_000 });

			await session.abort();
			await gated;
			await session.abort();
			const undoPromise = session.prompt("/undo");
			expect(await readValue(temp.workspace)).toBe("intermediate\n");

			releaseGate();
			await Promise.all([runPromise, undoPromise]);
			expect(await readValue(temp.workspace)).toBe("after\n");
			expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
		} finally {
			releaseGate();
			RootDiscovery.prototype.discover = originalDiscover;
			await closeHarness(harness, temp.sessionDir);
		}
	}, 30_000);

	it("内置只读工具不触发文件基线；tree 跨过读写轮次只恢复已证明的文件", async () => {
		using scan = vi.spyOn(RootDiscovery.prototype, "discover");
		using captures = vi.spyOn(SnapshotStore.prototype, "capture");
		const { temp, harness } = await createFreshHarness(undefined, { tools: ["read", "write"] });
		const { session, faux } = harness;
		const personal = join(temp.workspace, "personal.txt");
		try {
			faux.setResponses([fauxAssistantMessage(fauxToolCall("read", { path: "value.txt" }), { stopReason: "toolUse" }), fauxAssistantMessage("已读取")]);
			await session.prompt("只读文件");
			const readonly = harness.runtime().controller.listCheckpoints()[0]!;
			expect(readonly.changedPaths).toEqual([]);
			expect(scan).not.toHaveBeenCalled();
			expect(captures.mock.calls.map(([, paths]) => paths)).toEqual([[]]);
			await session.prompt("/diff");
			await writeFile(personal, "个人内容");
			setUpRun(faux, "value.txt", "after\n", "完成");
			await session.prompt("写文件");
			faux.setResponses([fauxAssistantMessage("不改文件")]);
			await session.prompt("只对话");
			const latest = harness.runtime().controller.listCheckpoints().at(-1)!;
			await writeFile(personal, "来自外部编辑器");
			expect((await session.navigateTree(readonly.endLeafId)).cancelled).toBe(false);
			expect(await readValue(temp.workspace)).toBe("before\n");
			expect((await session.navigateTree(latest.endLeafId)).cancelled).toBe(false);
			expect(await readValue(temp.workspace)).toBe("after\n");
			expect(await readFile(personal, "utf8")).toBe("来自外部编辑器");
		} finally { await closeHarness(harness, temp.sessionDir); }
	});
});

describe("真实 Pi SDK：原生树导航", () => {
	it("原生 tree 导航到用户目标时按逻辑叶恢复工作区（物理父节点是 pi-undo:start）", async () => {
		const { temp, harness } = await createFreshHarness();
		const { session } = harness;
		const faux = harness.faux;
		try {
			await setUpRun(faux, "value.txt", "after\n", "第一轮完成");
			await session.prompt("把 value.txt 改为 after");
			const checkpoint = harness.runtime().controller.listCheckpoints().at(-1);
			expect(checkpoint).toBeDefined();

			// 关键前提：用户消息的物理父节点是 pi-undo:start 控制条目，而逻辑目标是它之前的叶，
			// 因此不能拿物理 newLeafId 直接与逻辑叶比较。
			const entries = await readSessionEntries(session.sessionFile!);
			const userEntry = entries.get(checkpoint!.userEntryId);
			expect(userEntry).toBeDefined();
			const physicalParent = entries.get(String(userEntry!.parentId));
			expect(physicalParent).toBeDefined();
			expect(physicalParent!.type).toBe("custom");
			expect(physicalParent!.customType).toBe("pi-undo:start");

			const navigation = await session.navigateTree(checkpoint!.userEntryId, { summarize: false });
			expect(navigation.cancelled).toBe(false);
			expect(await readValue(temp.workspace), "回到用户输入前必须同时恢复工作区").toBe("before\n");
			expect(harness.runtime().controller.history().locked).toBe(false);
			expect(harness.runtime().controller.recoveryReason?.()).toBeUndefined();
			const userTexts = session.messages
				.filter((message) => message.role === "user")
				.map((message) => typeof message.content === "string" ? message.content : "");
			expect(userTexts).not.toContain("把 value.txt 改为 after");
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	});

	it("tree 导航到用户输入前的根目标时恢复 before，而不是直接取消", async () => {
		const { temp, harness } = await createFreshHarness();
		const { session } = harness;
		const faux = harness.faux;
		try {
			await setUpRun(faux, "value.txt", "after\n", "第一轮完成");
			await session.prompt("把 value.txt 改为 after");
			const checkpoint = harness.runtime().controller.listCheckpoints().at(-1);
			expect(checkpoint).toBeDefined();

			// 根目标 = pi-undo:start 的物理父节点，即第一个用户输入前的叶。
			// 它可证明地等价于最早 checkpoint 的 before 快照，因此不能一律取消导航。
			const entries = await readSessionEntries(session.sessionFile!);
			const startEntry = entries.get(checkpoint!.startEntryId);
			expect(startEntry).toBeDefined();
			expect(startEntry!.customType).toBe("pi-undo:start");
			const rootTarget = entries.get(String(startEntry!.parentId));
			expect(rootTarget).toBeDefined();
			expect((rootTarget!.message as { role?: string } | undefined)?.role).toBe("system");

			const navigation = await session.navigateTree(String(rootTarget!.id), { summarize: false });
			expect(navigation.cancelled).toBe(false);
			expect(await readValue(temp.workspace), "回到第一个用户输入前必须恢复 before").toBe("before\n");
			expect(harness.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
			expect(harness.runtime().controller.recoveryReason?.()).toBeUndefined();
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	});

	it("tree 带 summary 导航到用户目标时也按逻辑叶恢复工作区", async () => {
		const { temp, harness } = await createFreshHarness();
		const { session } = harness;
		const faux = harness.faux;
		try {
			await setUpRun(faux, "value.txt", "after\n", "第一轮完成");
			await session.prompt("把 value.txt 改为 after");
			const checkpoint = harness.runtime().controller.listCheckpoints().at(-1);
			expect(checkpoint).toBeDefined();

			// summary 由 faux provider 生成，依旧不访问模型网络。
			faux.setResponses([fauxAssistantMessage("分支摘要")]);
			const navigation = await session.navigateTree(checkpoint!.userEntryId, { summarize: true });
			expect(navigation.cancelled).toBe(false);
			expect(await readValue(temp.workspace), "带 summary 回到用户输入前也必须恢复工作区").toBe("before\n");
			expect(harness.runtime().controller.history().locked).toBe(false);
			expect(harness.runtime().controller.recoveryReason?.()).toBeUndefined();
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	});
});
