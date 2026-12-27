import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { JournalStore } from "../src/journal.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { createGitRepo, createLocalSubmodule, createNestedRepo, runGit } from "./fixtures.ts";
import { closeHarness, createHarness, createTempRoot, waitForRecoveryDrain } from "./pi-sdk.fixture.ts";

/** 大工作区基准按需运行，常规 CI 通过 performance.test.ts 断言调用次数。 */
describe.skipIf(process.env.PI_UNDO_LARGE_WORKSPACE !== "1")("大型工作区真实 SDK 基准", () => {
	it.each([
		{ packages: 3_000, changedFiles: 1 },
		{ packages: 3_000, changedFiles: 100 },
		{ packages: 10_000, changedFiles: 1 },
		{ packages: 10_000, changedFiles: 100 },
	])("$packages 个依赖包，修改 $changedFiles 个文件", async ({ packages, changedFiles }) => {
		const temp = await createTempRoot();
		const roots = Number(process.env.PI_UNDO_BENCH_ROOTS ?? "1");
		expect(Number.isSafeInteger(roots) && roots > 0).toBe(true);
		const gitBacked = process.env.PI_UNDO_BENCH_GIT === "1" || roots > 1;
		if (gitBacked) await createGitRepo(temp.workspace);
		const mixed = process.env.PI_UNDO_BENCH_MIXED_ROOTS === "1";
		if (mixed) expect(roots).toBeGreaterThanOrEqual(4);
		for (let index = 1; index < roots; index += 1) {
			const path = `repositories/root-${index}`;
			// 先创建工作树，避免其检出额外带入一个未初始化的子模块根。
			if (mixed && index === 1) await runGit(temp.workspace, ["worktree", "add", "--detach", path]);
			else if (mixed && index === 2) await createLocalSubmodule(temp.workspace, path, await createGitRepo(join(temp.root, "source")));
			else await createNestedRepo(temp.workspace, path);
		}
		await writeFile(join(temp.workspace, ".gitignore"), "node_modules/\n");
		const paths = Array.from({ length: changedFiles }, (_, index) => {
			const prefix = index % roots === 0 ? "" : `repositories/root-${index % roots}/`;
			return `${prefix}value-${index}.txt`;
		});
		const distinctContents = process.env.PI_UNDO_BENCH_DISTINCT_CONTENTS === "1";
		const contents = (path: string, version: "before" | "after") => distinctContents ? `${version}:${path}\n` : version + "\n";
		const createVisibleFiles = () => Promise.all(paths.map((path) => writeFile(join(temp.workspace, path), contents(path, "before"))));
		const existingFiles = process.env.PI_UNDO_BENCH_EXISTING_FILES === "1";
		if (existingFiles) {
			await createVisibleFiles();
			// 另测已有文件覆盖；避开 Created 合并事件后再建依赖，保留近期目录缓存。
			await delay(2_100);
		}
		for (let offset = 0; offset < packages; offset += 64) {
			await Promise.all(Array.from({ length: Math.min(64, packages - offset) }, async (_, index) => {
				const directory = join(temp.workspace, "node_modules", `package-${offset + index}`, "lib");
				await mkdir(directory, { recursive: true });
				await writeFile(join(directory, "index.js"), "依赖内容\n");
			}));
		}
		if (!existingFiles) await createVisibleFiles();
		// 独立诊断组：仅去掉离线模型逐块的定时器，仍发送同样的工具参数和 SDK 事件。
		const modelDelayDisabled = process.env.PI_UNDO_BENCH_NO_MODEL_DELAY === "1";
		const startup = performance.now();
		const harness = await createHarness({
			...(modelDelayDisabled ? { tokensPerSecond: 0 } : {}),
			workspace: temp.workspace, agentDir: temp.agentDir,
			sessionManager: SessionManager.create(temp.workspace, temp.sessionDir),
		});
		const startupMs = Math.round(performance.now() - startup);
		try {
			harness.faux.setResponses([
				fauxAssistantMessage(paths.map((path) => fauxToolCall("write", { path, content: contents(path, "after") })), { stopReason: "toolUse" }),
				fauxAssistantMessage("完成"),
			]);
			// 单独记录 agent_settled 到检查点发布的等待，不把工具执行或后续 undo 算进来。
			const controller = harness.runtime().controller;
			const settle = controller.agentSettled.bind(controller);
			let checkpointMs: number | undefined;
			const timer = vi.spyOn(controller, "agentSettled").mockImplementation(async () => {
				const started = performance.now();
				await settle();
				checkpointMs = Math.round(performance.now() - started);
			});
			// 从普通输入开始计时，包含输入基线、离线工具执行、结算与首次撤销。
			const inputStarted = performance.now();
			let firstToolStartMs: number | undefined, userBoundaryMs: number | undefined, firstAssistantAt: number | undefined;
			let assistantToToolMs: number | undefined;
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "message_end" && event.message.role === "user" && userBoundaryMs === undefined) {
					userBoundaryMs = Math.round(performance.now() - inputStarted);
				}
				if (event.type === "message_start" && event.message.role === "assistant") firstAssistantAt ??= performance.now();
				if (event.type === "tool_execution_start" && firstToolStartMs === undefined) {
					const now = performance.now();
					firstToolStartMs = Math.round(now - inputStarted);
					if (firstAssistantAt !== undefined) assistantToToolMs = Math.round(now - firstAssistantAt);
				}
			});
			let promptMs: number;
			let inputToUndoMs: number | undefined;
			let inputToFinalizedMs: number | undefined;
			try {
				await harness.session.prompt("更新测试文件");
				promptMs = Math.round(performance.now() - inputStarted);
				expect(controller.listCheckpoints().at(-1)?.changedPaths).toEqual([...paths].sort());
				expect(checkpointMs).toBeDefined();
				expect(firstToolStartMs).toBeDefined();
			} finally { unsubscribe(); timer.mockRestore(); }
			// 可选等待计入完整周期，不计入命令耗时；默认立即撤销，不给后台物化额外时间。
			const delayMs = Number(process.env.PI_UNDO_BENCH_DELAY_MS ?? "0");
			expect(Number.isFinite(delayMs) && delayMs >= 0).toBe(true);
			if (delayMs > 0) await delay(delayMs);
			const timings: number[] = [];
			const finalizedTimings: number[] = [];
			const redoTimings: number[] = [];
			let firstOp: string | undefined, cursorAt: number | undefined, cursorToCommittedMs: number | undefined;
			const setPhases = JournalStore.prototype.setPhases;
			const phases = vi.spyOn(JournalStore.prototype, "setPhases").mockImplementation(async function (this: JournalStore, id, transitions) {
				await setPhases.call(this, id, transitions);
				if (firstOp === undefined && transitions.at(-1)?.phase === "CURSOR_COMMITTED") {
					firstOp = id; cursorAt = performance.now();
				} else if (id === firstOp && cursorAt !== undefined && transitions.at(-1)?.phase === "COMMITTED") {
					cursorToCommittedMs = Math.round(performance.now() - cursorAt);
				}
			});
			const scans: number[] = [];
			let peakRss = process.memoryUsage().rss;
			const loopDelay = monitorEventLoopDelay({ resolution: 10 });
			loopDelay.enable();
			const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 20);
			try {
				for (let attempt = 0; attempt < 3; attempt += 1) {
					const discovery = vi.spyOn(RootDiscovery.prototype, "discover");
					const started = performance.now();
					try {
						await harness.session.prompt("/undo");
						const finished = performance.now();
						timings.push(Math.round(finished - started));
						if (attempt === 0) inputToUndoMs = Math.round(finished - inputStarted);
						scans.push(discovery.mock.calls.length);
					} finally {
						discovery.mockRestore();
					}
					for (const path of paths) expect(await readFile(join(temp.workspace, path), "utf8")).toBe(contents(path, "before"));
					expect(harness.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
					await waitForRecoveryDrain(temp.sessionDir);
					if (attempt === 0) {
						// 新会话的首次事务必须实际存在且成功提交；空目录或 ABORTED 不能冒充达标。
						const directory = join(temp.sessionDir, ".pi-undo", "transactions");
						const ops = (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isDirectory());
						expect(ops).toHaveLength(1);
						const state = JSON.parse(await readFile(join(directory, ops[0]!.name, "state.json"), "utf8"));
						expect(state).toMatchObject({ opId: ops[0]!.name, phase: "COMMITTED" });
					}
					const finalized = performance.now();
					finalizedTimings.push(Math.round(finalized - started));
					if (attempt === 0) inputToFinalizedMs = finalized - inputStarted;
					const redoStarted = performance.now();
					await harness.session.prompt("/redo");
					redoTimings.push(Math.round(performance.now() - redoStarted));
					for (const path of paths) expect(await readFile(join(temp.workspace, path), "utf8")).toBe(contents(path, "after"));
					expect(harness.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
					await waitForRecoveryDrain(temp.sessionDir);
				}
			} finally {
				clearInterval(sampler);
				loopDelay.disable();
				phases.mockRestore();
			}
			// 直接 source 核验跳过 safety capture；原生保留 restore-pre/restore-post，
			// TypeScript 回退的异步 settled baseline 至多再做一次完整发现。
			const start = harness.session.sessionManager.getEntries().find(e => e.type === "custom" && e.customType === "pi-undo:start");
			if (start?.type !== "custom") throw new Error("缺少快照起点");
			const { snapshotBackend = "git", snapshotRoots } = start.data as { snapshotBackend?: string; snapshotRoots?: string };
			// 此计数器只观察 Git 根发现；单根 files-git 和纯文件模式不走 RootDiscovery。
			const discoversRoots = snapshotBackend === "git" || snapshotRoots !== undefined;
			const maxScans = !discoversRoots ? 0 : process.env.PI_UNDO_DISABLE_NATIVE === "1" ? 3 : 2;
			const minScans = discoversRoots ? 2 : 0;
			for (const scan of scans) {
				expect(scan).toBeGreaterThanOrEqual(minScans);
				expect(scan).toBeLessThanOrEqual(maxScans);
			}
			const report = JSON.stringify({
				packages, changedFiles, roots, mixed, existingFiles, distinctContents, gitBacked, snapshotBackend, modelDelayDisabled, startupMs, firstToolStartMs,
				userBoundaryMs, assistantToToolMs, cursorToCommittedMs, delayMs, promptMs, inputToUndoMs,
				inputToFinalizedMs: Math.round(inputToFinalizedMs!), checkpointMs,
				timingsMs: timings, finalizedTimingsMs: finalizedTimings, redoTimingsMs: redoTimings, scans,
				nativeDisabled: process.env.PI_UNDO_DISABLE_NATIVE === "1",
				medianMs: [...timings].sort((a, b) => a - b)[1],
				peakRssMiB: Math.round(peakRss / 1024 / 1024),
				loopDelayP99Ms: Math.round(loopDelay.percentile(99) / 1e6),
			});
			expect(userBoundaryMs).toBeDefined();
			expect(assistantToToolMs).toBeDefined();
			expect(cursorToCommittedMs).toBeDefined();
			console.log(report);
			if (process.env.PI_UNDO_BENCH_DIAG === "1") {
				const { readdir: listDir } = await import("node:fs/promises");
				const diagDir = join(temp.sessionDir, ".pi-undo", "diagnostics");
				for (const name of await listDir(diagDir).catch(() => [] as string[])) {
					console.log(await readFile(join(diagDir, name), "utf8"));
				}
			}
			if (process.env.PI_UNDO_BENCH_REPORT !== undefined) {
				await appendFile(process.env.PI_UNDO_BENCH_REPORT, `${report}\n`);
			}
			if (process.env.PI_UNDO_BENCH_FINALIZED_BUDGET_MS !== undefined) {
				const budget = Number(process.env.PI_UNDO_BENCH_FINALIZED_BUDGET_MS);
				expect(Number.isFinite(budget) && budget > 0).toBe(true);
				expect(inputToFinalizedMs, "普通输入 → 首次文件核验和事务提交").toBeLessThan(budget);
			}
		} finally {
			await closeHarness(harness, temp.sessionDir);
		}
	}, 120_000);
});
