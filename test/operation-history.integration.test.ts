import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";

import { measureFileHistory } from "../scripts/file-history.ts";
import { prepareCheckpointDiff } from "../src/diff-view.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { JournalStore } from "../src/journal.ts";
import { blobId } from "../src/operation-delta.ts";
import { MAX_DEPTH, OPERATIONS } from "../src/operation-history.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { privateGit } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, setUpRun } from "./pi-sdk.fixture.ts";

// 缩小延迟阈值，避免让 SDK 把超长工具参数当作需要压缩的对话。
vi.mock("../src/git-object-analysis.ts", async importOriginal => ({
	...await importOriginal<typeof import("../src/git-object-analysis.ts")>(), LARGE_BLOB: 8192,
}));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function fixture() {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", "0");
	const { workspace, sessionDir, agentDir } = await createTempRoot();
	const storeRoot = join(sessionDir, ".pi-undo"), path = join(workspace, "value.txt");
	const open = (file?: string) => createHarness({ workspace, agentDir, tools: ["write"],
		sessionManager: file ? SessionManager.open(file) : SessionManager.create(workspace, sessionDir) });
	const close = (h: Awaited<ReturnType<typeof open>>) => closeHarness(h, sessionDir);
	const write = async (h: Awaited<ReturnType<typeof open>>, value: string) => {
		setUpRun(h.faux, "value.txt", value, "完成");
		await h.session.prompt("写入");
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		expect(cp?.changedPaths, JSON.stringify(h.notices).slice(-400)).toEqual(["value.txt"]);
		return cp;
	};
	async function locate(id: string) {
		const stores = join(storeRoot, "stores");
		for (const name of await readdir(stores)) {
			const file = join(stores, name, "manifests", id + ".json");
			const bytes = await readFile(file).catch(() => undefined);
			if (!bytes) continue;
			const roots = join(stores, name, "roots");
			const git = join(roots, (await readdir(roots))[0]!, "git");
			const exists = (oid: string) => {
				try { execFileSync("git", [...privateGit(git), "cat-file", "-e", oid], { stdio: "pipe" }); return true; }
				catch { return false; }
			};
			return { file, bytes, log: JSON.parse(bytes.toString()), exists, git };
		}
		throw new Error("未找到清单");
	}
	return { open, close, write, path, workspace, sessionDir, locate, fresh: () => new SnapshotStore({ storeRoot }) };
}

it("临时库首次创建失败后，同轮重新初始化且不丢后续观察", async () => {
	const t = await fixture(), store = t.fresh();
	const discovery = new RootDiscovery();
	try {
		await writeFile(t.path, "原始");
		const topology = await discovery.discover(t.workspace);
		// 让系统临时目录指向不存在的路径，模拟临时卷在首批观察时短暂不可用。
		for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, join(t.workspace, "未挂载"));
		const results = await Promise.allSettled([store.observe(topology, undefined, {}), store.observe(topology, undefined, {})]);
		expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
		vi.unstubAllEnvs();
		const first = await store.observe(topology, undefined, {});
		await writeFile(t.path, "新版本");
		const second = await store.observe(topology, undefined, {});
		expect(first.manifestId).not.toBe(second.manifestId);
		expect(await store.isObservation(first.manifestId)).toBe(true);
		expect(await store.isObservation(second.manifestId)).toBe(true);
	} finally { vi.unstubAllEnvs(); await store.discardObservations(); await discovery.dispose(); }
});

