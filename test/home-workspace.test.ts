import { lstat, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join, parse } from "node:path";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HomeWorkspace } from "../src/external-directory.ts";
import { JournalStore } from "../src/journal.ts";
import { NativeDirectoryScanner } from "../src/native-directory-scan.ts";
import { createGitRepo } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, readValue, setUpRun } from "./pi-sdk.fixture.ts";

async function homeFixture(backend: string) {
	const { workspace, root } = await createTempRoot();
	const agentDir = join(workspace, ".pi", "agent");
	vi.stubEnv("HOME", workspace);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", "1");
	await writeFile(join(workspace, "value.txt"), "原文");
	return { workspace, agentDir, root };
}

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe.skipIf(process.platform === "win32")("主目录安全模式", () => {
	it.for(["git", "files"])("%s 使用持久私有目录，不递归发现仓库，重启后可撤销和重做", async (backend) => {
		const { workspace, agentDir } = await homeFixture(backend);
		if (backend === "git") await createGitRepo(workspace);
		const scan = vi.spyOn(NativeDirectoryScanner.prototype, "scan");
		const options = { workspace, agentDir, tools: ["write", "edit", "bash"] };
		const manager = SessionManager.create(workspace), sessionDir = manager.getSessionDir();
		let h = await createHarness({ ...options, sessionManager: manager });
		try {
			h.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: "笔记" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("edit", { path: "value.txt", edits: [{ oldText: "原文", newText: "编辑" }] }), { stopReason: "toolUse" }),
				fauxAssistantMessage("完成"),
			]);
			await h.session.prompt("写入并编辑");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths, JSON.stringify(h.notices)).toEqual(["notes.txt", "value.txt"]);
			for (const path of [join(sessionDir, ".pi-undo"), join(agentDir, "pi-undo-workspaces-v1")]) {
				expect((await lstat(path)).mode & 0o777).toBe(0o700);
			}
			const file = h.session.sessionFile!;
			await closeHarness(h, sessionDir);
			h = await createHarness({ ...options, sessionManager: SessionManager.open(file) });
			await h.session.prompt("/undo");
			expect(await readValue(workspace), JSON.stringify(h.notices)).toBe("原文");
			await expect(lstat(join(workspace, "notes.txt"))).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo");
			expect(await readValue(workspace)).toBe("编辑");
			expect(await readFile(file, "utf8")).toContain('"pi-undo:cursor"');
			expect(scan).not.toHaveBeenCalled();
		} finally { await closeHarness(h, sessionDir); }
	});

	it.for(["git", "files"])("%s 未知命令不扩大范围，定向 Bash 仍可撤销，Pi 状态只保留对话", async (backend) => {
		const { workspace, agentDir } = await homeFixture(backend);
		const manager = SessionManager.create(workspace);
		const h = await createHarness({ workspace, agentDir, tools: ["write", "bash"], sessionManager: manager });
		try {
			h.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "printf '确认' > value.txt" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("bash", { command: "name=other.txt; printf '保留' > \"$name\"" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("完成"),
			]);
			await h.session.prompt("执行两条命令");
			expect(h.runtime().controller.listCheckpoints().at(-1), JSON.stringify(h.notices)).toMatchObject({ changedPaths: ["value.txt"], unverifiedCount: 1 });
			expect(h.notices.some(n => n.type === "warning" && n.text.includes("主目录安全模式"))).toBe(true);
			await h.session.prompt("/undo");
			expect(await readValue(workspace), JSON.stringify(h.notices)).toBe("原文");
			expect(await readFile(join(workspace, "other.txt"), "utf8")).toBe("保留");
			setUpRun(h.faux, ".pi/agent/internal.txt", "内部状态", "完成");
			await h.session.prompt("修改内部文件");
			expect(h.runtime().controller.listCheckpoints().at(-1)).toMatchObject({ changedPaths: [], unverifiedCount: 1 });
			await h.session.prompt("/undo");
			expect(await readFile(join(agentDir, "internal.txt"), "utf8")).toBe("内部状态");
		} finally { await closeHarness(h, manager.getSessionDir()); }
	});

	it.for(["git", "files"])("%s 事务终结中断，重启按原范围恢复并保留重做", async (backend) => {
		const { workspace, agentDir } = await homeFixture(backend);
		const manager = SessionManager.create(workspace), sessionDir = manager.getSessionDir();
		let h = await createHarness({ workspace, agentDir, sessionManager: manager });
		try {
			setUpRun(h.faux, "value.txt", "新内容", "完成");
			await h.session.prompt("修改");
			const file = h.session.sessionFile!;
			const fail = vi.spyOn(JournalStore.prototype, "markCommitted").mockRejectedValue(new Error("终结中断"));
			await h.session.prompt("/undo");
			await vi.waitFor(() => expect(h.runtime().controller.history().locked).toBe(true));
			await closeHarness(h, sessionDir);
			fail.mockRestore();
			h = await createHarness({ workspace, agentDir, sessionManager: SessionManager.open(file) });
			expect(h.runtime().controller.history()).toMatchObject({ locked: false, redoCount: 1 });
			expect(await readValue(workspace)).toBe("原文");
			await h.session.prompt("/redo");
			expect(await readValue(workspace)).toBe("新内容");
		} finally { await closeHarness(h, sessionDir); }
	});

	it("无会话模式使用持久目录，跨重启保留文件撤销", async () => {
		const { workspace, agentDir } = await homeFixture("git");
		vi.stubEnv("PI_UNDO_FULL_CAPTURE", undefined);
		vi.stubEnv("TMPDIR", workspace);
		const open = () => createHarness({ workspace, agentDir, sessionManager: SessionManager.inMemory(workspace) });
		let h = await open();
		try {
			setUpRun(h.faux, "value.txt", "新内容", "完成");
			await h.session.prompt("修改");
			await closeHarness(h, agentDir);
			expect((await lstat(join(agentDir, ".pi-undo", "sessionless-v1"))).isDirectory()).toBe(true);
			h = await open();
			await h.session.prompt("/undo");
			expect(await readValue(workspace), JSON.stringify(h.notices)).toBe("原文");
		} finally { await closeHarness(h, agentDir); }
	});

	it("只对真实主目录和文件系统根启用，拒绝重定向、替换和内部路径别名", async () => {
		const { workspace, agentDir, root } = await homeFixture("git");
		expect(await HomeWorkspace.detect(root, agentDir)).toBeUndefined();
		const filesystem = await HomeWorkspace.detect(parse(root).root, agentDir);
		expect(() => filesystem!.assertScope(undefined)).toThrow("完整扫描");
		expect(() => filesystem!.assertScope(["."])).toThrow("完整扫描");
		const home = (await HomeWorkspace.detect(workspace, agentDir))!;
		home.protect([".pi/agent"]);
		expect(() => home.assertScope([".PI/Agent/sessions/file"])).toThrow("内部状态");
		expect(() => home.assertScope([".pi"])).toThrow("内部状态");
		const store = join(agentDir, ".pi-undo");
		await mkdir(agentDir, { recursive: true });
		await symlink(root, join(agentDir, "sessions"));
		expect(await home.directory(join(agentDir, "sessions", ".pi-undo"), "store", true)).toBeUndefined();
		expect(await home.directory(store, "store", true)).toBe(store);
		await rename(store, store + "-old");
		await mkdir(store, { mode: 0o700 });
		await expect(home.check()).rejects.toThrow("身份或权限");
	});
});
