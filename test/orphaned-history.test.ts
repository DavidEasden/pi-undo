import { lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";

import { checksum } from "../src/encoding.ts";
import { maintainSessions } from "../src/global-history-dedup.ts";
import { createGitRepo, runGit } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, setUpRun } from "./pi-sdk.fixture.ts";

const fault = vi.hoisted(() => ({ restore: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return { ...fs, rename: async (source: string, target: string) => {
		await fs.rename(source, target);
		if (fault.restore && target.includes(".retired-")) await fs.mkdir(fault.restore);
	} };
});
afterEach(() => { fault.restore = ""; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function fixture(subdir = "", nested?: string) {
	const t = await createTempRoot(), source = nested ? join(t.workspace, nested, "group", "feature") : join(t.root, "side");
	// 沙箱与其他测试、真实窗口不共享全局 Git 维护锁。
	vi.stubEnv("TMPDIR", t.root);
	vi.stubEnv("PI_CODING_AGENT_DIR", t.agentDir);
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	const sessions = join(t.agentDir, "sessions"), dir = join(sessions, "--feature--", subdir);
	await createGitRepo(t.workspace);
	await runGit(t.workspace, ["worktree", "add", "-b", "feature", source]);
	await mkdir(dir, { recursive: true });
	const h = await createHarness({ workspace: source, agentDir: t.agentDir, tools: ["write"],
		sessionManager: SessionManager.create(source, dir) });
	try {
		setUpRun(h.faux, "new.txt", "临时文件", "完成");
		await h.session.prompt("工作树内写入");
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		expect(cp?.changedPaths).toEqual(["new.txt"]);
		const file = h.session.sessionFile!, root = join(dir, ".pi-undo");
		await closeHarness(h, dir);
		await runGit(t.workspace, ["worktree", "remove", "--force", source]);
		const stores = join(root, "stores"), names = await readdir(stores);
		expect(names).toHaveLength(1);
		const store = join(stores, names[0]!);
		const scan = (code?: string) => maintainSessions("orphaned-all", sessions, code !== undefined, () => true,
			undefined, 128, false, code);
		return { ...t, root, store, stores, file, source, sessions, scan, cp };
	} finally { await closeHarness(h, dir); }
}

function confirmation(report: string) {
	expect(report, report).toMatch(/--confirm [0-9a-f]{16}/);
	return report.match(/--confirm ([0-9a-f]{16})/)![1]!;
}

it("全局命令默认预演，确认后只删除子代理的失效库，保留会话、其他库和实际文件", async () => {
	const t = await fixture("child/run-1");
	const caller = join(t.sessions, "--caller--"), log = await readFile(t.file);
	const h = await createHarness({ ...t, tools: ["write"], sessionManager: SessionManager.create(t.workspace, caller) });
	try {
		setUpRun(h.faux, "main.txt", "保留", "完成");
		await h.session.prompt("主目录写入");
		const run = async (flags: string) => { await h.session.prompt("/undo-compact " + flags); return h.notices.at(-1)!.text; };
		for (const flags of ["--orphaned", "--orphaned --all --memory 128", "--orphaned --all --confirm",
			"--orphaned --all --dry-run --confirm 0000000000000000", "--all --confirm 0000000000000000", "--orphaned --all --optimize"]) {
			expect(await run(flags)).toContain("用法");
		}
		const report = await run("--orphaned --all"), code = confirmation(report);
		expect(report).toContain(t.source);
		expect(await run("--all --dry-run --orphaned")).toBe(report);
		expect(await run("--orphaned --all --confirm 0000000000000000")).toContain("确认码不匹配");
		expect((await lstat(t.store)).isDirectory()).toBe(true);
		expect(await run("--orphaned --all --confirm " + code)).toContain("已回收失效工作区 Git 库 1 个");
		await expect(lstat(t.store)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await readFile(t.file)).equals(log)).toBe(true);
		expect(await run("--orphaned --all")).not.toContain("--confirm");
		expect(await readFile(join(t.workspace, "main.txt"), "utf8")).toBe("保留");
		await h.session.prompt("/undo");
		await expect(lstat(join(t.workspace, "main.txt"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally { await closeHarness(h, caller); }
});

it("标准分叉的失效库预演后路径恢复、内容变化或关联日志引用均使确认失效", async () => {
	const t = await fixture("2026-09-18T13-23-12-784Z_12345678-1234-1234-1234-123456789abc/forks");
	const code = confirmation(await t.scan());
	await mkdir(t.source);
	await expect(t.scan(code)).rejects.toThrow("确认码不匹配");
	await rename(t.source, t.source + "-moved");
	await writeFile(join(t.store, ".DS_Store"), "变更");
	await expect(t.scan(code)).rejects.toThrow("确认码不匹配");
	const updated = confirmation(await t.scan());
	const copy = join(t.sessions, "--other--");
	await mkdir(copy);
	await writeFile(join(copy, "copy.jsonl"), await readFile(t.file));
	await expect(t.scan(updated)).rejects.toThrow("确认码不匹配");
	expect(await t.scan()).toContain("有跨会话");
	expect((await lstat(t.store)).isDirectory()).toBe(true);
});

it.each([".worktree", ".worktrees"])("%s 多级工作树的分组已清理时仍可核验，但保留已登记、祖先重定向及固定引用的库", async dir => {
	const t = await fixture("2026-09-18T13-23-12-784Z_12345678-1234-1234-1234-123456789abc/forks", dir);
	const local = join(t.workspace, dir), group = join(local, "group");
	await rm(group, { recursive: true, force: true });
	const code = confirmation(await t.scan());
	await symlink(t.workspace, group, "dir");
	await expect(t.scan(code)).rejects.toThrow("确认码不匹配");
	await rm(group);
	await runGit(t.workspace, ["worktree", "add", t.source, "feature"]);
	await rename(group, join(t.workspace, "moved"));
	await expect(t.scan(code)).rejects.toThrow("确认码不匹配");
	await rename(join(t.workspace, "moved"), group);
	await runGit(t.workspace, ["worktree", "remove", t.source]);
	await rm(local, { recursive: true, force: true });
	await mkdir(join(t.store, "pins"), { recursive: true });
	const pin = join(t.store, "pins", t.cp.beforeManifestId + ".json");
	await writeFile(pin, "引用");
	await expect(t.scan(code)).rejects.toThrow("确认码不匹配");
	await rm(pin);
	const updated = confirmation(await t.scan());
	expect(await t.scan(updated)).toContain("已回收失效工作区 Git 库 1 个");
	await expect(lstat(t.store)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await readFile(join(t.workspace, "README.md"), "utf8")).toBe("fixture\n");
});

it("隔离后工作区重新出现则还原原库，不留暂存目录", async () => {
	const t = await fixture(), code = confirmation(await t.scan()), names = await readdir(t.stores);
	fault.restore = t.source;
	expect(await t.scan(code)).toContain("已回收失效工作区 Git 库 0 个");
	expect(await readdir(t.stores)).toEqual(names);
	expect((await lstat(join(t.store, "manifests", t.cp.beforeManifestId + ".json"))).isFile()).toBe(true);
	expect(await readdir(t.source)).toEqual([]);
});

it("活动窗口、恢复记录、锁、固定引用、链接及无法归属的库不会获得确认码", async () => {
	const t = await fixture(), log = await readFile(t.file);
	const registry = join(t.agentDir, "pi-undo-workspaces-v1");
	const registration = join(registry, "sessions-" + "0".repeat(64) + ".json");
	const refused = async () => {
		expect(await t.scan()).not.toContain("--confirm");
		expect((await readFile(t.file)).equals(log)).toBe(true);
	};
	await writeFile(registration, JSON.stringify({ active: [{ store: checksum(t.root) }] }));
	await refused();
	await rm(registration);
	for (const path of [join(t.root, "recovery-backup", "record"), join(t.store, "pins", t.cp.beforeManifestId + ".json"),
		join(t.store, "transactions", "pending"), join(t.store, "index.lock")]) {
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(path, "保护");
		await refused();
		await rm(path);
	}
	await symlink(t.workspace, t.source, "dir");
	await refused();
	await rm(t.source);
	await symlink(t.file, join(t.store, "gc.json.link"));
	await refused();
	await rm(join(t.store, "gc.json.link"));
	confirmation(await t.scan());
	await rename(join(t.store, "manifests"), join(t.root, "保存清单"));
	await refused();
	expect((await lstat(t.store)).isDirectory()).toBe(true);
});
