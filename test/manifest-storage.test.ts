import { link, lstat, mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import * as atomic from "../src/atomic-fs.ts";
import { canonicalJson } from "../src/encoding.ts";
import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import { PROOF_DIRECTORY } from "../src/manifest-storage.ts";
import type { ManifestId, SnapshotManifest } from "../src/model.ts";
import { currentOperationContext } from "../src/operation-context.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { closeHarness, createFreshHarness, createHarness, createTempRoot, readValue, setUpRun, type SdkHarness, type TempRoot } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function ignored(workspace: string) {
	await writeFile(join(workspace, ".gitignore"), "*.log\n");
	await Promise.all(Array.from({ length: 128 }, (_, i) =>
		writeFile(join(workspace, "忽略-" + "a".repeat(70) + i + ".log"), "忽略内容")));
}

async function fixture(backend = "git") {
	const { workspace, sessionDir } = await createTempRoot();
	await ignored(workspace);
	const files = backend === "files";
	const discovery = files ? new FilesystemDiscovery() : new RootDiscovery();
	const topology = await discovery.discover(workspace);
	const open = () => discovery instanceof FilesystemDiscovery ? new FilesystemSnapshotStore(sessionDir, discovery)
		: new SnapshotStore({ storeRoot: sessionDir, discovery });
	const store = open();
	const first = await store.capture(topology);
	const stores = join(sessionDir, files ? "files-v1" : "", "stores");
	const dir = join(stores, (await readdir(stores))[0]!);
	const path = (m: SnapshotManifest) => join(dir, "manifests", m.manifestId + ".json");
	const proofs = join(dir, PROOF_DIRECTORY);
	const proof = join(proofs, (await readdir(proofs))[0]!);
	return { store, open, workspace, discovery, topology, first, path, proofs, proof, dir };
}

it.for(["git", "files"])("%s 重复观察复用清单但不复用对象身份；文件变更共享路径，忽略路径变化生成新证明", async (backend) => {
	const t = await fixture(backend);
	try {
		const { store, first, topology } = t;
		expect(first.roots[0]!.ignoredPresentPaths).toHaveLength(128);
		expect((await lstat(t.path(first))).size + (await lstat(t.proof)).size).toBeLessThan(Buffer.byteLength(canonicalJson(first)) / 3);
		const duplicate = await store.capture(topology);
		expect(duplicate).not.toBe(first);
		expect(duplicate).toEqual(first);
		expect(await readdir(join(t.dir, "manifests"))).toHaveLength(1);
		await writeFile(join(t.workspace, "新文件"), "不同内容");
		const changed = await store.capture(topology);
		expect(changed.manifestId).not.toBe(first.manifestId);
		expect(await readdir(t.proofs)).toHaveLength(1);
		await writeFile(join(t.workspace, "多一个.log"), "忽略");
		const more = await store.capture(topology);
		expect(more.manifestId).not.toBe(changed.manifestId);
		expect(await readdir(t.proofs)).toHaveLength(2);
		const orphan = join(t.proofs, "a".repeat(64) + ".gz");
		await writeFile(orphan, "未发布");
		await store.sweepObjects(t.workspace, true, Date.now() + 5000);
		await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
		const restarted = t.open();
		for (const m of [first, changed, more]) {
			expect(await restarted.loadManifest(m.manifestId)).toEqual(m);
			await restarted.assertComplete(m.manifestId);
		}
	} finally { await t.discovery.dispose(); }
});

