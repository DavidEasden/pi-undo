import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "../src/atomic-fs.ts";
import { computeCheckpointDiff } from "../src/diff-view.ts";
import { openFileBlob, publishFileStream, publishFrozenBlob } from "../src/file-stream.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { captureWorkspaceLeaves, FileScope, FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import { GitFilesDiscovery } from "../src/git-files-workspace.ts";
import { gitFileVisibility } from "../src/git-file-visibility.ts";
import { GitRunError, GitRunner } from "../src/git-runner.ts";
import type { SnapshotManifest } from "../src/model.ts";
import { NativeSmallObjectPublisher } from "../src/native-small-objects.ts";
import { createOperationScope, runWithOperationContext } from "../src/operation-context.ts";
import { FILE_OPERATIONS, MAX_DEPTH } from "../src/operation-history.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { bindSnapshotBackend, recordedSnapshotBackend, recordedSnapshotSelection, sessionPrivateRoot } from "../src/snapshot-backend.ts";
import { isWithin, SnapshotStore } from "../src/snapshot-store.ts";
import { createGitRepo, createNestedRepo, runGit, writeFile as fixtureFile } from "./fixtures.ts";

const roots: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks(); vi.unstubAllEnvs();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-files-test-")));
	roots.push(root);
	const cwd = join(root, "workspace");
	const privateRoot = join(root, "private");
	await mkdir(cwd);
	const discovery = new FilesystemDiscovery();
	const topology = await discovery.discover(cwd);
	const store = new FilesystemSnapshotStore(privateRoot, discovery);
	const engine = new RestoreEngine({ workspaceRoot: cwd, discovery, store });
	return { root, cwd, privateRoot, discovery, topology, store, engine };
}

