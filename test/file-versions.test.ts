import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as atomic from "../src/atomic-fs.ts";
import * as nativeSync from "../src/native-sync.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { FileVersions } from "../src/file-versions.ts";
import { TextFragments } from "../src/text-fragments.ts";
import type { PathVersion } from "../src/model.ts";

let root: string, workspace: string, index: string, store: FileVersions;
beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-version-batch-")));
	workspace = join(root, "workspace"); index = join(root, "file-versions-v1");
	await mkdir(workspace);
	store = new FileVersions(index, workspace);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

const img = (value: string) => ({ bytes: Buffer.from(value), mode: 0o100644 });
const undo = (v: PathVersion) => ({ path: v.path, before: v.after, after: v.before });
async function shard(dir: string) {
	const s = await lstat(join(workspace, dir), { bigint: true });
	const id = checksum(`${s.dev}:${s.ino}:${s.birthtimeNs}`);
	return { id, file: join(index, id + ".json") };
}
async function record(dirs: string[]) {
	await Promise.all(dirs.map((d) => mkdir(join(workspace, d))));
	return [...(await store.record(dirs.map((d) => ({ path: d + "/A", before: img("0"), after: img("1") })))).values()];
}

describe("跨目录版本分片的批量持久化", () => {
	it("15 个独立分片仍是旧格式，每批只同步一次索引目录；只读检查不刷盘", async () => {
		const sync = vi.spyOn(atomic, "fsyncDirectory"), stage = vi.spyOn(atomic, "stageJsonReplacement");
		const versions = await record(Array.from({ length: 15 }, (_, i) => "d" + i));
		const dirsSynced = () => sync.mock.calls.filter(([path]) => path === index).length;
		expect(stage).toHaveBeenCalledTimes(15);
		expect(dirsSynced()).toBe(1);
		for (const v of versions) {
			const { id, file } = await shard(v.path.split("/")[0]!);
			const payload = { schemaVersion: 1, id, heads: { [checksum("A")]: v.after } };
			expect(await readFile(file, "utf8")).toBe(canonicalJson({ ...payload, checksum: checksum(canonicalJson(payload)) }));
		}
		stage.mockClear(); sync.mockClear();
		const resumed = new FileVersions(index, workspace), reverse = versions.map(undo);
		expect(await resumed.conflicts(reverse)).toEqual([]);
		expect(stage).not.toHaveBeenCalled(); expect(dirsSynced()).toBe(0);
		await resumed.advance(reverse);
		expect(stage).toHaveBeenCalledTimes(15); expect(dirsSynced()).toBe(1);
		expect(await resumed.conflicts(versions)).toEqual([]);
		expect(await readdir(index)).toHaveLength(15);
	});

	it("独立版本并发记录文本片段，失败后仍等待在途写入结束", async () => {
		let release!: () => void;
		const gate = new Promise<void>(done => { release = done; });
		const track = vi.spyOn(TextFragments.prototype, "track").mockImplementationOnce(() => gate)
			.mockRejectedValueOnce(new Error("片段写入中断"));
		const done = vi.fn();
		const pending = store.record(["a", "b"].map(path => ({ path, before: img("之前"), after: img("之后") })))
			.then(done, error => { done(); return error; });
		try {
			await vi.waitFor(() => expect(track).toHaveBeenCalledTimes(2));
			expect(done).not.toHaveBeenCalled();
		} finally { release(); }
		expect(await pending).toMatchObject({ message: "片段写入中断" });
	});

	it("同目录并行发布不同文件不会互相覆盖版本头", async () => {
		const tasks = Array.from({ length: 12 }, (_, i) => {
			const path = "目标" + i;
			return new FileVersions(index, workspace).record([{ path, before: img("原文"), after: img(path) }])
				.then((versions) => versions.get(path)!);
		});
		const versions = await Promise.all(tasks);
		expect(await store.conflicts(versions.map(undo))).toEqual([]);
	});

	it("不保留补记凭据的路径仍使原版本失效", async () => {
		const versions = await record(["临时", "主目录"]);
		const heads = await store.invalidate(versions.map((v) => v.path), new Set(["主目录/A"]));
		expect([...heads.keys()]).toEqual(["主目录/A"]);
		expect(await new FileVersions(index, workspace).conflicts(versions.map(undo))).toEqual(["主目录/A", "临时/A"].sort());
	});

	it.each(["失败", "不支持"] as const)("分片屏障%s时不能提前发布任何版本头", async (outcome) => {
		const versions = await record(Array.from({ length: 8 }, (_, i) => "d" + i));
		const files = await Promise.all(versions.map(async (v) => (await shard(v.path.split("/")[0]!)).file));
		const original = await Promise.all(files.map((file) => readFile(file)));
		vi.spyOn(nativeSync, "canSyncVersionShards").mockResolvedValue(true);
		const barrier = vi.spyOn(nativeSync, "syncVersionShards").mockImplementation(async (_dir, shards) => {
			expect(shards).toHaveLength(8);
			expect(await Promise.all(files.map((p) => readFile(p)))).toEqual(original);
			for (const s of shards) expect(checksum(await readFile(s.temporary))).toBe(s.digest);
			if (outcome === "失败") throw new Error("模拟分片刷盘失败");
			return false;
		});
		const stage = vi.spyOn(atomic, "stageJsonReplacement");
		const reverse = versions.map(undo);
		const advance = store.advance(reverse);
		if (outcome === "失败") {
			await expect(advance).rejects.toThrow("模拟分片刷盘失败");
			expect(await Promise.all(files.map((p) => readFile(p)))).toEqual(original);
			expect(await new FileVersions(index, workspace).conflicts(reverse)).toEqual([]);
		} else {
			await advance;
			expect(stage.mock.calls.filter(([, , , sync]) => sync !== false)).toHaveLength(8);
			expect(await new FileVersions(index, workspace).conflicts(versions)).toEqual([]);
		}
		expect(stage.mock.calls.filter(([, , , sync]) => sync === false)).toHaveLength(8);
		expect(barrier).toHaveBeenCalledOnce(); expect(await readdir(index)).toHaveLength(8);
	});

	it.each(["退出未确认", "目录替换"] as const)("没有可信的退出与目录绑定证明时不清理或发布临时文件：%s", async (why) => {
		const versions = await record(Array.from({ length: 8 }, (_, i) => "d" + i));
		const before = (await readdir(index)).sort();
		vi.spyOn(nativeSync, "canSyncVersionShards").mockResolvedValue(true);
		vi.spyOn(nativeSync, "syncVersionShards").mockImplementation(async (_dir, shards) => {
			if (why === "退出未确认") throw Object.assign(new Error(why), { code: "git_termination_failed" });
			await rename(index, index + "-old"); await mkdir(index);
			await Promise.all(shards.map(({ temporary }) => writeFile(temporary, "不是本批文件")));
			return true;
		});
		await expect(store.advance(versions.map(undo))).rejects.toThrow(why === "退出未确认" ? why : "目录绑定");
		const files = await readdir(index);
		expect(files.filter((f) => f.endsWith(".tmp"))).toHaveLength(8);
		if (why === "退出未确认") {
			expect(files.filter((f) => f.endsWith(".json")).sort()).toEqual(before);
			expect(await new FileVersions(index, workspace).conflicts(versions.map(undo))).toEqual([]);
		} else {
			expect(await Promise.all(files.map((p) => readFile(join(index, p), "utf8")))).toEqual(Array(8).fill("不是本批文件"));
		}
	});

	it("按真实父目录读取旧版分片；改名后仍衔接历史，父子会话看到同一份版本", async () => {
		await mkdir(index); await mkdir(join(workspace, "old"));
		const { id, file } = await shard("old");
		const prior = checksum("1") + ":" + randomUUID();
		const payload = { schemaVersion: 1, id, heads: { [checksum("A")]: prior } };
		await writeFile(file, canonicalJson({ ...payload, checksum: checksum(canonicalJson(payload)) }));
		if (process.platform !== "win32") await chmod(file, 0o640);
		await rename(join(workspace, "old"), join(workspace, "new")); await mkdir(join(workspace, "old"));
		const writes = await store.record(["new/A", "old/A"].map((path) => ({ path, before: img("1"), after: img("2") })));
		const moved = writes.get("new/A")!, replaced = writes.get("old/A")!;
		expect(moved.before).toBe(prior); expect(replaced.before).not.toBe(prior);
		if (process.platform !== "win32") expect((await lstat(file)).mode & 0o777).toBe(0o640);
		const child = new FileVersions(index, join(workspace, "new"));
		await child.advance([{ ...undo(moved), path: "A" }]);
		expect(await store.conflicts([moved, undo(replaced)])).toEqual([]);
	});

	it("同一真实目录通过不同拼法访问时不会并行覆盖自己的分片", async ({ skip }) => {
		await mkdir(join(workspace, "Dir"));
		if (!await lstat(join(workspace, "dir")).then((s) => s.isDirectory(), () => false)) return skip();
		const versions = await store.record(["Dir/A", "dir/B"].map((path) => ({ path, before: img("0"), after: img("1") })));
		expect(await store.conflicts([...versions.values()].map(undo))).toEqual([]);
		expect(await readdir(index)).toHaveLength(1);
	});

	it("任一分片校验失败，不发布健康分片，也不留下本次准备的临时文件", async () => {
		const vs = await record(["ok", "bad"]);
		const ok = (await shard("ok")).file, bad = (await shard("bad")).file;
		const original = await readFile(ok);
		const corrupt = JSON.parse(await readFile(bad, "utf8")); corrupt.checksum = "0".repeat(64);
		await writeFile(bad, JSON.stringify(corrupt));
		await expect(store.advance(vs.map(undo))).rejects.toThrow("校验失败");
		expect(await readFile(ok)).toEqual(original); expect(await readdir(index)).toHaveLength(2);
	});

	it("部分 rename 成功时等待整批退出；重启接受旧头或目标头，补上剩余分片", async () => {
		const versions = await record(["ok", "bad"]), reverse = versions.map(undo);
		const missing = (await shard("bad")).file, stage = atomic.stageJsonReplacement;
		const fault = vi.spyOn(atomic, "stageJsonReplacement").mockImplementation(async (file, value, mode) => {
			const temporary = await stage(file, value, mode);
			if (file === missing) await unlink(temporary);
			return temporary;
		});
		const sync = vi.spyOn(atomic, "fsyncDirectory");
		await expect(store.advance(reverse)).rejects.toMatchObject({ code: "ENOENT" });
		expect(sync.mock.calls).toEqual([[index]]);
		expect(await readdir(index)).toHaveLength(2);
		fault.mockRestore();
		const resumed = new FileVersions(index, workspace);
		expect(await resumed.conflicts(reverse)).toEqual(["ok/A"]);
		expect(await resumed.conflicts(reverse, true)).toEqual([]);
		await resumed.advance(reverse);
		expect(await resumed.conflicts(versions)).toEqual([]);
	});

	it("rename 后索引目录同步失败：不报成功，即使所有版本已到目标，重放仍须重新同步", async () => {
		const versions = await record(["x", "y"]), reverse = versions.map(undo);
		const fault = vi.spyOn(atomic, "fsyncDirectory").mockRejectedValueOnce(new Error("模拟索引同步失败"));
		await expect(store.advance(reverse)).rejects.toThrow("模拟索引同步失败");
		fault.mockClear();
		const stage = vi.spyOn(atomic, "stageJsonReplacement");
		await new FileVersions(index, workspace).advance(reverse);
		expect(fault.mock.calls).toEqual([[index]]); expect(stage).not.toHaveBeenCalled();
		expect(await store.conflicts(versions)).toEqual([]);
	});
});
