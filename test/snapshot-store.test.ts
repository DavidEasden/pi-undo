import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { access, chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import * as atomicFs from "../src/atomic-fs.ts";
import * as ignoredDirectoryScan from "../src/ignored-directory-scan.ts";
import { canonicalJson, checksum, ignoredPresentClosure } from "../src/encoding.ts";
import { AfterManifestIndex } from "../src/after-manifest-index.ts";
import { computeCheckpointDiff, prepareCheckpointDiff } from "../src/diff-view.ts";
import { GitRunError, GitRunner, type GitRunOptions, type GitRunResult } from "../src/git-runner.ts";
import type { CheckpointRecord, ManifestId, SessionFileIdentity, SnapshotManifest } from "../src/model.ts";
import { createOperationScope, runWithOperationContext } from "../src/operation-context.ts";
import { RootDiscovery, type RootDiscoveryReason, type RootTopology } from "../src/root-discovery.ts";
import type { NativeMetadataEntry, NativeMetadataPort } from "../src/native-metadata.ts";
import { changesNeedFullCapture, prepareSettlementScope } from "../src/settlement-scope.ts";
import { SnapshotStore, type CaptureDiagnostic } from "../src/snapshot-store.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { WorkspaceLock } from "../src/workspace-lock.ts";
import {
	createGitRepo,
	createLocalSubmodule,
	createNestedRepo,
	readGitMetadata,
	privateGit,
	runGit,
	writeFile as writeFixtureFile,
} from "./fixtures.ts";

const temporaryRoots: string[] = [];
const largeTreeScopeCount = process.platform === "win32" ? 512 : 4_096;

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(prefix: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	temporaryRoots.push(root);
	return root;
}

class FailingGitRunner extends GitRunner {
	constructor(private readonly shouldFail: (args: readonly string[]) => boolean) {
		super();
	}

	override run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		if (this.shouldFail(args)) {
			return Promise.reject(new Error(`注入 Git 失败：${args[0] ?? "unknown"}`));
		}
		return super.run(args, options);
	}
}

class StoppedGitRunner extends GitRunner {
	constructor(private readonly timedOut: boolean) {
		super();
	}

	override async run(): Promise<GitRunResult> {
		return {
			stdout: "", stdoutBytes: Buffer.alloc(0), stderr: "", code: null, killed: true,
			timedOut: this.timedOut, aborted: !this.timedOut,
		};
	}
}

class ChangingDiscovery extends RootDiscovery {
	private calls = 0;

	override async discover(workspaceRoot: string): Promise<RootTopology> {
		const topology = await super.discover(workspaceRoot);
		this.calls += 1;
		return this.calls < 2 ? topology : { ...topology, fingerprint: "changed-topology" };
	}
}

class ReasonRecordingDiscovery extends RootDiscovery {
	readonly reasons: RootDiscoveryReason[] = [];

	override async discover(
		workspaceRoot: string,
		reason: RootDiscoveryReason = "unspecified",
	): Promise<RootTopology> {
		this.reasons.push(reason);
		return super.discover(workspaceRoot, reason);
	}

	reset(): void {
		this.reasons.length = 0;
	}
}

class RecordingGitRunner extends GitRunner {
	readonly calls: Array<{ args: readonly string[]; options: GitRunOptions | undefined }> = [];

	override run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		this.calls.push({ args, options });
		return super.run(args, options);
	}
}

class ConcurrentBlobGitRunner extends RecordingGitRunner {
	active = 0;
	maximumActive = 0;
	batchCalls = 0;
	failFirst = false;
	readonly firstFailed = deferred();
	readonly secondStarted = deferred();
	readonly releaseSecond = deferred();

	override async run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		if (args[0] !== "cat-file" || args[1] !== "--batch") return super.run(args, options);
		const index = ++this.batchCalls;
		this.maximumActive = Math.max(this.maximumActive, ++this.active);
		try {
			if (this.failFirst && index === 1) {
				await this.secondStarted.promise;
				this.firstFailed.resolve();
				throw new Error("注入首个 blob 批次失败");
			}
			if (this.failFirst && index === 2) {
				this.secondStarted.resolve();
				await this.releaseSecond.promise;
			}
			return await super.run(args, options);
		} finally {
			this.active -= 1;
		}
	}
}

class TreeProbeGitRunner extends RecordingGitRunner {
	probeResult: "normal" | "limit" | "failed" | "invalid" | "omitted" | "cancel" = "normal";

	override async run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		if (args[0] === "ls-tree" && args.includes("--name-only") && this.probeResult !== "normal") {
			this.calls.push({ args, options });
			if (this.probeResult === "limit" || this.probeResult === "failed") {
				throw new GitRunError(this.probeResult === "limit" ? "git_output_limit" : "git_failed", "注入提示枚举失败");
			}
			if (this.probeResult === "cancel") {
				return { ...successfulGitResult(Buffer.alloc(0)), killed: true, aborted: true };
			}
			return successfulGitResult(Buffer.from(this.probeResult === "invalid" ? "不完整" : "dir/a.txt\0"));
		}
		return super.run(args, options);
	}
}

class ScopedObjectGitRunner extends RecordingGitRunner {
	afterCheck: (() => Promise<void>) | undefined;
	transformBatch: ((output: Buffer) => Buffer) | undefined;

	override async run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		const result = await super.run(args, options);
		if (args[0] === "cat-file" && args[1] === "--batch-check" && this.afterCheck !== undefined) {
			const callback = this.afterCheck;
			this.afterCheck = undefined;
			await callback();
		}
		if (args[0] === "cat-file" && args[1] === "--batch" && this.transformBatch !== undefined) {
			return successfulGitResult(this.transformBatch(Buffer.from(result.stdoutBytes)));
		}
		return result;
	}
}

class MissingOnceBatchCheckGitRunner extends RecordingGitRunner {
	missing = false;

	override run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		if (this.missing && args[0] === "cat-file" && args[1] === "--batch-check") {
			this.missing = false;
			this.calls.push({ args, options });
			const objectIds = String(options?.stdin).trim().split("\n");
			return Promise.resolve(successfulGitResult(Buffer.from(
				`${objectIds.map((objectId) => `${objectId} missing`).join("\n")}\n`,
			)));
		}
		return super.run(args, options);
	}
}

class OverridingManifestSnapshotStore extends SnapshotStore {
	loadManifestCalls = 0;

	override async loadManifest(id: ManifestId): Promise<SnapshotManifest> {
		this.loadManifestCalls += 1;
		return super.loadManifest(id);
	}
}

class CtimeRaceMetadataPort implements NativeMetadataPort {
	private calls = 0;
	private ctimeTouched = false;

	constructor(private readonly mutateContent: boolean) {}

	async inspect(workspaceRoot: string, paths: readonly string[]): Promise<readonly NativeMetadataEntry[]> {
		this.calls += 1;
		return Promise.all(paths.map(async (path): Promise<NativeMetadataEntry> => {
			const target = join(workspaceRoot, ...path.split("/"));
			const before = await lstat(target, { bigint: true });
			if (this.calls === 1 && !this.ctimeTouched && before.isFile()) {
				this.ctimeTouched = true;
				const hardLink = `${workspaceRoot}.ctime-link`;
				await link(target, hardLink);
				await unlink(hardLink);
			}
			if (this.calls === 2 && this.mutateContent) {
				await writeFile(target, "changed\n");
			}
			return {
				path,
				kind: before.isSymbolicLink() ? "symlink" : before.isFile() ? "file" : "other",
				dev: before.dev,
				ino: before.ino,
				mode: before.mode,
				size: before.size,
				mtimeNs: before.mtimeNs,
				ctimeNs: before.ctimeNs + (this.calls === 2 ? 1n : 0n),
			};
		}));
	}
}

class ToggleMissingBatchGitRunner extends GitRunner {
	missing = false;

	override run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		if (this.missing && args[0] === "cat-file" && args[1] === "--batch-check") {
			const objectIds = String(options?.stdin).trim().split("\n");
			return Promise.resolve(successfulGitResult(Buffer.from(
				`${objectIds.map((objectId) => `${objectId} missing`).join("\n")}\n`,
			)));
		}
		return super.run(args, options);
	}
}


class MutatingManifestAfterBlobReadGitRunner extends GitRunner {
	manifestPath: string | undefined;
	private mutated = false;

	override async run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		const result = await super.run(args, options);
		// 单个 blob 与批量 --batch 读取都属于 blob 读取；两种形式都要复现并发篡改窗口。
		const readsBlob = args[0] === "cat-file" && (args[1] === "blob" || args[1] === "--batch");
		if (!this.mutated && this.manifestPath !== undefined && readsBlob) {
			this.mutated = true;
			await writeFile(this.manifestPath, "{}\n");
		}
		return result;
	}
}

class MutatingAfterHashGitRunner extends GitRunner {
	private mutated = false;

	constructor(private readonly targetPath: string) {
		super();
	}

	override async run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		const result = await super.run(args, options);
		if (!this.mutated && args[0] === "hash-object") {
			this.mutated = true;
			await writeFile(this.targetPath, "external replacement\n");
		}
		return result;
	}
}

class RecordingWorkspaceLock extends WorkspaceLock {
	readonly identities: string[] = [];

	override async withLock<T>(identity: string, fn: () => Promise<T>): Promise<T> {
		this.identities.push(identity);
		return fn();
	}
}

class BlockingGitRunner extends GitRunner {
	readonly started = deferred();
	readonly release = deferred();
	private blocked = false;

	override async run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		if (!this.blocked && args[0] === "write-tree") {
			this.blocked = true;
			this.started.resolve();
			await this.release.promise;
		}
		return super.run(args, options);
	}
}

class InvalidUtf8TreeGitRunner extends GitRunner {
	override run(args: readonly string[], options?: GitRunOptions): Promise<GitRunResult> {
		if (args[0] === "ls-tree") {
			const bytes = Buffer.concat([
				Buffer.from(`100644 blob ${"a".repeat(40)} 1\t`),
				Buffer.from([0xff, 0x2e, 0x74, 0x78, 0x74, 0]),
			]);
			return Promise.resolve(successfulGitResult(bytes));
		}
		if (args[0] === "cat-file" && args[1] === "-e") {
			return Promise.resolve(successfulGitResult(new Uint8Array()));
		}
		return super.run(args, options);
	}
}

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolvePromise: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise?.() };
}

function successfulGitResult(bytes: Uint8Array): GitRunResult {
	return {
		stdout: Buffer.from(bytes).toString("utf8"),
		stdoutBytes: new Uint8Array(bytes),
		stderr: "",
		code: 0,
		killed: false,
		timedOut: false,
		aborted: false,
	};
}

async function filesBelow(root: string): Promise<string[]> {
	const result: string[] = [];
	async function visit(directory: string, prefix: string): Promise<void> {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const relativePath = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
			if (entry.isDirectory() && !entry.isSymbolicLink()) {
				await visit(join(directory, entry.name), relativePath);
			} else {
				result.push(relativePath);
			}
		}
	}
	await visit(root, "");
	return result.sort();
}

async function expectNoPublishedManifest(storeRoot: string): Promise<void> {
	const files = await filesBelow(storeRoot);
	expect(files.filter((file) => file.includes("/manifests/") && file.endsWith(".json"))).toEqual([]);
}

async function publishManifestWithIgnoredPath(
	storeRoot: string,
	manifest: SnapshotManifest,
	ignoredPresentPaths: readonly string[],
): Promise<SnapshotManifest> {
	const roots = manifest.roots.map((root, index) => {
		if (index !== 0) return root;
		return {
			...root,
			ignoredPresentPaths,
			ignoreClosure: ignoredPresentClosure({ ...root, ignoredPresentPaths }),
		};
	});
	const { manifestId: _manifestId, ...manifestFields } = manifest;
	const semantic: Omit<SnapshotManifest, "manifestId"> = { ...manifestFields, roots };
	const forged = {
		...semantic,
		manifestId: checksum(canonicalJson(semantic)) as ManifestId,
	};
	const sourcePath = (await filesBelow(storeRoot)).find(
		(path) => path.endsWith(`/manifests/${manifest.manifestId}.json`),
	);
	if (sourcePath === undefined) {
		throw new Error("测试 manifest 路径不存在");
	}
	await writeFixtureFile(
		storeRoot,
		`${dirname(sourcePath)}/${forged.manifestId}.json`,
		canonicalJson(forged),
	);
	return forged;
}

