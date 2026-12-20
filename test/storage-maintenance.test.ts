import { link, lstat, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { StorageSweep } from "../src/storage-maintenance.ts";
import { WorkspaceLock } from "../src/workspace-lock.ts";
import { closeHarness, createFreshHarness, createHarness, createTempRoot, readValue, setUpRun } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.unstubAllEnvs(); });

async function age(path: string) {
	const old = new Date(Date.now() - 9 * 86400_000);
	await utimes(path, old, old);
}

it.for(["git", "files"])("%s 新旧孤立对象都能立即清理，保留备份和已发布的对象", async (backend) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness();
	try {
		await h.session.prompt("/undo-compact --gc --dry-run");
		expect(h.notices.at(-1)?.text).toContain("预计可清理 0 项");
		setUpRun(h.faux, "value.txt", "已写", "完成");
		await h.session.prompt("写文件");
		const root = join(temp.sessionDir, ".pi-undo");
		const stores = join(root, backend === "files" ? "files-v1" : "", "stores");
		const dir = join(stores, (await readdir(stores))[0]!);
		const roots = join(dir, "roots");
		const objects = backend === "files" ? join(dir, "blobs")
			: join(roots, (await readdir(roots))[0]!, "git", "objects");
		const shard = backend === "files" ? objects : join(objects, "ab");
		await mkdir(shard, { recursive: true });
		const orphan = join(shard, "1".repeat(backend === "files" ? 64 : 38));
		const recent = join(shard, "2".repeat(backend === "files" ? 64 : 38));
		const backup = join(root, "recovery-backup", "snapshot");
		await mkdir(join(root, "recovery-backup"), { recursive: true });
		for (const file of await readdir(objects, { recursive: true })) {
			const path = join(objects, file);
			if ((await lstat(path)).isFile()) await age(path);
		}
		for (const path of [orphan, backup, recent]) await writeFile(path, "unused");
		await age(backup);
		await age(orphan);

		await h.session.prompt("/undo-compact --usage");
		expect(h.notices.at(-1)?.text).toContain("恢复备份 6 B");
		expect(h.notices.at(-1)?.text).not.toMatch(/预算|超出/);
		await h.session.prompt("/undo-compact --gc --dry-run");
		const candidates = [orphan, recent];
		if ((await readdir(dir)).includes("leaf-cache.json")) candidates.push(join(dir, "leaf-cache.json"));
		const sizes = await Promise.all(candidates.map(async (path) => (await lstat(path)).size));
		const report = candidates.length + " 项，共 " + sizes.reduce((sum, size) => sum + size, 0) + " B";
		expect(h.notices.at(-1)?.text).toContain("预计可清理 " + report);
		await h.session.prompt("/undo-compact --invalid");
		expect(await readFile(orphan, "utf8")).toBe("unused");
		await h.session.prompt("/undo-compact --gc");
		expect(h.notices.at(-1)?.text).toContain("已清理 " + report);
		for (const path of candidates) await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(backup, "utf8")).toBe("unused");
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
		await h.session.prompt("/redo");
		expect(await readValue(temp.workspace)).toBe("已写");

		await writeFile(orphan, "unused");
		await age(orphan);
		const damaged = join(dir, "manifests", "0".repeat(64) + ".json");
		await writeFile(damaged, "{}");
		await h.session.prompt("/undo-compact --gc");
		expect(h.notices.at(-1)?.text).toContain("存储操作停止");
		expect(await readFile(orphan, "utf8")).toBe("unused");
	} finally { await closeHarness(h, temp.sessionDir); }
});

