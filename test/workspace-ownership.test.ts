import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checksum } from "../src/encoding.ts";
import { WorkspaceLock, workspaceLockPath } from "../src/workspace-lock.ts";
import { WorkspaceOwnership } from "../src/workspace-ownership.ts";

let temp: string, workspace: string, registry: string;
beforeEach(async () => {
	temp = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-ownership-")));
	workspace = join(temp, "workspace");
	registry = join(temp, "registry");
	await mkdir(workspace);
});
afterEach(async () => { await rm(temp, { recursive: true, force: true }); });

describe("持久工作区归属边界", () => {
	it("子先父后、多层和同名前缀；新增较近的子根只扩大保护", async () => {
		const deep = join(workspace, "src", "Café", "deep");
		const sibling = join(workspace, "src", "other");
		await Promise.all([mkdir(deep, { recursive: true }), mkdir(sibling, { recursive: true })]);
		await Promise.all([WorkspaceOwnership.register(registry, deep), WorkspaceOwnership.register(registry, sibling)]);
		const owner = await WorkspaceOwnership.register(registry, workspace);
		const paths = [".", "src", "src/Café", "src/Cafe\u0301/DEEP/B", "src/other/x", "src/otherwise", "src/Café/local", "A"];
		expect(await owner.ownedPaths(paths)).toEqual(["src/otherwise", "src/Café/local", "A"]);
		const middle = await WorkspaceOwnership.register(registry, join(workspace, "src", "Café"));
		expect(await middle.ownedPaths(["deep/x", "deeper", "local"])).toEqual(["deeper", "local"]);
		expect(await owner.ownedPaths(paths)).toEqual(["src/otherwise", "A"]);
		expect(await owner.isDisjointJournal(deep, ["."])).toBe(true);
		expect(await middle.isDisjointJournal(workspace, ["src/Café-tool/x"])).toBe(true);
		for (const path of [".", "src", "src/café/local"]) expect(await middle.isDisjointJournal(workspace, [path])).toBe(false);
		expect(await middle.isDisjointJournal(join(temp, "unrelated"), ["A"])).toBe(false);
	});

	it.skipIf(process.platform === "win32")("符号链接启动的子会话按真实目录登记，不把链接文本当成边界", async () => {
		await mkdir(join(workspace, "real"));
		await symlink(join(workspace, "real"), join(temp, "alias"));
		await WorkspaceOwnership.register(registry, join(temp, "alias"));
		const owner = await WorkspaceOwnership.register(registry, workspace);
		expect(await owner.ownedPaths(["real/x", "reality/x"])).toEqual(["reality/x"]);
	});

	it("损坏或运行中丢失的索引不能退化为无子工作区；拒绝在工作区内存放登记数据", async () => {
		const privateRoot = join(temp, "history");
		const owner = await WorkspaceOwnership.register(registry, workspace, privateRoot);
		const file = join(registry, `${checksum(workspace.normalize("NFC").toUpperCase().normalize("NFC"))}.json`);
		await writeFile(file, JSON.stringify({ schemaVersion: 1, root: workspace, children: [] }));
		await expect(owner.ownedPaths(["A"])).rejects.toThrow();
		await expect(WorkspaceOwnership.register(registry, workspace)).rejects.toThrow();
		await rm(file);
		await expect(owner.ownedPaths(["A"])).rejects.toThrow();
		await expect(WorkspaceOwnership.register(registry, workspace, privateRoot)).rejects.toThrow();
		await expect(WorkspaceOwnership.register(join(temp, "new-registry"), workspace, privateRoot)).rejects.toThrow();
		await expect(WorkspaceOwnership.register(join(workspace, "bad-registry"), workspace)).rejects.toThrow();
	});

	it("实际进程共用工具批次锁和版本头：另一进程不能穿过本次写入或冒领其版本", async () => {
		const owner = await WorkspaceOwnership.open(registry, workspace);
		const first = await owner.acquireToolFence();
		const img = (value: string) => ({ bytes: Buffer.from(value), mode: 0o100644 });
		const v = (await owner.versions.record([{ path: "A", before: img("0"), after: img("1") }])).get("A")!;
		const script = `
			import { WorkspaceOwnership } from ${JSON.stringify(new URL("../src/workspace-ownership.ts", import.meta.url).href)};
			const owner = await WorkspaceOwnership.open(${JSON.stringify(registry)}, ${JSON.stringify(workspace)});
			const img = (s) => ({ bytes: Buffer.from(s), mode: 0o100644 });
			process.send("等待");
			await owner.withToolFence(async () => {
				const v = (await owner.versions.record([{path: "A", before: img("1"), after: img("2")}])).get("A");
				process.send(v);
			}); process.disconnect();
		`;
		const worker = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
		let stderr = ""; worker.stderr!.on("data", (bytes) => { stderr += bytes; });
		const closed = once(worker, "close"); let released = false;
		try {
			const waiting = await Promise.race([once(worker, "message"), closed.then(() => { throw new Error(stderr); })]);
			expect(waiting[0]).toBe("等待");
			const next = once(worker, "message");
			const undo = { path: "A", before: v.after, after: v.before };
			expect(await owner.versions.conflicts([undo])).toEqual([]);
			await first.release(); released = true;
			const [second] = await next; expect(second.before).toBe(v.after);
			expect((await closed)[0], stderr).toBe(0);
			expect(await owner.versions.conflicts([undo])).toEqual(["A"]);
			await owner.withToolFence(() => owner.versions.advance([{ path: "A", before: second.after, after: second.before }]));
			expect(await owner.versions.conflicts([undo])).toEqual([]);
		} finally {
			if (!released) await first.release();
			if (worker.exitCode === null && worker.signalCode === null) worker.kill();
			await closed;
		}
	});

	it("纯对话事务保留与恢复共用的两层锁；文件命令可接过短暂的工具锁，不给下一层重置预算", async () => {
		const owner = await WorkspaceOwnership.open(registry, workspace);
		const local = join(temp, "workspace-locks"), lock = new WorkspaceLock({ lockRoot: local });
		const tool = await owner.acquireToolFence();
		let held = true;
		const deadline = Date.now() + 2_000;
		try {
			const session = await owner.acquireMutationLock(lock, false, deadline);
			try {
				expect((await lstat(workspaceLockPath(local, workspace))).isDirectory()).toBe(true);
				expect((await lstat(workspaceLockPath(join(registry, "locks"), workspace.normalize("NFC").toUpperCase().normalize("NFC")))).isDirectory()).toBe(true);
			} finally { await session.release(); }
			const acquire = vi.spyOn(WorkspaceLock.prototype, "acquire");
			const file = owner.acquireMutationLock(lock, true, deadline);
			try {
				await vi.waitFor(() => expect(acquire.mock.calls.at(-1)?.[0]).toBe("tool-writes-v1"));
				expect(acquire.mock.calls.map(([, wait]) => (wait && "deadlineMs" in wait ? wait.deadlineMs : undefined))).toEqual([deadline, deadline, deadline]);
			} finally {
				acquire.mockRestore(); await tool.release(); held = false;
				await (await file).release();
			}
			await expect(owner.acquireMutationLock(lock, true, Date.now() - 1)).rejects.toMatchObject({ code: "lock_timeout" });
			await (await owner.acquireMutationLock(lock, true)).release();
		} finally { if (held) await tool.release(); }
	});

	it("独立 Node 进程在父事务释放写入锁之前不能发布子工作区", async () => {
		const child = join(workspace, "sub");
		await mkdir(child);
		const parent = await WorkspaceOwnership.register(registry, workspace);
		const lock = new WorkspaceLock({ lockRoot: join(temp, "workspace-locks") });
		const lease = await parent.acquireMutationLock(lock);
		const script = `
			import { WorkspaceOwnership } from ${JSON.stringify(new URL("../src/workspace-ownership.ts", import.meta.url).href)};
			import { WorkspaceLock } from ${JSON.stringify(new URL("../src/workspace-lock.ts", import.meta.url).href)};
			const acquire = WorkspaceLock.prototype.acquire;
			WorkspaceLock.prototype.acquire = function (root) {
				if (root === ${JSON.stringify(workspace.normalize("NFC").toUpperCase().normalize("NFC"))}) process.send("waiting");
				return acquire.call(this, root);
			};
			await WorkspaceOwnership.register(${JSON.stringify(registry)}, ${JSON.stringify(child)});
			process.disconnect();
		`;
		const worker = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", script], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		let stderr = "";
		worker.stderr!.on("data", (chunk) => { stderr += chunk; });
		const closed = once(worker, "close");
		let released = false;
		try {
			const signal = await Promise.race([once(worker, "message"), closed.then(() => { throw new Error(stderr || "子进程意外退出"); })]);
			expect(signal[0]).toBe("waiting");
			expect(await parent.ownedPaths(["sub/B", "A"])).toEqual(["sub/B", "A"]);
			await lease.release();
			released = true;
			expect((await closed)[0], stderr).toBe(0);
			expect(await parent.ownedPaths(["sub/B", "A"])).toEqual(["A"]);
		} finally {
			if (!released) await lease.release();
			if (worker.exitCode === null && worker.signalCode === null) worker.kill();
			await closed;
		}
	});
});
