import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { JournalStore } from "../src/journal.ts";
import { closeHarness, createHarness, createTempRoot, setUpRun, type SdkHarness } from "./pi-sdk.fixture.ts";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

async function setup(backend: string) {
	vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend);
	const temp = await createTempRoot();
	const parent = temp.workspace, child = join(parent, "sub"), otherSessions = join(temp.root, "child-sessions");
	await Promise.all([mkdir(child), mkdir(otherSessions)]);
	const a = join(parent, "A.txt"), b = join(child, "B.txt");
	await Promise.all([writeFile(a, "a0"), writeFile(b, "b0")]);
	const openParent = (file?: string, runChild?: () => Promise<void>, beforeTree?: () => Promise<void>) => createHarness({
		workspace: parent, agentDir: temp.agentDir,
		sessionManager: file === undefined ? SessionManager.create(parent, temp.sessionDir) : SessionManager.open(file),
		additionalExtensions: [(pi) => {
			if (runChild !== undefined) pi.on("tool_result", async (event) => { if (event.toolName === "write") await runChild(); });
			if (beforeTree !== undefined) pi.on("session_before_tree", beforeTree);
		}],
	});
	const openChild = (sessionDir = otherSessions) => createHarness({ workspace: child, agentDir: temp.agentDir,
		sessionManager: SessionManager.create(child, sessionDir) });
	const contents = () => Promise.all([readFile(a, "utf8"), readFile(b, "utf8")]);
	return { ...temp, child, otherSessions, openParent, openChild, contents };
}