it.for(["git", "files"])("%s 新会话清理后，旧会话仍能重做和再次撤回", async (backend) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: owner } = await createFreshHarness();
	const { workspace, sessionDir, agentDir } = temp;
	let current: typeof owner | undefined, resumed: typeof owner | undefined;
	try {
		setUpRun(owner.faux, "value.txt", "历史版本", "完成");
		await owner.session.prompt("改文件");
		await owner.session.prompt("/undo");
		const original = owner.session.sessionFile!;
		await closeHarness(owner, sessionDir);
		const stores = join(sessionDir, ".pi-undo", backend === "files" ? "files-v1" : "", "stores");
		for (const name of await readdir(stores, { recursive: true })) {
			const file = join(stores, name);
			if ((await lstat(file)).isFile()) await age(file);
		}
		current = await createHarness({ workspace, agentDir, sessionManager: SessionManager.create(workspace, sessionDir) });
		await current.session.prompt("/undo-compact --gc");
		expect(current.notices.at(-1)?.text).toContain("已清理");
		await closeHarness(current, sessionDir);
		resumed = await createHarness({ workspace, agentDir, sessionManager: SessionManager.open(original) });
		await resumed.session.prompt("/redo");
		expect(await readValue(workspace)).toBe("历史版本");
		await resumed.session.prompt("/undo");
		expect(await readValue(workspace)).toBe("before\n");
	} finally {
		for (const h of [resumed, current, owner]) if (h) await closeHarness(h, sessionDir);
	}
});

async function gitFiles(root: string) {
	const stores = join(root, "stores");
	const dir = join(stores, (await readdir(stores))[0]!);
	const roots = join(dir, "roots");
	const objects = join(roots, (await readdir(roots))[0]!, "git", "objects");
	const shard = join(objects, "ab"), pack = join(objects, "pack");
	await mkdir(shard, { recursive: true });
	const old = [join(pack, "tmp_pack_1Bc45D"), join(shard, "tmp_obj_abc123")];
	const keep = [join(pack, "tmp_pack_abcdef"), join(pack, "tmp_pack_abc123.extra"), join(shard, "tmp_pack_123456"),
		join(pack, "tmp_obj_123456"), join(pack, "pack-" + "a".repeat(40) + ".pack"), join(shard, "tmp_obj_0fC09t")];
	for (const path of [...old, ...keep]) {
		await writeFile(path, "abc");
		if (path !== keep[0]) await age(path);
	}
	await link(keep.at(-1)!, join(dir, "链接"));
	if (process.platform !== "win32") await symlink(keep[0]!, join(pack, "tmp_pack_aabbcc"));
	return { dir, objects, keep, old };
}

it("仅回收匹配目录和名称的过期临时文件，预演、无效参数和非目标文件都不写入", async () => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	const { temp, harness: h } = await createFreshHarness();
	try {
		setUpRun(h.faux, "value.txt", "新版", "完成");
		await h.session.prompt("改文件");
		const t = await gitFiles(join(temp.sessionDir, ".pi-undo"));
		for (const flags of ["--temp --manifests", "--temp --temp", "--dry-run --dry-run", "--dedup --temp", "--dedup --manifests", "--dedup --dedup"]) {
			await h.session.prompt("/undo-compact " + flags);
			expect(h.notices.at(-1)?.text).toContain("用法");
		}
		await h.session.prompt("/undo-compact --dedup --dry-run");
		expect(h.notices.at(-1)?.text).toMatch(/预计可共享 0 个对象|已跳过去重/);
		await h.session.prompt("/undo-compact --temp --dry-run");
		expect(h.notices.at(-1)?.text).toContain("Git 临时文件 2 项，6 B");
		await h.session.prompt("/undo-compact --gc --dry-run");
		expect(h.notices.at(-1)?.text).toContain("Git 临时文件 2 项，6 B");
		for (const f of t.old) expect(await readFile(f, "utf8")).toBe("abc");
		await h.session.prompt("/undo-compact --temp");
		expect(h.notices.at(-1)?.text).toContain("已清理 2 项，共 6 B");
		for (const f of t.old) await expect(lstat(f)).rejects.toMatchObject({ code: "ENOENT" });
		for (const f of t.keep) expect(await readFile(f, "utf8")).toBe("abc");
	} finally { await closeHarness(h, temp.sessionDir); }
});

