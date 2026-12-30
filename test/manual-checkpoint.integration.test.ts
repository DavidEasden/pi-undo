import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createWriteToolDefinition, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { measureStorage } from "../src/storage-maintenance.ts";
import { FileVersions } from "../src/file-versions.ts";
import { WorkspaceOwnership } from "../src/workspace-ownership.ts";
import { MAX_MANUAL_PATHS } from "../src/model.ts";
import { createGitRepo, runGit } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, setUpRun, type SdkHarness, type SdkHarnessOptions } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function setup(backend: string) {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const t = await createTempRoot(), windows: SdkHarness[] = [];
	const open = async (file?: string, cwd = t.workspace, options: Partial<SdkHarnessOptions> = {}) => {
		const h = await createHarness({ workspace: cwd, agentDir: t.agentDir, tools: ["write", "bash"], ...options,
			sessionManager: file ? SessionManager.open(file) : SessionManager.create(cwd, t.sessionDir) });
		windows.push(h); return h;
	};
	const close = (h: SdkHarness) => closeHarness(h, t.sessionDir);
	const reopen = async (h: SdkHarness) => { const file = h.session.sessionFile!; await close(h); return open(file); };
	const disk = (path: string) => readFile(join(t.workspace, path), "utf8");
	return { ...t, open, close, reopen, disk, dispose: async () => { for (const h of windows) await close(h); } };
}

async function write(h: SdkHarness, path: string, content: string) {
	setUpRun(h.faux, path, content, "完成"); await h.session.prompt(`写 ${path}`);
}
async function shell(h: SdkHarness, command: string) {
	h.faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
	await h.session.prompt("导出报告");
}
async function preview(h: SdkHarness) {
	await h.session.prompt("/undo checkpoint");
	const id = /确认方式：\/undo checkpoint (\S+)/.exec(h.notices.at(-1)?.text ?? "")?.[1];
	expect(id, h.notices.at(-1)?.text).toBeTruthy();
	const p = h.runtime().controller.manualPreview!()!;
	expect(p.id).toBe(id); return p;
}

