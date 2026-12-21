import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, link, lstat, mkdir, readdir, readFile, rm, statfs, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import * as processes from "../src/git-runner.ts";
import { deduplicateSessions, maintainSessions, optimizeSessions } from "../src/global-history-dedup.ts";
import { JournalStore } from "../src/journal.ts";
import { probeNativeCapability } from "../src/native-capabilities.ts";
import { NativeObjectDedup } from "../src/native-object-dedup.ts";
import { nativeExecutable } from "../src/native-restore.ts";
import { withRecoveryBudget } from "../src/operation-context.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { volumeCapabilities } from "../src/volume-capabilities.ts";
import { WorkspaceLock } from "../src/workspace-lock.ts";
import { closeHarness, createHarness, createTempRoot, readValue, setUpRun } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function supported(root: string) {
	const executable = nativeExecutable();
	return process.platform === "darwin" && process.env.PI_UNDO_DISABLE_NATIVE !== "1" && executable &&
		(await statfs(root)).type === 0x1a && await probeNativeCapability(executable, "dedup-objects-v1", root);
}

async function fixture(sessions: string, backend: string, project: string, data: Buffer, child: boolean | string = false) {
	const root = join(sessions, "--" + project + "--", typeof child === "string" ? child : child ? "parent/agent/run-0" : "", ".pi-undo");
	const workspace = join(dirname(sessions), project);
	await mkdir(workspace, { recursive: true }); await mkdir(root, { recursive: true });
	await writeFile(join(workspace, "资源"), data);
	const discovery = backend === "files" ? new FilesystemDiscovery() : new RootDiscovery();
	const topology = await discovery.discover(workspace);
	const open = () => discovery instanceof FilesystemDiscovery ? new FilesystemSnapshotStore(root, discovery, sessions)
		: new SnapshotStore({ storeRoot: root, discovery, sessionsRoot: sessions });
	const store = open();
	const manifest = await store.capture(topology);
	const id = (await store.listTree(manifest.manifestId, "."))[0]!.blobId!;
	const stores = join(root, backend === "files" ? "files-v1" : "", "stores");
	const dir = join(stores, (await readdir(stores))[0]!);
	const roots = join(dir, "roots");
	const objects = backend === "files" ? join(dir, "blobs") : join(roots, (await readdir(roots))[0]!, "git", "objects");
	const path = backend === "files" ? join(objects, id) : join(objects, id.slice(0, 2), id.slice(2));
	const sweep = (execute: boolean) => store.sweepObjects(workspace, execute, Date.now() + 5000, "dedup");
	const verify = async () => {
		const fresh = open();
		await fresh.assertComplete(manifest.manifestId);
		expect(Buffer.from(await fresh.readBlob(manifest.manifestId, ".", id, "资源")).equals(data)).toBe(true);
	};
	return { root, id, path, objects, stores, store, topology, discovery, sweep, verify, manifest, dir };
}

function mockSharing() {
	vi.spyOn(NativeObjectDedup.prototype, "available").mockResolvedValue(true);
	return vi.spyOn(NativeObjectDedup.prototype, "share").mockResolvedValue({ count: 1, size: 1024 });
}

