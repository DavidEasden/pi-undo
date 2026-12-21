import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import extension, { createPiUndoExtension } from "../extensions/pi-undo.ts";
import type { OperationResult } from "../src/controller.ts";
import { StatusReporter } from "../src/status-reporter.ts";

function deferredPromptHarness() {
	const handlers = new Map<string, (event: any, context: any) => any>();
	const commands = new Map<string, (args: string, context: any) => Promise<void>>();
	const sent: Array<string | any[]> = [];
	const replayInputs: Promise<unknown>[] = [];
	let editor = "";
	let operationInFlight = false;
	let locked = false;
	let markStarted: (() => void) | undefined;
	let finishOperation: ((result: OperationResult) => void) | undefined;
	const started = new Promise<void>((resolve) => { markStarted = resolve; });
	const result = new Promise<OperationResult>((resolve) => { finishOperation = resolve; });
	const context = {
		mode: "tui" as const,
		ui: {
			setStatus: () => {},
			notify: () => {},
			getEditorText: () => editor,
			setEditorText: (text: string) => { editor = text; },
		},
	};
	const runOperation = async () => {
		operationInFlight = true;
		markStarted!();
		const operationResult = await result;
		operationInFlight = false;
		if (operationResult.code === "recovery_required") locked = true;
		return operationResult;
	};
	const controller = {
		history: () => ({ undoCount: 1, redoCount: 0, locked }),
		listCheckpoints: () => [],
		recover: async () => {}, captureFailed: () => false, captureFailureReason: () => undefined, warmUp: () => {},
		prepareInput: async () => ({ action: operationInFlight ? "defer" as const : "continue" as const }),
		beforeAgentStart: async () => {},
		agentSettled: async () => {},
		undo: runOperation,
		redo: runOperation,
		beforeTree: async () => undefined,
		afterTree: async () => {},
	};
	const pi = {
		registerCommand(name: string, options: { handler: (args: string, commandContext: any) => Promise<void> }) {
			commands.set(name, options.handler);
		},
		on(name: string, handler: (event: any, eventContext: any) => any) { handlers.set(name, handler); },
		sendUserMessage(content: string | any[]) {
			sent.push(content);
			const text = typeof content === "string"
				? content
				: content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
			const images = typeof content === "string" ? undefined : content.filter((part) => part.type === "image");
			replayInputs.push(Promise.resolve(
				handlers.get("input")!({ text, images, source: "extension" }, context),
			).then(async (inputResult) => {
				if (inputResult?.action === "continue") {
					await handlers.get("before_agent_start")!({ prompt: `transformed:${text}`, images }, context);
				}
			}));
		},
	} as unknown as ExtensionAPI;
	createPiUndoExtension(async () => ({
		controller,
		reporter: new StatusReporter(context),
		dispose: async () => { if (operationInFlight) await result; },
	}))(pi);

	return {
		commands,
		context,
		handlers,
		sent,
		started,
		finish: (operationResult: OperationResult) => finishOperation!(operationResult),
		get editor() { return editor; },
		async flushReplay() {
			await Promise.resolve();
			while (replayInputs.length > 0) await Promise.all(replayInputs.splice(0));
			await Promise.resolve();
		},
	};
}

