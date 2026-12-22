import { bashOutputs, moveTargets } from "./bash-outputs.ts";
import { createEditTool, createWriteTool, type ExtensionAPI, type ToolCallEvent } from "@earendil-works/pi-coding-agent";

type Tool = ReturnType<ExtensionAPI["getAllTools"]>[number];
type Call = { id: string; name: string; arguments: Record<string, unknown> };
type Kind = "read" | "local" | "shell" | "delegate" | "observed-delegate" | "sandbox" | "unknown";

const readers = new Set(["read", "ls", "grep", "find"]);
/** 这些工具只操作会话、网络或诊断状态，不会修改当前工作区。 */
const nonWorkspaceTools = new Set([
	"todo", "tool_search", "lsp_diagnostics",
	"web_search", "source_check", "fetch_content", "get_search_content",
	"pi_memory_search", "pi_memory_read", "pi_memory_propose", "pi_memory_update",
	"pi_compact_recall", "pi_compact_new_context",
]);
// 兼容只提供来源的宿主；若同时给出注册路径，不能把其他内置扩展的工具当作本地文件工具。
const builtin = (tool?: Tool) => tool?.sourceInfo?.source === "builtin" &&
	(tool.sourceInfo.path === undefined || tool.sourceInfo.path === "builtin:" + tool.name);
const trusted = (key: string, name: string) => process.env[key]?.split(",").some((entry) => entry.trim() === name);

function kind(tool?: Tool, fallbackName?: string): Kind {
	const candidateName = tool?.name ?? fallbackName;
	if (candidateName !== undefined && nonWorkspaceTools.has(candidateName) && tool?.reachesTools === undefined) return "read";
	if (!tool) return "unknown";
	const { name, sourceInfo, annotations } = tool;
	if (builtin(tool) && readers.has(name)) return "read";
	if (builtin(tool) && (name === "write" || name === "edit")) return "local";
	if (builtin(tool) && name === "bash") return "shell";
	if (sourceInfo?.source === "builtin") {
		if (name === "tool_search" && sourceInfo.path === "builtin:tool-search") return "read";
		// Pi 内置沙箱通过 ctx.executeTool 派发，具体写入仍经过每一次嵌套工具的钩子。
		if (name === "codemode" && sourceInfo.path === "builtin:codemode" && tool.reachesTools) return "sandbox";
	}
	if (["write", "edit", "bash", "codemode"].includes(name)) return "unknown";
	// MCP 的提示来自工具作者，不能单凭提示降级。用户必须按注册名明确信任。
	if (annotations?.readOnlyHint === true && !annotations.destructiveHint && !tool.reachesTools &&
		trusted("PI_UNDO_TRUSTED_READ_ONLY_TOOLS", name)) return "read";
	if (!builtin(tool) && !tool?.reachesTools && trusted("PI_UNDO_OBSERVED_DELEGATE_TOOLS", name)) return "observed-delegate";
	if (!builtin(tool) && trusted("PI_UNDO_DELEGATE_TOOLS", name)) return "delegate";
	return "unknown";
}

// 同一批中 Pi 会逐项预检。仅复用宿主给出的候选拼写，不缓存文件是否存在或最终选中的目标。
const spellings = new WeakMap<Call, { cwd: string; name: string; path: string; targets: string[] }>();

/** 不依赖 SDK 私有模块。让同版 edit 在空目录语义下依次报告所有候选，write 只报告唯一落点。 */
async function fileTargets(cwd: string, call: Call): Promise<string[]> {
	const { name, arguments: { path } } = call;
	if (typeof path !== "string") throw new Error("文件路径无效");
	if (/^[a-zA-Z0-9_./-]+$/.test(path) && !(process.platform === "win32" && path.startsWith("/"))) return [path];
	const known = spellings.get(call);
	if (known?.cwd === cwd && known.name === name && known.path === path) return known.targets;
	const targets: string[] = [];
	if (name === "write") {
		await createWriteTool(cwd, { operations: {
			mkdir: async () => {}, writeFile: async (absolute) => { targets.push(absolute); },
		} }).execute("pi-undo-path", { path, content: "" });
	} else {
		const missing = Object.assign(new Error("路径探测"), { code: "ENOENT" });
		await createEditTool(cwd, { operations: {
			access: async (absolute) => { targets.push(absolute); throw missing; },
			readFile: async () => { throw missing; }, writeFile: async () => { throw missing; },
		} }).execute("pi-undo-path", { path, edits: [{ oldText: "a", newText: "b" }] }).catch((error) => {
			if (!targets.length) throw error;
		});
	}
	if (!targets.length) throw new Error("宿主未提供候选路径");
	spellings.set(call, { cwd, name, path, targets });
	return targets;
}