describe.each(["files", "git"])("显式开启 Bash 手动复核 / %s", (backend) => {
	beforeEach(() => { vi.stubEnv("PI_UNDO_BASH_REVIEW", "1"); });
	it("脚本先生成再清理，没有文件净变化就只撤对话，不弹归属告警", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			await write(h, "旧文件", "保留");
			h.faux.setResponses(["printf x > 临时", "rm 临时"].map((command) =>
				fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
			await h.session.prompt("生成并清理临时文件");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
			expect(h.notices.some((n) => n.text.includes("无法确认文件写入归属"))).toBe(false);
			h = await t.reopen(h);
			await h.session.prompt("/undo"); expect(await t.disk("旧文件")).toBe("保留");
			await h.session.prompt("/undo"); await expect(t.disk("旧文件")).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo"); await h.session.prompt("/redo");
			await expect(t.disk("临时")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await t.disk("旧文件")).toBe("保留");
		} finally { await t.dispose(); }
	});

	it("补记选中的修改、新增和删除；不碰锁文件、保留旧栈，重启后仍可撤回重做", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			await write(h, "报告.docx", "初稿"); await write(h, "删除.txt", "待删");
			await shell(h, "printf '定稿' > 报告.docx && printf '导出' > 报告.pdf && printf '锁' > '~$报告.docx' && rm 删除.txt");
			expect(h.notices.at(-1)?.text).toContain("/undo checkpoint");
			const leaf = h.session.sessionManager.getLeafId(), p = await preview(h);
			expect(p.files).toEqual([{ path: "~$报告.docx", status: "新增" }, { path: "删除.txt", status: "删除" },
				{ path: "报告.docx", status: "修改" }, { path: "报告.pdf", status: "新增" }]);
			for (const args of ["过期 all", `${p.id} 0`, `${p.id} 1,1`]) {
				await h.session.prompt("/undo checkpoint " + args);
				expect(h.runtime().controller.manualPreview!()?.id).toBe(p.id); expect(h.session.sessionManager.getLeafId()).toBe(leaf);
			}
			await h.session.prompt(`/undo checkpoint ${p.id} 4,2,3`);
			expect(h.notices.at(-1)?.text).toContain("已为本轮补记 3 个文件");
			expect(await t.disk("报告.docx")).toBe("定稿"); expect(await t.disk("~$报告.docx")).toBe("锁");
			h = await t.reopen(h);
			expect(h.runtime().controller.listCheckpoints().slice(-1)).toMatchObject([{ rawPrompt: "导出报告", writeScope: "manual-files-v1", changedPaths: ["删除.txt", "报告.docx", "报告.pdf"] }]);
			await h.session.prompt("/diff"); expect(h.notices.at(-1)?.text).toContain("报告.pdf"); expect(h.notices.at(-1)?.text).not.toContain("~$");
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("partial");
			expect(await t.disk("报告.docx")).toBe("初稿"); expect(await t.disk("删除.txt")).toBe("待删");
			await expect(t.disk("报告.pdf")).rejects.toMatchObject({ code: "ENOENT" }); expect(await t.disk("~$报告.docx")).toBe("锁");
			h = await t.reopen(h); expect(h.runtime().controller.history()).toEqual({ undoCount: 2, redoCount: 1, locked: false });
			await h.session.prompt("/redo"); expect(await t.disk("报告.pdf")).toBe("导出"); expect(await t.disk("报告.docx")).toBe("定稿");
			await expect(t.disk("删除.txt")).rejects.toMatchObject({ code: "ENOENT" });
			h = await t.reopen(h); expect(h.runtime().controller.history().undoCount).toBe(3);
			await h.session.prompt("/undo"); await write(h, "新分支", "新");
			h = await t.reopen(h); expect(h.runtime().controller.history().undoCount).toBe(3);
			await h.session.prompt("/undo"); await h.session.prompt("/undo");
			await expect(t.disk("删除.txt")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await t.disk("报告.docx")).toBe("初稿");
			await h.session.prompt("/undo"); await expect(t.disk("报告.docx")).rejects.toMatchObject({ code: "ENOENT" });
		} finally { await t.dispose(); }
	});

	it("告警后目标已有新版本时拒绝整次确认；未选路径的变化不阻止补点", async () => {
		const t = await setup(backend);
		try {
			const h = await t.open(); await shell(h, "printf 1 > A && printf 2 > B");
			const p = await preview(h), other = await t.open();
			await write(other, "B", "其他版本"); await write(other, "B", "2");
			await h.session.prompt(`/undo checkpoint ${p.id} all`); expect(h.notices.at(-1)?.text).toContain("write_conflict");
			expect(h.runtime().controller.manualPreview!()?.id).toBe(p.id);
			await h.session.prompt(`/undo checkpoint ${p.id} 1`); expect(h.runtime().controller.history().undoCount).toBe(1);
			await writeFile(join(t.workspace, "A"), "手改"); await h.session.prompt("/undo");
			expect(h.notices.at(-1)?.text).toContain("write_conflict"); expect(await t.disk("A")).toBe("手改"); expect(await t.disk("B")).toBe("2");
		} finally { await t.dispose(); }
	});

	it("内置写和 Shell 混合轮次不冒领工具窗口外的文件，后继写入按版本顺序撤回", async () => {
		const t = await setup(backend);
		try {
			const changeOutside = (pi: ExtensionAPI) => pi.on("tool_result", async (e) => {
				if (e.toolName === "bash") await writeFile(join(t.workspace, "用户笔记"), "保留");
			});
			let h = await t.open(undefined, t.workspace, { additionalExtensions: [changeOutside] });
			h.faux.setResponses([fauxAssistantMessage(fauxToolCall("write", { path: "A", content: "内置" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("bash", { command: "printf '脚本' > B" }), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("混合写入"); const p = await preview(h); expect(p.files.map((f) => f.path)).toEqual(["B"]);
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["A"]);
			await h.session.prompt(`/undo checkpoint ${p.id} all`);
			await write(h, "B", "下一轮"); h = await t.reopen(h); expect(h.runtime().controller.history().undoCount).toBe(2);
			await h.session.prompt("/undo"); expect(await t.disk("B")).toBe("脚本");
			await h.session.prompt("/undo"); await expect(t.disk("A")).rejects.toMatchObject({ code: "ENOENT" });
			await expect(t.disk("B")).rejects.toMatchObject({ code: "ENOENT" }); expect(await t.disk("用户笔记")).toBe("保留");
		} finally { await t.dispose(); }
	});

	it.each(["无插写", "手改", "其他窗口同字节复现"])("两批 Shell 写之间的版本连续性：%s", async (between) => {
		const t = await setup(backend);
		try {
			const other = await t.open();
			let first = true;
			const h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_result", async (e) => {
				if (e.toolName !== "bash" || !first) return;
				first = false;
				if (between === "手改") await writeFile(join(t.workspace, "A"), "手改");
				if (between === "其他窗口同字节复现") { await write(other, "A", "其他版本"); await write(other, "A", "1"); }
			})] });
			h.faux.setResponses(["printf 1 > A", "printf 2 > A && printf 3 > B"].map((command) =>
				fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
			await h.session.prompt("两批生成"); const p = await preview(h);
			expect(p.files.map((f) => f.path)).toEqual(between === "无插写" ? ["A", "B"] : ["B"]);
			await h.session.prompt(`/undo checkpoint ${p.id} all`); await h.session.prompt("/undo");
			if (between === "无插写") await expect(t.disk("A")).rejects.toMatchObject({ code: "ENOENT" });
			else expect(await t.disk("A")).toBe("2");
		} finally { await t.dispose(); }
	});

	it("跳过额外文件仍会撤回自动记录的路径，重启后只重做确认范围", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			h.faux.setResponses([fauxAssistantMessage(fauxToolCall("write", { path: "A", content: "修改" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("bash", { command: "printf 1 > B" }), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("混合写入");
			const p = await preview(h);
			await h.session.prompt(`/undo ${p.id} none`);
			await expect(t.disk("A")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await t.disk("B")).toBe("1");
			await writeFile(join(t.workspace, "B"), "手改");
			h = await t.reopen(h); await h.session.prompt("/redo");
			expect(await t.disk("A")).toBe("修改"); expect(await t.disk("B")).toBe("手改");
		} finally { await t.dispose(); }
	});

	it("仅有硬链接变化也保留历史；必须明确跳过，不能授予恢复权", async () => {
		const t = await setup(backend);
		try {
			await writeFile(join(t.workspace, "X"), "原值"); await link(join(t.workspace, "X"), join(t.workspace, "Y"));
			let h = await t.open(); await write(h, "旧文件", "保留");
			await shell(h, "printf 修改 > X");
			const cp = h.runtime().controller.listCheckpoints().at(-1)!;
			expect(cp.review).toEqual([]);
			expect(cp.beforeManifestId).not.toBe(cp.afterManifestId);
			h = await t.reopen(h);
			const p = await preview(h); expect(p.files).toEqual([]);
			await h.session.prompt(`/undo ${p.id} all`); expect(h.runtime().controller.history().undoCount).toBe(2);
			await h.session.prompt(`/undo ${p.id} none`); expect(h.runtime().controller.history().undoCount).toBe(1);
			await h.session.prompt("/undo"); await expect(t.disk("旧文件")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await t.disk("Y")).toBe("修改");
		} finally { await t.dispose(); }
	});

	it("部分版本发布失败不移动会话；用同一选择重试后只发布一个检查点", async () => {
		const t = await setup(backend);
		try {
			const h = await t.open(); await shell(h, "printf 1 > A && printf 2 > B");
			const p = await preview(h), leaf = h.session.sessionManager.getLeafId();
			const advance = FileVersions.prototype.advance;
			vi.spyOn(FileVersions.prototype, "advance").mockImplementationOnce(async function (this: FileVersions, versions) {
				await advance.call(this, versions.slice(0, 1)); throw new Error("模拟分片发布失败");
			});
			await h.session.prompt(`/undo checkpoint ${p.id} all`);
			expect(h.notices.at(-1)?.text).toContain("capture_failed"); expect(h.session.sessionManager.getLeafId()).toBe(leaf);
			expect(h.runtime().controller.manualPreview!()?.id).toBe(p.id);
			await h.session.prompt(`/undo checkpoint ${p.id} all`); expect(h.runtime().controller.listCheckpoints()).toHaveLength(1);
			await h.session.prompt("/undo"); await expect(t.disk("A")).rejects.toMatchObject({ code: "ENOENT" });
			await expect(t.disk("B")).rejects.toMatchObject({ code: "ENOENT" });
		} finally { await t.dispose(); }
	});

	it("树导航只跨确认过的文件，可以返回告警前的检查点", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open(); await write(h, "旧文件", "保留");
			const old = h.runtime().controller.listCheckpoints()[0]!;
			await shell(h, "printf 1 > A && printf 2 > B");
			const p = await preview(h); await h.session.prompt(`/undo checkpoint ${p.id} 1`); h = await t.reopen(h);
			const cp = h.runtime().controller.listCheckpoints().at(-1)!;
			expect((await h.session.navigateTree(old.userEntryId, { summarize: false })).cancelled).toBe(false);
			await expect(t.disk("旧文件")).rejects.toMatchObject({ code: "ENOENT" });
			expect((await h.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(false);
			await expect(t.disk("A")).rejects.toMatchObject({ code: "ENOENT" }); expect(await t.disk("B")).toBe("2");
			expect((await h.session.navigateTree(cp.endLeafId, { summarize: false })).cancelled).toBe(false);
			expect(await t.disk("A")).toBe("1"); expect(await t.disk("旧文件")).toBe("保留");
		} finally { await t.dispose(); }
	});

	it("未确认项跨轮次、重启和游标保留，撤回较新轮次后再选择", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open(); await write(h, "A", "原值");
			await h.session.prompt("/undo checkpoint"); expect(h.notices.at(-1)?.text).toContain("没有可以补记");
			await shell(h, "printf 1 > B"); const p = await preview(h); await write(h, "C", "新");
			await h.session.prompt(`/undo ${p.id} all`); expect(h.notices.at(-1)?.text).toContain("没有可以补记");
			h = await t.reopen(h);
			await h.session.prompt("/diff 2"); expect(h.notices.at(-1)?.text).toContain("待确认");
			await h.session.prompt("/undo"); await expect(t.disk("C")).rejects.toMatchObject({ code: "ENOENT" });
			h = await t.reopen(h); expect(h.runtime().controller.manualPreview!()?.id).toBe(p.id);
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("review_required");
			await h.session.prompt(`/undo ${p.id} all`); await expect(t.disk("B")).rejects.toMatchObject({ code: "ENOENT" });
			h = await t.reopen(h);
			await h.session.prompt("/undo"); await expect(t.disk("A")).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo"); await h.session.prompt("/redo"); await h.session.prompt("/redo");
			expect(await t.disk("B")).toBe("1"); expect(await t.disk("C")).toBe("新");
		} finally { await t.dispose(); }
	});

	it("内置编辑再格式化，按同一轮首尾补记；临时输出没有净变化时自动记录源码", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open(); await write(h, "A", "原值");
			const mixed = (...commands: string[]) => {
				h.faux.setResponses([fauxToolCall("write", { path: "A", content: "内置" }),
					...commands.map((command) => fauxToolCall("bash", { command }))].map((c) =>
					fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
				return h.session.prompt("整理");
			};
			await mixed("printf 1 > temp", "rm temp");
			expect(h.runtime().controller.history().undoCount).toBe(2);
			expect(h.runtime().controller.manualPreview!()).toBeUndefined();
			await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("原值");
			await mixed("printf 格式化 > A");
			h = await t.reopen(h);
			const p = await preview(h); expect(p.files).toEqual([{ path: "A", status: "修改" }]);
			await h.session.prompt(`/undo ${p.id} all`); expect(await t.disk("A")).toBe("原值");
			h = await t.reopen(h); await h.session.prompt("/undo");
			await expect(t.disk("A")).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("原值");
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("格式化");
		} finally { await t.dispose(); }
	});

	it("篡改确认记录后不授予文件恢复权限", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open(); await write(h, "旧文件", "旧");
			await shell(h, "printf 1 > A"); const p = await preview(h);
			await h.session.prompt(`/undo checkpoint ${p.id} all`);
			const file = h.session.sessionFile!; await t.close(h);
			const entries = (await readFile(file, "utf8")).trimEnd().split("\n").map((s) => JSON.parse(s));
			const decision = entries.find((e) => e.customType === "pi-undo:review");
			decision.data.source = "0".repeat(64);
			await writeFile(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
			h = await t.open(file); expect(h.runtime().controller.manualPreview!()?.id).toBe(p.id);
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("review_required");
			expect(await t.disk("A")).toBe("1"); expect(await t.disk("旧文件")).toBe("旧");
		} finally { await t.dispose(); }
	});

	it("不能用较早的缺回执掩盖随后出现的硬链接写入失败", async () => {
		const t = await setup(backend);
		try {
			await writeFile(join(t.workspace, "X"), "旧"); await link(join(t.workspace, "X"), join(t.workspace, "Y"));
			const h = await t.open();
			h.faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "printf 1 > A" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("write", { path: "X", content: "新" }), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("写入"); expect(h.notices.at(-1)?.text).not.toContain("/undo checkpoint");
			await h.session.prompt("/undo checkpoint"); expect(h.notices.at(-1)?.text).toContain("没有可以补记");
			expect(h.runtime().controller.isHistoryPaused!()).toBe(true); expect(await t.disk("Y")).toBe("新");
		} finally { await t.dispose(); }
	});

	it("不为硬链接、忽略文件或独立子目录授予补点权限", async () => {
		const t = await setup(backend);
		try {
			const sub = join(t.workspace, "sub"); await mkdir(sub); await writeFile(join(t.workspace, ".gitignore"), "ignored\n");
			await writeFile(join(t.workspace, "linked"), "原值"); await link(join(t.workspace, "linked"), join(t.workspace, "alias"));
			const child = await t.open(undefined, sub); await write(child, "C", "子写");
			const h = await t.open(); await shell(h, "printf 1 > linked && printf 2 > sub/C && printf 3 > ignored && printf 4 > A");
			const p = await preview(h); expect(p.files.map((f) => f.path)).toEqual(["A"]);
			await h.session.prompt(`/undo checkpoint ${p.id} all`); await h.session.prompt("/undo");
			expect(await t.disk("alias")).toBe("1"); expect(await t.disk("sub/C")).toBe("2"); expect(await t.disk("ignored")).toBe("3");
		} finally { await t.dispose(); }
	});
});

it.each(["仅临时", "主目录内置写", "快进合并"] as const)("本轮自动记点：%s，无需确认且旧检查点仍能连续撤销", async (kind) => {
	const t = await setup("git"), child = ".worktrees/simulation-cancel", target = "README.md";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, ".gitignore"), ".worktrees/\n");
		const merge = `git -C ${child} add -- README.md feature && git -C ${child} commit -m feature && git merge --ff-only feature`;
		let h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_result", async (e) => {
			if (e.toolName === "bash" && e.input.command === merge) await writeFile(join(t.workspace, "个人笔记"), "不要撤销");
		})] });
		await write(h, target, "起点\n");
		await runGit(t.workspace, ["commit", "-am", "保存上轮内容"]);
		const bash = (command: string) => fauxToolCall("bash", { command });
		const calls = [bash(`git worktree add -b feature ${child}`),
			fauxToolCall("write", { path: `${child}/${target}`, content: "本轮版本\n" })];
		if (kind === "快进合并") calls.push(fauxToolCall("write", { path: `${child}/feature/new.txt`, content: "新增" }), bash(merge));
		if (kind === "主目录内置写") calls.push(fauxToolCall("write", { path: target, content: "本轮版本\n" }));
		calls.push(bash(`git worktree remove --force ${child}`));
		h.faux.setResponses(calls.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("在临时工作树修改，完成后清理");
		expect(h.runtime().controller.isHistoryPaused!()).toBe(false);
		expect(h.notices.some((n) => n.text.includes("无法确认文件写入归属"))).toBe(false);
		const expected = kind === "仅临时" ? [] : kind === "快进合并" ? [target, "feature/new.txt"] : [target];
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(expected);
		const head = await runGit(t.workspace, ["rev-parse", "HEAD"]);
		h = await t.reopen(h);
		await h.session.prompt("/undo"); expect(await t.disk(target)).toBe("起点\n");
		await expect(t.disk("feature/new.txt")).rejects.toMatchObject({ code: "ENOENT" });
		await h.session.prompt("/undo"); expect(await t.disk(target)).toBe("fixture\n");
		await h.session.prompt("/redo"); await h.session.prompt("/redo");
		expect(await t.disk(target)).toBe(kind === "仅临时" ? "起点\n" : "本轮版本\n");
		if (kind === "快进合并") { expect(await t.disk("feature/new.txt")).toBe("新增"); expect(await t.disk("个人笔记")).toBe("不要撤销"); }
		await expect(t.disk(`${child}/${target}`)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await runGit(t.workspace, ["rev-parse", "HEAD"])).toBe(head);
	} finally { await t.dispose(); }
});

