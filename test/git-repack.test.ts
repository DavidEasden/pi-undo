import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, statfs, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";

import { loosePath, MiB, useful } from "../src/git-object-analysis.ts";
import { repackGit, repackStats } from "../src/git-repack.ts";
import { transactionPath } from "../src/git-repack-transaction.ts";
import { maintainSessions } from "../src/global-history-dedup.ts";
import { gitHelper } from "../src/native-git-delta.ts";
import { withRecoveryBudget } from "../src/operation-context.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { closeHarness, createHarness, createTempRoot, setUpRun } from "./pi-sdk.fixture.ts";

const faults = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...fs,
		statfs: async (path: string, opts?: { bigint?: boolean }) => {
			const stat = await fs.statfs(path, opts);
			return faults.full && opts?.bigint ? { ...stat, bavail: 0n } : stat;
		},
	};
});

afterEach(() => { faults.full = false; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function versions(size: number) {
	const temp = await createTempRoot();
	const storeRoot = join(temp.sessionDir, "--history--", ".pi-undo");
	const discovery = new RootDiscovery();
	const fresh = () => new SnapshotStore({ storeRoot, discovery, sessionsRoot: temp.sessionDir });
	const store = fresh();
	const file = join(temp.workspace, "data.bin");
	const previous = randomBytes(size);
	await writeFile(file, previous);
	const a = await store.capture(await discovery.discover(temp.workspace));
	const current = Buffer.from(previous);
	current.fill(0, 100000, 110000);
	await writeFile(file, current);
	const b = await store.capture(await discovery.discover(temp.workspace));
	const ids = await Promise.all([a, b].map(async (m) => (await store.listTree(m.manifestId, "."))[0]!.blobId!));
	const stores = join(storeRoot, "stores");
	const roots = join(stores, (await readdir(stores))[0]!, "roots");
	const git = join(roots, (await readdir(roots))[0]!, "git"), objects = join(git, "objects");
	const pack = join(objects, "pack");
	const cmd = (args: string[], input?: string) => execFileSync("git", ["--git-dir", git, ...args], { input, encoding: "utf8" }).trim();
	const list = () => cmd(["cat-file", "--batch-check", "--batch-all-objects"]).split("\n").sort();
	const trees = new Set([a.roots[0]!.treeId!, b.roots[0]!.treeId!]);
	const run = async (execute: boolean, memory = 512) => {
		const stats = repackStats();
		await repackGit(objects, trees, execute ? "collect" : "preview", memory, stats);
		return stats;
	};
	const makePack = async (id: string) => {
		const hash = cmd(["-c", "pack.writeReverseIndex=true", "pack-objects", "-q", join(pack, "pack")], id + "\n");
		cmd(["index-pack", "--verify", join(pack, "pack-" + hash + ".pack")]);
		await unlink(loosePath(objects, id));
	};
	return { ...temp, a, b, trees, objects, file, previous, current, ids, pack, discovery, fresh, cmd, list, run, makePack };
}

async function canPack() {
	const temp = await createTempRoot();
	return process.platform !== "darwin" || (await statfs(temp.root)).type !== 0x1a || !!await gitHelper(temp.root);
}

it("收益门槛要求至少 8 MiB，且至少 5% 或 64 MiB", () => {
	expect(useful(15 * MiB, 8 * MiB)).toBe(false);
	expect(useful(160 * MiB, 152 * MiB)).toBe(true);
	expect(useful(200 * MiB, 192 * MiB)).toBe(false);
	expect(useful(2000 * MiB, 1936 * MiB)).toBe(true);
});

it("全局命令只接受明确组合；预演不发布，普通深度打包保留孤立对象和跨包历史", async (ctx) => {
	const f = await versions(10 * MiB);
	ctx.onTestFinished(() => f.discovery.dispose());
	const orphan = f.cmd(["hash-object", "-w", "--stdin"], "不在历史树中");
	for (const id of f.ids) await f.makePack(id);
	const before = f.list(), initial = await readdir(f.pack);
	const session = join(f.sessionDir, "--caller--");
	vi.stubEnv("PI_CODING_AGENT_DIR", f.root);
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	const caller = join(f.root, "caller");
	await mkdir(caller);
	const h = await createHarness({ ...f, workspace: caller, sessionManager: SessionManager.create(caller, session) });
	try {
		const run = async (args: string) => { await h.session.prompt(args); return h.notices.at(-1)?.text; };
		for (const flags of ["--repack", "--deep --all", "--optimize --deep", "--all --repack --deep", "--optimize --all --memory 512",
			"--repack --all --memory", "--repack --all --memory 16", "--all --repack --memory 4097", "--all --repack --memory 512 --memory 128"]) {
			expect(await run("/undo-gc " + flags)).toContain("用法");
		}
		const usage = await run("/undo-storage --all");
		expect(usage).toContain("包 2 个");
		expect(usage).not.toContain("共享 0 个对象");
		expect(usage).toContain("已用差量的对象 0 个");
		if (!await canPack()) return;
		expect(await run("/undo-gc --memory 512 --all --repack --dry-run")).toContain("预计可重打包 1 批");
		expect(await readdir(f.pack)).toEqual(initial);
		expect(await run("/undo-gc --all --optimize --deep")).toContain("已重打包 1 批");
		expect(f.list()).toEqual(before);
		expect(f.cmd(["cat-file", "blob", orphan])).toBe("不在历史树中");
		expect((await readdir(f.pack)).filter((v) => v.endsWith(".pack"))).toHaveLength(1);
		expect(await run("/undo-gc --repack --all")).toContain("已重打包 0 批");
		expect(await run("/undo-storage --all")).toContain("已用差量的对象 1 个");
		for (const m of [f.a, f.b]) await f.fresh().assertComplete(m.manifestId);
	} finally { await closeHarness(h, session); }
});

it("发布后取消保留原始对象；预演不收尾，重跑重新验包再回收副本", async (ctx) => {
	if (!await canPack()) return ctx.skip();
	const f = await versions(10 * MiB);
	ctx.onTestFinished(() => f.discovery.dispose());
	const list = f.list();
	const abort = new AbortController();
	await expect(withRecoveryBudget(() => f.run(true), {
		signal: abort.signal, onProgress: (phase) => { if (phase.includes("已发布")) abort.abort(); },
	})).rejects.toMatchObject({ code: "operation_cancelled" });
	const intent = join(transactionPath(f.objects), "intent.json");
	expect((await lstat(intent)).isFile()).toBe(true);
	for (const id of f.ids) expect((await lstat(loosePath(f.objects, id))).isFile()).toBe(true);
	expect((await f.run(false)).skipped).toBe(1);
	expect(f.list()).toEqual(list);
	await f.run(true);
	await expect(lstat(intent)).rejects.toMatchObject({ code: "ENOENT" });
	for (const id of f.ids) await expect(lstat(loosePath(f.objects, id))).rejects.toMatchObject({ code: "ENOENT" });
	expect(f.list()).toEqual(list);
});

it("缺失的树引用、重定向或特殊包不参与回收；繁忙库不进入深度处理", async (ctx) => {
	const f = await versions(MiB);
	ctx.onTestFinished(() => f.discovery.dispose());
	const loose = loosePath(f.objects, f.ids[0]!);
	const before = await readFile(loose);
	expect(await maintainSessions("deep-all", f.sessionDir, true, () => false)).toContain("待恢复 1");
	const keep = join(f.pack, "pack-" + "0".repeat(40) + ".keep");
	await writeFile(keep, "");
	expect((await f.run(true)).skipped).toBe(1);
	await unlink(keep);
	await unlink(loose);
	await expect(f.run(true)).rejects.toThrow("缺失");
	if (process.platform !== "win32") {
		await symlink(f.file, loose);
		await expect(f.run(true)).rejects.toThrow("类型");
		await unlink(loose);
	}
	await writeFile(loose, before);
	await writeFile(join(dirname(f.objects), "commondir"), f.workspace);
	await expect(f.run(true)).rejects.toThrow("独立裸库");
	expect((await readFile(loose)).equals(before)).toBe(true);
});

it("预算不足、磁盘不足或隔离校验失败均不替换任何源对象", async (ctx) => {
	if (!await canPack()) return ctx.skip();
	const f = await versions(10 * MiB);
	ctx.onTestFinished(() => f.discovery.dispose());
	const list = f.list();
	expect((await f.run(true, 128)).limited).toBeGreaterThan(0);
	faults.full = true;
	expect((await f.run(true)).limited).toBeGreaterThan(0);
	faults.full = false;
	const stage = transactionPath(f.objects);
	await expect(withRecoveryBudget(() => f.run(true), {
		onProgress: (phase) => {
			if (!phase.includes("隔离校验")) return;
			const idx = readdirSync(stage).find((n) => n.endsWith(".idx"))!;
			unlinkSync(join(stage, idx));
			writeFileSync(join(stage, idx), "损坏");
		},
	})).rejects.toThrow("校验失败");
	expect(f.list()).toEqual(list);
	expect(await readdir(f.pack)).toEqual([]);
	await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" });
});

it("发布后进程被强制终止，重启 Pi 自动收尾并能用真实命令撤销、重做", async (ctx) => {
	if (process.platform === "win32" || !await canPack()) return ctx.skip();
	const f = await versions(10 * MiB);
	ctx.onTestFinished(() => f.discovery.dispose());
	vi.stubEnv("PI_CODING_AGENT_DIR", f.root);
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", "1");
	const session = join(f.sessionDir, "--history--");
	const h = await createHarness({ ...f, sessionManager: SessionManager.create(f.workspace, session) });
	let file: string;
	try {
		setUpRun(h.faux, "data.bin", "新版", "完成");
		await h.session.prompt("替换文件");
		expect(h.runtime().controller.history().undoCount).toBe(1);
		file = h.session.sessionFile!;
	} finally { await closeHarness(h, session); }
	const list = f.list();
	const worker = spawnSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", `
		import { repackGit, repackStats } from ${JSON.stringify(new URL("../src/git-repack.ts", import.meta.url).href)};
		import { withRecoveryBudget } from ${JSON.stringify(new URL("../src/operation-context.ts", import.meta.url).href)};
		await withRecoveryBudget(() => repackGit(${JSON.stringify(f.objects)}, new Set(${JSON.stringify([...f.trees])}), "collect", 512, repackStats()),
			{ onProgress: (phase) => { if (phase.includes("已发布")) process.kill(process.pid, "SIGKILL"); } });
	`], { encoding: "utf8", timeout: 45_000, env: { ...process.env, TMPDIR: f.root } });
	expect(worker.signal, worker.stderr).toBe("SIGKILL");
	const stage = transactionPath(f.objects);
	expect((await lstat(join(stage, "intent.json"))).isFile()).toBe(true);
	const restarted = await createHarness({ ...f, sessionManager: SessionManager.open(file) });
	try {
		await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" });
		expect(f.list()).toEqual(list);
		await restarted.session.prompt("/undo");
		expect((await readFile(f.file)).equals(f.current), restarted.notices.at(-1)?.text).toBe(true);
		await restarted.session.prompt("/redo");
		expect(await readFile(f.file, "utf8")).toBe("新版");
	} finally { await closeHarness(restarted, session); }
}, 120_000);

it("能流式读取 Git 自身生成的旧式双对象差量包，禁用助手时仍能走原始 Git 读取", async (ctx) => {
	const temp = await createTempRoot();
	if (!await gitHelper(temp.root)) return ctx.skip();
	const f = await versions(33 * MiB);
	ctx.onTestFinished(() => f.discovery.dispose());
	const hash = f.cmd(["-c", "core.bigFileThreshold=64m", "pack-objects", "-q", "--delta-base-offset", join(f.pack, "pack")],
		f.ids.join("\n") + "\n");
	expect(f.cmd(["verify-pack", "-v", join(f.pack, "pack-" + hash + ".idx")])).toContain("chain length = 1");
	for (const id of f.ids) await unlink(loosePath(f.objects, id));
	const store = f.fresh();
	for (const m of [f.a, f.b]) {
		const entry = (await store.listTree(m.manifestId, "."))[0]!;
		const blob = await store.streamBlob(m.manifestId, ".", entry);
		expect(blob).toBeDefined();
		await blob!.close();
	}
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	await f.fresh().assertComplete(f.b.manifestId, ["data.bin"]);
}, 120_000);

it("流式单层差量包与 Git 互验，重新打开后逐项 WAL 双向恢复；损坏时拒绝继续", async (ctx) => {
	const temp = await createTempRoot();
	if (!await gitHelper(temp.root)) return ctx.skip();
	const f = await versions(33 * MiB);
	ctx.onTestFinished(() => f.discovery.dispose());
	await f.makePack(f.ids[0]!);
	const before = f.list();
	const stats = await f.run(true);
	expect(stats.pairs).toBe(1);
	expect(stats.saved).toBeGreaterThan(30 * MiB);
	expect(f.list()).toEqual(before);
	const idx = join(f.pack, (await readdir(f.pack)).find((v) => v.endsWith(".idx"))!);
	expect(f.cmd(["verify-pack", "-v", idx])).toContain("chain length = 1");
	const readBatch = vi.spyOn(SnapshotStore.prototype, "readBlob");
	for (const [source, target, expected] of [[f.b, f.a, f.previous], [f.a, f.b, f.current]] as const) {
		const store = f.fresh();
		const engine = new RestoreEngine({ workspaceRoot: f.workspace, store, discovery: f.discovery });
		const plan = await engine.plan(source, target, ["data.bin"]);
		expect((await engine.apply(plan, target)).code).toBe("ok");
		expect((await readFile(f.file)).equals(expected)).toBe(true);
	}
	expect(readBatch).not.toHaveBeenCalled();
	const handle = await open(idx.replace(/\.idx$/, ".pack"), "r+");
	try { await handle.write(Buffer.from("FAIL"), 0, 4, 4096); } finally { await handle.close(); }
	await expect(f.fresh().assertComplete(f.a.manifestId, ["data.bin"])).rejects.toThrow();
	expect((await readFile(f.file)).equals(f.current)).toBe(true);
}, 120_000);