it("真实会话在结算后自动清理过期临时文件，不执行常规对象回收", async () => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	const { temp, harness: h } = await createFreshHarness();
	try {
		setUpRun(h.faux, "value.txt", "新版", "完成");
		await h.session.prompt("改文件");
		const t = await gitFiles(join(temp.sessionDir, ".pi-undo"));
		const object = join(t.objects, "ab", "e".repeat(38));
		await writeFile(object, "正式对象");
		await vi.waitFor(async () => {
			for (const f of t.old) await expect(lstat(f)).rejects.toMatchObject({ code: "ENOENT" });
		}, { timeout: 5000 });
		for (const f of t.keep) expect(await readFile(f, "utf8")).toBe("abc");
		expect(await readFile(object, "utf8")).toBe("正式对象");
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
	} finally { await closeHarness(h, temp.sessionDir); }
});

it("无清单时只核验当前根的临时文件；维护必须过门禁且与捕获共用锁", async () => {
	const { workspace, sessionDir, agentDir } = await createTempRoot();
	const discovery = new RootDiscovery(), lock = new WorkspaceLock();
	try {
		const topology = await discovery.discover(workspace);
		const store = new SnapshotStore({ storeRoot: sessionDir, discovery, lock });
		await store.capture(topology);
		const t = await gitFiles(sessionDir);
		await rm(join(t.dir, "manifests"), { recursive: true });
		const object = join(t.objects, "ab", "e".repeat(38));
		await writeFile(object, "正式对象"); await age(object);
		expect(await store.sweepObjects(agentDir, true, Date.now() + 5000)).toContain("已清理 0 项");
		expect(await store.sweepObjects(workspace, false, Date.now() + 5000)).toContain("Git 临时文件 2 项");
		const pin = join(t.dir, "pins", "遗留引用");
		await mkdir(join(t.dir, "pins"), { recursive: true });
		await writeFile(pin, "不可核验");
		expect(await store.sweepObjects(workspace, true, Date.now() + 5000, "temp")).toContain("已清理 0 项");
		await rm(pin);
		await store.maintain(topology, async () => false);
		for (const f of t.old) expect(await readFile(f, "utf8")).toBe("abc");
		const lease = await lock.acquire("snapshot-store:" + join(sessionDir, "stores"));
		try {
			await expect(store.sweepObjects(workspace, true, Date.now() + 100, "temp")).rejects.toMatchObject({ code: "lock_timeout" });
		} finally { await lease.release(); }
		const guard = vi.fn(async () => true);
		await store.maintain(topology, guard);
		await store.maintain(topology, guard);
		expect(guard).toHaveBeenCalledOnce();
		for (const f of t.old) await expect(lstat(f)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(object, "utf8")).toBe("正式对象");
		for (const f of t.keep) expect(await readFile(f, "utf8")).toBe("abc");
	} finally { await discovery.dispose(); }
});

it("清理前发现对象已经替换则停止", async () => {
	const { root } = await createTempRoot();
	const file = join(root, "cache");
	await writeFile(file, "old");
	const sweep = new StorageSweep();
	await sweep.consider(file);
	await writeFile(file, "new");
	await expect(sweep.finish(true)).rejects.toThrow("变化");
	expect(await readFile(file, "utf8")).toBe("new");
});

it.skipIf(process.platform === "win32")("私有目录内的链接不能成为清理范围", async () => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "files");
	const { temp, harness: h } = await createFreshHarness();
	try {
		const root = join(temp.sessionDir, ".pi-undo");
		await symlink(temp.workspace, join(root, "files-v1"));
		await h.session.prompt("/undo-compact --gc");
		expect(h.notices.at(-1)?.text).toContain("存储操作停止");
		await h.session.prompt("/undo-compact --usage");
		expect(h.notices.at(-1)?.text).toContain("跳过 1 项");
	} finally { await closeHarness(h, temp.sessionDir); }
});