it.each(["没有内置回执", "提交额外文件", "只复制没有快进", "另一窗口复现相同版本", "合并后同字节换文件", "Shell 报错"])(
	"主目录虽有相同内容，证据不足也不自动认领：%s", async (kind) => {
		const t = await setup("git"), root = "child", childPath = root + "/README.md";
		try {
			await createGitRepo(t.workspace);
			const other = kind === "另一窗口复现相同版本" ? await t.open() : undefined;
			let injected = false;
			const h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_result", async (e) => {
				if (kind === "合并后同字节换文件" && e.toolName === "bash" && String(e.input.command).includes("git merge --ff-only")) {
					await writeFile(join(t.workspace, "replacement"), "修改");
					await rename(join(t.workspace, "replacement"), join(t.workspace, "README.md"));
				}
				if (!other || injected || e.toolName !== "write") return;
				injected = true; await write(other, childPath, "其他版本"); await write(other, childPath, "修改");
			})] });
			const bash = (command: string) => fauxToolCall("bash", { command });
			const calls = [bash(`git worktree add -b feature ${root}`), kind === "没有内置回执" ? bash(`printf 修改 > ${childPath}`)
				: fauxToolCall("write", { path: childPath, content: "修改" })];
			if (kind === "提交额外文件") calls.push(bash("printf external > child/extra && git -C child add extra"));
			calls.push(bash(`git -C child commit -am feature && ${kind === "只复制没有快进" ? "cp child/README.md README.md" : "git merge --ff-only feature"}${kind === "Shell 报错" ? " && false" : ""}`),
				bash("git worktree remove child"));
			h.faux.setResponses(calls.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
			await h.session.prompt("处理工作树");
			expect(await t.disk("README.md")).toBe("修改");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths ?? []).not.toContain("README.md");
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toMatch(/review_required|partial files:0|history_paused/);
			expect(await t.disk("README.md")).toBe("修改");
		} finally { await t.dispose(); }
	});