it("一次命令覆盖同一配置的两个后端和多个会话目录；普通去重仍只处理当前项目", async () => {
	const temp = await createTempRoot(), session = join(temp.sessionDir, "--caller--");
	vi.stubEnv("PI_CODING_AGENT_DIR", temp.root);
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	const a = await fixture(temp.sessionDir, "files", "old", Buffer.from("旧文件"));
	const b = await fixture(temp.sessionDir, "git", "old", Buffer.from("旧文件"));
	const c = await fixture(temp.sessionDir, "files", "other", Buffer.from("其他文件"));
	await writeFile(join(dirname(a.root), "one.jsonl"), "多个会话");
	await writeFile(join(dirname(a.root), "two.jsonl"), "共享一个目录");
	await writeFile(join(temp.workspace, "value.txt"), "旧值");
	const h = await createHarness({ ...temp, sessionManager: SessionManager.create(temp.workspace, session) });
	try {
		setUpRun(h.faux, "value.txt", "新值", "完成");
		await h.session.prompt("写入文件");
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("旧值");
		const share = mockSharing();
		for (const args of ["--all", "--all --dry-run", "--temp --all", "--manifests --all", "--dedup --all --all", "--all --dedup --invalid",
			"--optimize", "--optimize --dry-run", "--all --optimize --temp", "--optimize --all --dedup", "--optimize --all --all",
			"--optimize --all --optimize", "--optimize --all --dry-run --dry-run", "--optimize --all --invalid"]) {
			await h.session.prompt("/undo-compact " + args);
			expect(h.notices.at(-1)?.text).toContain("用法");
		}
		expect(share).not.toHaveBeenCalled();
		await h.session.prompt("/undo-compact --dedup --dry-run");
		const local = join(session, ".pi-undo", "stores");
		expect(share.mock.calls.map(([root]) => root)).toEqual([local]);
		share.mockClear();
		await h.session.prompt("/undo-compact --dry-run --all --dedup");
		expect(h.notices.at(-1)?.text).toContain("全局预演 · 3 个会话目录 · 已检查 4/4 个快照库 · 预计可共享 4 个对象，逻辑大小 4.0 KiB");
		expect(share.mock.calls.map(([root, , apply]) => [root, apply])).toEqual([local, b.stores, a.stores, c.stores].map((p) => [p, false]));
		share.mockClear();
		await writeFile(join(c.dir, "pins", c.manifest.manifestId + ".json"), "{}");
		await h.session.prompt("/undo-compact --dedup --all");
		expect(h.notices.at(-1)?.text).toContain("已检查 3/4 个快照库 · 已共享 3 个对象");
		expect(share.mock.calls.map(([root, , apply]) => [root, apply])).toEqual([local, b.stores, a.stores].map((p) => [p, true]));
		await h.session.prompt("/redo");
		expect(await readValue(temp.workspace)).toBe("新值");
	} finally {
		await closeHarness(h, session);
		await Promise.all([a.discovery.dispose(), b.discovery.dispose(), c.discovery.dispose()]);
	}
});

it("逐库跳过繁忙、待恢复、损坏、空库和重定向；健康库仍能去重", async () => {
	const { sessionDir } = await createTempRoot();
	const projects = await Promise.all(["busy", "pending", "broken", "valid"].map((p) => fixture(sessionDir, "files", p, Buffer.from(p))));
	const [busy, pending, broken, valid] = projects;
	const lock = new WorkspaceLock();
	const lease = await lock.acquireGroup(busy.topology.workspaceIdentity, () => ["capture"]);
	try {
		const transactionsRoot = join(pending.root, "transactions");
		const journal = new JournalStore({ transactionsRoot });
		const payload = {
			schemaVersion: 1 as const, opId: "pending", action: "undo" as const,
			sessionIdentity: { path: join(dirname(pending.root), "session.jsonl"), headerChecksum: checksum("session") },
			workspaceIdentity: pending.topology.workspaceIdentity, fromLogicalLeaf: "after", toLogicalLeaf: "before",
			targetManifestId: pending.manifest.manifestId, rollbackManifestId: pending.manifest.manifestId,
			coverage: "paths:" + checksum("[]"), scopePaths: [], planDigest: checksum("plan"),
		};
		await journal.prepare({ ...payload, checksum: checksum(canonicalJson(payload)) }, { planDigest: payload.planDigest });
		await writeFile(join(broken.dir, "manifests", "f".repeat(64) + ".json"), "{}");
		await symlink(dirname(valid.root), join(sessionDir, "--alias--"), "dir");
		await symlink(valid.dir, join(broken.stores, "0".repeat(64)), "dir");
		await mkdir(join(valid.stores, "0".repeat(64)));
		await mkdir(join(sessionDir, "custom", ".pi-undo", "stores", "0".repeat(64)), { recursive: true });
		const share = mockSharing();
		for (const run of [deduplicateSessions, optimizeSessions]) {
			share.mockClear();
			const report = await run(sessionDir, true, () => true);
			expect(report).toContain("已检查 1/6 个快照库");
			expect(report).toContain("繁忙 1，待恢复 1，空库 1，核验或处理失败 2");
			expect(report).toContain("另有 1 个目录无法核验");
			expect(share.mock.calls.map(([root]) => root)).toEqual([valid.stores]);
			if (run === optimizeSessions) {
				expect(report).toContain("减少 0 B");
				expect(report).toContain("已共享 1 个对象，逻辑大小 1.0 KiB");
				expect(report.includes("APFS 已共享")).toBe(process.platform === "darwin");
			}
		}
		expect((await journal.load("pending")).state.phase).toBe("PREPARED");
	} finally {
		await lease.release();
		await Promise.all(projects.map((p) => p.discovery.dispose()));
	}
});

