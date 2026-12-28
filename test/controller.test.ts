import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import { UndoControllerImpl, isCheckpointAfterPending, type ControllerDependencies } from "../src/controller.ts";
import { checkOperation, currentOperationContext, OperationError } from "../src/operation-context.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import type {
	CheckpointRecord,
	CursorState,
	ManifestId,
	OperationDescriptor,
	SessionFileIdentity,
	SnapshotManifest,
} from "../src/model.ts";
import type { RestorePlan } from "../src/restore-engine.ts";

const identity: SessionFileIdentity = { path: "/sessions/pi.jsonl", headerChecksum: "a".repeat(64) };

function manifest(seed: string): SnapshotManifest {
	return {
		schemaVersion: 1,
		manifestId: seed.repeat(64) as ManifestId,
		workspaceIdentity: "/workspace",
		topologyFingerprint: "b".repeat(64),
		coverage: "complete",
		roots: [],
		createdAt: "2026-07-25T00:00:00.000Z",
	};
}

function scopedManifest(seed: string, paths: readonly string[]): SnapshotManifest {
	const base = manifest(seed);
	return { ...base, coverage: `paths:${checksum(canonicalJson([...paths].sort()))}` };
}

function restoredCheckpoint(checkpointId = "restored-checkpoint"): CheckpointRecord {
	const payload = {
		schemaVersion: 1 as const,
		checkpointId,
		runId: `run-${checkpointId}`,
		sessionIdentity: identity,
		startEntryId: `start-${checkpointId}`,
		userEntryId: `user-${checkpointId}`,
		endLeafId: `assistant-${checkpointId}`,
		rawPrompt: "恢复的 prompt",
		beforeManifestId: "a".repeat(64) as ManifestId,
		afterManifestId: "b".repeat(64) as ManifestId,
		changedPaths: ["file.txt"],
	};
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}

function checkpointWithPaths(changedPaths: readonly string[]): CheckpointRecord {
	const checkpoint = restoredCheckpoint();
	const payload = { ...checkpoint, changedPaths: [...changedPaths] };
	const { checksum: _checksum, ...unsigned } = payload;
	return { ...unsigned, checksum: checksum(canonicalJson(unsigned)) };
}

function dependencies(overrides: Partial<ControllerDependencies> = {}): ControllerDependencies & { calls: string[] } {
	const calls: string[] = [];
	let leaf = "assistant-1";
	return {
		calls,
		workspaceIdentity: "/workspace",
		sessionIdentity: identity,
		isAgentIdle: () => true,
		abortAgent: async () => { calls.push("abort"); },
		waitForIdle: async () => { calls.push("idle"); return true; },
		getLogicalLeafId: () => leaf,
		acquireWorkspaceLock: async () => ({ release: async () => {} }),
		findUserEntryAfter: () => "user-1",
		resolveSessionTarget: (action, checkpoint) => action === "undo" ? "assistant-before" : checkpoint.endLeafId,
		navigateSession: async (action, checkpoint) => {
			calls.push("navigate");
			return { cancelled: false, logicalLeafId: action === "undo" ? "assistant-before" : checkpoint.endLeafId };
		},
		restoreSessionLeaf: async () => { calls.push("session-rollback"); return true; },
		resolveTreeTarget: async () => ({
			logicalLeafId: "tree-leaf",
			targetManifestId: "a".repeat(64) as ManifestId,
			undoStack: [],
		}),
		appendControl: async (type) => { calls.push(`entry:${type}`); leaf = `${type}-leaf`; return leaf; },
		appendCursor: async () => { calls.push("cursor"); return { kind: "durable", logicalLeafId: leaf }; },
		capture: async () => { calls.push("capture"); return manifest(calls.filter((item) => item === "capture").length === 1 ? "a" : "c"); },
		changedPaths: async () => ["file.txt"],
		planRestore: async (current, target) => ({
			currentManifestId: current.manifestId,
			targetManifestId: target.manifestId,
			boundaryRoots: ["."],
			deletePaths: [],
			writePaths: ["file.txt"],
			planDigest: checksum(canonicalJson({ current: current.manifestId, target: target.manifestId })),
		}),
		applyRestore: async () => { calls.push("restore"); return { code: "ok", verifiedPaths: 1, totalPaths: 1 }; },
		loadManifest: async (id) => id === "a".repeat(64) ? manifest("a") : manifest("c"),
		recoverPending: async () => ({ kind: "clean", operations: 0 }),
		journal: {
			prepare: async () => { calls.push("prepare"); },
			setPhase: async (_id, phase) => { calls.push(`phase:${phase}`); },
			markCommitted: async () => { calls.push("committed"); },
			loadPending: async () => [],
		},
		clock: () => 0,
		...overrides,
	};
}