it.each(["同一命令提交合并并删除", "先提交后合并再清理"])("旁置工作树的八个内置回执自动记点，重启可撤销重做：%s", async (kind) => {
	const t = await setup("git"), root = join(t.root, "旁置工作树");
	const paths = ["README.md", ...Array.from({ length: 7 }, (_, i) => `src/file-${i}`)].sort();
	const bash = (command: string) => fauxToolCall("bash", { command });
	try {
		await createGitRepo(t.workspace); await mkdir(join(t.workspace, "src"));
		for (const path of paths.slice(1)) await writeFile(join(t.workspace, path), "原文\n");
		await runGit(t.workspace, ["add", "src"]); await runGit(t.workspace, ["commit", "-m", "样本"]);
		const commit = "git -C ../旁置工作树 add -u && git -C ../旁置工作树 commit -m feature";
		const merge = "git merge --ff-only feature", remove = "git worktree remove ../旁置工作树 && git branch -d feature";
		let h = await t.open(undefined, t.workspace, { tools: ["read", "edit", "write", "bash"], additionalExtensions: [(pi) => {
			pi.registerTool({ ...createWriteToolDefinition(t.workspace), name: "read", execute: async (_id, _args, _signal, _update, ctx) => {
				const results = await Promise.all(paths.map((p) => ctx.executeTool("edit", {
					path: join(root, p), edits: [{ oldText: p === "README.md" ? "上一轮" : "原文", newText: "修改" }],
				})));
				if (results.some((r) => r.isError)) throw new Error("批量编辑未成功");
				return { content: [{ type: "text", text: "完成" }], details: undefined };
			}});
			pi.on("tool_result", async (e) => {
				if (e.toolName === "bash" && String(e.input.command).includes(merge)) await writeFile(join(t.workspace, "个人笔记"), "保留");
			});
		}] });
		await write(h, "README.md", "上一轮\n"); await runGit(t.workspace, ["commit", "-am", "上一轮"]);
		const calls = [bash("git worktree add -b feature ../旁置工作树"), fauxToolCall("read", { path: ".", content: "" }),
			fauxToolCall("edit", { path: "../旁置工作树/README.md", edits: [{ oldText: "修改", newText: "最终" }] }),
			...(kind === "先提交后合并再清理" ? [bash(commit), bash(merge), bash(remove)] : [bash([commit, merge, remove].join(" && "))])];
		h.faux.setResponses(calls.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("从旁置工作树提交、快进合并并清理");
		expect(h.session.messages.flatMap((m) => m.role === "toolResult" && m.isError ? m.content : [])).toEqual([]);
		expect(await t.disk("README.md")).toBe("最终\n");
		expect(h.runtime().controller.isHistoryPaused!(), JSON.stringify(h.notices)).toBe(false);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(paths);
		const head = await runGit(t.workspace, ["rev-parse", "HEAD"]);
		h = await t.reopen(h); await h.session.prompt("/undo"); expect(await t.disk("README.md")).toBe("上一轮\n");
		expect(await Promise.all(paths.slice(1).map(t.disk))).toEqual(paths.slice(1).map(() => "原文\n"));
		await h.session.prompt("/undo"); expect(await t.disk("README.md")).toBe("fixture\n");
		await h.session.prompt("/redo"); await h.session.prompt("/redo");
		expect(await t.disk("README.md")).toBe("最终\n"); expect(await t.disk("个人笔记")).toBe("保留");
		expect(await Promise.all(paths.slice(1).map(t.disk))).toEqual(paths.slice(1).map(() => "修改\n"));
		expect(await runGit(t.workspace, ["rev-parse", "HEAD"])).toBe(head);
		await expect(readFile(join(root, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally { await t.dispose(); }
});

it("旁置工作树并行编辑有一项匹配不唯一，重试成功后可整轮撤销并重启重做 17 个文件", async () => {
	const t = await setup("git"), paths = Array.from({ length: 17 }, (_, i) => "file-" + i).sort();
	try {
		await createGitRepo(t.workspace);
		const original = "第一行\n原文 原文 原文\n";
		await Promise.all(paths.map(path => writeFile(join(t.workspace, path), original)));
		await runGit(t.workspace, ["add", "--", ...paths]); await runGit(t.workspace, ["commit", "-m", "原版本"]);
		let h = await t.open(undefined, t.workspace, { tools: ["bash", "edit", "codemode"] });
		const script = (code: string) => fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
		const edit = (path: string, oldText: string) => ({ path: "../side/" + path, edits: [{ oldText, newText: "新内容" }] });
		const batch = paths.map((p, i) => edit(p, i === 1 ? "原文" : original));
		h.faux.setResponses([
			script('await tools.bash({ command: "git worktree add -b feature ../side" })'),
			script(`const results = await Promise.allSettled(${JSON.stringify(batch)}.map(input => tools.edit(input)));
				return results.filter(r => r.status === "rejected").map(r => String(r.reason))`),
			script(`await tools.edit(${JSON.stringify(edit(paths[1]!, original))})`),
			script('await tools.bash({ command: "git -C ../side commit -am feature && git merge --ff-only feature && git worktree remove ../side" })'),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("修正匹配范围后快进合并");
		expect(JSON.stringify(h.session.messages)).toContain("Found 3 occurrences");
		expect(await Promise.all(paths.map(t.disk))).toEqual(paths.map(() => "新内容"));
		const cp = h.runtime().controller.listCheckpoints().at(-1);
		expect(cp?.changedPaths, JSON.stringify({ review: cp?.review?.length, notices: h.notices })).toEqual(paths);
		expect(h.runtime().controller.manualPreview!()).toBeUndefined();
		await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("ok files:17");
		expect(await Promise.all(paths.map(t.disk))).toEqual(paths.map(() => original));
		h = await t.reopen(h); await h.session.prompt("/redo");
		expect(h.notices.at(-1)).toMatchObject({ type: "info", text: expect.stringContaining("ok files:17") });
		expect(await Promise.all(paths.map(t.disk))).toEqual(paths.map(() => "新内容"));
	} finally { await t.dispose(); }
});

it.each(["未变", "原地改写", "同字节替换", "回执缺失"])("旁置编辑未命中后重试，只有能证明未写入才保留来源：%s", async (kind) => {
	const t = await setup("git"), target = join(t.root, "side", "README.md");
	try {
		await createGitRepo(t.workspace);
		const h = await t.open(undefined, t.workspace, { tools: ["bash", "edit"] });
		const observer = h.runtime().toolWrites!, result = observer.result;
		let failed = false;
		vi.spyOn(observer, "result").mockImplementation(async event => {
			if (!failed && event.toolName === "edit" && event.isError) {
				failed = true;
				if (kind === "回执缺失") return observer.end(event.toolCallId);
				if (kind === "原地改写") {
					await writeFile(target, "fixture\n");
					await utimes(target, new Date(), new Date(Date.now() + 5000));
				} else if (kind === "同字节替换") {
					await writeFile(join(t.root, "替身"), "fixture\n");
					await rename(join(t.root, "替身"), target);
				}
			}
			return result(event);
		});
		const edit = (oldText: string) => fauxToolCall("edit", { path: "../side/README.md", edits: [{ oldText, newText: "新稿" }] });
		const calls = [fauxToolCall("bash", { command: "git worktree add -b feature ../side" }), edit("不存在"), edit("fixture"),
			fauxToolCall("bash", { command: "git -C ../side commit -am feature && git merge --ff-only feature && git worktree remove ../side" })];
		h.faux.setResponses(calls.map(c => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("修正未命中的编辑");
		expect(failed).toBe(true); expect(await t.disk("README.md")).toBe("新稿\n");
		await h.session.prompt("/undo");
		expect(h.notices.at(-1)?.text).toContain(kind === "未变" ? "ok files:1" : "review_required");
		expect(await t.disk("README.md")).toBe(kind === "未变" ? "fixture\n" : "新稿\n");
	} finally { await t.dispose(); }
});

it("旁置工作树经脚本就地格式化后在同一命令连续提交，快进结果可整轮撤销与重做", async () => {
	const t = await setup("git");
	try {
		await createGitRepo(t.workspace);
		let h = await t.open();
		const bash = (command: string) => fauxToolCall("bash", { command });
		const calls = [bash("git worktree add -b feature ../side"),
			fauxToolCall("write", { path: "../side/README.md", content: "x=1" }),
			bash("printf 'x = 1' > ../side/README.md"),
			bash("git -C ../side commit -am first && printf output > ../side/B && git -C ../side add B && git -C ../side commit -m second && git merge --ff-only feature && git worktree remove ../side")];
		h.faux.setResponses(calls.map(c => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("合并两个提交");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths, JSON.stringify(h.notices)).toEqual(["B", "README.md"]);
		const head = await runGit(t.workspace, ["rev-parse", "HEAD"]);
		h = await t.reopen(h); await h.session.prompt("/undo");
		expect(await t.disk("README.md")).toBe("fixture\n");
		await expect(t.disk("B")).rejects.toMatchObject({ code: "ENOENT" });
		await h.session.prompt("/redo"); expect(await t.disk("README.md")).toBe("x = 1");
		expect(await t.disk("B")).toBe("output"); expect(await runGit(t.workspace, ["rev-parse", "HEAD"])).toBe(head);
	} finally { await t.dispose(); }
});

it("本轮新建的旁置工作树中，Shell 生成且随快进提交的文件也自动撤销重做", async () => {
	const t = await setup("git"), source = join(t.root, "new-side");
	try {
		await createGitRepo(t.workspace); await runGit(t.workspace, ["worktree", "add", "-b", "feature", source]);
		await runGit(t.workspace, ["worktree", "remove", source]); await runGit(t.workspace, ["branch", "-D", "feature"]);
		const h = await t.open(undefined, t.workspace, { tools: ["edit", "write", "bash"] }), bash = (command: string) => fauxToolCall("bash", { command });
		h.faux.setResponses([bash("git worktree add -b feature ../new-side"),
			fauxToolCall("edit", { path: "../new-side/README.md", edits: [{ oldText: "fixture", newText: "edited" }] }),
			bash("printf generated > ../new-side/package-lock.json && git -C ../new-side add -A && git -C ../new-side commit -m feature && git merge --ff-only feature && git worktree remove ../new-side")]
			.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("更新源码、安装依赖并合并");
		expect(h.session.messages.flatMap((m) => m.role === "toolResult" && m.isError ? m.content : []), JSON.stringify(h.notices)).toEqual([]);
		expect(h.runtime().controller.isHistoryPaused!(), JSON.stringify(h.notices)).toBe(false);
		await h.session.prompt("/undo"); expect(await t.disk("README.md")).toBe("fixture\n");
		await expect(t.disk("package-lock.json")).rejects.toMatchObject({ code: "ENOENT" });
		await h.session.prompt("/redo"); expect(await t.disk("README.md")).toBe("edited\n");
		expect(await t.disk("package-lock.json")).toBe("generated");
	} finally { await t.dispose(); }
});

it("纯脚本的九项旁置产物重启后由 codemode 继续编辑，主目录其他锁不阻塞，快进能撤回原始版本", async () => {
	const t = await setup("git");
	try {
		await createGitRepo(t.workspace);
		const paths = ["README.md", ...Array.from({ length: 8 }, (_, i) => "output-" + i)];
		let h = await t.open();
		await shell(h, "git worktree add -b feature ../side");
		await shell(h, "printf 脚本 > ../side/README.md && for i in 0 1 2 3 4 5 6 7; do printf 脚本 > ../side/output-$i; done");
		const file = h.session.sessionFile!; await t.close(h);
		h = await t.open(file, t.workspace, { tools: ["edit", "write", "bash", "codemode"] });
		const owner = await WorkspaceOwnership.open(join(t.agentDir, "pi-undo-workspaces-v1"), t.workspace);
		const held = await owner.acquireToolFence(undefined, ["无关目标"]);
		vi.stubEnv("PI_UNDO_TOOL_WAIT_MS", "1000");
		try {
			const code = `return await Promise.allSettled(${JSON.stringify(paths.slice(0, 2))}.map(p =>
				tools.edit({path: ${JSON.stringify(join(t.root, "side") + "/")} + p, edits: [{oldText:"脚本",newText:"最终"}]})))`;
			h.faux.setResponses([fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("继续编辑");
			expect(await readFile(join(t.root, "side", "README.md"), "utf8")).toBe("最终");
		} finally { await held.release(); }
		await shell(h, "git -C ../side add -A && git -C ../side commit -m feature && git merge --ff-only feature && git worktree remove ../side");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(paths);
		await h.session.prompt("/undo"); expect(await t.disk("README.md")).toBe("fixture\n");
		for (const p of paths.slice(1)) await expect(t.disk(p)).rejects.toMatchObject({ code: "ENOENT" });
		const again = await t.reopen(h); await again.session.prompt("/redo");
		expect(await Promise.all(paths.map(t.disk))).toEqual(paths.map((_, i) => i < 2 ? "最终" : "脚本"));
	} finally { await t.dispose(); }
});

it("合并、脚本删除和独立输出按文件确认，无关路径或同字节替换只排除自身", async () => {
	const t = await setup("git");
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, "过时"), "要还原");
		await runGit(t.workspace, ["add", "过时"]); await runGit(t.workspace, ["commit", "-m", "待删除"]);
		const h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_result", async (e) => {
			if (e.toolName === "bash" && String(e.input.command).includes("git merge")) {
				await writeFile(join(t.workspace, "替换"), "甲");
				await rename(join(t.workspace, "替换"), join(t.workspace, "A"));
			}
		})] });
		const commands = ["git worktree add -b feature ../side",
			"printf 甲 > ../side/A && printf 乙 > ../side/B && rm ../side/过时",
			"git -C ../side add -A && git -C ../side commit -m feature && git merge --ff-only feature && printf 个人 > 笔记",
			"printf 丙 > C"];
		h.faux.setResponses(commands.map((command) => fauxAssistantMessage(fauxToolCall("bash", { command }),
			{ stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("核验各路径");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["B", "C", "过时"]);
		const again = await t.reopen(h);
		await again.session.prompt("/undo"); expect(again.notices.at(-1)?.text).toContain("review_required");
		await again.session.prompt("/undo partial");
		expect(await t.disk("A")).toBe("甲"); expect(await t.disk("笔记")).toBe("个人");
		expect(await t.disk("过时")).toBe("要还原");
		for (const p of ["B", "C"]) await expect(t.disk(p)).rejects.toMatchObject({ code: "ENOENT" });
		await again.session.prompt("/redo");
		expect(again.notices.at(-1)).toMatchObject({ type: "info", text: expect.stringMatching(/ok files:3.*上次未撤回的 2 项仍保留/) });
		expect(await t.disk("B")).toBe("乙"); expect(await t.disk("C")).toBe("丙");
		await expect(t.disk("过时")).rejects.toMatchObject({ code: "ENOENT" });
	} finally { await t.dispose(); }
});

it.each(["git", "files-git"])("%s 旁置工作树的新增文件只在合并后归入主目录，未合并的工作树不会随撤销变化", async backend => {
	const t = await setup(backend), source = join(t.root, "side"), path = "新目录/新文件";
	try {
		await createGitRepo(t.workspace); await runGit(t.workspace, ["worktree", "add", "-b", "feature", source]);
		const h = await t.open();
		await write(h, "../side/README.md", "仅旁置目录");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
		await h.session.prompt("/undo"); expect(await readFile(join(source, "README.md"), "utf8")).toBe("仅旁置目录");
		h.faux.setResponses([fauxToolCall("write", { path: "../side/README.md", content: "临时值" }),
			fauxToolCall("write", { path: "../side/README.md", content: "仅旁置目录" }),
			fauxToolCall("write", { path: join(source, path), content: "新增" }),
			fauxToolCall("bash", { command: "git -C ../side add -- 新目录 && git -C ../side commit -m feature && git merge --ff-only feature" })]
			.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("只合并新文件");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([path]);
		await h.session.prompt("/undo"); await expect(t.disk(path)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(source, path), "utf8")).toBe("新增");
		await h.session.prompt("/redo"); expect(await t.disk(path)).toBe("新增");
		expect(await t.disk("README.md")).toBe("fixture\n");
	} finally { await t.dispose(); }
});

it.each(["跨轮", "跨轮继续编辑", "跨轮接着改原文件", "纯脚本", "创建与提交在同一脚本", "提交后重启", "同轮"])("旁置工作树九文件自动确认、实际撤销并重启重做：%s", async (kind) => {
	const t = await setup("git"), paths = Array.from({ length: 9 }, (_, i) => "file-" + i);
	try {
		await createGitRepo(t.workspace);
		for (const path of paths) await writeFile(join(t.workspace, path), "旧内容");
		await runGit(t.workspace, ["add", "--", ...paths]); await runGit(t.workspace, ["commit", "-m", "原版本"]);
		let h = await t.open();
		const bash = (command: string) => fauxToolCall("bash", { command });
		const put = (path: string) => fauxToolCall("write", { path: join(t.root, "side", path), content: "新内容" });
		const run = async (calls: ReturnType<typeof fauxToolCall>[]) => {
			h.faux.setResponses(calls.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
			await h.session.prompt("处理工作树");
			expect(h.session.messages.flatMap((m) => m.role === "toolResult" && m.isError ? m.content : [])).toEqual([]);
		};
		const create = "git worktree add -b feature ../side";
		const commit = "git -C ../side add -u && git -C ../side commit -m feature";
		const generate = 'for i in 0 1 2 3 4 5 6 7 8; do printf 新内容 > "../side/file-$i"; done';
		const steps = [bash(create)];
		if (kind === "创建与提交在同一脚本") steps[0] = bash([create, generate, commit].join(" && "));
		else if (kind === "纯脚本") steps.push(bash(generate));
		else {
			steps.push(...paths.slice(0, kind === "跨轮继续编辑" ? 8 : 9).map(put));
			if (kind === "跨轮接着改原文件") steps.push(fauxToolCall("write", { path: "../side/file-8", content: "中间版本" }));
		}
		const committed = kind === "提交后重启" || kind === "创建与提交在同一脚本";
		const finish = [bash((committed ? "" : commit + " && ") + "git merge --ff-only feature"), bash("git worktree remove ../side")];
		if (kind === "同轮") await run([...steps, ...finish]);
		else {
			if (kind === "提交后重启") steps.push(bash(commit));
			await run(steps);
			h = await t.reopen(h);
			await run(kind === "跨轮继续编辑" || kind === "跨轮接着改原文件" ? [put(paths[8]!), ...finish] : finish);
		}
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(paths);
		expect(h.runtime().controller.manualPreview!()).toBeUndefined();
		await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("ok files:9");
		expect(await Promise.all(paths.map(t.disk))).toEqual(paths.map(() => "旧内容"));
		h = await t.reopen(h); await h.session.prompt("/redo");
		expect(await Promise.all(paths.map(t.disk))).toEqual(paths.map(() => "新内容"));
	} finally { await t.dispose(); }
});

it.each(["没有回执", "其他窗口写回同字节", "其他分支快进", "只重置没有合并", "关闭 reflog", "合并命令失败",
	"独立仓库的同名回执", "同目录重建工作树", "源文件有硬链接", "上一轮后外部改写", "普通目录先存在"])(
	"旁置工作树证据不闭合时不自动认领：%s", async (kind) => {
		const t = await setup("git"), source = join(t.root, "side");
		const bash = (command: string) => fauxToolCall("bash", { command });
		try {
			await createGitRepo(t.workspace);
			if (kind === "普通目录先存在") await mkdir(source);
			if (kind === "关闭 reflog") await runGit(t.workspace, ["config", "core.logAllRefUpdates", "false"]);
			await runGit(t.workspace, ["worktree", "add", "-b", "feature", source]);
			if (kind === "独立仓库的同名回执") await createGitRepo(join(t.root, "unrelated"));
			if (kind === "源文件有硬链接") await link(join(source, "README.md"), join(t.root, "旁置副本"));
			const other = kind === "其他窗口写回同字节" ? await t.open(undefined, source) : undefined;
			const h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_result", async (e) => {
				if (other && e.toolName === "write") { await write(other, "README.md", "其他版本"); await write(other, "README.md", "实际版本"); }
			})] });
			const target = kind === "独立仓库的同名回执" ? "../unrelated/README.md" : "../side/README.md";
			if (kind === "上一轮后外部改写") {
				await write(h, target, "实际版本");
				await writeFile(join(source, "README.md"), "被替换");
				await writeFile(join(source, "README.md"), "实际版本");
			}
			const change = kind === "没有回执" ? bash("printf 实际版本 > ../side/README.md") : fauxToolCall("write", { path: target, content: "实际版本" });
			const prepare = kind === "普通目录先存在" ? "printf generated > ../side/package-lock.json && git -C ../side add package-lock.json" :
				kind === "独立仓库的同名回执" ? "cp ../unrelated/README.md ../side/README.md" :
				kind === "同目录重建工作树" ? "git worktree remove --force ../side && git worktree add ../side feature && printf 实际版本 > ../side/README.md" : "true";
			const shell = [prepare, "git -C ../side commit -am feature",
				kind === "其他分支快进" ? "git branch foreign feature && git merge --ff-only foreign"
					: kind === "只重置没有合并" ? "git reset --hard feature" : "git merge --ff-only feature",
				"git worktree remove ../side", kind === "合并命令失败" ? "false" : "true"].join(" && ");
			const calls = kind === "上一轮后外部改写" ? [bash(shell)] : kind === "普通目录先存在"
				? [bash("rmdir ../side && git worktree add -b feature ../side"), change, bash(shell)] : [change, bash(shell)];
			h.faux.setResponses(calls.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
			await h.session.prompt("检查不应自动认领的合并");
			expect(await t.disk("README.md")).toBe("实际版本");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths ?? []).not.toContain("README.md");
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toMatch(/review_required|partial files:0|history_paused/);
			expect(await t.disk("README.md")).toBe("实际版本");
		} finally { await t.dispose(); }
	});

it("临时工作树的检出与清理不挤占主目录合并文件的补记名额", async () => {
	const t = await setup("git"), child = ".worktrees/simulation-cancel";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, ".gitignore"), ".worktrees/\n");
		await mkdir(join(t.workspace, "samples"));
		await Promise.all(Array.from({ length: MAX_MANUAL_PATHS + 1 }, (_, i) => writeFile(join(t.workspace, "samples", `${i}.txt`), "样本")));
		await runGit(t.workspace, ["add", "--", ".gitignore", "samples"]);
		await runGit(t.workspace, ["commit", "-m", "准备工作树样本"]);
		const first = "printf first > side.txt", merge = "git merge --ff-only feature";
		let h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_result", async (e) => {
			if (e.toolName !== "bash") return;
			if (e.input.command === first) await writeFile(join(t.workspace, "side.txt"), "栅栏外手改");
			if (e.input.command === merge) await writeFile(join(t.workspace, "个人笔记"), "保留");
		})] });
		const bash = (command: string) => fauxToolCall("bash", { command });
		h.faux.setResponses([
			bash(`git worktree add -b feature ${child}`), bash(first),
			fauxToolCall("write", { path: `${child}/README.md`, content: "合并结果\n" }),
			bash(`git -C ${child} commit -am '修改说明' && cp -R ${child}/samples ${child}/generated`),
			bash(merge),
			bash(`git worktree remove --force ${child}`), bash("printf second > side.txt"),
		].map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
		await h.session.prompt("在工作树开发，测试后合并并清理");
		expect(await t.disk("README.md")).toBe("合并结果\n");
		const head = await runGit(t.workspace, ["rev-parse", "HEAD"]);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(false);
		expect(h.notices.some((n) => n.text.includes("待确认"))).toBe(false);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["README.md"]);
		expect(h.runtime().controller.manualPreview!()).toBeUndefined();
		h = await t.reopen(h);
		await h.session.prompt("/undo"); expect(await t.disk("README.md")).toBe("fixture\n");
		await h.session.prompt("/redo"); expect(await t.disk("README.md")).toBe("合并结果\n");
		expect(await t.disk("个人笔记")).toBe("保留"); expect(await t.disk("side.txt")).toBe("second");
		await expect(t.disk(`${child}/README.md`)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await runGit(t.workspace, ["rev-parse", "HEAD"])).toBe(head);
	} finally { await t.dispose(); }
});

