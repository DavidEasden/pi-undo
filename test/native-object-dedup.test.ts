import { randomBytes } from "node:crypto";
import { chmod, link, lstat, mkdir, readdir, readFile, rm, statfs, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import * as processes from "../src/git-runner.ts";
import { probeNativeCapability } from "../src/native-capabilities.ts";
import { NativeObjectDedup } from "../src/native-object-dedup.ts";
import { nativeExecutable } from "../src/native-restore.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { createTempRoot } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function supported(root: string) {
	const executable = nativeExecutable();
	return process.platform === "darwin" && process.env.PI_UNDO_DISABLE_NATIVE !== "1" && executable &&
		(await statfs(root)).type === 0x1a && await probeNativeCapability(executable, "dedup-objects-v1", root);
}

async function fixture(sessions: string, backend: string, project: string, data: Buffer) {
	const root = join(sessions, "--" + project + "--", ".pi-undo"), workspace = join(dirname(sessions), project);
	await mkdir(workspace); await mkdir(root, { recursive: true });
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
	return { root, path, objects, stores, store, topology, discovery, sweep, verify };
}

describe.skipIf(process.platform !== "darwin")("APFS 私有对象共享", () => {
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

it("禁用助手时跳过去重，旧对象仍可验证，不建立硬链接或共享索引", async () => {
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	const { sessionDir } = await createTempRoot();
	const t = await fixture(sessionDir, "files", "A", randomBytes(256 * 1024));
	try {
		const original = await lstat(t.path);
		expect(await t.sweep(true)).toContain("已跳过去重");
		await t.store.maintain(t.topology, async () => true);
		expect((await lstat(t.path)).ino).toBe(original.ino);
		expect((await lstat(t.path)).nlink).toBe(1);
		await t.verify();
	} finally { await t.discovery.dispose(); }
});