it("不存在会话目录时不创建；同一后端下逐库核验，争锁失败与坏清单均不会扩大写入范围", async () => {
	const { agentDir, sessionDir, workspace } = await createTempRoot();
	const empty = join(agentDir, "sessions");
	expect(await deduplicateSessions(empty, true, () => true)).toContain("未发现快照库");
	await expect(lstat(empty)).rejects.toMatchObject({ code: "ENOENT" });
	const a = await fixture(sessionDir, "files", "old", Buffer.from("历史"));
	const lock = new WorkspaceLock();
	try {
		const share = mockSharing();
		const run = () => deduplicateSessions(sessionDir, true, () => true);
		const lease = await lock.acquire("snapshot-store:" + a.stores);
		try { expect(await run()).toContain("繁忙 1"); }
		finally { await lease.release(); }
		expect(share).not.toHaveBeenCalled();
		await writeFile(join(workspace, "另一项目"), "有效对象");
		await a.store.capture(await a.discovery.discover(workspace));
		await writeFile(join(a.dir, "manifests", a.manifest.manifestId + ".json"), "{}");
		expect(await run()).toContain("已检查 1/2 个快照库");
		expect(share).toHaveBeenCalledTimes(1);
		expect(share.mock.calls[0][1].has(a.objects)).toBe(false);
	} finally { await a.discovery.dispose(); }
});

it("全局取消会归还锁且不启动下一库，助手未确认退出不作为单库跳过", async () => {
	const { sessionDir } = await createTempRoot();
	const a = await fixture(sessionDir, "files", "a", Buffer.from("一"));
	const b = await fixture(sessionDir, "files", "b", Buffer.from("二"));
	try {
		const abort = new AbortController();
		const share = mockSharing().mockImplementationOnce(async () => {
			abort.abort();
			return { count: 0, size: 0 };
		});
		const run = () => deduplicateSessions(sessionDir, true, () => true);
		await expect(withRecoveryBudget(run, { signal: abort.signal })).rejects.toMatchObject({ code: "operation_cancelled" });
		expect(share).toHaveBeenCalledTimes(1);
		expect(await run()).toContain("已检查 2/2");
		share.mockClear().mockRejectedValueOnce(new processes.GitRunError("git_termination_failed", "助手未退出"));
		await expect(run()).rejects.toMatchObject({ code: "git_termination_failed" });
		expect(share).toHaveBeenCalledTimes(1);
	} finally { await Promise.all([a.discovery.dispose(), b.discovery.dispose()]); }
});