it("在已建好的工作树中独立启动会话，两轮文件写入可自动撤销、重做", async () => {
	const t = await setup("git"), child = ".worktrees/dev";
	try {
		await createGitRepo(t.workspace);
		await runGit(t.workspace, ["worktree", "add", "--detach", child]);
		const h = await t.open(undefined, join(t.workspace, child)), path = `${child}/README.md`;
		await write(h, "README.md", "第一版"); await write(h, "README.md", "第二版");
		expect(h.runtime().controller.history()).toEqual({ undoCount: 2, redoCount: 0, locked: false });
		await h.session.prompt("/undo"); expect(await t.disk(path)).toBe("第一版");
		await h.session.prompt("/undo"); expect(await t.disk(path)).toBe("fixture\n");
		await h.session.prompt("/redo"); await h.session.prompt("/redo"); expect(await t.disk(path)).toBe("第二版");
		expect(await t.disk("README.md")).toBe("fixture\n");
	} finally { await t.dispose(); }
});

describe.each(["files", "git"])("Bash 默认静默结算 / %s", (backend) => {
	it("Codemode 中的 Python 与 Node.js 字面量批写按实际回执直接撤销", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open(undefined, t.workspace, { tools: ["bash", "codemode"] });
			await writeFile(join(t.workspace, "A"), "旧版");
			const scripts = ["python3 - <<'PY'\nfrom pathlib import Path\nPath('A').write_text('新版')\nPath('B').write_text('乙')\nPY",
				`node -e 'const fs = require("node:fs"); fs.writeFileSync("C", "丙");'`];
			const code = `for (const command of ${JSON.stringify(scripts)}) await tools.bash({ command, timeout: 10 })`;
			h.faux.setResponses([fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("批量生成");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths, JSON.stringify(h.notices)).toEqual(["A", "B", "C"]);
			h = await t.reopen(h); await h.session.prompt("/undo");
			expect(await t.disk("A")).toBe("旧版");
			for (const p of ["B", "C"]) await expect(t.disk(p)).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo"); expect(await Promise.all(["A", "B", "C"].map(t.disk))).toEqual(["新版", "乙", "丙"]);
		} finally { await t.dispose(); }
	});

	it("脚本结束后、结算前发生同字节替换，确认全部也只撤回原文件", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_result", async e => {
				if (e.toolName !== "bash") return;
				await writeFile(join(t.root, "替身"), "A");
				await rename(join(t.root, "替身"), join(t.workspace, "A"));
			})] });
			await shell(h, `node -e 'for(const p of ["A","B"]) require("fs").writeFileSync(p,p)'`);
			h = await t.reopen(h);
			const pending = h.runtime().controller.manualPreview!()!;
			expect(pending.files.map(f => f.path)).toEqual(["B"]);
			await h.session.prompt(`/undo ${pending.id} all`);
			expect(h.notices.at(-1)?.text).toContain("partial files:1");
			await expect(t.disk("B")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await t.disk("A")).toBe("A");
			await h.session.prompt("/redo"); expect(await t.disk("B")).toBe("B");
		} finally { await t.dispose(); }
	});

	it("未能逐字核验的脚本在撤销前确认，跳过同名替换与删除，同一文件只变时间仍可恢复", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			await shell(h, `node -e 'for(const p of ["A","B","C","D"]) require("fs").writeFileSync(p,p)'`);
			h = await t.reopen(h);
			const preview = h.runtime().controller.manualPreview!()!;
			expect(preview.files).toHaveLength(4);
			const leaf = h.session.sessionManager.getLeafId();
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("review_required");
			expect(h.session.sessionManager.getLeafId()).toBe(leaf);
			await writeFile(join(t.workspace, "换入"), "B"); await rename(join(t.workspace, "换入"), join(t.workspace, "B"));
			await unlink(join(t.workspace, "C")); await utimes(join(t.workspace, "A"), new Date(), new Date(Date.now() + 5000));
			await h.session.prompt(`/undo ${preview.id} all`);
			expect(h.notices.at(-1)?.text, JSON.stringify(h.notices)).toContain("partial files:2");
			for (const p of ["A", "C", "D"]) await expect(t.disk(p)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await t.disk("B")).toBe("B");
			h = await t.reopen(h); await h.session.prompt("/redo");
			expect(await Promise.all(["A", "B", "D"].map(t.disk))).toEqual(["A", "B", "D"]);
			await expect(t.disk("C")).rejects.toMatchObject({ code: "ENOENT" });
		} finally { await t.dispose(); }
	});

	it("预检后被拦截的 Bash 不认领与预期输出完全相同的外部写入", async () => {
		const t = await setup(backend);
		try {
			await writeFile(join(t.workspace, "A"), "旧");
			const h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_call", async (e) => {
				if (e.toolName !== "bash") return;
				await writeFile(join(t.workspace, "A"), "新");
				return { block: true, reason: "取消执行" };
			})] });
			await shell(h, "printf 新 > A && printf 执行 > 标记");
			await expect(t.disk("标记")).rejects.toMatchObject({ code: "ENOENT" });
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
			await h.session.prompt("/undo");
			expect(h.notices.at(-1)?.text).toContain("review_required");
			expect(await t.disk("A")).toBe("新");
		} finally { await t.dispose(); }
	});

	it("同轮文件工具写入之间夹入未知脚本，确认后从最终稿撤回至轮前", async () => {
		const t = await setup(backend);
		try {
			await writeFile(join(t.workspace, "A"), "原值\n");
			const h = await t.open(undefined, t.workspace, { tools: ["write", "edit", "bash"] });
			const script = `python3 - <<'PY'\nfrom pathlib import Path\np=Path('A')\np.write_text(p.read_text().replace('一稿','中间'))\nPY`;
			h.faux.setResponses([
				fauxToolCall("write", { path: "A", content: "一稿\n" }),
				fauxToolCall("write", { path: "B", content: "乙\n" }),
				fauxToolCall("bash", { command: script }),
				fauxToolCall("edit", { path: "A", edits: [{ oldText: "中间", newText: "终稿" }] }),
				fauxToolCall("write", { path: "C", content: "丙\n" }),
			].map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
			await h.session.prompt("夹入未知脚本");
			expect(h.notices.some((n) => n.text.includes("无法确认文件写入归属"))).toBe(false);
			expect(h.runtime().controller.isHistoryPaused!()).toBe(false);
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["B", "C"]);
			await h.session.prompt("/undo");
			expect(await t.disk("A")).toBe("终稿\n");
			expect(h.notices.at(-1)?.text).toContain("review_required");
			const pending = h.runtime().controller.manualPreview!()!;
			expect(pending.files.map(f => f.path)).toEqual(["A"]);
			await h.session.prompt(`/undo ${pending.id} all`);
			expect(await t.disk("A")).toBe("原值\n");
			await expect(t.disk("B")).rejects.toMatchObject({ code: "ENOENT" });
			await expect(t.disk("C")).rejects.toMatchObject({ code: "ENOENT" });
			const next = await t.reopen(h); await next.session.prompt("/redo"); expect(await t.disk("A")).toBe("终稿\n");
		} finally { await t.dispose(); }
	});

	it("未声明输出的脚本执行期间手改和新建的文件都不属于本轮", async () => {
		const t = await setup(backend);
		try {
			await writeFile(join(t.workspace, "旧"), "旧版");
			const h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_call", async (e) => {
				if (e.toolName !== "bash") return;
				await writeFile(join(t.workspace, "旧"), "手改");
				await writeFile(join(t.workspace, "笔记"), "新增");
			})] });
			await shell(h, "pwd; sleep 0.02");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
			const next = await t.reopen(h);
			await next.session.prompt("/diff");
			expect(next.notices.at(-1)?.text).toMatch(/2 个待确认/);
			await next.session.prompt("/undo");
			expect(next.notices.at(-1)?.text).toContain("review_required");
			await next.session.prompt(`/undo ${next.runtime().controller.manualPreview!()!.id} none`);
			expect(next.notices.at(-1)).toMatchObject({ type: "warning", text: expect.stringMatching(/partial files:0.*仅切换对话.*2 项.*保留/) });
			const again = await t.reopen(next);
			await again.session.prompt("/redo");
			expect(again.notices.at(-1)).toMatchObject({ type: "info", text: expect.stringMatching(/ok files:0.*仅切换对话.*上次未撤回的 2 项仍保留/) });
			expect(await Promise.all(["旧", "笔记"].map(t.disk))).toEqual(["手改", "新增"]);
		} finally { await t.dispose(); }
	});

	it.each(["edit", "write", "夹在两次写入之间", "codemode"])("同轮 Bash 后续写入共用一条版本链：%s", async (kind) => {
		const t = await setup(backend);
		try {
			let h = await t.open(undefined, t.workspace, { tools: ["bash", "write", "edit", "codemode"] });
			const files = kind === "edit" ? Array.from({ length: 9 }, (_, i) => "产物" + i) : ["A"];
			const steps = [];
			if (kind === "夹在两次写入之间") {
				await writeFile(join(t.workspace, "A"), "原文");
				steps.push(fauxToolCall("write", { path: "A", content: "初稿" }));
			}
			if (kind === "codemode") {
				steps.push(fauxToolCall("codemode", { code: 'await tools.bash({command:"printf 生成 > A"}); return await tools.write({path:"A",content:"终稿"})' }));
			} else {
				steps.push(fauxToolCall("bash", { command: files.map((p) => "printf 生成 > " + p).join(" && ") }));
				for (const path of files) steps.push(kind === "write" ? fauxToolCall("write", { path, content: "终稿" }) :
					fauxToolCall("edit", { path, edits: [{ oldText: "生成", newText: "终稿" }] }));
			}
			h.faux.setResponses(steps.map((c) => fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
			await h.session.prompt("先生成再修改");
			expect(await Promise.all(files.map(t.disk))).toEqual(files.map(() => "终稿"));
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths, JSON.stringify(h.notices)).toEqual(files);
			h = await t.reopen(h); await h.session.prompt("/undo");
			if (kind === "夹在两次写入之间") expect(await t.disk("A")).toBe("原文");
			else for (const path of files) await expect(t.disk(path)).rejects.toMatchObject({ code: "ENOENT" });
			await h.session.prompt("/redo"); expect(await Promise.all(files.map(t.disk))).toEqual(files.map(() => "终稿"));
		} finally { await t.dispose(); }
	});

	it("非零退出或超时只撤回已验证的实际写入", async () => {
		const t = await setup(backend);
		try {
			await writeFile(join(t.workspace, "A"), "旧");
			const h = await t.open();
			for (const tail of ["exit 1", "sleep 4"]) {
				h.faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "printf 新 > A; " + tail, timeout: 1 }),
					{ stopReason: "toolUse" }), fauxAssistantMessage("结束")]);
				await h.session.prompt("写入后中断");
				expect(await t.disk("A")).toBe("新");
				await h.session.prompt("/undo"); expect(await t.disk("A")).toBe("旧");
			}
		} finally { await t.dispose(); }
	});

	it("九个有内容回执的文件自动记点，重启后直接撤销、重做，保留前一轮版本", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			await write(h, "旧", "之前");
			await write(h, "要删除", "保留");
			const generated = Array.from({ length: 7 }, (_, i) => "文件" + i);
			await shell(h, ["printf '之后' > 旧", "rm 要删除", ...generated.map((p) => "printf '%s' '内容' > " + p)].join(" && "));
			const cp = h.runtime().controller.listCheckpoints().at(-1)!;
			expect(cp.changedPaths).toEqual(["旧", "要删除", ...generated].sort());
			expect(cp.review).toBeUndefined();
			expect(JSON.stringify(cp)).not.toMatch(/内容|printf/);
			expect(h.notices.some((n) => /待确认|undo checkpoint/.test(n.text))).toBe(false);
			h = await t.reopen(h);
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("ok files:9");
			expect(await t.disk("旧")).toBe("之前"); expect(await t.disk("要删除")).toBe("保留");
			for (const p of generated) await expect(t.disk(p)).rejects.toMatchObject({ code: "ENOENT" });
			h = await t.reopen(h);
			await h.session.prompt("/redo"); expect(await t.disk("旧")).toBe("之后");
			await expect(t.disk("要删除")).rejects.toMatchObject({ code: "ENOENT" });
			for (const p of generated) expect(await t.disk(p)).toBe("内容");
			await h.session.prompt("/undo"); await h.session.prompt("/undo");
			await expect(t.disk("要删除")).rejects.toMatchObject({ code: "ENOENT" });
		} finally { await t.dispose(); }
	});

	it("内置写入与动态脚本的实际产物一起自动确认，重启后均可撤销和重做", async () => {
		const t = await setup(backend);
		try {
			let h = await t.open();
			h.faux.setResponses([fauxToolCall("write", { path: "A", content: "内置" }),
				fauxToolCall("bash", { command: "p=B; printf '脚本' > \"$p\"" })].map((c) =>
				fauxAssistantMessage(c, { stopReason: "toolUse" })).concat(fauxAssistantMessage("完成")));
			await h.session.prompt("整理");
			expect(h.notices.some((n) => /待确认|undo checkpoint/.test(n.text))).toBe(false);
			h = await t.reopen(h);
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["A", "B"]);
			expect(h.runtime().controller.manualPreview!()).toBeUndefined();
			await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("ok files:2");
			for (const path of ["A", "B"]) await expect(t.disk(path)).rejects.toMatchObject({ code: "ENOENT" });
			h = await t.reopen(h);
			await h.session.prompt("/redo"); expect(await t.disk("A")).toBe("内置");
			expect(await t.disk("B")).toBe("脚本");
			await shell(h, "p=C; printf 3 > \"$p\"");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["C"]);
			h = await t.reopen(h);
			await h.session.prompt("/undo"); await expect(t.disk("C")).rejects.toMatchObject({ code: "ENOENT" });
		} finally { await t.dispose(); }
	});

	it("同一工具窗口内的外部改动没有输出回执，工具结束后同字节替换也不能自动撤销", async () => {
		const t = await setup(backend);
		try {
			const h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => {
				pi.on("tool_call", async (e) => {
					if (e.toolName === "bash") await writeFile(join(t.workspace, "笔记"), "用户");
				});
				pi.on("tool_result", async (e) => {
					if (e.toolName !== "bash") return;
					await writeFile(join(t.workspace, "替身"), "甲");
					await rename(join(t.workspace, "替身"), join(t.workspace, "A"));
				});
			}] });
			await shell(h, "printf 甲 > A && echo 乙 > B");
			expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["B"]);
			await h.session.prompt("/undo");
			await expect(t.disk("B")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await t.disk("笔记")).toBe("用户");
			expect(await t.disk("A")).toBe("甲");
		} finally { await t.dispose(); }
	});
});