describe("pi-undo extension", () => {
	it("runtime 重建等待旧命令结束，排队输入恢复到编辑器而不会丢失或迟到发送", async () => {
		const fixture = deferredPromptHarness();
		await fixture.handlers.get("session_start")!({}, fixture.context);
		const undo = fixture.commands.get("undo")!("", fixture.context);
		await fixture.started;
		expect(await fixture.handlers.get("input")!({ text: "必须保留的排队输入", source: "interactive" }, fixture.context))
			.toEqual({ action: "handled" });
		const initialize = fixture.handlers.get("session_start")!({}, fixture.context);
		fixture.finish({ code: "ok", changedFiles: 1 });
		await Promise.all([undo, initialize]);
		await fixture.flushReplay();
		expect(fixture.editor).toContain("必须保留的排队输入");
		expect(fixture.sent).toEqual([]);
	});
	it("上一轮暂停后，下一条用户输入显示检查点进行中，成功结算后恢复 ready", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const statuses: Array<string | undefined> = [];
		let historyPaused = true;
		const context = {
			mode: "rpc" as const,
			ui: {
				setStatus: (_key: string, text: string | undefined) => { statuses.push(text); },
				notify: () => {}, getEditorText: () => "", setEditorText: () => {},
			},
		};
		const pi = {
			registerCommand() {},
			on(name: string, handler: (event: any, eventContext: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		createPiUndoExtension(async () => ({
			controller: {
				history: () => ({ undoCount: historyPaused ? 0 : 1, redoCount: 0, locked: false }),
				isHistoryPaused: () => historyPaused,
				captureFailed: () => false, captureFailureReason: () => undefined,
				recover: async () => {}, warmUp: () => {}, commitInput: async () => {},
				agentSettled: async () => { historyPaused = false; },
			},
			reporter: new StatusReporter(context),
		} as any))(pi);

		await handlers.get("session_start")!({}, context);
		expect(statuses.at(-1)).toBe("history_paused：等待新的成功检查点");
		await handlers.get("message_end")!({ message: { role: "user" } }, context);
		expect(statuses.at(-1)).toBe("checkpoint_pending：本轮结束后恢复历史");
		await handlers.get("agent_settled")!({ aborted: false }, context);
		expect(statuses.at(-1)).toBe("ready undo:1 redo:0");
	});

	it("只注册五个公开命令，存储维护和辅助操作不再占用独立命令", () => {
		const commandDescriptions = new Map<string, string | undefined>();
		const pi = {
			registerCommand(name: string, options: { description?: string }): void {
				commandDescriptions.set(name, options.description);
			},
			on(): void {},
		} as unknown as ExtensionAPI;

		extension(pi);

		expect([...commandDescriptions.keys()].sort()).toEqual(["diff", "redo", "undo", "undo-compact", "undo-recover"]);
		for (const description of commandDescriptions.values()) expect(description).toMatch(/^[\x20-\x7e]+$/);
		expect(commandDescriptions.get("undo-compact")).toContain("Preview");
		expect(commandDescriptions.get("undo")).toContain("last completed Agent run");
		expect(commandDescriptions.get("diff")).toContain("Review files changed");
		expect(commandDescriptions.get("undo-recover")).toContain("Re-run pi-undo recovery");
	});

	it("PI_SUBAGENT_CHILD=1 的 runner 子进程保持惰性，不注册命令与钩子", () => {
		const registeredCommands: string[] = [];
		const registeredEvents: string[] = [];
		const pi = {
			registerCommand(name: string): void { registeredCommands.push(name); },
			on(event: string): void { registeredEvents.push(event); },
		} as unknown as ExtensionAPI;
		const previous = process.env.PI_SUBAGENT_CHILD;
		process.env.PI_SUBAGENT_CHILD = "1";
		try {
			extension(pi);
		} finally {
			if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = previous;
		}

		expect(registeredCommands).toEqual([]);
		expect(registeredEvents).toEqual([]);
	});

	it("/undo-recover 重建 runtime 并在恢复成功后解除锁定", async () => {
		const handlers = new Map<string, (event: any, eventContext: any) => any>();
		const commands = new Map<string, (args: string, context: any) => Promise<void>>();
		const notifications: string[] = [];
		const statuses: string[] = [];
		let factoryCalls = 0;
		const pi = {
			registerCommand(name: string, options: { handler: (args: string, commandContext: any) => Promise<void> }) {
				commands.set(name, options.handler);
			},
			on(name: string, handler: (event: any, eventContext: any) => any) { handlers.set(name, handler); },
			sendUserMessage(): void {},
		} as unknown as ExtensionAPI;
		const bind = createPiUndoExtension(async (context, _pi, options) => {
			factoryCalls += 1;
			const locked = options?.recoverForeignSessions !== true;
			return {
				controller: {
					history: () => ({ undoCount: 1, redoCount: 0, locked }),
					listCheckpoints: () => [],
					recover: async () => {}, captureFailed: () => false, captureFailureReason: () => undefined, warmUp: () => {},
					prepareInput: async () => ({ action: "continue" as const }),
					beforeAgentStart: async () => {},
					agentSettled: async () => {},
					undo: async () => ({ code: locked ? "recovery_required" as const : "ok" as const, changedFiles: 0 }),
					redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
					beforeTree: async () => undefined,
					afterTree: async () => {},
					...(locked ? { recoveryReason: () => "session_identity_mismatch" } : {}),
				},
				reporter: new StatusReporter(context),
			};
		});
		bind(pi);
		const context = {
			mode: "tui" as const,
			isIdle: () => true,
			ui: {
				setStatus: (_key: string, text: string | undefined) => {
					if (text !== undefined) statuses.push(text);
				},
				notify: (message: string) => { notifications.push(message); },
				getEditorText: () => "",
				setEditorText: () => {},
			},
		};

		await handlers.get("session_start")!({ type: "session_start" }, context);
		expect(factoryCalls).toBe(1);
		expect(statuses.at(-1)).toContain("recovery required: session_identity_mismatch");

		// 锁定状态下 undo 报错，并提示 /undo-recover 出口。
		await commands.get("undo")!("", context);
		expect(notifications.some((message) => message.includes("run /undo-recover to retry recovery"))).toBe(true);

		// /undo-recover 必须显式开启跨会话恢复，而不是假设重建 runtime 就会自行解锁。
		await commands.get("undo-recover")!("", context);
		expect(factoryCalls).toBe(2);
		expect(notifications.some((message) => message.includes("recovery complete (undo:1 redo:0)"))).toBe(true);
		expect(statuses.at(-1)).toBe("ready undo:1 redo:0");
	});

	it("绑定完整 lifecycle，并在 session replacement 后丢弃 stale command 结果", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const commands = new Map<string, (args: string, context: any) => Promise<void>>();
		const notifications: string[] = [];
		const sent: unknown[] = [];
		let finishUndo: ((value: { code: "ok"; changedFiles: number }) => void) | undefined;
		let generation = 0;
		let oldOperationInFlight = false;
		const pi = {
			registerCommand(name: string, options: { handler: (args: string, context: any) => Promise<void> }) {
				commands.set(name, options.handler);
			},
			on(name: string, handler: (event: any, context: any) => any) { handlers.set(name, handler); },
			sendUserMessage(content: unknown) { sent.push(content); },
		} as unknown as ExtensionAPI;
		const bind = createPiUndoExtension(async (context) => {
			generation += 1;
			const runtimeGeneration = generation;
			return {
				controller: {
					history: () => ({ undoCount: 1, redoCount: 0, locked: false }),
					listCheckpoints: () => [],
					recover: async () => {}, captureFailed: () => false, captureFailureReason: () => undefined, warmUp: () => {},
					prepareInput: async () => ({
						action: runtimeGeneration === 1 && oldOperationInFlight ? "defer" as const : "continue" as const,
					}),
					beforeAgentStart: async () => {},
					agentSettled: async () => {},
					undo: async () => new Promise((resolve) => {
						oldOperationInFlight = true;
						finishUndo = (value) => { oldOperationInFlight = false; resolve(value); };
					}),
					redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
					beforeTree: async () => undefined,
					afterTree: async () => {},
				},
				reporter: new StatusReporter(context),
			};
		});
		bind(pi);
		const context = {
			mode: "tui" as const,
			ui: {
				setStatus: () => {},
				notify: (message: string) => { notifications.push(message); },
				getEditorText: () => "",
				setEditorText: () => {},
			},
		};

		expect([...handlers.keys()].sort()).toEqual([
			"agent_settled", "before_agent_start", "input", "message_end", "session_before_tree", "session_shutdown", "session_start", "session_tree",
			"tool_call", "tool_execution_end", "tool_result",
		]);
		await handlers.get("session_start")!({ type: "session_start" }, context);
		const command = commands.get("undo")!("", context);
		expect(await handlers.get("input")!({ text: "旧 session 输入", source: "interactive" }, context))
			.toEqual({ action: "handled" });
		await handlers.get("session_start")!({ type: "session_start" }, context);
		finishUndo!({ code: "ok", changedFiles: 1 });
		await command;

		expect(generation).toBe(2);
		expect(notifications).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("session 初始化仅在空历史时启动后台 warmUp", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const calls: string[] = [];
		let undoCount = 0;
		let redoCount = 0;
		const controller = {
			history: () => ({ undoCount, redoCount, locked: false }),
			listCheckpoints: () => [],
			recover: async () => { calls.push("recover"); },
			captureFailed: () => false,
			captureFailureReason: () => undefined,
			warmUp: () => { calls.push("warmUp"); },
			prepareInput: async () => ({ action: "continue" as const }),
			beforeAgentStart: async () => {},
			agentSettled: async () => {},
			undo: async () => ({ code: "noop" as const, changedFiles: 0 }),
			redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
			beforeTree: async () => undefined,
			afterTree: async () => {},
		};
		const pi = {
			registerCommand() {},
			on(name: string, handler: (event: any, context: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		createPiUndoExtension(async (context) => ({ controller, reporter: new StatusReporter(context) }))(pi);
		const context = {
			mode: "tui" as const,
			ui: { setStatus: () => {}, notify: () => {}, getEditorText: () => "", setEditorText: () => {} },
		};

		await handlers.get("session_start")!({ type: "session_start" }, context);
		expect(calls).toEqual(["recover", "warmUp"]);

		undoCount = 1;
		calls.length = 0;
		await handlers.get("session_start")!({ type: "session_start" }, context);
		expect(calls).toEqual(["recover"]);

		undoCount = 0;
		redoCount = 1;
		calls.length = 0;
		await handlers.get("session_start")!({ type: "session_start" }, context);
		expect(calls).toEqual(["recover"]);
	});

	it("快速输入路径在用户 message_end 后提交快照事务", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const calls: string[] = [];
		const controller = {
			history: () => ({ undoCount: 0, redoCount: 0, locked: false }),
			listCheckpoints: () => [],
			recover: async () => {},
			captureFailed: () => false,
			captureFailureReason: () => undefined,
			warmUp: () => {},
			beginInput: () => { calls.push("begin"); return { action: "continue" as const }; },
			commitInput: vi.fn(async (_signal?: AbortSignal) => { calls.push("commit"); }),
			prepareInput: async () => ({ action: "continue" as const }),
			beforeAgentStart: async () => { calls.push("before"); },
			agentSettled: async () => {},
			undo: async () => ({ code: "noop" as const, changedFiles: 0 }),
			redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
			beforeTree: async () => undefined,
			afterTree: async () => {},
		};
		const pi = {
			registerCommand() {},
			on(name: string, handler: (event: any, context: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		createPiUndoExtension(async (context) => ({ controller, reporter: new StatusReporter(context) }))(pi);
		const context = {
			mode: "tui" as const,
			signal: new AbortController().signal,
			ui: { setStatus: () => {}, notify: () => {}, getEditorText: () => "", setEditorText: () => {} },
		};

		await handlers.get("session_start")!({}, context);
		await handlers.get("before_agent_start")!({ messageType: "custom" }, context);
		expect(calls).toEqual([]);
		await handlers.get("input")!({ text: "快速输入", source: "interactive" }, context);
		await handlers.get("before_agent_start")!({ messageType: "user" }, context);
		expect(calls).toEqual(["begin", "before"]);
		await handlers.get("message_end")!({ message: { role: "user" } }, context);
		expect(calls).toEqual(["begin", "before", "commit"]);
		expect(controller.commitInput).toHaveBeenCalledWith(context.signal);
	});

	it("runtime 未初始化时放行输入而不是吞掉（回归测试）", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const pi = {
			registerCommand() {},
			on(name: string, handler: (event: any, eventContext: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		const context = {
			mode: "tui" as const,
			ui: {
				setStatus: () => {},
				notify: () => {},
				getEditorText: () => "",
				setEditorText: () => {},
			},
		};
		createPiUndoExtension(async () => {
			throw new Error("runtime factory must not be invoked");
		})(pi);

		expect(await handlers.get("input")!({ text: "你好", source: "interactive" }, context))
			.toEqual({ action: "continue" });
	});

	it("纯图片输入在撤回结束后只重放一次", async () => {
		const f = deferredPromptHarness();
		await f.handlers.get("session_start")!({}, f.context);
		const undo = f.commands.get("undo")!("", f.context);
		await f.started;
		const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		await f.handlers.get("input")!({ text: "", images: [image], source: "interactive" }, f.context);
		f.finish({ code: "ok", changedFiles: 0 });
		await undo;
		await f.flushReplay();
		await f.handlers.get("agent_settled")!({}, f.context);
		await f.flushReplay();
		expect(f.sent).toEqual([[{ type: "text", text: "" }, image]]);
	});

	it("undo 期间暂存文本、文件引用与图片，并在完成后按 agent_settled 串行重放", async () => {
		const fixture = deferredPromptHarness();
		await fixture.handlers.get("session_start")!({}, fixture.context);
		const command = fixture.commands.get("undo")!("", fixture.context);
		await fixture.started;
		const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };

		expect(await fixture.handlers.get("input")!({
			text: "检查 @src/controller.ts",
			images: [image],
			source: "interactive",
		}, fixture.context)).toEqual({ action: "handled" });
		expect(await fixture.handlers.get("input")!({
			text: "然后更新测试",
			source: "interactive",
		}, fixture.context)).toEqual({ action: "handled" });
		expect(fixture.sent).toEqual([]);

		fixture.finish({ code: "ok", changedFiles: 1, refillPrompt: "旧 prompt" });
		await command;
		await fixture.flushReplay();
		expect(fixture.editor).toBe("");
		expect(fixture.sent).toEqual([[{ type: "text", text: "检查 @src/controller.ts" }, image]]);

		await fixture.handlers.get("agent_settled")!({}, fixture.context);
		await fixture.flushReplay();
		expect(fixture.sent).toEqual([
			[{ type: "text", text: "检查 @src/controller.ts" }, image],
			"然后更新测试",
		]);
	});

	it.each(["busy", "operation_cancelled", "write_conflict", "noop", "restore_failed_safe", "部分成功"] as const)("操作未完整提交时保留输入、不自动重放：%s", async (code) => {
		const fixture = deferredPromptHarness();
		await fixture.handlers.get("session_start")!({}, fixture.context);
		const command = fixture.commands.get("undo")!("", fixture.context);
		await fixture.started;
		await fixture.handlers.get("input")!({ text: "照常继续", source: "interactive" }, fixture.context);
		fixture.finish(code === "部分成功" ? { code: "ok", changedFiles: 1, retainedFiles: 1 } : { code, changedFiles: 0 });
		await command; await fixture.flushReplay();
		await fixture.handlers.get("agent_settled")!({}, fixture.context); await fixture.flushReplay();
		expect(fixture.sent).toEqual([]);
		expect(fixture.editor).toBe("照常继续");
	});

	it("redo 期间提交的新 prompt 在事务完成后自动执行", async () => {
		const fixture = deferredPromptHarness();
		await fixture.handlers.get("session_start")!({}, fixture.context);
		const command = fixture.commands.get("redo")!("", fixture.context);
		await fixture.started;
		await fixture.handlers.get("input")!({ text: "redo 后继续", source: "interactive" }, fixture.context);

		fixture.finish({ code: "ok", changedFiles: 1 });
		await command;
		await fixture.flushReplay();

		expect(fixture.sent).toEqual(["redo 后继续"]);
	});

	it("recovery lock 时恢复暂存文本但不启动 Agent", async () => {
		const fixture = deferredPromptHarness();
		await fixture.handlers.get("session_start")!({}, fixture.context);
		const command = fixture.commands.get("undo")!("", fixture.context);
		await fixture.started;
		await fixture.handlers.get("input")!({ text: "不要丢失", source: "interactive" }, fixture.context);

		fixture.finish({ code: "recovery_required", changedFiles: 0 });
		await command;
		await fixture.flushReplay();

		expect(fixture.sent).toEqual([]);
		expect(fixture.editor).toBe("不要丢失");
	});

	it("undo 期间的 slash 输入保留在 editor，不按普通文本重放", async () => {
		const fixture = deferredPromptHarness();
		await fixture.handlers.get("session_start")!({}, fixture.context);
		const command = fixture.commands.get("undo")!("", fixture.context);
		await fixture.started;

		expect(await fixture.handlers.get("input")!({
			text: "/skill:review src/controller.ts",
			source: "interactive",
		}, fixture.context)).toEqual({ action: "handled" });
		fixture.finish({ code: "ok", changedFiles: 1, refillPrompt: "旧 prompt" });
		await command;
		await fixture.flushReplay();

		expect(fixture.sent).toEqual([]);
		expect(fixture.editor).toBe("/skill:review src/controller.ts");
	});

	it("内部 undo/redo 导航绕过普通 tree hooks", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		let beforeTreeCalls = 0;
		let afterTreeCalls = 0;
		let internalNavigation = true;
		const pi = {
			registerCommand() {},
			on(name: string, handler: (event: any, context: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		const context = {
			mode: "tui" as const,
			ui: {
				setStatus: () => {},
				notify: () => {},
				getEditorText: () => "",
				setEditorText: () => {},
			},
		};
		createPiUndoExtension(async () => ({
			controller: {
				history: () => ({ undoCount: 0, redoCount: 0, locked: false }),
				listCheckpoints: () => [],
				recover: async () => {}, captureFailed: () => false, captureFailureReason: () => undefined, warmUp: () => {},
				prepareInput: async () => ({ action: "continue" as const }),
				beforeAgentStart: async () => {},
				agentSettled: async () => {},
				undo: async () => ({ code: "noop" as const, changedFiles: 0 }),
				redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
				beforeTree: async () => { beforeTreeCalls += 1; return undefined; },
				afterTree: async () => { afterTreeCalls += 1; },
			},
			reporter: new StatusReporter(context),
			isInternalNavigation: () => internalNavigation,
		}))(pi);
		await handlers.get("session_start")!({ type: "session_start" }, context);

		expect(await handlers.get("session_before_tree")!({ preparation: { targetId: "target" } }, context)).toBeUndefined();
		await handlers.get("session_tree")!({ newLeafId: "target" }, context);
		expect([beforeTreeCalls, afterTreeCalls]).toEqual([0, 0]);

		internalNavigation = false;
		await handlers.get("session_before_tree")!({ preparation: { targetId: "target" } }, context);
		await handlers.get("session_tree")!({ newLeafId: "target" }, context);
		expect([beforeTreeCalls, afterTreeCalls]).toEqual([1, 1]);
	});

	it("并发 undo 不会覆盖或清空第一个命令的 commandContext", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const commands = new Map<string, (args: string, context: any) => Promise<void>>();
		const notifications: Array<[string, string | undefined]> = [];
		const assigned: Array<unknown> = [];
		let currentContext: unknown;
		let finishFirst: ((value: OperationResult) => void) | undefined;
		let markStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => { markStarted = resolve; });
		let operationInFlight = false;
		const sessionContext = {
			mode: "tui" as const,
			ui: {
				setStatus: () => {},
				notify: (message: string, type?: string) => { notifications.push([message, type]); },
				getEditorText: () => "",
				setEditorText: () => {},
			},
		};
		const firstCommandContext = { ...sessionContext, id: "first" };
		const secondCommandContext = { ...sessionContext, id: "second" };
		const pi = {
			registerCommand(name: string, options: { handler: (args: string, context: any) => Promise<void> }) {
				commands.set(name, options.handler);
			},
			on(name: string, handler: (event: any, context: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		createPiUndoExtension(async () => ({
			controller: {
				history: () => ({ undoCount: 1, redoCount: 0, locked: false }),
				listCheckpoints: () => [],
				recover: async () => {}, captureFailed: () => false, captureFailureReason: () => undefined, warmUp: () => {},
				prepareInput: async () => ({ action: "continue" as const }),
				beforeAgentStart: async () => {},
				agentSettled: async () => {},
				undo: async () => {
					if (operationInFlight) return { code: "busy" as const, changedFiles: 0 };
					operationInFlight = true;
					markStarted!();
					const result = await new Promise<OperationResult>((resolve) => { finishFirst = resolve; });
					operationInFlight = false;
					return result;
				},
				redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
				beforeTree: async () => undefined,
				afterTree: async () => {},
			},
			reporter: new StatusReporter(sessionContext),
			setCommandContext(next) {
				currentContext = next;
				assigned.push(next);
			},
		}))(pi);
		await handlers.get("session_start")!({}, sessionContext);

		const first = commands.get("undo")!("", firstCommandContext);
		await started;
		expect(currentContext).toBe(firstCommandContext);

		await commands.get("undo")!("", secondCommandContext);
		expect(currentContext).toBe(firstCommandContext);
		expect(assigned).toEqual([firstCommandContext]);
		expect(notifications).toEqual([["busy files:0", "warning"]]);

		finishFirst!({ code: "ok", changedFiles: 1 });
		await first;
		expect(currentContext).toBeUndefined();
		expect(assigned).toEqual([firstCommandContext, undefined]);
		expect(notifications).toEqual([
			["busy files:0", "warning"],
			["ok files:1", "info"],
		]);
	});

	it("成功 undo 在空 TUI editor 中回填原始 prompt", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const commands = new Map<string, (args: string, context: any) => Promise<void>>();
		let editor = "";
		const pi = {
			registerCommand(name: string, options: { handler: (args: string, context: any) => Promise<void> }) {
				commands.set(name, options.handler);
			},
			on(name: string, handler: (event: any, context: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		const context = {
			mode: "tui" as const,
			ui: {
				setStatus: () => {},
				notify: () => {},
				getEditorText: () => editor,
				setEditorText: (text: string) => { editor = text; },
			},
		};
		createPiUndoExtension(async () => ({
			controller: {
				history: () => ({ undoCount: 0, redoCount: 1, locked: false }),
				listCheckpoints: () => [],
				recover: async () => {}, captureFailed: () => false, captureFailureReason: () => undefined, warmUp: () => {},
				prepareInput: async () => ({ action: "continue" as const }),
				beforeAgentStart: async () => {},
				agentSettled: async () => {},
				undo: async () => ({ code: "ok" as const, changedFiles: 1, refillPrompt: "原始 prompt" }),
				redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
				beforeTree: async () => undefined,
				afterTree: async () => {},
			},
			reporter: new StatusReporter(context),
		}))(pi);
		await handlers.get("session_start")!({ type: "session_start" }, context);

		await commands.get("undo")!("", context);

		expect(editor).toBe("原始 prompt");
	});

	it("/diff 在非 TUI 模式输出行数摘要，在 TUI 取消选择时无需读取正文", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const commands = new Map<string, (args: string, context: any) => Promise<void>>();
		const notifications: string[] = [];
		const beforeId = "a".repeat(64);
		const afterId = "b".repeat(64);
		let blobReads = 0;
		const checkpoint = {
			beforeManifestId: beforeId,
			afterManifestId: afterId,
			changedPaths: ["src/value.ts"],
			rawPrompt: "更新 value",
		};
		const manifest = (manifestId: string) => ({
			schemaVersion: 1 as const,
			manifestId,
			workspaceIdentity: "/workspace",
			topologyFingerprint: "c".repeat(64),
			coverage: "complete",
			roots: [{
				relativeRoot: ".", parentRoot: null, state: "active" as const,
				sourceIdentity: "source", privateRepositoryId: "private", treeId: "d".repeat(40),
				coverage: "complete", ignorePolicy: "git-check-ignore-v1", ignoredPresentPaths: [],
				ignoreClosure: "e".repeat(64), objectClosure: "f".repeat(64),
			}],
			createdAt: "2026-07-26T00:00:00.000Z",
		});
		const context = {
			mode: "print" as const,
			ui: {
				setStatus: () => {},
				notify: (message: string) => { notifications.push(message); },
				getEditorText: () => "",
				setEditorText: () => {},
			},
		};
		const pi = {
			registerCommand(name: string, options: { handler: (args: string, context: any) => Promise<void> }) {
				commands.set(name, options.handler);
			},
			on(name: string, handler: (event: any, context: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		createPiUndoExtension(async () => ({
			controller: {
				history: () => ({ undoCount: 1, redoCount: 0, locked: false }),
				listCheckpoints: () => [checkpoint as any],
				recover: async () => {}, captureFailed: () => false, captureFailureReason: () => undefined, warmUp: () => {}, prepareInput: async () => ({ action: "continue" as const }),
				beforeAgentStart: async () => {}, agentSettled: async () => {},
				undo: async () => ({ code: "noop" as const, changedFiles: 0 }),
				redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
				beforeTree: async () => undefined, afterTree: async () => {},
			},
			reporter: new StatusReporter(context),
			diffSource: {
				loadManifest: async (id: any) => manifest(id) as any,
				listTree: async (id: any) => [{
					relativePath: "src/value.ts", kind: "file" as const, mode: 0o100644,
					blobId: id === beforeId ? "old" : "new", size: 4, rootHash: "tree",
				}],
				readBlob: async (_id: any, _root: string, blobId: string) => {
					blobReads++;
					return Buffer.from(blobId === "old" ? "old\n" : "new\n");
				},
			},
		}))(pi);
		await handlers.get("session_start")!({}, context);

		await commands.get("diff")!("", context);
		expect(notifications).toEqual(["Run #1: 更新 value — 1 file(s), +1 -1: src/value.ts"]);
		expect(blobReads).toBe(2);

		const select = vi.fn().mockResolvedValue(undefined);
		await commands.get("diff")!("", { ...context, mode: "tui", ui: { ...context.ui, select } });
		expect(select).toHaveBeenCalledWith("Run #1: 更新 value", ["M src/value.ts", "← Close"]);
		expect(blobReads).toBe(2);
	});

	it("/diff 在没有历史时给出提示", async () => {
		const handlers = new Map<string, (event: any, context: any) => any>();
		const commands = new Map<string, (args: string, context: any) => Promise<void>>();
		const notifications: string[] = [];
		const context = {
			mode: "print" as const,
			ui: { setStatus: () => {}, notify: (message: string) => { notifications.push(message); }, getEditorText: () => "", setEditorText: () => {} },
		};
		const pi = {
			registerCommand(name: string, options: { handler: (args: string, context: any) => Promise<void> }) { commands.set(name, options.handler); },
			on(name: string, handler: (event: any, context: any) => any) { handlers.set(name, handler); },
		} as unknown as ExtensionAPI;
		createPiUndoExtension(async () => ({
			controller: {
				history: () => ({ undoCount: 0, redoCount: 0, locked: false }), listCheckpoints: () => [], recover: async () => {}, captureFailed: () => false, captureFailureReason: () => undefined, warmUp: () => {},
				prepareInput: async () => ({ action: "continue" as const }), beforeAgentStart: async () => {}, agentSettled: async () => {},
				undo: async () => ({ code: "noop" as const, changedFiles: 0 }), redo: async () => ({ code: "noop" as const, changedFiles: 0 }),
				beforeTree: async () => undefined, afterTree: async () => {},
			},
			reporter: new StatusReporter(context), diffSource: {} as any,
		}))(pi);
		await handlers.get("session_start")!({}, context);

		await commands.get("diff")!("", context);
		expect(notifications).toEqual(["No recorded Agent runs to diff"]);
	});
});

describe("StatusReporter", () => {
	function context(mode: "tui" | "rpc" | "print" | "json", initialEditor = "") {
		let editor = initialEditor;
		const statuses: Array<[string, string | undefined]> = [];
		const notifications: Array<[string, string | undefined]> = [];
		return {
			statuses,
			notifications,
			get editor() { return editor; },
			value: {
				mode,
				ui: {
					setStatus: (key: string, text: string | undefined) => { statuses.push([key, text]); },
					notify: (text: string, type?: string) => { notifications.push([text, type]); },
					getEditorText: () => editor,
					setEditorText: (text: string) => { editor = text; },
				},
			},
		};
	}

	it("history_paused 通知展示前一轮文件规模与 settled 捕获诊断", () => {
		const fake = context("tui");
		const reporter = new StatusReporter(fake.value);

		reporter.result({
			code: "history_paused",
			changedFiles: 0,
			settlement: {
				outcome: "failed",
				durationMs: 117_484,
				changedFiles: 12,
				failureStage: "settled.capture",
				failureName: "SnapshotStoreError",
				failureCode: "capture_failed",
				timings: [{ phase: "settled.captureBaseline", durationMs: 117_400 }],
				captures: [{
					strategy: "baseline-fallback",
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
			}],
			},
		});

		expect(fake.notifications[0]![0]).toContain("changed:12 scan:12000 hit:11500 hash:500");
		expect(fake.notifications[0]![0]).toContain("settled:117484ms");
	});

	it("所有状态只使用 pi-undo footer key，并清理换行、路径、token 与控制字符", () => {
		const fake = context("tui");
		const reporter = new StatusReporter(fake.value);

		reporter.setReady(2, 1);
		reporter.setPhase("restoring\n/private/tmp/secret sk-testTOKEN123\u0007");
		reporter.setRecoveryRequired("broken\nstate");
		reporter.setRecoveryRequired("mutation_conflict", { files: 2, opId: "operation-1" });
		reporter.clear();

		expect(fake.statuses.map(([key]) => key)).toEqual(["pi-undo", "pi-undo", "pi-undo", "pi-undo", "pi-undo"]);
		expect(fake.statuses[0]![1]).toContain("undo:2");
		expect(fake.statuses[1]![1]).not.toMatch(/[\n\r\u0007]|private|secret|TOKEN/);
		expect(fake.statuses[3]![1]).toBe("recovery_required reason:mutation_conflict files:2 op:operation-1");
		expect(fake.statuses.at(-1)).toEqual(["pi-undo", undefined]);
	});

	it("Windows、UNC、Unicode 与含特殊字符路径同样脱敏", () => {
		const fake = context("tui");
		const reporter = new StatusReporter(fake.value);
		reporter.setPhase("missing C:\\Users\\alice\\secret-project\\a.txt");
		reporter.setPhase("missing 'C:\\Users\\alice\\secret-project\\a.txt'");
		reporter.setPhase("share \\\\fileserver\\团队共享\\secret.txt");
		reporter.setPhase("missing /Users/david/我的项目/secret.txt");
		reporter.setPhase("check /Users/david/MyProjects/pi-extensions&packages/pi-undo/src/a.ts");
		reporter.setPhase('open "/Users/david/My Projects/secret.txt" failed');
		for (const [, text] of fake.statuses) {
			expect(text).toContain("<path>");
			expect(text).not.toMatch(/alice|secret|我的项目|packages|团队共享|My Projects|david/i);
		}
	});

	it.each(["inputCapture", "checkpoint"])("快速发布检查点不能隐藏慢等待（%s）或截断操作 ID", (phase) => {
		const tui = context("tui");
		const reporter = new StatusReporter(tui.value);
		const opId = "op-11111111-2222-4333-8444-555555555555";
		reporter.startOperation(opId);
		reporter.result({
			code: "ok", changedFiles: 0,
			timings: [
				{ phase, durationMs: 11_836 }, { phase: "journal", durationMs: 35 },
				{ phase: "commit", durationMs: 19 }, { phase: "lock", durationMs: 6 },
				{ phase: "cursor", durationMs: 6 }, { phase: "settled.checkpoint", durationMs: 0 },
			],
		}, 11_917);
		expect(tui.notifications[0]![0]).toContain(`total:11917ms ${phase}:11836ms`);
		expect(tui.notifications[0]![0].endsWith(" op:" + opId)).toBe(true);
	});

	it("操作结果使用单行 notify，并按模式安全回填 prompt", () => {
		const tui = context("tui");
		const tuiReporter = new StatusReporter(tui.value);
		tuiReporter.result({
			code: "ok",
			changedFiles: 3,
			message: "done\n/path/file",
			timings: [
				{ phase: "navigate", durationMs: 9_000 },
				{ phase: "apply", durationMs: 600 },
			],
		}, 10_250);

		expect(tui.notifications[0]![0]).not.toContain("\n");
		expect(tui.notifications[0]![0]).toContain("total:10250ms navigate:9000ms apply:600ms");
		expect(tuiReporter.refillPrompt("原始 prompt")).toBe("written");
		expect(tui.editor).toBe("原始 prompt");
		expect(new StatusReporter(context("tui", "用户正在输入").value).refillPrompt("旧 prompt")).toBe("skipped");
		expect(new StatusReporter(context("rpc").value).refillPrompt("旧 prompt")).toBe("requested");
		expect(new StatusReporter(context("print").value).refillPrompt("旧 prompt")).toBe("unsupported");
		expect(new StatusReporter(context("json").value).refillPrompt("旧 prompt")).toBe("unsupported");
	});
});
