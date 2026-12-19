import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checksum } from "../src/encoding.ts";
import { loosePath } from "../src/git-object-analysis.ts";
import { transactionPath } from "../src/git-repack-transaction.ts";
import { maintainSessions } from "../src/global-history-dedup.ts";
import { probeNativeCapability } from "../src/native-capabilities.ts";
import { nativeExecutable } from "../src/native-restore.ts";
import { withRecoveryBudget } from "../src/operation-context.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { createTempRoot } from "./pi-sdk.fixture.ts";

const fork = "2026-09-18T13-23-12-784Z_12345678-1234-1234-1234-123456789abc/forks";
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

async function setup() {
	const { root, sessionDir } = await createTempRoot();
	vi.stubEnv("TMPDIR", root);
	const large = randomBytes(32768), small = Array.from({ length: 16 }, () => randomBytes(512));
	const build = async (name: string, nested = "", extra = 0, size = 512) => {
		const workspace = join(root, name), storeRoot = join(sessionDir, "--" + name + "--", nested, ".pi-undo");
		await mkdir(workspace);
		await mkdir(storeRoot, { recursive: true });
		await writeFile(join(workspace, "large"), large);
		await writeFile(join(workspace, "skip.zip"), randomBytes(512));
		for (const [i, data] of small.entries()) await writeFile(join(workspace, "file-" + i), size === 512 ? data : randomBytes(size));
		for (let i = 0; i < extra; i++) await writeFile(join(workspace, "extra-" + i), randomBytes(256));
		const discovery = new RootDiscovery();
		const fresh = () => new SnapshotStore({ storeRoot, sessionsRoot: sessionDir });
		const manifest = await fresh().capture(await discovery.discover(workspace)).finally(() => discovery.dispose());
		const child = async (dir: string) => join(dir, (await readdir(dir))[0]!);
		const store = await child(join(storeRoot, "stores"));
		const objects = join(await child(join(store, "roots")), "git", "objects");
		const git = (...args: string[]) => execFileSync("git", ["--git-dir", dirname(objects), ...args], { encoding: "utf8" }).trim();
		const tree = manifest.roots[0]!.treeId!;
		const id = (file: string) => git("rev-parse", tree + ":" + file);
		const list = () => git("cat-file", "--batch-all-objects", "--batch-check").split("\n").sort();
		const packs = async () => (await readdir(join(objects, "pack"))).filter(n => n.endsWith(".pack"));
		const verify = async () => {
			const store = fresh();
			await store.assertComplete(manifest.manifestId);
			expect(Buffer.from(await store.readBlob(manifest.manifestId, ".", id("large"), "large"))).toEqual(large);
			if (size === 512) expect(Buffer.from(await store.readBlob(manifest.manifestId, ".", id("file-0"), "file-0"))).toEqual(small[0]);
		};
		return { storeRoot, workspace, store, objects, packs, list, verify, git,
			blob: loosePath(objects, id("file-0")), large: loosePath(objects, id("large")), compressed: loosePath(objects, id("skip.zip")) };
	};
	const run = (execute: boolean, exclude?: string, ready = (_root: string) => true) =>
		maintainSessions("physical-all", sessionDir, execute, ready, undefined, 128, true, undefined, undefined, exclude);
	const exe = nativeExecutable();
	const enabled = exe && process.platform === "darwin" && process.env.PI_UNDO_DISABLE_NATIVE !== "1" &&
		(await statfs(root)).type === 0x1a && await probeNativeCapability(exe, "dedup-pool-v2", root);
	return { build, run, root, sessionDir, enabled };
}

it("仅枚举标准主会话、数字子代理和标准分叉；排除目录、链接和活动登记，无原生助手时不写入", async () => {
	const { build, run, root, sessionDir } = await setup();
	const a = await build("one"), b = await build("two", "parent/agent/run-0"), c = await build("three", fork);
	await build("four", "bad/forks");
	await build("FoXiT");
	await symlink(dirname(a.storeRoot), join(sessionDir, "--linked--"));
	const registry = join(root, "pi-undo-workspaces-v1");
	await mkdir(registry);
	await writeFile(join(registry, "sessions-" + "0".repeat(64) + ".json"), JSON.stringify({ active: [{ store: checksum(c.storeRoot) }] }));
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	const before = [a, b, c].map(f => f.list());
	const result = await run(true, "foxit");
	expect(result).toContain("3 个会话目录");
	expect(result).toContain("繁忙 1");
	expect(result).toContain("不支持 2");
	expect(result).toContain("dedup-pool-v2");
	expect([a, b, c].map(f => f.list())).toEqual(before);
	expect(await a.packs()).toEqual([]);
});

