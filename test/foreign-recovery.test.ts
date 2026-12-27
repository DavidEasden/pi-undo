import { appendFileSync } from "node:fs";
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const fsFaults = vi.hoisted(() => ({ failArtifactRelocate: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
			if (fsFaults.failArtifactRelocate && typeof to === "string" && to.endsWith(".preserved")) {
				throw Object.assign(new Error("模拟跨文件系统移动"), { code: "EXDEV" });
			}
			return actual.rename(from, to);
		},
	};
});

import { recoveryBinding } from "../src/file-history-recovery.ts";
import { createPiUndoExtension } from "../extensions/pi-undo.ts";
import * as atomicFs from "../src/atomic-fs.ts";
import { createDurablePack } from "../src/durable-pack.ts";
import { materializePackedMutationJournal } from "../src/packed-recovery.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { JournalStore } from "../src/journal.ts";
import type { CursorState, OperationDescriptor } from "../src/model.ts";
import { createPiUndoRuntime } from "../src/pi-runtime.ts";
import { loadRecoveryBoundary, preserveStaleTransaction } from "../src/preserved-recovery.ts";
import { fingerprintAbsent, fingerprintBytes, QuarantineManager } from "../src/quarantine.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";

const roots: string[] = [];
const runtimes: Awaited<ReturnType<typeof createPiUndoRuntime>>[] = [];