describe.skipIf(process.platform !== "darwin")("APFS 私有对象共享", () => {
	it.for(["deep-all", "slim-all", "physical-all"] as const)("%s 对核验保留的完整 Git 包做独立克隆；不改索引，不计入逻辑减量", async (mode, ctx) => {
		const { sessionDir } = await createTempRoot();
		const capability = mode === "physical-all" ? "dedup-pool-v2" : mode === "slim-all" ? "dedup-pool-v1" : "dedup-packs-v1";
		if (!await supported(sessionDir) || !await probeNativeCapability(nativeExecutable()!, capability, sessionDir)) return ctx.skip();
		const data = randomBytes(256 * 1024);
		const prepare = async (label: string) => {
			const f = await fixture(sessionDir, "git", label, data, mode !== "deep-all" && label === "two");
			ctx.onTestFinished(() => f.discovery.dispose());
			const git = dirname(f.objects);
			const hash = execFileSync("git", ["--git-dir", git, "pack-objects", "-q", join(f.objects, "pack", "pack")],
				{ input: f.id + "\n", encoding: "utf8" }).trim();
			await unlink(f.path);
			const base = join(f.objects, "pack", "pack-" + hash);
			return { ...f, base, pack: base + ".pack" };
		};
		const b = await prepare("two"), a = await prepare("one");
		const run = (execute: boolean) => maintainSessions(mode, sessionDir, execute, () => true, undefined, 512, true);
		const before = await lstat(b.pack), idx = await lstat(b.base + ".idx");
		await deduplicateSessions(sessionDir, true, () => true);
		await optimizeSessions(sessionDir, true, () => true);
		await maintainSessions("repack-all", sessionDir, true, () => true);
		expect((await lstat(b.pack)).ino).toBe(before.ino);
		await writeFile(b.base + ".keep", "");
		expect(await run(true)).not.toContain("完整 Git 包");
		expect((await lstat(b.pack)).ino).toBe(before.ino);
		await unlink(b.base + ".keep");
		expect(await run(false)).toContain(mode === "deep-all" ? "预计可共享 1 个完整 Git 包" : "预计可共享 0 个松散对象、1 个完整包");
		expect((await lstat(b.pack)).ino).toBe(before.ino);
		const report = await run(true);
		expect(report).toContain(mode === "deep-all" ? "已共享 1 个完整 Git 包" : "已共享 0 个松散对象、1 个完整包");
		expect(report).toContain("减少 0 B");
		expect(report).toContain(mode === "deep-all" ? "另已共享 1 个完整包" : "不计入逻辑减量");
		const after = await lstat(b.pack);
		expect(after.ino).not.toBe(before.ino);
		expect(after.nlink).toBe(1);
		expect(after.ino).not.toBe((await lstat(a.pack)).ino);
		expect((await lstat(b.base + ".idx")).ino).toBe(idx.ino);
		expect(await run(true)).not.toMatch(/1 个完整( Git )?包/);
		expect((await lstat(b.pack)).ino).toBe(after.ino);
		await a.verify();
		await rm(a.root, { recursive: true });
		await b.verify();
	});

	it.for(["parent/agent/run-0", "2026-01-02T03-04-05-000Z_00000000-0000-7000-8000-000000000001/forks"])(
		"子会话空闲时与主库共享新增文件，移除主库后仍可独立回读 %s", async (child, ctx) => {
			const { sessionDir } = await createTempRoot();
			if (!await supported(sessionDir) || !await probeNativeCapability(nativeExecutable()!, "dedup-pool-v2", sessionDir)) return ctx.skip();
			const data = randomBytes(512 * 1024);
			const main = await fixture(sessionDir, "git", "shared", data);
			const member = await fixture(sessionDir, "git", "shared", data, child);
			ctx.onTestFinished(async () => { await Promise.all([main.discovery.dispose(), member.discovery.dispose()]); });
			const before = await lstat(member.path);
			await member.store.maintain(member.topology, async () => true);
			const copy = await lstat(member.path);
			expect(copy.ino).not.toBe(before.ino);
			expect(copy.ino).not.toBe((await lstat(main.path)).ino);
			expect(copy.nlink).toBe(1);
			await rm(main.root, { recursive: true });
			await member.verify();
		},
	);

	it("精简池只匹配核验过的主会话和子代理，已有共享块可作来源，不引入硬链接", async (ctx) => {
		const { sessionDir } = await createTempRoot();
		if (!await supported(sessionDir) || !await probeNativeCapability(nativeExecutable()!, "dedup-pool-v1", sessionDir)) return ctx.skip();
		const data = randomBytes(512 * 1024);
		const a = await fixture(sessionDir, "git", "one", data, true), b = await fixture(sessionDir, "git", "two", data);
		ctx.onTestFinished(async () => { await Promise.all([a.discovery.dispose(), b.discovery.dispose()]); });
		const run = (execute: boolean) => maintainSessions("slim-all", sessionDir, execute, () => true);
		const initial = await lstat(b.path);
		const closed = await maintainSessions("slim-all", sessionDir, true, root => root !== a.root);
		expect(closed).toContain("已检查 1/2");
		expect((await lstat(b.path)).ino).toBe(initial.ino);
		expect(await run(false)).toContain("预计可共享 1 个松散对象");
		expect((await lstat(b.path)).ino).toBe(initial.ino);
		expect(await run(true)).toContain("已共享 1 个松散对象");
		expect((await lstat(b.path)).ino).not.toBe(initial.ino);
		expect((await lstat(b.path)).nlink).toBe(1);
		expect(await run(true)).toContain("已共享 0 个松散对象");
		// 让新增的独占副本排在已共享的来源之前。
		const c = await fixture(sessionDir, "git", "first", data);
		ctx.onTestFinished(() => c.discovery.dispose());
		const before = await Promise.all([a.path, b.path, c.path].map(path => lstat(path)));
		expect(await run(false)).toContain("预计可共享 1 个松散对象");
		expect(await run(true)).toContain("已共享 1 个松散对象");
		expect((await lstat(a.path)).ino).toBe(before[0]!.ino);
		expect((await lstat(b.path)).ino).toBe(before[1]!.ino);
		expect((await lstat(c.path)).ino).not.toBe(before[2]!.ino);
		await rm(a.root, { recursive: true });
		await b.verify();
		await c.verify();
	});

	it.for(["git", "files"].flatMap((backend) => [
		{ backend, mode: "去重", run: deduplicateSessions }, { backend, mode: "优化", run: optimizeSessions },
	]))("$backend 全局$mode 预演及执行覆盖三个库，原项目消失后仍可处理，重跑不重复替换", async ({ backend, run }, ctx) => {
		const { sessionDir } = await createTempRoot();
		if (!await supported(sessionDir)) return ctx.skip();
		const data = randomBytes(256 * 1024);
		const a = await fixture(sessionDir, backend, "one", data), b = await fixture(sessionDir, backend, "two", data);
		const c = await fixture(sessionDir, backend, "three", data);
		try {
			await rm(c.topology.workspaceIdentity, { recursive: true });
			const inodes = () => Promise.all([a, b, c].map(async (p) => (await lstat(p.path)).ino));
			const before = await inodes();
			const preview = await run(sessionDir, false, () => true);
			expect(preview).toContain("已检查 3/3 个快照库");
			expect(preview).toContain("预计可共享 2 个对象");
			expect(await inodes()).toEqual(before);
			expect(await run(sessionDir, true, () => true)).toContain("已共享 2 个对象");
			const after = await inodes();
			expect(after.filter((ino, i) => ino !== before[i])).toHaveLength(2);
			expect(new Set(after).size).toBe(3);
			expect(await run(sessionDir, true, () => true)).toContain("已共享 0 个对象");
			expect(await inodes()).toEqual(after);
			await expect(lstat(c.topology.workspaceIdentity)).rejects.toMatchObject({ code: "ENOENT" });
			await Promise.all([a.verify(), b.verify(), c.verify()]);
		} finally { await Promise.all([a.discovery.dispose(), b.discovery.dispose(), c.discovery.dispose()]); }
	});

	it.for(["git", "files"])("%s 预演不写，跨库并发去重保持独立 inode，改写及删除一库不影响另一库重启读取", async (backend, ctx) => {
		const { sessionDir } = await createTempRoot();
		if (!await supported(sessionDir)) return ctx.skip();
		const data = randomBytes(512 * 1024);
		const a = await fixture(sessionDir, backend, "one", data), b = await fixture(sessionDir, backend, "two", data);
		try {
			const [source, target] = await Promise.all([lstat(a.path), lstat(b.path)]);
			expect(await b.sweep(false)).toContain("预计可共享 1 个对象");
			expect((await lstat(b.path)).ino).toBe(target.ino);
			expect(await a.sweep(false)).toContain("预计可共享 0 个对象");
			const [first, second] = await Promise.all([a.sweep(true), b.sweep(true)]);
			expect(first).toContain("已共享 0 个对象");
			expect(second).toContain("已共享 1 个对象");
			const cloned = await lstat(b.path);
			expect(cloned.ino).not.toBe(source.ino);
			expect(cloned.ino).not.toBe(target.ino);
			expect(cloned.mode).toBe(target.mode);
			expect(cloned.nlink).toBe(1);
			expect((await lstat(a.path)).ino).toBe(source.ino);
			expect(await b.sweep(true)).toContain("已共享 0 个对象");
			await Promise.all([a.verify(), b.verify()]);
			await chmod(a.path, 0o600);
			await writeFile(a.path, "改变对端");
			await b.verify();
			await rm(a.root, { recursive: true });
			await b.verify();
		} finally { await Promise.all([a.discovery.dispose(), b.discovery.dispose()]); }
	});

	it.for(["git", "files"])("%s 空闲维护只在守卫通过后共享近期捕获的大对象，不触碰正式 pack 或无关对象", async (backend, ctx) => {
		const { sessionDir } = await createTempRoot();
		if (!await supported(sessionDir)) return ctx.skip();
		const data = randomBytes(256 * 1024);
		const a = await fixture(sessionDir, backend, "A", data), b = await fixture(sessionDir, backend, "B", data);
		try {
			const pack = join(b.objects, "pack", "pack-" + "0".repeat(40) + ".pack");
			await mkdir(dirname(pack), { recursive: true });
			await writeFile(pack, data);
			const original = (await lstat(b.path)).ino;
			await b.store.maintain(b.topology, async () => false);
			expect((await lstat(b.path)).ino).toBe(original);
			await b.store.maintain(b.topology, async () => true);
			expect((await lstat(b.path)).ino).not.toBe(original);
			expect(await b.sweep(false)).toContain("预计可共享 0 个对象");
			expect((await readFile(pack)).equals(data)).toBe(true);
			await b.verify();
		} finally { await Promise.all([a.discovery.dispose(), b.discovery.dispose()]); }
	});

	it("同名异字节、硬链接、符号链接、目录重定向及自定义会话根均不能借用", async (ctx) => {
		const { sessionDir } = await createTempRoot();
		if (!await supported(sessionDir)) return ctx.skip();
		const data = randomBytes(256 * 1024);
		const a = await fixture(sessionDir, "files", "one", data), b = await fixture(sessionDir, "files", "two", data);
		try {
			const original = (await lstat(b.path)).ino;
			const local = new NativeObjectDedup();
			expect(await local.run(b.stores, new Map([[b.objects, undefined]]), true)).toContain("已共享 0 个对象");
			const copy = Buffer.from(data);
			copy[copy.length - 1] ^= 1;
			await writeFile(a.path, copy);
			expect(await b.sweep(true)).toContain("已共享 0 个对象");
			await writeFile(a.path, data);
			const alias = join(a.root, "alias");
			await link(a.path, alias);
			expect(await b.sweep(true)).toContain("已共享 0 个对象");
			await unlink(a.path);
			await symlink(alias, a.path);
			expect(await b.sweep(true)).toContain("已共享 0 个对象");
			expect((await lstat(b.path)).ino).toBe(original);
			expect((await readdir(b.objects)).length).toBe(1);
			await b.verify();
			const redirected = join(b.stores, "0".repeat(64));
			await symlink(a.objects, redirected);
			await expect(local.run(b.stores, new Map([[redirected, undefined]]), true)).rejects.toThrow("快照目录已变化");
		} finally { await Promise.all([a.discovery.dispose(), b.discovery.dispose()]); }
	});

	it("旧助手跳过；中途取消后只清理已停止助手自己的暂存对象", async (ctx) => {
		const { sessionDir } = await createTempRoot();
		if (!await supported(sessionDir)) return ctx.skip();
		const stores = join(sessionDir, ".pi-undo", "stores"), db = join(stores, "test");
		await mkdir(db, { recursive: true });
		const old = join(sessionDir, "helper");
		await writeFile(old, "#!/bin/sh\necho '{\"ok\":true,\"capabilities\":[]}'\n", { mode: 0o700 });
		const targets = new Map([[db, undefined]]);
		expect(await new NativeObjectDedup(undefined, old).run(stores, targets, true)).toContain("已跳过去重");
		const dedup = new NativeObjectDedup();
		await dedup.run(stores, new Map(), false);
		const other = ".pi-undo-cow-" + "0".repeat(32);
		await writeFile(join(db, other), "保留");
		vi.spyOn(processes, "runSupervisedProcess").mockImplementation(async ({ args }) => {
			await writeFile(join(db, ".pi-undo-cow-" + args[6]), "临时克隆");
			return { outcome: "cancelled", code: null, stopped: true, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
		});
		await expect(dedup.run(stores, targets, true)).rejects.toMatchObject({ code: "operation_cancelled" });
		expect(await readdir(db)).toEqual([other]);
	});

	it("助手未确认退出不能降级为成功", async (ctx) => {
		const { sessionDir } = await createTempRoot();
		if (!await supported(sessionDir)) return ctx.skip();
		const stores = join(sessionDir, ".pi-undo", "stores"), db = join(stores, "test");
		await mkdir(db, { recursive: true });
		const dedup = new NativeObjectDedup();
		await dedup.run(stores, new Map(), false);
		vi.spyOn(processes, "runSupervisedProcess").mockResolvedValue({
			outcome: "timeout", code: null, stopped: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
		});
		await expect(dedup.run(stores, new Map([[db, undefined]]), true)).rejects.toMatchObject({ code: "git_termination_failed" });
	});
});

describe.skipIf(process.platform === "darwin" || process.env.PI_UNDO_DISABLE_NATIVE === "1")("本地卷跨会话共享", () => {
	it.for(["git", "files"])("%s 并发空闲维护只共享历史，重新打开和删除对端不影响读取", async (backend, ctx) => {
		const { sessionDir } = await createTempRoot();
		const volume = await volumeCapabilities(sessionDir);
		if (volume.sharing !== "link") return ctx.skip();
		const data = randomBytes(1024 * 1024);
		const group = await Promise.all(["A", "B", "C"].map(name => fixture(sessionDir, backend, name, data, name === "C")));
		const [a, b, c] = group;
		const metadata = () => Promise.all(group.map(item => lstat(item.path, { bigint: true })));
		try {
			await Promise.all(group.map(item => item.store.maintain(item.topology, async () => false)));
			expect(new Set((await metadata()).map(s => s.ino)).size).toBe(3);
			await Promise.all(group.map(item => item.store.maintain(item.topology, async () => true)));
			const shared = await metadata();
			expect(new Set(shared.map(s => s.ino)).size).toBe(1);
			expect(shared[0]!.nlink).toBe(4n);
			await writeFile(join(c!.topology.workspaceIdentity, "资源"), "外部改写");
			if (backend === "git") {
				const compact = new SnapshotStore({ storeRoot: a!.root, compactMinLooseObjects: 1, compactMinAgeMs: 0 });
				await compact.maintain(a!.topology, async () => true);
				expect((await metadata())[0]!.nlink).toBe(4n);
			}
			await Promise.all(group.map(item => item.verify()));
			await rm(a!.root, { recursive: true });
			await rm(b!.root, { recursive: true });
			await c!.verify();
		} finally { await Promise.all(group.map(item => item.discovery.dispose())); }
	});

	it.for(["git", "files"])("%s 全局预演不登记，旧对象执行后不重复计数", async (backend, ctx) => {
		const { sessionDir } = await createTempRoot();
		if ((await volumeCapabilities(sessionDir)).sharing !== "link") return ctx.skip();
		const data = randomBytes(64 * 1024);
		const a = await fixture(sessionDir, backend, "A", data), b = await fixture(sessionDir, backend, "B", data);
		try {
			expect(await deduplicateSessions(sessionDir, false, () => true)).toContain("预计可共享 1 个对象");
			await expect(lstat(join(sessionDir, ".pi-undo-cas-v1"))).rejects.toMatchObject({ code: "ENOENT" });
			expect(await deduplicateSessions(sessionDir, true, () => true)).toContain("已共享 1 个对象");
			expect(await optimizeSessions(sessionDir, true, () => true)).toContain("已共享 0 个对象");
			expect((await lstat(a.path, { bigint: true })).ino).toBe((await lstat(b.path, { bigint: true })).ino);
			await a.verify(); await b.verify();
		} finally { await Promise.all([a.discovery.dispose(), b.discovery.dispose()]); }
	});
});

it("禁用助手时跳过去重，旧对象仍可验证，不建立硬链接或共享索引", async () => {
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	const { sessionDir } = await createTempRoot();
	const t = await fixture(sessionDir, "files", "A", randomBytes(256 * 1024));
	try {
		const original = await lstat(t.path);
		expect(await t.sweep(true)).toContain("已跳过去重");
		expect(await deduplicateSessions(sessionDir, true, () => true)).toContain("已跳过去重");
		await t.store.maintain(t.topology, async () => true);
		expect((await lstat(t.path)).ino).toBe(original.ino);
		expect((await lstat(t.path)).nlink).toBe(1);
		await t.verify();
	} finally { await t.discovery.dispose(); }
});
