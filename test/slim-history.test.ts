import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, chmod, lstat, mkdir, readFile, readdir, rename, statfs, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";

import { migrateHistories, type Request } from "../scripts/migrate-file-history.ts";
import { logicalPath, SWITCH_MARKER } from "../src/platform-fs.ts";
import { WorkspaceLock } from "../src/workspace-lock.ts";
import { AfterManifestIndex } from "../src/after-manifest-index.ts";
import { prepareCheckpointDiff } from "../src/diff-view.ts";
import { canonicalJson, checksum, topologyFingerprint } from "../src/encoding.ts";
import { loosePath, MiB } from "../src/git-object-analysis.ts";
import { isolatedGit } from "../src/git-repack.ts";
import { maintainSessions } from "../src/global-history-dedup.ts";
import { JournalStore } from "../src/journal.ts";
import { gitHelper } from "../src/native-git-delta.ts";
import { managedSlot, shareObjects } from "../src/object-pool.ts";
import { volumeCapabilities } from "../src/volume-capabilities.ts";
import { projectTree, treeObjectClosure } from "../src/path-snapshot.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SlimReferences } from "../src/slim-references.ts";
import { SlimRoot } from "../src/slim-root.ts";
import { measureStorage } from "../src/storage-maintenance.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { createGitRepo, privateGit } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, readValue } from "./pi-sdk.fixture.ts";