describe("SnapshotStore", () => {
	it("忽略规则与 Git 边界变化不允许增量 scope", () => {
		expect(changesNeedFullCapture(["nested/.gitignore"])).toBe(true);
		expect(changesNeedFullCapture(["nested/.gitattributes"])).toBe(true);
		expect(changesNeedFullCapture(["src/file.ts"])).toBe(false);
	});

	it("局部观察只能发布已观察的文件，范围外不能推断为缺失", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		const topology = await new RootDiscovery().discover(repository.root);
		const base = await temporaryRoot("pi-undo-store-");
		const sessions = join(base, "sessions");
		await mkdir(sessions);
		const alias = join(base, "alias");
		await symlink(sessions, alias, process.platform === "win32" ? "junction" : "dir");
		const storeRoot = join(alias, ".pi-undo");
		const store = new SnapshotStore({ storeRoot });
		const candidate = await store.observe(topology, ["README.md", "new.txt"], {});
		try {
			await expect(store.persistObservation(candidate, ["other.txt"])).rejects.toThrow("超出临时快照范围");
			expect(existsSync(join(storeRoot, "stores"))).toBe(false);
			await writeFixtureFile(repository.root, "new.txt", "稍后新增");
			const saved = await store.persistObservation(candidate, ["new.txt"]);
			expect(saved.scopePaths).toEqual(["new.txt"]);
			const reopened = new SnapshotStore({ storeRoot: join(sessions, ".pi-undo") });
			await reopened.assertComplete(saved.manifestId);
			expect(await reopened.listTree(saved.manifestId, ".")).toEqual([]);
		} finally { await store.discardObservations(); }
		await expect(store.loadManifest(candidate.manifestId)).rejects.toMatchObject({ code: "manifest_not_found" });
	});

	it("文件版本逐路径区分缺失，拒绝跨路径读取及被替换的文件表", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		const topology = await new RootDiscovery().discover(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-file-versions-");
		const store = new SnapshotStore({ storeRoot });
		const candidate = await store.observe(topology, undefined, {});
		try {
			const saved = await store.persistObservation(candidate, ["README.md", "absent"]);
			const dir = join(storeRoot, "stores");
			const path = join(dir, (await readdir(dir))[0]!, "manifests", saved.manifestId + ".json");
			const data = JSON.parse(await readFile(path, "utf8"));
			expect(data.format).toBe("pi-undo:file-versions-v1");
			expect(data.versions[1]).toEqual(["absent"]);
			const reopened = new SnapshotStore({ storeRoot });
			const id = saved.manifestId, blob = data.versions[0][2];
			expect(Buffer.from(await reopened.readBlob(id, ".", blob, "README.md")).toString()).toBe("fixture\n");
			await expect(reopened.readBlob(id, ".", blob, "absent")).rejects.toMatchObject({ code: "object_missing" });
			await expect(reopened.prefetchBlobs(id, [{ rootPath: ".", relativePath: "other", blobId: blob }])).rejects.toThrow();
			for (const versions of [[["README.md"], ["absent"]], [["README.md", 0o100755, blob, 8], ["absent"]],
				[data.versions[0], ["other"]], [data.versions[0], data.versions[0]]]) {
				await writeFile(path, JSON.stringify({ ...data, versions }));
				await expect(reopened.loadManifest(id, { immutable: true })).rejects.toMatchObject({ code: "manifest_invalid" });
			}
		} finally { await store.discardObservations(); }
	});

	it.each([false, true])("旧 Git 历史只转存请求的正文，重启后不调用 Git 读差异和按路径规划，操作日志=%s", async (operations) => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		const discovery = new RootDiscovery(), topology = await discovery.discover(root);
		const storeRoot = await temporaryRoot("pi-undo-history-files-");
		const old = new SnapshotStore({ storeRoot }), paths = ["README.md", "other"];
		const capture = async (base?: SnapshotManifest) => {
			if (!operations) return old.capture(topology);
			try { return await old.persistObservation(await old.observe(topology, paths, {}), paths, { base }); }
			finally { await old.discardObservations(); }
		};
		const prefix = "不变内容\n".repeat(operations ? 6144 : 512);
		await writeFixtureFile(root, "other", "不转存");
		await writeFixtureFile(root, "README.md", prefix + "原文\n");
		const a = await capture();
		await writeFixtureFile(root, "README.md", prefix + "修改\n");
		const b = await capture(a);
		if (operations) expect(old.isOperation(await old.loadManifest(b.manifestId))).toBe(true);
		const request = { beforeManifestId: a.manifestId, afterManifestId: b.manifestId, changedPaths: ["README.md"] };
		const expected = await computeCheckpointDiff(old, request);
		const archive = join(storeRoot, "files-v1", "git-history-v1");
		expect(existsSync(archive)).toBe(false);
		const first = new SnapshotStore({ storeRoot, migrateGitHistory: true });
		const diff = await prepareCheckpointDiff(first, request);
		const directory = join(archive, (await readdir(archive))[0]!);
		expect(await readdir(join(directory, "blobs"))).toEqual([]);
		expect(await diff.loadAll()).toEqual(expected);
		expect((await readdir(join(directory, "blobs"))).sort()).toEqual([checksum(prefix + "原文\n"), checksum(prefix + "修改\n")].sort());
		const original = (await lstat(join(directory, "blobs", checksum(prefix + "原文\n")))).size;
		if (operations) expect(original).toBeLessThan(Buffer.byteLength(prefix) / 10);
		else expect(original).toBe(Buffer.byteLength(prefix + "原文\n"));
		const fail = vi.fn(() => true), git = new FailingGitRunner(fail);
		const store = new SnapshotStore({ storeRoot, git, migrateGitHistory: true });
		const engine = new RestoreEngine({ workspaceRoot: root, discovery, store });
		expect((await engine.plan(b, a, request.changedPaths)).writePaths).toEqual(request.changedPaths);
		expect(await computeCheckpointDiff(new SnapshotStore({ storeRoot, git, migrateGitHistory: true }), request)).toEqual(expected);
		const [entry] = await store.listTree(a.manifestId, ".", ["README.md"]);
		await expect(store.readBlob(a.manifestId, ".", entry!.blobId!, "other")).rejects.toMatchObject({ code: "object_missing" });
		expect(fail).not.toHaveBeenCalled();
		// 即使两份正文都存在且等长，交换 OID 到文件摘要的映射也不能把错误正文交给恢复引擎。
		await writeFile(join(directory, "links", entry!.blobId!), checksum(prefix + "修改\n"));
		await expect(store.assertComplete(a.manifestId, request.changedPaths)).rejects.toMatchObject({ code: "object_missing" });
		expect(fail).toHaveBeenCalled();
		expect(await computeCheckpointDiff(first, request)).toEqual(expected);
		expect(await computeCheckpointDiff(new SnapshotStore({ storeRoot }), request)).toEqual(expected);
		await discovery.dispose();
	});

	it("转存失败时仍能读取原 Git，取消时不降级，受损索引不能替代原树", async ctx => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		const discovery = new RootDiscovery(), topology = await discovery.discover(root);
		ctx.onTestFinished(() => discovery.dispose());
		const storeRoot = await temporaryRoot("pi-undo-history-retry-");
		const old = new SnapshotStore({ storeRoot }), a = await old.capture(topology);
		const fresh = () => new SnapshotStore({ storeRoot, migrateGitHistory: true });
		const scope = ["README.md"], op = createOperationScope({});
		const write = vi.spyOn(atomicFs, "writeContentAddressed");
		try {
			write.mockRejectedValueOnce(Object.assign(new Error("写满"), { code: "ENOSPC" }));
			await fresh().assertComplete(a.manifestId, scope);
			expect(write).toHaveBeenCalledOnce();
			write.mockImplementationOnce(async () => { op.cancel(); throw new Error("已取消"); });
			await expect(runWithOperationContext(op.context, () => fresh().assertComplete(a.manifestId, scope)))
				.rejects.toMatchObject({ code: "operation_cancelled" });
		} finally { write.mockRestore(); op.dispose(); }
		await fresh().assertComplete(a.manifestId, scope);
		const archive = join(storeRoot, "files-v1", "git-history-v1");
		const tree = join(archive, (await readdir(archive))[0]!, "trees", a.roots[0]!.objectClosure!);
		await writeFile(tree, JSON.stringify({ treeId: a.roots[0]!.treeId, entries: [] }));
		const reader = fresh();
		await reader.assertComplete(a.manifestId, scope);
		expect(await reader.listTree(a.manifestId, ".")).toEqual(await old.listTree(a.manifestId, "."));
	});

	it("可选转存目录重定向时只读原 Git，不在链接目标创建私有文件", async () => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		const topology = await new RootDiscovery().discover(root);
		const storeRoot = await temporaryRoot("pi-undo-history-link-");
		const old = new SnapshotStore({ storeRoot }), a = await old.capture(topology);
		await writeFixtureFile(root, "README.md", "新正文");
		const b = await old.capture(topology);
		const other = await temporaryRoot("pi-undo-other-");
		await symlink(other, join(storeRoot, "files-v1"), process.platform === "win32" ? "junction" : "dir");
		const request = { beforeManifestId: a.manifestId, afterManifestId: b.manifestId, changedPaths: ["README.md"] };
		const store = new SnapshotStore({ storeRoot, migrateGitHistory: true });
		expect(await computeCheckpointDiff(store, request)).toEqual(await computeCheckpointDiff(old, request));
		expect(await readdir(other)).toEqual([]);
	});

	it("完整 after 索引绑定原 checkpoint checksum 并验证 manifest", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "file.txt", "before\n");
		await runGit(repository.root, ["add", "file.txt"]);
		await runGit(repository.root, ["commit", "-m", "baseline"]);
		const topology = await new RootDiscovery().discover(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const store = new SnapshotStore({ storeRoot });
		const before = await store.capture(topology);
		await writeFixtureFile(repository.root, "file.txt", "after\n");
		const after = await store.capture(topology);
		const sessionIdentity: SessionFileIdentity = {
			path: join(repository.root, "session.jsonl"), headerChecksum: "a".repeat(64),
		};
		const checkpointContent = {
			schemaVersion: 1 as const, checkpointId: "checkpoint-index", runId: "run-index", sessionIdentity,
			startEntryId: "start", userEntryId: "user", endLeafId: "assistant", rawPrompt: "update",
			beforeManifestId: before.manifestId, afterManifestId: before.manifestId, changedPaths: ["file.txt"],
		};
		const checkpoint: CheckpointRecord = {
			...checkpointContent, checksum: checksum(canonicalJson(checkpointContent)),
		};
		const index = new AfterManifestIndex(storeRoot, store);
		await index.save(checkpoint, after);
		expect(await index.load(checkpoint)).toBe(after.manifestId);
		expect(await index.load({ ...checkpoint, checksum: "f".repeat(64) })).toBeUndefined();
	});

	it("增量捕获合并精确范围内的创建、修改和删除，保留范围外树项", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, ".gitignore", "ignored/\n");
		await writeFixtureFile(repository.root, "keep.txt", "before\n");
		await writeFixtureFile(repository.root, "remove.txt", "remove\n");
		await writeFixtureFile(repository.root, "ignored/remove.log", "ignored\n");
		await writeFixtureFile(repository.root, "outside/stable.txt", "stable\n");
		await runGit(repository.root, ["add", "."]);
		await runGit(repository.root, ["commit", "-m", "baseline"]);
		const topology = await new RootDiscovery().discover(repository.root);
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot: await temporaryRoot("pi-undo-store-"), git });
		const baseline = await store.capture(topology);

		await writeFixtureFile(repository.root, "keep.txt", "after\n");
		await unlink(join(repository.root, "remove.txt"));
		await writeFixtureFile(repository.root, "created.txt", "created\n");
		await unlink(join(repository.root, "ignored/remove.log"));
		await writeFixtureFile(repository.root, "ignored/new.log", "ignored\n");
		git.calls.length = 0;
		const after = await store.captureIncremental(topology, baseline,
			["keep.txt", "remove.txt", "created.txt", "ignored/remove.log", "ignored/new.log"], async () => {}, { topologyAlreadyValidated: true });

		expect(git.calls.filter((call) => call.args[0] === "write-tree")).toHaveLength(1);
		expect(after.coverage).toBe("complete");
		expect(after.roots[0]?.treeId).not.toBe(baseline.roots[0]?.treeId);
		const entries = await store.listTree(after.manifestId, ".");
		expect(entries.map((entry) => entry.relativePath)).toEqual([".gitignore", "README.md", "created.txt", "keep.txt", "outside", "outside/stable.txt"]);
		expect(after.roots[0]?.ignoredPresentPaths).toEqual(["ignored/new.log"]);
		const keep = entries.find((entry) => entry.relativePath === "keep.txt")!;
		expect(Buffer.from(await store.readBlob(after.manifestId, ".", keep.blobId!)).toString()).toBe("after\n");
	});

	it.skipIf(process.platform !== "darwin")("多根精确覆盖用两次完整普查，仍查忽略项并拒绝普查间出现的新文件", async () => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		const child = await createNestedRepo(root, "child");
		await writeFixtureFile(child.root, ".gitignore", "*.log\n");
		await writeFixtureFile(child.root, "keep.log", "忽略\n");
		const topology = await new RootDiscovery().discover(root);
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot: await temporaryRoot("pi-undo-store-"), git });
		const before = await store.capture(topology);
		const scope = ["README.md", "child/README.md"];
		await Promise.all([root, child.root].map((path) => writeFixtureFile(path, "README.md", "修改\n")));
		git.calls.length = 0;
		const capture = () => store.captureIncremental(topology, before, scope, async () => {}, { topologyAlreadyValidated: true });
		const after = await capture();
		const queries = git.calls.filter(({ args }) => args.includes("ls-files") && args.includes("--others"));
		expect(queries.filter(({ args }) => args.includes("--deleted"))).toHaveLength(4);
		expect(queries.filter(({ args }) => args.includes("--ignored"))).toHaveLength(2);
		expect(queries).toHaveLength(6);
		expect(after.roots).toEqual((await store.capture(topology)).roots);

		const run = git.run.bind(git);
		let injected = false;
		using drift = vi.spyOn(git, "run").mockImplementation(async (args, options) => {
			const result = await run(args, options);
			if (!injected && options?.cwd === topology.workspaceIdentity && args.includes("--deleted")) {
				injected = true;
				await writeFixtureFile(root, "unexpected.txt", "并发写入\n");
			}
			return result;
		});
		await expect(capture()).rejects.toMatchObject({ code: "capture_failed" });
		expect(injected).toBe(true);
	});

	it("目录范围增量捕获包含旧树与新树的后代", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "nested/old.txt", "old\n");
		await writeFixtureFile(repository.root, "outside.txt", "stable\n");
		await runGit(repository.root, ["add", "."]);
		await runGit(repository.root, ["commit", "-m", "baseline"]);
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot: await temporaryRoot("pi-undo-store-") });
		const baseline = await store.capture(topology);

		await rm(join(repository.root, "nested"), { recursive: true });
		await writeFixtureFile(repository.root, "nested/new.txt", "new\n");
		const scope = await prepareSettlementScope(store, topology, baseline, {
			files: ["nested/new.txt"], directories: ["nested"], trusted: true,
		});
		expect(scope).toEqual(expect.arrayContaining(["nested", "nested/old.txt", "nested/new.txt"]));
		const after = await store.captureIncremental(topology, baseline, scope!,
			async () => {}, { topologyAlreadyValidated: true });
		const entries = await store.listTree(after.manifestId, ".");
		expect(entries.map((entry) => entry.relativePath)).toEqual(["README.md", "nested", "nested/new.txt", "outside.txt"]);
	});

	it.each([
		{ timedOut: true, message: "Git 命令超时", code: "operation_timeout" },
		{ timedOut: false, message: "Git 命令已取消", code: "operation_cancelled" },
	])("Git 捕获失败会区分超时与取消（超时=$timedOut）", async ({ timedOut, message, code }) => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "a.txt", "内容A\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({
			storeRoot: await temporaryRoot("pi-undo-store-"),
			git: new StoppedGitRunner(timedOut),
		});

		await expect(store.capture(topology, undefined, { topologyAlreadyValidated: true, skipPostTopologyCheck: true }))
			.rejects.toMatchObject({ code: "capture_failed", message: expect.stringContaining(message), cause: { code } });
	});

	it("capture 内的 Git 调用注入 operation 默认预算与取消信号", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "a.txt", "内容A\n");
		await runGit(repository.root, ["add", "a.txt"]);
		await runGit(repository.root, ["commit", "-m", "init"]);
		const topology = await new RootDiscovery().discover(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });

		const scope = createOperationScope({ timeoutMs: 60_000 });
		try {
			await runWithOperationContext(
				scope.context,
				() => store.capture(topology, undefined, { topologyAlreadyValidated: true }),
			);
		} finally {
			scope.dispose();
		}

		const budgets = git.calls
			.map((call) => call.options?.timeoutMs)
			.filter((value): value is number => value !== undefined);
		expect(budgets.length).toBeGreaterThan(0);
		expect(budgets.every((value) => value > 0 && value <= 60_000)).toBe(true);
		expect(git.calls.some((call) => call.options?.signal === scope.context.signal)).toBe(true);
	});

	it("storeRoot 位于 workspace 内时拒绝且不留下目录", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = join(workspace, ".pi-undo");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		await expect(access(storeRoot)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("storeRoot 经 workspace 外部 symlink 映射到 workspace 内时拒绝且不留下目录", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const aliasParent = await temporaryRoot("pi-undo-store-alias-");
		const alias = join(aliasParent, "workspace-alias");
		await symlink(workspace, alias, "dir");
		const storeRoot = join(alias, ".pi-undo");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		await expect(access(join(workspace, ".pi-undo"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("外部 storeRoot 的 stores symlink 指向 workspace 时拒绝且不写入", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await symlink(workspace, join(storeRoot, "stores"), "dir");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		expect((await readdir(workspace)).sort()).toEqual(["file.txt"]);
	});

	it("叶子指纹缓存持久化后跨实例复用，新进程首次 capture 不再全量 hash", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "a.txt", "内容A\n");
		await writeFixtureFile(repository.root, "nested/b.txt", "内容B\n");
		await runGit(repository.root, ["add", "a.txt", "nested/b.txt"]);
		await runGit(repository.root, ["commit", "-m", "init"]);
		// 避开 RACY_CLEAN_WINDOW_NS：文件 mtime 与首次验证时刻需相隔 2s 以上，
		// 否则缓存条目会被判 racy 而强制重算（生产环境跨会话间隔远超窗口）。
		await new Promise((resolve) => setTimeout(resolve, 2100));
		const topology = await new RootDiscovery().discover(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");

		// 实例 1（冷）：正常 hash 并把指纹缓存落盘。
		const firstGit = new RecordingGitRunner();
		const first = new SnapshotStore({ storeRoot, git: firstGit });
		const firstManifest = await first.capture(topology);
		expect(firstGit.calls.some((call) => call.args[0] === "hash-object")).toBe(true);

		// 实例 2（模拟新进程）：加载持久化缓存后不再 hash，且快照内容一致。
		const secondGit = new RecordingGitRunner();
		const second = new SnapshotStore({ storeRoot, git: secondGit });
		const secondManifest = await second.capture(topology);
		expect(secondGit.calls.some((call) => call.args[0] === "hash-object")).toBe(false);
		expect(secondManifest.roots[0]?.treeId).toBe(firstManifest.roots[0]?.treeId);

		// 修改单个文件后：仅该文件重新 hash。
		await writeFixtureFile(repository.root, "a.txt", "修改后\n");
		const thirdGit = new RecordingGitRunner();
		const third = new SnapshotStore({ storeRoot, git: thirdGit });
		const thirdManifest = await third.capture(topology);
		const hashedPaths = thirdGit.calls
			.filter((call) => call.args[0] === "hash-object" && call.args.includes("--no-filters"))
			.flatMap((call) => call.args.slice(call.args.indexOf("--") + 1));
		expect(hashedPaths).toContain("a.txt");
		expect(hashedPaths).not.toContain("nested/b.txt");
		expect(thirdManifest.roots[0]?.treeId).not.toBe(firstManifest.roots[0]?.treeId);
	});

	it("baseline 未变化时只做 metadata/path 校验，不重复完整 Git capture", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "stable.txt", "stable\n");
		await runGit(repository.root, ["add", "stable.txt"]);
		await runGit(repository.root, ["commit", "-m", "stable file"]);
		// 初次 capture 写入的 cache 要避开 racily-clean 窗口，才能证明 baseline 快路径本身命中。
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const discovery = new RootDiscovery();
		const topology = await discovery.discover(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });
		const baseline = await store.capture(topology);

		git.calls.length = 0;
		const reuseDiagnostics: CaptureDiagnostic[] = [];
		const reuseTimings: { phase: string; durationMs: number }[] = [];
		const observed = vi.fn();
		const reused = await store.captureBaseline(topology, baseline, undefined, {
			onWorkspaceObserved: observed,
			onDiagnostics: (diagnostic) => reuseDiagnostics.push(diagnostic),
			onTiming: (phase, durationMs) => reuseTimings.push({ phase, durationMs }),
		});

		expect(observed).toHaveBeenCalledOnce();
		expect(reuseDiagnostics).toEqual([expect.objectContaining({
			strategy: "baseline-reused",
			rootCount: 1,
			visibleFilesInspected: 2,
			cacheHits: 2,
			hashFilesPlanned: 0,
			hashBytesPlanned: 0,
			ignoredFiles: 0,
		})]);
		expect(reuseTimings).toEqual(expect.arrayContaining([
			expect.objectContaining({ phase: "settled.baselineValidation" }),
		]));

		expect(reused).toEqual(baseline);
		expect(git.calls.some((call) => call.args[0] === "read-tree")).toBe(false);
		expect(git.calls.some((call) => call.args[0] === "hash-object")).toBe(false);
		expect(git.calls.some((call) => call.args[0] === "update-index")).toBe(false);
		expect(git.calls.some((call) => call.args[0] === "write-tree")).toBe(false);
		expect(git.calls.some((call) => call.args[0] === "cat-file")).toBe(true);

		await writeFixtureFile(repository.root, "stable.txt", "changed\n");
		git.calls.length = 0;
		const changedDiagnostics: CaptureDiagnostic[] = [];
		const changedTimings: { phase: string; durationMs: number }[] = [];
		observed.mockClear();
		const changed = await store.captureBaseline(topology, baseline, undefined, {
			onWorkspaceObserved: observed,
			onDiagnostics: (diagnostic) => changedDiagnostics.push(diagnostic),
			onTiming: (phase, durationMs) => changedTimings.push({ phase, durationMs }),
		});

		expect(observed).toHaveBeenCalledOnce();
		expect(changedDiagnostics).toEqual([expect.objectContaining({
			strategy: "baseline-fallback",
			rootCount: 1,
			visibleFilesInspected: 4,
			baselineProbeFiles: 2,
			cacheHits: 2,
			hashFilesPlanned: 1,
			hashBytesPlanned: 8,
		})]);
		expect(changedTimings.map((timing) => timing.phase)).toContain("settled.fullCapture");
		// 文件不匹配时探测不检查旧对象；随后的完整捕获仍验证新树。
		expect(git.calls.filter((call) => call.args[1] === "--batch-check")).toHaveLength(1);

		expect(changed.manifestId).not.toBe(baseline.manifestId);
		expect(git.calls.some((call) => call.args[0] === "hash-object")).toBe(true);
		expect(git.calls.some((call) => call.args[0] === "write-tree" || call.args[0] === "mktree")).toBe(true);
	});

	it("逐文件缓存装不下的根不重复 hash，但仍检查忽略路径、私有对象和未缓存的文件", async () => {
		const workspace = await temporaryRoot("pi-undo-leaf-overflow-"), storeRoot = await temporaryRoot("pi-undo-store-");
		await mkdir(join(workspace, "bulk"));
		await writeFile(join(workspace, ".gitignore"), "*.log\n");
		for (let start = 0; start < 8_192; start += 128) {
			await Promise.all(Array.from({ length: 128 }, (_, i) => writeFile(join(workspace, "bulk", String(start + i)), "共同内容")));
		}
		const tail = "z.txt";
		await writeFile(join(workspace, tail), "旧");
		// 必须在首次验证前越过 racy 窗口，不能用之后的时钟追认首次取证。
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const git = new RecordingGitRunner(), discovery = new RootDiscovery(git);
		try {
			const store = new SnapshotStore({ storeRoot, discovery, git });
			const topology = await discovery.discover(workspace);
			const baseline = await store.capture(topology);
			const hashes = () => git.calls.filter(({ args }) => args[0] === "hash-object");
			git.calls.length = 0;
			expect(await store.captureBaseline(topology, baseline)).toBe(baseline);
			expect((await store.capture(topology)).roots[0]!.treeId).toBe(baseline.roots[0]!.treeId);
			expect(hashes()).toHaveLength(0);

			await writeFile(join(workspace, "新.log"), "忽略");
			const withIgnored = await store.captureBaseline(topology, baseline);
			expect(withIgnored.roots[0]!.ignoredPresentPaths).toEqual(["新.log"]);
			expect(hashes()).toHaveLength(0);

			const [entry] = await store.listTree(withIgnored.manifestId, ".", [tail]);
			const id = entry!.blobId!;
			const suffix = `/objects/${id.slice(0, 2)}/${id.slice(2)}`;
			await rm(join(storeRoot, (await filesBelow(storeRoot)).find((path) => path.endsWith(suffix))!));
			const repaired = await store.captureBaseline(topology, withIgnored);
			expect(hashes().some(({ args }) => args.includes(tail))).toBe(true);
			expect(repaired.roots[0]!.treeId).toBe(baseline.roots[0]!.treeId);
			await store.assertComplete(repaired.manifestId, [tail]);

			await writeFile(join(workspace, tail), "新");
			git.calls.length = 0;
			const changed = await store.captureBaseline(topology, repaired);
			expect(hashes().some(({ args }) => args.includes(tail))).toBe(true);
			expect(changed.roots[0]!.treeId).not.toBe(repaired.roots[0]!.treeId);
		} finally { await discovery.dispose(); }
	}, 120_000);

	it("只对本实例捕获的不可变清单复用内容校验，同 ID 的副本仍须重验", async () => {
		const workspace = await temporaryRoot("pi-undo-baseline-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot: await temporaryRoot("pi-undo-store-") });
		const baseline = await store.capture(topology);
		for (const value of [baseline, baseline.roots, baseline.roots[0], baseline.roots[0]!.ignoredPresentPaths]) {
			expect(Object.isFrozen(value)).toBe(true);
		}
		const validate = vi.spyOn(await import("../src/encoding.ts"), "assertManifest");
		try {
			expect(await store.captureBaseline(topology, baseline)).toBe(baseline);
			expect(validate).not.toHaveBeenCalled();
			const copy = structuredClone(baseline);
			expect(await store.captureBaseline(topology, copy)).toBe(copy);
			expect(validate).toHaveBeenCalledWith(copy);
			const forged = Object.freeze({ ...baseline, createdAt: "被替换的时间" });
			const diagnostics: CaptureDiagnostic[] = [];
			const recovered = await store.captureBaseline(topology, forged, undefined, {
				onDiagnostics: (diagnostic) => diagnostics.push(diagnostic),
			});
			expect(validate).toHaveBeenCalledWith(forged);
			expect(diagnostics[0]?.strategy).toBe("baseline-fallback");
			expect(recovered.createdAt).not.toBe(forged.createdAt);
		} finally { validate.mockRestore(); }
	});

	it("baseline topology 变化时回退完整 capture 并纳入新增 nested repository", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git);
		const store = new SnapshotStore({ storeRoot, git, discovery });
		const topology = await discovery.discover(repository.root);
		const baseline = await store.capture(topology);

		const nested = await createNestedRepo(repository.root, "nested-repository");
		temporaryRoots.push(nested.root);
		const changedTopology = await discovery.discover(repository.root);
		git.calls.length = 0;
		const changed = await store.captureBaseline(changedTopology, baseline);

		expect(changed.manifestId).not.toBe(baseline.manifestId);
		expect(changed.roots.some((root) => root.relativeRoot === "nested-repository")).toBe(true);
		expect(git.calls.some((call) => call.args[0] === "write-tree" || call.args[0] === "mktree")).toBe(true);
	});

	it("多 root baseline 未变化时各 root 都命中快路径", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const nested = await createNestedRepo(outer.root, "nested-repository");
		temporaryRoots.push(nested.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git);
		const store = new SnapshotStore({ storeRoot, git, discovery });
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const topology = await discovery.discover(outer.root);
		const baseline = await store.capture(topology);

		git.calls.length = 0;
		const reused = await store.captureBaseline(topology, baseline);

		expect(reused).toEqual(baseline);
		expect(git.calls.some((call) => call.args[0] === "hash-object")).toBe(false);
		expect(git.calls.some((call) => call.args[0] === "write-tree")).toBe(false);
	});

	it.skipIf(process.platform !== "darwin").each(["能力消失", "index 改变", "baseline 期间新增可见文件"])("大忽略分区只记执行器偏好，每轮现场复核；%s 时退回精确 Git", async (reason) => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		await writeFixtureFile(root, ".gitignore", "deps/\n*.log\n");
		await writeFixtureFile(root, "outside.log", "余集");
		await mkdir(join(root, "deps"));
		for (let i = 0; i < 1024; i += 64) {
			await Promise.all(Array.from({ length: 64 }, (_, j) => writeFile(join(root, "deps", String(i + j)), "x")));
		}
		const git = new RecordingGitRunner();
		let capable = true;
		const scan = vi.fn((cwd: string, roots: readonly string[]) => ignoredDirectoryScan.scanIgnoredDirectories(cwd, roots));
		const discovery = new RootDiscovery(git, { scan: async () => undefined, scanLeaves: scan, canVerifyColdLeaves: async () => capable });
		const store = new SnapshotStore({ storeRoot: await temporaryRoot("pi-undo-store-"), discovery, git });
		const topology = { ...await discovery.discover(root), directoriesVisited: 2_048 };
		const capture = async (full: boolean, scans: number) => {
			git.calls.length = 0; scan.mockClear();
			const m = await store.capture(topology, undefined, { topologyAlreadyValidated: true, skipPostTopologyCheck: true });
			const expected = (await runGit(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "."])).split("\0").filter(Boolean).sort();
			expect(m.roots[0]!.ignoredPresentPaths).toEqual(expected);
			expect(scan).toHaveBeenCalledTimes(scans);
			expect(git.calls.some(({ args }) => args.includes("--ignored") && !args.includes("--directory") && args.at(-1) === ".")).toBe(full);
			return m;
		};
		try {
			if (reason === "baseline 期间新增可见文件") await new Promise((resolve) => setTimeout(resolve, 2_100));
			await capture(false, 1);
			await rename(join(root, "deps", "0"), join(root, "deps", "同数新名"));
			const before = await capture(false, 1);
			expect(before.roots[0]!.ignoredPresentPaths).toContain("deps/同数新名");
			if (reason === "baseline 期间新增可见文件") {
				// 可见普查已结束。分区绑定随后失效，但整根 Git 重查返回的忽略集合仍完全相同。
				scan.mockImplementationOnce(async (cwd, roots) => {
					const leaves = await ignoredDirectoryScan.scanIgnoredDirectories(cwd, roots);
					await writeFixtureFile(root, "新可见", "个人文件");
					return leaves;
				});
				const after = await store.captureBaseline(topology, before, undefined, { topologyAlreadyValidated: true, skipPostTopologyCheck: true });
				expect(after.roots[0]!.ignoredPresentPaths).toEqual(before.roots[0]!.ignoredPresentPaths);
				expect((await store.listTree(after.manifestId, ".")).map((e) => e.relativePath)).toContain("新可见");
				return;
			}
			if (reason === "能力消失") capable = false;
			else scan.mockImplementationOnce(async (cwd, roots) => {
				const leaves = await ignoredDirectoryScan.scanIgnoredDirectories(cwd, roots);
				await runGit(root, ["add", "-f", "deps/1"]);
				return leaves;
			});
			const m = await capture(true, capable ? 1 : 0);
			if (capable) expect((await store.listTree(m.manifestId, ".")).map((e) => e.relativePath)).toContain("deps/1");
		} finally { await discovery.dispose(); }
	});

	// 分区扫描不再按挂载类型启用，因此在各平台用真实临时目录验证同一契约。
	it.skipIf(process.platform === "win32")("分区枚举与 Git 精确结果一致；规则或 index 变化不复用旧证明", async () => {
		const workspace = await temporaryRoot("pi-undo-ignored-proof-");
		await createGitRepo(workspace);
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git, { scan: async () => undefined });
		// 两条证明路径的取舍由运行时实测成本决定；本用例固定分区路径，只验证其与 Git
		// 精确查询结果一致，以及规则/index 变化时旧证明作废。
		const store = new SnapshotStore({
			storeRoot: await temporaryRoot("pi-undo-store-"), discovery, git, ignoredProofPath: "partition",
		});
		try {
			const rules = "deps/\npartial/*\n!partial/keep\n*.log\n";
			await writeFixtureFile(workspace, ".gitignore", rules);
			await mkdir(join(workspace, "deps"));
			for (let i = 0; i < 1_024; i += 32) {
				await Promise.all(Array.from({ length: 32 }, (_, n) => writeFile(join(workspace, "deps", `${i + n}`), "x")));
			}
			await writeFixtureFile(workspace, "partial/keep", "visible");
			await writeFixtureFile(workspace, "partial/skip", "ignored");
			await writeFixtureFile(workspace, "[literal].log", "ignored");
			await writeFixtureFile(workspace, "deps/sub/.gitignore", "!keep\n");
			await writeFixtureFile(workspace, "deps/sub/keep", "ignored");
			await symlink("../partial", join(workspace, "deps", "link"));
			const topology = await discovery.discover(workspace);
			let before = await store.capture(topology);
			const fullQuery = () => git.calls.some(({ args }) =>
				args.includes("--ignored") && !args.includes("--directory") && args.at(-1) === ".");
			const compare = async (expectFull: boolean) => {
				git.calls.length = 0;
				const after = await store.captureBaseline(topology, before);
				const expected = (await runGit(workspace, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "."]))
					.split("\0").filter(Boolean).sort();
				expect(after.roots[0]?.ignoredPresentPaths).toEqual(expected);
				expect(git.calls.some(({ args }) => args.includes("check-ignore") && args.includes("--stdin"))).toBe(true);
				expect(fullQuery()).toBe(expectFull);
				before = after;
			};
			await rm(join(workspace, "deps/0"));
			await writeFixtureFile(workspace, "deps/新增\n文件", "new");
			await compare(false);
			expect(before.roots[0]?.ignoredPresentPaths).not.toContain("partial/keep");
			// 在枚举完成后才强制加入 index；先前的分类结果必须作废。
			const scan = ignoredDirectoryScan.scanIgnoredDirectories;
			const changedIndex = vi.spyOn(ignoredDirectoryScan, "scanIgnoredDirectories").mockImplementationOnce(async (...args) => {
				const paths = await scan(...args);
				await runGit(workspace, ["add", "-f", "deps/1"]);
				return paths;
			});
			try {
				await compare(true);
				expect(changedIndex).toHaveBeenCalled();
			} finally { changedIndex.mockRestore(); }
			expect(before.roots[0]?.ignoredPresentPaths).not.toContain("deps/1");
			await runGit(workspace, ["rm", "--cached", "-f", "deps/1"]);
			await writeFixtureFile(workspace, ".gitignore", rules.replace("!partial/keep", "!partial/skip"));
			await compare(false);
			expect(before.roots[0]?.ignoredPresentPaths).toContain("partial/keep");
			const scoped = await store.capture(topology, ["deps/1"]);
			expect(scoped.roots[0]?.ignoredPresentPaths).toEqual(["deps/1"]);
			const excluded = await store.capture(topology, undefined, { excludePaths: ["deps/1"] });
			expect(excluded.roots[0]?.ignoredPresentPaths).not.toContain("deps/1");
		} finally { await discovery.dispose(); }
	});

	it.skipIf(process.platform === "win32")("仅有嵌套忽略目录时按真实同级项分区；余集查询期间变化则重新取证", async () => {
		const workspace = await temporaryRoot("pi-undo-nested-proof-");
		await createGitRepo(workspace);
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git, { scan: async () => undefined });
		const store = new SnapshotStore({
			storeRoot: await temporaryRoot("pi-undo-store-"), discovery, git, ignoredProofPath: "partition",
		});
		const parent = "src/[pkg]";
		const target = `${parent}/build`;
		const rules = "build/\n*.log\npartial/*\n!partial/keep\n";
		const scan = vi.spyOn(ignoredDirectoryScan, "scanIgnoredDirectories");
		const run = git.run.bind(git);
		let afterRest: (() => Promise<void>) | undefined;
		let omitHints = false;
		const runner = vi.spyOn(git, "run").mockImplementation(async (args, options) => {
			const result = await run(args, options);
			if (args.includes("--directory") && omitHints) return successfulGitResult(Buffer.alloc(0));
			if (args.includes("--ignored") && !args.includes("--directory") && args.at(-1) !== "." && afterRest) {
				const change = afterRest;
				afterRest = undefined;
				await change();
			}
			return result;
		});
		try {
			await writeFixtureFile(workspace, `${parent}/.gitignore`, rules);
			await runGit(workspace, ["add", "--", `:(literal)${parent}/.gitignore`]);
			await mkdir(join(workspace, target));
			for (let i = 0; i < 1_024; i += 32) {
				await Promise.all(Array.from({ length: 32 }, (_, n) => writeFile(join(workspace, target, `${i + n}`), "x")));
			}
			await symlink("../partial", join(workspace, target, "link"));
			await writeFixtureFile(workspace, `${parent}/:带换行\n.log`, "x");
			await writeFixtureFile(workspace, `${parent}/partial/keep`, "visible");
			await writeFixtureFile(workspace, `${parent}/partial/skip`, "ignored");
			const topology = await discovery.discover(workspace);
			await store.capture(topology);
			const compare = async (full: boolean) => {
				git.calls.length = 0;
				const manifest = await store.capture(topology);
				const expected = (await runGit(workspace, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "."]))
					.split("\0").filter(Boolean).sort();
				expect(manifest.roots[0]?.ignoredPresentPaths).toEqual(expected);
				const exact = git.calls.filter(({ args }) => args.includes("--ignored") && !args.includes("--directory"));
				expect(exact.some(({ args }) => args.at(-1) === ".")).toBe(full);
				return expected;
			};
			const paths = await compare(false);
			expect(scan.mock.calls.some(([, roots]) => roots.includes(target))).toBe(true);
			expect(paths).toContain(`${target}/link`);
			expect(paths).not.toContain(`${parent}/partial/keep`);
			expect(git.calls.some(({ args }) => args.includes("--ignored") && args.includes(`:(top,literal)${parent}/partial`))).toBe(true);
			// 提示遗漏不能让某个子树从 proof 消失，即使没有任何顶层整体忽略目录。
			omitHints = true;
			await compare(true);
			omitHints = false;
			afterRest = () => writeFixtureFile(workspace, `${parent}/later.log`, "new");
			expect(await compare(true)).toContain(`${parent}/later.log`);
			// 只改规则文件内容，目录身份和名称列表都不变，仍需重查分类。
			afterRest = () => writeFixtureFile(workspace, `${parent}/.gitignore`, rules.replace("build/", "build/*\n!build/0"));
			expect(await compare(true)).not.toContain(`${target}/0`);
		} finally {
			runner.mockRestore();
			scan.mockRestore();
			await discovery.dispose();
		}
	});

	it("大量冷父目录直接批量核验叶子，不临时填充目录缓存；无 helper 仍取得完整证明", async () => {
		const workspace = await temporaryRoot("pi-undo-cold-parents-");
		await createGitRepo(workspace);
		await writeFixtureFile(workspace, ".gitignore", "deps/\n");
		const paths = Array.from({ length: 80 }, (_, index) => `deps/p${index}/leaf`);
		await Promise.all(paths.map((path) => writeFixtureFile(workspace, path, "x")));
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git, { scan: async () => undefined });
		const topology = await discovery.discover(workspace);
		discovery.listingCache.clear();
		const list = vi.spyOn(discovery.listingCache, "list");
		const inspected: string[] = [];
		const store = new SnapshotStore({
			storeRoot: await temporaryRoot("pi-undo-store-"), discovery, git,
			nativeMetadata: { inspect: async (_cwd, batch) => {
				inspected.push(...batch.filter((path) => path.startsWith("deps/")));
				return undefined;
			} },
		});
		try {
			const captured = await store.capture(topology, undefined, {
				topologyAlreadyValidated: true, skipPostTopologyCheck: true,
			});
			expect(captured.roots[0]?.ignoredPresentPaths).toEqual([...paths].sort());
			expect(inspected.sort()).toEqual([...paths].sort());
			expect(list).not.toHaveBeenCalled();
		} finally { list.mockRestore(); await discovery.dispose(); }
	});

	it("目录项列表稳定时复用缓存证明忽略叶子类型，不启动 metadata 进程", async () => {
		const workspace = await temporaryRoot("pi-undo-ignored-kinds-");
		await createGitRepo(workspace);
		await writeFixtureFile(workspace, ".gitignore", "deps/\n*.log\n");
		// 根目录的忽略叶子会形成空目录键，路径校验不能把它当作相对路径。
		await writeFixtureFile(workspace, "root.log", "root");
		await writeFixtureFile(workspace, "deps/a.txt", "a");
		await writeFixtureFile(workspace, "deps/sub/b.txt", "b");
		await symlink("a.txt", join(workspace, "deps", "link"));
		// 把目录时间戳移到 racy 窗口之外，缓存才允许复用（真实工作区的目录通常早已稳定）。
		const past = new Date(Date.now() - 60_000);
		for (const directory of [workspace, join(workspace, "deps"), join(workspace, "deps", "sub")]) {
			await utimes(directory, past, past);
		}
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git, { scan: async () => undefined });
		let inspections = 0;
		const store = new SnapshotStore({
			storeRoot: await temporaryRoot("pi-undo-store-"),
			discovery,
			git,
			// 自定义 port 同时关闭分区扫描；本用例只验证 Git 返回的候选路径走缓存类型证明。
			nativeMetadata: {
				inspect: async (_cwd, paths) => {
					// 只统计忽略叶子的类型查询；可见叶子的 metadata 复核另计。
					if (paths.some((path) => path.startsWith("deps/"))) inspections += 1;
					return undefined;
				},
			},
		});
		try {
			const topology = await discovery.discover(workspace);
			let before = await store.capture(topology);
			const expected = (await runGit(workspace, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "."]))
				.split("\0").filter(Boolean).sort();
			expect(before.roots[0]?.ignoredPresentPaths).toEqual(expected);
			expect(before.roots[0]?.ignoredPresentPaths).toContain("deps/link");
			expect(before.roots[0]?.ignoredPresentPaths).toContain("root.log");

			inspections = 0;
			before = await store.captureBaseline(topology, before);
			expect(inspections).toBe(0);
			expect(before.roots[0]?.ignoredPresentPaths).toEqual(expected);

			// 新增叶子会改变父目录 mtime，缓存失效但结果仍须与 Git 一致。
			await writeFixtureFile(workspace, "deps/sub/c.txt", "c");
			before = await store.captureBaseline(topology, before);
			expect(before.roots[0]?.ignoredPresentPaths).toEqual(
				(await runGit(workspace, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "."]))
					.split("\0").filter(Boolean).sort(),
			);
			expect(before.roots[0]?.ignoredPresentPaths).toContain("deps/sub/c.txt");
		} finally {
			await discovery.dispose();
		}
	});

	it.skipIf(process.platform === "win32")("按完整证明耗时选路：分区成本包含剩余 Git 查询和叶子复核", async () => {
		const workspace = await realpath(await temporaryRoot("pi-undo-ignored-adaptive-"));
		await createGitRepo(workspace);
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git, { scan: async () => undefined });
		const store = new SnapshotStore({ storeRoot: await temporaryRoot("pi-undo-store-"), discovery, git });
		let elapsed = 0;
		let pendingLeafCheck = false;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		const run = git.run.bind(git);
		const runner = vi.spyOn(git, "run").mockImplementation((args, options) => {
			if (args.includes("--ignored") && !args.includes("--directory")) {
				pendingLeafCheck = args.at(-1) !== ".";
				elapsed += pendingLeafCheck ? 50 : 100;
			}
			return run(args, options);
		});
		const list = discovery.listingCache.list.bind(discovery.listingCache);
		const listings = vi.spyOn(discovery.listingCache, "list").mockImplementation((path) => {
			if (pendingLeafCheck && path === workspace) {
				elapsed += 50;
				pendingLeafCheck = false;
			}
			return list(path);
		});
		try {
			await writeFixtureFile(workspace, ".gitignore", "deps/\nroot.log\n");
			await writeFixtureFile(workspace, "root.log", "ignored");
			await mkdir(join(workspace, "deps"));
			for (let i = 0; i < 1_024; i += 32) {
				await Promise.all(Array.from({ length: 32 }, (_, n) => writeFile(join(workspace, "deps", `${i + n}`), "x")));
			}
			const topology = await discovery.discover(workspace);
			const expected = (await runGit(workspace, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "."]))
				.split("\0").filter(Boolean).sort();
			const sample = async () => {
				git.calls.length = 0;
				expect((await store.capture(topology)).roots[0]?.ignoredPresentPaths).toEqual(expected);
				return git.calls.some(({ args }) => args.includes("check-ignore") && args.includes("--stdin"));
			};
			expect(await sample()).toBe(false);
			expect(await sample()).toBe(true);
			// 100 对 50+50：没有显著收益。漏计余集或叶子复核任意一项都会选错。
			expect(await sample()).toBe(false);
		} finally {
			listings.mockRestore();
			runner.mockRestore();
			clock.mockRestore();
			await discovery.dispose();
		}
	});

	it.skipIf(process.platform === "win32")("整棵忽略的依赖目录仅保留边界；内容变化不扩大撤回范围，跟踪文件与子仓仍受保护", async () => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		const cwd = await realpath(root);
		const dep = "app/node_modules";
		await writeFixtureFile(cwd, ".gitignore", "node_modules/\n*.log\n");
		await writeFixtureFile(cwd, "app/package.json", "{}");
		await writeFixtureFile(cwd, dep + "/pkg/index.js", "依赖");
		await writeFixtureFile(cwd, "build.log", "普通忽略叶子");
		await writeFixtureFile(cwd, "app/node_modules-old", "受管兄弟");
		const git = new RecordingGitRunner(), discovery = new RootDiscovery(git);
		const store = new SnapshotStore({ storeRoot: await temporaryRoot("pi-undo-store-"), discovery, git });
		const restore = new RestoreEngine({ workspaceRoot: cwd, store, discovery });
		using native = vi.spyOn(discovery, "scanIgnoredLeaves");
		using walk = vi.spyOn(ignoredDirectoryScan, "scanIgnoredDirectories");
		try {
			const topology = await discovery.discover(cwd);
			const before = await store.capture(topology);
			expect(before.roots[0]?.ignoredPresentPaths).toEqual([dep, "build.log"]);
			expect(native).not.toHaveBeenCalled();
			expect(walk).not.toHaveBeenCalled();
			expect(git.calls.filter(({ args }) => args.includes("--ignored") && !args.includes("--directory"))
				.every(({ args }) => !args.includes(".") && !args.includes(":(top,literal)" + dep))).toBe(true);
			await store.assertComplete(before.manifestId);
			await writeFixtureFile(cwd, dep + "/pkg/new.js", "重新安装");
			const delta = await store.captureIncremental(topology, before, [dep + "/pkg/new.js"], async () => {});
			expect(delta.roots).toEqual(before.roots);
			await writeFixtureFile(cwd, ".gitignore", "*.log\n");
			await writeFixtureFile(cwd, "app/node_modules-old", "新版");
			const visible = await store.captureBaseline(topology, before);
			for (const [a, b] of [[visible, before], [before, visible]] as const) {
				const plan = await restore.plan(a, b);
				expect(plan.deletePaths).toEqual([]);
				expect(plan.writePaths).toEqual([".gitignore", "app/node_modules-old"]);
			}
			await writeFixtureFile(cwd, ".gitignore", "node_modules/\n*.log\n");
			await runGit(cwd, ["add", "-f", "--", dep + "/pkg/index.js"]);
			const tracked = await store.capture(topology);
			expect(tracked.roots[0]?.ignoredPresentPaths).not.toContain(dep);
			expect((await store.listTree(tracked.manifestId, ".")).map((entry) => entry.relativePath)).toContain(dep + "/pkg/index.js");
			await runGit(cwd, ["rm", "-f", "--cached", "--", dep + "/pkg/index.js"]);
			await createNestedRepo(cwd, dep + "/repo");
			const nested = await store.capture(await discovery.discover(cwd));
			expect(nested.roots.map((entry) => entry.relativeRoot)).toContain(dep + "/repo");
			expect(nested.roots[0]?.ignoredPresentPaths).not.toContain(dep);
			await store.assertComplete(nested.manifestId);
		} finally { await discovery.dispose(); }
	});

	it("ignored-present 路径变化时拒绝复用 baseline", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, ".gitignore", "ignored/\n");
		await writeFixtureFile(workspace, "visible.txt", "visible\n");
		await writeFixtureFile(workspace, "ignored/first.txt", "first\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git);
		const store = new SnapshotStore({ storeRoot, git, discovery });
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const topology = await discovery.discover(workspace);
		const baseline = await store.capture(topology);

		git.calls.length = 0;
		const reused = await store.captureBaseline(topology, baseline);
		expect(reused).toEqual(baseline);
		expect(git.calls.some((call) => call.args[0] === "write-tree")).toBe(false);

		await writeFixtureFile(workspace, "ignored/second.txt", "second\n");
		git.calls.length = 0;
		const changed = await store.captureBaseline(topology, baseline);

		expect(changed.manifestId).not.toBe(baseline.manifestId);
		expect(changed.roots[0]?.ignoredPresentPaths).toEqual(["ignored/first.txt", "ignored/second.txt"]);
		expect(git.calls.some((call) => call.args[0] === "write-tree")).toBe(true);
	});

	it("nested root scope 的 coverage 与 capture 一致并可复用 baseline", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const nested = await createNestedRepo(outer.root, "nested-repository");
		temporaryRoots.push(nested.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git);
		const store = new SnapshotStore({ storeRoot, git, discovery });
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const topology = await discovery.discover(outer.root);
		const scope = ["nested-repository/README.md"];
		const baseline = await store.capture(topology, scope);

		git.calls.length = 0;
		const reused = await store.captureBaseline(topology, baseline, scope);

		expect(reused).toEqual(baseline);
		expect(baseline.roots.find((root) => root.relativeRoot === ".")?.coverage).toBe("none");
		expect(baseline.roots.find((root) => root.relativeRoot === "nested-repository")?.coverage)
			.toBe(`paths:${checksum(canonicalJson(["README.md"]))}`);
		expect(git.calls.some((call) => call.args[0] === "write-tree")).toBe(false);
	});

	it("baseline 对象完整性暂时不可用时回退完整 capture", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new MissingOnceBatchCheckGitRunner();
		const discovery = new RootDiscovery(git);
		const store = new SnapshotStore({ storeRoot, git, discovery });
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const topology = await discovery.discover(workspace);
		const baseline = await store.capture(topology);

		git.missing = true;
		git.calls.length = 0;
		const refreshed = await store.captureBaseline(topology, baseline);

		expect(refreshed.manifestId).not.toBe(baseline.manifestId);
		expect(git.calls.some((call) => call.args[0] === "write-tree")).toBe(true);
		expect(git.missing).toBe(false);
	});

	it("私有 Git 配置经模板一次初始化，且无变化时跳过 leaf-cache 原子写", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "file.txt", "stable\n");
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git);
		const store = new SnapshotStore({ storeRoot, git, discovery });
		const topology = await discovery.discover(workspace);

		await store.capture(topology);
		const storesDirectory = join(storeRoot, "stores");
		const storeDirectory = join(storesDirectory, (await readdir(storesDirectory))[0]!);
		const cachePath = join(storeDirectory, "leaf-cache.json");
		const before = await stat(cachePath, { bigint: true });
		const rootStores = await readdir(join(storeDirectory, "roots"));
		expect(rootStores).toHaveLength(1);
		const gitDirectory = join(storeDirectory, "roots", rootStores[0]!, "git");
		expect(await runGit(workspace, ["--git-dir", gitDirectory, "config", "--get", "gc.auto"])).toBe("0\n");
		expect(await runGit(workspace, ["--git-dir", gitDirectory, "config", "--get", "maintenance.auto"])).toBe("false\n");
		const init = git.calls.find((call) => call.args[0] === "init");
		expect(init?.args.some((arg) => arg.startsWith("--template="))).toBe(true);
		expect(git.calls.filter((call) => call.args.includes("gc.auto") || call.args.includes("maintenance.auto"))).toEqual([]);

		git.calls.length = 0;
		await new Promise((resolve) => setTimeout(resolve, 20));
		await store.capture(topology);
		const after = await stat(cachePath, { bigint: true });

		expect(after.mtimeNs).toBe(before.mtimeNs);
		expect(git.calls.filter((call) => call.args.includes("gc.auto"))).toEqual([]);
		expect(git.calls.filter((call) => call.args.includes("maintenance.auto"))).toEqual([]);
	});

	it("racy-clean 窗口结束后持久化新的可信 leaf-cache 时间", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "file.txt", "stable\n");
		const store = new SnapshotStore({ storeRoot });
		const topology = await new RootDiscovery().discover(workspace);

		await store.capture(topology);
		const storesDirectory = join(storeRoot, "stores");
		const storeDirectory = join(storesDirectory, (await readdir(storesDirectory))[0]!);
		const cachePath = join(storeDirectory, "leaf-cache.json");
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		await store.capture(topology);

		const cache = JSON.parse(await readFile(cachePath, "utf8")) as {
			readonly entries: Record<string, Record<string, {
				readonly changedAtNs: string;
				readonly verifiedAtNs: string;
			}>>;
		};
		const rootEntries = Object.values(cache.entries)[0];
		const file = rootEntries?.["file.txt"];
		expect(file).toBeDefined();
		expect(BigInt(file!.verifiedAtNs)).toBeGreaterThan(
			BigInt(file!.changedAtNs) + 2_000_000_000n,
		);
	});

	it("ctime-only metadata race 通过内容对象 ID复核", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "file.txt", "stable\n");
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git);
		const store = new SnapshotStore({
			storeRoot,
			git,
			discovery,
			nativeMetadata: new CtimeRaceMetadataPort(false),
		});
		const topology = await discovery.discover(workspace);

		const manifest = await store.capture(topology);

		expect(manifest.roots[0]?.treeId).not.toBeNull();
		expect(git.calls.filter((call) => call.args[0] === "hash-object").length).toBeGreaterThanOrEqual(2);
	});

	it("ctime-only metadata 伪装下内容变化仍拒绝 capture", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "file.txt", "stable\n");
		const git = new RecordingGitRunner();
		const discovery = new RootDiscovery(git);
		const store = new SnapshotStore({
			storeRoot,
			git,
			discovery,
			nativeMetadata: new CtimeRaceMetadataPort(true),
		});
		const topology = await discovery.discover(workspace);

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
	});

	it("损坏的 leaf-cache.json 被忽略，capture 正常走冷路径", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "file.txt", "内容\n");
		await runGit(repository.root, ["add", "file.txt"]);
		await runGit(repository.root, ["commit", "-m", "init"]);
		const topology = await new RootDiscovery().discover(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");

		const seed = new SnapshotStore({ storeRoot });
		await seed.capture(topology);
		const storesDirectory = join(storeRoot, "stores");
		const storeDirectory = join(storesDirectory, (await readdir(storesDirectory))[0]!);
		await writeFile(join(storeDirectory, "leaf-cache.json"), "{invalid json", "utf8");

		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(topology);
		expect(git.calls.some((call) => call.args[0] === "hash-object")).toBe(true);
		expect(manifest.coverage).toBe("complete");
	});

	it("捕获 synthetic workspace 的文件、模式、二进制、大文件和 symlink，并排除 ignored", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".gitignore", "ignored.txt\n");
		await writeFixtureFile(workspace, "tracked.txt", "tracked\n");
		await writeFixtureFile(workspace, "binary.bin", new Uint8Array([0, 1, 2, 255]));
		await writeFixtureFile(workspace, "large.bin", new Uint8Array(5 * 1024 * 1024).fill(7));
		await symlink("tracked.txt", join(workspace, "link.txt"));
		await writeFixtureFile(workspace, "ignored.txt", "ignored\n");

		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		const manifest = await store.capture(topology);
		const entries = await store.listTree(manifest.manifestId, ".");
		const paths = entries.map((entry) => entry.relativePath);

		expect(manifest.coverage).toBe("complete");
		expect(manifest.roots[0]).toEqual(expect.objectContaining({
			coverage: "complete",
			ignorePolicy: "git-check-ignore-v1",
			ignoredPresentPaths: ["ignored.txt"],
			ignoreClosure: expect.stringMatching(/^[0-9a-f]{64}$/),
			objectClosure: expect.stringMatching(/^[0-9a-f]{64}$/),
		}));
		expect(manifest.roots[0]?.ignoreClosure).toBe(ignoredPresentClosure(manifest.roots[0]!));
		expect(paths).toContain("tracked.txt");
		expect(paths).toContain("binary.bin");
		expect(paths).toContain("large.bin");
		expect(paths).toContain("link.txt");
		expect(paths).not.toContain("ignored.txt");
		expect(entries.find((entry) => entry.relativePath === "link.txt")).toEqual(
			expect.objectContaining({ kind: "symlink", linkText: "tracked.txt" }),
		);
		expect(entries.find((entry) => entry.relativePath === "large.bin")).toEqual(
			expect.objectContaining({ size: 5 * 1024 * 1024 }),
		);
		const binary = entries.find((entry) => entry.relativePath === "binary.bin");
		expect(binary?.blobId).not.toBeNull();
		expect(await store.readBlob(manifest.manifestId, ".", binary?.blobId as string))
			.toEqual(new Uint8Array([0, 1, 2, 255]));
		await store.assertComplete(manifest.manifestId);
	});

	it("listTree 复用目录前缀并批量读取 symlink blob", async () => {
		const workspace = await temporaryRoot("pi-undo-list-tree-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await mkdir(join(workspace, "nested", "deeper"), { recursive: true });
		await writeFixtureFile(workspace, "nested/deeper/file.txt", "content\n");
		await symlink("../deeper/file.txt", join(workspace, "nested", "link-one"));
		await symlink("nested/deeper/file.txt", join(workspace, "link-two"));

		const git = new RecordingGitRunner();
		const topology = await new RootDiscovery(git).discover(workspace);
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(topology);
		git.calls.length = 0;

		const entries = await store.listTree(manifest.manifestId, ".");

		expect(entries.filter((entry) => entry.kind === "directory").map((entry) => entry.relativePath))
			.toEqual(["nested", "nested/deeper"]);
		expect(entries.find((entry) => entry.relativePath === "nested/link-one")).toEqual(
			expect.objectContaining({ kind: "symlink", linkText: "../deeper/file.txt" }),
		);
		expect(entries.find((entry) => entry.relativePath === "link-two")).toEqual(
			expect.objectContaining({ kind: "symlink", linkText: "nested/deeper/file.txt" }),
		);
		const blobBatchCalls = git.calls.filter((call) => call.args[0] === "cat-file" && call.args[1] === "--batch");
		expect(blobBatchCalls).toHaveLength(1);
		expect(git.calls.some((call) => call.args[0] === "cat-file" && call.args[1] === "blob")).toBe(false);
	});

	it("可见叶子为空时不调用 native metadata inspect", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const calls: string[][] = [];
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({
			storeRoot,
			nativeMetadata: {
				inspect: async (_cwd, paths) => {
					calls.push([...paths]);
					return [];
				},
			},
		});

		await store.capture(topology);

		expect(calls).toEqual([]);
	});

	it("native metadata 不可用时 ignored-present batch fallback 保持 file/symlink 语义", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".gitignore", "ignored-*\n");
		await writeFixtureFile(workspace, "visible.txt", "visible\n");
		await writeFixtureFile(workspace, "ignored-file", "ignored\n");
		await symlink("visible.txt", join(workspace, "ignored-link"));
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({
			storeRoot,
			nativeMetadata: { inspect: async () => undefined },
		});

		const manifest = await store.capture(topology);

		expect(manifest.roots[0]?.ignoredPresentPaths).toEqual(["ignored-file", "ignored-link"]);
	});

	it("ignored 目录内的嵌套仓库折叠为目录项时跳过该项，不阻断 capture", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await runGit(repository.root, ["config", "user.email", "test@example.com"]);
		await runGit(repository.root, ["config", "user.name", "test"]);
		await writeFixtureFile(repository.root, ".gitignore", "ignored-repos/\n");
		await runGit(repository.root, ["add", ".gitignore"]);
		await runGit(repository.root, ["commit", "-m", "init"]);
		// git 对 ignored 目录内的嵌套仓库边界输出折叠目录项 "ignored-repos/nested/"。
		const nested = await createNestedRepo(repository.root, "ignored-repos/nested");
		temporaryRoots.push(nested.root);
		await writeFixtureFile(repository.root, "ignored-repos/plain.txt", "ignored\n");

		const topology = await new RootDiscovery().discover(repository.root);
		const collapsed = await new GitRunner().run(
			["-c", "core.fsmonitor=false", "ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
			{ cwd: repository.root },
		);
		expect(collapsed.stdout.includes("ignored-repos/nested/")).toBe(true);

		const storeRoot = await temporaryRoot("pi-undo-store-");
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);

		const outerRoot = manifest.roots.find((root) => root.relativeRoot === ".");
		expect(outerRoot?.ignoredPresentPaths).toContain("ignored-repos/plain.txt");
		expect(outerRoot?.ignoredPresentPaths?.some((path) => path.startsWith("ignored-repos/nested"))).toBe(false);
		// 嵌套仓库自身作为独立 root 被捕获。
		expect(manifest.roots.some((root) => root.relativeRoot === "ignored-repos/nested")).toBe(true);
	});

	it("轻量可见路径枚举与 complete capture 的受控叶子集合一致", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".gitignore", "ignored.txt\n");
		await writeFixtureFile(workspace, "visible.txt", "visible\n");
		await writeFixtureFile(workspace, "nested/child.txt", "child\n");
		await writeFixtureFile(workspace, "ignored.txt", "ignored\n");
		await writeFixtureFile(workspace, "owned-artifact", "owned\n");
		await symlink("visible.txt", join(workspace, "link.txt"));
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		const options = { excludePaths: ["owned-artifact"] };

		const visible = await store.listVisibleLeafPaths(topology, options);
		const manifest = await store.capture(topology, undefined, options);
		const captured = (await store.listTree(manifest.manifestId, "."))
			.filter((entry) => entry.kind !== "directory")
			.map((entry) => entry.relativePath)
			.sort();

		expect(visible).toEqual(captured);
		expect(visible).toContain("link.txt");
		expect(visible).not.toContain("ignored.txt");
		expect(visible).not.toContain("owned-artifact");
	});

	it("可见路径枚举支持只检查 scope 并保持空 scope 为空集语义", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "src/one.txt", "one\n");
		await writeFixtureFile(workspace, "src/nested/two.txt", "two\n");
		await writeFixtureFile(workspace, "other.txt", "other\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		expect(await store.listVisibleLeafPaths(topology, { includePaths: ["src"] }))
			.toEqual(["src/nested/two.txt", "src/one.txt"]);
		expect(await store.listVisibleLeafPaths(topology, { includePaths: [] })).toEqual([]);
		expect(await store.listVisibleLeafPaths(topology, { includePaths: ["."] }))
			.toEqual(["other.txt", "src/nested/two.txt", "src/one.txt"]);
		await expect(store.listVisibleLeafPaths(topology, { includePaths: ["../outside"] }))
			.rejects.toThrow();
	});

	it("一次 Git 可见性查询排除已删除项，保留已跟踪的忽略项及名称类似状态的未跟踪项", async () => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(root, ".gitignore", "*.log\n");
		await writeFixtureFile(root, "tracked.log", "保留");
		await runGit(root, ["add", "-f", "tracked.log"]);
		await writeFixtureFile(root, "untracked.log", "忽略");
		await rm(join(root, "README.md"));
		const unusual = process.platform === "win32" ? "R 带空格" : "R 带空格\n换行";
		await writeFixtureFile(root, unusual, "可见");
		const topology = await new RootDiscovery().discover(root);
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const options = { topologyAlreadyValidated: true, skipPostTopologyCheck: true };
		expect(await store.listVisibleLeafPaths(topology, options)).toEqual([".gitignore", unusual, "tracked.log"].sort());
		const queries = git.calls.filter(({ args }) => args.includes("ls-files"));
		expect(queries).toHaveLength(1);
		expect(queries[0]?.args).toEqual(expect.arrayContaining(["--cached", "--others", "--deleted", "-t", "-z"]));

		const run = git.run.bind(git);
		const malformed = vi.spyOn(git, "run").mockImplementation((args, opts) => args.includes("-t")
			? Promise.resolve(successfulGitResult(Buffer.from("X 无效状态\0"))) : run(args, opts));
		try {
			await expect(store.listVisibleLeafPaths(topology, options)).rejects.toMatchObject({ code: "capture_failed" });
		} finally { malformed.mockRestore(); }
	});

	it("scoped tree 与 blob 读取严格绑定 manifest 内特殊路径", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const scopedPath = "line\nfirst.txt";
		await writeFixtureFile(workspace, scopedPath, "first\n");
		await writeFixtureFile(workspace, "second.txt", "second\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		const manifest = await store.capture(topology);

		const entries = await store.listTree(manifest.manifestId, ".", [scopedPath]);
		const first = entries.find((entry) => entry.relativePath === scopedPath);
		expect(entries.map((entry) => entry.relativePath)).toEqual([scopedPath]);
		expect(first?.blobId).not.toBeNull();
		await expect(store.readBlob(manifest.manifestId, ".", first!.blobId!, scopedPath))
			.resolves.toEqual(new Uint8Array(Buffer.from("first\n")));
		await expect(store.readBlob(manifest.manifestId, ".", first!.blobId!, "second.txt"))
			.rejects.toMatchObject({ code: "object_missing" });
		await expect(store.assertComplete(manifest.manifestId, [scopedPath]))
			.resolves.toBeUndefined();
	});

	it("小型平坦 tree 从完整表筛选作用域，范围内对象丢失仍由磁盘校验拒绝", async () => {
		const workspace = await temporaryRoot("pi-undo-flat-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "a", "一");
		await writeFixtureFile(workspace, "ab", "二");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		git.calls.length = 0;
		const entries = await store.listTree(manifest.manifestId, ".", ["a"]);
		expect(entries.map((entry) => entry.relativePath)).toEqual(["a"]);
		expect(git.calls.filter((call) => call.args[0] === "ls-tree")).toHaveLength(0);
		const oid = entries[0]!.blobId!;
		const suffix = `/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
		await rm(join(storeRoot, (await filesBelow(storeRoot)).find((path) => path.endsWith(suffix))!));
		await expect(store.assertComplete(manifest.manifestId, ["a"])).rejects.toMatchObject({ code: "object_missing" });
	});

	it("批量 blob 读取与逐项读取保持内容和 path ownership 等价", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "first.txt", "first\n");
		await writeFixtureFile(workspace, "second.txt", "second\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		const manifest = await store.capture(topology);
		const entries = (await store.listTree(manifest.manifestId, "."))
			.filter((entry) => entry.kind === "file");
		const requests = entries.map((entry) => ({
			rootPath: ".",
			blobId: entry.blobId!,
			relativePath: entry.relativePath,
		}));

		const expected = await Promise.all(requests.map((request) => store.readBlob(
			manifest.manifestId,
			request.rootPath,
			request.blobId,
			request.relativePath,
		)));
		expect(await SnapshotStore.readBlobs(store, manifest.manifestId, requests)).toEqual(expected);
		await expect(SnapshotStore.readBlobs(store, manifest.manifestId, [{
			...requests[0]!,
			relativePath: "second.txt",
		}])).rejects.toMatchObject({ code: "object_missing" });
	});

	it("批量 blob 读取对重复请求只发一次 cat-file --batch", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "first.txt", "first\n");
		const topology = await new RootDiscovery().discover(workspace);
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });
		const manifest = await store.capture(topology);
		const entry = (await store.listTree(manifest.manifestId, "."))
			.find((candidate) => candidate.kind === "file" && candidate.relativePath === "first.txt");
		expect(entry?.blobId).toBeDefined();
		const request = { rootPath: ".", blobId: entry!.blobId!, relativePath: "first.txt" };
		git.calls.length = 0;

		const result = await SnapshotStore.readBlobs(store, manifest.manifestId, [request, request, request]);

		expect(result).toHaveLength(3);
		for (const bytes of result) expect(Buffer.from(bytes).toString("utf8")).toBe("first\n");
		expect(git.calls.filter((call) => call.args[0] === "cat-file" && call.args[1] === "--batch")).toHaveLength(1);
	});

	it("blob 内存预算为 0 时每次读取都从私有 ODB 取回对象", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "first.txt", "first\n");
		const topology = await new RootDiscovery().discover(workspace);
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git), blobCacheMaxBytes: 0 });
		const manifest = await store.capture(topology);
		const entry = (await store.listTree(manifest.manifestId, "."))
			.find((candidate) => candidate.kind === "file" && candidate.relativePath === "first.txt");
		const request = { rootPath: ".", blobId: entry!.blobId!, relativePath: "first.txt" };

		await store.readBlob(manifest.manifestId, request.rootPath, request.blobId, request.relativePath);
		git.calls.length = 0;
		await store.readBlob(manifest.manifestId, request.rootPath, request.blobId, request.relativePath);

		expect(git.calls.some((call) => call.args[0] === "cat-file" && call.args[1] === "--batch")).toBe(true);
	});

	it("skipBaselineProbe 跳过 baseline 探测并直接完整捕获", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "first.txt", "before\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot, discovery: new RootDiscovery() });
		const baseline = await store.capture(topology);
		await writeFixtureFile(workspace, "first.txt", "after\n");
		const diagnostics: CaptureDiagnostic[] = [];
		const timings: string[] = [];

		const captured = await store.captureBaseline(topology, baseline, undefined, {
			skipBaselineProbe: true,
			onDiagnostics: (diagnostic) => diagnostics.push(diagnostic),
			onTiming: (phase) => timings.push(phase),
		});

		expect(captured.manifestId).not.toBe(baseline.manifestId);
		expect(diagnostics.at(-1)?.strategy).toBe("baseline-fallback");
		expect(diagnostics.at(-1)?.baselineProbeFiles ?? 0).toBe(0);
		expect(timings).toContain("settled.baselineValidation");
		expect(timings).toContain("settled.fullCapture");
	});

	it("批量适配器对自定义 store 保留逐项串行 readBlob fallback", async () => {
		const calls: string[] = [];
		let active = 0;
		let maximumActive = 0;
		const customStore = {
			readBlob: async (_id: ManifestId, rootPath: string, blobId: string, relativePath?: string) => {
				active += 1;
				maximumActive = Math.max(maximumActive, active);
				calls.push(`${rootPath}:${blobId}:${relativePath ?? ""}`);
				await Promise.resolve();
				active -= 1;
				return new Uint8Array(Buffer.from(relativePath ?? blobId));
			},
		} as SnapshotStore;
		const requests = [
			{ rootPath: ".", blobId: "a".repeat(40), relativePath: "first.txt" },
			{ rootPath: "nested", blobId: "b".repeat(40), relativePath: "second.txt" },
			{ rootPath: ".", blobId: "a".repeat(40), relativePath: "first.txt" },
		];

		expect(await SnapshotStore.readBlobs(customStore, "c".repeat(64) as ManifestId, requests))
			.toEqual([
				new Uint8Array(Buffer.from("first.txt")),
				new Uint8Array(Buffer.from("second.txt")),
				new Uint8Array(Buffer.from("first.txt")),
			]);
		expect(calls).toEqual([
			`.:${"a".repeat(40)}:first.txt`,
			`nested:${"b".repeat(40)}:second.txt`,
			`.:${"a".repeat(40)}:first.txt`,
		]);
		expect(maximumActive).toBe(1);
		expect(await SnapshotStore.readBlobs(customStore, "invalid" as ManifestId, [])).toEqual([]);
		expect(calls).toHaveLength(3);
	});

	it("覆写 loadManifest 的 SnapshotStore 子类回退原 readBlob 校验路径", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "first.txt", "first\n");
		await writeFixtureFile(workspace, "second.txt", "second\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new OverridingManifestSnapshotStore({ storeRoot });
		const manifest = await store.capture(topology);
		const entries = (await store.listTree(manifest.manifestId, "."))
			.filter((entry) => entry.kind === "file");
		store.loadManifestCalls = 0;

		expect(SnapshotStore.supportsValidatedBlobBatch(store)).toBe(false);
		expect(await SnapshotStore.readBlobs(store, manifest.manifestId, entries.map((entry) => ({
			rootPath: ".",
			blobId: entry.blobId!,
			relativePath: entry.relativePath,
		})))).toHaveLength(2);
		expect(store.loadManifestCalls).toBe(2);
	});

	describe("清单摘要缓存", () => {
		async function fixture() {
			const workspace = await temporaryRoot("pi-undo-snapshot-");
			const storeRoot = await temporaryRoot("pi-undo-store-");
			const store = new SnapshotStore({ storeRoot });
			const manifest = await store.capture(await new RootDiscovery().discover(workspace));
			const path = (await filesBelow(storeRoot)).find((name) => name.endsWith(`/manifests/${manifest.manifestId}.json`))!;
			return { store, storeRoot, manifest, manifestPath: join(storeRoot, path) };
		}

		it("相同字节只完整校验一次，每次返回独立对象；仅空白变化也重新校验", async () => {
			const { storeRoot, manifest, manifestPath } = await fixture();
			// 新实例没有发布时的字节摘要，首次读取必须完整校验。
			const store = new SnapshotStore({ storeRoot });
			const validate = vi.spyOn(await import("../src/encoding.ts"), "assertManifest");
			try {
				const first = await store.loadManifest(manifest.manifestId);
				(first.roots[0]!.ignoredPresentPaths as string[]).push("只修改内存");
				expect(await store.loadManifest(manifest.manifestId)).toEqual(manifest);
				expect(validate).toHaveBeenCalledTimes(1);

				await writeFile(manifestPath, `${canonicalJson(manifest)}\n`);
				expect(await store.loadManifest(manifest.manifestId)).toEqual(manifest);
				expect(await store.loadManifest(manifest.manifestId)).toEqual(manifest);
				expect(validate).toHaveBeenCalledTimes(2);
			} finally { validate.mockRestore(); }
		});

		it("只读请求共享冻结原件，默认请求和同 ID 外部对象保持隔离", async () => {
			const { store, manifest } = await fixture();
			const id = manifest.manifestId;
			const frozen = await store.loadManifest(id, { immutable: true });
			expect(frozen).toBe(manifest);
			expect(await store.loadManifest(id, { immutable: true })).toBe(frozen);
			for (const value of [frozen, frozen.roots, frozen.roots[0], frozen.roots[0]!.ignoredPresentPaths]) {
				expect(Object.isFrozen(value)).toBe(true);
			}
			const copy = await store.loadManifest(id);
			(copy.roots[0]!.ignoredPresentPaths as string[]).push("额外路径");
			expect(await store.loadManifest(id, { immutable: true })).toEqual(manifest);
			expect(() => SnapshotStore.validateManifest(store, Object.freeze(copy))).toThrow();
		});

		it.each([false, true])("热读仍拒绝同长篡改、内容与文件名不符和文件消失（只读=%s）", async (immutable) => {
			const { store, manifest, manifestPath } = await fixture();
			const id = manifest.manifestId;
			const original = await readFile(manifestPath, "utf8");
			const metadata = await stat(manifestPath);
			const originalManifest = await store.loadManifest(id, { immutable });
			await writeFile(manifestPath, original.replace(manifest.createdAt, "0".repeat(manifest.createdAt.length)));
			await utimes(manifestPath, metadata.atime, metadata.mtime);
			for (let attempt = 0; attempt < 2; attempt++) {
				await expect(store.loadManifest(id, { immutable })).rejects.toMatchObject({ code: "manifest_invalid" });
			}
			await writeFile(manifestPath, original);
			expect(await store.loadManifest(id, { immutable })).toEqual(originalManifest);
			const other = checksum("另一份清单") as ManifestId;
			await writeFile(join(dirname(manifestPath), `${other}.json`), original);
			await expect(store.loadManifest(other, { immutable })).rejects.toMatchObject({ code: "manifest_invalid" });
			await unlink(manifestPath);
			await expect(store.loadManifest(id, { immutable })).rejects.toMatchObject({ code: "manifest_invalid" });
		});

		it("第 33 份清单只淘汰最久未读取的摘要", async () => {
			const { store, manifest, manifestPath } = await fixture();
			const { manifestId, ...fields } = manifest;
			const ids = [manifestId];
			for (let i = 1; i <= 32; i++) {
				const content = { ...fields, createdAt: new Date(i).toISOString() };
				const id = checksum(canonicalJson(content)) as ManifestId;
				await writeFile(join(dirname(manifestPath), `${id}.json`), canonicalJson({ ...content, manifestId: id }));
				ids.push(id);
			}
			const validate = vi.spyOn(await import("../src/encoding.ts"), "assertManifest");
			try {
				for (const id of ids.slice(0, 32)) await store.loadManifest(id);
				await store.loadManifest(manifestId);
				await store.loadManifest(ids[32]!);
				validate.mockClear();
				await store.loadManifest(manifestId);
				expect(validate).not.toHaveBeenCalled();
				await store.loadManifest(ids[1]!);
				expect(validate).toHaveBeenCalledTimes(1);
			} finally { validate.mockRestore(); }
		});
	});

	it("批量 blob 读取在返回前完整复验同一路径 manifest", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "first.txt", "first\n");
		await writeFixtureFile(workspace, "second.txt", "second\n");
		const git = new MutatingManifestAfterBlobReadGitRunner();
		const discovery = new RootDiscovery(git);
		const topology = await discovery.discover(workspace);
		const store = new SnapshotStore({ storeRoot, git, discovery });
		const manifest = await store.capture(topology);
		const entries = (await store.listTree(manifest.manifestId, "."))
			.filter((entry) => entry.kind === "file");
		git.manifestPath = join(storeRoot, (await filesBelow(storeRoot)).find((path) =>
			path.endsWith(`/manifests/${manifest.manifestId}.json`))!);

		await expect(SnapshotStore.readBlobs(store, manifest.manifestId, entries.map((entry) => ({
			rootPath: ".",
			blobId: entry.blobId!,
			relativePath: entry.relativePath,
		})))).rejects.toMatchObject({ code: "manifest_invalid" });
	});

	it.each([false, true])("跨仓库元数据最多四路，冷内容逐根读取，失败等候在途校验（失败=%s）", async (fail) => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		for (let i = 0; i < 4; i++) await createNestedRepo(root, `nested/r${i}`);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const manifest = await new SnapshotStore({ storeRoot }).capture(await new RootDiscovery().discover(root));
		// 用新实例确保内容仍是冷的；捕获阶段可以预填同实例的缓存。
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const start = deferred(), drain = deferred();
		let checks = 0, active = 0, maxChecks = 0, payloads = 0, activePayloads = 0, maxPayloads = 0;
		const run = git.run.bind(git);
		const runner = vi.spyOn(git, "run").mockImplementation(async (args, opts) => {
			if (args[0] === "cat-file" && args[1] === "--batch-check") {
				const ordinal = ++checks;
				maxChecks = Math.max(maxChecks, ++active);
				try {
					await start.promise;
					if (fail && ordinal === 1) throw new Error("注入根校验失败");
					await drain.promise;
					return await run(args, opts);
				} finally { active--; }
			}
			if (args[0] !== "cat-file" || args[1] !== "--batch") return run(args, opts);
			payloads++;
			maxPayloads = Math.max(maxPayloads, ++activePayloads);
			try { return await run(args, opts); } finally { activePayloads--; }
		});
		let finished = false;
		const outcome = store.assertComplete(manifest.manifestId, ["."]).catch((error: unknown) => error)
			.finally(() => { finished = true; });
		try {
			await vi.waitFor(() => expect(active).toBe(4));
			start.resolve();
			if (fail) {
				await vi.waitFor(() => expect(active).toBe(3));
				expect(finished).toBe(false);
			}
			drain.resolve();
			if (fail) {
				expect(await outcome).toMatchObject({ code: "object_missing" });
				expect(checks).toBe(4);
				expect(payloads).toBe(0);
			} else {
				expect(await outcome).toBeUndefined();
				expect(checks).toBe(5);
				expect(maxChecks).toBe(4);
				expect(payloads).toBe(5);
				expect(maxPayloads).toBe(1);
			}
		} finally {
			start.resolve(); drain.resolve(); await outcome; runner.mockRestore();
		}
	});

	it("assertComplete 对每个 root 使用一次 batch-check", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "first.txt", "first\n");
		await writeFixtureFile(workspace, "second.txt", "second\n");
		const topology = await new RootDiscovery().discover(workspace);
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });
		const manifest = await store.capture(topology);
		git.calls.length = 0;

		await store.assertComplete(manifest.manifestId);

		const objectChecks = git.calls.filter((call) => call.args[0] === "cat-file");
		expect(objectChecks).toHaveLength(1);
		expect(objectChecks[0]?.args).toEqual(["cat-file", "--batch-check"]);
		expect(String(objectChecks[0]?.options?.stdin).trim().split("\n")).toHaveLength(3);
	});

	it.each(["完整目录", "部分目录", "整个 tree", "特殊路径"])("大 scope 合并精确覆盖的 %s，保留原 path ownership", async (scenario) => {
		const workspace = await temporaryRoot("pi-undo-tree-scope-");
		const storeRoot = await temporaryRoot("pi-undo-tree-scope-store-");
		const parent = scenario === "特殊路径" ? "中文\t\n[dir]*" : "dir";
		const a = scenario === "整个 tree" ? "a.txt" : `${parent}/a.txt`;
		const b = scenario === "整个 tree" ? "b.txt" : `${parent}/b.txt`;
		await writeFixtureFile(workspace, a, "a\n");
		await writeFixtureFile(workspace, b, "b\n");
		if (scenario !== "整个 tree") await writeFixtureFile(workspace, `${parent}-extra/keep.txt`, "keep\n");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		const selected = scenario === "部分目录" ? [a] : [a, b];
		const scope = [...selected, ...Array.from({ length: largeTreeScopeCount }, (_, i) => `${parent}/missing-${i}`)];
		git.calls.length = 0;
		const entries = await store.listTree(manifest.manifestId, ".", scope);
		expect(entries.filter((entry) => entry.kind === "file").map((entry) => entry.relativePath)).toEqual(selected);
		const queries = git.calls.filter((call) => call.args[0] === "ls-tree");
		expect(queries).toHaveLength(2);
		expect(queries[0]!.args).toContain("--name-only");
		expect(queries[0]!.options?.stdoutLimit).toBeLessThanOrEqual(2 * 1024 * 1024);
		if (scenario === "整个 tree") expect(queries[1]!.args).not.toContain("--");
		else if (scenario === "部分目录") expect(queries[1]!.args).toContain(`:(top,literal)${a}`);
		else expect(queries[1]!.args.slice(-2)).toEqual(["--", `:(top,literal)${parent}`]);
		await store.assertComplete(manifest.manifestId, scope);
		const blob = entries.find((entry) => entry.relativePath === a)!.blobId!;
		await expect(store.readBlob(manifest.manifestId, ".", blob, `${parent}/missing-0`))
			.rejects.toMatchObject({ code: "object_missing" });
	});

	it("稀疏 scope 不做提示枚举，范围外 blob 缺失不阻止目录合并", async () => {
		const workspace = await temporaryRoot("pi-undo-tree-sparse-");
		const storeRoot = await temporaryRoot("pi-undo-tree-sparse-store-");
		await writeFixtureFile(workspace, "dir/a.txt", "a\n");
		await writeFixtureFile(workspace, "outside.txt", "outside\n");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		const outside = (await store.listTree(manifest.manifestId, ".")).find((entry) => entry.relativePath === "outside.txt")!;
		git.calls.length = 0;
		await store.listTree(manifest.manifestId, ".", ["dir/a.txt"]);
		expect(git.calls.filter((call) => call.args[0] === "ls-tree")).toHaveLength(1);
		expect(git.calls.some((call) => call.args.includes("--name-only"))).toBe(false);
		const suffix = `/objects/${outside.blobId!.slice(0, 2)}/${outside.blobId!.slice(2)}`;
		await rm(join(storeRoot, (await filesBelow(storeRoot)).find((path) => path.endsWith(suffix))!));
		const scope = ["dir/a.txt", ...Array.from({ length: largeTreeScopeCount }, (_, i) => `dir/missing-${i}`)];
		await expect(store.assertComplete(manifest.manifestId, scope)).resolves.toBeUndefined();
	});

	it.each(["limit", "failed", "invalid", "omitted", "cancel"] as const)(
		"大 scope 的 %s 提示不扩大结果，取消不发起回退查询", async (fault) => {
			const workspace = await temporaryRoot("pi-undo-tree-hint-");
			const storeRoot = await temporaryRoot("pi-undo-tree-hint-store-");
			await writeFixtureFile(workspace, "dir/a.txt", "a\n");
			await writeFixtureFile(workspace, "dir/outside.txt", "outside\n");
			const git = new TreeProbeGitRunner();
			const store = new SnapshotStore({ storeRoot, git });
			const manifest = await store.capture(await new RootDiscovery().discover(workspace));
			const scope = ["dir/a.txt", ...Array.from({ length: largeTreeScopeCount }, (_, i) => `dir/missing-${i}`)];
			git.calls.length = 0;
			git.probeResult = fault;
			if (fault === "cancel") {
				await expect(store.listTree(manifest.manifestId, ".", scope)).rejects.toMatchObject({ code: "object_missing" });
				expect(git.calls.filter((call) => call.args[0] === "ls-tree")).toHaveLength(1);
			} else {
				const entries = await store.listTree(manifest.manifestId, ".", scope);
				expect(entries.filter((entry) => entry.kind === "file").map((entry) => entry.relativePath)).toEqual(["dir/a.txt"]);
				const query = git.calls.filter((call) => call.args[0] === "ls-tree").at(-1)!;
				if (fault !== "omitted") expect(query.args).toContain(":(top,literal)dir/a.txt");
			}
		},
	);

	it("小 blob 批次最多两路并行，失败等待在途批次且不启动剩余批次", async () => {
		const workspace = await temporaryRoot("pi-undo-blob-concurrency-");
		const storeRoot = await temporaryRoot("pi-undo-blob-concurrency-store-");
		const paths = Array.from({ length: 4_100 }, (_, i) => `file-${i}.txt`);
		for (let start = 0; start < paths.length; start += 32) {
			await Promise.all(paths.slice(start, start + 32).map((path) => writeFixtureFile(workspace, path, path)));
		}
		const git = new ConcurrentBlobGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		git.failFirst = true;
		let settled = false;
		const outcome = store.assertComplete(manifest.manifestId, paths).then(
			() => { settled = true; return undefined; },
			(error: unknown) => { settled = true; return error; },
		);
		try {
			await git.firstFailed.promise;
			expect(settled).toBe(false);
			expect(git.maximumActive).toBe(2);
		} finally {
			git.releaseSecond.resolve();
		}
		expect(await outcome).toMatchObject({ code: "object_missing" });
		expect(git.active).toBe(0);
		expect(git.batchCalls).toBe(2);
		git.failFirst = false;
		await store.assertComplete(manifest.manifestId, paths);
		expect(git.maximumActive).toBe(2);
		expect(git.active).toBe(0);
		const [entry] = await store.listTree(manifest.manifestId, ".", [paths[0]!]);
		expect(await store.readBlob(manifest.manifestId, ".", entry!.blobId!, paths[0]))
			.toEqual(new Uint8Array(Buffer.from(paths[0]!)));
	}, 30_000);

	it("包含大 payload 的 blob 批次保持串行，不提高在途字节预算", async () => {
		const workspace = await temporaryRoot("pi-undo-blob-budget-");
		const storeRoot = await temporaryRoot("pi-undo-blob-budget-store-");
		const paths = ["a.bin", "b.bin", "c.bin"];
		for (const [index, path] of paths.entries()) await writeFixtureFile(workspace, path, Buffer.alloc(9 * 1024 * 1024, index));
		const git = new ConcurrentBlobGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		await store.assertComplete(manifest.manifestId, paths);
		expect(git.batchCalls).toBe(3);
		expect(git.maximumActive).toBe(1);
		expect(git.active).toBe(0);
	});

	it("scoped 完整性检查只预取冷 blob，缓存命中仍检查磁盘对象", async () => {
		const workspace = await temporaryRoot("pi-undo-scoped-objects-");
		const storeRoot = await temporaryRoot("pi-undo-scoped-objects-store-");
		await writeFixtureFile(workspace, "a.txt", "first\n");
		await writeFixtureFile(workspace, "b.txt", "second\n");
		await writeFixtureFile(workspace, "same-as-b.txt", "second\n");
		await writeFixtureFile(workspace, "outside.txt", "outside\n");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		const entries = await store.listTree(manifest.manifestId, ".");
		const a = entries.find((entry) => entry.relativePath === "a.txt")!;
		const b = entries.find((entry) => entry.relativePath === "b.txt")!;
		await store.readBlob(manifest.manifestId, ".", a.blobId!, "a.txt");
		git.calls.length = 0;
		const scope = ["a.txt", "b.txt", "same-as-b.txt"];
		await store.assertComplete(manifest.manifestId, scope);
		const check = git.calls.find((call) => call.args[1] === "--batch-check")!;
		const read = git.calls.filter((call) => call.args[1] === "--batch");
		expect(String(check.options?.stdin).trim().split("\n")).toEqual([manifest.roots[0]!.treeId, a.blobId]);
		expect(read).toHaveLength(1);
		expect(String(read[0]!.options?.stdin).trim().split("\n")).toEqual([b.blobId]);
		expect(await store.readBlob(manifest.manifestId, ".", b.blobId!, "same-as-b.txt"))
			.toEqual(new Uint8Array(Buffer.from("second\n")));
		await expect(store.readBlob(manifest.manifestId, ".", b.blobId!, "a.txt"))
			.rejects.toMatchObject({ code: "object_missing" });
		git.calls.length = 0;
		await store.assertComplete(manifest.manifestId, scope);
		expect(git.calls.filter((call) => call.args[1] === "--batch")).toHaveLength(0);
		const warmCheck = git.calls.find((call) => call.args[1] === "--batch-check")!;
		expect(String(warmCheck.options?.stdin).trim().split("\n")).toEqual([manifest.roots[0]!.treeId, a.blobId, b.blobId]);
	});

	it.each([false, true])("scoped 检查不让内存 tree/blob 掩盖磁盘 blob 缺失，热缓存：%s", async (warm) => {
		const workspace = await temporaryRoot("pi-undo-scoped-missing-");
		const storeRoot = await temporaryRoot("pi-undo-scoped-missing-store-");
		await writeFixtureFile(workspace, "a.txt", "first\n");
		const store = new SnapshotStore({ storeRoot });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		const [entry] = await store.listTree(manifest.manifestId, ".", ["a.txt"]);
		if (warm) await store.assertComplete(manifest.manifestId, ["a.txt"]);
		const suffix = `/objects/${entry!.blobId!.slice(0, 2)}/${entry!.blobId!.slice(2)}`;
		const object = (await filesBelow(storeRoot)).find((path) => path.endsWith(suffix));
		expect(object).toBeDefined();
		await rm(join(storeRoot, object!));
		await expect(store.assertComplete(manifest.manifestId, ["a.txt"]))
			.rejects.toMatchObject({ code: "object_missing" });
	});

	it("scoped 分组后即使并行读取填入缓存也不跳过本次冷 blob 校验", async () => {
		const workspace = await temporaryRoot("pi-undo-scoped-race-");
		const storeRoot = await temporaryRoot("pi-undo-scoped-race-store-");
		await writeFixtureFile(workspace, "a.txt", "first\n");
		const git = new ScopedObjectGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		const [entry] = await store.listTree(manifest.manifestId, ".", ["a.txt"]);
		const suffix = `/objects/${entry!.blobId!.slice(0, 2)}/${entry!.blobId!.slice(2)}`;
		const object = (await filesBelow(storeRoot)).find((path) => path.endsWith(suffix))!;
		git.afterCheck = async () => {
			await store.readBlob(manifest.manifestId, ".", entry!.blobId!, "a.txt");
			await rm(join(storeRoot, object));
		};
		await expect(store.assertComplete(manifest.manifestId, ["a.txt"]))
			.rejects.toMatchObject({ code: "object_missing" });
	});

	it.each(["missing", "type", "id", "size", "truncated", "extra"] as const)(
		"scoped 冷 blob 的 %s 响应被拒绝，失败后可重新校验", async (fault) => {
			const workspace = await temporaryRoot("pi-undo-scoped-invalid-");
			const storeRoot = await temporaryRoot("pi-undo-scoped-invalid-store-");
			await writeFixtureFile(workspace, "a.txt", "first\n");
			const git = new ScopedObjectGitRunner();
			const store = new SnapshotStore({ storeRoot, git });
			const manifest = await store.capture(await new RootDiscovery().discover(workspace));
			git.transformBatch = (output) => {
				const newline = output.indexOf(0x0a);
				const [id, type, size] = output.subarray(0, newline).toString("utf8").split(" ");
				if (fault === "missing") return Buffer.from(`${id} missing\n`);
				if (fault === "truncated") return output.subarray(0, -2);
				if (fault === "extra") return Buffer.concat([output, Buffer.from("unexpected\n")]);
				const header = `${fault === "id" ? "0".repeat(id!.length) : id} ${fault === "type" ? "tree" : type} ${fault === "size" ? Number(size) + 1 : size}\n`;
				return Buffer.concat([Buffer.from(header), output.subarray(newline + 1)]);
			};
			await expect(store.assertComplete(manifest.manifestId, ["a.txt"]))
				.rejects.toMatchObject({ code: "object_missing" });
			git.transformBatch = undefined;
			git.calls.length = 0;
			await store.assertComplete(manifest.manifestId, ["a.txt"]);
			expect(git.calls.filter((call) => call.args[1] === "--batch")).toHaveLength(1);
		},
	);

	it("batch-check 报告对象缺失时 assertComplete fail closed", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const git = new ToggleMissingBatchGitRunner();
		const discovery = new RootDiscovery(git);
		const topology = await discovery.discover(workspace);
		const store = new SnapshotStore({ storeRoot, git, discovery });
		const manifest = await store.capture(topology);
		git.missing = true;

		await expect(store.assertComplete(manifest.manifestId)).rejects.toMatchObject({ code: "object_missing" });
	});

	it("batch-check 拒绝与清单不符的 blob 大小", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git });
		const manifest = await store.capture(await new RootDiscovery().discover(workspace));
		const run = git.run.bind(git);
		const runner = vi.spyOn(git, "run").mockImplementation(async (args, options) => {
			const result = await run(args, options);
			if (args[0] !== "cat-file" || args[1] !== "--batch-check") return result;
			const lines = result.stdout.trimEnd().split("\n");
			const last = lines.length - 1;
			lines[last] = lines[last]!.replace(/ (\d+)$/, (_match, size: string) => ` ${Number(size) + 1}`);
			const stdout = `${lines.join("\n")}\n`;
			return { ...result, stdout, stdoutBytes: Buffer.from(stdout) };
		});
		try {
			await expect(store.assertComplete(manifest.manifestId)).rejects.toMatchObject({ code: "object_missing" });
		} finally { runner.mockRestore(); }
	});

	it("capture 只排除指定的 exact artifact，不按名称前缀扩大范围", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".pi-undo-q1-owned-source", "owned\n");
		await writeFixtureFile(workspace, ".pi-undo-q1-user-source", "user\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology, undefined, {
			excludePaths: [".pi-undo-q1-owned-source"],
		});
		const paths = (await store.listTree(manifest.manifestId, "."))
			.map((entry) => entry.relativePath);

		expect(paths).not.toContain(".pi-undo-q1-owned-source");
		expect(paths).toContain(".pi-undo-q1-user-source");
		expect(manifest.coverage).toBe("complete");
	});

	it("capture 的 exact exclusion 不递归排除同路径下的 descendant", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "owned/child.txt", "child\n");
		await writeFixtureFile(workspace, "owned-sibling.txt", "sibling\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology, undefined, { excludePaths: ["owned"] });
		const paths = (await store.listTree(manifest.manifestId, "."))
			.map((entry) => entry.relativePath);

		expect(paths).toContain("owned/child.txt");
		expect(paths).toContain("owned-sibling.txt");
	});

	it("真实 Git repo 的 tracked exact artifact 被排除且相似 tracked 路径保留", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(repository.root, "owned-source", "owned\n");
		await writeFixtureFile(repository.root, "owned-source-user", "user\n");
		await writeFixtureFile(repository.root, "owned-source-dir/child.txt", "child\n");
		await runGit(repository.root, ["add", "owned-source", "owned-source-user", "owned-source-dir/child.txt"]);
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology, undefined, { excludePaths: ["owned-source"] });
		const paths = (await store.listTree(manifest.manifestId, "."))
			.map((entry) => entry.relativePath);

		expect(paths).not.toContain("owned-source");
		expect(paths).toContain("owned-source-user");
		expect(paths).toContain("owned-source-dir/child.txt");
		await expect(store.assertComplete(manifest.manifestId)).resolves.toBeUndefined();
	});

	it("ignored exact artifact 不进入 ignored-present proof 且相似 ignored 路径保留", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".gitignore", "ignored-owned\nignored-owned-user\n");
		await writeFixtureFile(workspace, "ignored-owned", "owned\n");
		await writeFixtureFile(workspace, "ignored-owned-user", "user\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology, undefined, { excludePaths: ["ignored-owned"] });
		const root = manifest.roots[0]!;

		expect(root.ignoredPresentPaths).toEqual(["ignored-owned-user"]);
		expect(root.ignoreClosure).toBe(ignoredPresentClosure(root));
		await expect(store.assertComplete(manifest.manifestId)).resolves.toBeUndefined();
	});

	it("partial scope 精确排除 symlink artifact 且不扩大 coverage", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "target.txt", "target\n");
		await symlink("target.txt", join(workspace, "owned-link"));
		await symlink("target.txt", join(workspace, "user-link"));
		await writeFixtureFile(workspace, "outside.txt", "outside\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		const scope = ["owned-link", "user-link"];

		const manifest = await store.capture(topology, scope, { excludePaths: ["owned-link"] });
		const entries = await store.listTree(manifest.manifestId, ".");

		expect(entries.map((entry) => entry.relativePath)).toEqual(["user-link"]);
		expect(entries[0]).toEqual(expect.objectContaining({ kind: "symlink", linkText: "target.txt" }));
		expect(manifest.coverage).toBe(`paths:${checksum(canonicalJson(scope))}`);
		expect(manifest.roots[0]?.coverage).toBe(`paths:${checksum(canonicalJson(scope))}`);
	});

	it("capture 未传 options 时保持原有捕获行为", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".pi-undo-q1-owned-source", "owned\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);

		expect((await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath))
			.toContain(".pi-undo-q1-owned-source");
	});

	it.each([
		["绝对路径", "/tmp/artifact"],
		["父目录组件", "dir/../artifact"],
		["反斜杠", "dir\\artifact"],
		["NUL", "artifact\0tail"],
		["小写 .git", ".git/artifact"],
		["混合大小写 .git", "nested/.GiT/artifact"],
	] as const)("capture 拒绝非法 exclusion：%s", async (_label, exclusion) => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology, undefined, { excludePaths: [exclusion] }))
			.rejects.toMatchObject({ code: "capture_failed" });
	});

	it("多层 nested repository 各自捕获，并由每一层父 root 排除 descendant", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createNestedRepo(outer.root, "packages/child");
		const deeper = await createNestedRepo(child.root, "deeper");
		await writeFixtureFile(outer.root, "outer-only.txt", "outer\n");
		await writeFixtureFile(child.root, "child-only.txt", "child\n");
		await writeFixtureFile(deeper.root, "deeper-only.txt", "deeper\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(outer.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const outerPaths = (await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath);
		const childPaths = (await store.listTree(manifest.manifestId, "packages/child"))
			.map((entry) => entry.relativePath);
		const deeperPaths = (await store.listTree(manifest.manifestId, "packages/child/deeper"))
			.map((entry) => entry.relativePath);

		expect(outerPaths.some((path) => path.startsWith("packages/child"))).toBe(false);
		expect(childPaths).toContain("child-only.txt");
		expect(childPaths.some((path) => path.startsWith("deeper"))).toBe(false);
		expect(deeperPaths).toContain("deeper-only.txt");
	});

	it("artifact exclusion 只映射到 nested repository 的实际 owned root", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createNestedRepo(outer.root, "packages/child");
		await writeFixtureFile(outer.root, "outer-user.txt", "outer\n");
		await writeFixtureFile(child.root, ".pi-undo-q1-owned-source", "owned\n");
		await writeFixtureFile(child.root, ".pi-undo-q1-user-source", "user\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(outer.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology, undefined, {
			excludePaths: ["packages/child/.pi-undo-q1-owned-source"],
		});
		const outerPaths = (await store.listTree(manifest.manifestId, "."))
			.map((entry) => entry.relativePath);
		const childPaths = (await store.listTree(manifest.manifestId, "packages/child"))
			.map((entry) => entry.relativePath);

		expect(outerPaths).toContain("outer-user.txt");
		expect(outerPaths.some((path) => path.startsWith("packages/child"))).toBe(false);
		expect(childPaths).not.toContain(".pi-undo-q1-owned-source");
		expect(childPaths).toContain(".pi-undo-q1-user-source");
	});

	it("partial scope 将特殊文件名作为 literal pathspec 处理", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const specialPath = ":magic[1]*.txt";
		await writeFixtureFile(workspace, specialPath, "literal\n");
		await writeFixtureFile(workspace, "other.txt", "other\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology, [specialPath]);

		expect((await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath))
			.toEqual([specialPath]);
	});

	it("批量 index 支持 TAB、换行、Unicode、空格与前导 dash 路径", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const paths = ["tab\tname.txt", "line\nname.txt", "中文 file.txt", "-leading.txt"];
		for (const path of paths) await writeFixtureFile(workspace, path, `${path}\n`);
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const entries = (await store.listTree(manifest.manifestId, "."))
			.filter((entry) => entry.kind !== "directory");
		expect(entries.map((entry) => entry.relativePath).sort()).toEqual([...paths].sort());
		for (const entry of entries) {
			expect(entry.blobId).not.toBeNull();
			expect(Buffer.from(await store.readBlob(manifest.manifestId, ".", entry.blobId!)).toString("utf8"))
				.toBe(`${entry.relativePath}\n`);
		}
		await expect(store.assertComplete(manifest.manifestId)).resolves.toBeUndefined();
	});

	it("批量 hash 后叶子被外部改写时不发布 manifest", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const targetPath = join(workspace, "file.txt");
		await writeFixtureFile(workspace, "file.txt", "before\n");
		const git = new MutatingAfterHashGitRunner(targetPath);
		const discovery = new RootDiscovery(git);
		const topology = await discovery.discover(workspace);
		const store = new SnapshotStore({ storeRoot, git, discovery });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		await expectNoPublishedManifest(storeRoot);
	});

	it("partial scope 的 ignored-present proof 只记录 scope 内现存叶子", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".gitignore", "scoped-ignored.txt\noutside-ignored.txt\n");
		await writeFixtureFile(workspace, "scoped-ignored.txt", "scoped\n");
		await writeFixtureFile(workspace, "outside-ignored.txt", "outside\n");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology, ["scoped-ignored.txt"]);

		expect(manifest.roots[0]?.ignoredPresentPaths).toEqual(["scoped-ignored.txt"]);
		expect(manifest.roots[0]?.ignoreClosure).toBe(ignoredPresentClosure(manifest.roots[0]!));
	});

	it("忽略 .gitattributes 的 clean/eol 转换，保存工作区原始字节", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".gitattributes", "*.txt text eol=lf\n");
		await writeFixtureFile(workspace, "line.txt", new Uint8Array([97, 13, 10]));
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const entry = (await store.listTree(manifest.manifestId, "."))
			.find((candidate) => candidate.relativePath === "line.txt");

		expect(await store.readBlob(manifest.manifestId, ".", entry?.blobId as string))
			.toEqual(new Uint8Array([97, 13, 10]));
	});

	it("隔离继承的 Git filter 配置，不执行 clean filter", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, ".gitattributes", "*.txt filter=uppercase\n");
		await writeFixtureFile(workspace, "plain.txt", "lowercase\n");
		const topology = await new RootDiscovery().discover(workspace);
		const previous = new Map<string, string | undefined>();
		const injected = {
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "filter.uppercase.clean",
			GIT_CONFIG_VALUE_0: "tr a-z A-Z",
			GIT_CONFIG_KEY_1: "filter.uppercase.required",
			GIT_CONFIG_VALUE_1: "true",
		};
		for (const [key, value] of Object.entries(injected)) {
			previous.set(key, process.env[key]);
			process.env[key] = value;
		}
		try {
			const store = new SnapshotStore({ storeRoot });
			const manifest = await store.capture(topology);
			const entry = (await store.listTree(manifest.manifestId, "."))
				.find((candidate) => candidate.relativePath === "plain.txt");
			expect(Buffer.from(await store.readBlob(manifest.manifestId, ".", entry?.blobId as string)).toString())
				.toBe("lowercase\n");
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("Git-backed root 的对象写入不执行 source clean filter 或 autocrlf", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await runGit(repository.root, ["config", "core.autocrlf", "true"]);
		await runGit(repository.root, ["config", "filter.uppercase.clean", "tr a-z A-Z"]);
		await runGit(repository.root, ["config", "filter.uppercase.required", "true"]);
		await writeFixtureFile(repository.root, ".gitattributes", "*.txt text eol=lf filter=uppercase\n");
		await writeFixtureFile(repository.root, "raw.txt", new Uint8Array([97, 13, 10]));
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const entry = (await store.listTree(manifest.manifestId, "."))
			.find((candidate) => candidate.relativePath === "raw.txt");

		expect(await store.readBlob(manifest.manifestId, ".", entry?.blobId as string))
			.toEqual(new Uint8Array([97, 13, 10]));
	});

	it("遇到无法无损表示的非 UTF-8 文件名时 fail-closed", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const topology = await new RootDiscovery().discover(workspace);
		const git = new InvalidUtf8TreeGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		await expectNoPublishedManifest(storeRoot);
	});

	it("遇到无法无损表示的非 UTF-8 symlink target 时 fail-closed", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		await symlink(Buffer.from([0xff]), join(workspace, "invalid-target-link"));
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		await expectNoPublishedManifest(storeRoot);
	});

	it("tracked path 的中间目录是 symlink 时拒绝越过 workspace 边界读取", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "dir/file.txt", "inside\n");
		await runGit(repository.root, ["add", "dir/file.txt"]);
		await runGit(repository.root, ["commit", "-m", "add nested tracked fixture"]);
		await rm(join(repository.root, "dir"), { recursive: true });
		const outside = await temporaryRoot("pi-undo-outside-");
		await writeFixtureFile(outside, "file.txt", "outside\n");
		await symlink(outside, join(repository.root, "dir"), "dir");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology, ["dir/file.txt"])).rejects.toMatchObject({ code: "capture_failed" });
		await expectNoPublishedManifest(storeRoot);
	});

	it("父 root 排除 nested root，子 root 单独捕获且不修改真实 Git metadata", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createNestedRepo(outer.root, "packages/child");
		await writeFixtureFile(outer.root, "outer-dirty.txt", "outer\n");
		await writeFixtureFile(child.root, "child-dirty.txt", "child\n");
		const before = await readGitMetadata(outer.root);
		const beforeReflog = await runGit(outer.root, ["reflog", "show", "--format=%H%x00%gs"]);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(outer.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const outerEntries = await store.listTree(manifest.manifestId, ".");
		const childEntries = await store.listTree(manifest.manifestId, "packages/child");

		expect(outerEntries.map((entry) => entry.relativePath)).not.toContain("packages/child/child-dirty.txt");
		expect(childEntries.map((entry) => entry.relativePath)).toContain("child-dirty.txt");
		expect(await readGitMetadata(outer.root)).toEqual(before);
		expect(await runGit(outer.root, ["reflog", "show", "--format=%H%x00%gs"])).toBe(beforeReflog);
	});

	it("capture 不修改 source config、stash、其他 refs 及其 reflog", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await runGit(repository.root, ["config", "pi-undo.fixture", "preserved"]);
		await writeFixtureFile(repository.root, "README.md", "stash fixture\n");
		await runGit(repository.root, ["stash", "push", "-m", "preserved stash"]);
		await runGit(repository.root, [
			"update-ref",
			"--create-reflog",
			"-m",
			"preserved ref",
			"refs/pi-undo/preserved",
			"HEAD",
		]);
		await writeFixtureFile(repository.root, "dirty.txt", "dirty\n");
		const before = await readGitMetadata(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });

		expect(Buffer.from(before.config ?? []).toString("utf8")).toContain("pi-undo");
		expect(before.stash).toMatch(/^[0-9a-f]{40,64}$/);
		expect(before.refs).toContain("refs/pi-undo/preserved");
		expect(before.reflogs).toContain("refs/pi-undo/preserved@{0}");
		expect(before.reflogs).toContain("refs/stash@{0}");

		await store.capture(topology);

		expect(await readGitMetadata(repository.root)).toEqual(before);
	});

	it("partial scope 不会把不相交的 child root 误捕获为全量", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createNestedRepo(outer.root, "packages/child");
		await writeFixtureFile(outer.root, "outer-only.txt", "outer\n");
		await writeFixtureFile(child.root, "child-only.txt", "child\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(outer.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology, ["outer-only.txt"]);

		expect(manifest.coverage).not.toBe("complete");
		expect((await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath)).toEqual([
			"outer-only.txt",
		]);
		expect(await store.listTree(manifest.manifestId, "packages/child")).toEqual([]);
		expect(manifest.roots.find((root) => root.relativeRoot === "packages/child")?.coverage).toBe("none");
	});

	it("workspace 内绝对 scope 被拒绝，不会产生虚假的 coverage", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology, [join(workspace, "file.txt")]))
			.rejects.toMatchObject({ code: "capture_failed" });
		await expectNoPublishedManifest(storeRoot);
	});

	it("捕获 tracked、untracked 与 executable mode", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "untracked.txt", "untracked\n");
		await writeFixtureFile(repository.root, "script.sh", "#!/bin/sh\nexit 0\n");
		await chmod(join(repository.root, "script.sh"), 0o755);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const entries = await store.listTree(manifest.manifestId, ".");

		expect(entries.map((entry) => entry.relativePath)).toEqual(
			expect.arrayContaining(["README.md", "untracked.txt", "script.sh"]),
		);
		expect(entries.find((entry) => entry.relativePath === "script.sh")?.mode).toBe(0o100755);
	});

	it("Git-backed root 捕获命中 ignore pattern 的现存 tracked 文件", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, ".gitignore", "tracked-ignored.txt\nuntracked-ignored.txt\n");
		await writeFixtureFile(repository.root, "tracked-ignored.txt", "tracked\n");
		await runGit(repository.root, ["add", ".gitignore"]);
		await runGit(repository.root, ["add", "-f", "tracked-ignored.txt"]);
		await runGit(repository.root, ["commit", "-m", "add ignored tracked fixture"]);
		await writeFixtureFile(repository.root, "untracked-visible.txt", "visible\n");
		await writeFixtureFile(repository.root, "untracked-ignored.txt", "ignored\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const paths = (await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath);

		expect(paths).toContain("tracked-ignored.txt");
		expect(paths).toContain("untracked-visible.txt");
		expect(paths).not.toContain("untracked-ignored.txt");
		expect(manifest.roots[0]?.ignoredPresentPaths).toEqual(["untracked-ignored.txt"]);
	});

	it("Git-backed root 不把已从 worktree 删除的 tracked 文件写入快照", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await rm(join(repository.root, "README.md"));
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const paths = (await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath);

		expect(paths).not.toContain("README.md");
	});

	it("Git-backed root 使用真实仓库 info/exclude 过滤 untracked 文件", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, ".git/info/exclude", "info-ignored.txt\n");
		await writeFixtureFile(repository.root, "info-ignored.txt", "ignored\n");
		await writeFixtureFile(repository.root, "info-visible.txt", "visible\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		const paths = (await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath);

		expect(paths).toContain("info-visible.txt");
		expect(paths).not.toContain("info-ignored.txt");
		expect(manifest.roots[0]?.ignoredPresentPaths).toEqual(["info-ignored.txt"]);
	});

	it("Git-backed source 查询清除继承 repository/index/config 环境并禁用 fsmonitor", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "untracked.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const hook = join(repository.root, ".git", "hooks", "pi-undo-fsmonitor");
		const marker = `${hook}.called`;
		await writeFixtureFile(repository.root, ".git/hooks/pi-undo-fsmonitor", [
			"#!/bin/sh",
			`touch ${JSON.stringify(marker)}`,
			"exit 1",
			"",
		].join("\n"));
		await chmod(hook, 0o755);
		await runGit(repository.root, ["config", "core.fsmonitor", hook]);
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });

		await store.capture(topology);

		const sourceCall = git.calls.find((call) => call.args.includes("--cached"));
		expect(sourceCall?.args).toEqual(expect.arrayContaining(["-c", "core.fsmonitor=false", "ls-files"]));
		expect(sourceCall?.options?.env).toEqual(expect.objectContaining({
			GIT_DIR: undefined,
			GIT_WORK_TREE: undefined,
			GIT_INDEX_FILE: undefined,
			GIT_COMMON_DIR: undefined,
			GIT_CONFIG_COUNT: undefined,
			GIT_CONFIG_PARAMETERS: undefined,
			GIT_OPTIONAL_LOCKS: "0",
		}));
		await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("initialized submodule 独立捕获，父 root 排除整个 child，child 使用自己的 ignore", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createLocalSubmodule(outer.root, "modules/child");
		temporaryRoots.push(child.sourceRoot);
		await writeFixtureFile(child.root, ".gitignore", "child-ignored.txt\n");
		await writeFixtureFile(child.root, "child-untracked.txt", "child\n");
		await writeFixtureFile(child.root, "child-ignored.txt", "ignored\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(outer.root);
		const store = new SnapshotStore({ storeRoot });
		const outerBefore = await readGitMetadata(outer.root);
		const childBefore = await readGitMetadata(child.root);
		const outerReflog = await runGit(outer.root, ["reflog", "show", "--format=%H%x00%gs"]);
		const childReflog = await runGit(child.root, ["reflog", "show", "--format=%H%x00%gs"]);

		const manifest = await store.capture(topology);
		const outerPaths = (await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath);
		const childPaths = (await store.listTree(manifest.manifestId, "modules/child"))
			.map((entry) => entry.relativePath);

		expect(outerPaths.some((path) => path === "modules/child" || path.startsWith("modules/child/"))).toBe(false);
		expect(childPaths).toContain("child-untracked.txt");
		expect(childPaths).not.toContain("child-ignored.txt");
		expect(manifest.roots.find((root) => root.relativeRoot === ".")?.ignoredPresentPaths)
			.not.toContain("modules/child/child-ignored.txt");
		expect(manifest.roots.find((root) => root.relativeRoot === "modules/child")?.ignoredPresentPaths)
			.toEqual(["child-ignored.txt"]);
		expect(await readGitMetadata(outer.root)).toEqual(outerBefore);
		expect(await readGitMetadata(child.root)).toEqual(childBefore);
		expect(await runGit(outer.root, ["reflog", "show", "--format=%H%x00%gs"])).toBe(outerReflog);
		expect(await runGit(child.root, ["reflog", "show", "--format=%H%x00%gs"])).toBe(childReflog);
	});

	it("artifact exclusion 只映射到 initialized submodule 的实际 owned root", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createLocalSubmodule(outer.root, "modules/child");
		temporaryRoots.push(child.sourceRoot);
		await writeFixtureFile(outer.root, "outer-user.txt", "outer\n");
		await writeFixtureFile(child.root, ".pi-undo-q1-owned-source", "owned\n");
		await writeFixtureFile(child.root, ".pi-undo-q1-user-source", "user\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(outer.root);
		const store = new SnapshotStore({ storeRoot });
		const outerBefore = await readGitMetadata(outer.root);
		const childBefore = await readGitMetadata(child.root);

		const manifest = await store.capture(topology, undefined, {
			excludePaths: ["modules/child/.pi-undo-q1-owned-source"],
		});
		const outerPaths = (await store.listTree(manifest.manifestId, "."))
			.map((entry) => entry.relativePath);
		const childPaths = (await store.listTree(manifest.manifestId, "modules/child"))
			.map((entry) => entry.relativePath);

		expect(outerPaths).toContain("outer-user.txt");
		expect(outerPaths.some((path) => path.startsWith("modules/child"))).toBe(false);
		expect(childPaths).not.toContain(".pi-undo-q1-owned-source");
		expect(childPaths).toContain(".pi-undo-q1-user-source");
		expect(await readGitMetadata(outer.root)).toEqual(outerBefore);
		expect(await readGitMetadata(child.root)).toEqual(childBefore);
	});

	it("broken root 不发布 manifest", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createLocalSubmodule(outer.root, "packages/child");
		temporaryRoots.push(child.sourceRoot);
		await rm(join(child.root, ".git"), { recursive: true, force: true });
		const topology = await new RootDiscovery().discover(outer.root);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		await expectNoPublishedManifest(storeRoot);
	});

	it("manifest 可重新加载，pin 和 unpin 具有持久化幂等性", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const manifest = await store.capture(topology);
		await store.pin(manifest.manifestId, "session");
		await store.pin(manifest.manifestId, "session");
		const pinPath = (await filesBelow(storeRoot)).find((file) => file.includes("/pins/"));
		expect(pinPath).toBeDefined();
		expect(JSON.parse(await readFile(join(storeRoot, pinPath as string), "utf8"))).toEqual(
			expect.objectContaining({ manifestId: manifest.manifestId, reasons: ["session"] }),
		);
		const write = vi.spyOn(atomicFs, "writeJsonAtomic");
		try {
			await store.unpin(manifest.manifestId, "未持有的引用");
			expect(write).not.toHaveBeenCalled();
		} finally { write.mockRestore(); }
		await store.unpin(manifest.manifestId, "session");
		await store.unpin(manifest.manifestId, "session");
		expect(await store.loadManifest(manifest.manifestId)).toEqual(manifest);
		expect((await filesBelow(storeRoot)).filter((file) => file.includes("/pins/"))).toEqual([]);
	});

	it.each(["pin", "gc"])("%s 写入失败时，等待另一项落盘后才释放存储锁", async (failedWrite) => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const lock = new WorkspaceLock({ lockRoot: join(storeRoot, "locks") });
		const store = new SnapshotStore({ storeRoot, lock });
		const manifest = await store.capture(topology);
		const started = deferred();
		const release = deferred();
		const failure = new Error("注入固定记录失败");
		const write = atomicFs.writeJsonAtomic;
		const writeSpy = vi.spyOn(atomicFs, "writeJsonAtomic").mockImplementation(async (path, value) => {
			const kind = basename(path) === "gc.json" ? "gc" : basename(dirname(path)) === "pins" ? "pin" : undefined;
			if (kind === failedWrite) throw failure;
			if (kind !== undefined) {
				started.resolve();
				await release.promise;
			}
			await write(path, value);
		});
		const acquire = lock.acquire.bind(lock);
		let released = false;
		const lockSpy = vi.spyOn(lock, "acquire").mockImplementation(async (identity) => {
			const lease = await acquire(identity);
			return { ...lease, release: async () => { released = true; await lease.release(); } };
		});
		let finished = false;
		const result = store.pin(manifest.manifestId, "session").catch((error: unknown) => error)
			.finally(() => { finished = true; });
		try {
			await started.promise;
			await new Promise((resolve) => setImmediate(resolve));
			expect(finished).toBe(false);
			expect(released).toBe(false);
		} finally {
			release.resolve();
			await result;
			writeSpy.mockRestore();
			lockSpy.mockRestore();
		}
		expect(await result).toBe(failure);
		expect(released).toBe(true);
	});

	it.each([false, true])("一对清单共刷一次 GC，失败不移除已有 reason；原来有同名引用=%s", async (existing) => {
		const workspace = await temporaryRoot("pi-undo-pair-"), storeRoot = await temporaryRoot("pi-undo-pair-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		await writeFixtureFile(workspace, "a", "1"); const first = (await store.capture(topology)).manifestId;
		await writeFixtureFile(workspace, "a", "2"); const second = (await store.capture(topology)).manifestId;
		const write = atomicFs.writeJsonAtomic;
		const calls = vi.spyOn(atomicFs, "writeJsonAtomic");
		try {
			await SnapshotStore.pinPair(store, first, second, "保留");
			expect(calls.mock.calls.filter(([path]) => basename(path) === "gc.json")).toHaveLength(1);
			if (existing) await store.pin(first, "本批");
			calls.mockImplementation(async (path, value) => {
				if (basename(dirname(path)) === "pins" && basename(path) === second + ".json") throw new Error("第二份固定失败");
				await write(path, value);
			});
			await expect(SnapshotStore.pinPair(store, first, second, "本批")).rejects.toThrow("第二份固定失败");
			const pins = (await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"));
			expect(pins).toHaveLength(2);
			for (const path of pins) {
				const record = JSON.parse(await readFile(join(storeRoot, path), "utf8"));
				expect(record.reasons).toEqual(record.manifestId === first && existing ? ["保留", "本批"] : ["保留"]);
			}
		} finally { calls.mockRestore(); }
	});

	it("自定义存储仍按自己的接口固定和清理清单", async () => {
		const first = "a".repeat(64) as ManifestId, second = "b".repeat(64) as ManifestId;
		const port = { pin: vi.fn(async (id: ManifestId) => { if (id === second) throw new Error("固定失败"); }), unpin: vi.fn(async () => {}) };
		await expect(SnapshotStore.pinPair(port, first, second, "测试")).rejects.toThrow("固定失败");
		expect(port.pin.mock.calls).toEqual([[first, "测试"], [second, "测试"]]);
		expect(port.unpin).toHaveBeenCalledExactlyOnceWith(first, "测试");
	});

	it("最后一个 reason 的 unpin 刷新 GC 元数据失败时保留 pin", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		const manifest = await store.capture(topology);
		await store.pin(manifest.manifestId, "session");
		const files = await filesBelow(storeRoot);
		const pinPath = files.find((file) => file.includes("/pins/"));
		const gcPath = files.find((file) => file.endsWith("/gc.json"));
		expect(pinPath).toBeDefined();
		expect(gcPath).toBeDefined();
		const absolutePinPath = join(storeRoot, pinPath as string);
		const absoluteGcPath = join(storeRoot, gcPath as string);
		await rm(absoluteGcPath);
		await mkdir(absoluteGcPath);

		await expect(store.unpin(manifest.manifestId, "session")).rejects.toThrow();
		await expect(access(absolutePinPath)).resolves.toBeUndefined();
		expect(JSON.parse(await readFile(absolutePinPath, "utf8"))).toEqual(
			expect.objectContaining({ reasons: ["session"] }),
		);
	});

	it("隔离真实 object database 后私有 tree 仍完整且没有 alternates", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "dirty.txt", "dirty\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const store = new SnapshotStore({ storeRoot });
		const manifest = await store.capture(topology);
		const isolatedObjects = await temporaryRoot("pi-undo-real-objects-");
		await rm(isolatedObjects, { recursive: true, force: true });
		await rename(join(repository.root, ".git", "objects"), isolatedObjects);

		await expect(store.assertComplete(manifest.manifestId)).resolves.toBeUndefined();
		expect((await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath)).toContain("dirty.txt");
		expect((await filesBelow(storeRoot)).some((file) => file.endsWith("objects/info/alternates"))).toBe(false);
	});

	it.each([
		["exact", "visible/file.txt"],
		["ancestor", "visible"],
		["descendant", "visible/file.txt/child.txt"],
	] as const)("assertComplete 拒绝 ignored-present proof 与 visible tree %s 冲突", async (_kind, ignoredPath) => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "visible/file.txt", "visible\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		const manifest = await store.capture(topology);
		// ignored 叶子多于可见叶子，命中按可见路径二分检查的分支。
		const forged = await publishManifestWithIgnoredPath(storeRoot, manifest, ["unrelated.txt", ignoredPath].sort());

		await expect(store.assertComplete(forged.manifestId)).rejects.toMatchObject({ code: "object_missing" });
	});

	it.skipIf(process.platform === "win32")("小型平坦 Git tree 直接构造并按 Git tree 顺序验证条目", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		for (const name of ["zeta.txt", "file-10.txt", "file-2.txt", "alpha.txt"]) {
			await writeFixtureFile(repository.root, name, name);
		}
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });
		const topology = await new RootDiscovery(git).discover(repository.root);
		const manifest = await store.capture(topology);
		const mktree = git.calls.find((call) => call.args[0] === "mktree");
		expect(git.calls.filter((call) => call.args[0] === "mktree")).toHaveLength(1);
		expect(mktree?.args).toEqual(["mktree", "-z"]);
		const records = Buffer.from(mktree?.options?.stdin as Uint8Array).toString("utf8").split("\0").filter(Boolean);
		expect(records.map((record) => record.slice(record.indexOf("\t") + 1)).sort())
			.toEqual(["README.md", "alpha.txt", "file-10.txt", "file-2.txt", "zeta.txt"]);
		expect(records.every((record) => /^100644 blob [0-9a-f]{40,64}\t/.test(record))).toBe(true);
		expect(git.calls.some((call) => ["read-tree", "write-tree", "update-index"].includes(call.args[0] ?? ""))).toBe(false);
		const entries = await store.listTree(manifest.manifestId, ".");
		expect(entries.filter((entry) => entry.kind === "file").map((entry) => entry.relativePath).sort())
			.toEqual(["README.md", "alpha.txt", "file-10.txt", "file-2.txt", "zeta.txt"]);
		await expect(store.assertComplete(manifest.manifestId)).resolves.toBeUndefined();
	});

	it.skipIf(process.platform !== "darwin").each(["sha1", "sha256"])("多根平坦树批读与 Git 一致，热内容不能掩盖磁盘缺失（%s）", async (format) => {
		vi.stubEnv("GIT_DEFAULT_HASH", format);
		try {
			const { root } = await createGitRepo();
			temporaryRoots.push(root);
			await createNestedRepo(root, "child");
			const bytes = Buffer.from([0, 255, 10]);
			await writeFixtureFile(root, "empty.txt", "");
			await writeFixtureFile(root, "copy.bin", bytes);
			await writeFixtureFile(root, "run.bin", bytes);
			await chmod(join(root, "run.bin"), 0o755);
			const git = new RecordingGitRunner();
			const storeRoot = await temporaryRoot("pi-undo-store-");
			const store = new SnapshotStore({ storeRoot, git });
			const manifest = await store.capture(await new RootDiscovery().discover(root));
			const batches = git.calls.filter(({ args }) => args[0] === "cat-file" && args[1] === "--batch");
			expect(batches.map(({ options }) => String(options?.stdin).trim().split("\n").length).sort()).toEqual([2, 4]);
			expect(git.calls.some(({ args }) => args[0] === "ls-tree" || args[1] === "--batch-check")).toBe(false);
			const entries = await store.listTree(manifest.manifestId, ".");
			expect(entries).toEqual(await new SnapshotStore({ storeRoot }).listTree(manifest.manifestId, "."));
			const blob = entries.find((entry) => entry.relativePath === "run.bin")!;
			expect(blob.mode).toBe(0o100755);
			expect(blob.blobId).toHaveLength(format === "sha1" ? 40 : 64);
			git.calls.length = 0;
			await store.assertComplete(manifest.manifestId, ["run.bin"]);
			expect(await store.readBlob(manifest.manifestId, ".", blob.blobId!, "run.bin")).toEqual(new Uint8Array(bytes));
			expect(git.calls.filter(({ args }) => args[0] === "cat-file").map(({ args }) => args[1])).toEqual(["--batch-check"]);
			const suffix = `/objects/${blob.blobId!.slice(0, 2)}/${blob.blobId!.slice(2)}`;
			await rm(join(storeRoot, (await filesBelow(storeRoot)).find((path) => path.endsWith(suffix))!));
			await expect(store.assertComplete(manifest.manifestId, ["run.bin"])).rejects.toMatchObject({ code: "object_missing" });
		} finally { vi.unstubAllEnvs(); }
	});

	it.skipIf(process.platform !== "darwin").each(["树条目", "等长内容", "截断"])("小树批读拒绝损坏的%s，不发布清单，随后可重新捕获", async (fault) => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		await createNestedRepo(root, "child");
		const topology = await new RootDiscovery().discover(root);
		const git = new ScopedObjectGitRunner();
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const store = new SnapshotStore({ storeRoot, git });
		git.transformBatch = (output) => {
			if (fault === "截断") return output.subarray(0, -2);
			const index = fault === "树条目" ? output.indexOf(10) + 1 : output.length - 2;
			output[index] = output[index]! ^ 1;
			return output;
		};
		await expect(store.capture(topology)).rejects.toMatchObject({ code: "object_missing" });
		await expectNoPublishedManifest(storeRoot);
		git.transformBatch = undefined;
		await expect(store.capture(topology)).resolves.toMatchObject({ coverage: "complete" });
	});

	it.skipIf(process.platform !== "darwin")("特殊路径和响应超出 64 KiB 的多根继续走原有对象检查", async () => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		const child = await createNestedRepo(root, "child");
		await writeFixtureFile(root, "中文.txt", "特殊路径");
		await writeFixtureFile(child.root, "large.bin", Buffer.alloc(64 * 1024 - 4));
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot: await temporaryRoot("pi-undo-store-"), git });
		await store.capture(await new RootDiscovery().discover(root));
		expect(git.calls.filter(({ args }) => args[0] === "ls-tree")).toHaveLength(2);
		expect(git.calls.filter(({ args }) => args[0] === "cat-file").map(({ args }) => args[1])).toEqual(["--batch-check", "--batch-check"]);
	});

	it("嵌套或符号链接路径继续走 Git index 构树", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, "target.txt", "target\n");
		await writeFixtureFile(repository.root, "nested/file.txt", "nested\n");
		await symlink("target.txt", join(repository.root, "link.txt"));
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });
		const topology = await new RootDiscovery(git).discover(repository.root);
		const manifest = await store.capture(topology);
		expect(git.calls.some((call) => call.args[0] === "mktree")).toBe(false);
		expect(git.calls.filter((call) => call.args[0] === "write-tree")).toHaveLength(1);
		await expect(store.assertComplete(manifest.manifestId)).resolves.toBeUndefined();
	});

	it("私有 Git 命令显式清除继承的 repository、index 与 worktree 环境", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });

		await store.capture(topology);

		const privateCall = git.calls.find((call) => call.args[0] === "ls-tree");
		expect(privateCall?.options?.env).toHaveProperty("GIT_INDEX_FILE", undefined);
		expect(privateCall?.options?.env).toHaveProperty("GIT_WORK_TREE", undefined);
		expect(privateCall?.options?.env).toHaveProperty("GIT_COMMON_DIR", undefined);
		const initCall = git.calls.find((call) => call.args[0] === "init");
		expect(initCall?.options?.env).toHaveProperty("GIT_DIR", undefined);
		expect(initCall?.options?.env).toHaveProperty("GIT_INDEX_FILE", undefined);
		const hashCall = git.calls.find((call) => call.args[0] === "hash-object");
		expect(hashCall?.options?.env).toHaveProperty("GIT_CONFIG_COUNT", undefined);
		expect(hashCall?.options?.env).toHaveProperty("GIT_CONFIG_GLOBAL", process.platform === "win32" ? "NUL" : "/dev/null");
		expect(hashCall?.options?.env).toHaveProperty("GIT_CONFIG_NOSYSTEM", "1");
	});

	it("capture 前后 topology 不一致时不发布 manifest", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot, discovery: new ChangingDiscovery() });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		await expectNoPublishedManifest(storeRoot);
	});

	it("topologyAlreadyValidated 跳过重复的入口校验但保留枚举后校验", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const discovery = new ReasonRecordingDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const topology = await discovery.discover(workspace);
		discovery.reset();

		expect(await store.listVisibleLeafPaths(topology, { topologyAlreadyValidated: true }))
			.toEqual(["file.txt"]);
		expect(discovery.reasons).toEqual(["visible-paths-post"]);
		discovery.reset();
		expect(await store.listVisibleLeafPaths(topology)).toEqual(["file.txt"]);
		expect(discovery.reasons).toEqual(["visible-paths-pre", "visible-paths-post"]);
	});

	it("复用验证窗口时枚举前发生的 topology 漂移仍被枚举后校验拒绝", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const store = new SnapshotStore({ storeRoot });
		const topology = await new RootDiscovery().discover(workspace);
		await createNestedRepo(workspace, "late-nested");

		await expect(store.listVisibleLeafPaths(topology, { topologyAlreadyValidated: true }))
			.rejects.toMatchObject({ code: "capture_failed" });
		await expect(store.listVisibleLeafPaths(topology))
			.rejects.toMatchObject({ code: "capture_failed" });
	});

	it("拒绝 roots 与 fingerprint 不一致的伪造 topology，且不执行 Git 捕获", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const forgedSourceIdentity = "forged-source";
		const forged: RootTopology = {
			...topology,
			roots: topology.roots.map((root, index) => index === 0 ? {
				...root,
				sourceIdentity: forgedSourceIdentity,
				privateRepositoryId: checksum(forgedSourceIdentity),
			} : root),
		};
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });

		await expect(store.capture(forged)).rejects.toMatchObject({ code: "capture_failed" });
		expect(git.calls).toEqual([]);
		await expectNoPublishedManifest(storeRoot);
	});

	it("拒绝伪造 gitBacked=false 并导致 tracked-ignore 漏拍的 topology", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFixtureFile(repository.root, ".gitignore", "tracked-ignored.txt\n");
		await writeFixtureFile(repository.root, "tracked-ignored.txt", "tracked\n");
		await runGit(repository.root, ["add", ".gitignore"]);
		await runGit(repository.root, ["add", "-f", "tracked-ignored.txt"]);
		await runGit(repository.root, ["commit", "-m", "add tracked ignored fixture"]);
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(repository.root);
		const forged: RootTopology = {
			...topology,
			roots: topology.roots.map((root) => ({ ...root, gitBacked: false })),
		};
		const git = new RecordingGitRunner();
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });

		const outcome = await store.capture(forged).then(
			async (manifest) => ({
				status: "published" as const,
				paths: (await store.listTree(manifest.manifestId, ".")).map((entry) => entry.relativePath),
			}),
			(error: unknown) => ({ status: "rejected" as const, error }),
		);

		expect(outcome).toEqual({
			status: "rejected",
			error: expect.objectContaining({ code: "capture_failed" }),
		});
		expect(git.calls.some((call) => ["init", "read-tree", "hash-object", "update-index", "write-tree"]
			.includes(call.args[0] ?? ""))).toBe(false);
		await expectNoPublishedManifest(storeRoot);
	});

	it("所有 Git 根观察完才能放行，GC 刷盘前只有临时清单；放行后的写入不改变 before", async () => {
		const { root } = await createGitRepo();
		temporaryRoots.push(root);
		const nested = (await createNestedRepo(root, "nested")).root;
		for (const dir of [root, nested]) await writeFixtureFile(dir, "value", "输入前");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(root);
		const store = new SnapshotStore({ storeRoot });
		const observed = vi.fn(), atLink = vi.fn(), gate = deferred();
		const writeGc = atomicFs.writeJsonAtomic, writeObject = atomicFs.writeContentAddressed;
		const gc = vi.spyOn(atomicFs, "writeJsonAtomic").mockImplementation(async (file, data) => {
			if (basename(file) === "gc.json") await gate.promise;
			return writeGc(file, data);
		});
		const object = vi.spyOn(atomicFs, "writeContentAddressed").mockImplementation((file, bytes, mode, options) =>
			writeObject(file, bytes, mode, { ...options, beforeLink: async () => { atLink(); await options?.beforeLink?.(); } }));
		const captured = store.capture(topology, undefined, { onWorkspaceObserved: observed });
		try {
			await vi.waitFor(() => expect(atLink).toHaveBeenCalledOnce(), { timeout: 5000 });
			expect(observed).toHaveBeenCalledOnce();
			await expectNoPublishedManifest(storeRoot);
			for (const dir of [root, nested]) await writeFixtureFile(dir, "value", "工具写后");
			gate.resolve();
			const { manifestId } = await captured;
			const restarted = new SnapshotStore({ storeRoot });
			for (const relativeRoot of [".", "nested"]) {
				const entry = (await restarted.listTree(manifestId, relativeRoot)).find((item) => item.relativePath === "value")!;
				expect(Buffer.from(await restarted.readBlob(manifestId, relativeRoot, entry.blobId!, "value")).toString()).toBe("输入前");
			}
		} finally { gate.resolve(); await captured.catch(() => {}); gc.mockRestore(); object.mockRestore(); }
	});

	it("发布辅助元数据失败时不会留下可见 manifest", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const outer = topology.roots.find((root) => root.relativeRoot === ".");
		const storeId = checksum(canonicalJson({
			schemaVersion: 1,
			workspaceIdentity: topology.workspaceIdentity,
			sourceIdentity: outer?.sourceIdentity,
		}));
		await mkdir(join(storeRoot, "stores", storeId, "gc.json"), { recursive: true });
		const store = new SnapshotStore({ storeRoot });

		await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		await expectNoPublishedManifest(storeRoot);
	});

	it.each([
		["write-tree", (args: readonly string[]) => args[0] === "write-tree"],
		["ignore 查询", (args: readonly string[]) => args[0] === "check-ignore"],
		["hash-object", (args: readonly string[]) => args[0] === "hash-object"],
		["update-index", (args: readonly string[]) => args[0] === "update-index"],
		["对象完整性", (args: readonly string[]) => args[0] === "cat-file"],
	] as const)("%s 失败时不发布 manifest", async (_name, shouldFail) => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const git = new FailingGitRunner(shouldFail);
		const store = new SnapshotStore({ storeRoot, git, discovery: new RootDiscovery(git) });
		const observed = vi.fn();
		await expect(store.capture(topology, undefined, { onWorkspaceObserved: observed })).rejects.toMatchObject({ code: "capture_failed" });
		expect(observed).not.toHaveBeenCalled();
		await expectNoPublishedManifest(storeRoot);
	});

	it("合法空工作区与未命中的 scope 都产生可验证空 tree", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });

		const emptyManifest = await store.capture(topology);
		expect(await store.listTree(emptyManifest.manifestId, ".")).toEqual([]);
		await expect(store.assertComplete(emptyManifest.manifestId)).resolves.toBeUndefined();

		const populatedWorkspace = await temporaryRoot("pi-undo-snapshot-");
		const scopedStoreRoot = await temporaryRoot("pi-undo-store-");
		await writeFixtureFile(populatedWorkspace, "file.txt", "content\n");
		const updated = await new RootDiscovery().discover(populatedWorkspace);
		const scopedStore = new SnapshotStore({ storeRoot: scopedStoreRoot });
		const scopedManifest = await scopedStore.capture(updated, ["missing.txt"]);
		expect(await scopedStore.listTree(scopedManifest.manifestId, ".")).toEqual([]);
		await expect(scopedStore.assertComplete(scopedManifest.manifestId)).resolves.toBeUndefined();

		const emptyScopeManifest = await scopedStore.capture(updated, []);
		expect(emptyScopeManifest.coverage).toBe(`paths:${checksum(canonicalJson([]))}`);
		expect(await scopedStore.listTree(emptyScopeManifest.manifestId, ".")).toEqual([]);
		await expect(scopedStore.assertComplete(emptyScopeManifest.manifestId, [])).resolves.toBeUndefined();
	});

	it("GC 仅清理取消全部 pin 且超过七天的 store", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		let now = Date.UTC(2026, 6, 24);
		const store = new SnapshotStore({ storeRoot, clock: () => now });
		const manifest = await store.capture(topology);
		await store.pin(manifest.manifestId, "session");
		now += 8 * 24 * 60 * 60 * 1_000;

		expect(await store.collectGarbage()).toBe(0);
		await store.unpin(manifest.manifestId, "session");
		now += 6 * 24 * 60 * 60 * 1_000;
		expect(await store.collectGarbage()).toBe(0);
		now += 2 * 24 * 60 * 60 * 1_000;
		expect(await store.collectGarbage()).toBe(1);
		await expect(store.loadManifest(manifest.manifestId)).rejects.toMatchObject({ code: "manifest_not_found" });
	});

	it("任一 session、cursor 或 journal pin 仍存在时 GC 都不会删除 store", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		let now = Date.UTC(2026, 6, 24);
		const store = new SnapshotStore({ storeRoot, clock: () => now });
		const manifest = await store.capture(topology);
		await store.pin(manifest.manifestId, "session:one");
		await store.pin(manifest.manifestId, "cursor:one");
		await store.pin(manifest.manifestId, "journal:one");
		now += 8 * 24 * 60 * 60 * 1_000;

		await store.unpin(manifest.manifestId, "session:one");
		await store.unpin(manifest.manifestId, "cursor:one");
		expect(await store.collectGarbage()).toBe(0);
		expect(await store.loadManifest(manifest.manifestId)).toEqual(manifest);
	});

	it("storeRoot alias 的所有 mutation 使用同一 canonical lock identity", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const aliasParent = await temporaryRoot("pi-undo-store-alias-");
		const aliasRoot = join(aliasParent, "store-alias");
		await symlink(storeRoot, aliasRoot, "dir");
		const topology = await new RootDiscovery().discover(workspace);
		const lock = new RecordingWorkspaceLock();
		const aliasStore = new SnapshotStore({ storeRoot: aliasRoot, lock });
		const physicalStore = new SnapshotStore({ storeRoot, lock });

		const manifest = await aliasStore.capture(topology);
		await physicalStore.pin(manifest.manifestId, "session");
		await aliasStore.unpin(manifest.manifestId, "session");
		expect(await physicalStore.collectGarbage()).toBe(0);

		const identity = `snapshot-store:${await realpath(join(storeRoot, "stores"))}`;
		expect(lock.identities).toEqual([identity, identity, identity, identity]);
	});

	it("并发 pin 不会丢失任一引用 reason", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		const store = new SnapshotStore({ storeRoot });
		const manifest = await store.capture(topology);
		const reasons = Array.from({ length: 16 }, (_, index) => `session:${index}`);

		await Promise.all(reasons.map((reason) => new SnapshotStore({ storeRoot }).pin(manifest.manifestId, reason)));

		const pinPath = (await filesBelow(storeRoot)).find((file) => file.includes("/pins/"));
		const pin = JSON.parse(await readFile(join(storeRoot, pinPath as string), "utf8")) as { reasons: string[] };
		expect(pin.reasons).toEqual([...reasons].sort());
	});

	it("物理 storeRoot 与 symlink alias 并发 pin 不会丢失任一引用 reason", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "content\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const aliasParent = await temporaryRoot("pi-undo-store-alias-");
		const aliasRoot = join(aliasParent, "store-alias");
		await symlink(storeRoot, aliasRoot, "dir");
		const topology = await new RootDiscovery().discover(workspace);
		const manifest = await new SnapshotStore({ storeRoot }).capture(topology);
		const reasons = Array.from({ length: 32 }, (_, index) => `session:${index}`);

		await Promise.all(reasons.map((reason, index) => new SnapshotStore({
			storeRoot: index % 2 === 0 ? storeRoot : aliasRoot,
		}).pin(manifest.manifestId, reason)));

		const pinPath = (await filesBelow(storeRoot)).find((file) => file.includes("/pins/"));
		const pin = JSON.parse(await readFile(join(storeRoot, pinPath as string), "utf8")) as { reasons: string[] };
		expect(pin.reasons).toEqual([...reasons].sort());
	});

	it("GC 不会删除正在 capture 使用的旧 store", async () => {
		const workspace = await temporaryRoot("pi-undo-snapshot-");
		await writeFixtureFile(workspace, "file.txt", "before\n");
		const storeRoot = await temporaryRoot("pi-undo-store-");
		const topology = await new RootDiscovery().discover(workspace);
		let now = Date.UTC(2026, 6, 24);
		await new SnapshotStore({ storeRoot, clock: () => now }).capture(topology);
		now += 8 * 24 * 60 * 60 * 1_000;
		await writeFixtureFile(workspace, "file.txt", "after\n");
		const blockingGit = new BlockingGitRunner();
		const capturingStore = new SnapshotStore({
			storeRoot,
			clock: () => now,
			git: blockingGit,
			discovery: new RootDiscovery(blockingGit),
		});
		const capture = capturingStore.capture(topology);
		await blockingGit.started.promise;
		const garbageCollection = new SnapshotStore({ storeRoot, clock: () => now }).collectGarbage();
		await new Promise((resolve) => setTimeout(resolve, 30));
		blockingGit.release.resolve();

		const [captureResult, gcResult] = await Promise.allSettled([capture, garbageCollection]);

		expect(captureResult.status).toBe("fulfilled");
		expect(gcResult).toEqual({ status: "fulfilled", value: 0 });
	});
});

describe("私有 ODB loose object 合并", () => {
	it("完整 capture 达到阈值后把 loose object 合并为 pack", async () => {
		const workspace = await temporaryRoot("pi-undo-compact-");
		await writeFixtureFile(workspace, ".gitignore", "ignored/\n");
		for (let index = 0; index < 12; index += 1) {
			await writeFixtureFile(workspace, `src/file-${index}.txt`, `content-${index}\n`);
		}
		const storeRoot = await temporaryRoot("pi-undo-compact-store-");
		// 阈值设为 1、合并年龄设为 0，让本用例不依赖大工作区；生产默认值为 4,096 / 5 分钟。
		const store = new SnapshotStore({
			storeRoot,
			compactMinLooseObjects: 1,
			compactMinAgeMs: 0,
			discovery: new RootDiscovery(),
		});
		const topology = await new RootDiscovery().discover(workspace);
		const baseline = await store.capture(topology);
		const gitDirectory = await findPrivateGitDirectory(storeRoot);
		expect(readCountObjects(gitDirectory)).toMatchObject({ count: expect.any(Number) });
		expect(readCountObjects(gitDirectory).count).toBeGreaterThan(0);

		await writeFixtureFile(workspace, "src/file-0.txt", "changed\n");
		const captured = await store.captureBaseline(topology, baseline);

		// 压缩只影响存储布局，不改变 manifest 的内容完整性。
		expect(captured.manifestId).not.toBe(baseline.manifestId);
		await expect(store.assertComplete(captured.manifestId)).resolves.toBeUndefined();
		const after = readCountObjects(gitDirectory);
		expect(after.inPack).toBeGreaterThan(0);
		expect(after.count).toBe(0);
	}, 60_000);

	it("阈值达到后先记录待合并状态，年龄满足后才真正打包", async () => {
		const workspace = await temporaryRoot("pi-undo-compact-age-");
		for (let index = 0; index < 8; index += 1) {
			await writeFixtureFile(workspace, `file-${index}.txt`, `content-${index}\n`);
		}
		const storeRoot = await temporaryRoot("pi-undo-compact-age-store-");
		let now = Date.UTC(2026, 10, 1);
		const store = new SnapshotStore({
			storeRoot,
			clock: () => now,
			compactMinLooseObjects: 1,
			compactMinAgeMs: 5 * 60 * 1_000,
			discovery: new RootDiscovery(),
		});
		const topology = await new RootDiscovery().discover(workspace);
		const baseline = await store.capture(topology);
		const gitDirectory = await findPrivateGitDirectory(storeRoot);

		await writeFixtureFile(workspace, "file-0.txt", "changed-1\n");
		await store.captureBaseline(topology, baseline, undefined, { skipBaselineProbe: true });
		// 首次越阈值只记录观察时间，不在刚写完大批对象时立即 repack。
		expect(readCountObjects(gitDirectory).inPack).toBe(0);
		expect(existsSync(join(gitDirectory, "pi-undo-compact.json"))).toBe(true);

		now += 5 * 60 * 1_000;
		await writeFixtureFile(workspace, "file-1.txt", "changed-2\n");
		await store.captureBaseline(topology, baseline, undefined, { skipBaselineProbe: true });
		const after = readCountObjects(gitDirectory);
		expect(after.inPack).toBeGreaterThan(0);
		expect(after.count).toBe(0);
		expect(existsSync(join(gitDirectory, "pi-undo-compact.json"))).toBe(false);
	}, 60_000);

	it("未达到阈值时不重写 pack", async () => {
		const workspace = await temporaryRoot("pi-undo-compact-low-");
		await writeFixtureFile(workspace, "file.txt", "before\n");
		const storeRoot = await temporaryRoot("pi-undo-compact-low-store-");
		const store = new SnapshotStore({ storeRoot, discovery: new RootDiscovery() });
		const topology = await new RootDiscovery().discover(workspace);
		const baseline = await store.capture(topology);
		const gitDirectory = await findPrivateGitDirectory(storeRoot);
		const before = readCountObjects(gitDirectory);
		await writeFixtureFile(workspace, "file.txt", "after\n");
		await store.captureBaseline(topology, baseline);
		const after = readCountObjects(gitDirectory);
		expect(after.inPack).toBe(0);
		expect(after.count).toBeGreaterThan(0);
	}, 60_000);
});

async function findPrivateGitDirectory(storeRoot: string): Promise<string> {
	for (const store of await readdir(join(storeRoot, "stores"))) {
		for (const root of await readdir(join(storeRoot, "stores", store, "roots"))) {
			return join(storeRoot, "stores", store, "roots", root, "git");
		}
	}
	throw new Error("私有 Git 目录不存在");
}

function readCountObjects(gitDirectory: string): { count: number; inPack: number } {
	const output = execFileSync("git", [...privateGit(gitDirectory), "count-objects", "-v"], { encoding: "utf8" });
	const value = (field: string): number => Number(new RegExp(`^${field}: (\\d+)$`, "m").exec(output)?.[1] ?? "0");
	return { count: value("count"), inPack: value("in-pack") };
}