it("连续修改只持久化一份基线，重启后可跨轮撤销、重做，拒绝损坏的补丁", async () => {
	const t = await fixture();
	const body = randomBytes(3072).toString("hex") + "\n";
	await writeFile(t.path, body);
	let h = await t.open();
	try {
		const first = await t.write(h, body + "甲");
		const last = await t.write(h, body + "甲乙");
		expect(last.beforeManifestId).toBe(first.afterManifestId);
		const { file, bytes, log, exists, git } = await t.locate(last.afterManifestId);
		expect(log).toMatchObject({ format: OPERATIONS, depth: 2, steps: [{ path: "value.txt", kind: "append" }] });
		expect(bytes.length).toBeLessThan(4096);
		expect(exists(blobId(Buffer.from(body)))).toBe(true);
		for (const suffix of ["甲", "甲乙"]) expect(exists(blobId(Buffer.from(body + suffix)))).toBe(false);
		const session = h.session.sessionFile!;
		await t.close(h);
		expect(await measureFileHistory(t.sessionDir)).toMatchObject({ rebuilt: 2, skipped: {}, blobs: 3 });
		expect(exists(blobId(Buffer.from(body + "甲乙")))).toBe(false);
		const warm = t.fresh(), oid = blobId(Buffer.from(body));
		const base = join(git, "objects", oid.slice(0, 2), oid.slice(2)), original = await readFile(base);
		await warm.readBlob(last.afterManifestId, ".", log.steps[0].after.objectId, "value.txt");
		await unlink(base);
		await expect(warm.assertComplete(last.afterManifestId)).rejects.toThrow();
		await writeFile(base, original);
		const { digest: _, ...broken } = log;
		broken.steps[0].delta.data = "";
		await writeFile(file, canonicalJson({ ...broken, digest: checksum(canonicalJson(broken)) }));
		await expect(t.fresh().assertComplete(last.afterManifestId)).rejects.toThrow();
		await writeFile(file, bytes);
		h = await t.open(session);
		for (const [cmd, suffix] of [["/undo", "甲"], ["/undo", ""], ["/redo", "甲"], ["/redo", "甲乙"]]) {
			await h.session.prompt(cmd);
			expect((await readFile(t.path, "utf8")) === body + suffix, JSON.stringify(h.notices).slice(-400)).toBe(true);
		}
	} finally { await t.close(h); }
});

it("超过链长限制时重新保存独立基线，最早和最新版本均可重放", async () => {
	const t = await fixture(), store = t.fresh(), discovery = new RootDiscovery();
	const scope = ["value.txt"];
	try {
		const topology = await discovery.discover(t.workspace);
		let prior, first;
		await writeFile(t.path, "0");
		for (let i = 1; i <= MAX_DEPTH + 1; i++) {
			const before = await store.observe(topology, scope, {});
			await writeFile(t.path, String(i));
			const after = await store.observe(topology, scope, {});
			const base = await store.persistObservation(before, scope, { reuse: prior });
			const saved = await store.persistObservation(after, scope, { base });
			const { log } = await t.locate(saved.manifestId);
			expect(log.depth).toBe(i > MAX_DEPTH ? 1 : i);
			if (i > MAX_DEPTH) expect(store.isOperation(base)).toBe(false);
			first ??= saved.manifestId;
			prior = saved.manifestId;
			await store.discardObservations();
		}
		await t.fresh().assertComplete(first!);
		await t.fresh().assertComplete(prior!);
	} finally { await store.discardObservations(); await discovery.dispose(); }
});

it.skipIf(process.platform === "win32")("已有增量后只改执行位，不落盘中间正文，重启仍验证上游补丁", async () => {
	const t = await fixture(), store = t.fresh(), discovery = new RootDiscovery();
	const scope = ["value.txt"], content = Buffer.from("原文追加");
	try {
		const topology = await discovery.discover(t.workspace);
		await writeFile(t.path, "原文", { mode: 0o644 });
		const base = await store.persistObservation(await store.observe(topology, scope, {}), scope);
		await writeFile(t.path, content);
		const middle = await store.persistObservation(await store.observe(topology, scope, {}), scope, { base });
		await chmod(t.path, 0o755);
		const saved = await store.persistObservation(await store.observe(topology, scope, {}), scope, { base: middle });
		await store.discardObservations();
		const { log, exists } = await t.locate(saved.manifestId);
		expect(log.steps).toMatchObject([{ kind: "chmod", reuse: true }]);
		expect(exists(blobId(content))).toBe(false);
		const fresh = t.fresh();
		await fresh.assertComplete(saved.manifestId);
		expect(Buffer.from(await fresh.readBlob(saved.manifestId, ".", blobId(content), "value.txt"))).toEqual(content);
		await unlink((await t.locate(middle.manifestId)).file);
		await expect(fresh.assertComplete(saved.manifestId)).rejects.toThrow();
	} finally { await store.discardObservations(); await discovery.dispose(); }
});

