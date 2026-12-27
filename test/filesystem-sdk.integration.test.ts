import { chmod, lstat, mkdir, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checksum } from "../src/encoding.ts";
import { fileChunks, streamDigest } from "../src/file-stream.ts";
import { FILE_OPERATIONS } from "../src/operation-history.ts";
import { GitRunner } from "../src/git-runner.ts";
import { JournalStore } from "../src/journal.ts";
import { createGitRepo, createLocalSubmodule, createNestedRepo, readGitMetadata, runGit, writeFile } from "./fixtures.ts";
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

	it.each([false, true])("默认在空 PATH 下只为仓库探测一次，重启仍可撤销重做；有仓库标记=%s", async marker => {
		const { workspace, agentDir, sessionDir, root } = await createTempRoot();
		if (marker) await mkdir(join(workspace, ".git"));
		await writeFile(workspace, "value.txt", "before\n");
		const bin = join(root, "empty-bin");
		await mkdir(bin);
		vi.stubEnv("PATH", bin);
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", undefined);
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

	it.each([undefined, "auto", "files-git"])("%s 跨嵌套仓库、子模块和关联工作树保存增量，重启后撤销重做不改 Git 元数据", async profile => {
		const { root, workspace, agentDir, sessionDir } = await createTempRoot();
		await createGitRepo(workspace);
		await createNestedRepo(workspace, "nested");
		await createLocalSubmodule(workspace, "module", await createGitRepo(join(root, "source")));
		await runGit(workspace, ["worktree", "add", "--detach", "linked"]);
		await writeFile(workspace, ".gitignore", "nested/\nlinked/\n");
		const dirs = [".", "linked", "module", "nested"];
		const paths = dirs.map(dir => dir === "." ? "value.txt" : dir + "/value.txt");
		const body = "0123456789abcdef".repeat(1024) + "\n";
		for (const path of paths) await writeFile(workspace, path, body);
		const metadata = () => Promise.all(dirs.map(dir => readGitMetadata(join(workspace, dir))));
		const initial = await metadata();
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", profile);
		vi.stubEnv("PI_UNDO_FULL_CAPTURE", "0");
		const git = vi.spyOn(GitRunner.prototype, "run");
		let h = await createHarness({ workspace, agentDir, tokensPerSecond: 0, sessionManager: SessionManager.create(workspace, sessionDir) });
		try {
			h.faux.setResponses([fauxAssistantMessage(paths.map(path => fauxToolCall("write", { path, content: body + path })),
				{ stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("同时修改四个检出的文件");
			const cp = h.runtime().controller.listCheckpoints().at(-1);
			expect(cp?.changedPaths, JSON.stringify(h.notices)).toEqual([...paths].sort());
			const privateRoot = join(sessionDir, ".pi-undo"), stores = join(privateRoot, "files-v1", "stores");
			expect(await readdir(privateRoot)).not.toContain("stores");
			const dir = join(stores, (await readdir(stores))[0]!);
			const delta = JSON.parse(await readFile(join(dir, "manifests", cp!.afterManifestId + ".json"), "utf8"));
			expect(delta.format).toBe(FILE_OPERATIONS);
			expect(delta.metadata.roots.map((r: { relativeRoot: string }) => r.relativeRoot)).toEqual([...dirs, "linked/module"].sort());
			expect(delta.metadata.roots[2]).toMatchObject({ state: "uninitialized", treeId: null });
			expect(delta.steps.map((s: { path: string }) => s.path)).toEqual([...paths].sort());
			expect(await readdir(join(dir, "blobs"))).toEqual([checksum(body)]);
			const file = h.session.sessionFile!;
			await closeHarness(h, sessionDir);
			delete process.env.PI_UNDO_SNAPSHOT_BACKEND;
			h = await createHarness({ workspace, agentDir, sessionManager: SessionManager.open(file) });
			const beforeDiff = git.mock.calls.length;
			await h.session.prompt("/diff");
			expect(git).toHaveBeenCalledTimes(beforeDiff);
			for (const cmd of ["/undo", "/redo"]) {
				await h.session.prompt(cmd);
				for (const path of paths) expect((await readFile(join(workspace, path), "utf8")) === body + (cmd === "/redo" ? path : ""),
					JSON.stringify(h.notices).slice(-600)).toBe(true);
			}
			expect(git.mock.calls.some(([args]) => args.some(a => ["hash-object", "cat-file", "write-tree", "init"].includes(a)))).toBe(false);
			expect(await metadata()).toEqual(initial);
		} finally { await closeHarness(h, sessionDir); }
	}, 60_000);

	it.each([undefined, "files", "files-git", "auto"])("%s 连续小改动只存一份正文，重启跨轮撤销重做，不用 Git 存取历史", async profile => {
		const { workspace, agentDir, sessionDir } = await createTempRoot();
		const body = "0123456789abcdef".repeat(512) + "\n";
		await writeFile(workspace, "value.txt", body);
		if (profile !== "files") {
			await createGitRepo(workspace);
			await writeFile(workspace, ".gitignore", "value.txt\n");
			await runGit(workspace, ["add", "-f", "value.txt"]);
		}
		const metadata = profile !== "files" && await readGitMetadata(workspace);
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", profile);
		vi.stubEnv("PI_UNDO_FULL_CAPTURE", "0");
		const git = vi.spyOn(GitRunner.prototype, "run");
		let h = await createHarness({ workspace, agentDir, sessionManager: SessionManager.create(workspace, sessionDir) });
		try {
			if (profile === undefined || profile === "auto") {
				expect(git.mock.calls.some(([args]) => args.includes("rev-parse"))).toBe(true);
				git.mockClear();
			}
			for (const suffix of ["甲", "甲乙"]) {
				setUpRun(h.faux, "value.txt", body + suffix, "完成");
				await h.session.prompt("修改");
			}
			const start = h.session.sessionManager.getEntries().find(e => e.type === "custom" && e.customType === "pi-undo:start");
			expect(start).toMatchObject({ data: { snapshotBackend: profile === "files" ? "files" : "files-git" } });
			const checkpoints = h.runtime().controller.listCheckpoints();
			expect(checkpoints, JSON.stringify(h.notices).slice(-400)).toHaveLength(2);
			expect(checkpoints[1]!.beforeManifestId).toBe(checkpoints[0]!.afterManifestId);
			const root = join(sessionDir, ".pi-undo"), stores = join(root, "files-v1", "stores");
			const dir = join(stores, (await readdir(stores))[0]!);
			expect(await readdir(root)).not.toContain("stores");
			expect(await readdir(dir)).not.toContain("roots");
			expect(await readdir(join(dir, "blobs"))).toEqual([checksum(body)]);
			const bytes = await readFile(join(dir, "manifests", checkpoints[1]!.afterManifestId + ".json"));
			expect(JSON.parse(bytes.toString())).toMatchObject({ format: FILE_OPERATIONS, depth: 2, steps: [{ kind: "append" }] });
			expect(bytes.length).toBeLessThan(4096);
			const file = h.session.sessionFile!;
			await closeHarness(h, sessionDir);
			delete process.env.PI_UNDO_SNAPSHOT_BACKEND;
			h = await createHarness({ workspace, agentDir, sessionManager: SessionManager.open(file) });
			const beforeDiff = git.mock.calls.length;
			await h.session.prompt("/diff");
			expect(git).toHaveBeenCalledTimes(beforeDiff);
			for (const [cmd, suffix] of [["/undo", "甲"], ["/undo", ""], ["/redo", "甲"], ["/redo", "甲乙"]]) {
				await h.session.prompt(cmd);
				expect((await readValue(workspace)) === body + suffix, JSON.stringify(h.notices).slice(-400)).toBe(true);
			}
			if (profile === "files") expect(git).not.toHaveBeenCalled();
			else {
				expect(git).toHaveBeenCalled();
				expect(git.mock.calls.every(([args, options]) => options?.cwd === workspace &&
					(args.includes("ls-files") || args.includes("check-ignore")))).toBe(true);
				expect(await readGitMetadata(workspace)).toEqual(metadata);
			}
		} finally { await closeHarness(h, sessionDir); }
	});

	it.each([
		{ backend: "files-git", mib: 32, native: true }, { backend: "git", mib: 257, native: true },
		{ backend: "git", mib: 32, native: false },
	])("$backend 删除 $mib MiB 文件，重启后恢复和重做，原生助手=$native", async ({ backend, mib, native }) => {
		const { workspace, agentDir, sessionDir } = await createTempRoot();
		await createGitRepo(workspace);
		const path = join(workspace, "data.bin"), size = mib * 1024 ** 2;
		const digest = async () => {
			const handle = await open(path, "r");
			try { return await streamDigest(fileChunks(handle, size)); } finally { await handle.close(); }
		};
		const file = await open(path, "wx");
		try { await file.write(Buffer.of(123), 0, 1, size - 1); } finally { await file.close(); }
		const original = await digest();
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
		if (!native) vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
		const git = vi.spyOn(GitRunner.prototype, "run");
		const options = { workspace, agentDir, tools: ["bash"] };
		let h = await createHarness({ ...options, sessionManager: SessionManager.create(workspace, sessionDir) });
		try {
			h.faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "rm data.bin" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("已删除")]);
			await h.session.prompt("删除文件");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths, JSON.stringify(h.notices)).toEqual(["data.bin"]);
			const session = h.session.sessionFile!;
			await closeHarness(h, sessionDir);
			h = await createHarness({ ...options, sessionManager: SessionManager.open(session) });
			await h.session.prompt("/diff");
			expect(h.notices.at(-1)?.text).toContain("data.bin (≥32 MiB)");
			await h.session.prompt("/undo");
			expect((await lstat(path)).size).toBe(size);
			expect(await digest()).toBe(original);
			await h.session.prompt("/redo");
			await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
			if (backend === "files-git") expect(git.mock.calls.every(([args]) => args.includes("ls-files") || args.includes("check-ignore"))).toBe(true);
			if (!native) expect(git.mock.calls.some(([args, opts]) => args.includes("cat-file") && opts?.stdoutFile && opts.stdoutLimit === size)).toBe(true);
		} finally { await closeHarness(h, sessionDir); }
	}, 120_000);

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