async function filePolicy(cwd: string, files: readonly Call[], id: string) {
	try {
		const groups = await Promise.all(files.map((file) => fileTargets(cwd, file)));
		// 批次共用快照和跨窗口租约；进程内只串行化当前调用可能命中的文件。
		return { builtin: true, scope: [...new Set(groups.flat())], targets: groups[files.findIndex((file) => file.id === id)] };
	} catch {
		return { block: true, reason: "pi-undo：无法确认本批文件工具的目标路径，未执行工具。" } as const;
	}
}

export async function toolPolicy(tools: readonly Tool[], event: ToolCallEvent, batch: readonly Call[], observeBash = false, cwd = process.cwd()) {
	const registry = new Map(tools.map((tool) => [tool.name, tool]));
	const tool = registry.get(event.toolName);
	const role = kind(tool, event.toolName);
	if (role === "read") return { skip: true } as const;
	const roleOf = (name: string) => kind(registry.get(name), name);
	const call = batch.find((c) => c.id === event.toolCallId && c.name === event.toolName);
	const writers = batch.filter((c) => roleOf(c.name) !== "read");
	if (role === "observed-delegate" && !event.parentToolCallId && call &&
		writers.every((c) => roleOf(c.name) === "observed-delegate")) {
		// 这些 runner 会把实际文件操作放在独立进程中；父窗口在完整调用期间独占工作区，
		// 仅把调用前后可核验的文件差异归入父轮次。混合批次仍按未知工具保守处理。
		return { builtin: false, scope: undefined, exclusiveObservation: true, observedDelegation: true } as const;
	}
	if (role === "delegate" || role === "sandbox") {
		if (!event.parentToolCallId && call && writers.every((c) => roleOf(c.name) === role)) {
			return { skip: true } as const;
		}
		if (role === "delegate") return { block: true, reason: "pi-undo：独立 Agent 调度请与写入工具分批调用。" } as const;
	}
	const path = "path" in event.input ? event.input.path : undefined;
	// 内置沙箱的实际本地调用已经有独立的执行与结束钩子，不能把整个沙箱当成一个未知写入者。
	if (role === "local" && event.parentToolCallId && typeof path === "string") {
		return filePolicy(cwd, [{ id: event.toolCallId, name: event.toolName, arguments: { path } }], event.toolCallId);
	}
	// 内置 Bash 按启动工作区协调，不从脚本推断读写范围。嵌套调用不属于外层消息的工具列表。
	if (role === "shell" && (event.parentToolCallId || !batch.length)) {
		const outputs = observeBash && event.toolName === "bash" ? bashOutputs(event.input.command) : undefined;
		return { builtin: true, scope: { workspacePaths: [], bashTargets: outputs?.map((o) => o.path),
			redirects: outputs?.filter((o) => o.bytes).map((o) => o.path) } };
	}
	if (!event.parentToolCallId && call && (role === "shell" || (role === "local" && call.arguments.path === path))) {
		const paths: string[] = [];
		let shell = false;
		for (const writer of writers) {
			const entry = roleOf(writer.name);
			if (entry === "shell") shell = true;
			else if (entry === "local" && typeof writer.arguments.path === "string") paths.push(writer.arguments.path);
			else return { builtin: true, scope: undefined };
		}
		if (!shell) return filePolicy(cwd, writers, event.toolCallId);
		const commands = writers.map((writer) => bashOutputs(writer.arguments.command));
		const bashTargets = !paths.length && event.toolName === "bash" && event.input.command === call.arguments.command && commands.every((outputs) => outputs !== undefined)
			? commands.flatMap((outputs) => outputs.map(({ path }) => path)) : undefined;
		const redirects = observeBash && bashTargets && commands.length === 1
			? commands[0]?.filter((o) => o.bytes).map((o) => o.path) : undefined;
		// 只有接管启动回调的默认 Bash 才能在执行前绑定命令。自定义前缀等仍需完整观察。
		const captureTargets = observeBash && commands.length === 1 && event.toolName === "bash" && event.input.command === call.arguments.command
			? bashTargets ?? moveTargets(event.input.command) : undefined;
		return { builtin: true, scope: { workspacePaths: paths, bashTargets, redirects, captureTargets } };
	}
	return { builtin: builtin(tool), scope: undefined };
}