it("二进制只写修改块，删除和改名记入同一操作表", async () => {
	const t = await fixture(), store = t.fresh(), discovery = new RootDiscovery();
	const blob = randomBytes(512 * 1024), other = join(t.workspace, "other"), renamed = join(t.workspace, "renamed");
	await writeFile(t.path, blob); await writeFile(other, "旧名");
	const scope = ["other", "renamed", "value.txt"];
	try {
		const topology = await discovery.discover(t.workspace);
		const before = await store.observe(topology, scope, {});
		blob[673] ^= 1;
		await writeFile(t.path, blob); await unlink(other); await writeFile(renamed, "旧名");
		const after = await store.observe(topology, scope, {});
		const base = await store.persistObservation(before, scope);
		const saved = await store.persistObservation(after, scope, { base });
		await store.discardObservations();
		const { log, exists } = await t.locate(saved.manifestId);
		expect(log.steps.map((s: { kind: string }) => s.kind)).toEqual(["delete", "rename", "binary"]);
		expect(exists(blobId(blob))).toBe(false);
		const fresh = t.fresh();
		await fresh.assertComplete(saved.manifestId);
		expect(Buffer.from(await fresh.readBlob(saved.manifestId, ".", blobId(blob), "value.txt")).equals(blob)).toBe(true);
		await expect(fresh.readBlob(saved.manifestId, ".", blobId(blob), "other")).rejects.toThrow();
	} finally { await store.discardObservations(); await discovery.dispose(); }
});

it("大文件延迟重做：外部覆盖、删除和同字节重建均不认领为原文件", async () => {
	const t = await fixture();
	let h = await t.open();
	try {
		const content = "x".repeat(8192), cp = await t.write(h, content);
		const { log, exists } = await t.locate(cp.afterManifestId);
		const file = h.session.sessionFile!;
		await t.close(h); h = await t.open(file);
		for (const value of ["外部写入", null, content]) {
			if (value === null) await unlink(t.path);
			else await writeFile(t.path, value);
			await h.session.prompt("/undo");
			expect(h.notices.at(-1)?.text).toContain("write_conflict");
			if (value === null) await expect(readFile(t.path)).rejects.toMatchObject({ code: "ENOENT" });
			else expect(await readFile(t.path, "utf8")).toBe(value);
			expect(exists(log.steps[0].after.objectId)).toBe(false);
			expect(h.runtime().controller.history().undoCount).toBe(1);
		}
	} finally { await t.close(h); }
});

it("大文件延迟重做：首次撤销先备份，日志中断后现场完整，重启可重做", async () => {
	const t = await fixture();
	let h = await t.open();
	try {
		const content = "x".repeat(8192), cp = await t.write(h, content);
		const { log, exists } = await t.locate(cp.afterManifestId);
		expect(log).toMatchObject({ format: OPERATIONS, steps: [{ kind: "create", deferred: true }] });
		const id = log.steps[0].after.objectId;
		expect(exists(id)).toBe(false);
		expect((await (await prepareCheckpointDiff(t.fresh(), cp)).loadAll())[0]?.status).toBe("added");
		const file = h.session.sessionFile!;
		await t.close(h);
		expect(await measureFileHistory(t.sessionDir)).toMatchObject({ skipped: { deferred: 1 }, blobs: 0 });
		h = await t.open(file);
		// 在原文件上恢复内容，不要把删除后重建的另一个文件当作延迟备份来源。
		await writeFile(t.path, "外部写入"); await writeFile(t.path, content);
		const fault = vi.spyOn(JournalStore.prototype, "prepare").mockRejectedValueOnce(new Error("模拟事务落盘失败"));
		await h.session.prompt("/undo");
		expect(fault, JSON.stringify(h.notices).slice(-400)).toHaveBeenCalled();
		fault.mockRestore();
		expect(exists(id)).toBe(true);
		expect(blobId(await readFile(t.path))).toBe(id);
		await t.close(h);
		expect(await measureFileHistory(t.sessionDir)).toMatchObject({ rebuilt: 1, skipped: {}, blobs: 1 });
		h = await t.open(file);
		await h.session.prompt("/undo");
		await expect(readFile(t.path)).rejects.toMatchObject({ code: "ENOENT" });
		await t.close(h); h = await t.open(file);
		await h.session.prompt("/redo");
		expect(blobId(await readFile(t.path))).toBe(id);
	} finally { await t.close(h); }
});