const faults = vi.hoisted(() => ({ switchTarget: "", stopAtLink: 0, afterLast: false, stopAtIndex: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return { ...fs, rename: async (src: string, dest: string) => {
		const path = logicalPath(dest);
		if (faults.stopAtLink && path.includes("/manifests/") && (await fs.lstat(dest).catch(() => undefined)) &&
			!--faults.stopAtLink && !faults.afterLast) throw new Error("模拟切换清单时中断");
		await fs.rename(src, dest);
		if (faults.switchTarget === dest) {
			faults.switchTarget = "";
			throw new Error("模拟目录切换中断");
		}
		if (faults.stopAtIndex && path.endsWith(".idx") && path.includes("/pi-undo-slim-")) {
			faults.stopAtIndex = false;
			throw new Error("模拟移出包索引后中断");
		}
		if (faults.afterLast && path.includes("/manifests/") && !faults.stopAtLink) {
			faults.afterLast = false;
			throw new Error("模拟切换完成后中断");
		}
	} };
});

afterEach(() => { faults.switchTarget = ""; faults.stopAtLink = 0; faults.afterLast = false; faults.stopAtIndex = false; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("分批核验的树闭包与历史清单逐字节兼容，不计入额外字段", () => {
	const treeId = "a".repeat(40);
	const entries = Array.from({ length: 2049 }, (_, i) => ({
		relativePath: "子目录/换行\n\"-" + i, size: i, objectId: "b".repeat(40), mode: 0o100644,
	}));
	for (const length of [0, 1, 512, 513, 2049]) {
		const slice = entries.slice(0, length);
		expect(treeObjectClosure(treeId, slice.map(e => ({ ...e, extra: true }))))
			.toBe(checksum(canonicalJson({ treeId, entries: slice })));
	}
});

async function legacy(child: boolean | string = false, multi = false, inactive = false) {
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", "1");
	const { workspace, agentDir } = await createTempRoot();
	const sessions = join(agentDir, "sessions");
	const dir = join(sessions, "--project--", typeof child === "string" ? child : child ? "parent/child/run-0" : "");
	await mkdir(dir, { recursive: true });
	const extra = join(workspace, "素材.zip"), bytes = randomBytes(MiB);
	await writeFile(extra, bytes);
	await writeFile(join(workspace, "value.txt"), "before\n");
	if (inactive) {
		await createGitRepo(workspace);
		await mkdir(join(workspace, ".worktrees/missing"), { recursive: true });
		await writeFile(join(workspace, ".worktrees/missing/.git"), "gitdir: /nonexistent/.git/worktrees/missing\n");
	}
	if (multi) {
		await createGitRepo(workspace);
		const repo = join(workspace, "lib/repo");
		await createGitRepo(repo);
		await writeFile(join(repo, "素材.zip"), randomBytes(MiB));
		await writeFile(join(repo, "value.txt"), "子目录\n");
	}
	const open = (file?: string) => createHarness({ workspace, agentDir, tools: ["write", "bash"],
		sessionManager: file ? SessionManager.open(file) : SessionManager.create(workspace, dir) });
	const h = await open();
	try {
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "test -f value.txt && wc -c < value.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "value.txt", content: "修改" }), { stopReason: "toolUse" }),
			...(multi ? [fauxAssistantMessage(fauxToolCall("write", { path: "lib/repo/value.txt", content: "子修改" }), { stopReason: "toolUse" })] : []),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("执行命令并修改");
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		expect(cp?.changedPaths, JSON.stringify(h.notices)).toEqual(multi ? ["lib/repo/value.txt", "value.txt"] : ["value.txt"]);
		const file = h.session.sessionFile!;
		await closeHarness(h, dir);
		vi.stubEnv("PI_UNDO_FULL_CAPTURE", "0");
		const root = join(dir, ".pi-undo"), stores = join(root, "stores");
		const base = join(stores, (await readdir(stores))[0]!);
		const roots = join(base, "roots"), git = join(roots, (await readdir(roots))[0]!, "git");
		const store = new SnapshotStore({ storeRoot: root });
		expect((await store.loadManifest(cp.beforeManifestId)).coverage).toBe("complete");
		const files = await store.listTree(cp.beforeManifestId, ".");
		const id = files.find(e => e.relativePath === "素材.zip")!.blobId!;
		const objects = join(git, "objects");
		const slim = (execute: boolean) => maintainSessions("slim-all", sessions, execute, () => true, undefined, 128, true);
		const pack = async (ids: string[]) => {
			const hash = execFileSync("git", [...privateGit(git), "-c", "pack.writeReverseIndex=true",
				"pack-objects", "-q", join(objects, "pack", "pack")], { input: ids.join("\n") + "\n", encoding: "utf8" }).trim();
			for (const oid of ids) await unlink(loosePath(objects, oid));
			return hash;
		};
		return { cp, root, base, file, dir, open, store, workspace, extra, bytes, id, objects, slim, pack, files, git, sessions };
	} catch (e) { await closeHarness(h, dir); throw e; }
}

async function migrate(t: Awaited<ReturnType<typeof legacy>>, action: Request["action"], confirm?: string, store?: string, lossless = false) {
	// 隔离离线换库的全局维护锁，不与并行测试或真实窗口竞争。
	vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", dirname(t.sessions));
	const [result] = await migrateHistories(t.sessions, [{ action, project: relative(t.sessions, t.dir), confirm, store, lossless }]);
	if ("error" in result!) throw new Error(result.error);
	return result;
}

async function compactCaller(t: { sessions: string; workspace: string }) {
	const agentDir = dirname(t.sessions), workspace = join(dirname(t.workspace), "caller");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("TMPDIR", agentDir);
	await mkdir(workspace);
	const dir = join(t.sessions, "--caller--");
	const h = await createHarness({ workspace, agentDir, sessionManager: SessionManager.create(workspace, dir) });
	return {
		async run(args = "") {
			const count = h.notices.length;
			await h.session.prompt(("/undo-compact " + args).trim());
			expect(h.notices.length).toBeGreaterThan(count);
			return h.notices.at(-1)!.text;
		},
		close: () => closeHarness(h, dir),
	};
}

it.for([0, 1, 2, 3, 4, 5, 6, 7])("换库中断：发布及反向切换的每个边界都能离线回滚 %i", async point => {
	const t = await legacy(), id = basename(t.base);
	const { code } = await migrate(t, "preview", undefined, id);
	const marker = join(t.root, SWITCH_MARKER), stage = join(t.root, ".file-history-" + code);
	const manifest = join(t.base, "manifests", t.cp.beforeManifestId + ".json");
	const original = await readFile(manifest), log = await readFile(t.file);
	if (point >= 4) await migrate(t, "apply", code, id);
	faults.switchTarget = [marker, join(stage, "switching"), t.base, join(stage, "stores", id)][point % 4]!;
	await expect(migrate(t, point < 4 ? "apply" : "rollback", code, id)).rejects.toThrow("模拟目录切换中断");
	await expect(new WorkspaceLock().withLock("snapshot-store:" + dirname(t.base), async () => true)).rejects.toThrow("禁止新写入");
	await expect(migrate(t, "rollback", "0".repeat(24), id)).rejects.toThrow("不符");
	await expect(migrate(t, "rollback", code, "0".repeat(64))).rejects.toThrow("不符");
	if (point === 1) {
		const extra = join(stage, "switching", ".DS_Store");
		await writeFile(extra, "{}", { flag: "wx" });
		await expect(migrate(t, "rollback", code, id)).rejects.toThrow("现场与回执不符");
		await expect(lstat(t.base)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(extra, "utf8")).toBe("{}");
		await unlink(extra);
	}
	await migrate(t, "rollback", code, id);
	expect(await readFile(manifest)).toEqual(original);
	expect(await readFile(t.file)).toEqual(log);
	await expect(lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
	await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" });
});

it("统一压缩：跨项目预演、确认码失效、迁移子会话，旧 ID 可重启撤销和重做", async () => {
	const t = await legacy(true), log = await readFile(t.file), caller = await compactCaller(t);
	const manifest = join(t.base, "manifests", t.cp.beforeManifestId + ".json");
	const before = await readFile(manifest);
	try {
		for (const args of ["--confirm", "--confirm 1234", "--confirm " + "0".repeat(16), "--confirm " + "0".repeat(24) + " --dry-run",
			"--confirm " + "0".repeat(24) + " --gc", "--confirm " + "0".repeat(24) + " --confirm", "--usage --confirm", "--apply"]) {
			expect(await caller.run(args)).toContain("用法");
		}
		const active = await t.open(t.file);
		try {
			expect(await caller.run()).not.toContain("--confirm");
		} finally { await closeHarness(active, t.dir); }
		const preview = await caller.run();
		expect(preview, preview).toContain("逐文件迁移 1 库");
		expect(preview).toContain("操作日志 1 份");
		expect(preview).toContain("parent/child/run-0");
		expect(preview).toMatch(/\/undo-compact --confirm [a-f0-9]{24}$/);
		expect(await caller.run("--dry-run")).toBe(preview);
		expect(await readFile(manifest)).toEqual(before);
		expect((await readdir(t.root)).some(n => n.startsWith(".file-history-"))).toBe(false);
		await utimes(manifest, 1, 1);
		const stale = await caller.run(preview.match(/--confirm .+$/)![0]);
		expect(stale, stale).toContain("确认码不匹配");
		expect(await readFile(manifest)).toEqual(before);
		const report = await caller.run(stale.match(/--confirm .+$/)![0]);
		expect(report, report).toContain("已完成 1/1 库");
		expect(await readFile(t.file)).toEqual(log);
		expect((await readdir(t.root)).some(n => n.startsWith(".file-history-"))).toBe(false);
		const fresh = new SnapshotStore({ storeRoot: t.root });
		for (const id of [t.cp.beforeManifestId, t.cp.afterManifestId]) {
			const m = await fresh.loadManifest(id);
			expect(m.scopePaths).toEqual(["value.txt"]);
			expect(m.slimSourceId).toBe(id);
			await fresh.assertComplete(id);
			if (id === t.cp.afterManifestId) {
				const file = join(t.base, "manifests", m.manifestId + ".json");
				const log = JSON.parse(await readFile(file, "utf8"));
				expect(log).toMatchObject({ format: "pi-undo:operations-v1", steps: [{ kind: "replace", path: "value.txt" }] });
				expect(() => execFileSync("git", [...privateGit(t.git), "cat-file", "-e", log.steps[0].after.objectId], { stdio: "pipe" })).toThrow();
			}
		}
		expect(await caller.run()).not.toContain("--confirm");
	} finally { await caller.close(); }
	const h = await t.open(t.file);
	try {
		await h.session.prompt("/diff");
		expect(h.notices.at(-1)?.text).toContain("value.txt");
		await h.session.prompt("/undo");
		expect(await readValue(t.workspace)).toBe("before\n");
		await h.session.prompt("/redo");
		expect(await readValue(t.workspace)).toBe("修改");
		expect(await readFile(t.extra)).toEqual(t.bytes);
	} finally { await closeHarness(h, t.dir); }
});

it("统一压缩：旧逐文件版本的连续修改跨轮共享基线，不再保存中间正文", async () => {
	// 不创建单独固定快照的恢复缓存，模拟没有额外引用的旧版本表。
	const prep = vi.spyOn(RestoreEngine.prototype, "prepareDurableRestore").mockResolvedValue(undefined);
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", "0");
	const { workspace, agentDir } = await createTempRoot();
	const sessions = join(agentDir, "sessions"), dir = join(sessions, "--project--");
	await mkdir(dir, { recursive: true });
	// 只发布两端的版本表，模拟旧版写入。避免超长 SDK 参数，使用较小的非重复文本。
	const persist = SnapshotStore.prototype.persistObservation;
	const old = vi.spyOn(SnapshotStore.prototype, "persistObservation").mockImplementation(function (this: SnapshotStore, m, paths) {
		return persist.call(this, m, paths);
	});
	const original = randomBytes(4096).toString("hex");
	await writeFile(join(workspace, "value.txt"), original);
	const h = await createHarness({ workspace, agentDir, tools: ["write"], sessionManager: SessionManager.create(workspace, dir) });
	const middle = original + "追加", last = middle + "第二次";
	try {
		for (const content of [middle, last]) {
			h.faux.setResponses([fauxAssistantMessage(fauxToolCall("write", { path: "value.txt", content }), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
			await h.session.prompt("写入");
		}
		const [a, b] = h.runtime().controller.listCheckpoints();
		expect(a!.afterManifestId).not.toBe(b!.beforeManifestId);
	} finally { await closeHarness(h, dir); old.mockRestore(); prep.mockRestore(); }
	const caller = await compactCaller({ workspace, sessions });
	try {
		const preview = await caller.run();
		expect(preview, preview).toContain("操作日志 3 份");
		expect(await caller.run(preview.match(/--confirm .+$/)![0])).toContain("已完成 1/1 库");
		expect(await caller.run()).not.toContain("--confirm");
	} finally { await caller.close(); }
	const stores = join(dir, ".pi-undo", "stores"), roots = join(stores, (await readdir(stores))[0]!, "roots");
	const git = join(roots, (await readdir(roots))[0]!, "git");
	const objects = execFileSync("git", [...privateGit(git), "cat-file", "--batch-all-objects", "--batch-check=%(objecttype)"], { encoding: "utf8" });
	expect(objects.split("\n").filter(t => t === "blob")).toHaveLength(1);
	const again = await createHarness({ workspace, agentDir, sessionManager: SessionManager.open(h.session.sessionFile!) });
	try {
		for (const [command, expected] of [["/undo", middle], ["/undo", original], ["/redo", middle], ["/redo", last]]) {
			await again.session.prompt(command!);
			expect(await readValue(workspace)).toBe(expected);
		}
	} finally { await closeHarness(again, dir); }
});

it("统一压缩：同库旧快照可迁移，已有操作、实体基线和新增正文原样保留", async () => {
	const t = await legacy(), h = await t.open(t.file);
	const write = async (path: string, content: string) => {
		h.faux.setResponses([fauxAssistantMessage(fauxToolCall("write", { path, content }), { stopReason: "toolUse" }), fauxAssistantMessage("完成")]);
		await h.session.prompt("写入");
		return h.runtime().controller.listCheckpoints().at(-1)!;
	};
	const logs = new Map<string, Buffer>();
	try {
		for (const cp of [await write("new.txt", "初始内容"), await write("new.txt", "初始内容追加")]) {
			const path = join(t.base, "manifests", cp.afterManifestId + ".json"), bytes = await readFile(path);
			expect(JSON.parse(bytes.toString()).format).toBe("pi-undo:operations-v1");
			logs.set(path, bytes);
		}
	} finally { await closeHarness(h, t.dir); }
	const caller = await compactCaller(t);
	try {
		const preview = await caller.run();
		expect(preview, preview).toContain("操作日志 1 份");
		expect(await caller.run(preview.match(/--confirm .+$/)![0])).toContain("已完成 1/1 库");
		for (const [path, bytes] of logs) expect(await readFile(path)).toEqual(bytes);
	} finally { await caller.close(); }
	const again = await t.open(t.file), path = join(t.workspace, "new.txt");
	try {
		await again.session.prompt("/undo-compact --gc");
		expect(again.notices.at(-1)?.text).toContain("已清理");
		await again.session.prompt("/undo"); expect(await readFile(path, "utf8")).toBe("初始内容");
		await again.session.prompt("/undo"); await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
		await again.session.prompt("/undo"); expect(await readValue(t.workspace)).toBe("before\n");
		for (let i = 0; i < 3; i++) await again.session.prompt("/redo");
		expect(await readFile(path, "utf8")).toBe("初始内容追加");
		expect(await readValue(t.workspace)).toBe("修改");
	} finally { await closeHarness(again, t.dir); }
});

it("统一压缩：交换后复核失败时保留原库与单库回执，可用离线工具回滚", async () => {
	const t = await legacy(), caller = await compactCaller(t);
	const manifest = join(t.base, "manifests", t.cp.beforeManifestId + ".json");
	const original = await readFile(manifest);
	try {
		const preview = await caller.run();
		const check = SlimReferences.prototype.checkLogs;
		const spy = vi.spyOn(SlimReferences.prototype, "checkLogs").mockImplementation(async function (this: SlimReferences) {
			await check.call(this);
			if (!(await readFile(manifest)).equals(original)) throw new Error("模拟切换后日志变化");
		});
		const report = await caller.run(preview.match(/--confirm .+$/)![0]);
		spy.mockRestore();
		expect(report, report).toContain("模拟切换后日志变化");
		const code = report.match(/[.]file-history-([a-f0-9]{24})/)![1]!;
		const stage = join(t.root, ".file-history-" + code);
		expect(JSON.parse(await readFile(join(stage, "receipt.json"), "utf8")).code).toBe(code);
		expect(await readFile(join(stage, relative(t.root, manifest)))).toEqual(original);
		expect(await caller.run()).not.toContain("--confirm");
		await migrate(t, "rollback", code, basename(t.base));
		expect(await readFile(manifest)).toEqual(original);
	} finally { await caller.close(); }
});

it("统一压缩：缺少检查点只可走无损打包，隔离库未收尾时不得继续", async ctx => {
	const t = await legacy();
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "0");
	if (process.platform === "darwin" && !await gitHelper(t.root)) return ctx.skip();
	await rename(t.file, t.file + ".backup");
	const orphan = execFileSync("git", [...privateGit(t.git), "hash-object", "-w", "--stdin"], {
		input: t.bytes.subarray(30), encoding: "utf8",
	}).trim();
	const list = () => execFileSync("git", [...privateGit(t.git), "cat-file", "--batch-all-objects", "--batch-check"], { encoding: "utf8" }).split("\n").sort();
	const objects = list(), caller = await compactCaller(t);
	try {
		const pending = join(t.root, ".file-history-" + "1".repeat(24));
		await mkdir(pending);
		const blocked = await caller.run();
		expect(blocked).toContain("隔离库");
		expect(blocked).not.toContain("--confirm");
		await rename(pending, join(t.root, "保留"));
		const preview = await caller.run();
		expect(preview, preview).toContain("无损重打包 1 库");
		expect(preview).toContain("逐文件迁移 0 库");
		expect((await lstat(loosePath(t.objects, orphan))).isFile()).toBe(true);
		const report = await caller.run(preview.match(/--confirm .+$/)![0]);
		expect(report, report).toContain("已完成 1/1 库");
		expect(list()).toEqual(objects);
		expect((await readdir(t.root)).some(n => n.startsWith(".file-history-"))).toBe(false);
	} finally { await caller.close(); }
});

it("无损重打包：无配对检查点也保留全部对象、非空索引和基线请求，支持回滚", async ctx => {
	const t = await legacy();
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "0");
	if (process.platform === "darwin" && !await gitHelper(t.root)) return ctx.skip();
	await rename(t.file, t.file + ".backup");
	const name = basename(t.base);
	const git = (...args: string[]) => execFileSync("git", [...privateGit(t.git), ...args], { encoding: "utf8" }).trim();
	const list = () => git("cat-file", "--batch-all-objects", "--batch-check").split("\n").sort();
	const orphan = execFileSync("git", [...privateGit(t.git), "hash-object", "-w", "--stdin"], {
		input: Buffer.concat([t.bytes, Buffer.from("独有版本")]), encoding: "utf8",
	}).trim();
	const before = list();
	const manifest = await t.store.loadManifest(t.cp.beforeManifestId);
	await expect(migrate(t, "preview", undefined, name)).rejects.toThrow("没有可核验的检查点");
	await expect(migrate(t, "preview", undefined, undefined, true)).rejects.toThrow("必须指定");
	const baseline = join(t.base, "transactions", "baseline-Test01");
	await mkdir(baseline, { recursive: true });
	const index = join(baseline, basename(dirname(t.git)) + ".index");
	execFileSync("git", [...privateGit(t.git), "read-tree", manifest.roots[0]!.treeId!], { env: { ...process.env, GIT_INDEX_FILE: index } });
	const request = join(baseline, "native-inspect-123-12345678-1234-1234-1234-123456789abc.json");
	const data = JSON.stringify({ schemaVersion: 1, workspaceRoot: t.workspace, paths: ["value.txt"] });
	await writeFile(request, data);
	const saved = await readFile(index);
	expect(saved.readUInt32BE(8)).toBeGreaterThan(0);
	const run = (action: Request["action"], code?: string) => migrate(t, action, code, name, true);
	await expect(run("preview")).rejects.toThrow("活动写入");
	const old = Math.floor(Date.now() / 1000) - 172800;
	await utimes(request, old, old);
	await appendFile(index, "x");
	await utimes(index, old, old);
	await expect(run("preview")).rejects.toThrow("抓取索引");
	await writeFile(index, saved);
	await utimes(index, old, old);
	await expect(migrate(t, "preview", undefined, name)).rejects.toThrow("未识别");
	const preview = await run("preview");
	expect(preview).toMatchObject({ checkpoints: 0, preserved: preview.manifests });
	expect(preview.packed!.allocatedAfter).toBeLessThan(preview.packed!.allocatedBefore);
	expect(preview.after).toBeLessThan(preview.before - MiB / 2);
	await run("apply", preview.code);
	expect(list()).toEqual(before);
	await run("rollback", preview.code);
	expect(await readFile(index)).toEqual(saved);
	expect((await lstat(loosePath(t.objects, orphan))).isFile()).toBe(true);
	const { code } = await run("preview");
	await run("apply", code);
	await run("finalize", code);
	expect(list()).toEqual(before);
	const fresh = new SnapshotStore({ storeRoot: t.root });
	expect(await fresh.loadManifest(t.cp.beforeManifestId)).toEqual(manifest);
	await fresh.assertComplete(t.cp.afterManifestId);
	expect(await readFile(index)).toEqual(saved);
	expect(await readFile(request, "utf8")).toBe(data);
	expect(execFileSync("git", [...privateGit(t.git), "cat-file", "blob", orphan], { maxBuffer: 2 * MiB })
		.equals(Buffer.concat([t.bytes, Buffer.from("独有版本")]))).toBe(true);
	expect((await readdir(t.root)).some(n => n.startsWith(".file-history-"))).toBe(false);
});

it.skipIf(process.platform === "darwin")("共享基线切换中断后可回滚，正式收尾才释放最后的池引用", async ctx => {
	const t = await legacy();
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "0");
	if ((await volumeCapabilities(t.sessions)).sharing !== "link") return ctx.skip();
	await shareObjects(t.sessions, new Map([[t.objects, new Set([t.id])]]));
	const blob = loosePath(t.objects, t.id);
	const slot = await managedSlot(blob, await lstat(blob, { bigint: true }));
	expect(slot).toBeDefined();
	// 强制三次改名的日志路径，在旧库移出、替换库尚未发布时中断。
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	const name = basename(t.base), run = (action: Request["action"], confirm?: string) => migrate(t, action, confirm, name);
	const preview = await run("preview");
	faults.switchTarget = join(t.root, ".file-history-" + preview.code, "switching");
	await expect(run("apply", preview.code)).rejects.toThrow("模拟目录切换中断");
	await run("rollback", preview.code);
	expect((await lstat(slot!)).nlink).toBe(2);
	await t.store.assertComplete(t.cp.beforeManifestId);
	const { code } = await run("preview");
	await run("apply", code);
	expect((await lstat(slot!)).nlink).toBe(2);
	await run("finalize", code);
	await expect(lstat(slot!)).rejects.toMatchObject({ code: "ENOENT" });
	await new SnapshotStore({ storeRoot: t.root }).assertComplete(t.cp.beforeManifestId);
});

it("无损重打包：物化索引绑定确认码，拒绝覆盖切换后的新写入", async ctx => {
	const t = await legacy();
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "0");
	if (process.platform === "darwin" && !await gitHelper(t.root)) return ctx.skip();
	const index = new AfterManifestIndex(t.root, t.store);
	const after = await t.store.loadManifest(t.cp.afterManifestId);
	await index.save(t.cp, after);
	await t.store.pin(after.manifestId, "保留完整历史");
	const log = await readFile(t.file);
	execFileSync("git", [...privateGit(t.git), "hash-object", "-w", "--stdin"], { input: t.bytes.subarray(40) });
	const name = basename(t.base);
	const run = (action: Request["action"], code?: string) => migrate(t, action, code, name, true);
	await expect(migrate(t, "preview", undefined, name)).rejects.toThrow("物化");
	const first = await run("preview");
	await index.save(t.cp, after);
	await expect(run("apply", first.code)).rejects.toThrow("确认码");
	const { code } = await run("preview");
	await run("apply", code);
	expect(await new AfterManifestIndex(t.root, new SnapshotStore({ storeRoot: t.root })).load(t.cp)).toBe(after.manifestId);
	expect(await readFile(t.file)).toEqual(log);
	await appendFile(join(t.base, "manifests", after.manifestId + ".json"), " ");
	for (const action of ["rollback", "finalize"] as const) await expect(run(action, code)).rejects.toThrow("改变了原始文件");
	expect(await readdir(t.root)).toContain(".file-history-" + code);
});

it("文件历史：独立验包、切换和回滚，旧 ID 可重启撤销、重做和树导航", async () => {
	const t = await legacy();
	const log = await readFile(t.file);
	const orphan = execFileSync("git", [...privateGit(t.git), "hash-object", "-w", "--stdin"],
		{ input: "既有孤立版本", encoding: "utf8" }).trim();
	const preview = await migrate(t, "preview");
	expect(preview.after).toBeLessThan(preview.before / 10);
	expect((await t.store.loadManifest(t.cp.beforeManifestId)).coverage).toBe("complete");
	await expect(migrate(t, "apply", "0".repeat(24))).rejects.toThrow("确认码");
	await migrate(t, "apply", preview.code);
	await migrate(t, "rollback", preview.code);
	expect((await t.store.loadManifest(t.cp.beforeManifestId)).coverage).toBe("complete");
	const { code } = await migrate(t, "preview");
	await migrate(t, "apply", code);
	await migrate(t, "finalize", code);
	expect(execFileSync("git", [...privateGit(t.git), "cat-file", "blob", orphan], { encoding: "utf8" })).toBe("既有孤立版本");
	expect(await readFile(t.file)).toEqual(log);
	expect((await readdir(t.root)).some(n => n.startsWith(".file-history-"))).toBe(false);
	const fresh = new SnapshotStore({ storeRoot: t.root });
	for (const id of [t.cp.beforeManifestId, t.cp.afterManifestId]) {
		const m = await fresh.loadManifest(id);
		expect(m.scopePaths).toEqual(["value.txt"]);
		expect(m.slimSourceId).toBe(id);
		await fresh.assertComplete(id);
	}
	const h = await t.open(t.file);
	try {
		expect((await (await prepareCheckpointDiff(fresh, t.cp)).loadAll())[0]!.diff).toBe("-1 before\n+1 修改");
		await h.session.prompt("/undo");
		expect(await readValue(t.workspace)).toBe("before\n");
		await h.session.prompt("/redo");
		expect(await readValue(t.workspace)).toBe("修改");
		expect((await h.session.navigateTree(t.cp.userEntryId, { summarize: false })).cancelled).toBe(false);
		expect(await readValue(t.workspace)).toBe("before\n");
		expect(await readFile(t.extra)).toEqual(t.bytes);
	} finally { await closeHarness(h, t.dir); }
});

it("文件历史：切换之前已撤销的检查点能在重启后重做", async () => {
	const t = await legacy();
	const first = await t.open(t.file);
	try {
		await first.session.prompt("/undo");
		expect(await readValue(t.workspace)).toBe("before\n");
	} finally { await closeHarness(first, t.dir); }
	const log = await readFile(t.file);
	const { code, cursors } = await migrate(t, "preview");
	expect(cursors).toBe(1);
	await migrate(t, "apply", code);
	await migrate(t, "finalize", code);
	expect(await readFile(t.file)).toEqual(log);
	const next = await t.open(t.file);
	try {
		await next.session.prompt("/redo");
		expect(await readValue(t.workspace)).toBe("修改");
		expect(await readFile(t.extra)).toEqual(t.bytes);
	} finally { await closeHarness(next, t.dir); }
});

it("文件历史：拒绝新临时包，原样保留静止临时包和空抓取索引", async () => {
	const t = await legacy();
	const tmp = join(t.objects, "pack", "tmp_pack_ABC123");
	await writeFile(tmp, "暂存", { mode: 0o444 });
	await expect(migrate(t, "preview")).rejects.toThrow("活动写入");
	const capture = join(t.base, "transactions", "capture-ABC123");
	await mkdir(capture, { recursive: true });
	const index = join(capture, "a".repeat(64) + ".index");
	execFileSync("git", [...privateGit(t.git), "read-tree", "--empty"], { env: { ...process.env, GIT_INDEX_FILE: index } });
	const original = await readFile(index);
	const old = Math.floor(Date.now() / 1000) - 172800;
	for (const file of [index, tmp]) await utimes(file, old, old);
	const { code } = await migrate(t, "preview");
	await migrate(t, "apply", code);
	await migrate(t, "finalize", code);
	expect(await readFile(index)).toEqual(original);
	expect(await readFile(tmp, "utf8")).toBe("暂存");
	expect((await lstat(tmp)).mtimeMs).toBe(old * 1000);
});

it("文件历史：固定引用、日志副本、未知文件和未完成事务不允许换库", async () => {
	const t = await legacy();
	const { code } = await migrate(t, "preview");
	await t.store.pin(t.cp.beforeManifestId, "保留");
	await expect(migrate(t, "apply", code)).rejects.toThrow("固定引用");
	await t.store.unpin(t.cp.beforeManifestId, "保留");
	const fork = join(t.dir, "fork.jsonl");
	await writeFile(fork, await readFile(t.file));
	await expect(migrate(t, "preview")).rejects.toThrow();
	await unlink(fork);
	await writeFile(join(t.base, "用户文件"), "保留");
	await expect(migrate(t, "preview")).rejects.toThrow("未知文件");
	await unlink(join(t.base, "用户文件"));
	await mkdir(join(t.root, "transactions", "op-pending"), { recursive: true });
	await expect(migrate(t, "preview")).rejects.toThrow();
	expect((await t.store.loadManifest(t.cp.afterManifestId)).coverage).toBe("complete");
});

it("文件历史：多根互不借用对象，切换后的新写入阻止回滚和删除原库", async () => {
	const t = await legacy(false, true);
	const { code } = await migrate(t, "preview");
	await migrate(t, "apply", code);
	const fresh = new SnapshotStore({ storeRoot: t.root });
	const id = t.cp.afterManifestId;
	expect((await fresh.loadManifest(id)).scopePaths).toEqual(["lib/repo/value.txt", "value.txt"]);
	await fresh.assertComplete(id);
	const file = (await fresh.listTree(id, "lib/repo")).find(e => e.relativePath === "value.txt")!;
	expect(Buffer.from(await fresh.readBlob(id, "lib/repo", file.blobId!, "value.txt")).toString()).toBe("子修改");
	await expect(fresh.readBlob(id, ".", file.blobId!, "value.txt")).rejects.toMatchObject({ code: "object_missing" });
	await fresh.pin(id, "迁移后新引用");
	for (const action of ["rollback", "finalize"] as const) await expect(migrate(t, action, code)).rejects.toThrow();
	const old = new SnapshotStore({ storeRoot: join(t.root, ".file-history-" + code) });
	expect((await old.loadManifest(id)).coverage).toBe("complete");
});

it("文件历史：未初始化的子仓库保留边界，不落入父库", async () => {
	const t = await legacy(false, false, true);
	const name = basename(t.base);
	const before = await t.store.loadManifest(t.cp.beforeManifestId);
	expect(before.roots[1]?.state).toBe("uninitialized");
	await expect(migrate(t, "preview")).rejects.toThrow("根不可用");
	const { code, roots } = await migrate(t, "preview", undefined, name);
	expect(roots).toBe(1);
	await migrate(t, "apply", code, name);
	await migrate(t, "finalize", code, name);
	const fresh = new SnapshotStore({ storeRoot: t.root });
	for (const id of [t.cp.beforeManifestId, t.cp.afterManifestId]) {
		const m = await fresh.loadManifest(id);
		expect(m.scopePaths).toEqual(["value.txt"]);
		expect(m.roots[1]).toMatchObject({ state: "uninitialized", relativeRoot: ".worktrees/missing", treeId: null,
			coverage: "none", objectClosure: before.roots[1]!.objectClosure });
		await fresh.assertComplete(id);
	}
});

it.for([true, "2026-01-02T03-04-05-000Z_00000000-0000-7000-8000-000000000001/forks"] as const)(
	"文件历史：独立选择子代理或分叉中的单库，回滚和收尾不改变相邻库 %s", async child => {
		const t = await legacy(child);
		const name = basename(t.base);
		const other = join(t.workspace, "..", "second");
		await mkdir(other);
		await writeFile(join(other, "value.txt"), "相邻库");
		const discovery = new RootDiscovery();
		const peer = await t.store.capture(await discovery.discover(other));
		await discovery.dispose();
		const log = await readFile(t.file);
		await expect(migrate(t, "preview")).rejects.toThrow("多库");
		const { code } = await migrate(t, "preview", undefined, name);
		await migrate(t, "apply", code, name);
		await migrate(t, "rollback", code, name);
		expect((await t.store.loadManifest(t.cp.beforeManifestId)).coverage).toBe("complete");
		const second = await migrate(t, "preview", undefined, name);
		await migrate(t, "apply", second.code, name);
		await migrate(t, "finalize", second.code, name);
		const fresh = new SnapshotStore({ storeRoot: t.root });
		await fresh.assertComplete(peer.manifestId);
		expect(await fresh.loadManifest(peer.manifestId)).toEqual(peer);
		expect((await fresh.loadManifest(t.cp.afterManifestId)).scopePaths).toEqual(["value.txt"]);
		expect(await readFile(t.file)).toEqual(log);
	},
);

it(
	"文件历史：不同拓扑的两端完整保留，固定引用、旧提交及已中止事务与文件版本共存", async () => {
		const t = await legacy();
		const name = basename(t.base);
		await unlink(t.extra);
		const discovery = new RootDiscovery();
		const a = await t.store.capture(await discovery.discover(t.workspace));
		const dir = join(t.workspace, "nested");
		await createGitRepo(dir);
		await mkdir(join(dir, "sub"));
		await writeFile(join(dir, "sub/value"), "仅子仓可见");
		const b = await t.store.capture(await discovery.discover(t.workspace));
		await discovery.dispose();
		expect(a.roots.length).toBeLessThan(b.roots.length);
		const manual = { startEntryId: "start", beforeManifestId: a.manifestId, afterManifestId: b.manifestId };
		await appendFile(t.file, [
			{ type: "custom", customType: "pi-undo:start", id: "start", parentId: null, data: { schemaVersion: 1, inputCapturePending: true } },
			{ type: "message", id: "user", parentId: "start", message: { role: "user" } },
			{ type: "custom", customType: "pi-undo:barrier", id: "boundary", parentId: "user", data: { reason: "settled_capture_failed", manual } },
		].map(v => JSON.stringify(v)).join("\n") + "\n");
		await expect(migrate(t, "preview")).rejects.toThrow("拓扑");
		expect((await migrate(t, "preview", undefined, name)).preserved).toBe(2);
		await t.store.pin(b.manifestId, "保留旧库");
		const pin = join(t.base, "pins", b.manifestId + ".json");
		const original = await readFile(pin);
		const journal = new JournalStore({ transactionsRoot: join(t.root, "transactions") });
		const data = { currentManifestId: a.manifestId, targetManifestId: b.manifestId, writePaths: [], deletePaths: [],
			boundaryRoots: [], scopePaths: [] };
		const plan = { ...data, planDigest: checksum(canonicalJson(data)) };
		for (const opId of ["past", "aborted"]) {
			const payload = { schemaVersion: 1 as const, opId, action: "tree" as const, sessionIdentity: t.cp.sessionIdentity,
				workspaceIdentity: t.workspace, fromLogicalLeaf: "a", toLogicalLeaf: "b", rollbackManifestId: a.manifestId,
				targetManifestId: b.manifestId, coverage: "paths:" + checksum("[]"), scopePaths: [], planDigest: plan.planDigest };
			await journal.prepare({ ...payload, checksum: checksum(canonicalJson(payload)) }, plan);
			await expect(migrate(t, "preview", undefined, name)).rejects.toThrow("未完成");
			await journal.setPhases(opId, opId === "aborted" ? [{ phase: "ABORTING" }, { phase: "ABORTED" }] : [
				{ phase: "SESSION_MOVED" }, { phase: "APPLYING" }, { phase: "FILES_VERIFIED" },
				{ phase: "CURSOR_COMMITTED" }, { phase: "COMMITTED" },
			]);
		}
		const result = await migrate(t, "preview", undefined, name);
		expect(result).toMatchObject({ preserved: 2, transactions: 2, cursors: 0 });
		await migrate(t, "apply", result.code, name);
		await migrate(t, "finalize", result.code, name);
		const fresh = new SnapshotStore({ storeRoot: t.root });
		for (const m of [a, b]) {
			expect(await fresh.loadManifest(m.manifestId)).toEqual(m);
			await fresh.assertComplete(m.manifestId);
		}
		expect(await readFile(pin)).toEqual(original);
		expect((await fresh.loadManifest(t.cp.afterManifestId)).scopePaths).toEqual(["value.txt"]);
		await fresh.assertComplete(t.cp.afterManifestId);
	},
);

function delta(t: Awaited<ReturnType<typeof legacy>>, code?: string) {
	return maintainSessions("delta-all", t.sessions, code !== undefined, () => true, undefined, 128, true, code);
}

async function approval(t: Awaited<ReturnType<typeof legacy>>) {
	const report = await delta(t);
	expect(report, report).toMatch(/--confirm [a-f0-9]{16}/);
	return report.match(/--confirm ([a-f0-9]{16})/)![1]!;
}

it("历史增量：未绑定快照也须有两端和现场证据；原 ID 支持差异、重启、撤销、重做及树导航", async () => {
	const t = await legacy(true);
	const log = await readFile(t.file);
	const topology = await new RootDiscovery().discover(t.workspace);
	await writeFile(join(t.workspace, "独有.txt"), "仅未绑定快照存在");
	const other = await t.store.capture(topology);
	await unlink(join(t.workspace, "独有.txt"));
	const orphan = execFileSync("git", [...privateGit(t.git), "hash-object", "-w", "--stdin"],
		{ input: "原有孤立对象", encoding: "utf8" }).trim();
	const prior = await measureStorage(t.root);
	const code = await approval(t);
	expect(await delta(t, "0000000000000000")).toContain("确认码不匹配");
	expect(await measureStorage(t.root)).toEqual(prior);
	expect(await delta(t, code)).toContain("已精简 3 份");
	const fresh = new SnapshotStore({ storeRoot: t.root });
	expect((await fresh.loadManifest(other.manifestId)).scopePaths).toEqual(["value.txt", "独有.txt"]);
	await fresh.assertComplete(other.manifestId);
	expect(await readFile(t.file)).toEqual(log);
	expect((await lstat(loosePath(t.objects, orphan))).size).toBeGreaterThan(0);
	await expect(lstat(loosePath(t.objects, t.id))).rejects.toMatchObject({ code: "ENOENT" });
	for (const id of [t.cp.beforeManifestId, t.cp.afterManifestId]) {
		expect((await fresh.loadManifest(id)).scopePaths).toEqual(["value.txt"]);
		await fresh.assertComplete(id);
	}
	expect(await delta(t)).not.toContain("--confirm");
	const h = await t.open(t.file);
	try {
		const diff = await (await prepareCheckpointDiff(fresh, t.cp)).loadAll();
		expect(diff[0]!.diff).toBe("-1 before\n+1 修改");
		await h.session.prompt("/undo");
		expect(await readValue(t.workspace)).toBe("before\n");
		await h.session.prompt("/redo");
		expect(await readValue(t.workspace)).toBe("修改");
		expect((await h.session.navigateTree(t.cp.userEntryId, { summarize: false })).cancelled).toBe(false);
		expect(await readValue(t.workspace)).toBe("before\n");
		expect((await readFile(t.extra)).equals(t.bytes)).toBe(true);
	} finally { await closeHarness(h, t.dir); }
});

it("历史增量：现场变化、跨会话副本、固定或额外恢复记录均不能沿用确认码", async () => {
	const t = await legacy();
	const code = await approval(t);
	await writeFile(t.extra, randomBytes(MiB));
	expect(await delta(t, code)).toContain("未执行迁移");
	await unlink(t.extra);
	expect(await delta(t)).not.toContain("--confirm");
	await writeFile(t.extra, t.bytes);
	await t.store.pin(t.cp.beforeManifestId, "保护");
	expect(await delta(t, code)).toContain("未执行迁移");
	await t.store.unpin(t.cp.beforeManifestId, "保护");
	const fork = join(t.dir, "fork.jsonl");
	await writeFile(fork, await readFile(t.file));
	expect(await delta(t)).not.toContain("--confirm");
	await unlink(fork);
	await mkdir(join(t.root, "recovery-boundaries"));
	await writeFile(join(t.root, "recovery-boundaries", "record"), "{}");
	expect(await delta(t)).toContain("待恢复");
	expect((await t.store.loadManifest(t.cp.beforeManifestId)).coverage).toBe("complete");
	expect((await lstat(loosePath(t.objects, t.id))).size).toBeGreaterThan(MiB / 2);
});

it("历史增量：未绑定清单不能互相作证，多根库不进入单根比对", async () => {
	const t = await legacy();
	await unlink(t.file);
	expect(await delta(t)).not.toContain("--confirm");
	expect((await t.store.loadManifest(t.cp.beforeManifestId)).coverage).toBe("complete");
	const multi = await legacy(false, true);
	const report = await delta(multi);
	expect(report).toContain("多根或超限");
	expect(report).not.toContain("--confirm");
});

it("历史增量：与既有孤立对象共包的候选不能捎带回收", async () => {
	const t = await legacy();
	const orphan = execFileSync("git", [...privateGit(t.git), "hash-object", "-w", "--stdin"],
		{ input: "既有孤立对象", encoding: "utf8" }).trim();
	await t.pack([t.id, orphan]);
	const report = await delta(t);
	expect(report).toContain("混合包保留 1.0 MiB");
	expect(report).not.toContain("--confirm");
	expect(await delta(t, "0000000000000000")).toContain("未执行迁移");
	expect(execFileSync("git", [...privateGit(t.git), "cat-file", "blob", orphan], { encoding: "utf8" })).toBe("既有孤立对象");
	await t.store.assertComplete(t.cp.beforeManifestId);
});

it("历史增量：移出包索引时中断，先确认还原索引，再核对可达集回收", async () => {
	const t = await legacy();
	const hash = await t.pack([t.id]);
	const code = await approval(t);
	faults.stopAtIndex = true;
	expect(await delta(t, code)).toContain("已检查 0/1");
	const saved = join(t.git, "pi-undo-slim-" + hash + ".idx");
	const misplaced = join(t.git, "pi-undo-slim-" + "0".repeat(40) + ".idx");
	await rename(saved, misplaced);
	expect(await delta(t)).not.toContain("--confirm");
	await rename(misplaced, saved);
	const recover = await approval(t);
	expect(await delta(t, code)).toContain("确认码不匹配");
	expect((await lstat(saved)).isFile()).toBe(true);
	expect(await delta(t, recover)).toContain("仅恢复包索引");
	expect(await readdir(join(t.objects, "pack"))).toContain("pack-" + hash + ".idx");
	expect(await delta(t, await approval(t))).toContain("已检查 1/1");
	expect(await readdir(join(t.objects, "pack"))).toEqual([]);
	expect(await readdir(t.base)).not.toContain("delta-pending-v1.json");
	await t.store.assertComplete(t.cp.beforeManifestId);
	await t.store.assertComplete(t.cp.afterManifestId);
});

it("历史增量：识别旧手动边界，保留两端增删、未声明的修改及各自的缺失证明", async () => {
	const t = await legacy();
	const topology = await new RootDiscovery().discover(t.workspace);
	await writeFile(join(t.workspace, "删除"), "旧");
	const before = await t.store.capture(topology);
	await unlink(join(t.workspace, "删除"));
	await writeFile(join(t.workspace, "新增"), "新");
	await writeFile(join(t.workspace, "value.txt"), "手动修改");
	const after = await t.store.capture(topology);
	const manual = { startEntryId: "start", beforeManifestId: before.manifestId, afterManifestId: after.manifestId };
	const records = [
		{ type: "custom", customType: "pi-undo:start", id: "start", parentId: null, data: { schemaVersion: 1, inputCapturePending: true } },
		{ type: "message", id: "user", parentId: "start", message: { role: "user" } },
		{ type: "custom", customType: "pi-undo:barrier", id: "pause", parentId: "user", data: { reason: "settled_capture_failed", manual } },
	];
	await appendFile(t.file, records.map(e => JSON.stringify(e)).join("\n") + "\n");
	expect(await delta(t, await approval(t))).toContain("手动边界 2 份");
	for (const m of [before, after]) {
		expect((await t.store.loadManifest(m.manifestId)).scopePaths).toEqual(["value.txt", "删除", "新增"]);
		await t.store.assertComplete(m.manifestId);
	}
});

it.for([false, true])("历史增量：切换中断后重新确认并回收完整包，已切完 %s", async after => {
	const t = await legacy();
	await t.pack([t.id]);
	const code = await approval(t);
	faults.stopAtLink = 2;
	faults.afterLast = after;
	expect(await delta(t, code)).toContain("已检查 0/1");
	for (const id of [t.cp.beforeManifestId, t.cp.afterManifestId]) await t.store.assertComplete(id);
	expect(await readdir(t.base)).toContain("delta-pending-v1.json");
	expect(await t.slim(true)).toContain("待恢复");
	expect(await delta(t, code)).toContain("确认码不匹配");
	expect(await delta(t, await approval(t))).toContain("已检查 1/1");
	expect(await readdir(t.base)).not.toContain("delta-pending-v1.json");
	expect(await readdir(join(t.objects, "pack"))).toEqual([]);
	for (const id of [t.cp.beforeManifestId, t.cp.afterManifestId]) await t.store.assertComplete(id);
	expect(await delta(t)).not.toContain("--confirm");
});

async function multiRoot() {
	const t = await legacy(false, true);
	const ids = [t.cp.beforeManifestId, t.cp.afterManifestId];
	const before = await t.store.loadManifest(ids[0]!);
	expect(before.roots.map(r => r.relativeRoot)).toEqual([".", "lib/repo"]);
	const paths = [t.extra, join(t.workspace, "lib/repo/素材.zip")];
	const blobs = [], gitDirs = [];
	for (const { relativeRoot, sourceIdentity, privateRepositoryId } of before.roots) {
		const db = checksum(canonicalJson({ relativeRoot, sourceIdentity, privateRepositoryId }));
		const leaves = await t.store.listTree(ids[0]!, relativeRoot);
		const oid = leaves.find(e => e.relativePath === "素材.zip")!.blobId!;
		const git = join(t.base, "roots", db, "git");
		gitDirs.push(git);
		blobs.push(loosePath(join(git, "objects"), oid));
	}
	const trim = (execute: boolean) => maintainSessions("baseline-all", t.sessions, execute, () => true, undefined, 128, true);
	return { ...t, ids, before, paths, blobs, gitDirs, trim };
}

it("多根未变副本：按原仓库比对同名文件，重启后支持 Diff、撤销、重做和树导航", async () => {
	const t = await multiRoot();
	const prior = await measureStorage(t.root), log = await readFile(t.file);
	expect(await t.slim(false)).toContain("可精简 0 份");
	const preview = await t.trim(false);
	expect(preview).toContain("可精简 2 份");
	expect(preview).toContain("预计逻辑净减少 2.0 MiB");
	expect(await measureStorage(t.root)).toEqual(prior);
	await t.store.pin(t.cp.beforeManifestId, "保护");
	expect(await t.trim(true)).toContain("已精简 0 份");
	await t.store.unpin(t.cp.beforeManifestId, "保护");
	expect(await t.trim(true)).toContain("已精简 2 份");
	for (const blob of t.blobs) await expect(lstat(blob)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await readFile(t.file)).toEqual(log);
	expect((await measureStorage(t.root)).total).toBeLessThan(prior.total - MiB * 1.9);
	expect(await t.trim(true)).toContain("逻辑净减少 0 B");
	const fresh = new SnapshotStore({ storeRoot: t.root });
	for (const id of t.ids) {
		const m = await fresh.loadManifest(id);
		expect(m.slimSourceId).toBe(id);
		expect(m.topologyFingerprint).toBe(t.before.topologyFingerprint);
		expect(m.scopePaths).toEqual(["README.md", "lib/repo/README.md", "lib/repo/value.txt", "value.txt"]);
		for (const r of m.roots) {
			expect(r.coverage).toBe("paths:" + checksum(canonicalJson(["README.md", "value.txt"])));
			expect((await fresh.listTree(id, r.relativeRoot)).map(e => e.relativePath)).toEqual(["README.md", "value.txt"]);
		}
		await fresh.assertComplete(id);
		await fresh.assertComplete(m.manifestId);
	}
	const h = await t.open(t.file);
	try {
		const child = join(t.workspace, "lib/repo/value.txt");
		const diff = await (await prepareCheckpointDiff(fresh, t.cp)).loadAll();
		expect(diff.map(d => d.diff)).toEqual(["-1 子目录\n+1 子修改", "-1 before\n+1 修改"]);
		await h.session.prompt("/undo");
		expect(await readValue(t.workspace), JSON.stringify(h.notices)).toBe("before\n");
		expect(await readFile(child, "utf8")).toBe("子目录\n");
		await h.session.prompt("/redo");
		expect(await readValue(t.workspace)).toBe("修改");
		expect(await readFile(child, "utf8")).toBe("子修改");
		expect((await h.session.navigateTree(t.cp.userEntryId, { summarize: false })).cancelled).toBe(false);
		expect(await readFile(child, "utf8")).toBe("子目录\n");
		expect((await h.session.navigateTree(t.cp.endLeafId, { summarize: false })).cancelled).toBe(false);
		expect(await readFile(child, "utf8")).toBe("子修改");
	} finally { await closeHarness(h, t.dir); }
});

it("多根未变副本：子根现场不同保留原版本，父根仍可独立回收", async () => {
	const t = await multiRoot();
	await writeFile(t.paths[1]!, t.bytes);
	expect(await t.trim(true)).toContain("已精简 2 份");
	await expect(lstat(t.blobs[0]!)).rejects.toMatchObject({ code: "ENOENT" });
	expect((await lstat(t.blobs[1]!)).size).toBeGreaterThan(MiB / 2);
	for (const id of t.ids) {
		const m = await t.store.loadManifest(id);
		expect(m.scopePaths).toContain("lib/repo/素材.zip");
		expect(m.scopePaths).not.toContain("素材.zip");
		await t.store.assertComplete(id);
	}
});

it.skipIf(process.platform !== "darwin")("多根未变副本：APFS 共享大对象不能抵扣新清单和树的开销", async ctx => {
	const t = await multiRoot();
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "0");
	if ((await statfs(t.root)).type !== 0x1a || !await gitHelper(t.root)) return ctx.skip();
	const copies = t.blobs.map((_, i) => join(t.workspace, "clone" + i));
	for (const [i, blob] of t.blobs.entries()) execFileSync("cp", ["-c", blob, copies[i]!]);
	const prior = await measureStorage(t.root);
	expect(await t.trim(false)).toContain("APFS 独占收益不足，保留 2 份");
	expect(await t.trim(true)).toContain("已精简 0 份");
	expect(await measureStorage(t.root)).toEqual(prior);
	for (const id of t.ids) expect((await t.store.loadManifest(id)).coverage).toBe("complete");
	await unlink(copies[1]!);
	expect(await t.trim(true)).toContain("已精简 2 份");
	for (const id of t.ids) await t.store.assertComplete(id);
});

it("多根未变副本：有其他完整清单引用父根时，仅回收独立子根的副本", async () => {
	const t = await multiRoot();
	const { manifestId, ...source } = t.before;
	const roots = [source.roots[0]!];
	const retained = { ...source, roots, topologyFingerprint: topologyFingerprint(source.workspaceIdentity, roots) };
	const id = checksum(canonicalJson(retained));
	const file = join(t.base, "manifests", id + ".json");
	const content = canonicalJson({ ...retained, manifestId: id });
	await writeFile(file, content);
	expect(await t.trim(true)).toContain("已精简 2 份");
	expect(await readFile(file, "utf8")).toBe(content);
	expect((await lstat(t.blobs[0]!)).size).toBeGreaterThan(MiB / 2);
	await expect(lstat(t.blobs[1]!)).rejects.toMatchObject({ code: "ENOENT" });
	const migrated = await t.store.loadManifest(manifestId);
	expect(migrated.scopePaths).toContain("素材.zip");
	expect(migrated.scopePaths).not.toContain("lib/repo/素材.zip");
	await t.store.assertComplete(manifestId);
});

it("多根未变副本：任一子根有额外引用时，不切换旧 ID，也不回收父根", async () => {
	const t = await multiRoot();
	await writeFile(join(t.gitDirs[1]!, "ORIG_HEAD"), t.before.roots[1]!.treeId + "\n");
	expect(await t.trim(true)).toContain("已检查 0/1");
	for (const id of t.ids) {
		expect((await t.store.loadManifest(id)).coverage).toBe("complete");
		await t.store.assertComplete(id);
	}
	for (const blob of t.blobs) expect((await lstat(blob)).size).toBeGreaterThan(MiB / 2);
});

it("多根未变副本：旧记录中的目录不能少保留叶子、隐去上级文件或改变普通投影", () => {
	const entries = ["a/b", "a/c", "ab"].map(relativePath => ({
		relativePath, objectId: "a".repeat(40), size: 1, mode: 0o100644,
	}));
	const scope = ["a", "a/b", "a/c"];
	expect(projectTree(entries, scope, true)?.leaves).toEqual(entries.slice(0, 2));
	expect(projectTree(entries, scope)).toBeUndefined();
	expect(projectTree(entries, ["a", "a/b"], true)).toBeUndefined();
	expect(projectTree(entries, ["a/b", "a/b/c"], true)).toBeUndefined();
});

it("多根未变副本：超过 8192 个未变小文件可以保留和重跑，同样数量的变动路径仍然拒绝", async () => {
	const { workspace, agentDir } = await createTempRoot();
	const git = await isolatedGit(agentDir, 128), objects = join(agentDir, "objects");
	await mkdir(join(objects, "pack"));
	const blob = (await git(objects, ["hash-object", "-w", "--stdin"], "test")).trim();
	const files = Array.from({ length: 8200 }, (_, i) => "file" + i).sort();
	const tree = (await git(objects, ["mktree"], files.map(p => "100644 blob " + blob + "\t" + p + "\n").join(""))).trim();
	const check = (root: SlimRoot) => root.compare(workspace, git, 128, treeObjectClosure);
	const original = new SlimRoot(objects, "lib/repo");
	original.complete.add(tree);
	expect((await check(original))?.scope).toEqual(files);
	const retry = new SlimRoot(objects, "lib/repo");
	retry.complete.add(tree);
	for (const p of files) retry.previous.add(p);
	expect((await check(retry))?.scope).toEqual(files);
	const changing = new SlimRoot(objects, "lib/repo");
	changing.complete.add(tree);
	changing.complete.add((await git(objects, ["mktree"], "")).trim());
	await expect(check(changing)).rejects.toThrow("变动路径过多");
});

it.for([false, true])("多根未变副本：切换中断后每个 ID 的全部根始终可读，重跑完成回收，已切完 %s", async after => {
	const t = await multiRoot();
	faults.stopAtLink = 2;
	faults.afterLast = after;
	expect(await t.trim(true)).toContain("已检查 0/1");
	const views = await Promise.all(t.ids.map(id => t.store.loadManifest(id)));
	expect(views.filter(m => m.slimSourceId)).toHaveLength(after ? 2 : 1);
	for (const id of t.ids) await t.store.assertComplete(id);
	for (const blob of t.blobs) expect((await lstat(blob)).size).toBeGreaterThan(MiB / 2);
	expect(await t.trim(true)).toContain("已检查 1/1");
	for (const blob of t.blobs) await expect(lstat(blob)).rejects.toMatchObject({ code: "ENOENT" });
	for (const id of t.ids) await t.store.assertComplete(id);
});

it.for([false, true])("旧快照精简：子代理 %s，预演不落盘，旧 ID 在重启后支持 Diff、Undo、Redo 和 Tree", async child => {
	const t = await legacy(child);
	const log = await readFile(t.file);
	const prior = await measureStorage(t.root);
	const preview = await t.slim(false);
	expect(preview).toContain("可精简 2 份");
	expect(preview).toMatch(/预计逻辑净减少 (102[0-3]\.\d KiB|1\.0 MiB)/);
	expect(await measureStorage(t.root)).toEqual(prior);
	expect((await t.store.loadManifest(t.cp.beforeManifestId)).coverage).toBe("complete");
	expect(await t.slim(true)).toContain("已精简 2 份");
	expect(await readFile(t.file)).toEqual(log);
	expect((await measureStorage(t.root)).total).toBeLessThan(prior.total - MiB / 2);
	expect(await t.slim(true)).toContain("逻辑净减少 0 B");
	for (const id of [t.cp.beforeManifestId, t.cp.afterManifestId]) {
		const m = await t.store.loadManifest(id, { immutable: true });
		expect(m.scopePaths).toEqual(["value.txt"]);
		expect(m.slimSourceId).toBe(id);
		await t.store.assertComplete(id);
		await t.store.assertComplete(m.manifestId);
	}
	const h = await t.open(t.file);
	try {
		const diff = await (await prepareCheckpointDiff(t.store, t.cp)).loadAll();
		expect(diff).toHaveLength(1);
		expect(diff[0]!.diff).toBe("-1 before\n+1 修改");
		await h.session.prompt("/undo");
		expect(await readValue(t.workspace), JSON.stringify(h.notices)).toBe("before\n");
		await h.session.prompt("/redo");
		expect(await readValue(t.workspace)).toBe("修改");
		expect((await h.session.navigateTree(t.cp.userEntryId, { summarize: false })).cancelled).toBe(false);
		expect(await readValue(t.workspace)).toBe("before\n");
		expect((await h.session.navigateTree(t.cp.endLeafId, { summarize: false })).cancelled).toBe(false);
		expect(await readValue(t.workspace)).toBe("修改");
		expect((await readFile(t.extra)).equals(t.bytes)).toBe(true);
	} finally { await closeHarness(h, t.dir); }
});

it("未变副本：只回收现场仍然一致的基线，旧 ID 可读且重启后能撤销、重做", async () => {
	const t = await legacy();
	const trim = (execute: boolean) => maintainSessions("baseline-all", t.sessions, execute, () => true, undefined, 128, true);
	const before = await measureStorage(t.root);
	const log = await readFile(t.file);
	expect(await trim(false)).toContain("可精简 2 份");
	expect(await measureStorage(t.root)).toEqual(before);
	await writeFile(t.extra, randomBytes(MiB));
	expect(await trim(true)).toContain("已精简 0 份");
	await unlink(t.extra);
	expect(await trim(true)).toContain("已精简 0 份");
	await writeFile(t.extra, t.bytes);
	expect(await trim(true)).toContain("已精简 2 份");
	expect(await readFile(t.file)).toEqual(log);
	expect((await measureStorage(t.root)).total).toBeLessThan(before.total - MiB / 2);
	expect(await trim(true)).toContain("逻辑净减少 0 B");
	for (const id of [t.cp.beforeManifestId, t.cp.afterManifestId]) {
		expect((await t.store.loadManifest(id)).scopePaths).toEqual(["value.txt"]);
		await t.store.assertComplete(id);
	}
	const h = await t.open(t.file);
	try {
		await h.session.prompt("/undo");
		expect(await readValue(t.workspace), JSON.stringify(h.notices)).toBe("before\n");
		await h.session.prompt("/redo");
		expect(await readValue(t.workspace)).toBe("修改");
		expect((await readFile(t.extra)).equals(t.bytes)).toBe(true);
	} finally { await closeHarness(h, t.dir); }
});

it("未变副本：可核验的旧检查点能保留差异，但不会凭空获得文件写入权限", async () => {
	const t = await legacy();
	const log = (await readFile(t.file, "utf8")).split("\n").map(line => {
		if (!line) return line;
		const e = JSON.parse(line);
		if (e.customType === "pi-undo:start") e.data.beforeManifestId = t.cp.beforeManifestId;
		if (e.customType === "pi-undo:checkpoint") {
			const { writeScope, writeVersions, checksum: old, ...data } = e.data;
			e.data = { ...data, checksum: checksum(canonicalJson(data)) };
		}
		return JSON.stringify(e);
	}).join("\n");
	await writeFile(t.file, log);
	expect(await t.slim(false)).toContain("可精简 0 份");
	const trim = () => maintainSessions("baseline-all", t.sessions, true, () => true);
	await t.store.pin(t.cp.beforeManifestId, "保护");
	expect(await trim()).toContain("已精简 0 份");
	await t.store.unpin(t.cp.beforeManifestId, "保护");
	expect(await trim()).toContain("已精简 2 份");
	expect(await readFile(t.file, "utf8")).toBe(log);
	const h = await t.open(t.file);
	try {
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		expect(cp.writeScope).toBeUndefined();
		const diff = await (await prepareCheckpointDiff(t.store, cp)).loadAll();
		expect(diff[0]!.diff).toBe("-1 before\n+1 修改");
		await h.session.prompt("/undo");
		expect(await readValue(t.workspace)).toBe("修改");
	} finally { await closeHarness(h, t.dir); }
});

it.for([false, true])("未变副本：切换第二个 ID 时中断，已切换 %s，重跑仍按可达集回收", async after => {
	const t = await legacy();
	const trim = () => maintainSessions("baseline-all", t.sessions, true, () => true);
	faults.stopAtLink = 2;
	faults.afterLast = after;
	expect(await trim()).toContain("已检查 0/1");
	const ids = [t.cp.beforeManifestId, t.cp.afterManifestId];
	const views = await Promise.all(ids.map(id => t.store.loadManifest(id)));
	expect(views.filter(m => m.slimSourceId)).toHaveLength(after ? 2 : 1);
	for (const id of ids) await t.store.assertComplete(id);
	expect((await lstat(loosePath(t.objects, t.id))).size).toBeGreaterThan(MiB / 2);
	expect(await trim()).toContain("已检查 1/1");
	await expect(lstat(loosePath(t.objects, t.id))).rejects.toMatchObject({ code: "ENOENT" });
	for (const id of ids) await t.store.assertComplete(id);
});

it("切换第二个旧 ID 前中断，两侧仍可读，重跑复用已刷盘的投影并完成回收", async () => {
	const t = await legacy();
	faults.stopAtLink = 2;
	expect(await t.slim(true)).toContain("已检查 0/1");
	expect(faults.stopAtLink).toBe(0);
	const ids = [t.cp.beforeManifestId, t.cp.afterManifestId];
	const views = await Promise.all(ids.map(id => t.store.loadManifest(id)));
	expect(views.filter(m => m.slimSourceId)).toHaveLength(1);
	for (const id of ids) await t.store.assertComplete(id);
	expect((await lstat(loosePath(t.objects, t.id))).size).toBeGreaterThan(MiB / 2);
	expect(await t.slim(true)).toContain("已精简 1 份");
	await expect(lstat(loosePath(t.objects, t.id))).rejects.toMatchObject({ code: "ENOENT" });
	for (const id of ids) await t.store.assertComplete(id);
	expect(await maintainSessions("optimize-all", t.sessions, true, () => true)).toContain("已检查 1/1");
	expect(await t.slim(false)).toContain("预计逻辑净减少 0 B");
});

it("有固定引用或不可信会话副本时不回收共同依赖；损坏日志拒绝执行", async () => {
	const t = await legacy();
	await t.store.pin(t.cp.beforeManifestId, "test");
	expect(await t.slim(true)).toContain("已精简 0 份");
	await t.store.unpin(t.cp.beforeManifestId, "test");
	const fork = join(t.dir, "fork.jsonl");
	await writeFile(fork, await readFile(t.file));
	expect(await t.slim(true)).toContain("已精简 0 份");
	await appendFile(fork, "{");
	await expect(t.slim(true)).rejects.toThrow();
	await t.store.assertComplete(t.cp.beforeManifestId);
	await t.store.assertComplete(t.cp.afterManifestId);
	expect((await lstat(loosePath(t.objects, t.id))).size).toBeGreaterThan(MiB / 2);
});

it("混合包原样保留；纯无引用包在移出索引后中断，重跑重新核验并收尾", async () => {
	const t = await legacy();
	const hash = await t.pack([t.id]);
	const pack = join(t.objects, "pack", "pack-" + hash);
	await rename(pack + ".idx", join(t.git, "pi-undo-slim-" + hash + ".idx"));
	expect(await t.slim(false)).toContain("已检查 0/1");
	expect(await t.slim(true)).toContain("已精简 2 份");
	expect(await readdir(join(t.objects, "pack"))).toEqual([]);
	await t.store.assertComplete(t.cp.afterManifestId);
	const mixed = await legacy();
	await mixed.pack([mixed.id, mixed.files.find(e => e.relativePath === "value.txt")!.blobId!]);
	expect(await mixed.slim(true)).toContain("混合包保留 1.0 MiB");
	await mixed.store.assertComplete(mixed.cp.beforeManifestId);
});

it("私有库出现额外引用时拒绝精简，固定引用单独计数", async () => {
	const t = await legacy();
	await t.store.pin(t.cp.beforeManifestId, "test");
	expect(await t.slim(false)).toContain("固定 1");
	await t.store.unpin(t.cp.beforeManifestId, "test");
	await writeFile(join(t.git, "ORIG_HEAD"), t.id + "\n");
	expect(await t.slim(true)).toContain("已检查 0/1");
	await t.store.assertComplete(t.cp.afterManifestId);
	expect((await t.store.loadManifest(t.cp.beforeManifestId)).coverage).toBe("complete");
});

it("精简映射损坏时不退回工作区或其他快照，维护停止", async () => {
	const t = await legacy();
	expect(await t.slim(true)).toContain("已精简 2 份");
	const path = join(t.base, "manifests", t.cp.beforeManifestId + ".json");
	const link = JSON.parse(await readFile(path, "utf8"));
	await writeFile(path, JSON.stringify({ ...link, target: t.cp.afterManifestId }));
	await expect(t.store.loadManifest(t.cp.beforeManifestId)).rejects.toThrow();
	expect(await t.slim(true)).toContain("已检查 0/1");
});