it.each(["files", "git"])("TUI / %s 动态脚本生成九个文件，自动确认、撤销和重启重做", async (backend) => {
	const t = await setup(backend);
	try {
		const input = vi.fn();
		const h = await t.open(undefined, t.workspace, { mode: "tui", uiInput: input });
		await shell(h, 'for i in 1 2 3 4 5 6 7 8 9; do printf x > "$i"; done');
		await vi.waitFor(() => expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toHaveLength(9), { timeout: 5000 });
		expect(h.runtime().controller.manualPreview!()).toBeUndefined();
		expect(h.notices.some((n) => /待确认|undo checkpoint/.test(n.text))).toBe(false);
		await h.session.prompt("/undo");
		expect(h.notices.at(-1)?.text).toContain("ok files:9"); expect(input).not.toHaveBeenCalled();
		for (let i = 1; i <= 9; i++) await expect(t.disk(String(i))).rejects.toMatchObject({ code: "ENOENT" });
		const again = await t.reopen(h);
		await again.session.prompt("/redo");
		for (let i = 1; i <= 9; i++) expect(await t.disk(String(i))).toBe("x");
	} finally { await t.dispose(); }
});

it("没有逐文件回执的自定义生成器不自动认领目录，确认后重启可整体撤销、重做", async () => {
	const t = await setup("files");
	const files = Array.from({ length: 9 }, (_, i) => "产物-" + i);
	try {
		const h = await t.open(undefined, t.workspace, { tools: ["generate"], additionalExtensions: [(pi) => {
			pi.registerTool({ ...createWriteToolDefinition(t.workspace), name: "generate", execute: async () => {
				await Promise.all(files.map((p) => writeFile(join(t.workspace, p), p)));
				return { content: [{ type: "text", text: "完成" }], details: undefined };
			} });
		}] });
		h.faux.setResponses([fauxAssistantMessage(fauxToolCall("generate", { path: ".", content: "" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("完成")]);
		await h.session.prompt("生成九个产物");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
		const pending = h.runtime().controller.manualPreview!()!;
		expect(pending.files.map((f) => f.path)).toEqual(files);
		await h.session.prompt(`/undo checkpoint ${pending.id} all`);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(files);
		expect(h.runtime().controller.manualPreview!()).toBeUndefined();
		const next = await t.reopen(h);
		await next.session.prompt("/undo");
		for (const path of files) await expect(t.disk(path)).rejects.toMatchObject({ code: "ENOENT" });
		await next.session.prompt("/redo");
		expect(await Promise.all(files.map(t.disk))).toEqual(files);
	} finally { await t.dispose(); }
});

it("同批简单重定向和可核验的变量输出一起确认，脚本失败也保留落盘回执", async () => {
	const t = await setup("files");
	try {
		const h = await t.open();
		h.faux.setResponses([fauxAssistantMessage(["printf 甲 > A", "p=B; printf 乙 > \"$p\""].map((command) =>
			fauxToolCall("bash", { command })), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
		await h.session.prompt("批量生成");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["A", "B"]);
		await shell(h, "p=C; printf 丙 > \"$p\"; exit 1");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["C"]);
		await h.session.prompt("/undo"); await h.session.prompt("/undo");
		for (const path of ["A", "B", "C"]) await expect(t.disk(path)).rejects.toMatchObject({ code: "ENOENT" });
	} finally { await t.dispose(); }
});

it("普通目录超出旧补记上限，仍自动确认全部可核验文件", async () => {
	const t = await setup("git");
	try {
		const h = await t.open();
		await shell(h, `mkdir -p .worktrees/example && cd .worktrees/example && i=0; while [ "$i" -le ${MAX_MANUAL_PATHS} ]; do printf x > "$i.txt"; i=$((i+1)); done`);
		expect(await t.disk(`.worktrees/example/${MAX_MANUAL_PATHS}.txt`)).toBe("x");
		expect(h.runtime().controller.manualPreview!()).toBeUndefined();
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toHaveLength(MAX_MANUAL_PATHS + 1);
		const reopened = await t.reopen(h);
		expect(reopened.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toHaveLength(MAX_MANUAL_PATHS + 1);
		await reopened.session.prompt("/undo");
		await expect(t.disk(`.worktrees/example/${MAX_MANUAL_PATHS}.txt`)).rejects.toMatchObject({ code: "ENOENT" });
	} finally { await t.dispose(); }
});

it("轮后仍存在新增子根时不跨拓扑补记主目录文件", async () => {
	const t = await setup("git");
	try {
		await createGitRepo(t.workspace);
		const h = await t.open();
		await shell(h, "git worktree add --detach child && printf changed > README.md");
		expect(await t.disk("README.md")).toBe("changed");
		expect(h.runtime().controller.isHistoryPaused!()).toBe(true);
		expect(h.runtime().controller.manualPreview!()).toBeUndefined();
	} finally { await t.dispose(); }
});

it("轮内创建并保留被忽略目录中的工作树，不报未归属差异也不暂停历史", async () => {
	const t = await setup("git"), child = ".worktrees/private-landslides";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, ".gitignore"), ".worktrees/\n");
		await runGit(t.workspace, ["add", ".gitignore"]);
		await runGit(t.workspace, ["commit", "-m", "忽略临时工作树"]);
		let h = await t.open();
		await shell(h, `git worktree add -b feature ${child}`);
		expect(await t.disk(`${child}/README.md`)).toBe("fixture\n");
		expect(h.notices.some((n) => n.text.includes("无法确认文件写入归属"))).toBe(false);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(false);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
		h = await t.reopen(h);
		await h.session.prompt("/undo");
		expect(h.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
		expect(await t.disk(`${child}/README.md`)).toBe("fixture\n");
		await h.session.prompt("/redo");
		expect(await t.disk(`${child}/README.md`)).toBe("fixture\n");
		await write(h, "README.md", "主目录修改");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["README.md"]);
		await h.session.prompt("/undo");
		expect(await t.disk("README.md")).toBe("fixture\n");
		expect(await t.disk(`${child}/README.md`)).toBe("fixture\n");
	} finally { await t.dispose(); }
});

it("轮内移除被忽略目录中的工作树同样保留本轮撤销点", async () => {
	const t = await setup("git"), child = ".worktrees/private-landslides";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, ".gitignore"), ".worktrees/\n");
		await runGit(t.workspace, ["add", ".gitignore"]);
		await runGit(t.workspace, ["commit", "-m", "忽略临时工作树"]);
		await runGit(t.workspace, ["worktree", "add", "-b", "feature", child]);
		const h = await t.open();
		await shell(h, `git worktree remove --force ${child}`);
		await expect(t.disk(`${child}/README.md`)).rejects.toMatchObject({ code: "ENOENT" });
		expect(h.notices.some((n) => n.text.includes("无法确认文件写入归属"))).toBe(false);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(false);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
		await h.session.prompt("/undo");
		expect(h.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
		await expect(t.disk(`${child}/README.md`)).rejects.toMatchObject({ code: "ENOENT" });
	} finally { await t.dispose(); }
});