afterEach(async () => {
	fsFaults.failArtifactRelocate = false;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(mode: "cleaned" | "pending" | "pack-only" | "mixed-pack" | "stale-pack" = "cleaned", committed = false, ownSession = false) {
	// 下方直接用 SnapshotStore 构造旧 Git 会话的未完成事务。
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", "git");
	const root = await mkdtemp(join(await realpath(tmpdir()), "pi-undo-foreign-recovery-"));
	roots.push(root);
	const workspace = join(root, "workspace");
	const sessionDir = join(root, "sessions");
	await Promise.all([mkdir(workspace), mkdir(sessionDir)]);
	const sessionFile = join(sessionDir, "current.jsonl");
	const ownerFile = ownSession ? sessionFile : join(sessionDir, "owner.jsonl");
	const header = { type: "session", id: "current", timestamp: "2026-07-26T00:00:00.000Z", cwd: workspace };
	const ownerHeader = ownSession ? header : { ...header, id: "owner" };
	const identity = { path: ownerFile, headerChecksum: checksum(canonicalJson({
		id: ownerHeader.id, timestamp: ownerHeader.timestamp, cwd: ownerHeader.cwd,
	})) };
	const ownerEntries = [
		{ type: "message", id: "owner-before", parentId: null, message: { role: "assistant", content: [] } },
		{ type: "message", id: "owner-after", parentId: "owner-before", message: { role: "assistant", content: [] } },
	];
	await writeFile(ownerFile, [ownerHeader, ...ownerEntries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	await writeFile(sessionFile, `${JSON.stringify(header)}\n`);
	const entries: any[] = [];
	let leafId: string | null = null;
	const append = (entry: any) => {
		entries.push(entry);
		leafId = entry.id;
		appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
	};
	if (ownSession) ownerEntries.forEach(append);
	else append({ type: "message", id: "current-leaf", parentId: null, message: { role: "assistant", content: [] } });
	const appendOwner = (entry: any) => {
		if (ownSession) append(entry);
		else appendFileSync(ownerFile, `${JSON.stringify(entry)}\n`);
	};
	const manager = {
		getEntries: () => entries,
		getLeafId: () => leafId,
		getEntry: (id: string) => entries.find((entry) => entry.id === id),
		getSessionFile: () => sessionFile,
		getSessionDir: () => sessionDir,
		getSessionId: () => header.id,
		getHeader: () => header,
	};
	const notifications: string[] = [];
	const context = {
		cwd: workspace, mode: "tui", sessionManager: manager, isIdle: () => true, abort: () => {},
		ui: {
			setStatus: () => {}, notify: (message: string) => notifications.push(message),
			getEditorText: () => "", setEditorText: () => {},
		},
		async navigateTree(targetId: string) {
			const target = manager.getEntry(targetId);
			leafId = target?.message?.role === "user" ? target.parentId : targetId;
			return { cancelled: false };
		},
	};
	const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
	const pi = {
		getAllTools: () => [{ name: "write", sourceInfo: { source: "builtin" } }],
		appendEntry(customType: string, data: unknown) {
			append({ type: "custom", id: `entry-${entries.length}`, parentId: leafId, customType, data });
		},
		registerCommand(name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) {
			commands.set(name, command.handler);
		},
		on(name: string, handler: (event: any, ctx: any) => Promise<void>) { handlers.set(name, handler); },
	};
	let active: Awaited<ReturnType<typeof createPiUndoRuntime>>;
	createPiUndoExtension(async (ctx, api, options) => {
		active = await createPiUndoRuntime(ctx, api, { ...options, workspaceRegistryDir: join(root, "test-workspaces") });
		runtimes.push(active);
		return active;
	})(pi as any);

	const privateRoot = join(sessionDir, ".pi-undo");
	const journal = new JournalStore({ transactionsRoot: join(privateRoot, "transactions") });
	const discovery = new RootDiscovery();
	const store = new SnapshotStore({ storeRoot: privateRoot, discovery });
	const file = join(workspace, "file.txt");
	const source = Buffer.from("after\n");
	const target = Buffer.from("before\n");
	const paths = mode === "mixed-pack" || mode === "stale-pack" ? ["file.txt", "other.txt"] : ["file.txt"];
	let descriptor: OperationDescriptor;
	try {
		for (const path of paths) await writeFile(join(workspace, path), target, { mode: 0o644 });
		const topology = await discovery.discover(workspace);
		const targetManifest = await store.capture(topology);
		for (const path of paths) await writeFile(join(workspace, path), source);
		const rollbackManifest = await store.capture(topology);
		const restore = new RestoreEngine({ workspaceRoot: workspace, store, discovery });
		const plan = await restore.plan(rollbackManifest, targetManifest, paths);
		const payload = {
			schemaVersion: 1 as const, opId: "old-operation", sessionIdentity: identity,
			workspaceIdentity: topology.workspaceIdentity, action: "undo" as const,
			fromLogicalLeaf: "owner-after", toLogicalLeaf: "owner-before",
			targetManifestId: targetManifest.manifestId, rollbackManifestId: rollbackManifest.manifestId,
			coverage: `paths:${checksum(canonicalJson(paths))}`, scopePaths: paths, planDigest: plan.planDigest,
		};
		descriptor = { ...payload, checksum: checksum(canonicalJson(payload)) };
		await journal.prepare(descriptor, plan);
		await journal.setPhases(descriptor.opId, [{ phase: "SESSION_MOVED" }, { phase: "APPLYING" }]);
	} finally {
		await discovery.dispose();
	}
	const mutations = journal.mutationJournal(descriptor.opId);
	const sourceFingerprint = fingerprintBytes("file.txt", source, 0o644);
	const targetFingerprint = fingerprintBytes("file.txt", target, 0o644);
	if (mode === "pack-only" || mode === "mixed-pack" || mode === "stale-pack") {
		const pack = await createDurablePack(mutations, {
			opId: descriptor.opId, planDigest: descriptor.planDigest,
			entries: paths.map((path, index) => ({
				path,
				sourceArtifact: `.pi-undo-q2-${String(index + 1).repeat(32)}-source`,
				targetArtifact: `.pi-undo-q2-${String(index + 1).repeat(32)}-target`,
				sourceFingerprint: fingerprintBytes(path, source, 0o644),
				targetFingerprint: fingerprintBytes(path, target, 0o644),
				variants: [
					{ kind: "file", fingerprint: fingerprintBytes(path, source, 0o644), mode: 0o644, bytes: source },
					{ kind: "file", fingerprint: fingerprintBytes(path, target, 0o644), mode: 0o644, bytes: target },
				],
			})),
		});
		for (const path of paths) {
			const artifacts = pack.artifacts(path)!;
			await writeFile(join(workspace, artifacts.source), source);
			if (committed) {
				await writeFile(join(workspace, path), target);
				await link(join(workspace, path), join(workspace, artifacts.target!));
			} else {
				await writeFile(join(workspace, artifacts.target!), target);
			}
		}
		if (mode === "stale-pack") {
			await mutations.beginMany(paths.map((path) => ({
				kind: "write" as const, path, sourceArtifact: pack.artifacts(path)!.source,
				targetArtifact: pack.artifacts(path)!.target, sourceFingerprint: pack.sourceFingerprint(path)!,
				targetFingerprint: pack.targetFingerprint(path)!,
			})));
			for (const path of paths) {
				await rm(join(workspace, pack.artifacts(path)!.source));
				await writeFile(join(workspace, path), `后续编辑 ${path}\n`);
			}
			await rm(join(workspace, pack.artifacts(paths[1]!)!.target!));
		}
		if (mode === "mixed-pack") {
			await materializePackedMutationJournal(mutations, pack);
			const artifacts = pack.artifacts(paths[0]!)!;
			await rm(join(workspace, artifacts.source));
			await rm(join(workspace, artifacts.target!));
			await mutations.advance(1, "CLEANED");
		}
	} else {
		const quarantine = new QuarantineManager({ workspaceRoot: workspace, journal: mutations });
		const record = await quarantine.replaceFile({
			path: "file.txt", targetBytes: target, targetMode: 0o644, sourceFingerprint, targetFingerprint,
		});
		if (mode === "cleaned") await quarantine.cleanupMutation(record);
	}
	if (committed) {
		const cursorPayload = {
			schemaVersion: 1 as const, opId: descriptor.opId, action: descriptor.action, sessionIdentity: identity,
			fromLogicalLeaf: descriptor.fromLogicalLeaf, toLogicalLeaf: descriptor.toLogicalLeaf,
			targetManifestId: descriptor.targetManifestId, rollbackManifestId: descriptor.rollbackManifestId,
			undoHead: null, redoStack: [], descriptorChecksum: descriptor.checksum,
		};
		const cursor: CursorState = { ...cursorPayload, checksum: checksum(canonicalJson(cursorPayload)) };
		appendOwner({
			type: "custom", id: "owner-cursor", parentId: "owner-before", customType: "pi-undo:cursor", data: cursor,
		});
	}
	return {
		workspace, privateRoot, file, sessionFile, ownerFile, descriptor, journal, mutations, manager, append, appendOwner, notifications,
		get runtime() { return active; },
		async agentWrite(content: string) {
			const event = { toolName: "write", toolCallId: "recovery-test-write", input: { path: "file.txt", content } };
			await handlers.get("tool_call")!({ ...event, type: "tool_call" }, context);
			await writeFile(file, content);
			await handlers.get("tool_result")!({ ...event, type: "tool_result", isError: false }, context);
		},
		start: () => handlers.get("session_start")!({}, context),
		recover: () => commands.get("undo-recover")!("", context),
		command: (name: string) => commands.get(name)!("", context),
		async resumeOwner() {
			const [owner, ...ownerEntries] = (await readFile(ownerFile, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
			const runtime = await createPiUndoRuntime({ ...context, sessionManager: {
				...manager, getSessionFile: () => ownerFile, getHeader: () => owner, getSessionId: () => owner.id,
				getEntries: () => ownerEntries, getEntry: (id: string) => ownerEntries.find((entry) => entry.id === id),
				getLeafId: () => ownerEntries.at(-1)?.id ?? null,
			} } as any, pi as any, { workspaceRegistryDir: join(root, "test-workspaces") });
			runtimes.push(runtime);
			return runtime;
		},
	};
}

describe("/undo-recover 叶节点漂移", () => {
	it("已保留现场的备份仅能用于无损重打包，绑定事务、边界及原始会话", async () => {
		const value = await fixture("stale-pack", false, true);
		value.appendOwner({ type: "message", id: "moved-on", parentId: "owner-after", message: { role: "user", content: "继续操作" } });
		await value.start();
		await value.recover();
		const [backup] = value.runtime.recoveryBackups;
		const ids = new Set<string>();
		await expect(recoveryBinding(value.privateRoot, false, ids)).rejects.toThrow("恢复");
		const binding = await recoveryBinding(value.privateRoot, true, ids);
		expect(ids.has(value.descriptor.rollbackManifestId)).toBe(true);
		expect(ids.has(value.descriptor.targetManifestId)).toBe(true);
		expect(await recoveryBinding(value.privateRoot, true, ids)).toBe(binding);
		const log = join(backup!, "session.jsonl.backup");
		await appendFile(log, JSON.stringify({ type: "message", id: "inconsistent" }) + "\n");
		await expect(recoveryBinding(value.privateRoot, true, ids)).rejects.toThrow("边界");
		await writeFile(join(backup!, "transaction", "preserve-current.json"), "{}");
		await expect(recoveryBinding(value.privateRoot, true, ids)).rejects.toThrow("原事务");
	});

	it.each([true, false])("真实故障形态：INTENT pack、无 cursor、后续文件已变且残留 target，一次恢复可用；同会话=%s", async (ownSession) => {
		const value = await fixture("stale-pack", false, ownSession);
		value.appendOwner({ type: "custom", id: "old-start", parentId: "owner-after", customType: "pi-undo:start", data: {} });
		value.appendOwner({ type: "message", id: "old-user", parentId: "old-start", message: { role: "user", content: "旧输入" } });
		value.appendOwner({ type: "message", id: "old-answer", parentId: "old-user", message: { role: "assistant", content: [] } });
		const checkpoint = {
			schemaVersion: 1, checkpointId: "old-checkpoint", runId: "old-run", sessionIdentity: value.descriptor.sessionIdentity,
			startEntryId: "old-start", userEntryId: "old-user", endLeafId: "old-answer", rawPrompt: "旧输入",
			beforeManifestId: value.descriptor.targetManifestId, afterManifestId: value.descriptor.rollbackManifestId,
			changedPaths: ["file.txt"],
		};
		value.appendOwner({ type: "custom", id: "old-checkpoint-entry", parentId: "old-answer", customType: "pi-undo:checkpoint",
			data: { ...checkpoint, checksum: checksum(canonicalJson(checkpoint)) } });
		value.appendOwner({ type: "message", id: "moved-on", parentId: "old-checkpoint-entry", message: { role: "user", content: "继续操作" } });
		const ownerSession = await readFile(value.ownerFile);
		const before = await readFile(value.file);
		const wal = await readFile(value.mutations.storagePath);
		await value.start();
		expect(value.runtime.controller.recoveryReason()).toBe(ownSession ? "session_leaf_mismatch" : "session_identity_mismatch");
		// 旧检查点之后已有未结算用户消息，不得再显示它可供撤回。
		if (ownSession) expect(value.runtime.controller.history().undoCount).toBe(0);
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await readFile(value.file)).toEqual(before);
		expect(await readFile(join(value.workspace, "other.txt"), "utf8")).toBe("后续编辑 other.txt\n");
		expect(await readFile(value.ownerFile)).toEqual(ownerSession);
		expect(await value.journal.loadPending()).toEqual([]);
		const [backup] = value.runtime.recoveryBackups;
		expect(backup).toBeDefined();
		expect(await readFile(join(backup!, "transaction", "mutations.jsonl"))).toEqual(wal);
		expect(await readFile(join(backup!, "session.jsonl.backup"))).toEqual(ownerSession);
		expect((await readdir(value.workspace)).some((name) => name.startsWith(".pi-undo-q2-"))).toBe(false);
		expect(value.notifications.at(-1)).toContain("保留当前文件");
		expect(await loadRecoveryBoundary(value.privateRoot, value.descriptor.sessionIdentity)).toBe("moved-on");
		const resumed = await value.resumeOwner();
		expect(resumed.controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
		await value.recover();
		await value.start();
		expect(value.runtime.controller.history().locked).toBe(false);
		const controller = value.runtime.controller;
		await controller.prepareInput("修复后编辑", { streaming: false });
		await controller.beforeAgentStart();
		value.append({ type: "message", id: "next-user", parentId: value.manager.getLeafId(), message: { role: "user", content: "修复后编辑" } });
		await value.agentWrite("新一轮\n");
		value.append({ type: "message", id: "next-answer", parentId: "next-user", message: { role: "assistant", content: [] } });
		await controller.agentSettled();
		await value.command("undo");
		expect(await readFile(value.file)).toEqual(before);
		await value.command("redo");
		expect(await readFile(value.file, "utf8")).toBe("新一轮\n");
	});

	it.each(["backup", "boundary"] as const)("保留现场的 %s 失败不丢材料，修复后一次重试成功", async (stage) => {
		const value = await fixture("stale-pack", false, true);
		value.append({ type: "message", id: "moved-on", parentId: "owner-after", message: { role: "user", content: "继续操作" } });
		const blocked = join(value.privateRoot, "recovery-backup");
		const writeJsonAtomic = atomicFs.writeJsonAtomic;
		using boundaryFailure = vi.spyOn(atomicFs, "writeJsonAtomic").mockImplementation(async (file, payload) => {
			if (stage === "boundary" && file.includes("recovery-boundaries")) throw new Error("模拟边界写入失败");
			return writeJsonAtomic(file, payload);
		});
		if (stage === "backup") await writeFile(blocked, "模拟写入失败");
		await value.start();
		await value.recover();
		expect(value.runtime.controller.recoveryReason()).toBe("preserve_current_failed");
		const [pending] = await value.journal.loadPending();
		expect(pending!.preserveCurrent).toBe(stage === "boundary" ? true : undefined);
		expect(await readFile(value.file, "utf8")).toBe("后续编辑 file.txt\n");
		expect(await readFile(join(value.workspace, `.pi-undo-q2-${"1".repeat(32)}-target`), "utf8")).toBe("before\n");
		await value.start();
		expect(value.runtime.controller.recoveryReason()).toBe(stage === "boundary" ? "preserve_current_pending" : "session_leaf_mismatch");
		if (stage === "backup") await rm(blocked);
		boundaryFailure.mockRestore();
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await readFile(value.file, "utf8")).toBe("后续编辑 file.txt\n");
	});

	it("已持久化保留决定后失败，即使会话回到旧 leaf 也禁止普通启动重放，显式恢复可续跑", async () => {
		const value = await fixture("stale-pack", false, true);
		const [pending] = await value.journal.loadPending();
		await expect(preserveStaleTransaction(pending!, value.journal, async () => {
			throw new Error("模拟边界后崩溃");
		})).rejects.toThrow("模拟边界后崩溃");
		await value.start();
		expect(value.runtime.controller.recoveryReason()).toBe("preserve_current_pending");
		expect(await readFile(value.file, "utf8")).toBe("后续编辑 file.txt\n");
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await value.journal.loadPending()).toEqual([]);
	});

	it.each(["cleaned", "pending", "pack-only"] as const)("同会话 %s 事务的叶节点过时后也可保留当前文件并解锁", async (mode) => {
		const value = await fixture(mode, false, true);
		value.append({ type: "message", id: "moved-on", parentId: "owner-after", message: { role: "user", content: "继续操作" } });
		const before = await readFile(value.file);
		await value.start();
		expect(value.runtime.controller.recoveryReason()).toBe("session_leaf_mismatch");
		await value.recover();
		expect(value.runtime.controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
		expect(await readFile(value.file)).toEqual(before);
		expect(await value.journal.loadPending()).toEqual([]);
		expect(await loadRecoveryBoundary(value.privateRoot, value.descriptor.sessionIdentity)).toBe("moved-on");
	});

	it.each(["artifact", "transaction"] as const)("%s 移入备份后中断，重启和重试不重放旧文件", async (stage) => {
		const value = await fixture("stale-pack", false, true);
		value.append({ type: "message", id: "moved-on", parentId: "owner-after", message: { role: "user", content: "继续操作" } });
		const fsync = atomicFs.fsyncDirectory;
		let failed = false;
		using injected = vi.spyOn(atomicFs, "fsyncDirectory").mockImplementation(async (path) => {
			await fsync(path);
			if (!failed && path.includes("old-operation-preserved-")) {
				const names = await readdir(path);
				if (stage === "artifact" ? names.some((name) => name.endsWith(".preserved")) : names.includes("transaction")) {
					failed = true;
					throw new Error("模拟移动后的中断");
				}
			}
		});
		await value.start();
		await value.recover();
		expect(failed).toBe(true);
		expect(value.runtime.controller.recoveryReason()).toBe("preserve_current_failed");
		injected.mockRestore();
		await value.start();
		expect(value.runtime.controller.history().locked).toBe(stage === "artifact");
		await value.recover();
		expect(value.runtime.controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
		expect(await readFile(value.file, "utf8")).toBe("后续编辑 file.txt\n");
		expect(await value.journal.loadPending()).toEqual([]);
	});

	it("内部 artifact 被外部替换时不移动、不删除，保留锁和恢复材料", async () => {
		const value = await fixture("stale-pack", false, true);
		value.append({ type: "message", id: "moved-on", parentId: "owner-after", message: { role: "user", content: "继续操作" } });
		const artifact = join(value.workspace, `.pi-undo-q2-${"1".repeat(32)}-target`);
		await writeFile(artifact, "外部内容\n");
		await value.start();
		await value.recover();
		expect(value.runtime.controller.recoveryReason()).toBe("preserve_current_failed");
		expect(await readFile(artifact, "utf8")).toBe("外部内容\n");
		expect(await value.journal.loadPending()).toHaveLength(1);
	});
});

describe("/undo-recover 跨会话恢复", () => {
	it("一次命令隔离已清理的旧事务，保留后来编辑，且新 run 可撤回、重做和重启", async () => {
		const value = await fixture();
		await writeFile(value.file, "用户后来编辑\n");
		const currentSession = await readFile(value.sessionFile);
		const ownerSession = await readFile(value.ownerFile);
		const wal = await readFile(value.mutations.storagePath);
		await value.start();
		expect(value.runtime.controller.recoveryReason()).toBe("session_identity_mismatch");
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await readFile(value.file, "utf8")).toBe("用户后来编辑\n");
		expect(await readFile(value.sessionFile)).toEqual(currentSession);
		expect(await readFile(value.ownerFile)).toEqual(ownerSession);
		expect(await value.journal.loadPending()).toEqual([]);
		const [backup] = value.runtime.recoveryBackups;
		expect(backup).toBeDefined();
		expect(await readFile(join(backup!, "session.jsonl.backup"))).toEqual(ownerSession);
		expect(await readFile(join(backup!, "transaction", "mutations.jsonl"))).toEqual(wal);
		expect(value.notifications.at(-1)).toContain(backup);

		const controller = value.runtime.controller;
		await controller.prepareInput("继续编辑", { streaming: false });
		await controller.beforeAgentStart();
		value.append({ type: "message", id: "new-user", parentId: value.manager.getLeafId(), message: { role: "user", content: "继续编辑" } });
		await value.agentWrite("新一轮\n");
		value.append({ type: "message", id: "new-answer", parentId: "new-user", message: { role: "assistant", content: [] } });
		await controller.agentSettled();
		await value.command("undo");
		expect(await readFile(value.file, "utf8")).toBe("用户后来编辑\n");
		await value.command("redo");
		expect(await readFile(value.file, "utf8")).toBe("新一轮\n");
		await value.recover();
		await value.start();
		expect(value.runtime.controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("一次命令处理多个已清理旧事务，不留下下一次启动的阻塞", async () => {
		const value = await fixture();
		const [{ plan }] = await value.journal.loadPending();
		const { checksum: _checksum, ...payload } = value.descriptor;
		const secondPayload = { ...payload, opId: "old-operation-2" };
		const second = { ...secondPayload, checksum: checksum(canonicalJson(secondPayload)) };
		await value.journal.prepare(second, plan);
		await writeFile(value.file, "after\n");
		const quarantine = new QuarantineManager({
			workspaceRoot: value.workspace, journal: value.journal.mutationJournal(second.opId),
		});
		const record = await quarantine.replaceFile({
			path: "file.txt", targetBytes: Buffer.from("before\n"), targetMode: 0o644,
			sourceFingerprint: fingerprintBytes("file.txt", Buffer.from("after\n"), 0o644),
			targetFingerprint: fingerprintBytes("file.txt", Buffer.from("before\n"), 0o644),
		});
		await quarantine.cleanupMutation(record);
		await value.start();
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(value.runtime.recoveryBackups).toHaveLength(2);
		expect(await value.journal.loadPending()).toEqual([]);
		await value.start();
		expect(value.runtime.controller.history().locked).toBe(false);
	});

	it.each([false, true])("原会话缺失或已替换时，已清理事务仍可保留备份并解锁：替换=%s", async (replaced) => {
		const value = await fixture();
		if (replaced) await writeFile(value.ownerFile, "替换后的文件\n");
		else await rm(value.ownerFile);
		await value.start();
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await readFile(value.file, "utf8")).toBe("before\n");
		const [backup] = value.runtime.recoveryBackups;
		expect(JSON.parse(await readFile(join(backup!, "recovery.json"), "utf8")).sessionBackedUp).toBe(replaced);
	});

	it.each([
		["pending", false], ["pending", true], ["pack-only", false], ["pack-only", true],
	] as const)("按原会话证据恢复 %s，已提交=%s，不使用当前会话 leaf", async (mode, committed) => {
		const value = await fixture(mode, committed);
		const currentSession = await readFile(value.sessionFile);
		await value.start();
		expect(value.runtime.controller.history().locked).toBe(true);
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await readFile(value.file, "utf8")).toBe(committed ? "before\n" : "after\n");
		expect(await readFile(value.sessionFile)).toEqual(currentSession);
		expect(await value.journal.loadPending()).toEqual([]);
		expect(value.runtime.recoveryBackups).toEqual([]);
		await value.mutations.assertCleaned();
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
	});

	it.each(["missing", "replaced", "truncated", "symlink", "missing-parent", "cycle"])("有活动 mutation 时原会话 %s 不冒充无提交，也不丢弃日志", async (scenario) => {
		const value = await fixture("pending");
		if (scenario === "missing") await rm(value.ownerFile);
		if (scenario === "replaced") {
			const content = await readFile(value.ownerFile, "utf8");
			await writeFile(value.ownerFile, content.replace('"id":"owner"', '"id":"other"'));
		}
		if (scenario === "truncated") await appendFile(value.ownerFile, '{"type":"custom"');
		if (scenario === "missing-parent" || scenario === "cycle") {
			const content = await readFile(value.ownerFile, "utf8");
			await writeFile(value.ownerFile, content.replace('"parentId":"owner-before"',
				`"parentId":"${scenario === "cycle" ? "owner-after" : "missing"}"`));
		}
		if (scenario === "symlink") {
			await rm(value.ownerFile);
			await symlink(value.sessionFile, value.ownerFile);
		}
		const wal = await readFile(value.mutations.storagePath);
		await value.start();
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(true);
		expect(value.runtime.controller.recoveryReason()).toMatch(/^foreign_session_/);
		expect(await readFile(value.file, "utf8")).toBe("before\n");
		expect(await readFile(value.mutations.storagePath)).toEqual(wal);
		expect(await value.journal.loadPending()).toHaveLength(1);
		expect(value.notifications.at(-1)).toContain("old-operation");
		expect(value.notifications.at(-1)).not.toContain("resolve the blocking session");
	});

	it("cursor 数据匹配但实际父链错误时不驱动文件恢复", async () => {
		const value = await fixture("pending", true);
		const content = await readFile(value.ownerFile, "utf8");
		await writeFile(value.ownerFile, content.replace(
			'"id":"owner-cursor","parentId":"owner-before"',
			'"id":"owner-cursor","parentId":"owner-after"',
		));
		const wal = await readFile(value.mutations.storagePath);
		await value.start();
		await value.recover();
		expect(value.runtime.controller.recoveryReason()).toBe("cursor_conflict");
		expect(await readFile(value.mutations.storagePath)).toEqual(wal);
		expect(await readFile(value.file, "utf8")).toBe("before\n");
	});

	it.each(["pending", "pack-only"] as const)("%s 遇到外部内容冲突时保留文件和恢复材料，不用空 WAL 绕过保护", async (mode) => {
		const value = await fixture(mode);
		await writeFile(value.file, "外部修改\n");
		await value.start();
		await value.recover();
		expect(value.runtime.controller.recoveryReason()).toBe("mutation_conflict");
		expect(await readFile(value.file, "utf8")).toBe("外部修改\n");
		expect(await value.journal.loadPending()).toHaveLength(1);
		expect(value.runtime.recoveryBackups).toEqual([]);
	});

	it.each(["delete", "edit"])("部分 CLEANED 的 pack 不覆盖已完成路径的后续 %s", async (action) => {
		const value = await fixture("mixed-pack", true);
		if (action === "delete") await rm(value.file);
		else await writeFile(value.file, "后续修改\n");
		const wal = await readFile(value.mutations.storagePath);
		await value.start();
		await value.recover();
		expect(value.runtime.controller.recoveryReason()).toBe("mutation_conflict");
		if (action === "delete") await expect(readFile(value.file)).rejects.toMatchObject({ code: "ENOENT" });
		else expect(await readFile(value.file, "utf8")).toBe("后续修改\n");
		expect(await readFile(value.mutations.storagePath)).toEqual(wal);
		expect(await value.journal.loadPending()).toHaveLength(1);
	});

	it("部分 CLEANED 且现场未变化的 pack 可完成恢复", async () => {
		const value = await fixture("mixed-pack", true);
		await value.start();
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await readFile(value.file, "utf8")).toBe("before\n");
		expect(await value.journal.loadPending()).toEqual([]);
	});

	it("备份失败不伪装成恢复成功，修复后同一命令仍可重试", async () => {
		const value = await fixture();
		await writeFile(join(value.privateRoot, "recovery-backup"), "阻止创建备份目录");
		await value.start();
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(true);
		expect(await value.journal.loadPending()).toHaveLength(1);
		await rm(join(value.privateRoot, "recovery-backup"));
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await readdir(join(value.privateRoot, "transactions"))).toEqual([]);
	});

	it.each([false, true])("补偿残留的其他 planDigest pack 不阻塞保留现场，且残留隔离文件随事务备份：跨文件系统=%s", async (crossDevice) => {
		const value = await fixture("cleaned");
		value.appendOwner({ type: "message", id: "moved-on", parentId: "owner-after", message: { role: "user", content: "继续操作" } });
		const artifact = `.pi-undo-q2-${"b".repeat(32)}-target`;
		const sourceArtifact = `.pi-undo-q2-${"c".repeat(32)}-source`;
		const artifactBytes = Buffer.from("补偿残留\n");
		const targetFingerprint = fingerprintBytes("file.txt", artifactBytes, 0o644);
		const record = await value.mutations.begin({
			kind: "delete",
			path: "file.txt",
			sourceArtifact,
			targetArtifact: null,
			sourceFingerprint: fingerprintBytes("file.txt", Buffer.from("after\n"), 0o644),
			targetFingerprint: fingerprintAbsent("file.txt"),
		});
		await value.mutations.advanceMany(record.ordinal, [
			"SOURCE_QUARANTINED", "SOURCE_VERIFIED", "TARGET_INSTALLED", "TARGET_VERIFIED", "CLEANED",
		]);
		await writeFile(join(value.workspace, artifact), artifactBytes, { mode: 0o644 });
		await createDurablePack(value.mutations, {
			opId: value.descriptor.opId,
			planDigest: "f".repeat(64),
			entries: [{
				path: "file.txt",
				sourceArtifact,
				targetArtifact: artifact,
				sourceFingerprint: fingerprintAbsent("file.txt"),
				targetFingerprint,
				variants: [
					{ kind: "absent", fingerprint: fingerprintAbsent("file.txt") },
					{ kind: "file", fingerprint: targetFingerprint, mode: 0o644, bytes: artifactBytes },
				],
			}],
		});
		await writeFile(value.file, "用户后来编辑\n");
		fsFaults.failArtifactRelocate = crossDevice;
		await value.start();
		expect(value.runtime.controller.recoveryReason()).toBe("session_identity_mismatch");
		await value.recover();
		expect(value.runtime.controller.history().locked).toBe(false);
		expect(await readFile(value.file, "utf8")).toBe("用户后来编辑\n");
		expect((await readdir(value.workspace)).filter((name) => name.startsWith(".pi-undo-"))).toEqual([]);
		const [backup] = value.runtime.recoveryBackups;
		expect(backup).toBeDefined();
		expect(await readdir(join(backup!, "transaction"))).toContain("durable-pack-v1.bin");
		const preserved = (await readdir(backup!)).filter((name) => name.endsWith(".preserved"));
		expect(preserved).toHaveLength(1);
		expect(await readFile(join(backup!, preserved[0]!), "utf8")).toBe("补偿残留\n");
		expect(await loadRecoveryBoundary(value.privateRoot, value.descriptor.sessionIdentity)).toBe("moved-on");
		expect(await value.journal.loadPending()).toEqual([]);
	});
});
