import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";

import { prepareCheckpointDiff } from "../src/diff-view.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { loosePath, MiB } from "../src/git-object-analysis.ts";
import { maintainSessions } from "../src/global-history-dedup.ts";
import { treeObjectClosure } from "../src/path-snapshot.ts";
import { measureStorage } from "../src/storage-maintenance.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { closeHarness, createHarness, createTempRoot, readValue } from "./pi-sdk.fixture.ts";

const faults = vi.hoisted(() => ({ stopAtLink: 0, afterLast: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return { ...fs, rename: async (src: string, dest: string) => {
		if (faults.stopAtLink && dest.includes("/manifests/") && (await fs.lstat(dest).catch(() => undefined)) &&
			!--faults.stopAtLink && !faults.afterLast) throw new Error("模拟切换清单时中断");
		await fs.rename(src, dest);
		if (faults.afterLast && dest.includes("/manifests/") && !faults.stopAtLink) {
			faults.afterLast = false;
			throw new Error("模拟切换完成后中断");
		}
	} };
});

afterEach(() => { faults.stopAtLink = 0; faults.afterLast = false; vi.restoreAllMocks(); vi.unstubAllEnvs(); });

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

async function legacy(child = false) {
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", "1");
	const { workspace, agentDir } = await createTempRoot();
	const sessions = join(agentDir, "sessions");
	const dir = join(sessions, "--project--", child ? "parent/child/run-0" : "");
	await mkdir(dir, { recursive: true });
	const extra = join(workspace, "素材.zip"), bytes = randomBytes(MiB);
	await writeFile(extra, bytes);
	await writeFile(join(workspace, "value.txt"), "before\n");
	const open = (file?: string) => createHarness({ workspace, agentDir, tools: ["write", "bash"],
		sessionManager: file ? SessionManager.open(file) : SessionManager.create(workspace, dir) });
	const h = await open();
	try {
		h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "test -f value.txt && wc -c < value.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "value.txt", content: "修改" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("完成"),
		]);
		await h.session.prompt("执行命令并修改");
		const cp = h.runtime().controller.listCheckpoints().at(-1)!;
		expect(cp?.changedPaths, JSON.stringify(h.notices)).toEqual(["value.txt"]);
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
			const hash = execFileSync("git", ["--git-dir", git, "-c", "pack.writeReverseIndex=true",
				"pack-objects", "-q", join(objects, "pack", "pack")], { input: ids.join("\n") + "\n", encoding: "utf8" }).trim();
			for (const oid of ids) await unlink(loosePath(objects, oid));
			return hash;
		};
		return { cp, root, base, file, dir, open, store, workspace, extra, bytes, id, objects, slim, pack, files, git, sessions };
	} catch (e) { await closeHarness(h, dir); throw e; }
}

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