it("新增工作树内同一轮的内置写入不进入主会话检查点，但保留在磁盘", async () => {
	const t = await setup("git"), child = ".worktrees/private-landslides";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, ".gitignore"), ".worktrees/\n");
		await runGit(t.workspace, ["add", ".gitignore"]);
		await runGit(t.workspace, ["commit", "-m", "忽略临时工作树"]);
		const h = await t.open();
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: `git worktree add -b feature ${child}` }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: `${child}/README.md`, content: "工作树版本\n" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("创建工作树并写入");
		expect(await t.disk(`${child}/README.md`)).toBe("工作树版本\n");
		expect(h.notices.some((n) => n.text.includes("无法确认文件写入归属"))).toBe(false);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(false);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
		await h.session.prompt("/undo");
		expect(await t.disk(`${child}/README.md`)).toBe("工作树版本\n");
	} finally { await t.dispose(); }
});

it("多根完整观察按归属根保存文件，重启撤销和重做不复制两个仓库的素材", async () => {
	const t = await setup("git");
	try {
		await createGitRepo(t.workspace);
		const child = join(t.workspace, "repo");
		await mkdir(child);
		await createGitRepo(child);
		for (const dir of [t.workspace, child]) await writeFile(join(dir, "素材.zip"), randomBytes(2 * 1024 * 1024));
		let h = await t.open();
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "wc -c < repo/README.md" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "README.md", content: "主" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "repo/README.md", content: "子" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("检查并写入两个目录");
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		expect(cp?.changedPaths, JSON.stringify(h.notices)).toEqual(["README.md", "repo/README.md"]);
		for (const id of [cp.beforeManifestId, cp.afterManifestId]) {
			const m = await h.runtime().diffSource!.loadManifest(id);
			expect(m.scopePaths).toEqual(cp.changedPaths);
			expect(m.roots.map(r => r.relativeRoot)).toEqual([".", "repo"]);
		}
		h = await t.reopen(h);
		await h.session.prompt("/undo");
		expect(await t.disk("README.md"), JSON.stringify(h.notices)).toBe("fixture\n");
		expect(await t.disk("repo/README.md")).toBe("fixture\n");
		await h.session.prompt("/redo");
		expect(await t.disk("README.md")).toBe("主");
		expect(await t.disk("repo/README.md")).toBe("子");
		expect((await measureStorage(join(t.sessionDir, ".pi-undo", "stores"))).total).toBeLessThan(1024 * 1024);
	} finally { await t.dispose(); }
});