describe.skipIf(process.platform !== "darwin")("APFS 物理优化", () => {
	it("按共同持有集合和各库余项独立打包；共享大小对象，保留孤立对象、清单和可恢复性", async ctx => {
		const { build, run, enabled } = await setup();
		if (!enabled) return ctx.skip();
		const a = await build("one", "", 10), b = await build("two", "parent/agent/run-0", 10), c = await build("three", fork, 10);
		const untouched = await build("foxit");
		const orphan = a.git("hash-object", "-w", join(untouched.workspace, "skip.zip"));
		const all = [a, b, c], before = all.map(f => f.list());
		const manifests = async () => Promise.all(all.map(async f => {
			const dir = join(f.store, "manifests");
			return readFile(join(dir, (await readdir(dir))[0]!));
		}));
		const original = await manifests();
		const inodes = () => Promise.all(all.map(async f => (await lstat(f.large)).ino));
		const old = await inodes();
		await rm(b.workspace, { recursive: true });
		const preview = await run(false, "FOXIT");
		expect(preview).toContain("6 包（含索引）");
		expect(preview).toContain("同摘要新包分配量");
		expect(preview).toContain("预计可共享 2 个松散对象");
		expect(preview).not.toContain("核验或处理失败");
		expect(await inodes()).toEqual(old);
		expect(await Promise.all(all.map(f => f.packs()))).toEqual([[], [], []]);
		const report = await run(true, "FOXIT");
		expect(report).toContain("已共享 2 个松散对象、2 个完整包");
		expect(report).toMatch(/共享目标原独占分配量 [1-9]/);
		expect(report).toContain("跳过已压缩格式 3 个");
		expect(await untouched.packs()).toEqual([]);
		expect(await manifests()).toEqual(original);
		expect(all.map(f => f.list())).toEqual(before);
		expect(a.git("cat-file", "-t", orphan)).toBe("blob");
		const packs = await Promise.all(all.map(f => f.packs()));
		const common = packs[0]!.filter(p => packs.every(list => list.includes(p)));
		expect(common).toHaveLength(1);
		for (const f of all) {
			const pack = join(f.objects, "pack", common[0]!);
			expect((await lstat(pack)).nlink).toBe(1);
			expect((await lstat(f.compressed)).isFile()).toBe(true);
			await expect(lstat(f.blob)).rejects.toMatchObject({ code: "ENOENT" });
			await f.verify();
		}
		const repeat = await run(true, "foxit");
		expect(repeat).toContain("已打包 0 个小对象");
		expect(repeat).toContain("已共享 0 个松散对象、0 个完整包");
		await rm(a.storeRoot, { recursive: true });
		await b.verify();
		await c.verify();
	});

	it("跳过没有分配收益、正在使用和已共享的小对象；二次取锁后继续核对状态", async ctx => {
		const { build, run, enabled, root } = await setup();
		if (!enabled) return ctx.skip();
		const a = await build("full", "", 0, 3970), b = await build("stale"), c = await build("shared");
		const original = [a, b, c].map(f => f.list());
		const peer = join(root, "clone");
		execFileSync("cp", ["-c", c.blob, peer]);
		let visits = 0;
		const report = await run(true, undefined, path => path !== b.storeRoot || ++visits === 1);
		expect(report).toContain("收益不足 1 批");
		expect(report).toContain("保留共享或无法确认独占的小对象 1 个");
		expect(await a.packs()).toEqual([]);
		expect(await b.packs()).toEqual([]);
		expect(await c.packs()).toHaveLength(1);
		expect(await readFile(c.blob)).toEqual(await readFile(peer));
		expect([a, b, c].map(f => f.list())).toEqual(original);
	});

	it("试打包完成后出现共享对端时保留原件，不遗留暂存或计入收益", async ctx => {
		const { build, run, enabled, root } = await setup();
		if (!enabled) return ctx.skip();
		const a = await build("race"), before = a.list(), peer = join(root, "peer");
		let visits = 0;
		const result = await run(true, undefined, () => {
			if (++visits === 3) execFileSync("cp", ["-c", a.blob, peer]);
			return true;
		});
		expect(result).toContain("独占状态变化，保留 1 批");
		expect(result).toContain("已打包 0 个小对象");
		expect(await a.packs()).toEqual([]);
		await expect(lstat(transactionPath(a.objects))).rejects.toMatchObject({ code: "ENOENT" });
		expect(a.list()).toEqual(before);
		expect(await readFile(a.blob)).toEqual(await readFile(peer));
	});

	it("预演不收尾，发布中断后重跑核验原包并完成替换；源对象变化时拒绝打包", async ctx => {
		const { build, run, enabled, root } = await setup();
		if (!enabled) return ctx.skip();
		const a = await build("history"), before = a.list();
		const abort = new AbortController();
		await expect(withRecoveryBudget(() => run(true), {
			signal: abort.signal, onProgress: phase => { if (phase.includes("已发布")) abort.abort(); },
		})).rejects.toMatchObject({ code: "operation_cancelled" });
		const intent = join(transactionPath(a.objects), "intent.json");
		const bytes = await readFile(intent);
		expect(await run(false)).toContain("上次维护尚未收尾");
		expect(await readFile(intent)).toEqual(bytes);
		await run(true);
		await expect(lstat(intent)).rejects.toMatchObject({ code: "ENOENT" });
		expect(a.list()).toEqual(before);
		await a.verify();

		const b = await build("changing");
		const backup = join(root, "backup");
		const old = await lstat(b.blob);
		await writeFile(backup, await readFile(b.blob), { mode: 0o444 });
		let visits = 0;
		const ready = (path: string) => {
			if (path === b.storeRoot && ++visits === 2) renameSync(backup, b.blob);
			return true;
		};
		expect(await run(true, "history", ready)).toContain("核验或处理失败");
		expect((await lstat(b.blob)).ino).not.toBe(old.ino);
		expect(await b.packs()).toEqual([]);
		await b.verify();
	});
});