describe("UndoController", () => {
	it("后台持久化失败可立即锁定当前 runtime", async () => {
		const controller = new UndoControllerImpl(dependencies());

		expect(controller.history().locked).toBe(false);
		controller.markRecoveryRequired("finalization_failed:operation-1");

		expect(controller.history().locked).toBe(true);
		expect(controller.recoveryReason()).toBe("finalization_failed:operation-1");
		expect(await controller.undo()).toMatchObject({ code: "recovery_required" });
	});

	it("dispose 让出事件循环期间收到迟到的 settled 不再捕获或追加检查点", async () => {
		const capture = vi.fn(async () => manifest("a"));
		const deps = dependencies({ capture });
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("本轮", { streaming: false });
		await controller.beforeAgentStart();
		const disposal = controller.dispose();
		await controller.agentSettled();
		await disposal;
		expect(capture).toHaveBeenCalledOnce();
		expect(deps.calls).not.toContain("entry:pi-undo:checkpoint");
	});

	it("tree 准备事务取消时未确认退出，保留 lease 并拒绝 runtime 重建", async () => {
		const released = vi.fn(async () => {});
		const defaults = dependencies();
		const controller = new UndoControllerImpl(dependencies({
			acquireWorkspaceLock: async () => ({ release: released }),
			journal: {
				...defaults.journal,
				setPhase: async (_id, phase) => {
					if (phase === "ABORTING") throw Object.assign(new Error("未确认退出"), { code: "git_termination_failed" });
				},
			},
		}));
		expect(await controller.beforeTree({ targetLeafId: "tree-leaf" })).toBeUndefined();
		await controller.cancelTree();
		expect(released).not.toHaveBeenCalled();
		expect(controller.history().locked).toBe(true);
		await expect(controller.dispose()).rejects.toThrow("process_exit_unconfirmed");
	});
	it("取消等待检查点的 undo 不会取消仍可完成的本轮检查点", async () => {
		let release!: () => void;
		let enter!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		const controller = new UndoControllerImpl(dependencies({
			prepareDurableRestore: async () => { enter(); await gate; checkOperation(); },
		}), { undoStack: [restoredCheckpoint("上一轮")] });
		await controller.prepareInput("本轮", { streaming: false });
		await controller.beforeAgentStart();
		const settled = controller.agentSettled();
		await entered;
		const undo = controller.undo();
		expect(controller.cancelOperation()).toBe(true);
		try {
			expect((await undo).code).toBe("operation_cancelled");
		} finally {
			release();
			await settled;
		}
		expect(controller.history()).toEqual({ undoCount: 2, redoCount: 0, locked: false });
		expect((await controller.undo()).code).toBe("ok");
	});

	it("捕获预算耗尽等待前向任务停止后才释放锁", async () => {
		const released = vi.fn(async () => {});
		let stopped = false;
		const controller = new UndoControllerImpl(dependencies({
			operationTimeoutMs: 20,
			acquireWorkspaceLock: async () => ({ release: released }),
			capture: async () => {
				const signal = currentOperationContext()!.signal;
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				expect(released).not.toHaveBeenCalled();
				stopped = true;
				checkOperation();
				return manifest("c");
			},
		}), { undoStack: [restoredCheckpoint()] });
		expect((await controller.undo()).code).toBe("operation_timeout");
		expect(stopped).toBe(true);
		expect(released).toHaveBeenCalledOnce();
		expect(controller.history().locked).toBe(false);
	});

	it("会话移动后取消使用独立预算恢复会话和文件，保留原历史", async () => {
		let controller!: UndoControllerImpl;
		const restore = vi.fn(async () => {
			expect(currentOperationContext()!.signal.aborted).toBe(false);
			return { code: "ok" as const, verifiedPaths: 1, totalPaths: 1 };
		});
		const deps = dependencies({
			navigateSession: async () => {
				controller.cancelOperation();
				return { cancelled: false, logicalLeafId: "assistant-before" };
			},
			applyRestore: restore,
		});
		controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint()] });
		expect((await controller.undo()).code).toBe("operation_cancelled");
		expect(restore).toHaveBeenCalledOnce();
		expect(deps.calls).toContain("session-rollback");
		expect(deps.calls).toContain("phase:ABORTED");
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("cursor 已经持久提交时取消不会回滚，继续完成提交", async () => {
		let controller!: UndoControllerImpl;
		const deps = dependencies({
			appendCursor: async () => {
				controller.cancelOperation();
				return { kind: "durable", logicalLeafId: "assistant-before" };
			},
		});
		controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint()] });
		expect((await controller.undo()).code).toBe("ok");
		expect(deps.calls).toContain("committed");
		expect(deps.calls).not.toContain("session-rollback");
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
	});

	it("dispose 等待不可中断的捕获结束再释放锁，之后拒绝新输入", async () => {
		let release!: () => void;
		let enter!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		const released = vi.fn(async () => {});
		const controller = new UndoControllerImpl(dependencies({
			acquireWorkspaceLock: async () => ({ release: released }),
			capture: async () => { enter(); await gate; checkOperation(); return manifest("c"); },
		}), { undoStack: [restoredCheckpoint()] });
		const undo = controller.undo();
		await entered;
		let disposed = false;
		const disposal = controller.dispose().then(() => { disposed = true; });
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(disposed).toBe(false);
			expect(released).not.toHaveBeenCalled();
		} finally {
			release();
			await disposal;
		}
		expect((await undo).code).toBe("operation_cancelled");
		expect(released).toHaveBeenCalledOnce();
		expect(controller.beginInput("稍后输入", { streaming: false })).toEqual({ action: "defer" });
	});

	it("子进程未确认退出时保留 workspace lease，禁止重建或新输入", async () => {
		const released = vi.fn(async () => {});
		const controller = new UndoControllerImpl(dependencies({
			acquireWorkspaceLock: async () => ({ release: released }),
			capture: async () => { throw Object.assign(new Error("未确认退出"), { code: "git_termination_failed" }); },
		}), { undoStack: [restoredCheckpoint()] });
		expect((await controller.undo()).code).toBe("recovery_required");
		expect(released).not.toHaveBeenCalled();
		expect(controller.beginInput("稍后输入", { streaming: false })).toEqual({ action: "defer" });
		await expect(controller.dispose()).rejects.toThrow("process_exit_unconfirmed");
	});

	it("文件恢复取消后补偿失败时保留 recovery 状态", async () => {
		const controller = new UndoControllerImpl(dependencies({
			applyRestore: async () => { throw new OperationError("operation_cancelled", "已取消"); },
			restoreSessionLeaf: async () => false,
		}), { undoStack: [restoredCheckpoint()] });
		expect((await controller.undo()).code).toBe("recovery_required");
		expect(controller.history().locked).toBe(true);
	});
	it("Pi 已空闲而本轮仍在预制检查点时，undo 等待最新轮次且不提前拿锁", async () => {
		// 用 appendControl gate 阻塞 checkpoint entry，让检查点入栈延迟，
		// 模拟大工作区下 settled capture 耗时的场景。
		let enter!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const navigate = vi.fn(dependencies().navigateSession);
		const acquire = vi.fn(dependencies().acquireWorkspaceLock);
		const baseAppendControl = dependencies().appendControl;
		let gatePending = false;
		const deps = dependencies({
			navigateSession: navigate,
			acquireWorkspaceLock: acquire,
			appendControl: async (type, data) => {
				if (type === "pi-undo:checkpoint" && !gatePending) {
					gatePending = true;
					enter();
					await gate;
				}
				return baseAppendControl(type, data);
			},
		});
		const controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint("上一轮")] });
		await controller.prepareInput("最新一轮", { streaming: false });
		await controller.beforeAgentStart();
		const settled = controller.agentSettled();
		await entered;
		const lockCount = acquire.mock.calls.length;
		const undo = controller.undo();
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(navigate).not.toHaveBeenCalled();
			expect(acquire).toHaveBeenCalledTimes(lockCount);
			expect(await controller.prepareInput("后续输入", { streaming: false })).toEqual({ action: "defer" });
		} finally {
			release();
			await settled;
			await undo;
		}
		expect(navigate.mock.calls[0]?.[1].rawPrompt).toBe("最新一轮");
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
	});

	it("完成凭据在 settled 事件触发前存在，避免空闲窗口选中旧检查点", async () => {
		const navigate = vi.fn(dependencies().navigateSession);
		const controller = new UndoControllerImpl(dependencies({ navigateSession: navigate }), {
			undoStack: [restoredCheckpoint("上一轮")],
		});
		await controller.prepareInput("事件尚未到达的新一轮", { streaming: false });
		await controller.beforeAgentStart();
		const undo = controller.undo();
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(navigate).not.toHaveBeenCalled();
		} finally {
			await controller.agentSettled();
			await undo;
		}
		expect(navigate.mock.calls[0]?.[1].rawPrompt).toBe("事件尚未到达的新一轮");
	});

	it("回执收取失败只暂停本轮，不重复收取或退回整树差异", async () => {
		const takeToolWrites = vi.fn(async () => { throw Object.assign(new Error("回执不可用"), { code: "EBUSY" }); });
		const report = vi.fn();
		const deps = dependencies({ takeToolWrites, onSettlement: report });
		const controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint()] });
		await controller.prepareInput("本轮", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		expect(takeToolWrites).toHaveBeenCalledOnce();
		expect(report.mock.calls[0]?.[0]).toMatchObject({ outcome: "failed", failureStage: "settled.writeProof", failureCode: "tool_writes_unavailable" });
		expect(deps.calls).not.toContain("entry:pi-undo:checkpoint");
		expect(await controller.undo()).toMatchObject({ code: "history_paused" });
		expect(deps.calls).not.toContain("navigate");
	});

	it("settled 捕获失败后等待中的 undo 返回 history_paused", async () => {
		let enter!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const navigate = vi.fn(dependencies().navigateSession);
		const controller = new UndoControllerImpl(dependencies({
			navigateSession: navigate,
			captureBaseline: async () => { enter(); await gate; throw new Error("捕获失败"); },
		}), { undoStack: [restoredCheckpoint()] });
		await controller.prepareInput("本轮", { streaming: false });
		await controller.beforeAgentStart();
		const settled = controller.agentSettled();
		await entered;
		const undo = controller.undo();
		release();
		await settled;
		expect((await undo).code).toBe("history_paused");
		expect(navigate).not.toHaveBeenCalled();
	});

	it("settled 捕获失败后 undo 诊断包含阶段、失败类型和规模指标", async () => {
		let enter!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const navigate = vi.fn(dependencies().navigateSession);
		const onSettlement = vi.fn();
		const captureDiagnostic = {
			strategy: "baseline-fallback" as const,
			rootCount: 1,
			directoriesVisited: 240,
			visibleFilesInspected: 12_000,
			baselineProbeFiles: 0,
			cacheHits: 11_500,
			hashFilesPlanned: 500,
			symlinksPlanned: 0,
			hashCommandsPlanned: 2,
			hashBytesPlanned: 8_000_000,
			ignoredFiles: 0,
			failureName: "SnapshotStoreError",
			failureCode: "manifest_invalid",
		};
		const controller = new UndoControllerImpl(dependencies({
			navigateSession: navigate,
			onSettlement,
			captureBaseline: async (_baseline, onDiagnostics) => {
				enter();
				await gate;
				onDiagnostics?.(captureDiagnostic);
				throw Object.assign(new Error("捕获失败"), { name: "SnapshotStoreError", code: "manifest_invalid" });
			},
		}), { undoStack: [restoredCheckpoint()] });
		await controller.prepareInput("本轮", { streaming: false });
		await controller.beforeAgentStart();
		const settled = controller.agentSettled();
		await entered;
		const undo = controller.undo();
		release();
		await settled;
		const result = await undo;

		expect(result.code).toBe("history_paused");
		expect(result.settlement).toMatchObject({
			outcome: "failed",
			failureStage: "settled.capture",
			failureName: "SnapshotStoreError",
			failureCode: "manifest_invalid",
			captures: [captureDiagnostic],
			timings: expect.arrayContaining([expect.objectContaining({ phase: "settled.capture" })]),
		});
		expect(onSettlement).toHaveBeenCalledWith(result.settlement, undefined);
		const repeated = await controller.undo();
		expect(repeated.settlement).toEqual(result.settlement);
		expect(navigate).not.toHaveBeenCalled();
	});

	it("settled 期间原生 tree 取消，普通输入暂存", async () => {
		// 用 captureBaseline gate 阻塞 settled 的关键路径（capture → changedPaths → checkpoint），
		// 让 settling 保持 truthy，验证 tree 取消和输入 defer 行为。
		let enter!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const controller = new UndoControllerImpl(dependencies({
			captureBaseline: async () => { enter(); await gate; return manifest("c"); },
		}));
		await controller.prepareInput("本轮", { streaming: false });
		await controller.beforeAgentStart();
		const settled = controller.agentSettled();
		await entered;
		try {
			expect(await controller.beforeTree({ targetLeafId: "target" })).toEqual({ cancel: true });
			expect(controller.beginInput("新输入", { streaming: false })).toEqual({ action: "defer" });
		} finally {
			release();
			await settled;
			await controller.cancelTree();
		}
	});
	it("session_start 可注入已验证的 undo/redo frontier", async () => {
		const undoCheckpoint = restoredCheckpoint("undo-restored");
		const redoCheckpoint = restoredCheckpoint("redo-restored");
		const deps = dependencies();
		const controller = new UndoControllerImpl(deps, {
			undoStack: [undoCheckpoint],
			redoStack: [{ checkpoint: redoCheckpoint, targetManifestId: "d".repeat(64) as ManifestId }],
		});

		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
		expect((await controller.redo()).code).toBe("ok");
	});

	it("session_start 自动恢复已验证 journal，只有冲突结果才锁住历史", async () => {
		const recoveredDeps = dependencies({
			recoverPending: async () => ({ kind: "recovered", operations: 1 }),
		} as any);
		const recovered = new UndoControllerImpl(recoveredDeps);
		await recovered.recover();
		expect(recovered.history().locked).toBe(false);

		const lockedDeps = dependencies({
			recoverPending: async () => ({ kind: "locked", reason: "cursor_conflict", operations: 0 }),
		} as any);
		const locked = new UndoControllerImpl(lockedDeps);
		await locked.recover();
		expect(locked.history().locked).toBe(true);
	});

	it("locked 状态优先于空栈，并透传稳定 recovery reason", async () => {
		const controller = new UndoControllerImpl(dependencies(), {
			locked: true,
			recoveryReason: "cursor_conflict",
		});

		expect(await controller.undo()).toEqual({
			code: "recovery_required",
			changedFiles: 0,
			message: "cursor_conflict",
		});
		expect(await controller.redo()).toEqual({
			code: "recovery_required",
			changedFiles: 0,
			message: "cursor_conflict",
		});
		expect(await controller.prepareInput("继续输入", { streaming: false })).toEqual({ action: "continue" });
	});

	it("首次 recovery reason 保留，异常文本截断并清理控制字符", async () => {
		const first = new UndoControllerImpl(dependencies({
			recoverPending: async () => ({ kind: "locked", reason: "later_reason", operations: 0 }),
		}), {
			locked: true,
			recoveryReason: "first_reason",
		});
		await first.recover();
		expect(first.recoveryReason()).toBe("first_reason");

		const rawReason = `${"x".repeat(140)}\nsecret`;
		const truncated = new UndoControllerImpl(dependencies({
			recoverPending: async () => ({ kind: "locked", reason: rawReason, operations: 0 }),
		}));
		await truncated.recover();
		expect(truncated.recoveryReason()).toBe(rawReason.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 120));
	});

	it("workspace lock 获取失败返回 busy，不进入 recovery lock", async () => {
		const deps = dependencies({
			acquireWorkspaceLock: async () => { throw new Error("workspace lock busy"); },
		});
		const controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint()] });

		expect(await controller.undo()).toEqual({ code: "busy", changedFiles: 0 });
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		expect(controller.recoveryReason()).toBeUndefined();
	});

	it("第二个并发 undo 返回 busy，首个操作完成后正常提交", async () => {
		let markCaptureStarted: (() => void) | undefined;
		let releaseCapture: (() => void) | undefined;
		const captureStarted = new Promise<void>((resolve) => { markCaptureStarted = resolve; });
		const captureGate = new Promise<void>((resolve) => { releaseCapture = resolve; });
		const deps = dependencies({
			capture: async () => {
				markCaptureStarted!();
				await captureGate;
				return manifest("c");
			},
		});
		const controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint()] });

		const undo = controller.undo();
		await captureStarted;
		expect(await controller.undo()).toEqual({ code: "busy", changedFiles: 0 });
		releaseCapture!();
		expect((await undo).code).toBe("ok");
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
	});

	it("没有 checkpoint 的 undo/redo 是 noop，且不会快照或恢复", async () => {
		const deps = dependencies();
		const controller = new UndoControllerImpl(deps);

		expect(await controller.undo()).toMatchObject({ code: "noop" });
		expect(await controller.redo()).toMatchObject({ code: "noop" });
		expect(deps.calls).toEqual([]);
	});

	it("流式期间空 redo 立即 noop，不中断当前 Agent", async () => {
		const deps = dependencies({ isAgentIdle: () => false });
		const controller = new UndoControllerImpl(deps);

		expect(await controller.redo()).toEqual({ code: "noop", changedFiles: 0 });
		expect(deps.calls).toEqual([]);
	});

	it("空 changedPaths 的 undo/redo 只提交 session 事务且不访问 workspace", async () => {
		const prepared: Array<{ descriptor: OperationDescriptor; plan: RestorePlan }> = [];
		const failWorkspaceCall = vi.fn(async () => { throw new Error("workspace fast path 不应调用"); });
		const base = dependencies();
		const deps = dependencies({
			capture: failWorkspaceCall,
			loadManifest: failWorkspaceCall,
			planRestore: failWorkspaceCall,
			applyRestore: failWorkspaceCall,
			journal: {
				...base.journal,
				prepare: async (descriptor, plan) => {
					prepared.push({ descriptor, plan: plan as RestorePlan });
				},
			},
		});
		const controller = new UndoControllerImpl(deps, {
			undoStack: [checkpointWithPaths([])],
		});

		expect(await controller.undo()).toMatchObject({ code: "ok", changedFiles: 0 });
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
		expect(await controller.redo()).toMatchObject({ code: "ok", changedFiles: 0 });
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		expect(failWorkspaceCall).not.toHaveBeenCalled();
		expect(prepared).toHaveLength(2);
		expect(prepared.map(({ descriptor }) => ({
			target: descriptor.targetManifestId[0],
			rollback: descriptor.rollbackManifestId[0],
			scopePaths: descriptor.scopePaths,
		}))).toEqual([
			{ target: "a", rollback: "b", scopePaths: [] },
			{ target: "b", rollback: "a", scopePaths: [] },
		]);
		for (const { descriptor, plan } of prepared) {
			expect(plan).toMatchObject({
				currentManifestId: descriptor.rollbackManifestId,
				targetManifestId: descriptor.targetManifestId,
				boundaryRoots: [],
				deletePaths: [],
				writePaths: [],
				scopePaths: [],
			});
			expect(descriptor.planDigest).toBe(plan.planDigest);
		}
	});

	it("空 changedPaths 的 cursor volatile 只补偿 session leaf", async () => {
		const failWorkspaceCall = vi.fn(async () => { throw new Error("workspace fast path 不应调用"); });
		const deps = dependencies({
			capture: failWorkspaceCall,
			loadManifest: failWorkspaceCall,
			planRestore: failWorkspaceCall,
			applyRestore: failWorkspaceCall,
			appendCursor: async () => ({ kind: "volatile", reason: "no durable session" }),
		});
		const controller = new UndoControllerImpl(deps, {
			undoStack: [checkpointWithPaths([])],
		});

		expect(await controller.undo()).toMatchObject({ code: "restore_failed_safe", changedFiles: 0 });
		expect(failWorkspaceCall).not.toHaveBeenCalled();
		expect(deps.calls).toContain("session-rollback");
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("undo/redo 事务期间将新输入标记为 defer，事务完成后恢复正常", async () => {
		let releaseCapture: (() => void) | undefined;
		let captureStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => { captureStarted = resolve; });
		const captureGate = new Promise<void>((resolve) => { releaseCapture = resolve; });
		const deps = dependencies({
			capture: async () => {
				captureStarted!();
				await captureGate;
				return manifest("c");
			},
		});
		const controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint()] });

		const undo = controller.undo();
		await started;
		expect(await controller.prepareInput("下一项任务", { streaming: false })).toEqual({ action: "defer" });
		releaseCapture!();
		expect((await undo).code).toBe("ok");
		expect(await controller.prepareInput("下一项任务", { streaming: true })).toEqual({ action: "continue" });
	});

	it("正常 run 只在 idle 输入建立 baseline，并在 settled 后持久化 checkpoint", async () => {
		const deps = dependencies();
		const controller = new UndoControllerImpl(deps);

		expect(await controller.prepareInput("修复文件", { streaming: false })).toEqual({ action: "continue" });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(deps.calls).toEqual(["capture", "entry:pi-undo:start", "capture", "entry:pi-undo:checkpoint"]);
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("自然 settled 预制双向 restore，中断后立即 undo 只预制当前方向并撤销最新 run", async () => {
		const prepared: string[] = [];
		let captures = 0;
		let controller!: UndoControllerImpl;
		const deps = dependencies({
			isAgentIdle: () => false,
			waitForIdle: async () => {
				deps.calls.push("idle");
				await controller.agentSettled();
				return true;
			},
			capture: async () => {
				captures += 1;
				deps.calls.push("capture");
				return manifest(captures === 1 ? "a" : "c");
			},
			prepareDurableRestore: async (current, target) => {
				prepared.push(`${current.manifestId[0]}->${target.manifestId[0]}`);
			},
		});
		controller = new UndoControllerImpl(deps);
		await controller.prepareInput("被中断的 run", { streaming: false });
		await controller.beforeAgentStart();
		deps.calls.length = 0;
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => {
			now += 100;
			return now;
		});

		const result = await controller.undo();
		clock.mockRestore();

		expect(result).toMatchObject({ code: "ok", refillPrompt: "被中断的 run" });
		expect(prepared).toEqual(["c->a"]);
		expect(deps.calls.slice(0, 4)).toEqual(["abort", "idle", "capture", "entry:pi-undo:checkpoint"]);
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
		expect(result.timings).toEqual(expect.arrayContaining([
			expect.objectContaining({ phase: "settled.capture", durationMs: 100 }),
			expect.objectContaining({ phase: "settled.changedPaths", durationMs: 100 }),
			expect.objectContaining({ phase: "settled.checkpoint", durationMs: 100 }),
		]));
	});

	it("没有待执行 undo 时 settled 先完成 undo 预制，redo 预制在后台完成", async () => {
		const prepared: string[] = [];
		let releaseRedo!: () => void;
		let redoStarted!: () => void;
		const redoReady = new Promise<void>((resolve) => { redoStarted = resolve; });
		const deps = dependencies({
			prepareDurableRestore: async (current, target) => {
				if (current.manifestId[0] === "a") {
					redoStarted();
					await new Promise<void>((resolve) => { releaseRedo = resolve; });
				}
				prepared.push(`${current.manifestId[0]}->${target.manifestId[0]}`);
			},
		});
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("正常 run", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		expect(prepared).toEqual(["c->a"]);
		await redoReady;
		releaseRedo();
		await controller.dispose();
		expect(prepared.sort()).toEqual(["a->c", "c->a"]);
	});

	it("normal run 的 before/after capture 均在 workspace lease 内完成", async () => {
		const deps = dependencies({
			acquireWorkspaceLock: async () => {
				deps.calls.push("lock");
				return { release: async () => { deps.calls.push("unlock"); } };
			},
		} as any);
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(deps.calls).toEqual([
			"lock", "capture", "unlock", "entry:pi-undo:start",
			"lock", "capture", "unlock", "entry:pi-undo:checkpoint",
		]);
	});

	it("settled 无变化时复用 captureBaseline 且保持 workspace lock", async () => {
		const deps = dependencies({
			acquireWorkspaceLock: async () => {
				deps.calls.push("lock");
				return { release: async () => { deps.calls.push("unlock"); } };
			},
			captureBaseline: async (baseline) => {
				deps.calls.push("captureBaseline");
				return baseline;
			},
			changedPaths: async (before, after) => {
				expect(after).toBe(before);
				return [];
			},
		});
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("只读 run", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(deps.calls).toEqual([
			"lock", "capture", "unlock", "entry:pi-undo:start",
			"lock", "captureBaseline", "unlock", "entry:pi-undo:checkpoint",
		]);
		const checkpoint = controller.listCheckpoints().at(-1);
		expect(checkpoint?.beforeManifestId).toBe(checkpoint?.afterManifestId);
		expect(checkpoint?.changedPaths).toEqual([]);
	});

	it("settled 有变化时使用 captureBaseline 返回的新 manifest", async () => {
		const deps = dependencies({
			captureBaseline: async () => {
				deps.calls.push("captureBaseline");
				return manifest("c");
			},
			changedPaths: async (before, after) => {
				expect(before.manifestId).toBe("a".repeat(64));
				expect(after.manifestId).toBe("c".repeat(64));
				return ["file.txt"];
			},
		});
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("改文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(deps.calls.filter((item) => item === "capture")).toEqual(["capture"]);
		expect(deps.calls).toContain("captureBaseline");
		const checkpoint = controller.listCheckpoints().at(-1);
		expect(checkpoint?.beforeManifestId).toBe("a".repeat(64));
		expect(checkpoint?.afterManifestId).toBe("c".repeat(64));
		expect(checkpoint?.changedPaths).toEqual(["file.txt"]);
	});

	it("restore 后的 racy-clean 窗口内 settled 跳过 baseline 探测", async () => {
		const seen: Array<boolean | undefined> = [];
		const deps = dependencies({
			captureBaseline: async (baseline, _onDiagnostics, _onTiming, options) => {
				seen.push(options?.skipBaselineProbe);
				return baseline;
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		// /undo 命令自身不产生 settled 捕获；紧接着的下一条 prompt 才消费 target baseline。
		await controller.prepareInput("/undo", { streaming: false });
		expect((await controller.undo()).code).toBe("ok");
		await controller.prepareInput("继续修复", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(seen.at(-1)).toBe(true);
	});

	it("旧适配器没有 captureBaseline 时 settled 回退完整 capture", async () => {
		const deps = dependencies();
		expect(deps.captureBaseline).toBeUndefined();
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("兼容旧适配器", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(deps.calls.filter((item) => item === "capture")).toHaveLength(2);
		expect(controller.listCheckpoints().at(-1)?.afterManifestId).toBe("c".repeat(64));
	});

	it("settled 的 captureBaseline 抛错写 barrier 并释放 lock", async () => {
		const deps = dependencies({
			acquireWorkspaceLock: async () => {
				deps.calls.push("lock");
				return { release: async () => { deps.calls.push("unlock"); } };
			},
			captureBaseline: async () => {
				deps.calls.push("captureBaseline");
				throw new Error("baseline failed");
			},
		});
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("失败轮", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(await controller.undo()).toMatchObject({ code: "history_paused", changedFiles: 0 });
		expect(deps.calls).toEqual([
			"lock", "capture", "unlock", "entry:pi-undo:start",
			"lock", "captureBaseline", "unlock", "entry:pi-undo:barrier",
		]);
	});

	it("checkpoint 使用 start entry 后实际持久化的 user entry", async () => {
		let checkpointData: unknown;
		const deps = dependencies({
			appendControl: async (type, data) => {
				if (type === "pi-undo:checkpoint") checkpointData = data;
				return type === "pi-undo:start" ? "start-1" : "checkpoint-entry";
			},
		}) as ControllerDependencies & {
			calls: string[];
			findUserEntryAfter(startEntryId: string): string | null;
		};
		deps.findUserEntryAfter = (startEntryId) => startEntryId === "start-1" ? "user-1" : null;
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(checkpointData).toMatchObject({ startEntryId: "start-1", userEntryId: "user-1" });
	});

	it("快速输入路径先放行用户消息，message_end 后才提交 start entry", async () => {
		let releaseCapture!: () => void;
		let markCaptureStarted!: () => void;
		const captureStarted = new Promise<void>((resolve) => { markCaptureStarted = resolve; });
		const captureGate = new Promise<void>((resolve) => { releaseCapture = resolve; });
		const deps = dependencies({
			capture: async () => {
				markCaptureStarted();
				await captureGate;
				return manifest("a");
			},
		});
		const controller = new UndoControllerImpl(deps);

		expect(controller.beginInput!("快速输入", { streaming: false })).toEqual({ action: "continue" });
		await captureStarted;
		await controller.beforeAgentStart();
		expect(deps.calls).not.toContain("entry:pi-undo:start");

		const commit = controller.commitInput!();
		await Promise.resolve();
		expect(deps.calls).not.toContain("entry:pi-undo:start");
		releaseCapture();
		await commit;
		expect(deps.calls).toContain("entry:pi-undo:start");
	});

	it("beginInput 返回前不启动捕获，避免输入事件同步占用事件循环", async () => {
		let captureStarted = false;
		const controller = new UndoControllerImpl(dependencies({
			capture: async () => {
				captureStarted = true;
				return manifest("a");
			},
		}));

		expect(controller.beginInput!("先响应按键", { streaming: false })).toEqual({ action: "continue" });
		expect(captureStarted).toBe(false);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(captureStarted).toBe(false);
		await controller.commitInput!();
		expect(captureStarted).toBe(true);
	});

	it("首个可写工具的输入基线只捕获工具范围，不扫描整个工作区", async () => {
		const capture = vi.fn(async (_paths?: readonly string[]) => manifest("a"));
		const controller = new UndoControllerImpl(dependencies({
			requiresToolProof: () => true,
			capture,
			captureSessionOnly: async () => manifest("s"),
		}));

		expect(controller.beginInput("改一个文件", { streaming: false })).toEqual({ action: "continue" });
		await controller.commitInput();
		await controller.beforeAgentStart();
		await controller.beforeFileTool(undefined, ["src/file.ts"]);

		expect(capture).toHaveBeenCalledTimes(1);
		expect(capture).toHaveBeenCalledWith(["src/file.ts"]);
		await controller.dispose();
	});

	it.each([false, true])("取消首个预检仍等在途读取释放锁，空清单失败也不误撤上一轮（失败=%s）", async (failEmpty) => {
		let release!: () => void, entered!: (signal: AbortSignal) => void;
		const gate = new Promise<void>(r => { release = r; });
		const ready = new Promise<AbortSignal>(r => { entered = r; });
		const unlock = vi.fn(async () => {});
		const empty = vi.fn(async () => {
			if (failEmpty) throw new Error("空清单无法落盘");
			return manifest("e");
		});
		const deps = dependencies({
			requiresToolProof: () => true, captureSessionOnly: empty,
			takeToolWrites: async () => ({ files: new Map(), versions: new Map(), opaque: false }),
			acquireWorkspaceLock: async () => ({ release: unlock }),
			captureObservedInput: async () => {
				entered(currentOperationContext()!.signal);
				await gate;
				return manifest("a");
			},
		});
		const controller = new UndoControllerImpl(deps, { undoStack: [checkpointWithPaths([])] });
		try {
			controller.beginInput("不应跳过本轮", { streaming: false });
			await controller.commitInput();
			const tool = new AbortController();
			const waiting = controller.beforeFileTool(tool.signal);
			const signal = await ready;
			tool.abort(); await waiting;
			expect(signal.aborted).toBe(false);
			const undo = controller.undo(), settled = controller.agentSettled();
			await vi.waitFor(() => expect(signal.aborted).toBe(true));
			expect(unlock).not.toHaveBeenCalled();
			expect(empty).not.toHaveBeenCalled();
			expect(deps.calls).not.toContain("navigate");
			release(); await settled;
			expect(await undo).toMatchObject(failEmpty ? { code: "capture_failed" } : { code: "ok", refillPrompt: "不应跳过本轮" });
			expect(unlock.mock.invocationCallOrder[0]).toBeLessThan(empty.mock.invocationCallOrder[0]!);
			expect(controller.history()).toEqual({ undoCount: 1, redoCount: failEmpty ? 0 : 1, locked: false });
		} finally { release(); await controller.dispose(); }
	});

	it.each(["已放行", "有未核验项", "版本发布中"])("首个预检%s时，结算不能取消共享的文件基线", async (state) => {
		let release!: () => void, entered!: (signal: AbortSignal) => void;
		const gate = new Promise<void>(r => { release = r; });
		const ready = new Promise<AbortSignal>(r => { entered = r; });
		const empty = vi.fn(async () => manifest("e"));
		const controller = new UndoControllerImpl(dependencies({
			requiresToolProof: () => true, captureSessionOnly: empty,
			takeToolWrites: async () => ({ files: new Map(), versions: new Map(), opaque: false,
				...(state === "有未核验项" ? { unverified: new Set(["a"]) } : {}),
				...(state === "版本发布中" ? { versionsReady: gate } : {}),
			}),
			captureObservedInput: async (_, observed) => {
				if (state === "已放行") observed();
				entered(currentOperationContext()!.signal);
				await gate;
				return manifest("a");
			},
		}));
		try {
			controller.beginInput("不能放弃基线", { streaming: false });
			await controller.commitInput();
			const tool = new AbortController();
			const waiting = controller.beforeFileTool(tool.signal);
			const signal = await ready;
			if (state !== "已放行") tool.abort();
			await waiting;
			const settled = controller.agentSettled();
			await new Promise<void>(r => setImmediate(r));
			expect(signal.aborted).toBe(false);
			release(); await settled;
			expect(empty).not.toHaveBeenCalled();
			expect(controller.listCheckpoints().at(-1)?.beforeManifestId).toBe(manifest("a").manifestId);
		} finally { release(); await controller.dispose(); }
	});

	it.each([false, true])("取消输入后立即返回，后台结算保留本轮归属（失败=%s）", async (failLateCapture) => {
		let release!: () => void;
		let entered!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const ready = new Promise<void>((resolve) => { entered = resolve; });
		const released = vi.fn(async () => {});
		let captureSignal: AbortSignal | undefined;
		let captures = 0;
		const onProgress = vi.fn();
		const deps = dependencies({
			onProgress, acquireWorkspaceLock: async () => ({ release: released }),
			capture: async () => {
				captures += 1;
				if (captures === 1) {
					captureSignal = currentOperationContext()?.signal;
					entered();
					// 模拟尚不能立即退出的文件系统调用，验证前台返回与后台清理分离。
					await gate;
					if (failLateCapture) throw new Error("迟到的快照失败");
					return manifest("a");
				}
				return manifest(captures === 2 ? "b" : "c");
			},
		});
		const checkpoint = restoredCheckpoint();
		const controller = new UndoControllerImpl(deps, {
			undoStack: [checkpoint],
			redoStack: [{ checkpoint, targetManifestId: manifest("c").manifestId }],
		});
		try {
			controller.beginInput("取消的输入", { streaming: false });
			await controller.beforeAgentStart();
			const abort = new AbortController();
			let committed = false;
			const commit = controller.commitInput(abort.signal).then(() => { committed = true; });
			await ready;
			abort.abort();
			await vi.waitFor(() => expect(committed).toBe(true));
			await commit;
			expect(captureSignal?.aborted).toBe(false);
			expect(released).not.toHaveBeenCalled();
			expect(deps.calls).toContain("entry:pi-undo:start");
			expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
			const settled = controller.agentSettled();
			expect(controller.beginInput("下一轮", { streaming: false })).toEqual({ action: "defer" });
			let undone = false;
			const undo = controller.undo().then((result) => { undone = true; return result; });
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(undone).toBe(false);
			expect(deps.calls).not.toContain("navigate");
			expect(onProgress).toHaveBeenCalledWith("inputCapture");
			expect(onProgress).not.toHaveBeenCalledWith("checkpoint");
			release();
			await settled;
			const result = await undo;
			expect(onProgress).toHaveBeenCalledWith("checkpoint");
			if (failLateCapture) {
				expect(controller.captureFailed()).toBe(true);
				expect(result.code).toBe("history_paused");
				expect(deps.calls).toContain("entry:pi-undo:barrier");
				expect(deps.calls).not.toContain("navigate");
			} else {
				expect(result).toMatchObject({ code: "ok", refillPrompt: "取消的输入" });
				expect(controller.history()).toEqual({ undoCount: 1, redoCount: 1, locked: false });
			}

			// 结算完成才接受下一轮，不能把取消输入的快照或失败状态带过去。
			expect(controller.beginInput("下一轮", { streaming: false })).toEqual({ action: "continue" });
			await controller.commitInput(new AbortController().signal);
			expect(controller.captureFailed()).toBe(false);
			await controller.agentSettled();
			expect(controller.listCheckpoints().at(-1)?.rawPrompt).toBe("下一轮");
			expect(controller.history()).toEqual({ undoCount: failLateCapture ? 1 : 2, redoCount: 0, locked: false });
		} finally {
			release();
			await controller.dispose();
		}
	});

	it("message_end 前已取消的输入仍记录边界并在后台生成检查点", async () => {
		const capture = vi.fn(async () => manifest("a"));
		const deps = dependencies({ capture });
		const controller = new UndoControllerImpl(deps);
		const abort = new AbortController();
		abort.abort();
		try {
			controller.beginInput("已按 Esc", { streaming: false });
			await controller.commitInput(abort.signal);
			expect(capture).not.toHaveBeenCalled();
			expect(deps.calls).toEqual(["entry:pi-undo:start"]);
			await controller.agentSettled();
			expect(capture).toHaveBeenCalled();
			expect(controller.listCheckpoints().at(-1)?.rawPrompt).toBe("已按 Esc");
			expect(controller.captureFailed()).toBe(false);
			expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		} finally {
			await controller.dispose();
		}
	});

	it("输入基线已就绪时 Esc 仍提交正常检查点而不丢弃 staged", async () => {
		const released = vi.fn(async () => {});
		const controller = new UndoControllerImpl(dependencies({
			acquireWorkspaceLock: async () => ({ release: released }),
		}));
		const abort = new AbortController();
		abort.abort();
		try {
			controller.beginInput("基线已就绪", { streaming: false });
			// 等到捕获释放锁、其微任务完成，基线已就绪但尚未提交用户消息。
			await vi.waitFor(() => expect(released).toHaveBeenCalledOnce());
			await new Promise<void>((resolve) => setImmediate(resolve));
			await controller.commitInput(abort.signal);
			await controller.agentSettled();
			expect(controller.listCheckpoints().at(-1)?.rawPrompt).toBe("基线已就绪");
			expect((await controller.undo()).refillPrompt).toBe("基线已就绪");
		} finally {
			await controller.dispose();
		}
	});

	it.each(["missing", "throw"] as const)("取消输入的 start 写入失败时锁定并留下持久化屏障（%s）", async (failure) => {
		const base = dependencies();
		const append = vi.fn(async (type: string, data?: unknown) => {
			if (type === "pi-undo:start") {
				if (failure === "throw") throw new Error("写入 start 失败");
				return null;
			}
			return base.appendControl(type, data);
		});
		const controller = new UndoControllerImpl(dependencies({ appendControl: append }), { undoStack: [restoredCheckpoint()] });
		const abort = new AbortController();
		abort.abort();
		try {
			controller.beginInput("取消输入", { streaming: false });
			await controller.commitInput(abort.signal);
			await controller.agentSettled();
			expect((await controller.undo()).code).toBe("recovery_required");
			expect(append).toHaveBeenCalledWith("pi-undo:barrier", {
				reason: failure === "throw" ? "start_entry_append_failed" : "start_entry_missing",
			});
		} finally {
			await controller.dispose();
		}
	});

	it("等待共享预热时取消输入，后台仍复用预热基线结算本轮", async () => {
		let release!: () => void;
		let entered!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const ready = new Promise<void>((resolve) => { entered = resolve; });
		const capture = vi.fn(async () => { entered(); await gate; return manifest("a"); });
		const captureBaseline = vi.fn(async (baseline: SnapshotManifest) => baseline);
		const controller = new UndoControllerImpl(dependencies({ capture, captureBaseline }));
		try {
			controller.warmUp();
			await ready;
			controller.beginInput("取消预热等待", { streaming: false });
			const abort = new AbortController();
			let committed = false;
			const commit = controller.commitInput(abort.signal).then(() => { committed = true; });
			await new Promise<void>((resolve) => setImmediate(resolve));
			abort.abort();
			await vi.waitFor(() => expect(committed).toBe(true));
			await commit;
			const settled = controller.agentSettled();
			expect(controller.beginInput("后续输入", { streaming: false })).toEqual({ action: "defer" });
			release();
			await settled;
			expect(capture).toHaveBeenCalledOnce();
			expect(captureBaseline).toHaveBeenCalledTimes(2);
			expect(controller.captureFailed()).toBe(false);
			expect(controller.listCheckpoints().at(-1)?.rawPrompt).toBe("取消预热等待");
			expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		} finally {
			release();
			await controller.dispose();
		}
	});

	it("输入前快照遇到暂态捕获失败时重试一次", async () => {
		let captures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				if (captures === 1) {
					throw Object.assign(
						new Error("git:hash-object 退出码为 128: index.lock 暂时存在"),
						{ name: "SnapshotStoreError", code: "capture_failed" },
					);
				}
				return manifest("a");
			},
		});
		const controller = new UndoControllerImpl(deps);

		expect(await controller.prepareInput("重试输入前快照", { streaming: false })).toEqual({ action: "continue" });
		expect(captures).toBe(2);
		expect(controller.captureFailed()).toBe(false);
	});

	it("before capture 失败时放行输入且不记录历史", async () => {
		const deps = dependencies({ capture: async () => { throw new Error("snapshot failed"); } });
		const controller = new UndoControllerImpl(deps);

		expect(await controller.prepareInput("继续", { streaming: true })).toEqual({ action: "continue" });
		expect(await controller.prepareInput("新的", { streaming: false })).toEqual({ action: "continue" });
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
	});

	it("warmUp 后台预热不产生历史，prompt capture 会先等预热完成", async () => {
		const events: string[] = [];
		let captures = 0;
		const deps = dependencies({
			acquireWorkspaceLock: async () => {
				events.push("acquire");
				return { release: async () => { events.push("release"); } };
			},
			capture: async () => {
				captures += 1;
				events.push(`capture:${captures}`);
				return manifest(captures === 1 ? "a" : "c");
			},
		});
		const controller = new UndoControllerImpl(deps);

		controller.warmUp();
		await new Promise((resolve) => setImmediate(resolve));

		expect(captures).toBe(1);
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });
		expect(controller.captureFailed()).toBe(false);

		await controller.prepareInput("预热后的首条 prompt", { streaming: false });

		expect(captures).toBe(2);
		expect(events.filter((event) => event.startsWith("capture:"))).toEqual(["capture:1", "capture:2"]);
		expect(events.indexOf("release")).toBeLessThan(events.lastIndexOf("acquire"));
	});

	it.each([false, true])("正式输入接手尚未读盘的预热（预热已开始等锁=%s）", async (waitingForLock) => {
		let entered!: () => void, release!: () => void;
		const enteredLock = new Promise<void>((resolve) => { entered = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const unlock = vi.fn(async () => {});
		const acquireWorkspaceLock = vi.fn(async () => { entered(); await gate; return { release: unlock }; });
		const capture = vi.fn(async () => manifest("a"));
		const captureBaseline = vi.fn(async (baseline: SnapshotManifest) => baseline);
		const controller = new UndoControllerImpl(dependencies({ acquireWorkspaceLock, capture, captureBaseline }));
		try {
			controller.warmUp();
			if (waitingForLock) await enteredLock;
			controller.beginInput("立即输入", { streaming: false });
			release();
			await controller.commitInput();
			expect(capture).toHaveBeenCalledOnce();
			expect(captureBaseline).not.toHaveBeenCalled();
			expect(unlock).toHaveBeenCalledTimes(waitingForLock ? 2 : 1);
			expect(controller.captureFailed()).toBe(false);
		} finally { release(); await controller.dispose(); }
	});

	it("warmUp baseline 命中时首条 prompt 不重复完整 capture", async () => {
		let captures = 0;
		let baselineCaptures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				return manifest("a");
			},
			captureBaseline: async (baseline) => {
				baselineCaptures += 1;
				return baseline;
			},
		});
		const controller = new UndoControllerImpl(deps);

		controller.warmUp();
		await vi.waitFor(() => expect(captures).toBe(1));
		await controller.prepareInput("复用 baseline", { streaming: false });

		expect(captures).toBe(1);
		expect(baselineCaptures).toBe(1);
		expect(controller.captureFailed()).toBe(false);
	});

	it("并发 recover 只执行一次并共享结果", async () => {
		let calls = 0;
		let releaseRecovery!: () => void;
		const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve; });
		const deps = dependencies({
			recoverPending: async () => {
				calls += 1;
				await recoveryGate;
				return { kind: "clean" as const, operations: 0 };
			},
		});
		const controller = new UndoControllerImpl(deps);

		const first = controller.recover();
		const second = controller.recover();
		expect(calls).toBe(1);
		releaseRecovery();
		await Promise.all([first, second]);
		expect(calls).toBe(1);
	});

	it("warmUp 失败静默且不设置 captureFailed，后续 capture 正常进行", async () => {
		let captures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				if (captures === 1) throw new Error("warmup failed");
				return manifest("a");
			},
		});
		const controller = new UndoControllerImpl(deps);

		controller.warmUp();
		await new Promise((resolve) => setImmediate(resolve));

		expect(captures).toBe(1);
		expect(controller.captureFailed()).toBe(false);
		expect(await controller.prepareInput("正常轮", { streaming: false })).toEqual({ action: "continue" });
		expect(captures).toBe(2);
		expect(controller.captureFailed()).toBe(false);
	});

	it("输入前快照失败时 fail-open 且 captureFailed 可观测，成功后复位", async () => {
		let captures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				if (captures === 1) throw new Error("EPERM: operation not permitted, fsync");
				return manifest("a");
			},
		});
		const controller = new UndoControllerImpl(deps);

		expect(await controller.prepareInput("失败轮", { streaming: false })).toEqual({ action: "continue" });
		expect(controller.captureFailed()).toBe(true);
		expect(controller.captureFailureReason()).toContain("fsync");
		// 快照失败时 staged 未建立，settled 不应产生 checkpoint。
		await controller.beforeAgentStart();
		await controller.agentSettled();
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: false });

		expect(await controller.prepareInput("恢复轮", { streaming: false })).toEqual({ action: "continue" });
		expect(controller.captureFailed()).toBe(false);
		expect(controller.captureFailureReason()).toBeUndefined();
	});

	it("输入前快照失败不清空已有历史，也不强制等待新检查点", async () => {
		let captures = 0;
		const deps = dependencies({ capture: async () => {
			captures += 1;
			if (captures === 1) throw new Error("Git 命令超时");
			return manifest("c");
		} });
		const controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint("上一轮")] });

		expect(await controller.prepareInput("失败轮", { streaming: false })).toEqual({ action: "continue" });
		expect(controller.captureFailed()).toBe(true);
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		expect(controller.isHistoryPaused()).toBe(false);
		expect(deps.calls).not.toContain("entry:pi-undo:barrier");
		expect((await controller.undo()).code).toBe("ok");
	});

	it("有写入回执但输入基线失败且本轮无写入时保留已有历史", async () => {
		const emptyWrites = { files: new Map(), versions: new Map(), opaque: false };
		const deps = dependencies({
			requiresToolProof: () => true,
			captureSessionOnly: async () => { throw new Error("Git 命令超时"); },
			takeToolWrites: async () => emptyWrites,
		});
		const controller = new UndoControllerImpl(deps, { undoStack: [restoredCheckpoint("上一轮")] });

		controller.beginInput("纯对话失败轮", { streaming: false });
		await controller.commitInput();
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		expect(controller.isHistoryPaused()).toBe(false);
		expect(deps.calls).not.toContain("entry:pi-undo:barrier");
		expect((await controller.undo()).code).not.toBe("history_paused");
	});

	it("after capture 失败写 barrier 暂停历史，下一次成功 baseline 可重新开始", async () => {
		let captures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				if (captures === 2) throw new Error("after capture failed");
				return manifest(captures === 1 ? "a" : "c");
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("失败轮", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(await controller.undo()).toMatchObject({ code: "history_paused", changedFiles: 0 });
		expect(deps.calls).toContain("entry:pi-undo:barrier");
		expect(await controller.prepareInput("恢复轮", { streaming: false })).toEqual({ action: "continue" });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("settled capture 撞上暂态并发写时重试一次成功，不清空 undo 历史", async () => {
		let captures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				deps.calls.push("capture");
				// 第 2 次是 settled 首次尝试：模拟 async subagent 并发写撞上撕裂断言。
				if (captures === 2) {
					throw Object.assign(
						new Error("捕获期间工作区叶子已变化：file.txt"),
						{ name: "SnapshotStoreError", code: "capture_failed" },
					);
				}
				return manifest(captures === 1 ? "a" : "c");
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("并发写轮", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(captures).toBe(3);
		expect(deps.calls.filter((item) => item === "capture")).toHaveLength(3);
		expect(deps.calls).not.toContain("entry:pi-undo:barrier");
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		expect(await controller.undo()).toMatchObject({ code: "ok" });
	});

	it("整轮捕获连续四次失败、差异计算连续两次失败后只追加一个检查点", async () => {
		let captures = 0, comparisons = 0;
		const report = vi.fn();
		const deps = dependencies({
			onSettlement: report,
			captureBaseline: async () => {
				if (++captures <= 4) throw Object.assign(new Error("并发修改"), { name: "SnapshotStoreError", code: "capture_failed" });
				return manifest("c");
			},
			changedPaths: async () => {
				if (++comparisons <= 2) throw Object.assign(new Error("描述符不足"), { code: "EMFILE" });
				return ["file.txt"];
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("并发写", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		expect(report.mock.calls[0]?.[0]).toMatchObject({ outcome: "ok", captureStats: {
			settled: { total: 1, firstFailures: 1, retries: 4, failed: 0 },
			compare: { total: 1, firstFailures: 1, retries: 2, failed: 0 },
		} });
		expect(deps.calls.filter(x => x === "entry:pi-undo:checkpoint")).toHaveLength(1);
		expect(await controller.undo()).toMatchObject({ code: "ok" });
	});

	it("settled capture 连续取锁超时时重试一次后仍走 historyPaused", async () => {
		let captures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				if (captures >= 2) {
					throw Object.assign(
						new Error("捕获期间工作区叶子已变化：file.txt"),
						{ name: "WorkspaceLockError", code: "lock_timeout" },
					);
				}
				return manifest("a");
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("持续冲突轮", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(captures).toBe(3);
		expect(await controller.undo()).toMatchObject({ code: "history_paused", changedFiles: 0 });
		expect(deps.calls).toContain("entry:pi-undo:barrier");
	});

	it("settled capture 非暂态失败不重试", async () => {
		let captures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				if (captures === 2) throw new Error("broken root 不能静默进入快照");
				return manifest(captures === 1 ? "a" : "c");
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("永久失败轮", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(captures).toBe(2);
		expect(await controller.undo()).toMatchObject({ code: "history_paused", changedFiles: 0 });
	});

	it("start entry 未获得物理 ID 时不生成不可信 checkpoint，并写 barrier 锁住历史", async () => {
		const deps = dependencies();
		const originalAppend = deps.appendControl;
		Object.assign(deps, {
			appendControl: async (type: string, data?: unknown) => type === "pi-undo:start"
				? null
				: originalAppend(type, data),
		});
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: true });
		expect(deps.calls).toContain("entry:pi-undo:barrier");
	});

	it("start entry append 抛错时 beforeAgentStart 不向 Pi 传播异常并进入 recovery lock", async () => {
		const deps = dependencies({
			appendControl: async (type) => {
				if (type === "pi-undo:start") throw new Error("append ambiguous");
				return "barrier-1";
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });

		await expect(controller.beforeAgentStart()).resolves.toBeUndefined();
		expect(controller.history().locked).toBe(true);
	});

	it("checkpoint entry 未获得物理 ID 时不推进 undo 栈", async () => {
		const deps = dependencies({
			appendControl: async (type) => {
				deps.calls.push(`entry:${type}`);
				if (type === "pi-undo:start") return "start-1";
				if (type === "pi-undo:checkpoint") return null;
				return "barrier-1";
			},
		});
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 0, locked: true });
		expect(deps.calls).toContain("entry:pi-undo:barrier");
	});

	it("undo 只有 durable cursor 后才推进栈，且日志 phase 严格有序", async () => {
		let calls: string[] = [];
		const deps = dependencies({
			resolveSessionTarget: () => "assistant-before",
			navigateSession: async () => {
				calls.push("navigate");
				return { cancelled: false, logicalLeafId: "assistant-before" };
			},
		});
		calls = deps.calls;
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect(await controller.undo()).toMatchObject({ code: "ok", changedFiles: 1 });
		expect(deps.calls).toEqual([
			"capture", "prepare", "navigate", "phase:SESSION_MOVED", "phase:APPLYING", "restore",
			"cursor", "phase:FILES_VERIFIED", "phase:CURSOR_COMMITTED", "committed",
		]);
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
	});

	it.each([
		{ label: "成功", failCommit: false },
		{ label: "失败", failCommit: true },
	])("durable cursor 后合并提交$label时不提前推进历史或回滚文件", async ({ failCommit }) => {
		const deps = dependencies();
		const groups: string[][] = [];
		const controller = new UndoControllerImpl({
			...deps,
			journal: {
				...deps.journal,
				setPhases: async (opId, transitions) => {
					groups.push(transitions.map(({ phase }) => phase));
					if (transitions[0]?.phase === "FILES_VERIFIED") {
						expect(deps.calls).toContain("cursor");
						expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
						if (failCommit) throw new OperationError("operation_cancelled", "注入提交阶段取消");
					}
					for (const { phase } of transitions) await deps.journal.setPhase(opId, phase);
				},
			},
		}, { undoStack: [restoredCheckpoint()] });

		expect((await controller.undo()).code).toBe(failCommit ? "recovery_required" : "ok");
		expect(groups).toEqual([["SESSION_MOVED", "APPLYING"], ["FILES_VERIFIED", "CURSOR_COMMITTED"]]);
		expect(deps.calls.filter((call) => call === "restore")).toHaveLength(1);
		expect(deps.calls).not.toContain("session-rollback");
		expect(controller.history()).toEqual(failCommit
			? { undoCount: 1, redoCount: 0, locked: true }
			: { undoCount: 0, redoCount: 1, locked: false });
	});

	it("undo/redo restore saga 在 cursor 与 journal 提交后才释放 workspace lease", async () => {
		const deps = dependencies({
			acquireWorkspaceLock: async () => {
				deps.calls.push("lock");
				return { release: async () => { deps.calls.push("unlock"); } };
			},
		} as any);
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect((await controller.undo()).code).toBe("ok");
		expect(deps.calls[0]).toBe("lock");
		expect(deps.calls.at(-2)).toBe("committed");
		expect(deps.calls.at(-1)).toBe("unlock");
	});

	it("undo safety capture、restore plan 与 descriptor 都绑定 checkpoint changedPaths", async () => {
		const capturedScopes: Array<readonly string[] | undefined> = [];
		let captures = 0;
		let observedScope: readonly string[] | undefined;
		let descriptorScope: readonly string[] | undefined;
		const deps = dependencies({
			capture: async (scopePaths?: readonly string[]) => {
				capturedScopes.push(scopePaths);
				captures += 1;
				return manifest(["a", "c", "d"][captures - 1] ?? "e");
			},
			planRestore: async (current: SnapshotManifest, target: SnapshotManifest, scopePaths: readonly string[] | undefined) => {
				observedScope = scopePaths;
				return {
					currentManifestId: current.manifestId,
					targetManifestId: target.manifestId,
					boundaryRoots: ["."],
					deletePaths: [],
					writePaths: [],
					scopePaths: scopePaths === undefined ? undefined : [...scopePaths],
					planDigest: checksum(canonicalJson({ current: current.manifestId, target: target.manifestId })),
				};
			},
			journal: {
				prepare: async (descriptor: { scopePaths: readonly string[] }) => { descriptorScope = descriptor.scopePaths; },
				setPhase: async () => {},
				markCommitted: async () => {},
				loadPending: async () => [],
			},
		} as any);
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect((await controller.undo()).code).toBe("ok");
		expect(capturedScopes).toEqual([undefined, undefined, ["file.txt"]]);
		expect(observedScope).toEqual(["file.txt"]);
		expect(descriptorScope).toEqual(["file.txt"]);
	});

	it("慢操作返回分阶段耗时且不改变结果 code", async () => {
		const deps = dependencies();
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		let now = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => {
			now += 100;
			return now;
		});

		const result = await controller.undo();
		clock.mockRestore();

		expect(result.code).toBe("ok");
		expect(result.timings).toEqual(expect.arrayContaining([
			expect.objectContaining({ phase: "navigate", durationMs: 100 }),
			expect.objectContaining({ phase: "apply", durationMs: 100 }),
		]));
	});

	it("session 导航取消或 observed logical leaf 不匹配时不恢复文件", async () => {
		const deps = dependencies({
			resolveSessionTarget: () => "assistant-before",
			navigateSession: async () => ({ cancelled: false, logicalLeafId: "unexpected-leaf" }),
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect(await controller.undo()).toMatchObject({ code: "recovery_required" });
		expect(deps.calls).not.toContain("restore");
		expect(controller.history().locked).toBe(true);
	});

	it("目标预检失败时安全退出，不写 journal、不导航、不锁历史", async () => {
		const deps = dependencies({ loadManifest: async () => { throw new Error("manifest incomplete"); } });
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect(await controller.undo()).toEqual({ code: "restore_failed_safe", changedFiles: 0 });
		expect(deps.calls).toEqual(["capture"]);
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("Pi 明确取消 session 导航时 journal 安全终止且不锁历史", async () => {
		const deps = dependencies({
			navigateSession: async () => ({ cancelled: true, logicalLeafId: "assistant-before" }),
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect(await controller.undo()).toEqual({ code: "restore_failed_safe", changedFiles: 0 });
		expect(deps.calls).toEqual(["capture", "prepare", "phase:ABORTING", "phase:ABORTED"]);
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("undo safety capture 失败时栈与历史锁保持不变", async () => {
		let captures = 0;
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				if (captures === 3) throw new Error("safety capture failed");
				return manifest(captures === 1 ? "a" : "c");
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect(await controller.undo()).toEqual({ code: "capture_failed", changedFiles: 0 });
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		expect(deps.calls).toEqual([]);
	});

	it("等待 agent idle 超时或 reject 时不 capture、不恢复且不锁历史", async () => {
		const deps = dependencies({
			isAgentIdle: () => false,
			waitForIdle: async () => { throw new Error("idle wait rejected"); },
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect(await controller.undo()).toEqual({ code: "idle_timeout", changedFiles: 0 });
		expect(deps.calls).toEqual(["abort"]);
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("redo 恢复 undo safety manifest，而不是 checkpoint 原始 after manifest", async () => {
		let captures = 0;
		const loaded: string[] = [];
		const deps = dependencies({
			capture: async () => {
				captures += 1;
				return manifest(["a", "b", "d", "e"][captures - 1] ?? "f");
			},
			loadManifest: async (id) => {
				loaded.push(id);
				return manifest(id[0]!);
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect((await controller.undo()).code).toBe("ok");
		expect((await controller.redo()).code).toBe("ok");
		expect(loaded).toEqual(["a".repeat(64), "d".repeat(64)]);
	});

	it("连续 undo 的 cursor 保存完整 redo frontier 与下一 undo head", async () => {
		const cursors: CursorState[] = [];
		const deps = dependencies({
			appendCursor: async (state) => {
				cursors.push(state);
				return { kind: "durable", logicalLeafId: state.toLogicalLeaf };
			},
		});
		const controller = new UndoControllerImpl(deps);
		for (const prompt of ["第一轮", "第二轮"]) {
			await controller.prepareInput(prompt, { streaming: false });
			await controller.beforeAgentStart();
			await controller.agentSettled();
		}

		expect((await controller.undo()).code).toBe("ok");
		expect((await controller.undo()).code).toBe("ok");
		expect(cursors).toHaveLength(2);
		expect(cursors[0]!.undoHead).not.toBeNull();
		expect(cursors[0]!.redoStack).toHaveLength(1);
		expect(cursors[1]!.undoHead).toBeNull();
		expect(cursors[1]!.redoStack).toEqual([cursors[0]!.redoStack[0], expect.any(String)]);
	});

	it("cursor 未耐久时补偿 session 与文件，成功后栈保持不变", async () => {
		const deps = dependencies({
			appendCursor: async () => ({ kind: "volatile", reason: "session_file_unavailable" }),
			restoreSessionLeaf: async () => {
				deps.calls.push("session-rollback");
				return true;
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect(await controller.undo()).toMatchObject({ code: "restore_failed_safe" });
		expect(deps.calls).toContain("session-rollback");
		expect(deps.calls.filter((call) => call === "restore")).toHaveLength(2);
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});

	it("cursor marker 可能已落盘但 branch 证明失败时保留 WAL 并锁定，不执行错误补偿", async () => {
		const deps = dependencies({
			appendCursor: async () => ({ kind: "recovery_required", reason: "cursor_missing" }),
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();
		deps.calls.length = 0;

		expect(await controller.undo()).toEqual({ code: "recovery_required", changedFiles: 1 });
		expect(deps.calls).not.toContain("session-rollback");
		expect(deps.calls.filter((call) => call === "restore")).toHaveLength(1);
		expect(deps.calls).toContain("phase:RECOVERY_REQUIRED");
		expect(controller.history().locked).toBe(true);
	});

	it("事务进入 recovery lock 但尚未退出时仍 defer 输入，退出后放行输入", async () => {
		let markRecoveryPhase: (() => void) | undefined;
		let releaseRecoveryPhase: (() => void) | undefined;
		const recoveryPhase = new Promise<void>((resolve) => { markRecoveryPhase = resolve; });
		const recoveryGate = new Promise<void>((resolve) => { releaseRecoveryPhase = resolve; });
		const deps = dependencies({
			appendCursor: async () => ({ kind: "recovery_required", reason: "cursor_missing" }),
		});
		deps.journal.setPhase = async (_opId, phase) => {
			if (phase !== "RECOVERY_REQUIRED") return;
			markRecoveryPhase!();
			await recoveryGate;
		};
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		const undo = controller.undo();
		await recoveryPhase;
		expect(controller.history().locked).toBe(true);
		expect(await controller.prepareInput("不要丢失", { streaming: false })).toEqual({ action: "defer" });
		releaseRecoveryPhase!();
		expect((await undo).code).toBe("recovery_required");
		expect(await controller.prepareInput("不要丢失", { streaming: false })).toEqual({ action: "continue" });
	});

	it("SESSION_MOVED journal 持久化 observed logical leaf", async () => {
		let observed: string | null | undefined;
		const deps = dependencies();
		deps.journal.setPhase = async (_opId, phase, options) => {
			if (phase === "SESSION_MOVED") observed = options?.observedLogicalLeaf;
		};
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect((await controller.undo()).code).toBe("ok");
		expect(observed).toBe("assistant-before");
	});

	it("不同 controller 即使时钟相同也生成不同 operation ID", async () => {
		const opIds: string[] = [];
		for (let index = 0; index < 2; index += 1) {
			const deps = dependencies({
				clock: () => 0,
				appendCursor: async (state) => {
					opIds.push(state.opId);
					return { kind: "durable", logicalLeafId: state.toLogicalLeaf };
				},
			});
			const controller = new UndoControllerImpl(deps);
			await controller.prepareInput(`第 ${index + 1} 轮`, { streaming: false });
			await controller.beforeAgentStart();
			await controller.agentSettled();
			await controller.undo();
		}

		expect(new Set(opIds).size).toBe(2);
	});

	it("restore 始终接收当前 transaction operation identity", async () => {
		const restoreOpIds: string[] = [];
		const cursorOpIds: string[] = [];
		const deps = dependencies({
			applyRestore: async (_plan, _target, operation) => {
				restoreOpIds.push(operation.opId);
				return { code: "ok", verifiedPaths: 1, totalPaths: 1 };
			},
			appendCursor: async (state) => {
				cursorOpIds.push(state.opId);
				return { kind: "durable", logicalLeafId: state.toLogicalLeaf };
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect((await controller.undo()).code).toBe("ok");
		expect(restoreOpIds).toEqual(cursorOpIds);
	});

	it("补偿恢复禁用 durable pack，避免覆盖原事务的 pack 与 native request", async () => {
		const operations: Array<{ opId: string; disableDurablePack?: true }> = [];
		const deps = dependencies({
			applyRestore: async (_plan, _target, operation) => {
				operations.push({ ...operation });
				return operations.length === 1
					? { code: "partial_restore", verifiedPaths: 0, totalPaths: 1 }
					: { code: "ok", verifiedPaths: 1, totalPaths: 1 };
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(await controller.undo()).toMatchObject({ code: "restore_failed_safe" });
		expect(operations).toHaveLength(2);
		expect(operations[0]!.disableDurablePack).toBeUndefined();
		expect(operations[1]!.disableDurablePack).toBe(true);
	});

	it("恢复失败时尝试回滚；回滚失败进入 recovery lock 但放行新 prompt", async () => {
		let restores = 0;
		const deps = dependencies({
			applyRestore: async () => {
				restores += 1;
				return restores === 1
					? { code: "partial_restore", verifiedPaths: 0, totalPaths: 1 }
					: { code: "recovery_required", verifiedPaths: 0, totalPaths: 1 };
			},
		});
		const controller = new UndoControllerImpl(deps);
		await controller.prepareInput("修复文件", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(await controller.undo()).toMatchObject({ code: "recovery_required" });
		expect(await controller.prepareInput("下一条", { streaming: false })).toEqual({ action: "continue" });
	});

	it("已记录 run 时只取消树导航，不中断 Agent", async () => {
		const deps = dependencies({ isAgentIdle: () => false });
		const controller = new UndoControllerImpl(deps);

		await controller.prepareInput("正在运行", { streaming: false });
		await controller.beforeAgentStart();
		deps.calls.length = 0;

		expect(await controller.beforeTree({ targetLeafId: "old" })).toEqual({ cancel: true });
		expect(deps.calls).toEqual([]);
	});

	it("树导航期间 isIdle 为 false 仍准备恢复事务", async () => {
		const deps = dependencies({ isAgentIdle: () => false });
		const controller = new UndoControllerImpl(deps);

		expect(await controller.beforeTree({ targetLeafId: "old" })).toBeUndefined();
		expect(deps.calls).toEqual(["capture", "prepare"]);
	});

	it("tree 在 before 只准备 rescue journal，after 信任 observed leaf 后才恢复", async () => {
		const deps = dependencies({
			resolveTreeTarget: async () => ({ logicalLeafId: "tree-leaf", targetManifestId: "a".repeat(64) as ManifestId, undoStack: [] }),
		} as Partial<ControllerDependencies>);
		const controller = new UndoControllerImpl(deps);

		expect(await controller.beforeTree({ targetLeafId: "requested-entry" })).toBeUndefined();
		expect(await controller.prepareInput("tree 期间输入", { streaming: false })).toEqual({ action: "defer" });
		expect(deps.calls).toEqual(["capture", "prepare"]);
		await controller.afterTree({ newLeafId: "tree-leaf" });

		expect(deps.calls).toEqual([
			"capture", "prepare", "phase:SESSION_MOVED", "phase:APPLYING", "restore",
			"phase:FILES_VERIFIED", "cursor", "phase:CURSOR_COMMITTED", "committed",
		]);
	});

	it("tree workspace lease 跨越 before/after 两阶段并在完成后释放", async () => {
		const deps = dependencies({
			resolveTreeTarget: async () => ({ logicalLeafId: "tree-leaf", targetManifestId: "a".repeat(64) as ManifestId, undoStack: [] }),
			acquireWorkspaceLock: async () => {
				deps.calls.push("lock");
				return { release: async () => { deps.calls.push("unlock"); } };
			},
		} as any);
		const controller = new UndoControllerImpl(deps);

		await controller.beforeTree({ targetLeafId: "requested-entry" });
		expect(deps.calls).toEqual(["lock", "capture", "prepare"]);
		await controller.afterTree({ newLeafId: "tree-leaf" });
		expect(deps.calls.at(-1)).toBe("unlock");
	});

	it("tree summary cursor 保存 observed leaf 与目标 branch frontier", async () => {
		const targetCheckpoint = restoredCheckpoint("tree-target");
		let cursor: CursorState | undefined;
		const deps = dependencies({
			resolveTreeTarget: async () => ({
				logicalLeafId: "tree-target-leaf",
				targetManifestId: "a".repeat(64) as ManifestId,
				undoStack: [targetCheckpoint],
			}),
			appendCursor: async (value) => {
				cursor = value;
				return { kind: "durable", logicalLeafId: "summary-leaf" };
			},
		} as Partial<ControllerDependencies>);
		const controller = new UndoControllerImpl(deps);

		await controller.beforeTree({ targetLeafId: "requested-entry" });
		await controller.afterTree({ newLeafId: "summary-leaf", navigationTargetLeafId: "tree-target-leaf" });

		expect(cursor).toMatchObject({
			action: "tree",
			toLogicalLeaf: "summary-leaf",
			undoHead: targetCheckpoint.checkpointId,
			redoStack: [],
		});
		expect(controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
	});


	it("可信空变更结算复用 before 且 undo 不再等待全量捕获", async () => {
		let enter!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const captureBaseline = vi.fn(async () => manifest("c"));
		const changedPaths = vi.fn(async () => ["file.txt"]);
		const probeChanges = vi.fn(async (cursor: { sequence: number; instance: string }) => {
			expect(cursor).toEqual({ sequence: 7, instance: "helper-test" });
			enter();
			await gate;
			return { files: [], directories: [], trusted: true };
		});
		const controller = new UndoControllerImpl(dependencies({
			changeCursor: () => ({ sequence: 7, instance: "helper-test" }),
			probeChanges,
			captureBaseline,
			changedPaths,
		}));
		await controller.prepareInput("本轮", { streaming: false });
		await controller.beforeAgentStart();

		const settled = controller.agentSettled();
		await entered;
		const undo = controller.undo();
		release();
		await settled;
		const result = await undo;

		expect(probeChanges).toHaveBeenCalledOnce();
		expect(captureBaseline).not.toHaveBeenCalled();
		expect(changedPaths).not.toHaveBeenCalled();
		expect(result).toMatchObject({ code: "ok", changedFiles: 0 });
		expect(result.settlement).toMatchObject({ outcome: "ok", fastPath: "no_changes", changedFiles: 0 });
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
	});

	it("探测到变化或不可信时退回完整结算捕获", async () => {
		for (const probe of [
			{ files: ["file.txt"], directories: [], trusted: true },
			{ files: [], directories: [], trusted: false },
		]) {
			const captureBaseline = vi.fn(async () => manifest("c"));
			const changedPaths = vi.fn(async () => ["file.txt"]);
			const controller = new UndoControllerImpl(dependencies({
				changeCursor: () => ({ sequence: 7, instance: "helper-test" }),
				probeChanges: async () => probe,
				captureBaseline,
				changedPaths,
			}));
			await controller.prepareInput("本轮", { streaming: false });
			await controller.beforeAgentStart();
			await controller.agentSettled();

			expect(captureBaseline).toHaveBeenCalledOnce();
			expect(changedPaths).toHaveBeenCalledOnce();
			expect(controller.history()).toMatchObject({ undoCount: 1 });
		}
	});


	it("可信文件事件跨越子工作区边界时不能裁剪后冒充完整增量证明", async () => {
		const captureScoped = vi.fn(async () => manifest("c"));
		const paths = ["A", "sub/B"];
		const deps = dependencies({
			changeCursor: () => ({ sequence: 7, instance: "helper-test" }),
			probeChanges: async () => ({ files: paths, directories: [], trusted: true }),
			captureScoped,
			changedPaths: async () => paths,
			ownedPaths: async (all) => all.filter((path) => !path.startsWith("sub/")),
		});
		const controller = new UndoControllerImpl(deps);
		try {
			await controller.prepareInput("跨边界事件", { streaming: false });
			await controller.beforeAgentStart();
			await controller.agentSettled();
			const cp = controller.listCheckpoints().at(-1)!;
			expect(cp.changedPaths).toEqual(["A"]);
			expect(isCheckpointAfterPending(cp)).toBe(false);
			expect(captureScoped).not.toHaveBeenCalled();
		} finally { await controller.dispose(); }
	});

	it("文件级可信变更复用输入 baseline 的 topology 做作用域捕获", async () => {
		const captureScoped = vi.fn(async (scope: readonly string[], fingerprint: string) => {
			expect(scope).toEqual(["file.txt"]);
			expect(fingerprint).toBe("b".repeat(64));
			return scopedManifest("c", scope);
		});
		const captureBaseline = vi.fn(async () => manifest("c"));
		const changedPaths = vi.fn(async () => ["file.txt"]);
		const controller = new UndoControllerImpl(dependencies({
			changeCursor: () => ({ sequence: 7, instance: "helper-test" }),
			probeChanges: async () => ({ files: ["file.txt"], directories: [], trusted: true }),
			captureScoped,
			captureBaseline,
			changedPaths,
		}));
		await controller.prepareInput("写入 run", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		expect(captureBaseline).not.toHaveBeenCalled();
		expect(changedPaths).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(captureScoped).toHaveBeenCalledOnce());
		const checkpoint = controller.listCheckpoints().at(-1);
		expect(checkpoint?.changedPaths).toEqual(["file.txt"]);
		expect(checkpoint?.afterManifestId).toBe("c".repeat(64));
		expect(checkpoint?.beforeManifestId).not.toBe(checkpoint?.afterManifestId);
		expect(isCheckpointAfterPending(checkpoint!)).toBe(false);
	});

	it.each([true, false])("undo 等待增量 after 落盘，但不等恢复包预制结束（立即撤销=%s）", async (immediate) => {
		let publish!: () => void;
		const publishGate = new Promise<void>((resolve) => { publish = resolve; });
		let release!: () => void;
		const packGate = new Promise<void>((resolve) => { release = resolve; });
		const persisted = vi.fn(async () => publishGate);
		const prepare = vi.fn(async () => packGate);
		const before = manifest("a"), after = manifest("c");
		const captureSafety = vi.fn(async () => after);
		const controller = new UndoControllerImpl(dependencies({
			changeCursor: () => ({ sequence: 7, instance: "helper-test" }),
			probeChanges: async () => ({ files: ["file.txt"], directories: [], trusted: true }),
			capture: async () => before,
			captureScoped: async () => { throw new Error("不应回退作用域捕获"); },
			captureIncremental: async () => after,
			persistMaterializedAfter: persisted, prepareDurableRestore: prepare, captureSafety,
		}));
		try {
			await controller.prepareInput("写入 run", { streaming: false });
			await controller.beforeAgentStart();
			await controller.agentSettled();
			const immediateUndo = immediate ? controller.undo() : undefined;
			await vi.waitFor(() => expect(persisted).toHaveBeenCalledOnce());
			expect(prepare).not.toHaveBeenCalled();
			expect(captureSafety).not.toHaveBeenCalled();
			publish();
			if (!immediate) await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith(after, before, ["file.txt"]));
			expect((await (immediateUndo ?? controller.undo())).code).toBe("ok");
			if (immediate) await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith(before, after, ["file.txt"]));
			expect(prepare).toHaveBeenCalledTimes(1);
			expect(captureSafety).toHaveBeenCalledWith(after.manifestId, before.manifestId, ["file.txt"]);
			expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
		} finally {
			publish();
			release();
			await controller.dispose();
		}
	});

	it("目录变化或文件数超限时保守退回完整结算", async () => {
		for (const probe of [
			{ files: [], directories: ["new-dir"], trusted: true },
			{ files: Array.from({ length: 2_049 }, (_, index) => `f-${index}.txt`), directories: [], trusted: true },
		]) {
			const captureScoped = vi.fn(async (_scope: readonly string[]) => manifest("c"));
			const captureBaseline = vi.fn(async () => manifest("c"));
			const changedPaths = vi.fn(async () => ["changed.txt"]);
			const controller = new UndoControllerImpl(dependencies({
				changeCursor: () => ({ sequence: 7, instance: "helper-test" }),
				probeChanges: async () => probe,
				captureScoped,
				captureBaseline,
				changedPaths,
			}));
			await controller.prepareInput("结构变更 run", { streaming: false });
			await controller.beforeAgentStart();
			await controller.agentSettled();

			expect(captureScoped).not.toHaveBeenCalled();
			expect(captureBaseline).toHaveBeenCalledOnce();
			expect(changedPaths).toHaveBeenCalledOnce();
		}
	});


	it("后台物化失败时保持 pending，并在 undo 前强制捕获当前状态", async () => {
		const captureScoped = vi.fn(async () => { throw new Error("scoped failed"); });
		const captureBaseline = vi.fn(async () => manifest("c"));
		const capture = vi.fn(async (scope?: readonly string[]) => manifest(scope === undefined ? "a" : "c"));
		const controller = new UndoControllerImpl(dependencies({
			changeCursor: () => ({ sequence: 7, instance: "helper-test" }),
			probeChanges: async () => ({ files: ["file.txt"], directories: [], trusted: true }),
			captureScoped,
			captureBaseline,
			capture,
		}));
		await controller.prepareInput("写入 run", { streaming: false });
		await controller.beforeAgentStart();
		await controller.agentSettled();

		await vi.waitFor(() => expect(captureScoped).toHaveBeenCalledOnce());
		const pending = controller.listCheckpoints().at(-1)!;
		expect(isCheckpointAfterPending(pending)).toBe(true);
		expect(captureBaseline).not.toHaveBeenCalled();
		const result = await controller.undo();
		expect(result.code).toBe("ok");
		expect(capture.mock.calls.some(([scope]) =>
			Array.isArray(scope) && scope.includes("file.txt"))).toBe(true);
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
	});

	it("pending after 可按需物化并更新当前检查点", async () => {
		const pending = checkpointWithPaths(["file.txt"]);
		const pendingRecord: CheckpointRecord = {
			...pending,
			afterManifestId: pending.beforeManifestId,
		};
		const unsigned = { ...pendingRecord };
		delete (unsigned as { checksum?: string }).checksum;
		const withChecksum = { ...unsigned, checksum: checksum(canonicalJson(unsigned)) };
		const capture = vi.fn(async () => manifest("c"));
		const controller = new UndoControllerImpl(dependencies({ capture }), {
			undoStack: [withChecksum],
		});

		expect(await controller.materializeAfter?.(withChecksum)).toBe("c".repeat(64));
		expect(isCheckpointAfterPending(controller.listCheckpoints().at(-1)!)).toBe(false);
	});

	it("tree observed leaf 与预检目标不一致时进入 recovery lock 且不恢复", async () => {
		const deps = dependencies({
			resolveTreeTarget: async () => ({ logicalLeafId: "tree-leaf", targetManifestId: "a".repeat(64) as ManifestId, undoStack: [] }),
		} as Partial<ControllerDependencies>);
		const controller = new UndoControllerImpl(deps);
		await controller.beforeTree({ targetLeafId: "requested-entry" });
		deps.calls.length = 0;

		await controller.afterTree({ newLeafId: "unexpected-leaf" });

		expect(deps.calls).not.toContain("restore");
		expect(controller.history().locked).toBe(true);
	});
});