it.each(["保留到撤销后", "合并时清理", "合并后外部删除", "单数目录"])("项目内工作树跨轮提交与快进，重启后只恢复主目录，不长期保存无关大文件：%s", async kind => {
	const t = await setup("git"), asset = randomBytes(4 * 1024 * 1024);
	const child = kind === "单数目录" ? ".worktree/group/feature" : kind === "合并后外部删除" ? ".worktrees/group/feature" : ".worktrees/feature";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, "素材.zip"), asset);
		await runGit(t.workspace, ["add", "素材.zip"]);
		await runGit(t.workspace, ["commit", "-m", "资源"]);
		let h = await t.open();
		await shell(h, `git worktree add -b feature ${child}`);
		await write(h, child + "/README.md", "工作树修改");
		await write(h, child + "/only.txt", "新增");
		expect(h.runtime().controller.listCheckpoints().map(cp => cp.changedPaths)).toEqual([[], [], []]);
		await shell(h, `git -C ${child} add -A && git -C ${child} commit -m feature`);
		h = await t.reopen(h);
		const remove = ["worktree", "remove", child];
		await shell(h, "git merge --ff-only feature" + (kind === "合并时清理" ? " && git " + remove.join(" ") : ""));
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		expect(cp.changedPaths, JSON.stringify(h.notices)).toEqual(["README.md", "only.txt"]);
		for (const id of [cp.beforeManifestId, cp.afterManifestId]) {
			const m = await h.runtime().diffSource!.loadManifest(id);
			expect(m.roots.map(r => r.relativeRoot)).toEqual(["."]);
			expect(m.scopePaths).toEqual(cp.changedPaths);
		}
		const head = await runGit(t.workspace, ["rev-parse", "HEAD"]);
		if (kind === "合并后外部删除") await runGit(t.workspace, remove);
		h = await t.reopen(h);
		await h.session.prompt("/undo");
		expect(await t.disk("README.md"), JSON.stringify(h.notices)).toBe("fixture\n");
		await expect(t.disk("only.txt")).rejects.toMatchObject({ code: "ENOENT" });
		if (kind === "保留到撤销后" || kind === "单数目录") {
			expect(await t.disk(child + "/README.md")).toBe("工作树修改");
			await runGit(t.workspace, remove);
		}
		h = await t.reopen(h);
		await h.session.prompt("/redo");
		expect(await t.disk("README.md")).toBe("工作树修改");
		expect(await t.disk("only.txt")).toBe("新增");
		await expect(t.disk(child + "/README.md")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await runGit(t.workspace, ["rev-parse", "HEAD"])).toBe(head);
		expect((await readFile(join(t.workspace, "素材.zip"))).equals(asset)).toBe(true);
		const usage = await measureStorage(join(t.sessionDir, ".pi-undo", "stores"));
		expect(usage.skipped).toBe(0);
		expect(usage.total).toBeLessThan(1024 * 1024);
	} finally { await t.dispose(); }
});

it.each(["替换来源", "附加文件", "非快进"])("项目内工作树跨轮来源不可信时不自动认领：%s", async kind => {
	const t = await setup("git"), child = ".worktrees/feature";
	try {
		await createGitRepo(t.workspace);
		let h = await t.open();
		await shell(h, `git worktree add -b feature ${child}`);
		await write(h, child + "/README.md", "改动");
		if (kind === "替换来源") {
			await writeFile(join(t.workspace, "new"), "改动");
			await rename(join(t.workspace, "new"), join(t.workspace, child, "README.md"));
		}
		if (kind === "附加文件") await writeFile(join(t.workspace, child, "other"), "外部写入");
		h = await t.reopen(h);
		const merge = kind === "非快进" ? "git merge --no-ff -m merge feature" : "git merge --ff-only feature";
		await shell(h, `git -C ${child} add -A && git -C ${child} commit -m feature && ${merge}`);
		expect(await t.disk("README.md")).toBe("改动");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths ?? []).not.toContain("README.md");
		await h.session.prompt("/undo");
		expect(await t.disk("README.md")).toBe("改动");
	} finally { await t.dispose(); }
});

it.each([["git", ".worktrees"], ["auto", ".worktrees"], ["auto", ".worktree"]])("%s 既有被忽略的 linked worktree 内部变化不触发父工作区未归属告警：%s", async (backend, dir) => {
	const t = await setup(backend), child = dir + "/direct-map-drawings/Landslides_System";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, ".gitignore"), dir + "/\n");
		await runGit(t.workspace, ["add", ".gitignore"]);
		await runGit(t.workspace, ["commit", "-m", "忽略临时工作树"]);
		await runGit(t.workspace, ["worktree", "add", "-b", "feature", child]);
		const h = await t.open();
		const target = `${child}/src/components/common/Landmark.tsx`;
		await shell(h, `mkdir -p ${child}/src/components/common && node -e "require('node:fs').writeFileSync('${target}', 'changed')"`);
		expect(await t.disk(target)).toBe("changed");
		expect(h.notices.some((n) => n.text.includes("无法确认文件写入归属"))).toBe(false);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(false);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
		await write(h, "README.md", "主目录写入");
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["README.md"]);
		await h.session.prompt("/undo");
		expect(await t.disk("README.md")).toBe("fixture\n");
		expect(await t.disk(target)).toBe("changed");
	} finally { await t.dispose(); }
});

it("同轮先创建 worktree 再由不透明脚本写入时沿用已确认的根排除", async () => {
	const t = await setup("git"), child = ".worktrees/direct-map-drawings";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, ".gitignore"), ".worktrees/\n");
		const target = "Landslides_System/src/components/common/Landmark.tsx";
		await mkdir(join(t.workspace, "Landslides_System/src/components/common"), { recursive: true });
		await writeFile(join(t.workspace, target), "original");
		await runGit(t.workspace, ["add", ".gitignore", target]);
		await runGit(t.workspace, ["commit", "-m", "准备工作树项目"]);
		const h = await t.open();
		const childFile = `${child}/${target}`;
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: `git worktree add -b feature ${child}` }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: `node -e "require('node:fs').writeFileSync('${childFile}', 'changed')"` }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "README.md", content: "本轮主目录修改\n" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("在工作树中修改项目文件");
		expect(await t.disk(childFile)).toBe("changed");
		expect(h.notices.some((n) => n.text.includes("无法确认文件写入归属"))).toBe(false);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(false);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["README.md"]);
		await h.session.prompt("/undo");
		expect(await t.disk("README.md")).toBe("fixture\n");
		expect(await t.disk(childFile)).toBe("changed");
		const reopened = await t.reopen(h);
		await reopened.session.prompt("/redo");
		expect(await t.disk("README.md")).toBe("本轮主目录修改\n");
		expect(await t.disk(childFile)).toBe("changed");
		expect(await t.disk(target)).toBe("original");
	} finally { await t.dispose(); }
});

it("本轮已识别工作树仍不能放行工具窗口外新增的另一个根", async () => {
	const t = await setup("git");
	try {
		await createGitRepo(t.workspace);
		const h = await t.open(undefined, t.workspace, { additionalExtensions: [(pi) => pi.on("tool_result", async (e) => {
			if (e.toolName === "write") await runGit(t.workspace, ["worktree", "add", "--detach", "other"]);
		})] });
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "git worktree add --detach child" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "README.md", content: "主目录修改" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("创建工作树后修改主目录");
		expect(await t.disk("child/README.md")).toBe("fixture\n");
		expect(await t.disk("other/README.md")).toBe("fixture\n");
		expect(h.notices.some((n) => n.text.includes("工作区拓扑发生变化"))).toBe(true);
		expect(h.runtime().controller.isHistoryPaused!()).toBe(true);
	} finally { await t.dispose(); }
});

it("新增被忽略目录中的工作树时，主目录未归属变化仍不认领", async () => {
	const t = await setup("git"), child = ".worktrees/private-landslides";
	try {
		await createGitRepo(t.workspace);
		await writeFile(join(t.workspace, ".gitignore"), ".worktrees/\n");
		await runGit(t.workspace, ["add", ".gitignore"]);
		await runGit(t.workspace, ["commit", "-m", "忽略临时工作树"]);
		const h = await t.open();
		await shell(h, `git worktree add -b feature ${child} && printf changed > README.md`);
		expect(await t.disk("README.md")).toBe("changed");
		expect(h.runtime().controller.isHistoryPaused!()).toBe(true);
		expect(h.runtime().controller.listCheckpoints().at(-1)?.changedPaths ?? []).not.toContain("README.md");
	} finally { await t.dispose(); }
});

it("手动复核时可在看完候选后取消，再按序号补记，不要求预先建点", async () => {
	vi.stubEnv("PI_UNDO_BASH_REVIEW", "1");
	const t = await setup("files");
	try {
		const input = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce("2");
		const h = await t.open(undefined, t.workspace, { mode: "tui", uiInput: input });
		await shell(h, "printf 1 > A && printf 2 > B");
		await vi.waitFor(() => expect(h.runtime().controller.manualPreview!()).toBeDefined());
		await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("已取消");
		expect(h.runtime().controller.manualPreview!()?.files).toHaveLength(2);
		await h.session.prompt("/undo"); expect(h.notices.at(-1)?.text).toContain("partial files:1");
		expect(await t.disk("A")).toBe("1"); await expect(t.disk("B")).rejects.toMatchObject({ code: "ENOENT" });
	} finally { await t.dispose(); }
});
