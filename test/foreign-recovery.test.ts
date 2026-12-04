import { appendFileSync } from "node:fs";
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createPiUndoExtension } from "../extensions/pi-undo.ts";
import { createDurablePack } from "../src/durable-pack.ts";
import { materializePackedMutationJournal } from "../src/packed-recovery.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { JournalStore } from "../src/journal.ts";
import type { CursorState, OperationDescriptor } from "../src/model.ts";
import { createPiUndoRuntime } from "../src/pi-runtime.ts";
import { fingerprintBytes, QuarantineManager } from "../src/quarantine.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";

const roots: string[] = [];
const runtimes: Awaited<ReturnType<typeof createPiUndoRuntime>>[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(mode: "cleaned" | "pending" | "pack-only" | "mixed-pack" = "cleaned", committed = false) {
	const root = await mkdtemp(join(tmpdir(), "pi-undo-foreign-recovery-"));
	roots.push(root);
	const workspace = join(root, "workspace");
	const sessionDir = join(root, "sessions");
	await Promise.all([mkdir(workspace), mkdir(sessionDir)]);
	const sessionFile = join(sessionDir, "current.jsonl");
	const ownerFile = join(sessionDir, "owner.jsonl");
	const header = { type: "session", id: "current", timestamp: "2026-07-26T00:00:00.000Z", cwd: workspace };
	const ownerHeader = { ...header, id: "owner" };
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
	append({ type: "message", id: "current-leaf", parentId: null, message: { role: "assistant", content: [] } });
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
		active = await createPiUndoRuntime(ctx, api, options);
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
	const paths = mode === "mixed-pack" ? ["file.txt", "other.txt"] : ["file.txt"];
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
	if (mode === "pack-only" || mode === "mixed-pack") {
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
		await appendFile(ownerFile, JSON.stringify({
			type: "custom", id: "owner-cursor", parentId: "owner-before", customType: "pi-undo:cursor", data: cursor,
		}) + "\n");
	}
	return {
		workspace, privateRoot, file, sessionFile, ownerFile, descriptor, journal, mutations, manager, append, notifications,
		get runtime() { return active; },
		start: () => handlers.get("session_start")!({}, context),
		recover: () => commands.get("undo-recover")!("", context),
		command: (name: string) => commands.get(name)!("", context),
	};
}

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
		await writeFile(value.file, "新一轮\n");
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
});
