import { resolve } from "node:path";
import { createBashToolDefinition, createEditToolDefinition, createWriteToolDefinition, type ExtensionAPI, type ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { canonicalJson, checksum } from "./encoding.ts";

type Tool = ReturnType<ExtensionAPI["getAllTools"]>[number];
type Enter = () => Promise<{ block: true; reason: string } | undefined>;
type Leave = (isError: boolean) => Promise<void>;

/** Pi 先串行预检，再执行同批工具。把文件租约移到 SDK 真正执行前，不能在预检里等兄弟调用。 */
export class LocalToolDispatch {
	private readonly registered = new Map<string, object>();
	private readonly pending = new Map<string, { keys: string[]; input: string; enter: Enter; leave: Leave }>();
	private readonly tails = new Map<string, Promise<void>>();

	tools(pi: ExtensionAPI): Tool[] {
		return (pi.getAllTools?.() ?? []).map((tool) => this.registered.has(tool.name) && this.registered.get(tool.name) === tool.parameters
			? { ...tool, sourceInfo: { ...tool.sourceInfo, source: "builtin", path: "builtin:" + tool.name } } : tool);
	}

	install(pi: ExtensionAPI, cwd: string, launch?: (id: string, input: unknown) => Promise<void>): void {
		if (!pi.registerTool || !pi.getActiveTools || !pi.getAllTools) return;
		const active = new Set(pi.getActiveTools());
		for (const tool of pi.getAllTools()) {
			if (!active.has(tool.name) || tool.sourceInfo?.source !== "builtin" || tool.sourceInfo.path !== "builtin:" + tool.name) continue;
			// 不接管用户同名工具，也不激活被禁用的工具。参数对象的独立引用用于辨别之后的同名覆盖。
			if (tool.name === "bash" && launch && pi.getSettings && process.env.PI_UNDO_BASH_REVIEW !== "1") {
				// 沿用 SDK 的完整执行路径，不拆命令、不改输入。自定义 Shell 或前缀不接管。
				const settings = pi.getSettings();
				if (settings.shellPath || settings.shellCommandPrefix) continue;
				const definition = createBashToolDefinition(cwd), parameters = { ...definition.parameters };
				pi.registerTool({ ...definition, parameters, execute: async (...args) => {
					await launch(args[0], args[1]);
					return definition.execute(...args);
				} });
				this.registered.set(tool.name, parameters);
			} else if (tool.name === "write") {
				const definition = createWriteToolDefinition(cwd), parameters = { ...definition.parameters };
				pi.registerTool({ ...definition, parameters, execute: (...args) =>
					this.execute(args[0], args[1], () => definition.execute(...args)) });
				this.registered.set(tool.name, parameters);
			} else if (tool.name === "edit") {
				const definition = createEditToolDefinition(cwd), parameters = { ...definition.parameters };
				pi.registerTool({ ...definition, parameters, execute: (...args) =>
					this.execute(args[0], args[1], () => definition.execute(...args)) });
				this.registered.set(tool.name, parameters);
			}
		}
	}

	defer(event: ToolCallEvent, cwd: string, paths: readonly string[], enter: Enter, leave: Leave): { block: true; reason: string } | undefined {
		if (this.pending.has(event.toolCallId)) return { block: true, reason: "pi-undo：重复的工具调用标识" };
		const keys = paths.map((path) => resolve(cwd, path).normalize("NFC").toUpperCase().normalize("NFC"));
		this.pending.set(event.toolCallId, { keys, input: checksum(canonicalJson(event.input)), enter, leave });
	}

	private async execute<T>(id: string, input: unknown, run: () => Promise<T>): Promise<T> {
		const task = this.pending.get(id);
		if (!task) return run(); // 未启用运行时或预检已经保护了混合批次。
		this.pending.delete(id);
		const previous = task.keys.map((key) => this.tails.get(key));
		let done!: () => void;
		const tail = new Promise<void>((resolve) => { done = resolve; });
		for (const key of task.keys) this.tails.set(key, tail);
		try {
			await Promise.all(previous);
			if (task.input !== checksum(canonicalJson(input))) throw new Error("pi-undo：工具参数在预检后发生变化");
			const blocked = await task.enter();
			if (blocked) throw new Error(blocked.reason);
			let failed = true;
			try {
				const result = await run();
				failed = false;
				return result;
			} finally { await task.leave(failed); }
		} finally {
			for (const key of task.keys) if (this.tails.get(key) === tail) this.tails.delete(key);
			done();
		}
	}

	cancel(id: string): void { this.pending.delete(id); }
	clear(): void { this.pending.clear(); }
	owns(name: string): boolean { return this.registered.has(name); }
}
