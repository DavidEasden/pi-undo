import { appendFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import { RestoreEngine } from "../src/restore-engine.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { closeHarness, createHarness, createTempRoot } from "./pi-sdk.fixture.ts";

const cwd = process.env.PI_UNDO_READ_ONLY_BENCH_CWD;

/** 只读指定工作区。旧版可先完成一次空闲预热，两版都在用户消息入树时中断，不让模型或工具执行。 */
it.skipIf(!cwd)("从中断到仅撤回对话的实际等待", async () => {
	const { sessionDir, agentDir } = await createTempRoot();
	let entered!: () => void, release!: () => void, warmed!: () => void;
	const atUser = new Promise<void>((resolve) => { entered = resolve; });
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const warm = new Promise<void>((resolve) => { warmed = resolve; });
	using discovery = vi.spyOn(RootDiscovery.prototype, "discover");
	using fileDiscovery = vi.spyOn(FilesystemDiscovery.prototype, "discover");
	using apply = vi.spyOn(RestoreEngine.prototype, "apply").mockRejectedValue(new Error("基准禁止修改工作区"));
	function trackCapture(store: SnapshotStore) {
		const original = store.capture;
		return vi.spyOn(store, "capture").mockImplementation(async function (this: SnapshotStore, ...args) {
			const manifest = await original.apply(this, args); warmed(); return manifest;
		});
	}
	using capture = trackCapture(SnapshotStore.prototype);
	using fileCapture = trackCapture(FilesystemSnapshotStore.prototype);
	using baseline = vi.spyOn(SnapshotStore.prototype, "captureBaseline");
	using fileBaseline = vi.spyOn(FilesystemSnapshotStore.prototype, "captureBaseline");
	const harness = await createHarness({ workspace: cwd!, agentDir, tools: [], mode: "tui",
		sessionManager: SessionManager.create(cwd!, sessionDir), additionalExtensions: [(pi) => pi.on("message_end", async (event) => {
			if (event.message.role === "user") await gate;
		})] });
	try {
		if (process.env.PI_UNDO_BENCH_WAIT_WARM === "1") await warm;
		const controller = harness.runtime().controller, commit = controller.commitInput!.bind(controller);
		using boundary = vi.spyOn(controller, "commitInput").mockImplementation((signal) => { entered(); return commit(signal); });
		harness.faux.setResponses([fauxAssistantMessage("不应开始输出")]);
		const start = performance.now();
		const run = harness.session.prompt("立即中断，不调用工具");
		await atUser;
		const abort = harness.session.abort(); release();
		await Promise.all([abort, run]);
		const command = performance.now();
		await harness.session.prompt("/undo");
		const end = performance.now();
		expect(harness.faux.state.callCount).toBe(0);
		expect(controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
		expect(harness.notices.some(({ text }) => text.startsWith("ok files:0"))).toBe(true);
		expect(apply).not.toHaveBeenCalled();
		const captures = [...capture.mock.calls, ...fileCapture.mock.calls];
		const row = JSON.stringify({ undoMs: Math.round(end - command), inputToUndoMs: Math.round(end - start),
			discoveries: discovery.mock.calls.length + fileDiscovery.mock.calls.length,
			fullCaptures: captures.filter(([, paths]) => !paths).length,
			emptyCaptures: captures.filter(([, paths]) => paths?.length === 0).length,
			baselineChecks: baseline.mock.calls.length + fileBaseline.mock.calls.length });
		if (process.env.PI_UNDO_BENCH_REPORT) await appendFile(process.env.PI_UNDO_BENCH_REPORT, row + "\n");
		else console.log(row);
	} finally { release(); await closeHarness(harness, sessionDir); }
}, 240_000);