it("压缩对象损坏不能被热缓存掩盖，也不会在 GC 时误删其他证明", async () => {
	const t = await fixture();
	try {
		const id = t.first.manifestId;
		const bytes = await readFile(t.proof);
		const orphan = join(t.proofs, "b".repeat(64) + ".gz");
		await writeFile(orphan, "保留");
		bytes[bytes.length - 1] ^= 1;
		await writeFile(t.proof, bytes);
		for (const s of [t.store, t.open()]) for (const immutable of [true, false]) {
			await expect(s.loadManifest(id, { immutable })).rejects.toMatchObject({ code: "manifest_invalid" });
		}
		await expect(t.store.sweepObjects(t.workspace, true, Date.now() + 5000)).rejects.toThrow();
		expect(await readFile(orphan, "utf8")).toBe("保留");
		await unlink(t.proof);
		await expect(t.store.loadManifest(id, { immutable: true })).rejects.toMatchObject({ code: "manifest_invalid" });
	} finally { await t.discovery.dispose(); }
});

it("外部引用必须是摘要且解压大小有界，不能通过替换有效对象绕过清单校验", async () => {
	const t = await fixture();
	try {
		const path = t.path(t.first);
		const disk = JSON.parse(await readFile(path, "utf8"));
		const root = disk.manifest.roots[0], ref = root.ignoredPresentPaths;
		await writeFile(join(t.workspace, "变化.log"), "内容");
		const other = await t.store.capture(t.topology);
		const valid = JSON.parse(await readFile(t.path(other), "utf8")).manifest.roots[0].ignoredPresentPaths;
		for (const bad of [{ ...ref, gzip: "../对象" }, { ...ref, bytes: ref.bytes - 1 }, { ...ref, bytes: 2 ** 30 }, valid]) {
			root.ignoredPresentPaths = bad;
			await writeFile(path, JSON.stringify(disk));
			await expect(t.store.loadManifest(t.first.manifestId)).rejects.toMatchObject({ code: "manifest_invalid" });
		}
	} finally { await t.discovery.dispose(); }
});

it.skipIf(process.platform === "win32")("对象目录重定向时拒绝读取和发布，外部文件不变", async () => {
	const t = await fixture();
	try {
		const target = join(t.workspace, "其他");
		await mkdir(target);
		await rm(t.proofs, { recursive: true });
		await symlink(target, t.proofs);
		await expect(t.store.loadManifest(t.first.manifestId)).rejects.toThrow();
		await expect(t.open().capture(t.topology)).rejects.toThrow();
		expect(await readdir(target)).toEqual([]);
	} finally { await t.discovery.dispose(); }
});

it("迁移最后一步清单发生变化则停止；失败不破坏旧格式，重试保持同 ID 和 pin", async () => {
	const t = await fixture();
	try {
		const path = t.path(t.first);
		const original = canonicalJson(t.first);
		await writeFile(path, original);
		await rm(t.proofs, { recursive: true });
		await t.store.pin(t.first.manifestId, "session:1");
		const compact = () => t.store.sweepObjects(t.workspace, true, Date.now() + 5000, "compact");
		const stage = atomic.stageJsonReplacement;
		const spy = vi.spyOn(atomic, "stageJsonReplacement").mockImplementationOnce(async (...args) => {
			const staged = await stage(...args);
			await writeFile(path, original + "\n");
			return staged;
		});
		await expect(compact()).rejects.toThrow("变化");
		spy.mockRestore();
		expect(await readFile(path, "utf8")).toBe(original + "\n");
		expect(await t.open().loadManifest(t.first.manifestId)).toEqual(t.first);
		const alias = join(t.dir, "别名");
		await link(path, alias);
		expect(await compact()).toContain("已压缩 0 份");
		await unlink(alias);
		expect(await compact()).toContain("已压缩 1 份");
		expect(await compact()).toContain("已压缩 0 份");
		expect(await readdir(join(t.dir, "pins"))).toEqual([t.first.manifestId + ".json"]);
		expect(await t.open().loadManifest(t.first.manifestId)).toEqual(t.first);
	} finally { await t.discovery.dispose(); }
});

