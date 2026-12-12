import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";

type Tool = ReturnType<ExtensionAPI["getAllTools"]>[number];
type Call = { id: string; name: string; arguments: Record<string, unknown> };
type Kind = "read" | "local" | "delegate" | "sandbox" | "unknown";

const readers = new Set(["read", "ls", "grep", "find"]);
// 兼容只提供来源的宿主；若同时给出注册路径，不能把其他内置扩展的工具当作本地文件工具。
const builtin = (tool?: Tool) => tool?.sourceInfo?.source === "builtin" &&
	(tool.sourceInfo.path === undefined || tool.sourceInfo.path === "builtin:" + tool.name);
const trusted = (key: string, name: string) => process.env[key]?.split(",").some((entry) => entry.trim() === name);

function kind(tool?: Tool): Kind {
	if (!tool) return "unknown";
	const { name, sourceInfo, annotations } = tool;
	if (builtin(tool) && readers.has(name)) return "read";
	if (builtin(tool) && (name === "write" || name === "edit")) return "local";
	if (sourceInfo?.source === "builtin") {
		if (name === "tool_search" && sourceInfo.path === "builtin:tool-search") return "read";
		// Pi 内置沙箱通过 ctx.executeTool 派发，具体写入仍经过每一次嵌套工具的钩子。
		if (name === "codemode" && sourceInfo.path === "builtin:codemode" && tool.reachesTools) return "sandbox";
	}
	if (["write", "edit", "bash", "codemode"].includes(name)) return "unknown";
	// MCP 的提示来自工具作者，不能单凭提示降级。用户必须按注册名明确信任。
	if (annotations?.readOnlyHint === true && !annotations.destructiveHint && !tool.reachesTools &&
		trusted("PI_UNDO_TRUSTED_READ_ONLY_TOOLS", name)) return "read";
	if (!builtin(tool) && trusted("PI_UNDO_DELEGATE_TOOLS", name)) return "delegate";
	return "unknown";
}

export function toolPolicy(tools: readonly Tool[], event: ToolCallEvent, batch: readonly Call[]) {
	const registry = new Map(tools.map((tool) => [tool.name, tool]));
	const tool = registry.get(event.toolName), role = kind(tool);
	if (role === "read") return { skip: true } as const;
	const call = batch.find((c) => c.id === event.toolCallId && c.name === event.toolName);
	const writers = batch.filter((c) => kind(registry.get(c.name)) !== "read");
	if (role === "delegate" || role === "sandbox") {
		if (!event.parentToolCallId && call && writers.every((c) => kind(registry.get(c.name)) === role)) {
			return { skip: true } as const;
		}
		if (role === "delegate") return { block: true, reason: "pi-undo：独立 Agent 调度请与写入工具分批调用。" } as const;
	}
	const path = "path" in event.input ? event.input.path : undefined;
	const local = role === "local" && !event.parentToolCallId && call && call.arguments.path === path &&
		writers.every((c) => kind(registry.get(c.name)) === "local" && typeof c.arguments.path === "string");
	return { builtin: builtin(tool), paths: local ? writers.map((c) => c.arguments.path as string) : undefined };
}