describe("文件快照后端", () => {
	it("只认一个工作区，遵守分层忽略与否定规则，范围外和 .git 永不写入对象库", async () => {
		const git = vi.spyOn(GitRunner.prototype, "run").mockRejectedValue(new Error("不应该运行 git"));
		const { cwd, topology, store, privateRoot } = await fixture();
		const files = {
			".gitignore": "*.log\nvendor/\n/cache\n", ".git/HEAD": "外部元数据", "nested/.GiT/config": "嵌套元数据",
			"nested/.gitignore": "!keep.log\n", "nested/keep.log": "保留", "nested/drop.log": "忽略",
			"nested/cache": "局部文件", "visible": "可见", "vendor/a/b": "忽略子树", "cache": "根忽略",
		};
		for (const [name, bytes] of Object.entries(files)) await fixtureFile(cwd, name, bytes);
		const full = await store.capture(topology);
		expect(full.roots.map((root) => root.relativeRoot)).toEqual(["."]);
		expect(full.roots[0]!.ignoredPresentPaths).toEqual(["cache", "nested/drop.log", "vendor"]);
		expect((await store.listTree(full.manifestId, ".")).map((entry) => entry.relativePath)).toEqual([
			".gitignore", "nested", "nested/.gitignore", "nested/cache", "nested/keep.log", "visible",
		]);
		const scope = ["nested/keep.log", "vendor/a/b", "missing"];
		const scoped = await store.capture(topology, scope);
		expect(scoped.coverage).toMatch(/^paths:/);
		expect(scoped.roots[0]!.ignoredPresentPaths).toEqual(["vendor"]);
		expect(await store.listVisibleLeafPaths(topology, { includePaths: scope })).toEqual(["nested/keep.log"]);
		expect(await store.listVisibleLeafPaths(topology, { includePaths: [] })).toEqual([]);
		await expect(store.capture(topology, ["nested/.git/config"])).rejects.toThrow();
		const stores = join(privateRoot, "files-v1", "stores");
		const blobs = await readdir(join(stores, (await readdir(stores))[0]!, "blobs"));
		for (const content of ["外部元数据", "嵌套元数据", "忽略子树", "忽略", "根忽略"]) expect(blobs).not.toContain(checksum(content));
		expect(git).not.toHaveBeenCalled();
	});

	it.each([false, true])("整批小文件有界并发，混有大文件仍只让四个正文在途：%s", async (mixed) => {
		const { cwd } = await fixture();
		const candidates = Array.from({ length: 16 }, (_, i) => ({ path: "f" + i, symlink: false }));
		const buffers = candidates.map((_, i) => Buffer.alloc(mixed && i === 7 ? 65537 : i * 3, i));
		await Promise.all(candidates.map(({ path }, i) => writeFile(join(cwd, path), buffers[i]!)));
		let release!: () => void, active = 0, peak = 0;
		const wait = new Promise<void>((resolve) => { release = resolve; });
		const reading = captureWorkspaceLeaves(cwd, candidates, 4, async (_, { bytes }) => {
			peak = Math.max(peak, ++active); await wait; active--; return bytes;
		});
		try {
			await vi.waitFor(() => expect(active).toBe(mixed ? 4 : 16));
			release(); expect(await reading).toEqual(buffers); expect(peak).toBe(mixed ? 4 : 16);
		} finally { release(); await reading.catch(() => {}); }
	});

	it("批次检查后、打开前文件被改写，报告可重试的快照冲突", async () => {
		const { cwd } = await fixture();
		const candidates = Array.from({ length: 16 }, (_, i) => ({ path: "f" + i, symlink: false }));
		// 混合批次先检查全部文件，再按指定并发数读取。串行读取可将改写固定在 f1 的检查和打开之间。
		await Promise.all(candidates.map(({ path }, i) => writeFile(join(cwd, path), i === 0 ? Buffer.alloc(65537) : "旧")));
		await expect(captureWorkspaceLeaves(cwd, candidates, 1, async ({ path }) => {
			if (path === "f0") await writeFile(join(cwd, "f1"), "新内容");
		})).rejects.toMatchObject({ name: "SnapshotStoreError", code: "capture_failed", message: "文件打开期间发生变化：f1" });
	});

	it.skipIf(process.platform === "win32")("小文件批次任一叶子在枚举后被换成链接，不放行输入或发布清单", async () => {
		const { cwd, topology, store } = await fixture();
		const candidates = Array.from({ length: 16 }, (_, i) => ({ path: "f" + i, symlink: false }));
		await Promise.all(candidates.map(({ path }) => writeFile(join(cwd, path), path)));
		await rm(join(cwd, "f8")); await symlink("f0", join(cwd, "f8"));
		await expect(captureWorkspaceLeaves(cwd, candidates, 4, async (_, leaf) => leaf.bytes)).rejects.toThrow();
		const observed = vi.fn();
		const gate = vi.spyOn(atomic, "fsyncDirectory").mockRejectedValue(new Error("私有目录未就绪"));
		await expect(store.capture(topology, undefined, { onWorkspaceObserved: observed })).rejects.toThrow("私有目录未就绪");
		expect(observed).not.toHaveBeenCalled(); expect(gate).toHaveBeenCalled();
	});

	it("私有目录准备迟到时，放行前再次检查读取过的忽略规则", async () => {
		const { cwd, topology, store } = await fixture();
		await writeFile(join(cwd, ".gitignore"), "旧规则\n");
		let release!: () => void;
		const gate = new Promise<void>((ok) => { release = ok; });
		const sync = atomic.fsyncDirectory;
		vi.spyOn(atomic, "fsyncDirectory").mockImplementationOnce(async (path) => { await gate; return sync(path); });
		const workspace = await import("../src/filesystem-workspace.ts");
		const capture = workspace.captureWorkspaceLeaves;
		let read!: () => void;
		const done = new Promise<void>((ok) => { read = ok; });
		vi.spyOn(workspace, "captureWorkspaceLeaves").mockImplementation(async (...args) => {
			const result = await capture(...args); read(); return result;
		});
		const observed = vi.fn();
		const result = store.capture(topology, undefined, { onWorkspaceObserved: observed });
		try {
			await done; await writeFile(join(cwd, ".gitignore"), "新规则加长\n"); release();
			await expect(result).rejects.toThrow("目录或忽略规则发生变化"); expect(observed).not.toHaveBeenCalled();
		} finally { release(); await result.catch(() => {}); }
	});

	it.each([false, true])("现场读完即可放行，但对象耐久前没有可见清单；注入失败=%s", async (fail) => {
		const { cwd, topology, store, privateRoot } = await fixture();
		const large = Buffer.alloc(4 * 1024 * 1024 + 1, 7);
		await writeFile(join(cwd, "large"), large);
		await fixtureFile(cwd, "a", "观察时的内容");
		let release!: () => void;
		const gate = new Promise<void>((done) => { release = done; });
		const original = atomic.writeContentAddressed;
		const observed = vi.fn();
		const blocked = vi.fn();
		const failure = Object.assign(new Error("模拟对象发布失败"), { code: "EEXIST" });
		vi.spyOn(atomic, "writeContentAddressed").mockImplementation(async (...args) => {
			if (args[0].endsWith(join("blobs", checksum("观察时的内容")))) {
				blocked(); await gate;
				if (fail) throw failure;
			}
			await original(...args);
		});
		const captured = store.capture(topology, undefined, { onWorkspaceObserved: observed });
		try {
			await vi.waitFor(() => expect(blocked).toHaveBeenCalledOnce());
			expect(observed).toHaveBeenCalledOnce();
			await fixtureFile(cwd, "a", "工具已经写入");
			const stores = join(privateRoot, "files-v1", "stores");
			const directory = join(stores, (await readdir(stores))[0]!);
			const published = async () => (await readdir(join(directory, "manifests"))).filter((name) => name.endsWith(".json"));
			expect(await published()).toEqual([]);
			expect((await lstat(join(directory, "blobs", checksum(large)))).size).toBeLessThan(large.length / 10);
			release();
			if (fail) {
				await expect(captured).rejects.toBe(failure);
				expect(await readdir(join(directory, "manifests"))).toEqual([]);
			} else {
				const m = await captured;
				expect(await published()).toEqual([m.manifestId + ".json"]);
				expect(Buffer.from(await store.readBlob(m.manifestId, ".", checksum("观察时的内容"), "a")).toString()).toBe("观察时的内容");
				await store.assertComplete(m.manifestId);
			}
		} finally { release(); await captured.catch(() => {}); }
	});

	it.each(["blobs", "trees"])("批量目录 %s 刷盘失败不能发布清单，即使重试时所有对象均已存在", async (failedDir) => {
		const { cwd, topology, store, privateRoot } = await fixture();
		await Promise.all(Array.from({ length: 24 }, (_, i) => fixtureFile(cwd, "a" + i, String(i))));
		const original = atomic.fsyncDirectory;
		const fault = vi.spyOn(atomic, "fsyncDirectory").mockImplementation(async (path) => {
			if (basename(path) === failedDir) throw new Error("模拟对象目录刷盘失败");
			await original(path);
		});
		const write = vi.spyOn(atomic, "writeContentAddressed");
		const stores = join(privateRoot, "files-v1", "stores");
		await expect(store.capture(topology)).rejects.toThrow("模拟对象目录刷盘失败");
		const directory = join(stores, (await readdir(stores))[0]!);
		expect(await readdir(join(directory, "blobs"))).toHaveLength(24);
		expect(await readdir(join(directory, "trees"))).toHaveLength(1);
		expect(await readdir(join(directory, "manifests"))).toEqual([]);
		expect(write.mock.calls.filter(([path, , , opts]) => path.startsWith(join(directory, "blobs")) && opts?.deferDirectorySync)).toHaveLength(24);
		write.mockClear(); fault.mockClear();
		await expect(store.capture(topology)).rejects.toThrow("模拟对象目录刷盘失败");
		expect(write.mock.calls.filter(([path]) => path.startsWith(join(directory, "blobs")) || path.startsWith(join(directory, "trees")))).toHaveLength(0);
		for (const name of ["blobs", "trees"]) expect(fault.mock.calls.filter(([path]) => path === join(directory, name))).toHaveLength(1);
		expect(await readdir(join(directory, "manifests"))).toEqual([]);
		fault.mockRestore();
		const manifest = await store.capture(topology);
		await store.assertComplete(manifest.manifestId);
	});

	it("缺少分组能力时，129 项中只把溢出的一项放在现场观察结束之前落盘", async () => {
		const { cwd, store, discovery, topology } = await fixture();
		vi.spyOn(NativeSmallObjectPublisher.prototype, "available").mockResolvedValue(false);
		const native = vi.spyOn(NativeSmallObjectPublisher.prototype, "publish");
		const publish = vi.spyOn(atomic, "writeContentAddressed");
		await Promise.all(Array.from({ length: 129 }, (_, i) => fixtureFile(cwd, "f" + i, String(i))));
		const count = () => publish.mock.calls.filter(([path]) => basename(dirname(path)) === "blobs").length;
		let atObservation: number | undefined;
		const m = await store.capture(topology, undefined, { onWorkspaceObserved: () => { atObservation = count(); } });
		expect(atObservation).toBe(1);
		expect(count()).toBe(129);
		expect(native).not.toHaveBeenCalled();
		await store.assertComplete(m.manifestId);
		await discovery.dispose();
	});

	it("不同内容超出 128 项时继续分批；捕获与窗口修正均可不启用助手重读旧格式", async () => {
		const { cwd, privateRoot, store, discovery, topology } = await fixture();
		const entries = Array.from({ length: 289 }, (_, i) => ["f" + i, "初始" + i] as const);
		const dirs = join(privateRoot, "files-v1", "stores");
		const native = vi.spyOn(NativeSmallObjectPublisher.prototype, "publish");
		await Promise.all(entries.map(([path, value]) => fixtureFile(cwd, path, value)));
		await fixtureFile(cwd, "dup", entries[1]![1]);
		const base = await store.capture(topology);
		const dir = join(dirs, (await readdir(dirs))[0]!, "blobs");
		const enabled = await new NativeSmallObjectPublisher().available(dir);
		expect(native.mock.calls.map(([, batch]) => batch.length)).toEqual(enabled ? [128, 128, 33] : []);
		expect((await readdir(dir)).sort()).toEqual(entries.map(([, value]) => checksum(value)).sort());
		native.mockClear();
		const images = new Map(entries.slice(0, 160).map(([path]) =>
			[path, { bytes: Buffer.from("固定凭据" + path), mode: 0o100644 }] as const));
		const patched = await store.patchFileImages(topology, base, new Map([...images, [entries[200]![0], null]]));
		expect(native.mock.calls.map(([, batch]) => batch.length)).toEqual(enabled ? [128, 32] : []);
		expect(await readFile(join(cwd, "f0"), "utf8")).toBe("初始0");
		vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
		const reopened = new FilesystemSnapshotStore(privateRoot, discovery);
		await reopened.assertComplete(base.manifestId);
		await reopened.assertComplete(patched.manifestId);
		const leaves = await reopened.listTree(patched.manifestId, ".");
		expect(leaves).toHaveLength(289);
		expect(leaves.some((e) => e.relativePath === "f200")).toBe(false);
		for (const path of ["f0", "f127", "f159"]) expect(Buffer.from(await reopened.readBlob(
			patched.manifestId, ".", checksum("固定凭据" + path), path)).toString()).toBe("固定凭据" + path);
		await discovery.dispose();
	});

	it("助手部分发布后失败不降级、不发布清单；重启核对已有内容，只重试缺失项", async () => {
		const { cwd, privateRoot, store, discovery, topology } = await fixture();
		const values = Array.from({ length: 40 }, (_, i) => "内容" + i);
		await Promise.all(values.map((v, i) => fixtureFile(cwd, "p" + i, v)));
		vi.spyOn(NativeSmallObjectPublisher.prototype, "available").mockResolvedValue(true);
		const fault = vi.spyOn(NativeSmallObjectPublisher.prototype, "publish").mockImplementation(async (directory, entries) => {
			const [id, bytes] = entries[0]!;
			await atomic.writeContentAddressed(join(directory, id), bytes, 0o600, { deferDirectorySync: true });
			throw new Error("回执前中断");
		});
		await expect(store.capture(topology)).rejects.toThrow("回执前中断");
		const stores = join(privateRoot, "files-v1", "stores");
		const directory = join(stores, (await readdir(stores))[0]!);
		const [kept, bytes] = fault.mock.calls[0]![1][0]!, path = join(directory, "blobs", kept);
		expect(await readdir(join(directory, "blobs"))).toEqual([kept]);
		expect(await readdir(join(directory, "manifests"))).toEqual([]);
		await writeFile(path, Buffer.alloc(bytes.length, 42));
		const restarted = new FilesystemSnapshotStore(privateRoot, discovery);
		await expect(restarted.capture(topology)).rejects.toThrow("摘要不匹配");
		expect(await readFile(path)).toEqual(Buffer.alloc(bytes.length, 42));
		expect(fault).toHaveBeenCalledTimes(1);
		await writeFile(path, bytes);
		fault.mockResolvedValue(false);
		const complete = await restarted.capture(topology);
		expect(fault.mock.calls.at(-1)![1]).toHaveLength(39);
		await restarted.assertComplete(complete.manifestId);
		fault.mockClear();
		expect((await restarted.captureBaseline(topology, complete)).manifestId).toBe(complete.manifestId);
		expect(fault).not.toHaveBeenCalled();
		await discovery.dispose();
	});

	it("忽略目录变为可见时只撤回规则和受管兄弟，不接管子树内容", async () => {
		const { cwd, topology, store, engine } = await fixture();
		await fixtureFile(cwd, ".gitignore", "private/\n");
		await fixtureFile(cwd, "private/old", "原本不受管");
		await fixtureFile(cwd, "private-sibling", "旧");
		const before = await store.capture(topology);
		await fixtureFile(cwd, ".gitignore", "");
		await fixtureFile(cwd, "private/new", "新内容也不能被误删");
		await fixtureFile(cwd, "private-sibling", "新");
		const after = await store.capture(topology);
		const paths = [".gitignore", "private-sibling"];
		expect((await engine.plan(before, after)).writePaths).toEqual(paths);
		const undo = await engine.plan(after, before, paths);
		expect(undo.deletePaths).toEqual([]);
		await fixtureFile(cwd, "private/old", "外部编辑");
		expect((await engine.apply(undo, before)).code).toBe("ok");
		expect((await engine.apply(await engine.plan(before, after, paths), after)).code).toBe("ok");
		expect(await readFile(join(cwd, "private/old"), "utf8")).toBe("外部编辑");
		expect(await readFile(join(cwd, "private/new"), "utf8")).toBe("新内容也不能被误删");
	});

	it("清单之后的现场规则可阻止覆盖，也可阻止重建尚不存在的文件", async () => {
		const { cwd, topology, store, engine } = await fixture();
		await fixtureFile(cwd, "dir/value", "旧");
		const target = await store.capture(topology);
		for (const exists of [true, false]) {
			await rm(join(cwd, ".gitignore"), { force: true });
			if (exists) await fixtureFile(cwd, "dir/value", "新");
			else await rm(join(cwd, "dir/value"));
			const current = await store.capture(topology);
			const plan = await engine.plan(current, target, ["dir/value"]);
			expect(plan.writePaths).toEqual(["dir/value"]);
			await fixtureFile(cwd, ".gitignore", "dir/\n");
			expect((await engine.apply(plan, target)).code).toBe("restore_failed_safe");
			if (exists) expect(await readFile(join(cwd, "dir/value"), "utf8")).toBe("新");
			else await expect(lstat(join(cwd, "dir/value"))).rejects.toMatchObject({ code: "ENOENT" });
		}
	});

	it.skipIf(process.platform === "win32")("恢复二进制、普通权限位和链接文本，不沿外部链接读取或写入", async () => {
		const { root, cwd, topology, store, engine } = await fixture();
		const file = join(cwd, "bin");
		const outside = join(root, "outside");
		await writeFile(outside, "外部");
		await writeFile(file, new Uint8Array([0, 255, 2]));
		await chmod(file, 0o750);
		await symlink(outside, join(cwd, "link"));
		const before = await store.capture(topology);
		await rm(join(cwd, "link"));
		await symlink("bin", join(cwd, "link"));
		await chmod(file, 0o600);
		await writeFile(file, "修改");
		const after = await store.capture(topology);
		expect((await engine.apply(await engine.plan(after, before), before)).code).toBe("ok");
		expect((await lstat(file)).mode & 0o777).toBe(0o750);
		expect([...await readFile(file)]).toEqual([0, 255, 2]);
		expect(await readlink(join(cwd, "link"))).toBe(outside);
		expect(await readFile(outside, "utf8")).toBe("外部");
	});

	it.skipIf(process.platform === "win32")("计划之后仅收紧权限也不能被覆盖成 0644", async () => {
		const { cwd, topology, store, engine } = await fixture();
		await fixtureFile(cwd, "a", "旧");
		await chmod(join(cwd, "a"), 0o644);
		const before = await store.capture(topology);
		await fixtureFile(cwd, "a", "新");
		const after = await store.capture(topology);
		const plan = await engine.plan(after, before, ["a"]);
		await chmod(join(cwd, "a"), 0o600);
		expect((await engine.apply(plan, before)).code).toBe("restore_failed_safe");
		expect((await lstat(join(cwd, "a"))).mode & 0o777).toBe(0o600);
		expect(await readFile(join(cwd, "a"), "utf8")).toBe("新");
	});

	it("同批同清单只读取一次树，不混清单、成员错误或内容副本", async () => {
		const { cwd, topology, store } = await fixture();
		await fixtureFile(cwd, "a", "A");
		await fixtureFile(cwd, "b", "B");
		const first = await store.capture(topology);
		await fixtureFile(cwd, "a", "C");
		const second = await store.capture(topology);
		const load = vi.spyOn(store, "loadManifest");
		const one = () => store.readBlob(first.manifestId, ".", checksum("A"), "a");
		const [a, copy, c, bad] = await Promise.all([
			one(), one(), store.readBlob(second.manifestId, ".", checksum("C"), "a"),
			store.readBlob(first.manifestId, ".", checksum("A"), "b").catch((err) => err),
		]);
		expect(bad).toMatchObject({ code: "object_missing" });
		expect([a, copy, c].map((v) => Buffer.from(v).toString())).toEqual(["A", "A", "C"]);
		a.fill(0); expect(Buffer.from(copy).toString()).toBe("A");
		expect(load.mock.calls.map(([id]) => id).sort()).toEqual([first.manifestId, second.manifestId].sort());
		await one();
		expect(load).toHaveBeenCalledTimes(3);
	});

	it("已经开始读盘时后来请求须核验新的磁盘状态，失败不会污染下一批", async () => {
		const { cwd, privateRoot, topology, store } = await fixture();
		await fixtureFile(cwd, "a", "A");
		const m = await store.capture(topology);
		const stores = join(privateRoot, "files-v1", "stores");
		const path = join(stores, (await readdir(stores))[0]!, "manifests", m.manifestId + ".json");
		const bytes = await readFile(path), original = store.loadManifest.bind(store);
		let release!: () => void, enter!: () => void;
		const gate = new Promise<void>((done) => { release = done; });
		const entered = new Promise<void>((done) => { enter = done; });
		const load = vi.spyOn(store, "loadManifest").mockImplementationOnce(async (...args) => {
			const result = await original(...args); enter(); await gate; return result;
		});
		const read = () => store.readBlob(m.manifestId, ".", checksum("A"), "a");
		const first = read();
		try {
			await entered;
			await writeFile(path, Buffer.alloc(bytes.length, 32));
			const late = read().catch((err) => err);
			await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
			expect(await late).toMatchObject({ code: "manifest_invalid" });
		} finally { release(); await first; }
		await writeFile(path, bytes);
		expect(Buffer.from(await read()).toString()).toBe("A");
	});

	it("同清单的另一取消域不继承首个请求的取消", async () => {
		const { cwd, topology, store } = await fixture();
		await fixtureFile(cwd, "a", "A");
		const m = await store.capture(topology), cancelled = createOperationScope(), active = createOperationScope();
		const read = () => store.readBlob(m.manifestId, ".", checksum("A"), "a");
		try {
			const batch = Promise.allSettled([runWithOperationContext(cancelled.context, read), runWithOperationContext(active.context, read)]);
			cancelled.cancel();
			const [bad, good] = await batch;
			expect(bad).toMatchObject({ status: "rejected", reason: { code: "operation_cancelled" } });
			expect(good).toEqual({ status: "fulfilled", value: new Uint8Array(Buffer.from("A")) });
		} finally { cancelled.dispose(); active.dispose(); }
	});

	it("热基线、重启和独立批次都不能复用损坏或缺失的 blob", async () => {
		const { cwd, privateRoot, topology, store, discovery } = await fixture();
		const names = Array.from({ length: 32 }, (_, i) => "f" + i);
		await Promise.all(names.map((p) => fixtureFile(cwd, p, p)));
		const m = await store.capture(topology), stores = join(privateRoot, "files-v1", "stores");
		const diskPath = join(stores, (await readdir(stores))[0]!, "blobs", checksum("f0"));
		const readAll = (s: FilesystemSnapshotStore) => Promise.allSettled(names.map((p) => s.readBlob(m.manifestId, ".", checksum(p), p)));
		expect((await readAll(store)).every((r) => r.status === "fulfilled")).toBe(true);
		await writeFile(diskPath, "!!");
		await expect(store.captureBaseline(topology, m)).rejects.toThrow("摘要不匹配");
		const restarted = new FilesystemSnapshotStore(privateRoot, discovery);
		const [bad, ...others] = await readAll(restarted);
		expect(bad).toMatchObject({ status: "rejected", reason: { code: "object_missing" } });
		expect(others.every((r) => r.status === "fulfilled")).toBe(true);
		await rm(diskPath);
		await expect(restarted.assertComplete(m.manifestId)).rejects.toThrow();
		await expect(restarted.readBlob(m.manifestId, ".", checksum("f0"), "f0")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("读取按清单、根、路径和摘要绑定，缓存不能掩盖同长度对象或树损坏", async () => {
		const { cwd, topology, store, privateRoot } = await fixture();
		await fixtureFile(cwd, "a", "aaa");
		await fixtureFile(cwd, "b", "bbb");
		const m = await store.capture(topology);
		const blobId = checksum("aaa");
		await expect(store.readBlob(m.manifestId, ".", blobId, "b")).rejects.toThrow();
		await expect(store.readBlob(m.manifestId, "nested", blobId)).rejects.toThrow();
		await expect(store.readBlob(m.manifestId, ".", "../escape")).rejects.toThrow();
		await expect(store.readBlob(m.manifestId, ".", blobId, ".git/a")).rejects.toThrow();
		expect(Buffer.from(await store.readBlob(m.manifestId, ".", blobId, "a")).toString()).toBe("aaa");
		const stores = join(privateRoot, "files-v1", "stores");
		const directory = join(stores, (await readdir(stores))[0]!);
		await writeFile(join(directory, "blobs", blobId), "bad");
		await expect(store.assertComplete(m.manifestId, ["b"])).resolves.toBeUndefined();
		await expect(store.assertComplete(m.manifestId)).rejects.toThrow();
		await expect(store.readBlob(m.manifestId, ".", blobId, "a")).rejects.toThrow();
		await writeFile(join(directory, "trees", m.roots[0]!.treeId!), "[]");
		await expect(store.listTree(m.manifestId, ".")).rejects.toThrow();
	});

	it("auto 普通目录不启动 Git，只有新会话才会探测根、父目录及嵌套仓库标记", async () => {
		const { cwd, privateRoot } = await fixture();
		const git = vi.spyOn(GitRunner.prototype, "run");
		const id = (n: number) => ({ path: join(privateRoot, String(n)), headerChecksum: checksum(String(n)) });
		expect(await bindSnapshotBackend(privateRoot, cwd, id(1), [], "auto")).toBe("files");
		expect(await recordedSnapshotBackend(privateRoot, id(1))).toBe("files");
		await fixtureFile(cwd, "nested/.git", "gitdir: missing");
		expect(await bindSnapshotBackend(privateRoot, cwd, id(1), [], "auto")).toBe("files");
		expect(await bindSnapshotBackend(privateRoot, cwd, id(2), [{ type: "custom", customType: "pi-undo:start" }], "auto")).toBe("git");
		expect(git).not.toHaveBeenCalled();
		await mkdir(join(cwd, "nested", "src"));
		for (const [i, path] of [cwd, join(cwd, "nested"), join(cwd, "nested", "src")].entries()) {
			expect(await bindSnapshotBackend(privateRoot, path, id(i + 3), [], "auto")).toBe("git");
		}
		expect(git.mock.calls.filter(([args]) => args.includes("--version"))).toHaveLength(3);
	});

	it("默认和 auto 为内外仓库绑定 files-git，旧会话重启后仍沿用原边界", async () => {
		vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", undefined);
		const { cwd, privateRoot } = await fixture();
		await createGitRepo(cwd);
		const id = (path: string) => ({ path: join(privateRoot, path), headerChecksum: checksum(path) });
		expect(await bindSnapshotBackend(privateRoot, cwd, id("默认"), [])).toBe("files-git");
		expect(await bindSnapshotBackend(privateRoot, cwd, id("旧"), [{ type: "custom", customType: "pi-undo:start" }])).toBe("git");
		expect(await bindSnapshotBackend(privateRoot, cwd, id("普通"), [], "auto")).toBe("files-git");
		expect(await recordedSnapshotBackend(privateRoot, id("普通"))).toBe("files-git");
		await fixtureFile(cwd, ".gitignore", "nested/\n");
		await createNestedRepo(cwd, "nested");
		const git = vi.spyOn(GitRunner.prototype, "run");
		expect(await bindSnapshotBackend(privateRoot, cwd, id("普通"), [], "auto")).toBe("files-git");
		expect(git).not.toHaveBeenCalled();
		expect(await recordedSnapshotSelection(privateRoot, id("普通"))).toBe("files-git");
		expect(await bindSnapshotBackend(privateRoot, cwd, id("外层"), [])).toBe("files-git");
		expect(await recordedSnapshotSelection(privateRoot, id("外层"))).toBe("files-git-v2");
		expect(await bindSnapshotBackend(privateRoot, join(cwd, "nested"), id("内层"), [], "auto")).toBe("files-git");
		const start = { type: "custom", customType: "pi-undo:start", data: { snapshotBackend: "files-git" } };
		await expect(bindSnapshotBackend(privateRoot, cwd, id("外层"), [start], "auto")).rejects.toThrow("不同格式");
		expect(await bindSnapshotBackend(privateRoot, cwd, id("旧单根"), [start], "auto")).toBe("files-git");
		expect(await recordedSnapshotSelection(privateRoot, id("旧单根"))).toBe("files-git");
		const multi = { ...start, data: { ...start.data, snapshotRoots: "files-git-v2" } };
		expect(await bindSnapshotBackend(privateRoot, cwd, id("重建"), [multi], "files-git")).toBe("files-git");
		expect(await recordedSnapshotSelection(privateRoot, id("重建"))).toBe("files-git-v2");
	});

	it.each(["未检出子模块", "旁置工作树", "稀疏检出", "无效仓库"])("auto 核验工作区：%s", async kind => {
		const { cwd, root, privateRoot } = await fixture();
		const bind = (path: string) => bindSnapshotBackend(privateRoot, path, { path, headerChecksum: checksum(path) }, [], "auto");
		if (kind === "无效仓库") await mkdir(join(cwd, ".git"));
		else await createGitRepo(cwd);
		if (kind === "未检出子模块") {
			await runGit(cwd, ["update-index", "--add", "--cacheinfo", "160000", (await runGit(cwd, ["rev-parse", "HEAD"])).trim(), "module"]);
		} else if (kind === "旁置工作树") {
			const sibling = join(root, "checkout");
			await runGit(cwd, ["worktree", "add", "--detach", sibling]);
			expect(await bind(sibling)).toBe("files-git");
		} else if (kind === "稀疏检出") await fixtureFile(cwd, ".git/info/sparse-checkout", "/*\n");
		expect(await bind(cwd)).toBe(kind === "稀疏检出" || kind === "无效仓库" ? "git" : "files-git");
	});

	it("普通父目录内的独立仓库也使用多根；旧选择不能在外层仓库出现或消失时切换规则", async () => {
		const { cwd, privateRoot } = await fixture();
		const id = { path: join(privateRoot, "混合"), headerChecksum: checksum("混合") };
		const inner = await createNestedRepo(cwd, "projects/app");
		await fixtureFile(cwd, ".gitignore", "projects/\n");
		await fixtureFile(cwd, "projects/other", "忽略");
		await fixtureFile(inner.root, "app.txt", "可见");
		expect(await bindSnapshotBackend(privateRoot, cwd, id, [], "auto")).toBe("files-git");
		expect(await recordedSnapshotSelection(privateRoot, id)).toBe("files-mix-v2");
		const mixed = new GitFilesDiscovery(false), git = new GitFilesDiscovery();
		try {
			const store = new FilesystemSnapshotStore(privateRoot, mixed);
			expect(await store.listVisibleLeafPaths(await mixed.discover(cwd))).toEqual([
				".gitignore", "projects/app/README.md", "projects/app/app.txt",
			]);
			await expect(git.discover(cwd)).rejects.toThrow("根绑定");
			await createGitRepo(cwd);
			await expect(mixed.discover(cwd)).rejects.toThrow("根绑定");
		} finally { await Promise.all([mixed.dispose(), git.dispose()]); }
	});

	it("auto 探测不跟随目录链接，超出目录预算时保留 Git 语义", async () => {
		const { root, cwd, privateRoot } = await fixture();
		const id = { path: join(privateRoot, "小目录"), headerChecksum: checksum("会话") };
		const git = vi.spyOn(GitRunner.prototype, "run");
		const other = join(root, "外部");
		await mkdir(join(other, ".git"), { recursive: true });
		await symlink(other, join(cwd, "链接"), process.platform === "win32" ? "junction" : "dir");
		expect(await bindSnapshotBackend(privateRoot, cwd, id, [], "auto")).toBe("files");
		expect(git).not.toHaveBeenCalled();
		await Promise.all(Array.from({ length: 256 }, (_, i) => mkdir(join(cwd, String(i)))));
		expect(await bindSnapshotBackend(privateRoot, cwd, { ...id, path: join(privateRoot, "大目录") }, [], "auto")).toBe("git");
		expect(git).toHaveBeenCalledTimes(1);
	});

	it("auto 不把权限错误当作 Git 缺失，不绑定失败的探测，也不改写旧 Git 历史", async () => {
		const { cwd, privateRoot } = await fixture();
		await mkdir(join(cwd, ".git"));
		const id = { path: join(privateRoot, "session"), headerChecksum: checksum("会话") };
		const error = new GitRunError("git_spawn_failed", "拒绝访问", undefined, { cause: { code: "EACCES" } });
		const git = vi.spyOn(GitRunner.prototype, "run").mockRejectedValue(error);
		await expect(bindSnapshotBackend(privateRoot, cwd, id, [], "auto")).rejects.toBe(error);
		expect(await recordedSnapshotBackend(privateRoot, id)).toBeUndefined();
		expect(await bindSnapshotBackend(privateRoot, cwd, id, [], "git")).toBe("git");
		expect(await bindSnapshotBackend(privateRoot, cwd, id, [], "auto")).toBe("git");
		expect(git).toHaveBeenCalledTimes(1);
	});

	it("同一毫秒内发布的两次不同观察收窄到空范围后仍有独立的复核边界", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const { cwd, store, topology } = await fixture();
			try {
				const before = await store.observe(topology, ["a"], {});
				await fixtureFile(cwd, "a", "未认领");
				const after = await store.observe(topology, ["a"], {});
				const left = await store.persistObservation(before, []);
				const right = await store.persistObservation(after, [], { base: left });
				expect(left.manifestId).not.toBe(right.manifestId);
				expect(await store.listTree(right.manifestId, ".")).toEqual([]);
			} finally { await store.discardObservations(); }
		} finally { vi.useRealTimers(); }
	});

	it("临时观察只发布冻结版本；拒绝范围外、忽略边界和损坏对象，回收临时库后正式版本仍可读", async () => {
		const { root, cwd, store, topology, privateRoot } = await fixture();
		const temp = join(root, "临时");
		await mkdir(temp);
		for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, temp);
		await fixtureFile(cwd, ".gitignore", "secret/\n");
		await fixtureFile(cwd, "secret/x", "忽略");
		await fixtureFile(cwd, "a", "原文");
		await fixtureFile(cwd, "b", "候选");
		const m = await store.observe(topology, ["a", "b", "secret/x"], {});
		let kept;
		try {
			await fixtureFile(cwd, "a", "后续现场");
			await expect(store.persistObservation(m, ["c"])).rejects.toThrow("可见范围");
			await expect(store.persistObservation(m, ["secret/x"])).rejects.toThrow("可见范围");
			const candidate = (await readdir(temp, { recursive: true })).find(p => basename(p) === checksum("候选"));
			await writeFile(join(temp, candidate!), "损坏");
			await expect(store.persistObservation(m, ["b"])).rejects.toThrow("摘要不匹配");
			kept = await store.persistObservation(m, ["a"]);
		} finally { await store.discardObservations(); }
		expect((await readdir(temp)).filter(name => name.startsWith("pi-undo-observe-"))).toEqual([]);
		const reopened = new FilesystemSnapshotStore(privateRoot, new FilesystemDiscovery());
		await expect(reopened.loadManifest(m.manifestId)).rejects.toMatchObject({ code: "manifest_not_found" });
		expect((await reopened.loadManifest(kept.manifestId)).scopePaths).toEqual(["a"]);
		expect(Buffer.from(await reopened.readBlob(kept.manifestId, ".", checksum("原文"), "a")).toString()).toBe("原文");
	});

	it("压缩只改变磁盘正文，旧原文、同名魔数和不可压缩数据在重启后仍可读", async () => {
		const { cwd, store, privateRoot, discovery, topology } = await fixture();
		const text = Buffer.alloc(128 * 1024, 65), random = randomBytes(text.length);
		text.write("PIBZ1");
		for (const [path, bytes] of [["text", text], ["random", random]] as const) await writeFile(join(cwd, path), bytes);
		const m = await store.capture(topology);
		const stores = join(privateRoot, "files-v1", "stores"), blobs = join(stores, (await readdir(stores))[0]!, "blobs");
		const path = join(blobs, checksum(text)), packed = await readFile(path);
		expect(packed.length).toBeLessThan(text.length / 10);
		expect((await readFile(join(blobs, checksum(random)))).equals(random)).toBe(true);
		const next = new FilesystemSnapshotStore(privateRoot, discovery);
		const read = async () => Buffer.from(await next.readBlob(m.manifestId, ".", checksum(text), "text"));
		expect((await read()).equals(text)).toBe(true);
		for (const bad of [packed.subarray(0, -1), Buffer.concat([packed, Buffer.of(0)]), Buffer.alloc(packed.length)]) {
			await writeFile(path, bad);
			await expect(read()).rejects.toMatchObject({ code: "object_missing" });
			await expect(next.capture(topology)).rejects.toThrow("摘要不匹配");
		}
		await writeFile(path, text);
		await next.assertComplete(m.manifestId);
		await next.capture(topology);
		expect((await readFile(path)).equals(text)).toBe(true);
	});

	it("转存冻结对象保留磁盘格式，损坏时不发布，也不与临时库共用文件", async () => {
		const { root, cwd } = await fixture();
		const text = Buffer.alloc(128 * 1024, 65), id = await publishFileStream(root, [text], text.length);
		const temp = join(root, id), packed = await readFile(temp);
		const transfer = () => publishFrozenBlob(root, cwd, id, text.length);
		await writeFile(temp, packed.subarray(0, -1));
		await expect(transfer()).rejects.toThrow("压缩格式");
		await writeFile(temp, Buffer.alloc(text.length));
		await expect(transfer()).rejects.toThrow("摘要不匹配");
		expect(await readdir(cwd)).toEqual([]);
		// 可压缩的旧原文也原样复制，不重新编码。
		await writeFile(temp, text);
		await transfer();
		await writeFile(temp, packed);
		await transfer();
		expect((await readFile(join(cwd, id))).equals(text)).toBe(true);
	});

	it("流式压缩处理不对齐和混合熵的块，拒绝块内尾随数据和超长解压", async () => {
		const { root } = await fixture();
		const data = Buffer.concat([Buffer.alloc(1024 ** 2), randomBytes(1024 ** 2 + 1)]);
		async function* source() {
			for (let i = 0; i < data.length; i += 16381) yield data.subarray(i, i + 16381);
		}
		const id = await publishFileStream(root, source(), data.length, checksum(data));
		const path = join(root, id), bytes = await readFile(path);
		expect(bytes.length).toBeLessThan(data.length * 0.6);
		await (await openFileBlob(root, id, data.length)).close();
		const end = 9 + bytes.readUInt32BE(5);
		await writeFile(path, bytes.subarray(0, end));
		await expect(openFileBlob(root, id, 128 * 1024)).rejects.toThrow("压缩格式");
		bytes.writeUInt32BE(bytes.readUInt32BE(5) + 1, 5);
		await writeFile(path, Buffer.concat([bytes.subarray(0, end), Buffer.of(0), bytes.subarray(end)]));
		await expect(openFileBlob(root, id, data.length)).rejects.toThrow("压缩格式");
	});

	it("超过 256 MiB 的普通文件冻结后按块发布，重启后可无 Git 撤销、重做、校验和查看状态", async () => {
		vi.stubEnv("PATH", ""); vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
		const { cwd, topology, privateRoot, store, discovery } = await fixture();
		const path = join(cwd, "large"), scope = ["large"], size = 256 * 1024 ** 2 + 1;
		const file = await open(path, "wx", 0o600);
		try { await file.write(Buffer.of(7), 0, 1, size - 1); } finally { await file.close(); }
		const [original] = await store.hashWorkspaceFiles(cwd, scope);
		const observed = await store.observe(topology, scope, {});
		await writeFile(path, "小文件");
		const before = await store.persistObservation(observed, scope);
		await store.discardObservations();
		const after = await store.capture(topology, scope, { recordScope: true });
		const reopened = new FilesystemSnapshotStore(privateRoot, discovery);
		const engine = new RestoreEngine({ workspaceRoot: cwd, discovery, store: reopened });
		const [entry] = await reopened.listTree(before.manifestId, ".");
		expect(entry).toMatchObject({ blobId: original, size });
		const stores = join(privateRoot, "files-v1", "stores");
		expect((await lstat(join(stores, (await readdir(stores))[0]!, "blobs", original!))).size).toBeLessThan(size / 100);
		await expect(reopened.streamBlob(before.manifestId, ".", { ...entry!, relativePath: "other" })).rejects.toThrow("不属于");
		await reopened.prefetchBlobs(before.manifestId, [{ rootPath: ".", relativePath: "large", blobId: original! }]);
		const diffs = await computeCheckpointDiff(reopened, { beforeManifestId: before.manifestId, afterManifestId: after.manifestId, changedPaths: scope });
		expect(diffs).toMatchObject([{ status: "modified", kind: "large", diff: "" }]);
		expect((await engine.apply(await engine.plan(after, before, scope), before)).code).toBe("ok");
		expect(await reopened.hashWorkspaceFiles(cwd, scope)).toEqual([original]);
		if (process.platform !== "win32") expect((await lstat(path)).mode & 0o777).toBe(0o600);
		expect((await engine.apply(await engine.plan(before, after, scope), after)).code).toBe("ok");
		expect(await readFile(path, "utf8")).toBe("小文件");
	}, 120_000);

	it("流式采集在回调结束后复核原句柄，文件被截断时拒绝这次观察", async () => {
		const { cwd } = await fixture(), path = join(cwd, "a");
		const file = await open(path, "wx");
		try { await file.truncate(32 * 1024 ** 2); } finally { await file.close(); }
		await expect(captureWorkspaceLeaves(cwd, [{ path: "a", symlink: false }], 1,
			async () => { throw new Error("不应整块读取大文件"); }, async () => { await writeFile(path, "短"); }))
			.rejects.toMatchObject({ code: "capture_failed", message: "文件读取期间发生变化：a" });
	});

	it("流式发布中断不会留下临时对象，已有对象损坏不能覆盖，打开后改写不能通过二次校验", async () => {
		const { root, cwd, topology, store, privateRoot } = await fixture();
		async function* interrupted() { yield Buffer.from("部分"); throw new Error("中断"); }
		await expect(publishFileStream(root, interrupted(), 100)).rejects.toThrow("中断");
		const operation = createOperationScope({});
		async function* cancelled() { yield Buffer.of(1); operation.cancel(); yield Buffer.of(2); }
		try {
			await expect(runWithOperationContext(operation.context, () => publishFileStream(root, cancelled(), 2)))
				.rejects.toMatchObject({ code: "operation_cancelled" });
		} finally { operation.dispose(); }
		expect(await readdir(root)).toEqual(["workspace"]);
		const path = join(cwd, "a"), file = await open(path, "wx");
		try { await file.truncate(32 * 1024 ** 2); } finally { await file.close(); }
		const m = await store.capture(topology), [entry] = await store.listTree(m.manifestId, ".");
		const stores = join(privateRoot, "files-v1", "stores");
		const object = join(stores, (await readdir(stores))[0]!, "blobs", entry!.blobId!);
		const blob = await store.streamBlob(m.manifestId, ".", entry!);
		try {
			const tamper = await open(object, "r+");
			try { await tamper.write(Buffer.of(1)); } finally { await tamper.close(); }
			const consume = async () => { for await (const chunk of blob!.chunks()) expect(chunk.length).toBeLessThanOrEqual(1024 ** 2); };
			await expect(consume()).rejects.toThrow("摘要不匹配");
		} finally { await blob?.close(); }
		await expect(store.assertComplete(m.manifestId)).rejects.toThrow("摘要不匹配");
		await expect(store.capture(topology)).rejects.toThrow("摘要不匹配");
		expect(await readdir(dirname(object))).toEqual([entry!.blobId]);
	});

	it("文件增量按路径校验两端，保留权限，损坏的补丁或基线不能靠缓存通过", async () => {
		const { cwd, privateRoot, discovery, store, topology } = await fixture();
		const path = join(cwd, "a"), scope = ["a", "b"], body = Buffer.alloc(128 * 1024, 0xff);
		const changed = Buffer.from(body);
		changed[1721] = 1;
		await writeFile(path, body, { mode: 0o600 });
		await writeFile(join(cwd, "b"), "b");
		const base = await store.capture(topology, scope, { recordScope: true });
		await writeFile(path, changed);
		if (process.platform !== "win32") await chmod(path, 0o640);
		const target = await store.persistObservation(await store.observe(topology, scope, {}), scope, { base });
		await store.discardObservations();
		const stores = join(privateRoot, "files-v1", "stores"), dir = join(stores, (await readdir(stores))[0]!);
		const file = join(dir, "manifests", target.manifestId + ".json"), original = await readFile(file);
		const log = JSON.parse(original.toString());
		expect(log).toMatchObject({ format: FILE_OPERATIONS, depth: 1, steps: [{ kind: "binary" }, { kind: "keep" }] });
		if (process.platform !== "win32") expect(log.steps[0]).toMatchObject({ before: { mode: 0o100600 }, after: { mode: 0o100640 } });
		expect(await readdir(join(dir, "blobs"))).not.toContain(checksum(changed));
		const reopened = new FilesystemSnapshotStore(privateRoot, discovery);
		const read = async () => Buffer.from(await reopened.readBlob(target.manifestId, ".", checksum(changed), "a"));
		expect((await read()).equals(changed)).toBe(true);
		const { digest: _, ...broken } = log;
		broken.steps[0].delta.data = "";
		await writeFile(file, canonicalJson({ ...broken, digest: checksum(canonicalJson(broken)) }));
		await expect(read()).rejects.toThrow();
		await expect(reopened.assertComplete(target.manifestId)).rejects.toThrow();
		await writeFile(file, original);
		await writeFile(join(dir, "blobs", checksum(body)), Buffer.alloc(body.length));
		await expect(reopened.assertComplete(target.manifestId)).rejects.toThrow("摘要");
		await writeFile(join(dir, "blobs", checksum(body)), body);
		const overlay = await reopened.patchFileImages(topology, target, new Map([["b", null]]));
		await reopened.assertComplete(overlay.manifestId);
		expect(reopened.isOperation(overlay)).toBe(false);
	});

	it("相同目标内容仍逐路径核验补丁，临时观察不能成为正式基线", async () => {
		const { cwd, store, topology, privateRoot } = await fixture();
		const paths = ["a", "b"], content = "v".repeat(8192);
		for (const p of paths) await fixtureFile(cwd, p, content + p);
		const observed = await store.observe(topology, paths, {});
		const base = await store.persistObservation(observed, paths, { reuse: observed.manifestId });
		await store.discardObservations();
		await store.assertComplete(base.manifestId);
		for (const p of paths) await fixtureFile(cwd, p, content);
		const after = await store.persistObservation(await store.observe(topology, paths, {}), paths, { base });
		await store.discardObservations();
		const requests = paths.map(relativePath => ({ rootPath: ".", relativePath, blobId: checksum(content) }));
		expect(await SnapshotStore.readBlobs(store, after.manifestId, requests)).toHaveLength(2);
		const stores = join(privateRoot, "files-v1", "stores");
		await rm(join(stores, (await readdir(stores))[0]!, "blobs", checksum(content + "a")));
		await expect(SnapshotStore.readBlobs(store, after.manifestId, requests)).rejects.toThrow();
		await store.assertComplete(after.manifestId, ["b"]);
	});

	it("文件增量达到深度上限后重新锚定，回收后两条链均可独立读取", async () => {
		const { cwd, privateRoot, discovery, store, topology } = await fixture();
		const path = join(cwd, "a"), scope = ["a"], body = "a".repeat(8192);
		await writeFile(path, body);
		const versions: SnapshotManifest[] = [];
		for (let i = 0; i <= MAX_DEPTH; i++) {
			const prior = versions.at(-1);
			const base = await store.persistObservation(await store.observe(topology, scope, {}), scope, { reuse: prior?.manifestId });
			if (prior) expect(base.manifestId === prior.manifestId).toBe(i < MAX_DEPTH);
			await writeFile(path, body + "b".repeat(i + 1));
			versions.push(await store.persistObservation(await store.observe(topology, scope, {}), scope, { base }));
			await store.discardObservations();
		}
		await store.sweepObjects(cwd, true, Date.now() + 10_000);
		const reopened = new FilesystemSnapshotStore(privateRoot, discovery);
		for (const [i, version] of versions.entries()) {
			const expected = body + "b".repeat(i + 1);
			expect(Buffer.from(await reopened.readBlob(version.manifestId, ".", checksum(expected), "a")).toString()).toBe(expected);
		}
		const stores = join(privateRoot, "files-v1", "stores");
		expect(await readdir(join(stores, (await readdir(stores))[0]!, "blobs"))).toHaveLength(2);
	});

	it("多根 files-git 分开核验忽略规则，未检出根、跨库对象引用和拓扑漂移不能接管", async () => {
		const { cwd, privateRoot } = await fixture();
		await createGitRepo(cwd);
		const { root } = await createNestedRepo(cwd, "vendor/lib");
		await fixtureFile(cwd, ".gitignore", "vendor/\n*.outer\n");
		await fixtureFile(cwd, "vendor/hidden", "隐藏");
		await fixtureFile(root, ".gitignore", "*.tmp\n");
		await fixtureFile(root, "visible.outer", "仅内层可见");
		await fixtureFile(root, "private.tmp", "私有");
		await fixtureFile(root, "tracked.tmp", "强制跟踪");
		await runGit(root, ["add", "-f", "tracked.tmp"]);
		await runGit(cwd, ["update-index", "--add", "--cacheinfo", "160000", (await runGit(cwd, ["rev-parse", "HEAD"])).trim(), "module"]);
		const discovery = new GitFilesDiscovery(), store = new FilesystemSnapshotStore(privateRoot, discovery);
		const engine = new RestoreEngine({ workspaceRoot: cwd, discovery, store });
		try {
			const topology = await discovery.discover(cwd);
			const before = await store.capture(topology);
			expect(before.roots.map(r => [r.relativeRoot, r.state, r.ignoredPresentPaths])).toEqual([
				[".", "active", ["vendor/hidden"]], ["module", "uninitialized", []], ["vendor/lib", "active", ["private.tmp"]],
			]);
			expect(await store.listVisibleLeafPaths(topology)).toEqual([".gitignore", "README.md", "vendor/lib/.gitignore",
				"vendor/lib/README.md", "vendor/lib/tracked.tmp", "vendor/lib/visible.outer"]);
			const id = checksum("仅内层可见");
			await expect(store.readBlob(before.manifestId, ".", id, "vendor/lib/visible.outer")).rejects.toThrow();
			await expect(store.readBlob(before.manifestId, ".", id)).rejects.toThrow();
			for (const path of ["module/file", "vendor/lib/new.tmp", "vendor/lib", "vendor"]) {
				await expect(store.assertMutablePaths(topology, [{ path, directory: false, removing: false, fileModes: [] }])).rejects.toThrow();
			}
			await fixtureFile(root, "visible.outer", "改变");
			const after = await store.captureBaseline(topology, before);
			expect(after.roots[0]!.treeId).toBe(before.roots[0]!.treeId);
			expect(after.manifestId).not.toBe(before.manifestId);
			const undo = await engine.plan(after, before);
			expect((await engine.apply(undo, before)).code).toBe("ok");
			const redo = await engine.plan(before, after);
			await runGit(cwd, ["update-index", "--force-remove", "module"]);
			expect((await engine.apply(redo, after)).code).toBe("restore_failed_safe");
			expect(await readFile(join(root, "visible.outer"), "utf8")).toBe("仅内层可见");
		} finally { await discovery.dispose(); }
	});

	it("单根 files-git 使用真实索引和仓库忽略规则，嵌套根、未检出的子模块及新忽略目标不可接管", async () => {
		const { cwd, root, privateRoot } = await fixture();
		await createGitRepo(cwd);
		await createNestedRepo(cwd, "nested");
		await fixtureFile(cwd, ".gitignore", "vendor/\n*.tmp\n!allowed.tmp\n");
		await fixtureFile(cwd, ".git/info/exclude", "private\n");
		await fixtureFile(root, "global", "*.secret\n");
		await runGit(cwd, ["config", "core.excludesFile", join(root, "global")]);
		for (const path of ["vendor/a", "vendor/b", "private", "x.secret", "allowed.tmp", "x.tmp"]) await fixtureFile(cwd, path, path);
		await runGit(cwd, ["add", "-f", "vendor/a"]);
		await runGit(cwd, ["update-index", "--add", "--cacheinfo", "160000", (await runGit(cwd, ["rev-parse", "HEAD"])).trim(), "module"]);
		const discovery = new FilesystemDiscovery(gitFileVisibility);
		const topology = await discovery.discover(cwd), store = new FilesystemSnapshotStore(privateRoot, discovery);
		const snapshot = await store.capture(topology);
		expect(await store.listVisibleLeafPaths(topology)).toEqual([".gitignore", "README.md", "allowed.tmp", "vendor/a"]);
		expect(snapshot.roots[0]!.ignoredPresentPaths).toEqual(["nested", "private", "vendor/b", "x.secret", "x.tmp"]);
		const mutate = (path: string, directory = false) => store.assertMutablePaths(topology, [{ path, directory, removing: false, fileModes: [] }]);
		await mutate("vendor/a");
		await expect(mutate("nested/new-dir", true)).rejects.toThrow("忽略");
		for (const path of ["vendor/b", "nested/README.md", "module/file", "future.secret"]) await expect(mutate(path)).rejects.toThrow("忽略");
		const scan = await discovery.scan(cwd, new FileScope(cwd, ["allowed.tmp"]), new Set(), true, new Set());
		await fixtureFile(cwd, ".gitignore", "*.tmp\n");
		await expect(scan.verify()).rejects.toThrow("忽略规则发生变化");
		const git = vi.spyOn(GitRunner.prototype, "run").mockRejectedValue(new Error("Git 不可用"));
		await expect(store.capture(topology)).rejects.toThrow();
		expect(git).toHaveBeenCalled();
		git.mockClear();
		await store.assertComplete(snapshot.manifestId);
		expect(git).not.toHaveBeenCalled();
	});

	it("files-git 同层目录共用一次忽略查询，不能与 files 混用恢复计划", async () => {
		const { cwd, privateRoot, store, topology, engine } = await fixture();
		await createGitRepo(cwd);
		for (let i = 0; i < 20; i++) await fixtureFile(cwd, "dir-" + i + "/a", "a");
		const plain = await store.capture(topology);
		const discovery = new FilesystemDiscovery(gitFileVisibility);
		const aware = new FilesystemSnapshotStore(privateRoot, discovery);
		const git = vi.spyOn(GitRunner.prototype, "run");
		const snapshot = await aware.capture(await discovery.discover(cwd));
		expect(git.mock.calls.filter(([args]) => args.includes("ls-files"))).toHaveLength(1);
		expect(git.mock.calls.filter(([args]) => args.includes("check-ignore"))).toHaveLength(3);
		await expect(engine.plan(plain, snapshot)).rejects.toThrow("可见性");
	});

	it("files-git 在扫描中同长度改写索引仍能识别，可见范围不跨扫描缓存", async () => {
		const { cwd } = await fixture();
		await createGitRepo(cwd);
		await fixtureFile(cwd, ".gitignore", "*.tmp\n");
		await fixtureFile(cwd, "a.tmp", "a"); await fixtureFile(cwd, "b.tmp", "b");
		await runGit(cwd, ["add", "-f", "a.tmp"]);
		const index = join(cwd, ".git", "index"), before = await readFile(index);
		await runGit(cwd, ["rm", "--cached", "a.tmp"]);
		await runGit(cwd, ["add", "-f", "b.tmp"]);
		const after = await readFile(index);
		expect(after.length).toBe(before.length);
		await writeFile(index, before);
		const scan = () => gitFileVisibility(cwd, new FileScope(cwd));
		const first = await scan();
		expect(await first.ignored(["a.tmp", "b.tmp"])).toEqual(new Set(["b.tmp"]));
		await writeFile(index, after);
		await expect(first.verify()).rejects.toThrow("索引或忽略规则发生变化");
		expect(await (await scan()).ignored(["a.tmp", "b.tmp"])).toEqual(new Set(["a.tmp"]));
	});

	it("files-git 分裂索引不使用单文件证明", async () => {
		const { cwd } = await fixture();
		await createGitRepo(cwd);
		await runGit(cwd, ["update-index", "--split-index"]);
		const git = vi.spyOn(GitRunner.prototype, "run");
		await (await gitFileVisibility(cwd, new FileScope(cwd))).verify();
		expect(git.mock.calls.filter(([args]) => args.includes("ls-files"))).toHaveLength(2);
	});

	it("files-git 标记和会话记录均固定可见性，不能用普通 files 恢复", async () => {
		const { cwd, privateRoot } = await fixture();
		const identity = { path: join(privateRoot, "session"), headerChecksum: checksum("test") };
		await expect(bindSnapshotBackend(privateRoot, cwd, identity, [], "files-git")).rejects.toThrow("工作树根");
		await createGitRepo(cwd);
		expect(await bindSnapshotBackend(privateRoot, cwd, identity, [], "files-git")).toBe("files-git");
		expect(await bindSnapshotBackend(privateRoot, cwd, identity, [], "auto")).toBe("files-git");
		await expect(bindSnapshotBackend(privateRoot, cwd, identity, [], "files")).rejects.toThrow("不同格式");
		const start = { type: "custom", customType: "pi-undo:start", data: { snapshotBackend: "files-git" } };
		await expect(bindSnapshotBackend(privateRoot, cwd, { ...identity, path: "other" }, [start], "files")).rejects.toThrow("不同格式");
	});

	it("Git 与文件清单不串库，旧会话不能通过环境变量改写历史格式", async () => {
		const { cwd, topology, store, privateRoot } = await fixture();
		await fixtureFile(cwd, "a", "旧");
		const old = new SnapshotStore({ storeRoot: privateRoot });
		const git = await old.capture(await new RootDiscovery().discover(cwd));
		const file = await store.capture(topology);
		await expect(old.loadManifest(file.manifestId)).rejects.toMatchObject({ code: "manifest_not_found" });
		await expect(store.loadManifest(git.manifestId)).rejects.toMatchObject({ code: "manifest_not_found" });
		const identity = { path: join(privateRoot, "session"), headerChecksum: checksum("会话") };
		const start = { type: "custom", customType: "pi-undo:start", data: { beforeManifestId: git.manifestId } };
		await expect(bindSnapshotBackend(privateRoot, cwd, identity, [start], "files")).rejects.toThrow("不同格式");
		expect(await bindSnapshotBackend(privateRoot, cwd, identity, [start], "git")).toBe("git");
		await expect(bindSnapshotBackend(privateRoot, cwd, identity, [], "files")).rejects.toThrow("不同格式");
		await expect(bindSnapshotBackend(privateRoot, cwd, identity, [], "btrfs")).rejects.toThrow("未知");
	});

	it("会话文件和新会话目录分开时查找原快照，兼容已绑定目录但不猜测双重历史", async () => {
		const { root, cwd } = await fixture(), dir = join(root, "配置目录"), file = join(root, "另一目录", "会话.jsonl");
		const id = { path: file, headerChecksum: checksum("会话") }, a = join(dir, ".pi-undo"), b = join(root, "另一目录", ".pi-undo");
		expect(await sessionPrivateRoot(file, dir, cwd, id)).toBe(a);
		expect(await sessionPrivateRoot(join(cwd, "会话.jsonl"), dir, cwd, id)).toBe(a);
		await bindSnapshotBackend(b, cwd, id, [], "files");
		expect(await sessionPrivateRoot(file, dir, cwd, id)).toBe(b);
		expect(await sessionPrivateRoot(file, dir, cwd, { ...id, headerChecksum: checksum("另一会话") })).toBe(a);
		await bindSnapshotBackend(a, cwd, id, [], "files");
		await expect(sessionPrivateRoot(file, dir, cwd, id)).rejects.toThrow("两个私有目录");
	});

	it("无会话模式把私有 store 放到工作区外", async () => {
		const { root, cwd } = await fixture();
		const identity = { path: join(root, "volatile-session.jsonl"), headerChecksum: checksum("volatile") };
		const privateRoot = await sessionPrivateRoot(undefined, cwd, cwd, identity);
		expect(privateRoot).toBe(join(root, ".pi-undo-sessions"));
	});

	it("workspace 包含会话私有目录时退到工作区外的确定性目录", async () => {
		const { cwd } = await fixture();
		const sessionDir = join(cwd, ".pi", "agent", "sessions");
		await mkdir(sessionDir, { recursive: true });
		const file = join(sessionDir, "会话.jsonl");
		await writeFile(file, "{}\n");
		const identity = { path: file, headerChecksum: checksum("会话") };
		const privateRoot = await sessionPrivateRoot(file, sessionDir, cwd, identity);
		try {
			expect(isWithin(cwd, privateRoot)).toBe(false);
			if (process.platform !== "win32") {
				for (const path of [privateRoot, dirname(privateRoot)]) {
					const stat = await lstat(path);
					expect(stat.uid).toBe(process.getuid!());
					expect(stat.mode & 0o777).toBe(0o700);
				}
			}
			expect(await bindSnapshotBackend(privateRoot, cwd, identity, [], "files")).toBe("files");
			expect(await sessionPrivateRoot(file, sessionDir, cwd, identity)).toBe(privateRoot);
		} finally {
			await rm(privateRoot, { recursive: true, force: true });
		}
	});

	it("工作区内的配置目录仍能找回外部 JSONL 旁的旧历史", async () => {
		const { root, cwd } = await fixture();
		const dir = join(root, "另存会话"), file = join(dir, "会话.jsonl");
		const identity = { path: file, headerChecksum: checksum("会话") };
		const adjacent = join(dir, ".pi-undo");
		await bindSnapshotBackend(adjacent, cwd, identity, [], "files");
		expect(await sessionPrivateRoot(file, join(cwd, "sessions"), cwd, identity)).toBe(adjacent);
	});

	it.for(["git", "files"])("%s 会话目录内的嵌套仓库不进入快照，恢复和回执也不能接管会话文件", async (backend) => {
		const { cwd, privateRoot, discovery } = await fixture();
		const ignoredPaths = ["sessions"];
		const store = backend === "files" ? new FilesystemSnapshotStore(privateRoot, discovery, undefined, ignoredPaths)
			: new SnapshotStore({ storeRoot: privateRoot, ignoredPaths });
		await createNestedRepo(cwd, "sessions/nested");
		await fixtureFile(cwd, "sessions/current.jsonl", "会话");
		await fixtureFile(cwd, "sessions-other/keep.txt", "普通文件");
		const topology = await (backend === "files" ? discovery : new RootDiscovery()).discover(cwd);
		const before = await store.capture(topology);
		expect(await store.listVisibleLeafPaths(topology)).toEqual(["sessions-other/keep.txt"]);
		await fixtureFile(cwd, "sessions/nested/README.md", "会话中写入");
		expect((await store.capture(topology)).manifestId).toBe(before.manifestId);
		const path = "sessions/current.jsonl";
		await expect(store.assertMutablePaths(topology, [{ path, directory: false, removing: true, fileModes: [] }])).rejects.toThrow("Pi 会话");
		await expect(store.patchFileImages(topology, before, new Map([[path, null]]))).rejects.toThrow("Pi 会话");
	});

	it("无会话模式在工作区兄弟目录不可用时仍选择工作区外目录", async () => {
		const { root, cwd } = await fixture();
		await writeFile(join(root, ".pi-undo-sessions"), "占位");
		const identity = { path: join(root, "volatile-session.jsonl"), headerChecksum: checksum("volatile") };
		const privateRoot = await sessionPrivateRoot(undefined, join(cwd, ".pi", "agent"), cwd, identity);
		try {
			expect(isWithin(cwd, privateRoot)).toBe(false);
			expect(privateRoot).not.toBe(join(root, ".pi-undo-sessions"));
			expect(await sessionPrivateRoot(undefined, join(cwd, ".pi", "agent"), cwd, identity)).toBe(privateRoot);
			expect(await bindSnapshotBackend(privateRoot, cwd, identity, [], "files")).toBe("files");
		} finally {
			await rm(privateRoot, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("拒绝把私有目录直接放在工作区或通过链接重定向进去", async () => {
		const { root, cwd, topology, discovery, privateRoot } = await fixture();
		await expect(new FilesystemSnapshotStore(join(cwd, "store"), discovery).capture(topology)).rejects.toThrow();
		await mkdir(privateRoot);
		await symlink(cwd, join(privateRoot, "files-v1"), "dir");
		await expect(new FilesystemSnapshotStore(privateRoot, discovery).capture(topology)).rejects.toThrow();
		await symlink(cwd, join(root, "alias"), "dir");
		const id = { path: join(root, "session"), headerChecksum: checksum("s") };
		await expect(bindSnapshotBackend(join(root, "alias", "store"), cwd, id, [], "files")).rejects.toThrow();
		expect(await readdir(cwd)).toEqual([]);
	});
});
