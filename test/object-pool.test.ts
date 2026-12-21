import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checksum } from "../src/encoding.ts";
import { cloneHistory } from "../src/history-copy.ts";
import * as platform from "../src/platform-fs.ts";
import { managedSlot, releaseSlots, shareObjects, sweepPoolShard, type ManagedSlots } from "../src/object-pool.ts";
import { StorageSweep } from "../src/storage-maintenance.ts";
import { historyInventory } from "../src/orphaned-history.ts";
import * as volumes from "../src/volume-capabilities.ts";

const roots: string[] = [];
const copy = async (from: string, to: string) => {
	await copyFile(from, to, constants.COPYFILE_EXCL);
	return true;
};
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture(sharing: volumes.Sharing = "clone") {
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "0");
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-cas-")));
	roots.push(root);
	const sessions = join(root, "sessions"), bytes = randomBytes(160 * 1024), id = checksum(bytes);
	const device = (await lstat(root, { bigint: true })).dev;
	vi.spyOn(volumes, "volumeCapabilities").mockResolvedValue({ device, name: sharing === "link" ? "ext4" : "xfs", sharing });
	const slot = join(sessions, ".pi-undo-cas-v1", id.slice(0, 2), id);
	const member = async (name: string) => {
		const dir = join(sessions, name, ".pi-undo", "files-v1", "stores", "a".repeat(64), "blobs");
		await mkdir(dir, { recursive: true });
		const file = join(dir, id);
		await writeFile(file, bytes, { mode: 0o600 });
		const run = async (materialize = copy) => (await shareObjects(sessions, new Map([[dir, new Set([id])]]), { materialize }))?.count ?? 0;
		return { dir, file, run };
	};
	const a = await member("--a--"), b = await member("--b--");
	return { a, b, sessions, id, bytes, slot, member };
}

it("按地址找到另一会话，克隆后不依赖来源或索引；过期索引可重建", async () => {
	const { a, b, member, bytes, slot } = await fixture();
	expect(await a.run()).toBe(0);
	const inode = (await lstat(b.file, { bigint: true })).ino;
	expect(await b.run()).toBe(1);
	expect((await lstat(b.file, { bigint: true })).ino).not.toBe(inode);
	await rm(a.file);
	expect(await b.run()).toBe(0);
	expect(await (await member("--c--/parent/agent/run-2")).run()).toBe(1);
	await rm(slot + ".ref");
	expect((await readFile(b.file)).equals(bytes)).toBe(true);
});

it("同名异内容、暂存中断及不支持克隆均不能替换目标", async () => {
	const { a, b, bytes } = await fixture();
	await a.run();
	const before = (await lstat(b.file, { bigint: true })).ino;
	expect(await b.run(async () => false)).toBe(0);
	expect(await b.run(async (_, stage) => { await writeFile(stage, randomBytes(bytes.length), { mode: 0o600 }); return true; })).toBe(0);
	await writeFile(a.file, randomBytes(bytes.length));
	expect(await b.run()).toBe(0);
	expect((await lstat(b.file, { bigint: true })).ino).toBe(before);
	expect((await readFile(b.file)).equals(bytes)).toBe(true);
});

it("并发登记只保留一个 inode，重启后从会话独立读取，最后一个引用释放时回收池", async () => {
	const { a, b, bytes, member, slot } = await fixture("link");
	const c = await member("--a--/parent/agent/run-2");
	const results = await Promise.all([a.run(), b.run(), c.run()]);
	expect(results.reduce((a, b) => a + b)).toBe(2);
	const meta = await lstat(slot, { bigint: true });
	expect(meta.nlink).toBe(4n);
	for (const m of [a, b, c]) {
		const s = await lstat(m.file, { bigint: true });
		expect(s.ino).toBe(meta.ino);
		expect(await managedSlot(m.file, s)).toBe(slot);
		expect((await readFile(m.file)).equals(bytes)).toBe(true);
		const sweep = new StorageSweep();
		await sweep.consider(m.file);
		expect(await sweep.finish(true)).toContain("1 项");
		await expect(lstat(m.file)).rejects.toMatchObject({ code: "ENOENT" });
	}
	await expect(lstat(slot)).rejects.toMatchObject({ code: "ENOENT" });
});

it("同批次可释放同一对象的多个引用，仍拒绝回收中途替换的文件", async () => {
	const { a, b, bytes, slot, member } = await fixture("link");
	const c = await member("--c--");
	const sweep = new StorageSweep();
	for (const item of [a, b, c]) await item.run();
	for (const item of [a, b]) await sweep.consider(item.file);
	expect(await sweep.finish(true)).toContain("2 项，逻辑大小");
	expect((await lstat(slot)).nlink).toBe(2);
	expect((await readFile(c.file)).equals(bytes)).toBe(true);
	const changed = new StorageSweep();
	await changed.consider(c.file);
	await rm(c.file);
	await writeFile(c.file, bytes, { mode: 0o600 });
	await expect(changed.finish(true)).rejects.toThrow("共享对象已变化");
	expect((await lstat(c.file)).nlink).toBe(1);
});

