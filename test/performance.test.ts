import { access, lstat, mkdtemp, mkdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { describe, expect, it } from "vitest";

import { GitRunner, type GitRunOptions, type GitRunResult } from "../src/git-runner.ts";
import { hasDurablePack } from "../src/durable-pack.ts";
import { MutationJournal } from "../src/mutation-journal.ts";
import type { ManifestId } from "../src/model.ts";
import type { NativeMetadataEntry, NativeMetadataPort } from "../src/native-metadata.ts";
import { nativeExecutable } from "../src/native-restore.ts";
import { probeNativeCapability } from "../src/native-capabilities.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { RootDiscovery, type RootDiscoveryReason, type RootTopology } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { createGitRepo, createNestedRepo } from "./fixtures.ts";

class CountingGitRunner extends GitRunner {
	readonly calls: string[][] = [];
	activeHashCalls = 0;
	maxActiveHashCalls = 0;
	failNextWriteTree = false;

	override async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitRunResult> {
		this.calls.push([...args]);
		if (this.failNextWriteTree && (args.includes("write-tree") || args[0] === "mktree")) {
			this.failNextWriteTree = false;
			throw new Error("injected write-tree failure");
		}
		const isHash = args.includes("hash-object");
		if (isHash) {
			this.activeHashCalls += 1;
			this.maxActiveHashCalls = Math.max(this.maxActiveHashCalls, this.activeHashCalls);
		}
		try {
			return await super.run(args, options);
		} finally {
			if (isHash) this.activeHashCalls -= 1;
		}
	}
}

class FailingRootGitRunner extends CountingGitRunner {
	failRoot: string | undefined;

	override async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitRunResult> {
		if (this.failRoot !== undefined && options.cwd === this.failRoot && (args.includes("write-tree") || args[0] === "mktree")) {
			this.failRoot = undefined;
			throw new Error("injected root failure");
		}
		return super.run(args, options);
	}
}

class RootConcurrencyGitRunner extends CountingGitRunner {
	activeRootCaptures = 0;
	maxActiveRootCaptures = 0;

	override async run(args: readonly string[], options: GitRunOptions = {}): Promise<GitRunResult> {
		if (args[0] !== "write-tree" && args[0] !== "mktree") return super.run(args, options);
		this.activeRootCaptures += 1;
		this.maxActiveRootCaptures = Math.max(this.maxActiveRootCaptures, this.activeRootCaptures);
		try {
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
			return await super.run(args, options);
		} finally {
			this.activeRootCaptures -= 1;
		}
	}
}

class RecordingRootDiscovery extends RootDiscovery {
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

// durable 复用验证依赖 native helper；未提供二进制的平台跳过这些用例。
async function nativeRestoreAvailable(): Promise<boolean> {
	if (process.env.PI_UNDO_DISABLE_NATIVE === "1") return false;
	const executable = nativeExecutable();
	if (executable === undefined) return false;
	try {
		await access(executable, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

class RecordingMetadataPort implements NativeMetadataPort {
	readonly calls: string[][] = [];
	failOnIgnoredBatch: number | undefined;
	alwaysUnsupported = false;
	unsupportedOnCall: number | undefined;
	throwOnCall: number | undefined;
	mutateOnCall: number | undefined;
	private ignoredBatches = 0;

	resetIgnoredBatches(): void {
		this.ignoredBatches = 0;
	}

	async inspect(
		workspaceRoot: string,
		paths: readonly string[],
		_requestDirectory: string,
	): Promise<readonly NativeMetadataEntry[] | undefined> {
		this.calls.push([...paths]);
		if (this.throwOnCall === this.calls.length) {
			throw new Error("injected native inspect failure");
		}
		if (this.alwaysUnsupported || this.unsupportedOnCall === this.calls.length) {
			return undefined;
		}
		if (paths.length > 0 && paths.every((path) => path.startsWith("ignored/"))) {
			this.ignoredBatches += 1;
			if (this.ignoredBatches === this.failOnIgnoredBatch) return undefined;
		}
		if (this.mutateOnCall === this.calls.length) {
			const target = this.calls[0]?.[0];
			if (target !== undefined) {
				await writeFile(join(workspaceRoot, target), "mutated-across-batches\n");
			}
		}
		return Promise.all(paths.map(async (path): Promise<NativeMetadataEntry> => {
			const metadata = await lstat(join(workspaceRoot, ...path.split("/")), { bigint: true }).catch(() => null);
			if (metadata === null) return { path, kind: "absent" };
			return {
				path,
				kind: metadata.isSymbolicLink() ? "symlink" : metadata.isFile() ? "file" : "other",
				dev: metadata.dev,
				ino: metadata.ino,
				mode: metadata.mode,
				size: metadata.size,
				mtimeNs: metadata.mtimeNs,
				ctimeNs: metadata.ctimeNs,
			};
		}));
	}
}

describe("undo/redo restore performance", () => {
	it("独立 nested roots 并行 capture 且保持 manifest 顺序", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-root-parallel-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-root-parallel-store-"));
		try {
			await createGitRepo(workspace);
			await Promise.all([
				createNestedRepo(workspace, "nested-a"),
				createNestedRepo(workspace, "nested-b"),
				createNestedRepo(workspace, "nested-c"),
			]);
			const git = new RootConcurrencyGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const topology = await discovery.discover(workspace);
			git.calls.length = 0;

			const manifest = await store.capture(topology);

			expect(git.maxActiveRootCaptures).toBeGreaterThanOrEqual(2);
			expect(git.maxActiveRootCaptures).toBeLessThanOrEqual(4);
			expect(git.maxActiveHashCalls).toBeLessThanOrEqual(16);
			expect(manifest.roots.map((root) => root.relativeRoot))
				.toEqual(topology.roots.map((root) => root.relativeRoot));
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	});

	it("并行 multi-root 失败不发布任何 root fingerprint cache", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-root-failure-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-root-failure-store-"));
		try {
			await createGitRepo(workspace);
			const [nestedA] = await Promise.all([
				createNestedRepo(workspace, "nested-a"),
				createNestedRepo(workspace, "nested-b"),
			]);
			const git = new FailingRootGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const topology = await discovery.discover(workspace);
			git.failRoot = await realpath(nestedA.root);

			await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
			git.calls.length = 0;
			await store.capture(topology);

			expect(countCommand(git.calls, "hash-object")).toBe(topology.roots.length);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	});

	it("大量 ignored-present 叶子使用有界 metadata batches", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-ignored-batch-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-ignored-batch-store-"));
		try {
			await mkdir(join(workspace, "ignored"));
			await writeFile(join(workspace, ".gitignore"), "ignored/\n");
			await Promise.all(Array.from({ length: 2_100 }, (_, index) =>
				writeFile(join(workspace, "ignored", `file-${index}.txt`), `${index}\n`)));
			const nativeMetadata = new RecordingMetadataPort();
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery, nativeMetadata });
			const topology = await discovery.discover(workspace);

			const manifest = await store.capture(topology);

			expect(manifest.roots[0]?.ignoredPresentPaths).toHaveLength(2_100);
			const ignoredBatches = nativeMetadata.calls.filter((paths) =>
				paths.length > 0 && paths.every((path) => path.startsWith("ignored/")));
			expect(ignoredBatches.map((paths) => paths.length)).toEqual([2_048, 52]);

			nativeMetadata.failOnIgnoredBatch = 2;
			nativeMetadata.resetIgnoredBatches();
			await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 30_000);

	it("大量可见叶子初检与最终复核都按 2048 分批并保持路径顺序", async () => {
		const { workspace, storeRoot } = await createVisibleLeafWorkspace(2_100);
		try {
			const nativeMetadata = new RecordingMetadataPort();
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery, nativeMetadata });
			const topology = await discovery.discover(workspace);

			const manifest = await store.capture(topology);
			const captured = (await store.listTree(manifest.manifestId, "."))
				.filter((entry) => entry.kind !== "directory");
			expect(captured).toHaveLength(2_100);
			expect(nativeMetadata.calls.map((paths) => paths.length)).toEqual([2_048, 52, 2_048, 52]);
			const initial = nativeMetadata.calls.slice(0, 2).flat();
			const finalReview = nativeMetadata.calls.slice(2, 4).flat();
			expect(initial).toHaveLength(2_100);
			expect(finalReview).toEqual(initial);
			expect(nativeMetadata.calls[0]).toEqual(initial.slice(0, 2_048));
			expect(nativeMetadata.calls[1]).toEqual(initial.slice(2_048));
			expect(nativeMetadata.calls[2]).toEqual(initial.slice(0, 2_048));
			expect(nativeMetadata.calls[3]).toEqual(initial.slice(2_048));
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 30_000);

	it("metadata inspect 批次可通过环境变量调优且保持双阶段复核", async () => {
		const { workspace, storeRoot } = await createVisibleLeafWorkspace(2_100);
		const previous = process.env.PI_UNDO_METADATA_BATCH_MAX_PATHS;
		process.env.PI_UNDO_METADATA_BATCH_MAX_PATHS = "4096";
		try {
			const nativeMetadata = new RecordingMetadataPort();
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery, nativeMetadata });
			const topology = await discovery.discover(workspace);

			await store.capture(topology);

			expect(nativeMetadata.calls.map((paths) => paths.length)).toEqual([2_100, 2_100]);
		} finally {
			if (previous === undefined) delete process.env.PI_UNDO_METADATA_BATCH_MAX_PATHS;
			else process.env.PI_UNDO_METADATA_BATCH_MAX_PATHS = previous;
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 30_000);

	it("可见叶子 native 首批 unsupported 时整体回退 TypeScript 且不再继续分批", async () => {
		const { workspace, storeRoot } = await createVisibleLeafWorkspace(2_100);
		try {
			const nativeMetadata = new RecordingMetadataPort();
			nativeMetadata.alwaysUnsupported = true;
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery, nativeMetadata });
			const topology = await discovery.discover(workspace);

			const manifest = await store.capture(topology);
			const captured = (await store.listTree(manifest.manifestId, "."))
				.filter((entry) => entry.kind !== "directory");
			expect(captured).toHaveLength(2_100);
			expect(nativeMetadata.calls.map((paths) => paths.length)).toEqual([2_048, 2_048]);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 30_000);

	it("可见叶子 native 中途能力消失时 fail closed", async () => {
		const { workspace, storeRoot } = await createVisibleLeafWorkspace(2_100);
		try {
			const nativeMetadata = new RecordingMetadataPort();
			nativeMetadata.unsupportedOnCall = 2;
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery, nativeMetadata });
			const topology = await discovery.discover(workspace);

			await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
			expect(nativeMetadata.calls.map((paths) => paths.length)).toEqual([2_048, 52]);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 30_000);

	it("可见叶子 native 中途 inspect 异常时 fail closed", async () => {
		const { workspace, storeRoot } = await createVisibleLeafWorkspace(2_100);
		try {
			const nativeMetadata = new RecordingMetadataPort();
			nativeMetadata.throwOnCall = 2;
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery, nativeMetadata });
			const topology = await discovery.discover(workspace);

			await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
			expect(nativeMetadata.calls).toHaveLength(2);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 30_000);

	it("最终复核发现跨批次变化时 fail closed", async () => {
		const { workspace, storeRoot } = await createVisibleLeafWorkspace(2_100);
		try {
			const nativeMetadata = new RecordingMetadataPort();
			nativeMetadata.mutateOnCall = 3;
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery, nativeMetadata });
			const topology = await discovery.discover(workspace);

			await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
			// 最终复核先分批 inspect 再比对 fingerprint，因此跨批变化仍会跑完 2048/52。
			expect(nativeMetadata.calls.map((paths) => paths.length)).toEqual([2_048, 52, 2_048, 52]);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 30_000);

	it("四千文件 rollback snapshot 使用分块批量 Git 调用", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-capture-perf-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-capture-perf-store-"));
		try {
			await mkdir(join(workspace, "src"));
			await Promise.all(Array.from({ length: 4_100 }, (_, index) => writeFile(
				join(workspace, "src", `file-${String(index).padStart(5, "0")}.txt`),
				`content ${index}\n`,
			)));
			// 缓存采用 Git 式 racily-clean 窗口；基线文件必须早于验证时刻。
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_100));
			const git = new CountingGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const topology = await discovery.discover(workspace);
			git.calls.length = 0;

			await store.capture(topology);

			expect(countCommand(git.calls, "hash-object")).toBeLessThanOrEqual(
				process.platform === "win32" ? 33 : 3,
			);
			expect(git.maxActiveHashCalls).toBeGreaterThanOrEqual(2);
			expect(git.maxActiveHashCalls).toBeLessThanOrEqual(4);
			expect(countCommand(git.calls, "update-index")).toBe(2);
			expect(countCommand(git.calls, "write-tree")).toBe(1);
			expect(countCommand(git.calls, "cat-file")).toBe(1);
			expect(git.calls.length).toBeLessThanOrEqual(52);

			git.calls.length = 0;
			await store.capture(topology);
			expect(countCommand(git.calls, "hash-object")).toBe(0);
			expect(countCommand(git.calls, "update-index")).toBe(2);

			await writeFile(join(workspace, "src", "file-00000.txt"), "changed\n");
			git.calls.length = 0;
			await store.capture(topology);
			expect(countCommand(git.calls, "hash-object")).toBe(1);
			expect(countCommand(git.calls, "update-index")).toBe(2);
			expect(git.calls.length).toBeLessThanOrEqual(18);

			git.calls.length = 0;
			await store.capture(topology, ["src/file-00000.txt"]);
			expect(countCommand(git.calls, "hash-object")).toBe(1);
			expect(countCommand(git.calls, "update-index")).toBe(1);
			expect(git.calls.length).toBeLessThanOrEqual(14);

			await unlink(join(workspace, "src", "file-00000.txt"));
			await writeFile(join(workspace, "src", "file-00000.txt"), "changed\n");
			git.calls.length = 0;
			await store.capture(topology);
			expect(countCommand(git.calls, "hash-object")).toBe(1);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it("失败的 capture 不发布 fingerprint cache", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-cache-failure-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-cache-failure-store-"));
		try {
			await writeFile(join(workspace, "file.txt"), "before\n");
			const git = new CountingGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const topology = await discovery.discover(workspace);
			await store.capture(topology);
			await writeFile(join(workspace, "file.txt"), "after\n");

			git.failNextWriteTree = true;
			await expect(store.capture(topology)).rejects.toMatchObject({ code: "capture_failed" });
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_100));
			git.calls.length = 0;
			await store.capture(topology);
			expect(countCommand(git.calls, "hash-object")).toBe(1);

			git.calls.length = 0;
			await store.capture(topology);
			expect(countCommand(git.calls, "hash-object")).toBe(0);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	});

	it("两千五百文件 plan 按字节上限而非固定条数切分 blob 批次", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-plan-batch-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-plan-batch-store-"));
		try {
			await mkdir(join(workspace, "src"));
			const scope = Array.from(
				{ length: 2_500 },
				(_, index) => `src/file-${String(index).padStart(5, "0")}.txt`,
			);
			await Promise.all(scope.map((path, index) => writeFile(join(workspace, path), `before ${index}\n`)));
			const git = new CountingGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const target = await store.capture(topology);
			await Promise.all(scope.map((path, index) => writeFile(join(workspace, path), `after ${index}\n`)));
			const current = await store.capture(topology, scope);
			git.calls.length = 0;

			const plan = await restore.plan(current, target, scope);

			expect(plan.writePaths).toHaveLength(2_500);
			// 5000 个小 blob（current + target 两侧）远未触及 16MB 字节上限，
			// 因此批次数应由字节预算决定，不应退化成每 256 条切一批。
			const blobBatches = git.calls.filter(
				(args) => args.includes("cat-file") && args.includes("--batch"),
			).length;
			expect(blobBatches).toBeLessThanOrEqual(process.platform === "win32" ? 20 : 4);
			expect(countCommand(git.calls, "cat-file")).toBeLessThanOrEqual(
				process.platform === "win32" ? 24 : 8,
			);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 180_000);

	it("一百零四文件 apply 批量读取 blob 且保留完整逻辑 WAL", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-apply-perf-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-apply-perf-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-apply-perf-journal-"));
		try {
			await mkdir(join(workspace, "src"));
			const scope = Array.from(
				{ length: 104 },
				(_, index) => `src/file-${String(index).padStart(3, "0")}.txt`,
			);
			await Promise.all(scope.map((path, index) => writeFile(join(workspace, path), `before ${index}\n`)));
			const git = new CountingGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const target = await store.capture(topology);
			await Promise.all(scope.map((path, index) => writeFile(join(workspace, path), `after ${index}\n`)));
			const current = await store.capture(topology, scope);
			const plan = await restore.plan(current, target, scope);
			git.calls.length = 0;
			const journalPath = join(journalRoot, "mutations.jsonl");
			const journal = new MutationJournal(journalPath, "op-apply-performance");

			const result = await restore.apply(plan, target, {
				opId: "op-apply-performance",
				mutationJournal: journal,
			});

			expect(result.code).toBe("ok");
			expect(git.calls.length).toBeLessThanOrEqual(12);
			expect((await readFile(journalPath, "utf8")).split("\n").filter(Boolean)).toHaveLength(104 * 6);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it("一百文件 delete apply 使用 batch WAL 并恢复为空状态", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-delete-perf-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-delete-perf-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-delete-perf-journal-"));
		try {
			const git = new CountingGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const target = await store.capture(topology);
			await mkdir(join(workspace, "src"));
			const files = Array.from(
				{ length: 100 },
				(_, index) => `src/file-${String(index).padStart(3, "0")}.txt`,
			);
			await Promise.all(files.map((path, index) => writeFile(join(workspace, path), `created ${index}\n`)));
			const scope = ["src", ...files];
			const current = await store.capture(topology, scope);
			const plan = await restore.plan(current, target, scope);
			git.calls.length = 0;
			const journalPath = join(journalRoot, "mutations.jsonl");
			const journal = new MutationJournal(journalPath, "op-delete-performance");

			const result = await restore.apply(plan, target, {
				opId: "op-delete-performance",
				mutationJournal: journal,
			});

			expect(result.code).toBe("ok");
			await expect(readFile(join(workspace, files[0]!))).rejects.toMatchObject({ code: "ENOENT" });
			expect(git.calls.length).toBeLessThanOrEqual(12);
			expect((await readFile(journalPath, "utf8")).split("\n").filter(Boolean)).toHaveLength(100 * 6);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it("一万零一普通文件 delete-only restore 使用 native batch", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-delete-native-perf-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-delete-native-perf-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-delete-native-perf-journal-"));
		try {
			const files = Array.from(
				{ length: 10_001 },
				(_, index) => `file-${String(index).padStart(5, "0")}.txt`,
			);
			await Promise.all(files.map((path, index) => writeFile(join(workspace, path), `content ${index}\n`)));
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const before = await store.capture(topology);
			await Promise.all(files.map((path) => unlink(join(workspace, path))));
			const target = await store.capture(topology, files);
			await Promise.all(files.map((path, index) => writeFile(join(workspace, path), `content ${index}\n`)));
			const plan = await restore.plan(before, target, files);
			await restore.prepareDurableRestore(before, target, files);
			const result = await restore.apply(plan, target, {
				opId: "delete-native-performance",
				mutationJournal: new MutationJournal(
					join(journalRoot, "mutations.jsonl"),
					"delete-native-performance",
				),
				deferDurability: true,
			});
			expect(plan.deletePaths).toHaveLength(10_001);
			expect(plan.writePaths).toHaveLength(0);
			expect(result).toMatchObject({ code: "ok", verifiedPaths: 10_001, totalPaths: 10_001 });
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 180_000);

	it("一万零一普通文件 overwrite restore 使用 native batch", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-overwrite-native-perf-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-overwrite-native-perf-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-overwrite-native-perf-journal-"));
		try {
			const files = Array.from(
				{ length: 10_001 },
				(_, index) => `file-${String(index).padStart(5, "0")}.txt`,
			);
			await Promise.all(files.map((path) => writeFile(join(workspace, path), "before\n")));
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const target = await store.capture(topology);
			await Promise.all(files.map((path) => writeFile(join(workspace, path), "after\n")));
			const current = await store.capture(topology, files);
			const plan = await restore.plan(current, target, files);
			await restore.prepareDurableRestore(current, target, files);
			const result = await restore.apply(plan, target, {
				opId: "overwrite-native-performance",
				mutationJournal: new MutationJournal(
					join(journalRoot, "mutations.jsonl"),
					"overwrite-native-performance",
				),
				deferDurability: true,
			});
			expect(plan.deletePaths).toHaveLength(0);
			expect(plan.writePaths).toHaveLength(10_001);
			expect(result).toMatchObject({ code: "ok", verifiedPaths: 10_001, totalPaths: 10_001 });
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 180_000);

	it("完整 restore 冷 blob 按 root 批量预取，不产生每文件 cat-file blob", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-complete-prefetch-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-complete-prefetch-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-complete-prefetch-journal-"));
		try {
			const files = Array.from(
				{ length: 48 },
				(_, index) => `file-${String(index).padStart(2, "0")}.txt`,
			);
			await Promise.all(files.map((path, index) => writeFile(join(workspace, path), `before ${index}\n`)));
			const git = new CountingGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const target = await store.capture(topology);
			await Promise.all(files.map((path, index) => writeFile(join(workspace, path), `after ${index}\n`)));
			const current = await store.capture(topology);
			const plan = await restore.plan(current, target);
			git.calls.length = 0;

			const result = await restore.apply(plan, target, {
				opId: "op-complete-prefetch",
				mutationJournal: new MutationJournal(join(journalRoot, "mutations.jsonl"), "op-complete-prefetch"),
			});

			expect(result.code).toBe("ok");
			expect(plan.scopePaths).toBeUndefined();
			expect(plan.writePaths).toHaveLength(48);
			const singleBlobReads = git.calls.filter((args) =>
				args.includes("cat-file") && args.includes("blob") && !args.includes("--batch")).length;
			expect(singleBlobReads).toBe(0);
			expect(git.calls.filter((args) => args.includes("cat-file") && args.includes("--batch")).length)
				.toBeGreaterThanOrEqual(1);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it("restore 校验并发读取 blob 且不超过上限", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-verify-concurrency-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-verify-concurrency-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-verify-concurrency-journal-"));
		class CountingReadBlobStore extends SnapshotStore {
			active = 0;
			maxActive = 0;
			override async readBlob(
				id: ManifestId,
				root: string,
				blobId: string,
				relativePath?: string,
			): Promise<Uint8Array> {
				this.active += 1;
				this.maxActive = Math.max(this.maxActive, this.active);
				try {
					await new Promise((resolve) => setTimeout(resolve, 5));
					return await super.readBlob(id, root, blobId, relativePath);
				} finally {
					this.active -= 1;
				}
			}
		}
		try {
			const files = Array.from(
				{ length: 40 },
				(_, index) => `file-${String(index).padStart(2, "0")}.txt`,
			);
			await Promise.all(files.map((path, index) => writeFile(join(workspace, path), `before ${index}\n`)));
			const discovery = new RootDiscovery();
			const store = new CountingReadBlobStore({ storeRoot, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const target = await store.capture(topology);
			await Promise.all(files.map((path, index) => writeFile(join(workspace, path), `after ${index}\n`)));
			const current = await store.capture(topology);
			const plan = await restore.plan(current, target);
			store.maxActive = 0;

			const result = await restore.apply(plan, target, {
				opId: "op-verify-concurrency",
				mutationJournal: new MutationJournal(join(journalRoot, "mutations.jsonl"), "op-verify-concurrency"),
			});

			expect(result.code).toBe("ok");
			expect(store.maxActive).toBeGreaterThanOrEqual(2);
			expect(store.maxActive).toBeLessThanOrEqual(32);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it("restore post verification 复用未受影响路径的 metadata attestation", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-attestation-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-attestation-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-attestation-journal-"));
		class RecordingReadBlobStore extends SnapshotStore {
			readonly reads: Array<{ manifestId: ManifestId; relativePath: string | undefined }> = [];

			override async readBlob(
				manifestId: ManifestId,
				rootPath: string,
				blobId: string,
				relativePath?: string,
			): Promise<Uint8Array> {
				this.reads.push({ manifestId, relativePath });
				return super.readBlob(manifestId, rootPath, blobId, relativePath);
			}
		}
		try {
			await writeFile(join(workspace, "changed.txt"), "target\n");
			await writeFile(join(workspace, "stable.txt"), "stable\n");
			const discovery = new RootDiscovery();
			const store = new RecordingReadBlobStore({ storeRoot, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const target = await store.capture(await discovery.discover(workspace));
			await writeFile(join(workspace, "changed.txt"), "current\n");
			const current = await store.capture(await discovery.discover(workspace));
			const plan = await restore.plan(current, target);
			store.reads.length = 0;

			const result = await restore.apply(plan, target, {
				opId: "op-attestation-reuse",
				mutationJournal: new MutationJournal(join(journalRoot, "mutations.jsonl"), "op-attestation-reuse"),
			});

			expect(result.code).toBe("ok");
			expect(store.reads.filter((read) => read.relativePath === "stable.txt")).toHaveLength(1);
			expect(store.reads.filter((read) => read.relativePath === "changed.txt").length).toBeGreaterThanOrEqual(2);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it("scoped restore 的 Git 调用数不随未改动文件线性增长", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-perf-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-perf-store-"));
		try {
			await mkdir(join(workspace, "src"));
			await Promise.all(Array.from({ length: 100 }, (_, index) => writeFile(
				join(workspace, "src", `file-${String(index).padStart(4, "0")}.txt`),
				`before ${index}\n`,
			)));
			const git = new CountingGitRunner();
			const discovery = new RootDiscovery(git);
			const store = new SnapshotStore({ storeRoot, git, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const before = await store.capture(topology);
			await writeFile(join(workspace, "src", "file-0000.txt"), "after\n");
			const current = await store.capture(topology);
			git.calls.length = 0;

			const plan = await restore.plan(current, before, ["src/file-0000.txt"]);
			const result = await restore.apply(plan, before);

			expect(result.code).toBe("ok");
			expect(countCommand(git.calls, "hash-object")).toBe(0);
			expect(countCommand(git.calls, "update-index")).toBe(0);
			expect(countCommand(git.calls, "write-tree")).toBe(0);
			expect(countCommand(git.calls, "ls-tree")).toBeLessThanOrEqual(2);
			expect(countCommand(git.calls, "cat-file")).toBeLessThanOrEqual(12);
			expect(git.calls.length).toBeLessThanOrEqual(24);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
		}
	}, 120_000);

	it("多个离散父目录超过 128 时仍使用 native restore batch", async (context) => {
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-parent-batch-workspace-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-parent-batch-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-parent-batch-journal-"));
		try {
			const executable = nativeExecutable();
			if (
				executable === undefined ||
				process.env.PI_UNDO_DISABLE_NATIVE === "1" ||
				!await probeNativeCapability(executable, "restore-files-v3", journalRoot)
			) return context.skip();
			const paths = Array.from({ length: 130 }, (_, index) =>
				`package-${String(index).padStart(3, "0")}/src/value.txt`);
			for (const path of paths) {
				const absolute = join(workspace, ...path.split("/"));
				await mkdir(dirname(absolute), { recursive: true });
				await writeFile(absolute, "before\n");
			}
			const discovery = new RootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const topology = await discovery.discover(workspace);
			const target = await store.capture(topology);
			for (const path of paths) await writeFile(join(workspace, ...path.split("/")), "after\n");
			const current = await store.capture(topology);
			const plan = await restore.plan(current, target, paths);
			await restore.prepareDurableRestore(current, target, paths);
			const journal = new MutationJournal(join(journalRoot, "mutations.jsonl"), "op-parent-batches");

			const result = await restore.apply(plan, target, {
				opId: journal.operationId,
				mutationJournal: journal,
				deferDurability: true,
			});

			expect(result.code).toBe("ok");
			expect(await hasDurablePack(journal)).toBe(true);
			expect(await readFile(join(workspace, ...paths[0]!.split("/")), "utf8")).toBe("before\n");
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 120_000);

	// 对应计划的验收目标：runtime 在持有 workspace lock 时，单文件原生 undo 的 RootDiscovery 不超过 2 次。
	it("单文件原生 undo 只做不超过 2 次完整拓扑发现", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await mkdtemp(join(tmpdir(), "pi-undo-scan-count-"));
		const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-scan-count-store-"));
		const journalRoot = await mkdtemp(join(tmpdir(), "pi-undo-scan-count-journal-"));
		try {
			await writeFile(join(workspace, "value.txt"), "before\n");
			const discovery = new RecordingRootDiscovery();
			const store = new SnapshotStore({ storeRoot, discovery });
			const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			const before = await store.capture(await discovery.discover(workspace));
			await writeFile(join(workspace, "value.txt"), "after\n");
			// 无 scope 的 capture 产生 complete coverage，因此 apply 内的可见路径子集校验会真正执行枚举。
			const after = await store.capture(await discovery.discover(workspace));
			const changedPaths = ["value.txt"];
			// controller 的 settled 预制：undo 关键路径只预制立即使用的 after → before。
			await restore.prepareDurableRestore(after, before, changedPaths);
			discovery.reset();

			// pi-runtime 的 captureSafety → planRestore → applyRestore 顺序。
			expect(await restore.canReuseDurableSource(after, before, changedPaths)).toBe(true);
			const journal = new MutationJournal(join(journalRoot, "mutations.jsonl"), "op-scan-count");
			const plan = await restore.plan(after, before, changedPaths);
			const result = await restore.apply(plan, before, {
				opId: journal.operationId,
				mutationJournal: journal,
				deferDurability: true,
				workspaceLockHeld: true,
			});

			expect(result.code).toBe("ok");
			expect(await readFile(join(workspace, "value.txt"), "utf8")).toBe("before\n");
			expect(discovery.reasons.length).toBeLessThanOrEqual(2);
			// runtime 已持有 workspace lock；restore-pre 前置核验与 restore-post 复核保留，
			// 省略 capture 和 visible-pre 枚举后的重复 topology 扫描。
			expect(discovery.reasons).toEqual([
				"restore-pre",
				"restore-post",
			]);
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true });
			await rm(journalRoot, { recursive: true, force: true });
		}
	}, 120_000);
});

async function createVisibleLeafWorkspace(fileCount: number): Promise<{ workspace: string; storeRoot: string }> {
	const workspace = await mkdtemp(join(tmpdir(), "pi-undo-visible-batch-"));
	const storeRoot = await mkdtemp(join(tmpdir(), "pi-undo-visible-batch-store-"));
	await mkdir(join(workspace, "src"));
	await Promise.all(Array.from({ length: fileCount }, (_, index) =>
		writeFile(join(workspace, "src", `file-${String(index).padStart(4, "0")}.txt`), `${index}\n`)));
	return { workspace, storeRoot };
}

function countCommand(calls: readonly string[][], command: string): number {
	return calls.filter((args) => args.includes(command)).length;
}
