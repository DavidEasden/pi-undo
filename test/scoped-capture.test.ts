import { randomBytes } from "node:crypto";
import { link, lstat, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createBashToolDefinition, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";

import { assertManifest, canonicalJson, checksum } from "../src/encoding.ts";
import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { assertCompatibleManifests } from "../src/restore-plan.ts";
import { moveTargets } from "../src/bash-outputs.ts";
import { toolPolicy } from "../src/tool-policy.ts";
import { closeHarness, createFreshHarness, createHarness, readValue, setUpRun, type SdkHarness } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const tools = ["write", "edit", "bash"];
const invoke = (tool: string, input: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(tool, input), { stopReason: "toolUse" });

async function snapshot(h: SdkHarness) {
	const cp = h.runtime().controller.listCheckpoints().at(-1)!;
	expect(cp, JSON.stringify(h.notices)).toBeDefined();
	const source = h.runtime().diffSource!;
	return { cp, before: await source.loadManifest(cp.beforeManifestId), after: await source.loadManifest(cp.afterManifestId) };
}

async function storedBytes(sessionDir: string, backend: string) {
	const root = join(sessionDir, ".pi-undo", backend === "git" ? "" : "files-v1", "stores");
	let bytes = 0;
	for (const file of await readdir(root, { recursive: true })) {
		const st = await lstat(join(root, file));
		if (st.isFile()) bytes += st.size;
	}
	return bytes;
}

it.for(["git", "files"])("%s 连续扩展写入范围，保留首个版本；重启撤销重做和清理都不保存无关大文件", async (backend) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness(undefined, { tools });
	let next: SdkHarness | undefined;
	const other = join(temp.workspace, "大型资源.zip"), created = join(temp.workspace, "new.txt");
	const bytes = randomBytes(4 * 1024 * 1024);
	try {
		await writeFile(other, bytes);
		h.faux.setResponses([
			invoke("edit", { path: "value.txt", edits: [{ oldText: "before", newText: "中间" }] }),
			invoke("write", { path: "new.txt", content: "新增" }),
			invoke("write", { path: "value.txt", content: "最终" }),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("修改多个文件");
		const { cp, before, after } = await snapshot(h);
		expect(cp.changedPaths).toEqual(["new.txt", "value.txt"]);
		expect(before.scopePaths).toEqual(cp.changedPaths);
		expect(after.scopePaths).toEqual(cp.changedPaths);
		expect(() => assertCompatibleManifests(before, after, new Set(["new.txt"]))).not.toThrow();
		expect(() => assertCompatibleManifests(before, after, new Set(["未捕获"]))).toThrow();
		const { manifestId, ...bad } = { ...before, scopePaths: ["未捕获"] };
		expect(() => assertManifest({ ...bad, manifestId: checksum(canonicalJson(bad)) })).toThrow();
		await h.session.prompt("/diff");
		await h.session.prompt("/undo-compact --gc");
		expect(h.notices.at(-1)?.text).toContain("已清理");
		const original = h.session.sessionFile!;
		await closeHarness(h, temp.sessionDir);
		next = await createHarness({ workspace: temp.workspace, agentDir: temp.agentDir, tools, sessionManager: SessionManager.open(original) });
		await next.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
		await expect(lstat(created)).rejects.toMatchObject({ code: "ENOENT" });
		await next.session.prompt("/redo");
		expect(await readValue(temp.workspace)).toBe("最终");
		expect(await readFile(created, "utf8")).toBe("新增");
		expect((await readFile(other)).equals(bytes)).toBe(true);
		expect(await storedBytes(temp.sessionDir, backend)).toBeLessThan(bytes.length / 4);
	} finally {
		if (next) await closeHarness(next, temp.sessionDir);
		await closeHarness(h, temp.sessionDir);
	}
});

it.for(["git", "files"])("%s 只发布整轮净变更，不保留改回原样的文件和扩展范围时的中间版本", async backend => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness(undefined, { tools });
	const asset = join(temp.workspace, "资源.txt");
	const original = "首行原文\n" + randomBytes(1024 * 1024).toString("base64");
	const replace = (oldText: string, newText: string) => invoke("edit", { path: "资源.txt", edits: [{ oldText, newText }] });
	try {
		await writeFile(asset, original);
		h.faux.setResponses([
			replace("首行原文", "暂时替换"),
			invoke("write", { path: "value.txt", content: "最终" }),
			replace("暂时替换", "首行原文"),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("临时改动资源，只保留文本修改");
		const { cp, before, after } = await snapshot(h);
		expect(cp.changedPaths).toEqual(["value.txt"]);
		expect(before.scopePaths).toEqual(cp.changedPaths);
		expect(after.scopePaths).toEqual(cp.changedPaths);
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
		await h.session.prompt("/redo");
		expect(await readValue(temp.workspace)).toBe("最终");
		expect(await readFile(asset, "utf8")).toBe(original);
		// 连未被最终清单引用的中间对象也不应进入正式库。
		expect(await storedBytes(temp.sessionDir, backend)).toBeLessThan(256 * 1024);
	} finally { await closeHarness(h, temp.sessionDir); }
});

it.for(["git", "files"])("%s 同内容写入和失败的编辑只保存空范围，不备份候选文件", async backend => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness(undefined, { tools });
	try {
		await writeFile(join(temp.workspace, "资源.txt"), randomBytes(1024 * 1024).toString("base64"));
		for (const tool of [
			invoke("write", { path: "value.txt", content: "before\n" }),
			invoke("edit", { path: "资源.txt", edits: [{ oldText: "肯定不存在", newText: "替换" }] }),
		]) {
			h.faux.setResponses([tool, fauxAssistantMessage("完成")]);
			await h.session.prompt("无净变化");
			const { cp, before, after } = await snapshot(h);
			expect(cp.changedPaths).toEqual([]);
			expect(before.coverage).toBe("paths:" + checksum("[]"));
			expect(after.manifestId).toBe(before.manifestId);
		}
		expect(h.runtime().controller.listCheckpoints()).toHaveLength(2);
		expect(await storedBytes(temp.sessionDir, backend)).toBeLessThan(256 * 1024);
	} finally { await closeHarness(h, temp.sessionDir); }
});

it.for(["对话", "旧完整快照"])("Git 树导航到%s只捕获跨越的文件，不打包无关资源", async kind => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	const { temp, harness: h } = await createFreshHarness(undefined, { tools });
	try {
		if (kind === "旧完整快照") {
			vi.stubEnv("PI_UNDO_FULL_CAPTURE", "1");
			setUpRun(h.faux, "value.txt", "修改", "完成");
		} else h.faux.setResponses([fauxAssistantMessage("完成")]);
		await h.session.prompt("创建目标");
		const { cp, before } = await snapshot(h);
		if (kind === "旧完整快照") expect(before.coverage).toBe("complete");
		vi.stubEnv("PI_UNDO_FULL_CAPTURE", undefined);
		const asset = join(temp.workspace, "无关.zip"), bytes = randomBytes(1024 * 1024);
		await writeFile(asset, bytes);
		expect((await h.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(false);
		expect(h.runtime().controller.history().locked).toBe(false);
		expect(await readValue(temp.workspace)).toBe("before\n");
		expect((await readFile(asset)).equals(bytes)).toBe(true);
		expect(await storedBytes(temp.sessionDir, "git")).toBeLessThan(256 * 1024);
	} finally { await closeHarness(h, temp.sessionDir); }
});

it.for(["git", "files"])("%s 只采集可核验 Bash 目标，删除可恢复；动态脚本执行前升级为完整范围", async (backend) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness(undefined, { tools });
	try {
		await writeFile(join(temp.workspace, "large.bin"), randomBytes(2 * 1024 * 1024));
		h.faux.setResponses([invoke("bash", { command: "rm value.txt" }), fauxAssistantMessage("完成")]);
		await h.session.prompt("删除");
		const first = await snapshot(h);
		expect(first.cp.changedPaths).toEqual(["value.txt"]);
		expect(first.before.scopePaths).toEqual(["value.txt"]);
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
		expect(await storedBytes(temp.sessionDir, backend)).toBeLessThan(1024 * 1024);
		h.faux.setResponses([invoke("write", { path: "value.txt", content: "修改" }),
			invoke("bash", { command: "test -f value.txt && wc -c < value.txt" }), fauxAssistantMessage("完成")]);
		await h.session.prompt("修改后执行未知命令");
		const second = await snapshot(h);
		expect(second.cp.changedPaths).toEqual(["value.txt"]);
		expect(second.before.scopePaths).toEqual(second.cp.changedPaths);
		expect(second.after.scopePaths).toEqual(second.cp.changedPaths);
		expect(await storedBytes(temp.sessionDir, backend)).toBeLessThan(1024 * 1024);
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
	} finally { await closeHarness(h, temp.sessionDir); }
});

it.each(["git", "files"].flatMap(backend => ["0", "1"].map(full => ({ backend, full }))))(
	"$backend 完整观察后按归属保留压缩文件，重启可撤销重做；强制完整捕获=$full", async ({ backend, full }) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", full);
	const { temp, harness: h } = await createFreshHarness(undefined, { tools });
	let next: SdkHarness | undefined;
	const other = join(temp.workspace, "无关.pkg"), target = join(temp.workspace, "修改.ZIP");
	const asset = randomBytes(16 * 1024 * 1024), original = randomBytes(256 * 1024);
	try {
		await writeFile(other, asset);
		await writeFile(target, original);
		h.faux.setResponses([
			invoke("bash", { command: "test -f value.txt && wc -c < value.txt" }),
			invoke("write", { path: "修改.ZIP", content: "新版本" }), fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("运行脚本，再替换压缩文件");
		const { cp, before, after } = await snapshot(h);
		expect(cp.changedPaths).toEqual(["修改.ZIP"]);
		const size = await storedBytes(temp.sessionDir, backend);
		if (full === "1") {
			expect(before.coverage).toBe("complete");
			expect(size).toBeGreaterThan(asset.length);
		} else {
			expect(before.scopePaths).toEqual(cp.changedPaths);
			expect(after.scopePaths).toEqual(cp.changedPaths);
			expect(size).toBeLessThan(1024 * 1024);
		}
		const file = h.session.sessionFile!;
		await closeHarness(h, temp.sessionDir);
		next = await createHarness({ workspace: temp.workspace, agentDir: temp.agentDir, tools, sessionManager: SessionManager.open(file) });
		await next.session.prompt("/undo");
		expect((await readFile(target)).equals(original)).toBe(true);
		await next.session.prompt("/redo");
		expect(await readFile(target, "utf8")).toBe("新版本");
		expect((await readFile(other)).equals(asset)).toBe(true);
		if (full === "0") expect(await storedBytes(temp.sessionDir, backend)).toBeLessThan(1024 * 1024);
	} finally {
		if (next) await closeHarness(next, temp.sessionDir);
		await closeHarness(h, temp.sessionDir);
	}
});

it.for(["git", "files"])("%s 字面量重命名保留源和目标旧版本，不捕获无关内容", async (backend) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness(undefined, { tools });
	try {
		const dest = join(temp.workspace, "已有文件");
		await writeFile(dest, "目标旧值");
		await writeFile(join(temp.workspace, "大型数据"), randomBytes(2 * 1024 * 1024));
		h.faux.setResponses([invoke("bash", { command: "mv ./value.txt '已有文件'" }), fauxAssistantMessage("完成")]);
		await h.session.prompt("重命名");
		const { before, after } = await snapshot(h);
		expect(before.scopePaths).toEqual(["value.txt", "已有文件"]);
		expect(after.scopePaths).toEqual(before.scopePaths);
		const manual = h.runtime().controller.manualPreview?.();
		if (manual) await h.session.prompt("/undo checkpoint " + manual.id + " all");
		expect((await snapshot(h)).cp.changedPaths).toEqual(before.scopePaths);
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
		expect(await readFile(dest, "utf8")).toBe("目标旧值");
		await h.session.prompt("/redo");
		await expect(readValue(temp.workspace)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(dest, "utf8")).toBe("before\n");
		expect(await storedBytes(temp.sessionDir, backend)).toBeLessThan(1024 * 1024);
	} finally { await closeHarness(h, temp.sessionDir); }
});

it("未接管的 Shell、拼接命令和动态重命名不能仅凭原始参数缩小范围", async () => {
	const registry: Parameters<typeof toolPolicy>[0] = [{ ...createBashToolDefinition(process.cwd()), exposure: "direct",
		sourceInfo: { source: "builtin", path: "builtin:bash", scope: "temporary", origin: "top-level" } }];
	const input = { command: "echo ok > out" };
	const batch = [{ name: "bash", id: "c", arguments: input }];
	const event = { type: "tool_call", toolCallId: "c", toolName: "bash", input } as const;
	expect((await toolPolicy(registry, event, batch, false)).scope).not.toMatchObject({ captureTargets: ["out"] });
	expect((await toolPolicy(registry, event, batch, true)).scope).toMatchObject({ captureTargets: ["out"] });
	for (const command of ['mv "$src" b', "mv -f a b", "mv a b && touch c", "mv a b; rm c"]) {
		expect(moveTargets(command)).toBeUndefined();
	}
});

it("硬链接和忽略规则先完整观察再按范围发布；强制完整捕获的旧历史仍可撤回", async () => {
	const observe = vi.spyOn(FilesystemSnapshotStore.prototype, "observe");
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "files");
	const { temp, harness: h } = await createFreshHarness(undefined, { tools });
	try {
		await link(join(temp.workspace, "value.txt"), join(temp.workspace, "alias"));
		h.faux.setResponses([invoke("bash", { command: "printf x > alias" }), fauxAssistantMessage("完成")]);
		await h.session.prompt("写硬链接");
		expect(observe.mock.calls[0]?.slice(1, 2)).toEqual([undefined]);
		expect((await snapshot(h)).cp.changedPaths).toEqual([]);
		observe.mockClear();
		setUpRun(h.faux, ".gitignore", "*.log", "完成");
		await h.session.prompt("改忽略规则");
		expect(observe.mock.calls[0]?.slice(1, 2)).toEqual([undefined]);
		expect((await snapshot(h)).before.scopePaths).toEqual([".gitignore"]);
		vi.stubEnv("PI_UNDO_FULL_CAPTURE", "1");
		setUpRun(h.faux, "small", "旧", "完成");
		await h.session.prompt("完整捕获");
		expect((await snapshot(h)).before.coverage).toBe("complete");
		vi.stubEnv("PI_UNDO_FULL_CAPTURE", undefined);
		setUpRun(h.faux, "small", "新", "完成");
		await h.session.prompt("局部捕获");
		expect((await snapshot(h)).before.scopePaths).toEqual(["small"]);
		await h.session.prompt("/undo");
		expect(await readFile(join(temp.workspace, "small"), "utf8")).toBe("旧");
		await h.session.prompt("/undo");
		await expect(lstat(join(temp.workspace, "small"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally { await closeHarness(h, temp.sessionDir); }
});

it.for(["git", "files"])("%s 跨多轮树导航按各路径最后版本合成，不覆盖范围外文件", async (backend) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness();
	try {
		const unrelated = join(temp.workspace, "unrelated"), second = join(temp.workspace, "second");
		for (const [name, value] of [["value.txt", "第一轮"], ["second", "第二轮"], ["value.txt", "第三轮"]] as const) {
			setUpRun(h.faux, name, value, "完成");
			await h.session.prompt("修改 " + name);
		}
		const [first, , last] = h.runtime().controller.listCheckpoints();
		await writeFile(unrelated, "其他窗口");
		expect((await h.session.navigateTree(first!.userEntryId, { summarize: false })).cancelled).toBe(false);
		expect(await readValue(temp.workspace)).toBe("before\n");
		await expect(lstat(second)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await h.session.navigateTree(last!.endLeafId, { summarize: false })).cancelled).toBe(false);
		expect(await readValue(temp.workspace)).toBe("第三轮");
		expect(await readFile(second, "utf8")).toBe("第二轮");
		expect(await readFile(unrelated, "utf8")).toBe("其他窗口");
	} finally { await closeHarness(h, temp.sessionDir); }
});