it("拒绝用户文件链接及未经登记的硬链接；同名损坏、跨卷和关闭加速保持独立", async () => {
	const { a, b, bytes, member, slot } = await fixture("link");
	const outside = join(roots[0]!, "outside");
	await link(a.file, outside);
	await a.run();
	await expect(lstat(slot)).rejects.toMatchObject({ code: "ENOENT" });
	const sweep = new StorageSweep();
	await sweep.consider(a.file);
	expect(await sweep.finish(true)).toContain("0 项");
	await b.run();
	const c = await member("--c--");
	await writeFile(slot, randomBytes(bytes.length));
	expect(await c.run()).toBe(0);
	expect((await readFile(outside)).equals(bytes)).toBe(true);
	expect((await readFile(c.file)).equals(bytes)).toBe(true);
	expect((await lstat(c.file)).nlink).toBe(1);
	vi.mocked(volumes.volumeCapabilities).mockResolvedValue({ device: -1n, name: "ext4", sharing: "link" });
	await expect(c.run()).rejects.toThrow("目录身份");
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	expect(await c.run()).toBe(0);
});

it.for([false, true])("原子替换边界中断后两库可读，重试不重复共享：已替换 %s", async published => {
	const { a, b, bytes, slot } = await fixture("link");
	await a.run();
	const before = await lstat(b.file, { bigint: true });
	const move = vi.spyOn(platform, "renamePrivate").mockImplementationOnce(async (from, to) => {
		if (published) await rename(from, to);
		throw new Error("模拟替换边界中断");
	});
	await b.run();
	expect(move).toHaveBeenCalledOnce();
	const anchor = await lstat(slot, { bigint: true });
	expect((await lstat(b.file, { bigint: true })).ino).toBe(published ? anchor.ino : before.ino);
	expect(anchor.nlink).toBe(published ? 3n : 2n);
	for (const item of [a, b]) expect((await readFile(item.file)).equals(bytes)).toBe(true);
	expect(await b.run()).toBe(published ? 0 : 1);
	expect((await lstat(slot)).nlink).toBe(3);
});

it("手动删除历史和发布中断后，仅回收已过期的孤立对象及同池暂存名", async () => {
	const { a, b, sessions, slot, bytes } = await fixture("link");
	await a.run(); await b.run();
	const stage = join(dirname(slot), ".stage-00000000-0000-4000-8000-000000000000");
	await link(slot, stage);
	await rm(a.file);
	await sweepPoolShard(sessions);
	expect((await lstat(stage)).isFile()).toBe(true);
	vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 86400000);
	await sweepPoolShard(sessions);
	await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" });
	expect((await readFile(b.file)).equals(bytes)).toBe(true);
	await rm(b.file);
	await sweepPoolShard(sessions);
	await expect(lstat(slot)).rejects.toMatchObject({ code: "ENOENT" });
});

it("Git 松散对象能跨库共享；其他会话释放链接不破坏换库回执", async () => {
	const { sessions, bytes } = await fixture("link");
	const id = "d".repeat(40);
	const db = async (project: string) => {
		const root = join(sessions, project, ".pi-undo", "stores", "b".repeat(64));
		const objects = join(root, "roots", "c".repeat(64), "git", "objects");
		const path = join(objects, id.slice(0, 2), id.slice(2));
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, bytes, { mode: 0o444 });
		await shareObjects(sessions, new Map([[objects, new Set([id])]]));
		return { root, path };
	};
	const a = await db("--a--"), before = await historyInventory(a.root);
	const b = await db("--b--");
	expect((await lstat(a.path)).nlink).toBe(3);
	expect(await historyInventory(a.root)).toEqual(before);
	await rm(b.path);
	expect(await historyInventory(a.root)).toEqual(before);
	vi.spyOn(platform, "onApfs").mockResolvedValue(false);
	const stage = join(dirname(dirname(a.root)), ".file-history-" + "0".repeat(24));
	const copy = join(stage, "stores", "b".repeat(64));
	await mkdir(dirname(copy), { recursive: true });
	await cloneHistory(a.root, copy);
	expect((await lstat(a.path)).nlink).toBe(3);
	const archived = await historyInventory(copy);
	await rename(copy, join(stage, "switching"));
	expect(await historyInventory(join(stage, "switching"))).toEqual(archived);
	const retired = join(dirname(a.root), ".retired-" + "b".repeat(64) + "-00000000-0000-4000-8000-000000000000");
	const slots: ManagedSlots = new Map();
	await rename(a.root, retired);
	expect(await historyInventory(retired, false, undefined, false, undefined, slots)).toEqual(before);
	expect(slots.size).toBe(1);
	const slot = [...slots.keys()][0]!;
	await rm(retired, { recursive: true });
	await releaseSlots(slots);
	expect((await lstat(slot)).nlink).toBe(2);
	await rm(stage, { recursive: true });
	await releaseSlots(slots);
	await expect(lstat(slot)).rejects.toMatchObject({ code: "ENOENT" });
});

it("自定义会话、重定向池和越界索引均不能用作来源", async () => {
	const { a, b, member, slot, sessions } = await fixture();
	const publish = vi.fn(copy);
	await (await member("custom")).run(publish);
	await expect(lstat(slot + ".ref")).rejects.toMatchObject({ code: "ENOENT" });
	await a.run();
	await writeFile(slot + ".ref", JSON.stringify("../--a--/outside"));
	await b.run(publish);
	const pool = dirname(dirname(slot));
	await rm(pool, { recursive: true });
	await symlink(dirname(sessions), pool, "junction");
	await b.run(publish);
	expect(publish).not.toHaveBeenCalled();
});
