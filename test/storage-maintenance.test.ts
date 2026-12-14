import { lstat, mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { storageUsage, StorageSweep } from "../src/storage-maintenance.ts";
import { closeHarness, createFreshHarness, createHarness, createTempRoot, readValue, setUpRun } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.unstubAllEnvs(); });

it("超出存储预算只提醒，手动清理尊重较长保留期，错误设置拒绝执行", async () => {
	const { root } = await createTempRoot();
	const file = join(root, "cache");
	await writeFile(file, Buffer.alloc(1024 * 1024 + 1));
	await age(file);
	vi.stubEnv("PI_UNDO_STORAGE_BUDGET_MIB", "1");
	expect(await storageUsage(root)).toContain("超出 1 B");
	vi.stubEnv("PI_UNDO_GC_MIN_AGE_DAYS", "14");
	const sweep = new StorageSweep(Date.now());
	await sweep.consider(file);
	expect(await sweep.finish(true)).toContain("已清理 0 项");
	expect((await lstat(file)).size).toBe(1024 * 1024 + 1);
	vi.stubEnv("PI_UNDO_GC_MIN_AGE_DAYS", "0");
	expect(() => new StorageSweep(Date.now())).toThrow("正整数");
});

async function age(path: string) {
	const old = new Date(Date.now() - 9 * 86400_000);
	await utimes(path, old, old);
}

it.for(["git", "files"])("%s 只删除过期孤立对象，保留备份、已发布的对象和最近写入", async (backend) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness();
	try {
		await h.session.prompt("/undo-gc --dry-run");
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

		await h.session.prompt("/undo-storage");
		expect(h.notices.at(-1)?.text).toContain("恢复备份 6 B");
		await h.session.prompt("/undo-gc --dry-run");
		expect(h.notices.at(-1)?.text).toContain("预计可清理 1 项，共 6 B");
		await h.session.prompt("/undo-gc --invalid");
		expect(await readFile(orphan, "utf8")).toBe("unused");
		await h.session.prompt("/undo-gc");
		expect(h.notices.at(-1)?.text).toContain("已清理 1 项，共 6 B");
		await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
		for (const path of [backup, recent]) expect(await readFile(path, "utf8")).toBe("unused");
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
		await h.session.prompt("/redo");
		expect(await readValue(temp.workspace)).toBe("已写");

		await writeFile(orphan, "unused");
		await age(orphan);
		const damaged = join(dir, "manifests", "0".repeat(64) + ".json");
		await writeFile(damaged, "{}");
		await h.session.prompt("/undo-gc");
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
		await current.session.prompt("/undo-gc");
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

it("清理前发现对象已经替换则停止", async () => {
	const { root } = await createTempRoot();
	const file = join(root, "cache");
	await writeFile(file, "old");
	await age(file);
	const sweep = new StorageSweep(Date.now());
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
		await h.session.prompt("/undo-gc");
		expect(h.notices.at(-1)?.text).toContain("存储操作停止");
		await h.session.prompt("/undo-storage");
		expect(h.notices.at(-1)?.text).toContain("跳过 1 项");
	} finally { await closeHarness(h, temp.sessionDir); }
});