describe.each(["git", "files"])("父子独立 Pi 会话 / %s", (backend) => {
	it.each([true, false])("子会话在父工具写入与父结算之间写 B，子会话先启动=%s", async (childFirst) => {
		const t = await setup(backend);
		let child: SdkHarness | undefined = childFirst ? await t.openChild() : undefined;
		let parent = await t.openParent(undefined, async () => {
			if (child === undefined) {
				// 归属与快照格式无关：子会话可在父 run 中途用另一后端启动。
				vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend === "files" ? "git" : "files");
				try { child = await t.openChild(); } finally { vi.stubEnv("PI_UNDO_SNAPSHOT_BACKEND", backend); }
			}
			setUpRun(child.faux, "B.txt", "b1", "完成 B");
			await child.session.prompt("在子目录修改 B");
		});
		try {
			setUpRun(parent.faux, "A.txt", "a1", "完成 A");
			await parent.session.prompt("在父目录修改 A");
			expect(await t.contents()).toEqual(["a1", "b1"]);
			expect(parent.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["A.txt"]);
			expect(child!.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["B.txt"]);
			await parent.session.prompt("/diff");
			expect(parent.notices.at(-1)?.text).toContain("A.txt");
			expect(parent.notices.at(-1)?.text).not.toContain("B.txt");
			await parent.session.prompt("/undo");
			expect(await t.contents()).toEqual(["a0", "b1"]);
			expect(child!.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
			await child!.session.prompt("/undo");
			expect(await t.contents()).toEqual(["a0", "b0"]);
			await child!.session.prompt("/redo");
			await closeHarness(child!, t.otherSessions);
			const file = parent.session.sessionFile!;
			await closeHarness(parent, t.sessionDir);
			parent = await t.openParent(file);
			await parent.session.prompt("/redo");
			expect(await t.contents()).toEqual(["a1", "b1"]);
			expect(parent.runtime().controller.history()).toEqual({ undoCount: 1, redoCount: 0, locked: false });
		} finally {
			await closeHarness(parent, t.sessionDir);
			if (child !== undefined) await closeHarness(child, t.otherSessions);
		}
	});

	it("只允许收回已正常关闭的子工作区，子会话再次修改时自动重新登记", async () => {
		const t = await setup(backend);
		let child = await t.openChild();
		const parent = await t.openParent(), second = await t.openChild();
		try {
			setUpRun(child.faux, "B.txt", "子修改", "完成"); await child.session.prompt("子修改");
			await closeHarness(child, t.otherSessions);
			await parent.session.prompt("/undo-reclaim sub");
			expect(parent.notices.at(-1)?.text).toContain("仍在使用");
			await closeHarness(second, t.otherSessions);
			await parent.session.prompt("/undo-reclaim ../sub"); expect(parent.notices.at(-1)?.text).toContain("未收回");
			await parent.session.prompt("/undo-reclaim sub"); expect(parent.notices.at(-1)?.text).toContain("已收回");
			expect(await t.contents()).toEqual(["a0", "子修改"]);
			setUpRun(parent.faux, "sub/B.txt", "父修改", "完成"); await parent.session.prompt("父修改");
			expect(parent.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual(["sub/B.txt"]);
			await parent.session.prompt("/undo"); expect(await t.contents()).toEqual(["a0", "子修改"]);
			child = await t.openChild();
			setUpRun(child.faux, "B.txt", "子再次修改", "完成"); await child.session.prompt("子再次修改");
			await parent.session.prompt("/redo"); expect(parent.notices.at(-1)?.text).toContain("nested_workspace_conflict");
			expect(await t.contents()).toEqual(["a0", "子再次修改"]);
		} finally {
			await closeHarness(parent, t.sessionDir); await closeHarness(child, t.otherSessions); await closeHarness(second, t.otherSessions);
		}
	});

	it("子工作区已经登记时，父工具即使写入子目录，新父检查点也只撤会话，不冒领文件", async () => {
		const t = await setup(backend);
		const child = await t.openChild(), parent = await t.openParent();
		try {
			setUpRun(child.faux, "B.txt", "第一次子写入", "完成");
			await child.session.prompt("实际修改才接管子目录");
			setUpRun(parent.faux, "sub/B.txt", "来自父工具的写入", "完成");
			await parent.session.prompt("从父目录写到已经独立的子目录");
			expect(parent.runtime().controller.listCheckpoints().at(-1)?.changedPaths).toEqual([]);
			expect(parent.notices.some((n) => n.text.includes("未计入父会话"))).toBe(true);
			await parent.session.prompt("/undo");
			expect(await t.contents()).toEqual(["a0", "来自父工具的写入"]);
			expect(parent.runtime().controller.history()).toEqual({ undoCount: 0, redoCount: 1, locked: false });
		} finally {
			await closeHarness(parent, t.sessionDir);
			await closeHarness(child, t.otherSessions);
		}
	});

	it.each(["undo", "redo"] as const)("子目录后来接管同一文件：重启后旧 /%s 在移动会话及建事务前拒绝", async (action) => {
		const t = await setup(backend);
		let parent = await t.openParent();
		let child: SdkHarness | undefined;
		try {
			setUpRun(parent.faux, "sub/B.txt", "父写入", "完成");
			await parent.session.prompt("子目录还没有独立会话");
			if (action === "redo") await parent.session.prompt("/undo");
			const file = parent.session.sessionFile!;
			await closeHarness(parent, t.sessionDir);
			child = await t.openChild();
			setUpRun(child.faux, "B.txt", "子写入", "完成");
			await child.session.prompt("接管并修改同一文件");
			await closeHarness(child, t.otherSessions);
			parent = await t.openParent(file);
			const leaf = parent.session.sessionManager.getLeafId();
			const stacks = parent.runtime().controller.history();
			const prepare = vi.spyOn(JournalStore.prototype, "prepare");
			await parent.session.prompt(`/${action}`);
			expect(parent.notices.some((n) => n.text.includes("nested_workspace_conflict"))).toBe(true);
			expect(prepare).not.toHaveBeenCalled();
			expect(parent.session.sessionManager.getLeafId()).toBe(leaf);
			expect(parent.runtime().controller.history()).toEqual(stacks);
			expect(await t.contents()).toEqual(["a0", "子写入"]);
		} finally {
			await closeHarness(parent, t.sessionDir);
			if (child !== undefined) await closeHarness(child, t.otherSessions);
		}
	});

	it("原生树导航按新的归属重新规划，只恢复 A；事务的恢复范围也不含 B", async () => {
		const t = await setup(backend);
		const parent = await t.openParent();
		let child: SdkHarness | undefined;
		try {
			setUpRun(parent.faux, "A.txt", "a1", "完成");
			await parent.session.prompt("修改 A");
			const cp = parent.runtime().controller.listCheckpoints().at(-1)!;
			child = await t.openChild();
			setUpRun(child.faux, "B.txt", "b1", "完成");
			await child.session.prompt("修改 B");
			const prepare = vi.spyOn(JournalStore.prototype, "prepare");
			expect((await parent.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(false);
			expect(prepare.mock.calls.at(-1)?.[0]).toMatchObject({ action: "tree", scopePaths: ["A.txt"] });
			expect(await t.contents()).toEqual(["a0", "b1"]);
		} finally {
			await closeHarness(parent, t.sessionDir);
			if (child !== undefined) await closeHarness(child, t.otherSessions);
		}
	});

	it("树规划时 B 未变、导航期间子会话才写 B，也不把 B 纳入验证或补偿", async () => {
		const t = await setup(backend), child = await t.openChild();
		const parent = await t.openParent(undefined, undefined, async () => {
			setUpRun(child.faux, "B.txt", "b1", "完成");
			await child.session.prompt("在父导航期间写 B");
		});
		try {
			setUpRun(parent.faux, "A.txt", "a1", "完成");
			await parent.session.prompt("修改 A");
			const cp = parent.runtime().controller.listCheckpoints().at(-1)!;
			const prepare = vi.spyOn(JournalStore.prototype, "prepare");
			expect((await parent.session.navigateTree(cp.userEntryId, { summarize: false })).cancelled).toBe(false);
			const tree = prepare.mock.calls.find(([descriptor]) => descriptor.action === "tree");
			expect(tree?.[1]).toMatchObject({ scopePaths: ["A.txt"] });
			expect(parent.runtime().controller.history().locked).toBe(false);
			expect(await t.contents()).toEqual(["a0", "b1"]);
		} finally {
			await closeHarness(parent, t.sessionDir);
			await closeHarness(child, t.otherSessions);
		}
	});

	it("共用 session-dir 的子会话不重放父目录中与自己无交集的未完成事务", async () => {
		const t = await setup(backend);
		const parent = await t.openParent();
		let child: SdkHarness | undefined;
		try {
			setUpRun(parent.faux, "A.txt", "a1", "完成");
			await parent.session.prompt("修改父目录 A");
			const original = JournalStore.prototype.setPhases;
			const fault = vi.spyOn(JournalStore.prototype, "setPhases").mockImplementation(async function (this: JournalStore, op, steps) {
				if (steps.some((step) => step.phase === "FILES_VERIFIED")) throw new Error("保留父事务");
				await original.call(this, op, steps);
			});
			try { await parent.session.prompt("/undo"); } finally { fault.mockRestore(); }
			const journal = new JournalStore({ transactionsRoot: join(t.sessionDir, ".pi-undo", "transactions") });
			const pending = await journal.loadPending();
			expect(pending).toHaveLength(1);
			const planPath = join(t.sessionDir, ".pi-undo", "transactions", pending[0]!.descriptor.opId, "restore-plan.json");
			const originalPlan = await readFile(planPath, "utf8");
			// 不能仅凭 descriptor 写着 A 就忽略证据不一致的 foreign 事务。
			await writeFile(planPath, JSON.stringify({ ...JSON.parse(originalPlan), writePaths: ["A.txt", "sub/B.txt"] }));
			try {
				child = await t.openChild(t.sessionDir);
				expect(child.runtime().controller.recoveryReason?.()).toBe("workspace_identity_mismatch");
			} finally { await writeFile(planPath, originalPlan); }
			await child.session.prompt("/undo-recover");
			expect(child.runtime().controller.history().locked).toBe(false);
			setUpRun(child.faux, "B.txt", "b1", "完成");
			await child.session.prompt("独立修改 B");
			await child.session.prompt("/undo");
			expect(await t.contents()).toEqual(["a0", "b0"]);
			expect((await journal.loadPending()).find((j) => j.descriptor.opId === pending[0]!.descriptor.opId)).toEqual(pending[0]);
			await parent.session.prompt("/undo-recover");
			expect(parent.runtime().controller.history().locked).toBe(false);
		} finally {
			await closeHarness(parent, t.sessionDir);
			if (child !== undefined) await closeHarness(child, t.sessionDir);
		}
	});

	it("旧父事务的 cursor 已落盘但中断；子会话改写后，自动与显式恢复都保留现场", async () => {
		const t = await setup(backend);
		let parent = await t.openParent();
		let child: SdkHarness | undefined;
		try {
			setUpRun(parent.faux, "sub/B.txt", "父写入", "完成");
			await parent.session.prompt("记录将来会被子目录接管的路径");
			const original = JournalStore.prototype.setPhases;
			const fault = vi.spyOn(JournalStore.prototype, "setPhases").mockImplementation(async function (this: JournalStore, op, steps) {
				if (steps.some((step) => step.phase === "FILES_VERIFIED")) throw new Error("模拟游标提交后中断");
				await original.call(this, op, steps);
			});
			try { await parent.session.prompt("/undo"); } finally { fault.mockRestore(); }
			expect(parent.runtime().controller.history().locked).toBe(true);
			const file = parent.session.sessionFile!;
			await closeHarness(parent, t.sessionDir);
			const journal = new JournalStore({ transactionsRoot: join(t.sessionDir, ".pi-undo", "transactions") });
			const pending = await journal.loadPending();
			expect(pending).toHaveLength(1);
			child = await t.openChild();
			setUpRun(child.faux, "B.txt", "独立会话的 B", "完成");
			await child.session.prompt("接管 B");
			parent = await t.openParent(file);
			expect(parent.runtime().controller.recoveryReason?.()).toBe("nested_workspace_conflict");
			await parent.session.prompt("/undo-recover");
			expect(parent.runtime().controller.recoveryReason?.()).toBe("nested_workspace_conflict");
			expect(await journal.loadPending()).toEqual(pending);
			expect(await t.contents()).toEqual(["a0", "独立会话的 B"]);
		} finally {
			await closeHarness(parent, t.sessionDir);
			if (child !== undefined) await closeHarness(child, t.otherSessions);
		}
	});
});