async function legacyRound(temp: TempRoot, h: SdkHarness, backend: string) {
	// 模拟升级前包含整个工作区忽略列表的清单。
	vi.stubEnv("PI_UNDO_FULL_CAPTURE", "1");
	await ignored(temp.workspace);
	setUpRun(h.faux, "value.txt", "新版", "完成");
	await h.session.prompt("改文件");
	const stores = join(temp.sessionDir, ".pi-undo", backend === "files" ? "files-v1" : "", "stores");
	const dir = join(stores, (await readdir(stores))[0]!);
	const manifests = join(dir, "manifests"), proofs = join(dir, PROOF_DIRECTORY);
	const files = await readdir(manifests);
	const ids = files.map((file) => file.slice(0, -5) as ManifestId);
	for (const id of ids) {
		const m = await h.runtime().diffSource!.loadManifest(id);
		await writeFile(join(manifests, id + ".json"), canonicalJson(m));
	}
	await rm(proofs, { recursive: true });
	const cp = h.runtime().controller.listCheckpoints().at(-1)!;
	expect(ids).toEqual(expect.arrayContaining([cp.beforeManifestId, cp.afterManifestId]));
	return { manifests, proofs, files };
}

it("压缩第二份清单时取消，首份已提交，重试只处理剩余清单且仍可撤销", async () => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	vi.stubEnv("PI_UNDO_OPERATION_TIMEOUT_MS", undefined);
	const { temp, harness: h } = await createFreshHarness();
	try {
		const { manifests, proofs, files } = await legacyRound(temp, h, "git");
		const stage = atomic.stageJsonReplacement;
		let steps = 0, remaining = 0;
		const spy = vi.spyOn(atomic, "stageJsonReplacement").mockImplementation(async (...args) => {
			const tmp = await stage(...args);
			if (++steps === 2) {
				remaining = currentOperationContext()!.deadline - Date.now();
				await h.session.prompt("/undo-cancel");
			}
			return tmp;
		});
		await h.session.prompt("/undo-gc --compact");
		spy.mockRestore();
		expect(h.notices.at(-1)?.text).toContain("操作已被取消");
		expect(remaining).toBeGreaterThan(3_500_000);
		expect(await readdir(manifests)).toEqual(files);
		expect(await readdir(proofs)).toHaveLength(1);
		await h.session.prompt("/undo-gc --compact --dry-run");
		expect(h.notices.at(-1)?.text).toContain("预计可压缩 " + (files.length - 1) + " 份清单");
		await h.session.prompt("/undo-gc --compact");
		expect(h.notices.at(-1)?.text).toContain("已压缩 " + (files.length - 1) + " 份清单");
		await h.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
	} finally { await closeHarness(h, temp.sessionDir); }
});

it.for(["git", "files"])("%s 旧清单预演不写入、只计一次新对象；迁移、重启、GC 后仍可撤销重做", async (backend) => {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const { temp, harness: h } = await createFreshHarness();
	let next: typeof h | undefined;
	try {
		const { proofs, files } = await legacyRound(temp, h, backend);
		const original = h.session.sessionFile!;
		await h.session.prompt("/undo-gc --dry-run --compact");
		const preview = h.notices.at(-1)?.text;
		expect(preview).toContain("预计可压缩 " + files.length + " 份清单");
		await expect(lstat(proofs)).rejects.toMatchObject({ code: "ENOENT" });
		await h.session.prompt("/undo-gc --compact");
		expect(h.notices.at(-1)?.text).toBe(preview?.replace("预计可压缩", "已压缩"));
		expect(await readdir(proofs)).toHaveLength(1);
		await closeHarness(h, temp.sessionDir);
		next = await createHarness({ workspace: temp.workspace, agentDir: temp.agentDir, sessionManager: SessionManager.open(original) });
		await next.session.prompt("/undo-gc");
		expect(next.notices.at(-1)?.text).toContain("已清理");
		await next.session.prompt("/undo");
		expect(await readValue(temp.workspace)).toBe("before\n");
		await next.session.prompt("/redo");
		expect(await readValue(temp.workspace)).toBe("新版");
	} finally {
		if (next) await closeHarness(next, temp.sessionDir);
		await closeHarness(h, temp.sessionDir);
	}
});
