import { chmod, lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GitRunner } from "../src/git-runner.ts";
import { JournalStore } from "../src/journal.ts";
import { createGitRepo, createNestedRepo, readGitMetadata, writeFile } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, readValue, setUpRun, waitForRecoveryDrain } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("无 Git 的真实 Pi SDK 撤销", () => {
	it.each([
		{ interrupt: false, privateMode: false }, { interrupt: true, privateMode: false },
		{ interrupt: true, privateMode: true },
	])("空 PATH 上完成检查点、diff、撤销、重启与重做，中断=$interrupt，私有权限=$privateMode", async ({ interrupt, privateMode }) => {
		const temp = await createTempRoot();
		const outer = await createGitRepo(temp.workspace);
		const inner = await createNestedRepo(temp.workspace, "nested");
		const outerGit = await readGitMetadata(outer.root);
		const innerGit = await readGitMetadata(inner.root);
		const emptyBin = join(temp.root, "empty-bin");
		await mkdir(emptyBin);
		await writeFile(temp.workspace, "nested/value.txt", "before\n");
		if (privateMode && process.platform !== "win32") await chmod(join(inner.root, "value.txt"), 0o600);
		vi.stubEnv("PATH", emptyBin);
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "files");
		const git = vi.spyOn(GitRunner.prototype, "run").mockRejectedValue(new Error("文件模式不应尝试 Git"));
		const harness = await createHarness({ workspace: temp.workspace, agentDir: temp.agentDir,
			sessionManager: SessionManager.create(temp.workspace, temp.sessionDir) });
		let restarted: Awaited<ReturnType<typeof createHarness>> | undefined;
		const journal = new JournalStore({ transactionsRoot: join(temp.sessionDir, ".pi-undo", "transactions") });
		try {
			setUpRun(harness.faux, "nested/value.txt", "after\n", "完成");
			await harness.session.prompt("修改嵌套目录里的文件");
			const cp = harness.runtime().controller.listCheckpoints().at(-1)!;
			expect(cp.changedPaths).toEqual(["nested/value.txt"]);
			await harness.session.prompt("/diff");
			expect(harness.notices.some((n) => n.text.includes("nested/value.txt") && n.text.includes("+1 -1"))).toBe(true);
			const original = JournalStore.prototype.setPhases;
			const injected = interrupt ? vi.spyOn(JournalStore.prototype, "setPhases").mockImplementation(async function (this: JournalStore, op, transitions) {
				if (transitions.some((t) => t.phase === "FILES_VERIFIED")) throw new Error("模拟 cursor 已落盘但事务未收尾");
				await original.call(this, op, transitions);
			}) : undefined;
			try { await harness.session.prompt("/undo"); } finally { injected?.mockRestore(); }
			expect(await readValue(inner.root)).toBe("before\n");
			if (privateMode && process.platform !== "win32") expect((await lstat(join(inner.root, "value.txt"))).mode & 0o777).toBe(0o600);
			if (interrupt) {
				expect(harness.runtime().controller.history().locked).toBe(true);
				expect((await journal.loadPending()).map((j) => j.state.phase)).toEqual(["APPLYING"]);
			} else {
				await waitForRecoveryDrain(temp.sessionDir);
				expect(harness.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			}
			const sessionFile = harness.session.sessionFile!;
			await closeHarness(harness, temp.sessionDir);
			delete process.env.PI_UNDO_SNAPSHOT_BACKEND;
			restarted = await createHarness({ workspace: temp.workspace, agentDir: temp.agentDir, sessionManager: SessionManager.open(sessionFile) });
			expect(restarted.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			await restarted.session.prompt("/redo");
			await waitForRecoveryDrain(temp.sessionDir);
			expect(await readValue(inner.root)).toBe("after\n");
			for (const op of await readdir(join(temp.sessionDir, ".pi-undo", "transactions"))) {
				const state = JSON.parse(await readFile(join(temp.sessionDir, ".pi-undo", "transactions", op, "state.json"), "utf8"));
				expect(state.phase).toBe("COMMITTED");
			}
			expect(git).not.toHaveBeenCalled();
		} finally {
			await closeHarness(harness, temp.sessionDir);
			if (restarted !== undefined) await closeHarness(restarted, temp.sessionDir);
			vi.unstubAllEnvs();
		}
		expect(await readGitMetadata(outer.root)).toEqual(outerGit);
		expect(await readGitMetadata(inner.root)).toEqual(innerGit);
	});

	it.each([false, true])("auto 在空 PATH 下只为仓库探测一次，重启仍可撤销重做；有仓库标记=%s", async marker => {
		const { workspace, agentDir, sessionDir, root } = await createTempRoot();
		if (marker) await mkdir(join(workspace, ".git"));
		await writeFile(workspace, "value.txt", "before\n");
		const bin = join(root, "empty-bin");
		await mkdir(bin);
		vi.stubEnv("PATH", bin);
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "auto");
		const git = vi.spyOn(GitRunner.prototype, "run");
		let h = await createHarness({ workspace, agentDir, sessionManager: SessionManager.create(workspace, sessionDir) });
		try {
			expect(h.notices.some(n => n.type === "warning" && n.text.includes(".git/info/exclude"))).toBe(true);
			setUpRun(h.faux, "value.txt", "after\n", "完成");
			await h.session.prompt("修改文件");
			await h.session.prompt("/diff");
			expect(h.notices.some(n => n.text.includes("value.txt") && n.text.includes("+1 -1"))).toBe(true);
			const file = h.session.sessionFile!;
			await closeHarness(h, sessionDir);
			h = await createHarness({ workspace, agentDir, sessionManager: SessionManager.open(file) });
			await h.session.prompt("/undo");
			expect(await readValue(workspace)).toBe("before\n");
			await h.session.prompt("/redo");
			expect(await readValue(workspace)).toBe("after\n");
			expect(git.mock.calls.map(([args]) => args)).toEqual(marker ? [["--version"]] : []);
		} finally { await closeHarness(h, sessionDir); }
	});

	it("新文件会话不会隐藏或用错误格式重放 Git 会话的未完成事务", async () => {
		const temp = await createTempRoot();
		const { workspace, agentDir, sessionDir } = temp;
		await writeFile(workspace, "value.txt", "before\n");
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
		const owner = await createHarness({ workspace, agentDir, sessionManager: SessionManager.create(workspace, sessionDir) });
		const journal = new JournalStore({ transactionsRoot: join(sessionDir, ".pi-undo", "transactions") });
		let other: Awaited<ReturnType<typeof createHarness>> | undefined;
		let resumed: Awaited<ReturnType<typeof createHarness>> | undefined;
		try {
			setUpRun(owner.faux, "value.txt", "after\n", "完成");
			await owner.session.prompt("修改文件");
			const original = JournalStore.prototype.setPhases;
			const fault = vi.spyOn(JournalStore.prototype, "setPhases").mockImplementation(async function (this: JournalStore, op, transitions) {
				if (transitions.some((t) => t.phase === "FILES_VERIFIED")) throw new Error("模拟中断");
				await original.call(this, op, transitions);
			});
			try { await owner.session.prompt("/undo"); } finally { fault.mockRestore(); }
			expect(owner.runtime().controller.history().locked).toBe(true);
			const originalFile = owner.session.sessionFile!;
			await closeHarness(owner, sessionDir);
			const pending = await journal.loadPending();
			expect(pending).toHaveLength(1);
			vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "files");
			other = await createHarness({ workspace, agentDir, sessionManager: SessionManager.create(workspace, sessionDir) });
			expect(other.runtime().controller.history().locked).toBe(true);
			await other.session.prompt("/undo-recover");
			expect(other.runtime().controller.recoveryReason?.()).toBe("foreign_snapshot_backend_mismatch");
			expect(await journal.loadPending()).toEqual(pending);
			expect(await readValue(workspace)).toBe("before\n");
			await closeHarness(other, sessionDir);
			delete process.env.PI_UNDO_SNAPSHOT_BACKEND;
			resumed = await createHarness({ workspace, agentDir, sessionManager: SessionManager.open(originalFile) });
			expect(resumed.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
			await resumed.session.prompt("/redo");
			expect(await readValue(workspace)).toBe("after\n");
		} finally {
			await closeHarness(owner, sessionDir);
			if (other !== undefined) await closeHarness(other, sessionDir);
			if (resumed !== undefined) await closeHarness(resumed, sessionDir);
		}
	});
});
