import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";

import { measureFileHistory } from "../scripts/file-history.ts";
import type { Change } from "../src/file-history-source.ts";
import { AfterManifestIndex } from "../src/after-manifest-index.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import type { CheckpointRecord, ManifestId } from "../src/model.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { createGitRepo, createNestedRepo, privateGit } from "./fixtures.ts";

const temporary: string[] = [];
afterEach(async () => { for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function fixture(nested = false) {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-sample-")));
	temporary.push(dir);
	const { root } = await createGitRepo(join(dir, "project"));
	if (nested) await createNestedRepo(root, "child");
	const topology = await new RootDiscovery().discover(root);
	const sessions = join(dir, "sessions"), base = join(sessions, "--project--", "child", "run-0");
	await mkdir(base, { recursive: true });
	const storeRoot = join(base, ".pi-undo"), store = new SnapshotStore({ storeRoot });
	const file = join(base, "history.jsonl");
	const header = { id: "session", timestamp: new Date().toISOString(), cwd: root };
	await writeFile(file, JSON.stringify({ type: "session", ...header }) + "\n");
	async function record(before: ManifestId, after: ManifestId, changedPaths: string[], extra: Partial<CheckpointRecord> = {}) {
		const start = randomUUID(), user = randomUUID();
		const payload = { schemaVersion: 1 as const, checkpointId: randomUUID(), runId: randomUUID(),
			sessionIdentity: { path: file, headerChecksum: checksum(canonicalJson(header)) },
			startEntryId: start, userEntryId: user, endLeafId: user, rawPrompt: "不要复制此提示词",
			beforeManifestId: before, afterManifestId: after, changedPaths, ...extra };
		const cp = { ...payload, checksum: checksum(canonicalJson(payload)) };
		await appendFile(file, [
			{ id: start, parentId: null, type: "custom", customType: "pi-undo:start", data: { beforeManifestId: before } },
			{ id: user, parentId: start, type: "message", message: { role: "user" } },
			{ id: randomUUID(), parentId: user, type: "custom", customType: "pi-undo:checkpoint", data: cp },
		].map(e => JSON.stringify(e) + "\n").join(""));
		return cp;
	}
	return { root, file, sessions, store, storeRoot, record, capture: (scope?: string[]) => store.capture(topology, scope) };
}

it("只打包声明的变化，独立读回增删、二进制、权限及跨根同名文件，去重中间版本", async () => {
	const { root, sessions, capture, record } = await fixture(true);
	await writeFile(join(root, "大文件.zip"), randomBytes(1024 * 1024));
	await writeFile(join(root, "old"), "删除");
	const a = await capture();
	const binary = Buffer.from([0, 255, 128, 20]);
	await writeFile(join(root, "new"), binary);
	await unlink(join(root, "old"));
	await writeFile(join(root, "README.md"), "中间版本");
	await writeFile(join(root, "child/README.md"), "子库");
	const b = await capture();
	await record(a.manifestId, b.manifestId, ["README.md", "child/README.md", "new", "old"]);
	await writeFile(join(root, "README.md"), "末尾");
	if (process.platform !== "win32") await chmod(join(root, "new"), 0o755);
	const c = await capture();
	await record(b.manifestId, c.manifestId, ["README.md", "new"]);
	await rm(root, { recursive: true });
	let output = "";
	const result = await measureFileHistory(sessions, async dir => {
		output = dir;
		const json = gunzipSync(await readFile(join(dir, "changes.json.gz"))).toString();
		expect(json).not.toContain("不要复制此提示词");
		expect(json).not.toContain("大文件.zip");
		const rows: { changes: Change[] }[] = JSON.parse(json).checkpoints;
		const read = (id: string | null) => execFileSync("git", [...privateGit(dir), "cat-file", "blob", id!]);
		const [main, child, added, deleted] = rows[0]!.changes;
		expect(read(main!.before!.id).toString()).toBe("fixture\n");
		expect(read(main!.after!.id).toString()).toBe("中间版本");
		expect(read(child!.after!.id).toString()).toBe("子库");
		expect(added!.before).toBeNull();
		expect(read(added!.after!.id)).toEqual(binary);
		expect(read(deleted!.before!.id).toString()).toBe("删除");
		expect(deleted!.after).toBeNull();
		expect(rows[1]!.changes[0]!.before).toEqual(main!.after);
		expect(read(rows[1]!.changes[0]!.after!.id).toString()).toBe("末尾");
		if (process.platform !== "win32") expect(rows[1]!.changes[1]!.after!.mode).toBe(0o100755);
	});
	expect(result).toMatchObject({ rebuilt: 2, skipped: {}, blobs: 6 });
	expect(result.archive).toBeLessThan(result.stores / 4);
	await expect(realpath(output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("区分待确认与已归属路径，拒绝把未观察的路径当作新增或把分叉当作原检查点", async () => {
	const { root, file, sessions, capture, record } = await fixture();
	const a = await capture(["README.md"]);
	await writeFile(join(root, "README.md"), "改写");
	const b = await capture(["README.md"]);
	await record(a.manifestId, b.manifestId, [], { writeScope: "tool-files-v1", writeVersions: [],
		review: [{ path: "README.md", status: "修改", head: "absent:" + randomUUID(), stamp: "stamp",
			beforeNonce: randomUUID(), afterNonce: randomUUID() }] });
	await record(a.manifestId, b.manifestId, ["missing"]);
	await copyFile(file, join(sessions, "fork.jsonl"));
	const report = await measureFileHistory(sessions);
	expect(report).toMatchObject({ total: 4, rebuilt: 1, skipped: { coverage: 1, foreign: 2 }, reviews: 1, blobs: 2 });
});

it("旧目录只保存类型和已声明的叶子，缺子项时不把目录冒充成可恢复版本", async () => {
	const { root, sessions, capture, record } = await fixture();
	const a = await capture();
	await mkdir(join(root, "dir"));
	await writeFile(join(root, "dir/file"), "新增");
	const b = await capture();
	await record(a.manifestId, b.manifestId, ["dir", "dir/file"]);
	await record(b.manifestId, a.manifestId, ["dir"]);
	const report = await measureFileHistory(sessions, async dir => {
		const index = JSON.parse(gunzipSync(await readFile(join(dir, "changes.json.gz"))).toString());
		expect(index.checkpoints[0].changes[0]).toEqual({ path: "dir", before: null, after: { id: null, mode: 0o040000, size: 0 } });
	});
	expect(report).toMatchObject({ rebuilt: 1, changes: 2, blobs: 1, versions: 1, skipped: { directory: 1 } });
});

it("独立子根增删只留存声明的版本，不视为可直接恢复的检查点", async () => {
	const { root, store, sessions, capture, record } = await fixture();
	const a = await capture();
	const child = await createNestedRepo(root, "deps/child");
	await writeFile(join(child.root, "README.md"), "独立子根");
	await writeFile(join(child.root, "other"), "不在范围内");
	const b = await store.capture(await new RootDiscovery().discover(root));
	const paths = ["deps", "deps/child", "deps/child/README.md"];
	await record(a.manifestId, b.manifestId, paths);
	await record(b.manifestId, a.manifestId, paths);
	await rm(root, { recursive: true });
	const report = await measureFileHistory(sessions, async dir => {
		const rows = JSON.parse(gunzipSync(await readFile(join(dir, "changes.json.gz"))).toString()).checkpoints;
		expect(rows[0].archiveOnly).toBe("topology");
		const id = rows[0].changes[2].after.id;
		expect(rows[1].changes[2]).toMatchObject({ before: { id }, after: null });
		expect(execFileSync("git", [...privateGit(dir), "cat-file", "blob", id]).toString()).toBe("独立子根");
	});
	expect(report).toMatchObject({ rebuilt: 0, archiveOnly: { topology: 2 }, archiveOnlyPaths: 6, skipped: {}, blobs: 1 });
});

it("目录下有忽略项时仅留存可见变化，直接声明忽略路径时整轮保留原库", async () => {
	const { root, sessions, capture, record } = await fixture();
	await writeFile(join(root, ".gitignore"), "*.log\n");
	const a = await capture();
	await mkdir(join(root, "dir"));
	await writeFile(join(root, "dir/skip.log"), "不应导出");
	await writeFile(join(root, "dir/file"), "可见变化");
	const b = await capture();
	await record(a.manifestId, b.manifestId, ["dir", "dir/file"]);
	await record(b.manifestId, a.manifestId, ["dir/skip.log"]);
	expect(await measureFileHistory(sessions)).toMatchObject({ rebuilt: 0, archiveOnly: { ignored: 1 },
		archiveOnlyPaths: 2, skipped: { ignored: 1 }, skippedPaths: 1, blobs: 1 });
});

it("正确解析已物化的修改后版本，未物化、缺失和空对话分别计数", async () => {
	const { root, store, storeRoot, sessions, capture, record } = await fixture();
	const a = await capture();
	await writeFile(join(root, "README.md"), "改写");
	const b = await capture();
	const cp = await record(a.manifestId, a.manifestId, ["README.md"]);
	await new AfterManifestIndex(storeRoot, store).save(cp, b);
	await record(a.manifestId, a.manifestId, ["README.md"]);
	await record(a.manifestId, "b".repeat(64) as ManifestId, ["README.md"]);
	await record(a.manifestId, a.manifestId, []);
	expect(await measureFileHistory(sessions)).toMatchObject({ total: 4, rebuilt: 1, conversation: 1,
		skipped: { pending: 1, manifest_not_found: 1 }, skippedPaths: 2, versions: 2 });
});

it("源数据发生变化或含外部链接时拒绝报告，退出清除本次临时副本", async () => {
	const { sessions, file } = await fixture();
	let output = "";
	await expect(measureFileHistory(sessions, async dir => {
		output = dir;
		await appendFile(file, "\n");
	})).rejects.toThrow("源数据发生变化");
	await expect(realpath(output)).rejects.toMatchObject({ code: "ENOENT" });
	if (process.platform !== "win32") {
		await symlink(file, join(sessions, "alias.jsonl"));
		await expect(measureFileHistory(sessions)).rejects.toThrow("拒绝链接");
	}
});
