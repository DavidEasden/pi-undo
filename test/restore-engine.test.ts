import { constants } from "node:fs";
import { access, chmod, lstat, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile as writeRawFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import * as atomicFs from "../src/atomic-fs.ts";
import { hasDurablePack } from "../src/durable-pack.ts";
import { maintainSessions } from "../src/global-history-dedup.ts";
import { measureStorage } from "../src/storage-maintenance.ts";
import { canonicalJson, checksum, topologyFingerprint } from "../src/encoding.ts";
import { MutationJournal } from "../src/mutation-journal.ts";
import * as nativeCapabilities from "../src/native-capabilities.ts";
import * as nativeRestore from "../src/native-restore.ts";
import { nativeExecutable } from "../src/native-restore.ts";
import { checkOperation, createOperationScope, runWithOperationContext } from "../src/operation-context.ts";
import { probeNativeCapability } from "../src/native-capabilities.ts";
import { recoverPackedMutations } from "../src/packed-recovery.ts";
import { RestoreEngine, type RestoreMutation } from "../src/restore-engine.ts";
import type { ManifestId, RestorePath, SnapshotManifest } from "../src/model.ts";
import { RootDiscovery, type RootDiscoveryReason, type RootTopology } from "../src/root-discovery.ts";
import { SnapshotStore, SnapshotStoreError } from "../src/snapshot-store.ts";
import {
	createGitRepo,
	createLocalSubmodule,
	createNestedRepo,
	readGitMetadata,
	runGit,
	writeFile,
} from "./fixtures.ts";

const temporaryRoots: string[] = [];

// durable pack 复用验证依赖 native helper；未提供二进制的平台跳过这些用例。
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

class FailingUnpinSnapshotStore extends SnapshotStore {
	override unpin(_id: ManifestId, _reason: string): Promise<void> {
		return Promise.reject(new Error("注入 unpin 失败"));
	}
}

class ToggleIncompleteSnapshotStore extends SnapshotStore {
	failCompleteness = false;

	override assertComplete(id: ManifestId, scopePaths?: readonly string[]): Promise<void> {
		if (this.failCompleteness) {
			return Promise.reject(new SnapshotStoreError("object_missing", `注入对象闭包损坏：${id}`));
		}
		return super.assertComplete(id, scopePaths);
	}
}

class ToggleListTreeFailureSnapshotStore extends SnapshotStore {
	failListTree = false;

	override listTree(
		id: ManifestId,
		root: string,
		rootScopePaths?: readonly string[],
	): Promise<readonly RestorePath[]> {
		if (this.failListTree) {
			return Promise.reject(new Error(`注入 listTree 契约错误：${id}:${root}`));
		}
		return super.listTree(id, root, rootScopePaths);
	}
}

class GitMetadataTreeSnapshotStore extends SnapshotStore {
	injectGitMetadata = false;
	gitMetadataPath = ".git";

	override async listTree(
		id: ManifestId,
		root: string,
		rootScopePaths?: readonly string[],
	): Promise<readonly RestorePath[]> {
		const entries = await super.listTree(id, root, rootScopePaths);
		if (!this.injectGitMetadata || root !== ".") {
			return entries;
		}
		return [...entries, {
			relativePath: this.gitMetadataPath,
			kind: "directory",
			mode: 0o755,
			blobId: null,
			size: 0,
			rootHash: "0".repeat(64),
		}];
	}
}

/** 记录 discover 调用原因，并可在指定的下一次 discover 返回后注入 topology 漂移。 */
class DriftInjectingDiscovery extends RootDiscovery {
	readonly reasons: RootDiscoveryReason[] = [];
	private drift: (() => Promise<void>) | undefined;

	armDrift(drift: () => Promise<void>): void {
		this.drift = drift;
	}

	override async discover(
		workspaceRoot: string,
		reason: RootDiscoveryReason = "unspecified",
	): Promise<RootTopology> {
		this.reasons.push(reason);
		const topology = await super.discover(workspaceRoot, reason);
		const drift = this.drift;
		if (drift !== undefined) {
			this.drift = undefined;
			await drift();
		}
		return topology;
	}
}

class FailingSecondRollbackCleanJournal extends MutationJournal {
	private rollbackCleanCalls = 0;

	override markRollbackCleaned(ordinal: number) {
		this.rollbackCleanCalls += 1;
		if (this.rollbackCleanCalls === 2) {
			return Promise.reject(new Error("注入 pending rollback 终结失败"));
		}
		return super.markRollbackCleaned(ordinal);
	}
}

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(prefix: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	temporaryRoots.push(root);
	return root;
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

function withBrokenRoot(manifest: SnapshotManifest): SnapshotManifest {
	const { manifestId: _manifestId, ...manifestFields } = manifest;
	const roots: SnapshotManifest["roots"] = manifest.roots.map((root, index) =>
		index === 0 ? { ...root, state: "broken", treeId: null } : root
	);
	const semantic: Omit<SnapshotManifest, "manifestId"> = {
		...manifestFields,
		roots,
		topologyFingerprint: topologyFingerprint(manifest.workspaceIdentity, roots),
	};
	return {
		...semantic,
		manifestId: checksum(canonicalJson(semantic)) as ManifestId,
	};
}

function withActiveNullTree(manifest: SnapshotManifest): SnapshotManifest {
	const { manifestId: _manifestId, ...manifestFields } = manifest;
	const roots: SnapshotManifest["roots"] = manifest.roots.map((root, index) =>
		index === 0 ? { ...root, state: "active", treeId: null } : root
	);
	const semantic: Omit<SnapshotManifest, "manifestId"> = {
		...manifestFields,
		roots,
		topologyFingerprint: topologyFingerprint(manifest.workspaceIdentity, roots),
	};
	return {
		...semantic,
		manifestId: checksum(canonicalJson(semantic)) as ManifestId,
	};
}

describe("RestoreEngine", () => {
	it("native 已安装文件而尚未验证时取消，从 durable pack 回滚到原内容", async (context) => {
		if (!await nativeRestoreAvailable()) return context.skip();
		const workspace = await temporaryRoot("pi-undo-native-cancel-");
		const storeRoot = await temporaryRoot("pi-undo-native-cancel-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		await writeFile(workspace, "a.txt", "target\n");
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-native-cancel");
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target);
		const scope = createOperationScope({ timeoutMs: 10_000 });
		const createBatch = nativeRestore.createNativeFileBatch;
		const mock = vi.spyOn(nativeRestore, "createNativeFileBatch").mockImplementation(async (options) => {
			const batch = await createBatch(options);
			if (batch === undefined) return undefined;
			return { ...batch, run: async (pack) => {
				await batch.run(pack);
				expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("target\n");
				scope.cancel();
				checkOperation();
			} };
		});
		try {
			const result = await runWithOperationContext(scope.context, () => engine.apply(plan, target, {
				opId: journal.operationId, mutationJournal: journal, deferDurability: true,
			}));
			expect(mock).toHaveBeenCalled();
			expect(result).toMatchObject({ code: "restore_failed_safe", failureCode: "operation_cancelled" });
			expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("current\n");
			await journal.assertCleaned();
		} finally {
			mock.mockRestore();
			scope.dispose();
		}
	});
	it("第二个叶子安装时取消，等待批次收敛后用独立预算回滚并清理 WAL", async () => {
		const workspace = await temporaryRoot("pi-undo-cancel-workspace-");
		const storeRoot = await temporaryRoot("pi-undo-cancel-store-");
		await writeFile(workspace, "a.txt", "target-a\n");
		await writeFile(workspace, "b.txt", "target-b\n");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current-a\n");
		await writeFile(workspace, "b.txt", "current-b\n");
		const current = await store.capture(await discovery.discover(workspace));
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-cancel-partial");
		const scope = createOperationScope({ timeoutMs: 10_000 });
		const engine = new RestoreEngine({
			workspaceRoot: workspace, store, discovery,
			beforeMutation: (mutation) => {
				if (mutation.phase === "apply" && mutation.path === "b.txt") scope.cancel();
				checkOperation();
			},
		});
		const plan = await engine.plan(current, target);
		try {
			const result = await runWithOperationContext(scope.context, () => engine.apply(plan, target, {
				opId: journal.operationId, mutationJournal: journal,
			}));
			expect(result).toMatchObject({ code: "restore_failed_safe", failureCode: "operation_cancelled" });
			expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("current-a\n");
			expect(await readFile(join(workspace, "b.txt"), "utf8")).toBe("current-b\n");
			await journal.assertCleaned();
			expect(await journal.activeArtifacts()).toEqual(new Set());
		} finally {
			scope.dispose();
		}
	});
	it("source quarantine 后外部重建路径时不覆盖外部内容并保留 WAL", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "source\n");
		const current = await store.capture(await discovery.discover(workspace));
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-restore-conflict");
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply" && mutation.kind === "write" && mutation.path === "a.txt") {
					await writeFile(workspace, "a.txt", "external\n");
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target, {
			opId: "op-restore-conflict",
			mutationJournal: journal,
		});

		expect(result.code).toBe("recovery_required");
		expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("external\n");
		expect((await journal.load()).length).toBeGreaterThan(0);
		expect((await journal.activeArtifacts()).size).toBeGreaterThan(0);
	});

	it("计划使用 root 并集并生成确定的深浅顺序与 digest", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createNestedRepo(outer.root, "packages/child");
		await writeFile(outer.root, "old/deep/outer.txt", "outer-old\n");
		await writeFile(child.root, "old/deep/child.txt", "child-old\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const current = await store.capture(await discovery.discover(outer.root));

		await rm(join(outer.root, "old"), { recursive: true });
		await rm(join(child.root, "old"), { recursive: true });
		await writeFile(outer.root, "new/deep/outer.txt", "outer-new\n");
		await writeFile(child.root, "new/deep/child.txt", "child-new\n");
		const target = await store.capture(await discovery.discover(outer.root));
		const engine = new RestoreEngine({ workspaceRoot: outer.root, store, discovery });

		const first = await engine.plan(current, target);
		const second = await engine.plan(current, target);

		expect(first.boundaryRoots).toEqual([".", "packages/child"]);
		expect(first.deletePaths).toEqual([
			"packages/child/old/deep/child.txt",
			"packages/child/old/deep",
			"old/deep/outer.txt",
			"packages/child/old",
			"old/deep",
			"old",
		]);
		expect(first.writePaths).toEqual([
			"new",
			"new/deep",
			"packages/child/new",
			"packages/child/new/deep",
			"new/deep/outer.txt",
			"packages/child/new/deep/child.txt",
		]);
		expect(first.planDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(second).toEqual(first);
	});

	it("apply 与 rollback 均按 delete、mkdir、叶子写入三阶段执行", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createNestedRepo(outer.root, "packages/child");
		await writeFile(outer.root, "target/deep/outer.txt", "target-outer\n");
		await writeFile(child.root, "target/deep/child.txt", "target-child\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root));
		await rm(join(outer.root, "target"), { recursive: true });
		await rm(join(child.root, "target"), { recursive: true });
		await writeFile(outer.root, "current/deep/outer.txt", "current-outer\n");
		await writeFile(child.root, "current/deep/child.txt", "current-child\n");
		const current = await store.capture(await discovery.discover(outer.root));
		const mutations: RestoreMutation[] = [];
		const engine = new RestoreEngine({
			workspaceRoot: outer.root,
			store,
			discovery,
			beforeMutation: (mutation) => {
				mutations.push(mutation);
				if (mutation.phase === "apply" && mutation.path === "packages/child/target/deep/child.txt") {
					throw new Error("注入 apply 叶子写入失败");
			}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("restore_failed_safe");
		for (const phase of ["apply", "rollback"] as const) {
			const phaseMutations = mutations.filter((mutation) => mutation.phase === phase);
			const firstNonDelete = phaseMutations.findIndex((mutation) => mutation.kind !== "delete");
			const firstLeaf = phaseMutations.findIndex(
				(mutation) => mutation.kind === "write" || mutation.kind === "symlink",
			);
			expect(firstNonDelete).toBeGreaterThan(0);
			expect(phaseMutations.slice(0, firstNonDelete).every((mutation) => mutation.kind === "delete")).toBe(true);
			expect(firstLeaf).toBeGreaterThan(firstNonDelete);
			expect(phaseMutations.slice(firstNonDelete, firstLeaf).every((mutation) => mutation.kind === "mkdir")).toBe(true);
			expect(phaseMutations.slice(firstLeaf).every((mutation) => mutation.kind !== "mkdir")).toBe(true);
			const leafPaths = phaseMutations
				.filter((mutation) => mutation.kind === "write" || mutation.kind === "symlink")
				.map((mutation) => mutation.path);
			expect(leafPaths.findIndex((path) => !path.startsWith("packages/child/"))).toBeLessThan(
				leafPaths.findIndex((path) => path.startsWith("packages/child/")),
			);
		}
	});

	it("set-state 恢复普通内容并保留 ignored 与真实 Git metadata", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		const largeTarget = new Uint8Array(5 * 1024 * 1024 + 17).fill(7);
		await writeFile(repository.root, ".gitignore", "ignored.txt\n");
		await writeFile(repository.root, "text.txt", "target\n");
		await writeFile(repository.root, "binary.bin", new Uint8Array([0, 1, 2, 255]));
		await writeFile(repository.root, "large.bin", largeTarget);
		await writeFile(repository.root, "script.sh", "#!/bin/sh\nexit 0\n");
		await chmod(join(repository.root, "script.sh"), 0o755);
		await symlink("text.txt", join(repository.root, "link.txt"));
		await writeFile(repository.root, "kind/file-node", "target-file\n");
		await writeFile(repository.root, "kind/dir-node/child.txt", "target-child\n");
		await writeFile(repository.root, "ignored.txt", "target-ignored\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(repository.root));

		await writeFile(repository.root, "text.txt", "current\n");
		await writeFile(repository.root, "binary.bin", new Uint8Array([9, 8, 7]));
		await writeFile(repository.root, "large.bin", new Uint8Array(5 * 1024 * 1024 + 17).fill(9));
		await chmod(join(repository.root, "script.sh"), 0o644);
		await rm(join(repository.root, "link.txt"));
		await symlink("README.md", join(repository.root, "link.txt"));
		await rm(join(repository.root, "kind/file-node"));
		await writeFile(repository.root, "kind/file-node/child.txt", "current-child\n");
		await rm(join(repository.root, "kind/dir-node"), { recursive: true });
		await writeFile(repository.root, "kind/dir-node", "current-file\n");
		await writeFile(repository.root, "ignored.txt", "preserve-ignored\n");
		const current = await store.capture(await discovery.discover(repository.root));
		const metadataBefore = await readGitMetadata(repository.root);
		const engine = new RestoreEngine({ workspaceRoot: repository.root, store, discovery });

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result).toEqual(expect.objectContaining({
			code: "ok",
			verifiedPaths: expect.any(Number),
			totalPaths: expect.any(Number),
			postFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
		}));
		expect(await readFile(join(repository.root, "text.txt"), "utf8")).toBe("target\n");
		expect(await readFile(join(repository.root, "binary.bin"))).toEqual(Buffer.from([0, 1, 2, 255]));
		expect(await readFile(join(repository.root, "large.bin"))).toEqual(Buffer.from(largeTarget));
		expect((await lstat(join(repository.root, "script.sh"))).mode & 0o777).toBe(0o755);
		expect(await readlink(join(repository.root, "link.txt"))).toBe("text.txt");
		expect(await readFile(join(repository.root, "kind/file-node"), "utf8")).toBe("target-file\n");
		expect(await readFile(join(repository.root, "kind/dir-node/child.txt"), "utf8")).toBe("target-child\n");
		expect(await readFile(join(repository.root, "ignored.txt"), "utf8")).toBe("preserve-ignored\n");
		expect((await lstat(join(repository.root, ".git"))).isDirectory()).toBe(true);
		expect(await readGitMetadata(repository.root)).toEqual(metadataBefore);
		// 该用例处理 5 MiB 目标文件并做完整 Git metadata 校验，本机约 8s；
		// CI 的 macOS runner 更慢，默认 30s 会在负载下超时。
	}, 120_000);

	it("scoped restore 只修改 checkpoint changedPaths，保留 scope 外手动修改", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "agent.txt", "before\n");
		await writeFile(workspace, "manual.txt", "original\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));

		await writeFile(workspace, "agent.txt", "after\n");
		await writeFile(workspace, "manual.txt", "user-edit\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		const plan = await engine.plan(current, target, ["agent.txt"]);
		expect(plan.deletePaths).toEqual([]);
		expect(plan.writePaths).toEqual(["agent.txt"]);
		expect((await engine.apply(plan, target)).code).toBe("ok");
		expect(await readFile(join(workspace, "agent.txt"), "utf8")).toBe("before\n");
		expect(await readFile(join(workspace, "manual.txt"), "utf8")).toBe("user-edit\n");
	});

	it("scoped restore 保留 scope 外新建的可见文件", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "src/agent.txt", "before\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));

		await writeFile(workspace, "src/agent.txt", "after\n");
		const current = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "external.txt", "keep\n");
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		const result = await engine.apply(await engine.plan(current, target, ["src/agent.txt"]), target);

		expect(result.code).toBe("ok");
		expect(await readFile(join(workspace, "src/agent.txt"), "utf8")).toBe("before\n");
		expect(await readFile(join(workspace, "external.txt"), "utf8")).toBe("keep\n");
	});

	it("scoped complete restore 仍拒绝 scope 内新增的可见文件", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "src/agent.txt", "before\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));

		await writeFile(workspace, "src/agent.txt", "after\n");
		const current = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "src/intruder.txt", "unexpected\n");
		let mutations = 0;
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: () => { mutations += 1; },
		});

		const result = await engine.apply(await engine.plan(current, target, ["src"]), target);

		expect(result.code).toBe("restore_failed_safe");
		expect(mutations).toBe(0);
		expect(await readFile(join(workspace, "src/agent.txt"), "utf8")).toBe("after\n");
		expect(await readFile(join(workspace, "src/intruder.txt"), "utf8")).toBe("unexpected\n");
	});

	it("删除受控叶子时保留含 ignored 文件的目录", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFile(repository.root, ".gitignore", "managed-dir/ignored.txt\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(repository.root));

		await writeFile(repository.root, "managed-dir/tracked.txt", "remove-me\n");
		await writeFile(repository.root, "managed-dir/ignored.txt", "preserve-me\n");
		const current = await store.capture(await discovery.discover(repository.root));
		const engine = new RestoreEngine({ workspaceRoot: repository.root, store, discovery });

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("ok");
		await expect(access(join(repository.root, "managed-dir/tracked.txt"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(await readFile(join(repository.root, "managed-dir/ignored.txt"), "utf8")).toBe("preserve-me\n");
	});

	it.skipIf(process.platform !== "linux").each([false, true])("覆盖目录不支持原生隔离时整批使用 WAL（已有预制包=%s）", async (prebuilt) => {
		const workspace = await temporaryRoot("pi-undo-mount-workspace-");
		const storeRoot = await temporaryRoot("pi-undo-mount-store-");
		const discovery = new RootDiscovery(undefined, { scan: async () => undefined });
		const store = new SnapshotStore({ storeRoot, discovery });
		const scope = ["nested/a", "nested/b", "added", "removed"];
		for (const path of ["nested/a", "nested/b", "added"]) await writeFile(workspace, path, "target\n");
		const topology = await discovery.discover(workspace);
		const target = await store.capture(topology);
		await rm(join(workspace, "added"));
		for (const path of ["nested/a", "nested/b", "removed"]) await writeFile(workspace, path, "source\n");
		const current = await store.capture(topology);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target, scope);
		const mount = vi.spyOn(nativeCapabilities, "allowsNativeMountFastPaths").mockResolvedValue(prebuilt);
		const batch = vi.spyOn(nativeRestore, "createNativeFileBatch");
		try {
			await engine.prepareDurableRestore(current, target, scope);
			const cacheJournal = new MutationJournal(join(storeRoot, "durable-cache", plan.planDigest, "mutations.jsonl"), `cache-${plan.planDigest}`);
			expect(await hasDurablePack(cacheJournal)).toBe(prebuilt);
			const nested = join(topology.workspaceIdentity, "nested");
			expect(mount.mock.calls).toEqual([[nested]]);
			mount.mockClear().mockImplementation(async (directory) => directory !== nested);
			const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "mount-fallback");
			expect((await engine.apply(plan, target, {
				opId: journal.operationId, mutationJournal: journal, deferDurability: true,
			})).code).toBe("ok");
			expect(mount.mock.calls).toEqual([[nested]]);
			expect(batch).not.toHaveBeenCalled();
			expect(await hasDurablePack(journal)).toBe(false);
			await journal.assertCleaned();
			for (const path of ["nested/a", "nested/b", "added"]) expect(await readFile(join(workspace, path), "utf8")).toBe("target\n");
			await expect(lstat(join(workspace, "removed"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			batch.mockRestore();
			mount.mockRestore();
		}
	});

	it("native 不可用时预生成 pack 自动回退 TypeScript durability", async () => {
		const workspace = await temporaryRoot("pi-undo-native-fallback-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-native-fallback-store-");
		const transactionRoot = await temporaryRoot("pi-undo-native-fallback-transaction-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "source\n");
		const current = await store.capture(await discovery.discover(workspace), ["a.txt"]);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine.prepareDurableRestore(current, target, ["a.txt"]);
		const plan = await engine.plan(current, target, ["a.txt"]);
		const journal = new MutationJournal(join(transactionRoot, "mutations.jsonl"), "native-fallback-1");
		vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
		try {
			const result = await engine.apply(plan, target, {
				opId: journal.operationId,
				mutationJournal: journal,
				deferDurability: true,
			});
			expect(result.code).toBe("ok");
			expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("target\n");
			expect(await journal.assertCleaned()).toBeUndefined();
			expect(await hasDurablePack(journal)).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it.for([true, false])("子目录混合文件计划复用和执行（native=%s）", async (useNative, context) => {
		const workspace = await temporaryRoot("pi-undo-mixed-workspace-");
		const storeRoot = await temporaryRoot("pi-undo-mixed-store-");
		const transactionRoot = await temporaryRoot("pi-undo-mixed-transaction-");
		const journal = new MutationJournal(join(transactionRoot, "mutations.jsonl"), "mixed-1");
		if (useNative && (await nativeRestore.createNativeFileBatch({
			workspaceRoot: workspace, journal, planDigest: "a".repeat(64), requiredCapability: "restore-files-v2",
		})) === undefined) return context.skip();
		await writeFile(workspace, "src/keep.txt", "keep\n");
		await writeFile(workspace, "src/change.txt", "target\n");
		await writeFile(workspace, "src/add.txt", "target\n");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "src/change.txt", "source\n");
		await writeFile(workspace, "src/remove.txt", "source\n");
		await rm(join(workspace, "src/add.txt"));
		const scope = ["src/add.txt", "src/change.txt", "src/remove.txt"];
		const current = await store.capture(await discovery.discover(workspace), scope);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const mock = useNative ? undefined : vi.spyOn(nativeRestore, "createNativeFileBatch").mockResolvedValue(undefined);
		try {
			await engine.prepareDurableRestore(current, target, scope);
			expect(await engine.canReuseDurableSource(current, target, scope)).toBe(useNative);
			const plan = await engine.plan(current, target, scope);
			const result = await engine.apply(plan, target, { opId: journal.operationId, mutationJournal: journal, deferDurability: true });
			expect(result.code).toBe("ok");
			expect(await hasDurablePack(journal)).toBe(useNative);
			for (const path of ["src/add.txt", "src/change.txt"]) expect(await readFile(join(workspace, path), "utf8")).toBe("target\n");
			await expect(lstat(join(workspace, "src/remove.txt"))).rejects.toMatchObject({ code: "ENOENT" });
			expect(await readFile(join(workspace, "src/keep.txt"), "utf8")).toBe("keep\n");
			if (useNative) {
				expect(await journal.load()).toEqual([]);
				expect(await recoverPackedMutations({ workspaceRoot: workspace, journal, planDigest: plan.planDigest, decision: "roll_forward" })).toEqual({ kind: "clean" });
			} else await journal.assertCleaned();
		} finally { mock?.mockRestore(); }
	});

	it.for([128, 129])("%i 个父目录的 native 计划边界", async (count, context) => {
		if (process.platform === "win32" || !await nativeRestoreAvailable()) return context.skip();
		const workspace = await temporaryRoot("pi-undo-parent-limit-");
		const storeRoot = await temporaryRoot("pi-undo-parent-limit-store-");
		const paths = Array.from({ length: count }, (_, index) => `d${index}/a.txt`);
		await Promise.all(paths.map((path) => writeFile(workspace, path, "target\n")));
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await Promise.all(paths.map((path) => writeFile(workspace, path, "source\n")));
		const current = await store.capture(await discovery.discover(workspace), paths);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine.prepareDurableRestore(current, target, paths);
		const supportsBatch = await probeNativeCapability(nativeExecutable()!, "restore-files-v3", storeRoot);
		expect(await engine.canReuseDurableSource(current, target, paths)).toBe(count === 128 || supportsBatch);
	});

	it("durable pack 准备报告分阶段计时与写入数量", async () => {
		const workspace = await temporaryRoot("pi-undo-pack-diagnostics-");
		const storeRoot = await temporaryRoot("pi-undo-pack-diagnostics-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		await writeFile(workspace, "a.txt", "target\n");
		const topology = await discovery.discover(workspace);
		const target = await store.capture(topology);
		await writeFile(workspace, "a.txt", "current\n");
		const current = await store.capture(topology, ["a.txt"]);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const onTiming = vi.fn<(phase: string, durationMs: number) => void>();
		const onDiagnostics = vi.fn();
		await engine.prepareDurableRestore(current, target, ["a.txt"], { onTiming, onDiagnostics });
		expect(onDiagnostics).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			entries: 1, fileVariants: 2, payloadBytes: 15, writeCalls: 1,
		}));
		expect(onTiming.mock.calls.map(([phase]) => phase)).toEqual([
			"plan.validate", "plan.complete", "plan.paths", "plan.diff",
			"prepare.plan", "prepare.blobs", "prepare.entries",
			"pack.validate", "pack.encode", "pack.write", "pack.sync", "pack.publish", "pack.checksum", "pack.resident",
			"prepare.pin", "prepare.index", "prepare.total",
		]);
		expect(onTiming.mock.calls.every(([, ms]) => Number.isFinite(ms) && ms >= 0)).toBe(true);
		// 诊断不改变计划与已发布 cache pack。
		const plan = await engine.plan(current, target, ["a.txt"]);
		expect(await hasDurablePack(new MutationJournal(
			join(storeRoot, "durable-cache", plan.planDigest, "mutations.jsonl"), `cache-${plan.planDigest}`,
		))).toBe(true);
	});

	it("预生成 cache pack 被改写时在 mutation 前回退 TypeScript", async () => {
		const workspace = await temporaryRoot("pi-undo-cache-tamper-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-tamper-store-");
		const transactionRoot = await temporaryRoot("pi-undo-cache-tamper-transaction-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "source\n");
		const current = await store.capture(await discovery.discover(workspace), ["a.txt"]);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine.prepareDurableRestore(current, target, ["a.txt"]);
		const plan = await engine.plan(current, target, ["a.txt"]);
		await import("node:fs/promises").then(({ writeFile }) => writeFile(
			join(storeRoot, "durable-cache", plan.planDigest, "durable-pack-v1.bin"),
			"tampered pack",
		));
		expect(await engine.canReuseDurableSource(current, target, ["a.txt"])).toBe(false);
		const journal = new MutationJournal(join(transactionRoot, "mutations.jsonl"), "cache-tamper-1");

		const result = await engine.apply(plan, target, {
			opId: journal.operationId,
			mutationJournal: journal,
			deferDurability: true,
		});
		expect(result.code).toBe("ok");
		expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("target\n");
		expect(await journal.assertCleaned()).toBeUndefined();
		expect(await hasDurablePack(journal)).toBe(false);
	});

	it("durable prepare 后的 undo plan 复用已读取的 scoped path map", async () => {
		const workspace = await temporaryRoot("pi-undo-prepared-plan-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-prepared-plan-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "source\n");
		const current = await store.capture(await discovery.discover(workspace), ["a.txt"]);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine.prepareDurableRestore(current, target, ["a.txt"]);
		const listTree = vi.spyOn(store, "listTree");

		const plan = await engine.plan(current, target, ["a.txt"]);

		expect(plan.deletePaths).toEqual([]);
		expect(plan.writePaths).toEqual(["a.txt"]);
		expect(listTree).not.toHaveBeenCalled();
	});

	it("direct safety-source reuse 核验叶子且不扫描整个 workspace", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		await writeFile(repository.root, "value.txt", "before\n");
		await writeFile(repository.root, "nested/item.txt", "before\n");
		const storeRoot = await temporaryRoot("pi-undo-manifest-source-store-");
		const discovery = new DriftInjectingDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(repository.root));
		await writeFile(repository.root, "value.txt", "after\n");
		await writeFile(repository.root, "nested/item.txt", "after\n");
		const current = await store.capture(await discovery.discover(repository.root));
		const engine = new RestoreEngine({ workspaceRoot: repository.root, store, discovery });
		const hashWorkspaceFiles = vi.spyOn(store, "hashWorkspaceFiles");
		discovery.reasons.length = 0;

		expect(await engine.canReuseManifestSource(current, target, ["value.txt", "nested/item.txt"])).toBe(true);
		expect(hashWorkspaceFiles).toHaveBeenCalledTimes(1);
		expect(hashWorkspaceFiles).toHaveBeenCalledWith(await realpath(repository.root), ["nested/item.txt", "value.txt"]);
		expect(discovery.reasons).toEqual([]);
		// Directory scopes and externally modified source files retain the scoped-capture fallback.
		expect(await engine.canReuseManifestSource(current, target, ["nested"])).toBe(false);
		await writeFile(repository.root, "value.txt", "external\n");
		expect(await engine.canReuseManifestSource(current, target, ["value.txt"])).toBe(false);
	});

	it("direct safety-source reuse 后的 plan 复用已验证 current path map", async () => {
		const workspace = await temporaryRoot("pi-undo-source-proof-plan-workspace-");
		await writeFile(workspace, "value.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-source-proof-plan-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "value.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace), ["value.txt"]);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const listTree = vi.spyOn(store, "listTree");

		expect(await engine.canReuseManifestSource(current, target, ["value.txt"])).toBe(true);
		listTree.mockClear();
		await engine.plan(current, target, ["value.txt"]);

		expect(listTree).toHaveBeenCalledTimes(1);
		expect(listTree.mock.calls[0]?.[0]).toBe(target.manifestId);
	});

	it("durable source reuse 省略重复拓扑扫描，但 restore-pre 仍拒绝拓扑漂移", async (context) => {
		if (!await nativeRestoreAvailable()) return context.skip();
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		await writeFile(outer.root, "LICENSE", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-reuse-topology-store-");
		const transactionRoot = await temporaryRoot("pi-undo-reuse-topology-journal-");
		const discovery = new DriftInjectingDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(outer.root));
		await writeFile(outer.root, "LICENSE", "current\n");
		const scope = ["LICENSE"];
		const current = await store.capture(await discovery.discover(outer.root), scope);
		const engine = new RestoreEngine({ workspaceRoot: outer.root, store, discovery });
		const plan = await engine.plan(current, target, scope);
		await engine.prepareDurableRestore(current, target, scope);
		await createNestedRepo(outer.root, "new-repository");
		discovery.reasons.length = 0;

		expect(await engine.canReuseDurableSource(current, target, scope)).toBe(true);
		expect(discovery.reasons).toEqual([]);

		const journal = new MutationJournal(join(transactionRoot, "mutations.jsonl"), "op-reuse-topology");
		const result = await engine.apply(plan, target, {
			opId: journal.operationId,
			mutationJournal: journal,
			deferDurability: true,
		});

		expect(result.code).toBe("restore_failed_safe");
		expect(discovery.reasons).toEqual(["restore-pre"]);
		expect(await readFile(join(outer.root, "LICENSE"), "utf8")).toBe("current\n");
	});

	it("git remote origin 变更导致 root identity 漂移后 restore 双向仍可用", async () => {
		const repository = await createGitRepo();
		temporaryRoots.push(repository.root);
		const storeRoot = await temporaryRoot("pi-undo-remote-identity-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		// target 在添加 remote 之前捕获：sourceIdentity = git:<commonGitDir>。
		const target = await store.capture(await discovery.discover(repository.root));
		await runGit(repository.root, ["remote", "add", "origin", "https://github.com/example/repo.git"]);
		await writeFile(repository.root, "LICENSE", "MIT\n");
		// current 在添加 remote 之后捕获：sourceIdentity = remote URL，topology fingerprint 漂移。
		const current = await store.capture(await discovery.discover(repository.root), ["LICENSE"]);
		const engine = new RestoreEngine({ workspaceRoot: repository.root, store, discovery });

		const transactionRoot = await temporaryRoot("pi-undo-remote-identity-apply-");
		const forwardJournal = new MutationJournal(
			join(transactionRoot, "mutations-forward.jsonl"),
			"remote-identity-forward",
		);
		const forward = await engine.apply(await engine.plan(current, target, ["LICENSE"]), target, {
			opId: forwardJournal.operationId,
			mutationJournal: forwardJournal,
			deferDurability: true,
		});
		expect(forward.code).toBe("ok");
		await expect(access(join(repository.root, "LICENSE"))).rejects.toThrow();

		// 补偿方向：current 为旧 identity manifest，实际拓扑为新 identity。
		const reverseJournal = new MutationJournal(
			join(transactionRoot, "mutations-reverse.jsonl"),
			"remote-identity-reverse",
		);
		const reverse = await engine.apply(await engine.plan(target, current, ["LICENSE"]), current, {
			opId: reverseJournal.operationId,
			mutationJournal: reverseJournal,
			deferDurability: true,
		});
		expect(reverse.code).toBe("ok");
		expect(await readFile(join(repository.root, "LICENSE"), "utf8")).toBe("MIT\n");
	});

	it.for(["", "2026-01-02T03-04-05-000Z_00000000-0000-7000-8000-000000000001/forks"])("全局缓存回收核验索引和包，不动其他固定引用、未知文件和正式快照 %s", async child => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-collect-workspace-");
		const sessions = join(await temporaryRoot("pi-undo-cache-collect-"), "sessions");
		const storeRoot = join(sessions, "--project--", child, ".pi-undo");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		await writeFile(workspace, "a.txt", "旧");
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "新");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine.prepareDurableRestore(current, target, ["a.txt"]);
		await store.pin(target.manifestId, "其他操作");
		const cache = join(storeRoot, "durable-cache");
		const index = join(cache, "index.json");
		const [{ planDigest }] = JSON.parse(await readFile(index, "utf8")).entries;
		const path = join(cache, planDigest, "durable-pack-v1.bin");
		const content = await readFile(path);
		const extra = join(cache, planDigest, "其他文件");
		await writeRawFile(extra, "保留");
		const trim = (execute: boolean) => maintainSessions("cache-all", sessions, execute, () => true);
		const before = await measureStorage(storeRoot);
		expect(await trim(false)).toContain("可回收预制恢复包 1 个");
		expect(await measureStorage(storeRoot)).toEqual(before);
		const verify = vi.spyOn(SnapshotStore.prototype, "assertComplete").mockRejectedValueOnce(new Error("快照对象缺失"));
		try {
			expect(await trim(true)).toContain("已检查 0/1");
			expect(await readFile(path)).toEqual(content);
		} finally { verify.mockRestore(); }
		await writeRawFile(path, "损坏");
		expect(await trim(true)).toContain("已检查 0/1");
		expect(await readFile(path, "utf8")).toBe("损坏");
		await writeRawFile(path, content);
		expect(await trim(true)).toContain("已回收预制恢复包 1 个");
		expect(await trim(true)).toContain("已回收预制恢复包 0 个");
		expect(JSON.parse(await readFile(index, "utf8")).entries).toEqual([]);
		expect(await readFile(extra, "utf8")).toBe("保留");
		await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
		const stores = join(storeRoot, "stores");
		const pins = join(stores, (await readdir(stores))[0]!, "pins");
		expect(await readdir(pins)).toEqual([target.manifestId + ".json"]);
		expect(JSON.parse(await readFile(join(pins, target.manifestId + ".json"), "utf8")).reasons).toEqual(["其他操作"]);
		for (const m of [target, current]) await store.assertComplete(m.manifestId);
		const fresh = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const journal = new MutationJournal(join(await temporaryRoot("pi-undo-cache-fallback-"), "mutations.jsonl"), "cold-1");
		const result = await fresh.apply(await fresh.plan(current, target, ["a.txt"]), target, {
			opId: journal.operationId, mutationJournal: journal,
		});
		expect(result.code).toBe("ok");
		expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("旧");
	});

	it("预制缓存按两端总量限额，超过单包预算不预热，超过磁盘预算淘汰较旧的包", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-limit-workspace-");
		const storeRoot = await temporaryRoot("pi-undo-cache-limit-");
		const discovery = new RootDiscovery(), store = new SnapshotStore({ storeRoot, discovery });
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const paths = ["a", "b", "c", "d", "e"];
		const text = "a".repeat(4 * 1024 * 1024);
		for (const path of paths) await writeFile(workspace, path, text);
		const target = await store.capture(await discovery.discover(workspace));
		for (const path of paths) await writeFile(workspace, path, "b" + text.slice(1));
		const current = await store.capture(await discovery.discover(workspace));
		const cache = join(storeRoot, "durable-cache");
		await engine.prepareDurableRestore(current, target, paths);
		await expect(lstat(join(cache, "index.json"))).rejects.toMatchObject({ code: "ENOENT" });
		for (const path of paths) await engine.prepareDurableRestore(current, target, [path]);
		const index = JSON.parse(await readFile(join(cache, "index.json"), "utf8"));
		expect(index.entries.map((item: { scopePaths: string[] }) => item.scopePaths)).toEqual([["c"], ["d"], ["e"]]);
		expect((await measureStorage(cache)).total).toBeLessThan(32 * 1024 * 1024);
	});

	it("新 RestoreEngine 可通过持久化索引复用同一 store 的 durable pack", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-index-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "source\n");
		const current = await store.capture(await discovery.discover(workspace), ["a.txt"]);
		const engine1 = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine1.prepareDurableRestore(current, target, ["a.txt"]);

		const engine2 = new RestoreEngine({
			workspaceRoot: workspace,
			store: new SnapshotStore({ storeRoot, discovery }),
			discovery,
		});
		const reused = await engine2.canReuseDurableSource(current, target, ["a.txt"]);
		const index = JSON.parse(await readFile(join(storeRoot, "durable-cache", "index.json"), "utf8")) as {
			readonly schemaVersion: number;
			readonly entries: readonly { readonly planDigest: string }[];
		};
		expect(index.schemaVersion).toBe(1);
		expect(index.entries).toHaveLength(1);
		expect(reused).toBe(true);

		const transactionRoot = await temporaryRoot("pi-undo-cache-index-apply-");
		const journal = new MutationJournal(join(transactionRoot, "mutations.jsonl"), "indexed-apply-1");
		const result = await engine2.apply(await engine2.plan(current, target, ["a.txt"]), target, {
			opId: journal.operationId,
			mutationJournal: journal,
			deferDurability: true,
		});
		expect(result.code).toBe("ok");
		expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("target\n");
		expect(await hasDurablePack(journal)).toBe(true);
	});

	it("持久化索引的 source 复用不跳过正式 plan 的对象完整性校验", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-index-completeness-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-completeness-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "source\n");
		const current = await store.capture(await discovery.discover(workspace), ["a.txt"]);
		const engine1 = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine1.prepareDurableRestore(current, target, ["a.txt"]);

		const incompleteStore = new ToggleIncompleteSnapshotStore({ storeRoot, discovery });
		incompleteStore.failCompleteness = true;
		const engine2 = new RestoreEngine({ workspaceRoot: workspace, store: incompleteStore, discovery });
		expect(await engine2.canReuseDurableSource(current, target, ["a.txt"])).toBe(true);
		await expect(engine2.plan(current, target, ["a.txt"]))
			.rejects.toMatchObject({ code: "object_missing" });
	});

	it("索引损坏或 pack 被篡改时跨会话复用失败并回退", async () => {
		const workspace = await temporaryRoot("pi-undo-cache-index-fail-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-fail-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "source\n");
		const current = await store.capture(await discovery.discover(workspace), ["a.txt"]);
		const engine1 = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine1.prepareDurableRestore(current, target, ["a.txt"]);
		const plan = await engine1.plan(current, target, ["a.txt"]);

		await writeRawFile(join(storeRoot, "durable-cache", "index.json"), "{invalid");
		const brokenIndex = new RestoreEngine({
			workspaceRoot: workspace,
			store: new SnapshotStore({ storeRoot, discovery }),
			discovery,
		});
		expect(await brokenIndex.canReuseDurableSource(current, target, ["a.txt"])).toBe(false);

		const engineRewrite = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engineRewrite.prepareDurableRestore(current, target, ["a.txt"]);
		await writeRawFile(join(storeRoot, "durable-cache", plan.planDigest, "durable-pack-v1.bin"), "tampered pack");
		const tampered = new RestoreEngine({
			workspaceRoot: workspace,
			store: new SnapshotStore({ storeRoot, discovery }),
			discovery,
		});
		expect(await tampered.canReuseDurableSource(current, target, ["a.txt"])).toBe(false);
	});

	it("索引写入失败不影响本进程已准备的 durable pack", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-index-write-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-write-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "source\n");
		const current = await store.capture(await discovery.discover(workspace), ["a.txt"]);
		const originalWrite = atomicFs.writeJsonAtomic;
		const spy = vi.spyOn(atomicFs, "writeJsonAtomic").mockImplementation(async (file, value) => {
			if (String(file).endsWith("index.json")) throw new Error("注入 durable cache index 写入失败");
			return originalWrite(file, value);
		});
		try {
			const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
			await expect(engine.prepareDurableRestore(current, target, ["a.txt"])).resolves.toBeUndefined();
			expect(await engine.canReuseDurableSource(current, target, ["a.txt"])).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});

	it("并发 prepareDurableRestore 不会互相覆盖持久化索引", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-index-concurrent-workspace-");
		await writeFile(workspace, "a.txt", "a-target\n");
		await writeFile(workspace, "b.txt", "b-target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-concurrent-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "a-source\n");
		await writeFile(workspace, "b.txt", "b-source\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await Promise.all([
			engine.prepareDurableRestore(current, target, ["a.txt"]),
			engine.prepareDurableRestore(current, target, ["b.txt"]),
		]);

		const engine2 = new RestoreEngine({
			workspaceRoot: workspace,
			store: new SnapshotStore({ storeRoot, discovery }),
			discovery,
		});
		expect(await engine2.canReuseDurableSource(current, target, ["a.txt"])).toBe(true);
		expect(await engine2.canReuseDurableSource(current, target, ["b.txt"])).toBe(true);
	});

	it("两个 RestoreEngine 并发更新索引时不丢失 entries", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-index-engines-workspace-");
		await writeFile(workspace, "a.txt", "a-target\n");
		await writeFile(workspace, "b.txt", "b-target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-engines-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "a-source\n");
		await writeFile(workspace, "b.txt", "b-source\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engineA = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const engineB = new RestoreEngine({
			workspaceRoot: workspace,
			store: new SnapshotStore({ storeRoot, discovery }),
			discovery,
		});
		await Promise.all([
			engineA.prepareDurableRestore(current, target, ["a.txt"]),
			engineB.prepareDurableRestore(current, target, ["b.txt"]),
		]);

		const index = JSON.parse(await readFile(join(storeRoot, "durable-cache", "index.json"), "utf8")) as {
			readonly entries: readonly { readonly planDigest: string }[];
		};
		expect(index.entries).toHaveLength(2);
		const engine3 = new RestoreEngine({
			workspaceRoot: workspace,
			store: new SnapshotStore({ storeRoot, discovery }),
			discovery,
		});
		expect(await engine3.canReuseDurableSource(current, target, ["a.txt"])).toBe(true);
		expect(await engine3.canReuseDurableSource(current, target, ["b.txt"])).toBe(true);
	});

	it("索引读取会等待同一 engine 的持久化更新完成，避免覆盖新 entry", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-index-queue-workspace-");
		await writeFile(workspace, "a.txt", "a-target\n");
		await writeFile(workspace, "b.txt", "b-target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-queue-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "a-source\n");
		await writeFile(workspace, "b.txt", "b-source\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			durablePackCacheMaxBytes: 1,
		});
		await engine.prepareDurableRestore(current, target, ["a.txt"]);

		const internals = engine as unknown as {
			evictPersistedDurablePacks(keepPlanDigest: string): Promise<void>;
			readDurableIndexFromDisk(): Promise<unknown>;
		};
		const originalEvict = internals.evictPersistedDurablePacks.bind(engine);
		let allowEviction!: () => void;
		const evictionBlocked = new Promise<void>((resolve) => { allowEviction = resolve; });
		let evictionReached!: () => void;
		const evictionStarted = new Promise<void>((resolve) => { evictionReached = resolve; });
		internals.evictPersistedDurablePacks = async (keepPlanDigest) => {
			evictionReached();
			await evictionBlocked;
			return originalEvict(keepPlanDigest);
		};
		const secondPrepare = engine.prepareDurableRestore(current, target, ["b.txt"]);
		await evictionStarted;

		const originalRead = internals.readDurableIndexFromDisk.bind(engine);
		let indexReadStarted!: () => void;
		const indexRead = new Promise<void>((resolve) => { indexReadStarted = resolve; });
		internals.readDurableIndexFromDisk = async () => {
			indexReadStarted();
			return originalRead();
		};
		const reuse = engine.canReuseDurableSource(current, target, ["a.txt"]);
		const readWhilePersisting = await Promise.race([
			indexRead.then(() => true),
			new Promise<false>((resolve) => setTimeout(() => resolve(false), 50)),
		]);
		expect(readWhilePersisting).toBe(false);

		allowEviction();
		expect(await reuse).toBe(true);
		await secondPrepare;
		const index = JSON.parse(await readFile(join(storeRoot, "durable-cache", "index.json"), "utf8")) as {
			readonly entries: readonly { readonly planDigest: string }[];
		};
		expect(index.entries).toHaveLength(2);
	});

	it("队列中的旧索引读取不会在后续写入后回退内存索引", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-index-order-workspace-");
		await writeFile(workspace, "a.txt", "a-target\n");
		await writeFile(workspace, "b.txt", "b-target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-order-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "a-source\n");
		await writeFile(workspace, "b.txt", "b-source\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			durablePackCacheMaxBytes: 1,
		});
		await engine.prepareDurableRestore(current, target, ["a.txt"]);

		const internals = engine as unknown as {
			evictPersistedDurablePacks(keepPlanDigest: string): Promise<void>;
			readDurableIndexFromDisk(): Promise<unknown>;
		};
		const originalRead = internals.readDurableIndexFromDisk.bind(engine);
		let allowRead!: () => void;
		const readBlocked = new Promise<void>((resolve) => { allowRead = resolve; });
		let readReached!: () => void;
		const readStarted = new Promise<void>((resolve) => { readReached = resolve; });
		let blockNextRead = true;
		internals.readDurableIndexFromDisk = async () => {
			const result = await originalRead();
			if (!blockNextRead) return result;
			blockNextRead = false;
			readReached();
			await readBlocked;
			return result;
		};
		const originalEvict = internals.evictPersistedDurablePacks.bind(engine);
		let allowEviction!: () => void;
		const evictionBlocked = new Promise<void>((resolve) => { allowEviction = resolve; });
		let evictionReached!: () => void;
		const evictionStarted = new Promise<void>((resolve) => { evictionReached = resolve; });
		internals.evictPersistedDurablePacks = async (keepPlanDigest) => {
			evictionReached();
			await evictionBlocked;
			return originalEvict(keepPlanDigest);
		};

		const reuse = engine.canReuseDurableSource(current, target, ["a.txt"]);
		await readStarted;
		const secondPrepare = engine.prepareDurableRestore(current, target, ["b.txt"]);
		allowRead();
		await evictionStarted;
		await Promise.resolve();
		allowEviction();
		expect(await reuse).toBe(true);
		await secondPrepare;

		const index = JSON.parse(await readFile(join(storeRoot, "durable-cache", "index.json"), "utf8")) as {
			readonly entries: readonly { readonly planDigest: string }[];
		};
		expect(index.entries).toHaveLength(2);
	});

	it("durable pack 超过内存预算时按需重新加载且保留持久化索引", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-budget-workspace-");
		await writeFile(workspace, "a.txt", "a-target\n");
		await writeFile(workspace, "b.txt", "b-target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-budget-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "a-source\n");
		await writeFile(workspace, "b.txt", "b-source\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			durablePackCacheMaxBytes: 1,
		});
		await engine.prepareDurableRestore(current, target, ["a.txt"]);
		await engine.prepareDurableRestore(current, target, ["b.txt"]);

		const index = JSON.parse(await readFile(join(storeRoot, "durable-cache", "index.json"), "utf8")) as {
			readonly entries: readonly { readonly planDigest: string }[];
		};
		expect(index.entries).toHaveLength(2);
		expect(await engine.canReuseDurableSource(current, target, ["a.txt"])).toBe(true);
		expect(await engine.canReuseDurableSource(current, target, ["b.txt"])).toBe(true);

		const nextEngine = new RestoreEngine({
			workspaceRoot: workspace,
			store: new SnapshotStore({ storeRoot, discovery }),
			discovery,
			durablePackCacheMaxBytes: 1,
		});
		expect(await nextEngine.canReuseDurableSource(current, target, ["a.txt"])).toBe(true);
		expect(await nextEngine.canReuseDurableSource(current, target, ["b.txt"])).toBe(true);
	});

	it("索引临时不可用时不覆盖磁盘旧 entries，且不影响当前内存复用", async () => {
		if (!await nativeRestoreAvailable()) return;
		const workspace = await temporaryRoot("pi-undo-cache-index-read-workspace-");
		await writeFile(workspace, "a.txt", "a-target\n");
		await writeFile(workspace, "b.txt", "b-target\n");
		const storeRoot = await temporaryRoot("pi-undo-cache-index-read-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "a-source\n");
		await writeFile(workspace, "b.txt", "b-source\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		await engine.prepareDurableRestore(current, target, ["a.txt"]);
		const before = await readFile(join(storeRoot, "durable-cache", "index.json"), "utf8");

		const originalDirectory = store.durableCacheDirectory.bind(store);
		let calls = 0;
		(store as unknown as { durableCacheDirectory(): Promise<string> }).durableCacheDirectory = async () => {
			calls += 1;
			if (calls === 3) throw new Error("注入 durable cache index 读取失败");
			return originalDirectory();
		};
		try {
			await expect(engine.prepareDurableRestore(current, target, ["b.txt"])).resolves.toBeUndefined();
			expect(await engine.canReuseDurableSource(current, target, ["a.txt"])).toBe(true);
			expect(await engine.canReuseDurableSource(current, target, ["b.txt"])).toBe(true);
			expect(await readFile(join(storeRoot, "durable-cache", "index.json"), "utf8")).toBe(before);
		} finally {
			(store as unknown as { durableCacheDirectory(): Promise<string> }).durableCacheDirectory = originalDirectory;
		}

		const engine2 = new RestoreEngine({
			workspaceRoot: workspace,
			store: new SnapshotStore({ storeRoot, discovery }),
			discovery,
		});
		expect(await engine2.canReuseDurableSource(current, target, ["a.txt"])).toBe(true);
	});

	it("target ignored-present proof 保留 current-only 叶子但不豁免真实删除", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, ".gitignore", "cache/volatile.txt\n");
		await writeFile(workspace, "cache/volatile.txt", "target-ignored\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, ".gitignore", "");
		await writeFile(workspace, "cache/volatile.txt", "preserve-current\n");
		await writeFile(workspace, "removed.txt", "remove-current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		const plan = await engine.plan(current, target);

		expect(plan.deletePaths).not.toContain("cache/volatile.txt");
		expect(plan.deletePaths).not.toContain("cache");
		expect(plan.deletePaths).toContain("removed.txt");
		expect((await engine.apply(plan, target)).code).toBe("ok");
		expect(await readFile(join(workspace, "cache/volatile.txt"), "utf8")).toBe("preserve-current\n");
		await expect(access(join(workspace, "removed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("ignored 前缀判定在排序相邻的兄弟路径边界上保持精确", async () => {
		// `-`(0x2d) < `.`(0x2e) < `/`(0x2f)，因此 cache-x/、cache.txt 与 cache/ 在排序中紧邻，
		// 可暴露前缀判定的边界错误：既不能因相邻兄弟而误判保护，也不能漏掉真实 ignored 子路径。
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, ".gitignore", "cache/volatile.txt\ndataz/keep.txt\n");
		await writeFile(workspace, "cache/volatile.txt", "target-ignored\n");
		await writeFile(workspace, "dataz/keep.txt", "neighbor-ignored\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, ".gitignore", "");
		await writeFile(workspace, "cache/volatile.txt", "preserve-current\n");
		// 排序上紧邻 `cache/` 的兄弟叶子，均无 ignored 证明，必须照常删除。
		await writeFile(workspace, "cache-x/leaf.txt", "remove-sibling-dir\n");
		await writeFile(workspace, "cache.txt", "remove-sibling-file\n");
		// `data/` 自身无 ignored 证明，但 `dataz/keep.txt` 以 `data` 为严格前缀且排序在
		// `data/` 之后。若前缀判定错用 `startsWith(path)` 而非 `startsWith(path + "/")`，
		// 就会把 `dataz/keep.txt` 当成 `data/` 的证明而错误保留它。
		await writeFile(workspace, "data/leaf.txt", "remove-prefix-neighbor\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		const plan = await engine.plan(current, target);

		expect(plan.deletePaths).not.toContain("cache");
		expect(plan.deletePaths).not.toContain("cache/volatile.txt");
		expect(plan.deletePaths).not.toContain("dataz");
		expect(plan.deletePaths).not.toContain("dataz/keep.txt");
		expect(plan.deletePaths).toContain("cache-x/leaf.txt");
		expect(plan.deletePaths).toContain("cache.txt");
		expect(plan.deletePaths).toContain("data/leaf.txt");
		expect(plan.deletePaths).toContain("data");
		expect((await engine.apply(plan, target)).code).toBe("ok");
		expect(await readFile(join(workspace, "cache/volatile.txt"), "utf8")).toBe("preserve-current\n");
		expect(await readFile(join(workspace, "dataz/keep.txt"), "utf8")).toBe("neighbor-ignored\n");
		await expect(access(join(workspace, "cache.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(access(join(workspace, "cache-x/leaf.txt"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		await expect(access(join(workspace, "data"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("相同 partial coverage 下 ownership 迁移仍以全局缺失为准", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const scopedPath = "packages/child/managed.txt";
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root), [scopedPath]);

		const child = await createNestedRepo(outer.root, "packages/child");
		await writeFile(child.root, "managed.txt", "remove-me\n");
		const current = await store.capture(await discovery.discover(outer.root), [scopedPath]);
		const engine = new RestoreEngine({ workspaceRoot: outer.root, store, discovery });

		const plan = await engine.plan(current, target);

		expect(current.coverage).toBe(target.coverage);
		expect(plan.boundaryRoots).toEqual([".", "packages/child"]);
		expect(plan.deletePaths).toContain(scopedPath);
		const result = await engine.apply(plan, target);
		expect(result.code).toBe("ok");
		expect(result.totalPaths).toBeGreaterThan(0);
		expect(result.verifiedPaths).toBe(result.totalPaths);
		await expect(access(join(outer.root, scopedPath))).rejects.toMatchObject({ code: "ENOENT" });
		expect((await lstat(join(child.root, ".git"))).isDirectory()).toBe(true);
		expect(await readFile(join(child.root, "README.md"), "utf8")).toBe("fixture\n");
	});

	it("plan 后 unchanged managed path 漂移时不执行任何 mutation", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "changed.txt", "target\n");
		await writeFile(workspace, "unchanged.txt", "stable\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "changed.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target);
		await writeFile(workspace, "unchanged.txt", "external-drift\n");

		const result = await engine.apply(plan, target);

		expect(result.code).toBe("restore_failed_safe");
		expect(await readFile(join(workspace, "changed.txt"), "utf8")).toBe("current\n");
		expect(await readFile(join(workspace, "unchanged.txt"), "utf8")).toBe("external-drift\n");
	});

	it("complete coverage 在 mutation 前拒绝 manifest 并集外新增可见路径", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "changed.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "changed.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		let mutations = 0;
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: () => {
				mutations += 1;
			},
		});
		const plan = await engine.plan(current, target);
		await writeFile(workspace, "intruder.txt", "outside-union\n");

		const result = await engine.apply(plan, target);

		expect(result.code).toBe("restore_failed_safe");
		expect(mutations).toBe(0);
		expect(await readFile(join(workspace, "changed.txt"), "utf8")).toBe("current\n");
		expect(await readFile(join(workspace, "intruder.txt"), "utf8")).toBe("outside-union\n");
	});

	it("complete coverage 在 apply 后发现并集外新增路径并 rollback", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "changed.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "changed.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		let rollbackObserved = false;
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply" && mutation.ordinal === 1) {
					await writeFile(workspace, "intruder.txt", "outside-union\n");
				}
				if (mutation.phase === "rollback" && mutation.ordinal === 1) {
					rollbackObserved = true;
					await rm(join(workspace, "intruder.txt"));
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("restore_failed_safe");
		expect(rollbackObserved).toBe(true);
		expect(await readFile(join(workspace, "changed.txt"), "utf8")).toBe("current\n");
		await expect(access(join(workspace, "intruder.txt"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("complete rollback 无法证明 current 集合时不返回 safe", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "changed.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "changed.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply" && mutation.ordinal === 1) {
					await writeFile(workspace, "intruder.txt", "outside-union\n");
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(["partial_restore", "recovery_required"]).toContain(result.code);
		expect(result.code).not.toBe("restore_failed_safe");
		expect(await readFile(join(workspace, "changed.txt"), "utf8")).toBe("current\n");
		expect(await readFile(join(workspace, "intruder.txt"), "utf8")).toBe("outside-union\n");
	});

	it("target-only nested root 显式创建 boundary 骨架但不重建 Git metadata", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createNestedRepo(outer.root, "packages/child");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root));
		await rm(child.root, { recursive: true });
		const current = await store.capture(await discovery.discover(outer.root));
		const metadataBefore = await readGitMetadata(outer.root);
		const engine = new RestoreEngine({ workspaceRoot: outer.root, store, discovery });

		const plan = await engine.plan(current, target);

		expect(plan.writePaths).toEqual(expect.arrayContaining([
			"packages",
			"packages/child",
			"packages/child/README.md",
		]));
		expect(plan.writePaths.indexOf("packages")).toBeLessThan(plan.writePaths.indexOf("packages/child"));
		expect(plan.writePaths.indexOf("packages/child")).toBeLessThan(
			plan.writePaths.indexOf("packages/child/README.md"),
		);
		expect((await engine.apply(plan, target)).code).toBe("ok");
		expect(await readFile(join(child.root, "README.md"), "utf8")).toBe("fixture\n");
		await expect(access(join(child.root, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
		expect((await discovery.discover(outer.root)).roots.map((root) => root.relativeRoot)).toEqual(["."]);
		expect(await readGitMetadata(outer.root)).toEqual(metadataBefore);
	});

	it("第 k 个 apply mutation 失败时自动 rollback 到 current manifest", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "a.txt", "target-a\n");
		await writeFile(workspace, "b.txt", "target-b\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current-a\n");
		await writeFile(workspace, "b.txt", "current-b\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: (mutation) => {
				if (mutation.phase === "apply" && mutation.ordinal === 2) {
					throw new Error("注入 apply mutation 失败");
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("restore_failed_safe");
		expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("current-a\n");
		expect(await readFile(join(workspace, "b.txt"), "utf8")).toBe("current-b\n");
	});

	it("显式 journal 在第二个叶子失败后用新 ordinal rollback 并全部清理", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "a.txt", "target-a\n");
		await writeFile(workspace, "b.txt", "target-b\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current-a\n");
		await writeFile(workspace, "b.txt", "current-b\n");
		const current = await store.capture(await discovery.discover(workspace));
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-explicit-rollback");
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: (mutation) => {
				if (mutation.phase === "apply" && mutation.path === "b.txt") throw new Error("注入第二叶子失败");
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target, {
			opId: "op-explicit-rollback",
			mutationJournal: journal,
		});

		expect(result.code).toBe("restore_failed_safe");
		expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("current-a\n");
		expect(await readFile(join(workspace, "b.txt"), "utf8")).toBe("current-b\n");
		expect(await journal.load()).toMatchObject([
			{ ordinal: 1, path: "a.txt", state: "CLEANED" },
			{ ordinal: 2, path: "b.txt", state: "CLEANED" },
			{ ordinal: 3, path: "a.txt", state: "CLEANED" },
			{ ordinal: 4, path: "b.txt", state: "CLEANED" },
		]);
		expect(await journal.activeArtifacts()).toEqual(new Set());
	});

	it("rollback pending 无法终结时即使 current 可验证也返回 recovery_required", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "a.txt", "target-a\n");
		await symlink("a.txt", join(workspace, "b.txt"));
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current-a\n");
		await rm(join(workspace, "b.txt"));
		await writeFile(workspace, "b.txt", "current-b\n");
		const current = await store.capture(await discovery.discover(workspace));
		const journal = new FailingSecondRollbackCleanJournal(
			join(storeRoot, "mutations.jsonl"),
			"op-pending-clean-failure",
		);
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: (mutation) => {
				if (
					(mutation.phase === "apply" && mutation.kind === "symlink" && mutation.path === "b.txt") ||
					(mutation.phase === "rollback" && mutation.path === "a.txt")
				) {
					throw new Error("注入 mutation 失败");
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target, {
			opId: "op-pending-clean-failure",
			mutationJournal: journal,
		});

		expect(result.code).toBe("recovery_required");
		await expect(access(join(workspace, "a.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(access(join(workspace, "b.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		const active = await journal.activeArtifacts();
		expect(active.size).toBeGreaterThan(0);
		const preserved = (await Promise.all([...active].map((artifact) =>
			readFile(join(workspace, artifact), "utf8").catch(() => null)
		))).filter((content): content is string => content !== null);
		expect(preserved).toContain("target-a\n");
		expect(preserved).toContain("current-a\n");
		const currentB = (await store.listTree(current.manifestId, "."))
			.find((entry) => entry.relativePath === "b.txt");
		expect(currentB?.blobId).not.toBeNull();
		expect(Buffer.from(await store.readBlob(current.manifestId, ".", currentB!.blobId!, "b.txt")).toString())
			.toBe("current-b\n");
	});

	it("相同 plan 重复兼容 apply 使用不同 journal 身份", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target);
		const journals = new Set<MutationJournal>();
		const originalBeginMany = MutationJournal.prototype.beginMany;
		const beginMany = vi.spyOn(MutationJournal.prototype, "beginMany").mockImplementation(function (
			this: MutationJournal,
			intents,
		) {
			journals.add(this);
			return originalBeginMany.call(this, intents);
		});

		expect((await engine.apply(plan, target)).code).toBe("ok");
		await writeFile(workspace, "a.txt", "current\n");
		expect((await engine.apply(plan, target)).code).toBe("ok");
		beginMany.mockRestore();

		expect(journals.size).toBe(2);
		expect(new Set([...journals].map((journal) => journal.operationId)).size).toBe(2);
		expect(new Set([...journals].map((journal) => journal.storagePath)).size).toBe(2);
		await Promise.all([...journals].map(async (journal) => {
			const directory = dirname(journal.storagePath);
			expect(directory.startsWith(join(tmpdir(), "pi-undo-restore-compat-"))).toBe(true);
			await rm(directory, { recursive: true, force: true });
		}));
	});

	it("apply options 的 opId 必须与 mutation journal identity 一致", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const current = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "new/file.txt", "target\n");
		const target = await store.capture(await discovery.discover(workspace));
		await rm(join(workspace, "new"), { recursive: true });
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "journal-operation");
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		await expect(engine.apply(await engine.plan(current, target), target, {
			opId: "different-operation",
			mutationJournal: journal,
		})).rejects.toThrow("opId");

		await expect(lstat(join(workspace, "new"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await journal.load()).toEqual([]);
	});

	it("rollback 再失败时返回 partial/recovery 并保留 recovery pin", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "a.txt", "target-a\n");
		await symlink("a.txt", join(workspace, "b.txt"));
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current-a\n");
		await rm(join(workspace, "b.txt"));
		await writeFile(workspace, "b.txt", "current-b\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: (mutation) => {
				if (
					(mutation.phase === "apply" && mutation.kind === "symlink" && mutation.path === "b.txt") ||
					(mutation.phase === "rollback" && mutation.ordinal === 1)
				) {
					throw new Error("注入双重 mutation 失败");
				}
			},
		});
		const plan = await engine.plan(current, target);

		const result = await engine.apply(plan, target);

		expect(["partial_restore", "recovery_required"]).toContain(result.code);
		expect(result.code).not.toBe("restore_failed_safe");
		const pinFiles = (await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"));
		expect(pinFiles).toHaveLength(2);
		for (const pinFile of pinFiles) {
			expect(JSON.parse(await readFile(join(storeRoot, pinFile), "utf8"))).toEqual(
				expect.objectContaining({ reasons: [`restore:${plan.planDigest}`] }),
			);
		}

		await writeFile(workspace, "b.txt", "external-drift\n");
		const retry = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		expect((await retry.apply(plan, target)).code).toBe("restore_failed_safe");
		const pinsAfterRetry = (await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"));
		expect(pinsAfterRetry).toHaveLength(2);
		for (const pinFile of pinsAfterRetry) {
			expect(JSON.parse(await readFile(join(storeRoot, pinFile), "utf8"))).toEqual(
				expect.objectContaining({ reasons: [`restore:${plan.planDigest}`] }),
			);
		}

		await writeFile(workspace, "b.txt", "current-b\n");
		expect((await retry.apply(plan, target)).code).toBe("ok");
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toEqual([]);
	});

	it("已验证 ok 后 unpin 失败只泄漏 pin 而不改写结果", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new FailingUnpinSnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("ok");
		expect(await readFile(join(workspace, "file.txt"), "utf8")).toBe("target\n");
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toHaveLength(2);
	});

	it("plan 后出现 union 外 topology drift 时在 mutation 前 fail-safe", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		await writeFile(outer.root, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root));
		await writeFile(outer.root, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(outer.root));
		const engine = new RestoreEngine({ workspaceRoot: outer.root, store, discovery });
		const plan = await engine.plan(current, target);
		const driftRoot = await createNestedRepo(outer.root, "drift-root");

		const result = await engine.apply(plan, target);

		expect(result.code).toBe("restore_failed_safe");
		expect(await readFile(join(outer.root, "file.txt"), "utf8")).toBe("current\n");
		expect((await lstat(join(driftRoot.root, ".git"))).isDirectory()).toBe(true);
		expect((await discovery.discover(outer.root)).roots.map((root) => root.relativeRoot)).toEqual([
			".",
			"drift-root",
		]);
	});

	it("复用恢复前验证窗口时窗口内 topology 漂移仍在 mutation 前 fail-safe", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		await writeFile(outer.root, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new DriftInjectingDiscovery();
		const store = new SnapshotStore({ storeRoot, discovery });
		const target = await store.capture(await discovery.discover(outer.root));
		await writeFile(outer.root, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(outer.root));
		let mutations = 0;
		const engine = new RestoreEngine({
			workspaceRoot: outer.root,
			store,
			discovery,
			beforeMutation: () => {
				mutations += 1;
			},
		});
		const plan = await engine.plan(current, target);
		discovery.reasons.length = 0;
		// 漂移发生在恢复前的 discovery 之后：入口校验被复用，必须由枚举结束后的复核发现。
		discovery.armDrift(async () => {
			await createNestedRepo(outer.root, "window-drift");
		});
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-window-drift");

		const result = await engine.apply(plan, target, {
			opId: journal.operationId,
			mutationJournal: journal,
		});

		expect(result.code).toBe("restore_failed_safe");
		expect(mutations).toBe(0);
		expect(discovery.reasons).toEqual(["restore-pre", "visible-paths-post"]);
		expect(await readFile(join(outer.root, "file.txt"), "utf8")).toBe("current\n");
		expect((await new RootDiscovery().discover(outer.root)).roots.map((root) => root.relativeRoot)).toEqual([
			".",
			"window-drift",
		]);
	});

	it("plan 后对象闭包损坏时零 mutation fail-safe 并释放 pin", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new ToggleIncompleteSnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target);
		store.failCompleteness = true;

		const result = await engine.apply(plan, target);

		expect(result.code).toBe("restore_failed_safe");
		expect(await readFile(join(workspace, "file.txt"), "utf8")).toBe("current\n");
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toEqual([]);
	});

	it("expected plan 重算遇到非对象缺失错误时抛出并清理 attempt pin", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new ToggleListTreeFailureSnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target);
		store.failListTree = true;

		await expect(engine.apply(plan, target)).rejects.toThrow("listTree 契约错误");
		expect(await readFile(join(workspace, "file.txt"), "utf8")).toBe("current\n");
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toEqual([]);
	});

	it.each([".git", ".GIT/config"])("损坏 tree 含 Git metadata 路径 %s 时在 plan 阶段 fail-closed", async (gitPath) => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new GitMetadataTreeSnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		store.gitMetadataPath = gitPath;
		store.injectGitMetadata = true;

		await expect(engine.plan(current, target)).rejects.toThrow("Git metadata");
		expect(await readFile(join(workspace, "file.txt"), "utf8")).toBe("current\n");
	});

	it("rollback 报错但完整 current 状态可证明时返回 safe", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "a.txt", "target\n");
		await writeFile(workspace, "target-only.txt", "target-only\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current\n");
		await rm(join(workspace, "target-only.txt"));
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: (mutation) => {
				if (mutation.ordinal === 1) {
					throw new Error(`注入 ${mutation.phase} mutation 失败`);
				}
			},
		});
		const plan = await engine.plan(current, target);

		const result = await engine.apply(plan, target);

		expect(result.code).toBe("restore_failed_safe");
		expect(result.postFingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("current\n");
		await expect(access(join(workspace, "target-only.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toEqual([]);
	});

	it("active 到 uninitialized submodule 仅删除普通内容并保留 Git metadata", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createLocalSubmodule(outer.root, "modules/child");
		temporaryRoots.push(child.sourceRoot);
		const heldRoot = await temporaryRoot("pi-undo-held-submodule-");
		const heldChild = join(heldRoot, "child");
		await rename(child.root, heldChild);
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root));
		expect(target.roots.find((root) => root.relativeRoot === "modules/child")?.state).toBe("uninitialized");

		await rename(heldChild, child.root);
		await writeFile(child.root, "managed.txt", "remove-me\n");
		const current = await store.capture(await discovery.discover(outer.root));
		expect(current.roots.find((root) => root.relativeRoot === "modules/child")?.state).toBe("active");
		const outerMetadata = await readGitMetadata(outer.root);
		const childMetadata = await readGitMetadata(child.root);
		const engine = new RestoreEngine({ workspaceRoot: outer.root, store, discovery });

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("ok");
		await expect(access(join(child.root, "managed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(access(join(child.root, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
		expect((await lstat(join(child.root, ".git"))).isFile()).toBe(true);
		expect((await discovery.discover(outer.root)).roots.find(
			(root) => root.relativeRoot === "modules/child",
		)?.state).toBe("active");
		expect(await readGitMetadata(outer.root)).toEqual(outerMetadata);
		expect(await readGitMetadata(child.root)).toEqual(childMetadata);
	});

	it("uninitialized 到 active submodule 在 mutation 前 fail-safe", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createLocalSubmodule(outer.root, "modules/child");
		temporaryRoots.push(child.sourceRoot);
		await writeFile(child.root, "target-only.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root));
		const heldRoot = await temporaryRoot("pi-undo-held-submodule-");
		const heldChild = join(heldRoot, "child");
		await rename(child.root, heldChild);
		const current = await store.capture(await discovery.discover(outer.root));
		expect(current.roots.find((root) => root.relativeRoot === "modules/child")?.state).toBe("uninitialized");
		const outerMetadata = await readGitMetadata(outer.root);
		const engine = new RestoreEngine({ workspaceRoot: outer.root, store, discovery });

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("restore_failed_safe");
		await expect(access(child.root)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await lstat(join(heldChild, ".git"))).isFile()).toBe(true);
		expect(await readFile(join(heldChild, "target-only.txt"), "utf8")).toBe("target\n");
		expect(await readGitMetadata(outer.root)).toEqual(outerMetadata);
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toEqual([]);
	});

	it("拒绝重新计算 digest 的 boundary plan 篡改并清理 pin", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const original = await engine.plan(current, target);
		const semanticPlan = {
			currentManifestId: original.currentManifestId,
			targetManifestId: original.targetManifestId,
			boundaryRoots: [".", "outside-root"],
			deletePaths: original.deletePaths,
			writePaths: original.writePaths,
		};
		const tampered = {
			...semanticPlan,
			planDigest: checksum(canonicalJson(semanticPlan)),
		};

		await expect(engine.apply(tampered, target)).rejects.toThrow("篡改");
		expect(await readFile(join(workspace, "file.txt"), "utf8")).toBe("current\n");
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toEqual([]);
	});

	it("拒绝跨 workspace current manifest 的重签名 plan 并清理 pin", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		const otherWorkspace = await temporaryRoot("pi-undo-restore-other-");
		await writeFile(workspace, "file.txt", "target\n");
		await writeFile(otherWorkspace, "file.txt", "other\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const otherCurrent = await store.capture(await discovery.discover(otherWorkspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const original = await engine.plan(current, target);
		const semanticPlan = {
			currentManifestId: otherCurrent.manifestId,
			targetManifestId: original.targetManifestId,
			boundaryRoots: original.boundaryRoots,
			deletePaths: original.deletePaths,
			writePaths: original.writePaths,
		};
		const corrupted = {
			...semanticPlan,
			planDigest: checksum(canonicalJson(semanticPlan)),
		};

		await expect(engine.apply(corrupted, target)).rejects.toThrow("同一 workspace");
		expect(await readFile(join(workspace, "file.txt"), "utf8")).toBe("current\n");
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toEqual([]);
	});

	it("入口拒绝 invalid plan/target 且零 mutation、零 pin", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		let mutations = 0;
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: () => {
				mutations += 1;
			},
		});
		const plan = await engine.plan(current, target);

		await expect(engine.apply({ ...plan, targetManifestId: current.manifestId }, target)).rejects.toThrow(
			"target manifest ID 不匹配",
		);
		await expect(engine.apply({ ...plan, planDigest: "invalid" }, target)).rejects.toThrow("digest 无效");
		await expect(engine.apply(plan, { ...target, coverage: "invalid" })).rejects.toThrow("coverage 无效");
		await expect(engine.apply(plan, withActiveNullTree(target))).rejects.toMatchObject({
			code: "invalid_manifest",
		});
		expect(mutations).toBe(0);
		expect(await readFile(join(workspace, "file.txt"), "utf8")).toBe("current\n");
		expect((await filesBelow(storeRoot)).filter((path) => path.includes("/pins/"))).toEqual([]);
	});

	it("current 或 target 含 broken root 时 plan fail-closed", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		await expect(engine.plan(withBrokenRoot(current), target)).rejects.toThrow("broken root");
		await expect(engine.plan(current, withBrokenRoot(target))).rejects.toThrow("broken root");
	});

	it("拒绝 current 与 target 的 opaque coverage 不一致", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "scoped.txt", "target\n");
		await writeFile(workspace, "outside.txt", "outside\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "scoped.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace), ["scoped.txt"]);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		await expect(engine.plan(current, target)).rejects.toThrow("coverage 不一致");
		await expect(engine.plan(current, target, ["outside.txt"])).rejects.toThrow("coverage 不一致");
		expect(await readFile(join(workspace, "outside.txt"), "utf8")).toBe("outside\n");
	});

	it("显式 scope 允许 partial/full 双向恢复并保留 scope 外最新内容", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "scoped.txt", "before\n");
		await writeFile(workspace, "outside.txt", "outside-before\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const topology = await discovery.discover(workspace);
		const before = await store.capture(topology);
		await writeFile(workspace, "scoped.txt", "after\n");
		await writeFile(workspace, "outside.txt", "outside-latest\n");
		const scope = ["scoped.txt"];
		const safety = await store.capture(topology, scope);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });

		expect((await engine.apply(await engine.plan(safety, before, scope), before)).code).toBe("ok");
		expect(await readFile(join(workspace, "scoped.txt"), "utf8")).toBe("before\n");
		expect(await readFile(join(workspace, "outside.txt"), "utf8")).toBe("outside-latest\n");

		expect((await engine.apply(await engine.plan(before, safety, scope), safety)).code).toBe("ok");
		expect(await readFile(join(workspace, "scoped.txt"), "utf8")).toBe("after\n");
		expect(await readFile(join(workspace, "outside.txt"), "utf8")).toBe("outside-latest\n");

		const emptySafety = await store.capture(topology, []);
		const emptyPlan = await engine.plan(emptySafety, before, []);
		expect(emptyPlan).toMatchObject({ deletePaths: [], writePaths: [], scopePaths: [] });
		expect((await engine.apply(emptyPlan, before)).code).toBe("ok");
		expect(await readFile(join(workspace, "scoped.txt"), "utf8")).toBe("after\n");
	});

	it("partial coverage 恢复时保留 scope 外与 ignored 文件的最新内容", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, ".gitignore", "ignored.txt\n");
		await writeFile(workspace, "scoped.txt", "target\n");
		await writeFile(workspace, "outside.txt", "outside-before\n");
		await writeFile(workspace, "ignored.txt", "ignored-before\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const scope = ["scoped.txt"];
		const target = await store.capture(await discovery.discover(workspace), scope);
		await writeFile(workspace, "scoped.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace), scope);
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target);
		await writeFile(workspace, "outside.txt", "outside-latest\n");
		await writeFile(workspace, "ignored.txt", "ignored-latest\n");

		const result = await engine.apply(plan, target);

		expect(result.code).toBe("ok");
		expect(await readFile(join(workspace, "scoped.txt"), "utf8")).toBe("target\n");
		expect(await readFile(join(workspace, "outside.txt"), "utf8")).toBe("outside-latest\n");
		expect(await readFile(join(workspace, "ignored.txt"), "utf8")).toBe("ignored-latest\n");
	});

	it("current ignored 路径已等于 target visible 内容时不触碰该叶子", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, ".gitignore", "");
		await writeFile(workspace, "promoted.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, ".gitignore", "promoted.txt\n");
		const current = await store.capture(await discovery.discover(workspace));
		const mutatedPaths: string[] = [];
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: (mutation) => {
				if (mutation.phase === "apply") {
					mutatedPaths.push(mutation.path);
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("ok");
		expect(mutatedPaths).toEqual([".gitignore"]);
		expect(await readFile(join(workspace, "promoted.txt"), "utf8")).toBe("target\n");
	});

	it.each(["delete", "write"] as const)("%s syscall 前拒绝 hook 注入的第三态", async (operation) => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		if (operation === "write") {
			await writeFile(workspace, "victim.txt", "target\n");
		}
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "victim.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply" && mutation.ordinal === 1) {
					await writeFile(workspace, "victim.txt", "third-state\n");
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(["partial_restore", "recovery_required"]).toContain(result.code);
		expect(await readFile(join(workspace, "victim.txt"), "utf8")).toBe("third-state\n");
	});

	it("mutation 前中间目录被换成 symlink 时不越界并保留 recovery 现场", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		const outside = await temporaryRoot("pi-undo-restore-outside-");
		await writeFile(workspace, "safe/file.txt", "target\n");
		await writeFile(outside, "file.txt", "outside\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "safe/file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const safeDirectory = join(workspace, "safe");
		const heldDirectory = join(workspace, "safe-held");
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-parent-drift");
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply" && mutation.ordinal === 1) {
					await rename(safeDirectory, heldDirectory);
					await symlink(outside, safeDirectory, "dir");
				}
				if (mutation.phase === "rollback" && mutation.ordinal === 1) {
					await rm(safeDirectory);
					await rename(heldDirectory, safeDirectory);
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target, {
			opId: "op-parent-drift",
			mutationJournal: journal,
		});

		expect(result.code).toBe("recovery_required");
		expect(await readFile(join(outside, "file.txt"), "utf8")).toBe("outside\n");
		expect((await readdir(heldDirectory)).filter((name) => name.startsWith(".pi-undo-q1-"))).not.toEqual([]);
		expect((await journal.activeArtifacts()).size).toBeGreaterThan(0);
	});

	it("post topology drift 触发 rollback 并再次验证 current", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		await writeFile(outer.root, "file.txt", "target\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root));
		await writeFile(outer.root, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(outer.root));
		const metadataBefore = await readGitMetadata(outer.root);
		const driftPath = join(outer.root, "post-drift");
		const engine = new RestoreEngine({
			workspaceRoot: outer.root,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply" && mutation.ordinal === 1) {
					await createNestedRepo(outer.root, "post-drift");
				}
				if (mutation.phase === "rollback" && mutation.ordinal === 1) {
					await rm(driftPath, { recursive: true });
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("restore_failed_safe");
		expect(await readFile(join(outer.root, "file.txt"), "utf8")).toBe("current\n");
		await expect(access(driftPath)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readGitMetadata(outer.root)).toEqual(metadataBefore);
	});

	it("同时恢复 outer 与 initialized submodule 且父 root 先写", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const child = await createLocalSubmodule(outer.root, "modules/child");
		temporaryRoots.push(child.sourceRoot);
		await writeFile(outer.root, "outer.txt", "target-outer\n");
		await writeFile(child.root, "child.txt", "target-child\n");
		await writeFile(child.root, "README.md", "target-readme\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root));
		await writeFile(outer.root, "outer.txt", "current-outer\n");
		await writeFile(child.root, "child.txt", "current-child\n");
		await writeFile(child.root, "README.md", "current-readme\n");
		const current = await store.capture(await discovery.discover(outer.root));
		const outerMetadata = await readGitMetadata(outer.root);
		const childMetadata = await readGitMetadata(child.root);
		const applyMutations: string[] = [];
		const engine = new RestoreEngine({
			workspaceRoot: outer.root,
			store,
			discovery,
			beforeMutation: (mutation) => {
				if (mutation.phase === "apply") {
					applyMutations.push(mutation.path);
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target);

		expect(result.code).toBe("ok");
		expect(applyMutations).toEqual([
			"outer.txt",
			"modules/child/README.md",
			"modules/child/child.txt",
		]);
		expect(await readFile(join(outer.root, "outer.txt"), "utf8")).toBe("target-outer\n");
		expect(await readFile(join(child.root, "README.md"), "utf8")).toBe("target-readme\n");
		expect(await readFile(join(child.root, "child.txt"), "utf8")).toBe("target-child\n");
		expect(await readGitMetadata(outer.root)).toEqual(outerMetadata);
		expect(await readGitMetadata(child.root)).toEqual(childMetadata);
	});

	it("同一 plan 完整成功后可幂等 replay 到 target", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "changed.txt", "target\n");
		await writeFile(workspace, "target-only.txt", "target-only\n");
		await writeFile(workspace, "kind-node", "target-file\n");
		await symlink("changed.txt", join(workspace, "target-only-link"));
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "changed.txt", "current\n");
		await rm(join(workspace, "target-only.txt"));
		await rm(join(workspace, "target-only-link"));
		await rm(join(workspace, "kind-node"));
		await writeFile(workspace, "kind-node/child.txt", "current-child\n");
		await writeFile(workspace, "current-only.txt", "current-only\n");
		const current = await store.capture(await discovery.discover(workspace));
		const mutations: string[] = [];
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: (mutation) => {
				mutations.push(`${mutation.phase}:${mutation.kind}:${mutation.path}`);
			},
		});
		const plan = await engine.plan(current, target);

		expect((await engine.apply(plan, target)).code).toBe("ok");
		mutations.length = 0;
		const replay = await engine.apply(plan, target);

		expect(mutations).toEqual([
			"apply:delete:kind-node",
			"apply:write:changed.txt",
			"apply:write:kind-node",
			"apply:write:target-only.txt",
		]);
		expect(replay.code).toBe("ok");
		expect(replay.verifiedPaths).toBe(replay.totalPaths);
		expect(await readFile(join(workspace, "changed.txt"), "utf8")).toBe("target\n");
		expect(await readFile(join(workspace, "target-only.txt"), "utf8")).toBe("target-only\n");
		expect(await readlink(join(workspace, "target-only-link"))).toBe("changed.txt");
		expect(await readFile(join(workspace, "kind-node"), "utf8")).toBe("target-file\n");
		await expect(access(join(workspace, "current-only.txt"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("directory 恢复为 symlink 后同一 plan 可幂等 replay", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "link-target/kept.txt", "target\n");
		await symlink("link-target", join(workspace, "kind-node"), "dir");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await rm(join(workspace, "kind-node"));
		await writeFile(workspace, "kind-node/old.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target);

		expect((await engine.apply(plan, target)).code).toBe("ok");
		expect((await engine.apply(plan, target)).code).toBe("ok");
		expect(await readlink(join(workspace, "kind-node"))).toBe("link-target");
		expect(await readFile(join(workspace, "link-target/kept.txt"), "utf8")).toBe("target\n");
	});

	it("current/target 混合前缀可 replay 并 roll-forward 到 target", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		await writeFile(workspace, "a.txt", "target-a\n");
		await writeFile(workspace, "b.txt", "target-b\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "a.txt", "current-a\n");
		await writeFile(workspace, "b.txt", "current-b\n");
		const current = await store.capture(await discovery.discover(workspace));
		const engine = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await engine.plan(current, target);
		await writeFile(workspace, "a.txt", "target-a\n");

		const result = await engine.apply(plan, target);

		expect(result.code).toBe("ok");
		expect(await readFile(join(workspace, "a.txt"), "utf8")).toBe("target-a\n");
		expect(await readFile(join(workspace, "b.txt"), "utf8")).toBe("target-b\n");
	});

	it("workspace symlink alias 可用且 hook 后换向外部时 fail-safe", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		const outside = await temporaryRoot("pi-undo-restore-outside-");
		const aliasParent = await temporaryRoot("pi-undo-restore-alias-");
		const alias = join(aliasParent, "workspace-alias");
		await symlink(workspace, alias, "dir");
		await writeFile(workspace, "file.txt", "target\n");
		await writeFile(outside, "file.txt", "outside-sentinel\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-alias-drift");
		let mutationHookCalls = 0;
		const engine = new RestoreEngine({
			workspaceRoot: alias,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply") {
					mutationHookCalls += 1;
					await rm(alias);
					await symlink(outside, alias, "dir");
				}
				if (mutation.phase === "rollback") {
					await rm(alias);
					await symlink(workspace, alias, "dir");
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target, {
			opId: "op-alias-drift",
			mutationJournal: journal,
		});

		expect(result.code).toBe("recovery_required");
		expect(mutationHookCalls).toBe(1);
		expect(await readFile(join(outside, "file.txt"), "utf8")).toBe("outside-sentinel\n");
		expect((await readdir(workspace)).filter((name) => name.startsWith(".pi-undo-q1-"))).not.toEqual([]);
		expect((await journal.activeArtifacts()).size).toBeGreaterThan(0);
	});

	it("canonical workspace root 在 preflight 后换向也不能写到外部", async () => {
		const workspace = await temporaryRoot("pi-undo-restore-workspace-");
		const outside = await temporaryRoot("pi-undo-restore-outside-");
		const heldParent = await temporaryRoot("pi-undo-held-workspace-");
		const heldWorkspace = join(heldParent, "workspace");
		await writeFile(workspace, "file.txt", "target\n");
		await writeFile(outside, "file.txt", "outside-sentinel\n");
		const storeRoot = await temporaryRoot("pi-undo-restore-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(workspace));
		await writeFile(workspace, "file.txt", "current\n");
		const current = await store.capture(await discovery.discover(workspace));
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-root-drift");
		let outsideBeforeRollback: string | undefined;
		const engine = new RestoreEngine({
			workspaceRoot: workspace,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply" && mutation.ordinal === 1) {
					await rename(workspace, heldWorkspace);
					await symlink(outside, workspace, "dir");
				}
				if (mutation.phase === "rollback" && mutation.ordinal === 1) {
					outsideBeforeRollback = await readFile(join(outside, "file.txt"), "utf8");
					await rm(workspace);
					await rename(heldWorkspace, workspace);
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target, {
			opId: "op-root-drift",
			mutationJournal: journal,
		});

		expect(result.code).toBe("recovery_required");
		expect(outsideBeforeRollback).toBeUndefined();
		expect(await readFile(join(outside, "file.txt"), "utf8")).toBe("outside-sentinel\n");
		expect((await readdir(heldWorkspace)).filter((name) => name.startsWith(".pi-undo-q1-"))).not.toEqual([]);
		expect((await journal.activeArtifacts()).size).toBeGreaterThan(0);
	});

	it("outer、nested repo 与 initialized submodule 冲突时保留外部内容和全部 Git metadata", async () => {
		const outer = await createGitRepo();
		temporaryRoots.push(outer.root);
		const nested = await createNestedRepo(outer.root, "packages/nested");
		const submodule = await createLocalSubmodule(outer.root, "modules/child");
		temporaryRoots.push(submodule.sourceRoot);
		await writeFile(outer.root, "outer.txt", "target-outer\n");
		await writeFile(nested.root, "nested.txt", "target-nested\n");
		await writeFile(submodule.root, "child.txt", "target-child\n");
		const storeRoot = await temporaryRoot("pi-undo-nested-conflict-store-");
		const discovery = new RootDiscovery();
		const store = new SnapshotStore({ storeRoot });
		const target = await store.capture(await discovery.discover(outer.root));
		await writeFile(outer.root, "outer.txt", "current-outer\n");
		await writeFile(nested.root, "nested.txt", "current-nested\n");
		await writeFile(submodule.root, "child.txt", "current-child\n");
		const current = await store.capture(await discovery.discover(outer.root));
		const metadataBefore = await Promise.all([
			readGitMetadata(outer.root),
			readGitMetadata(nested.root),
			readGitMetadata(submodule.root),
		]);
		const journal = new MutationJournal(join(storeRoot, "mutations.jsonl"), "op-nested-conflict");
		const engine = new RestoreEngine({
			workspaceRoot: outer.root,
			store,
			discovery,
			beforeMutation: async (mutation) => {
				if (mutation.phase === "apply" && mutation.path === "modules/child/child.txt") {
					await writeFile(submodule.root, "child.txt", "external\n");
				}
			},
		});

		const result = await engine.apply(await engine.plan(current, target), target, {
			opId: "op-nested-conflict",
			mutationJournal: journal,
		});

		expect(result.code).toBe("recovery_required");
		expect(await readFile(join(submodule.root, "child.txt"), "utf8")).toBe("external\n");
		expect(await Promise.all([
			readGitMetadata(outer.root),
			readGitMetadata(nested.root),
			readGitMetadata(submodule.root),
		])).toEqual(metadataBefore);
		expect((await journal.activeArtifacts()).size).toBeGreaterThan(0);
	});
});
