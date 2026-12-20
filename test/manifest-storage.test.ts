import { link, lstat, mkdir, readFile, readdir, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import * as atomic from "../src/atomic-fs.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import { optimizeSessions } from "../src/global-history-dedup.ts";
import { decodeManifest, InspectionProofCache, PROOF_DIRECTORY } from "../src/manifest-storage.ts";
import type { ManifestId, SnapshotManifest } from "../src/model.ts";
import { currentOperationContext } from "../src/operation-context.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import * as storage from "../src/storage-maintenance.ts";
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

it("精简扫描复用已校验的不可变路径列表，但不会掩盖磁盘损坏或错误的引用长度", async () => {
	const t = await fixture();
	try {
		const cache = new InspectionProofCache();
		const bytes = await readFile(t.path(t.first));
		const read = async () => (await decodeManifest(t.dir, bytes, cache)).value;
		const first = await read(), second = await read();
		expect(first.roots[0].ignoredPresentPaths).toBe(second.roots[0].ignoredPresentPaths);
		expect(Object.isFrozen(first.roots[0].ignoredPresentPaths)).toBe(true);
		expect(canonicalJson(first)).toEqual(canonicalJson(t.first));
		const invalid = JSON.parse(bytes.toString());
		invalid.manifest.roots[0].ignoredPresentPaths.bytes++;
		await expect(decodeManifest(t.dir, Buffer.from(JSON.stringify(invalid)), cache)).rejects.toThrow();
		await writeFile(t.proof, "损坏");
		await expect(read()).rejects.toThrow();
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

async function standardSession(profile: TempRoot, backend: string, name = backend) {
	vi.stubEnv("PI_CODING_AGENT_DIR", profile.root);
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const temp = { ...await createTempRoot(), sessionDir: join(profile.sessionDir, "--" + name + "--") };
	await writeFile(join(temp.workspace, "value.txt"), "before\n");
	const harness = await createHarness({ ...temp, sessionManager: SessionManager.create(temp.workspace, temp.sessionDir) });
	return { temp, harness };
}

async function oldStore(profile: TempRoot, backend: string) {
	const { temp, harness } = await standardSession(profile, backend);
	try {
		const { files, manifests, proofs } = await legacyRound(temp, harness, backend);
		return { backend, temp, files, dir: dirname(manifests), proofs, session: harness.session.sessionFile! };
	} finally { await closeHarness(harness, temp.sessionDir); }
}

async function inventory(dir: string) {
	const files = new Map<string, string>();
	let size = 0;
	for (const path of await readdir(dir, { recursive: true })) {
		const info = await lstat(join(dir, path));
		if (!info.isFile()) continue;
		size += info.size;
		files.set(path, info.ino + ":" + checksum(await readFile(join(dir, path))));
	}
	return { size, files };
}

it("全局优化无需原生助手；跨后端预演不写，减量与实测一致，只清过期 Git 临时文件，重启可撤销重做", async () => {
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	const profile = await createTempRoot();
	const git = await oldStore(profile, "git"), files = await oldStore(profile, "files");
	const sessions = [git, files];
	const histories = await Promise.all(sessions.map((s) => readFile(s.session)));
	const roots = join(git.dir, "roots"), objects = join(roots, (await readdir(roots))[0]!, "git", "objects");
	await mkdir(join(objects, "ab"), { recursive: true });
	await mkdir(join(files.dir, "blobs", "pack"));
	const expired = [join(objects, "pack", "tmp_pack_abc123"), join(objects, "ab", "tmp_obj_ABC123")];
	const fresh = join(objects, "pack", "tmp_pack_ABC345");
	const keep = [join(files.dir, "blobs", "pack", "tmp_pack_abc123"), join(objects, "ab", "e".repeat(38)),
		join(objects, "pack", "pack-" + "0".repeat(40) + ".pack"), fresh];
	for (const path of [...expired, ...keep]) {
		await writeFile(path, "abc");
		if (path !== fresh) await utimes(path, 1, 1);
	}
	const before = await Promise.all(sessions.map((s) => inventory(s.dir)));
	const { temp, harness: h } = await standardSession(profile, "git", "caller");
	try {
		const run = async (args: string) => {
			await h.session.prompt("/undo-compact " + args);
			return h.notices.at(-1)!.text;
		};
		const preview = await run("--dry-run --all --optimize");
		expect(preview).toContain("已检查 2/2 个快照库");
		expect(preview).toContain("预计可压缩 " + (git.files.length + files.files.length) + " 份清单");
		expect(preview).toContain("预计可清理 Git 临时文件 2 项，6 B");
		expect(preview).toContain("已跳过去重");
		expect(await Promise.all(sessions.map((s) => inventory(s.dir)))).toEqual(before);

		const report = await run("--optimize --all");
		expect(report).toBe(preview.replace("预演", "").replace("预计减少", "减少").replaceAll("预计可", "已"));
		const after = await Promise.all(sessions.map((s) => inventory(s.dir)));
		const oldSize = before[0].size + before[1].size, newSize = after[0].size + after[1].size;
		expect(newSize).toBeLessThan(oldSize);
		expect(report).toContain(storage.bytes(oldSize) + " → " + storage.bytes(newSize) + "，减少 " + storage.bytes(oldSize - newSize));
		for (const s of sessions) expect(await readdir(s.proofs)).toHaveLength(1);
		for (const path of expired) await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
		for (const path of keep) expect(await readFile(path, "utf8")).toBe("abc");
		expect(await run("--all --optimize")).toContain("减少 0 B · 已压缩 0 份清单，节省 0 B · 已清理 Git 临时文件 0 项");
		expect(await Promise.all(sessions.map((s) => inventory(s.dir)))).toEqual(after);
		expect(await Promise.all(sessions.map((s) => readFile(s.session)))).toEqual(histories);
	} finally { await closeHarness(h, temp.sessionDir); }
	for (const s of sessions) {
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", s.backend);
		const next = await createHarness({ ...s.temp, sessionManager: SessionManager.open(s.session) });
		try {
			await next.session.prompt("/undo");
			expect(await readValue(s.temp.workspace)).toBe("before\n");
			await next.session.prompt("/redo");
			expect(await readValue(s.temp.workspace)).toBe("新版");
		} finally { await closeHarness(next, s.temp.sessionDir); }
	}
});

it("坏 pin 或核验后清单被替换时，不能压缩旧清单或继续删除临时文件", async () => {
	const profile = await createTempRoot(), git = await oldStore(profile, "git");
	const roots = join(git.dir, "roots");
	const expired = join(roots, (await readdir(roots))[0]!, "git", "objects", "pack", "tmp_pack_123456");
	await writeFile(expired, "保留");
	await utimes(expired, 1, 1);
	const run = () => optimizeSessions(profile.sessionDir, true, () => true);
	const pin = join(git.dir, "pins", git.files[0]!);
	await mkdir(dirname(pin), { recursive: true });
	await writeFile(pin, "{}");
	const before = await inventory(git.dir);
	expect(await run()).toContain("核验或处理失败 1");
	expect(await inventory(git.dir)).toEqual(before);
	await unlink(pin);

	const measure = storage.measureStorage;
	const manifest = join(git.dir, "manifests", git.files[0]!);
	vi.spyOn(storage, "measureStorage").mockImplementationOnce(async (dir) => {
		const sizes = await measure(dir);
		await writeFile(manifest, "{}");
		return sizes;
	});
	expect(await run()).toContain("核验或处理失败 1");
	expect(await readFile(manifest, "utf8")).toBe("{}");
	await expect(lstat(git.proofs)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await readFile(expired, "utf8")).toBe("保留");
});

it.for(["--manifests", "--optimize --all"])("%s 第二份清单时取消，首份已提交，重试只处理剩余清单且仍可撤销", async (mode) => {
	vi.stubEnv("PI_UNDO_OPERATION_TIMEOUT_MS", undefined);
	const { temp, harness: h } = await standardSession(await createTempRoot(), "git");
	try {
		const { manifests, proofs, files } = await legacyRound(temp, h, "git");
		const stage = atomic.stageJsonReplacement;
		let steps = 0, remaining = 0;
		const spy = vi.spyOn(atomic, "stageJsonReplacement").mockImplementation(async (...args) => {
			const tmp = await stage(...args);
			if (++steps === 2) {
				remaining = currentOperationContext()!.deadline - Date.now();
				await h.session.prompt("/undo cancel");
			}
			return tmp;
		});
		await h.session.prompt("/undo-compact " + mode);
		spy.mockRestore();
		expect(h.notices.at(-1)?.text).toContain("操作已被取消");
		expect(remaining).toBeGreaterThan(3_500_000);
		expect(await readdir(manifests)).toEqual(files);
		expect(await readdir(proofs)).toHaveLength(1);
		await h.session.prompt("/undo-compact " + mode + " --dry-run");
		expect(h.notices.at(-1)?.text).toContain("预计可压缩 " + (files.length - 1) + " 份清单");
		await h.session.prompt("/undo-compact " + mode);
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
		await h.session.prompt("/undo-compact --dry-run --manifests");
		const preview = h.notices.at(-1)?.text;
		expect(preview).toContain("预计可压缩 " + files.length + " 份清单");
		await expect(lstat(proofs)).rejects.toMatchObject({ code: "ENOENT" });
		await h.session.prompt("/undo-compact --manifests");
		expect(h.notices.at(-1)?.text).toBe(preview?.replace("预计可压缩", "已压缩"));
		expect(await readdir(proofs)).toHaveLength(1);
		await closeHarness(h, temp.sessionDir);
		next = await createHarness({ workspace: temp.workspace, agentDir: temp.agentDir, sessionManager: SessionManager.open(original) });
		await next.session.prompt("/undo-compact --gc");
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
