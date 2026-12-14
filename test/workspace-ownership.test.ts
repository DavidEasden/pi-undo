import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { planBashWrite } from "../src/bash-handoff.ts";
import { fileStamp } from "../src/manual-checkpoint.ts";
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

	it("异常退出只能由原存储正常结束后交还，重复关闭不影响其他窗口", async () => {
		const sub = join(workspace, "sub");
		await mkdir(sub);
		const parent = await WorkspaceOwnership.open(registry, workspace);
		const child = await WorkspaceOwnership.register(registry, sub);
		const close = await child.trackSession("子会话目录");
		await close(false);
		await (await child.trackSession("其他会话目录"))(true);
		await expect(parent.reclaim("sub")).rejects.toThrow("正常关闭");
		const finish = await child.trackSession("子会话目录");
		await close(true);
		await expect(parent.reclaim("sub")).rejects.toThrow("仍在使用");
		await finish(true); await finish(true);
		await parent.reclaim("sub");
		expect(await parent.ownedPaths(["sub/A"])).toEqual(["sub/A"]);
	});

	it("父项目等待子项目时，其他项目仍可写入；唤醒后须重新核对目标", async () => {
		const sub = join(workspace, "sub"), other = join(temp, "other");
		await mkdir(sub); await mkdir(other);
		const parent = await WorkspaceOwnership.open(registry, workspace);
		const child = await WorkspaceOwnership.open(registry, sub);
		const sibling = await WorkspaceOwnership.open(registry, other);
		const held = await child.acquireToolFence(undefined, ["A"]);
		const waiting = vi.spyOn(WorkspaceLock.prototype, "waitForRelease");
		const queued = parent.acquireToolFence(undefined, ["B"]);
		try {
			await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
			await (await sibling.acquireToolFence({ deadlineMs: Date.now() + 1000, label: "独立项目" }, ["中文 文件"])).release();
		} finally {
			waiting.mockRestore();
			await held.release();
			await (await queued).release();
		}
	});

	it("工具入口门控短暂占用时继续等待总预算，不提前失败", async () => {
		const owner = await WorkspaceOwnership.open(registry, workspace);
		const gate = await new WorkspaceLock({ lockRoot: join(registry, "locks") }).acquire("tool-writes-v1");
		const waiting = owner.acquireToolFence({ deadlineMs: Date.now() + 1500, label: "等待入口" }, ["A"]);
		waiting.catch(() => {});
		let released = false;
		try {
			await new Promise((resolve) => setTimeout(resolve, 200));
			await gate.release();
			released = true;
			await (await waiting).release();
		} finally {
			if (!released) await gate.release().catch(() => {});
			await waiting.catch(() => {});
		}
	});

	it("父子文件仍互斥；硬链接与未知范围不再等待无关或局部租约", async () => {
		const sub = join(workspace, "sub"), other = join(temp, "other");
		await mkdir(sub); await mkdir(other);
		await writeFile(join(sub, "A"), "子");
		await link(join(sub, "A"), join(other, "alias"));
		const parent = await WorkspaceOwnership.open(registry, workspace);
		const child = await WorkspaceOwnership.open(registry, sub);
		const sibling = await WorkspaceOwnership.open(registry, other);
		const active = await child.acquireToolFence(undefined, ["B"]);
		const limit = () => ({ deadlineMs: Date.now() + 80, label: "测试" });
		try {
			await expect(parent.acquireToolFence(limit(), ["C"])).rejects.toMatchObject({ code: "lock_timeout" });
			await (await sibling.acquireToolFence(limit(), ["alias"])).release();
			await (await sibling.acquireToolFence(limit())).release();
			await (await sibling.acquireToolFence(undefined, ["C"])).release();
		} finally { await active.release(); }
		await (await parent.acquireToolFence()).release();
	});

	it("另一进程的同根和子根 Bash 可先完成，两侧均失去独占凭据，发布与恢复仍协调", async () => {
		const child = join(workspace, "sub");
		await mkdir(child);
		const parent = await WorkspaceOwnership.open(registry, workspace);
		const sub = await WorkspaceOwnership.open(registry, child);
		const shell = { workspacePaths: [] };
		const first = await parent.acquireToolFence(undefined, shell);
		const limit = () => ({ deadlineMs: Date.now() + 150, label: "测试" });
		try {
			const script = `
				import { WorkspaceOwnership } from ${JSON.stringify(new URL("../src/workspace-ownership.ts", import.meta.url).href)};
				for (const root of ${JSON.stringify([workspace, child])}) {
					const owner = await WorkspaceOwnership.open(${JSON.stringify(registry)}, root);
					const lease = await owner.acquireToolFence({ deadlineMs: Date.now() + 1500, label: "共享" }, { workspacePaths: [] });
					try { if (await lease.finishObservation()) throw new Error("并发观察不能自动认领"); }
					finally { await lease.release(); }
				}
			`;
			const worker = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", script]);
			let error = "";
			worker.stderr.on("data", (data) => { error += data; });
			expect((await once(worker, "close"))[0], error).toBe(0);
			expect(await first.finishObservation!()).toBe(false);
			const publish = await sub.acquirePublication(limit());
			try {
				await (await parent.acquireToolFence(limit(), shell)).release();
				await expect(parent.acquirePublication(limit())).rejects.toMatchObject({ code: "lock_timeout" });
			} finally { await publish.release(); }
			await (await sub.acquireToolFence(limit(), ["A"])).release();
			await (await parent.acquireTreeFence(true, Date.now() + 150)).release();
		} finally { await first.release(); }
		const next = await sub.acquireToolFence(limit(), shell);
		try { expect(await next.finishObservation!()).toBe(true); }
		finally { await next.release(); }
		expect(await readdir(join(registry, "tool-scopes-v1"))).toEqual([]);
	});

	it("跨进程交换同根和父子根的输出声明，先退出也保留交集，后续批次不继承", async () => {
		const child = join(workspace, "sub");
		await mkdir(child);
		const parent = await WorkspaceOwnership.open(registry, workspace);
		const scope = { workspacePaths: [], bashTargets: ["A", "sub/重复"] };
		const first = await parent.acquireToolFence(undefined, scope);
		try {
			const script = `
				import { WorkspaceOwnership } from ${JSON.stringify(new URL("../src/workspace-ownership.ts", import.meta.url).href)};
				const owner = await WorkspaceOwnership.open(${JSON.stringify(registry)}, ${JSON.stringify(child)});
				const lease = await owner.acquireToolFence(undefined, { workspacePaths: [], bashTargets: ["B", "重复"] });
				try {
					const solo = await lease.finishObservation((classify) => {
						if (classify("B") !== "local" || classify("重复") !== "ambiguous") throw new Error("子根范围不符");
					});
					if (solo) throw new Error("遗漏并发批次");
				} finally { await lease.release(); }
			`;
			const worker = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", script]);
			let error = "";
			worker.stderr.on("data", (data) => { error += data; });
			expect((await once(worker, "close"))[0], error).toBe(0);
			const roles: string[] = [];
			expect(await first.finishObservation!((partition) => roles.push(...["A", "sub/重复", "sub/B"].map(partition)))).toBe(false);
			expect(roles).toEqual(["local", "ambiguous", "foreign"]);
		} finally { await first.release(); }
		const next = await parent.acquireToolFence(undefined, scope);
		try { expect(await next.finishObservation!()).toBe(true); }
		finally { await next.release(); }
	});

	it("跨进程在真实重定向之间交接版本，后退出的前驱不回写版本头，观察目录不保存正文", async () => {
		const scope = { workspacePaths: [], bashTargets: ["A"], redirects: ["A"] };
		const owner = await WorkspaceOwnership.open(registry, workspace);
		const lease = await owner.acquireToolFence(undefined, scope);
		try {
			const first = planBashWrite("A", (await fileStamp(workspace, "A", false))!, null, Buffer.from("甲的内容"));
			const start = await owner.acquirePublication();
			try { await lease.launchBash!([first]); } finally { await start.release(); }
			execFileSync("bash", ["-c", "printf 甲的内容 > A"], { cwd: workspace });
			const script = `
				import { WorkspaceOwnership } from ${JSON.stringify(new URL("../src/workspace-ownership.ts", import.meta.url).href)};
				import { planBashWrite } from ${JSON.stringify(new URL("../src/bash-handoff.ts", import.meta.url).href)};
				import { fileStamp } from ${JSON.stringify(new URL("../src/manual-checkpoint.ts", import.meta.url).href)};
				import { readFile } from "node:fs/promises";
				import { execFileSync } from "node:child_process";
				const owner = await WorkspaceOwnership.open(${JSON.stringify(registry)}, process.cwd());
				const lease = await owner.acquireToolFence(undefined, ${JSON.stringify(scope)});
				try {
					const before = { bytes: await readFile("A"), mode: 0o100644 };
					const stamp = () => fileStamp(process.cwd(), "A", true);
					const next = planBashWrite("A", await stamp(), before, Buffer.from("乙的内容"));
					const start = await owner.acquirePublication();
					try { await lease.launchBash([next]); } finally { await start.release(); }
					execFileSync("bash", ["-c", "printf 乙的内容 > A"]);
					const publish = await owner.acquirePublication();
					try {
						let proof;
						await lease.finishObservation((_, proofs) => { proof = proofs.get("A"); }, new Map([["A", { stamp: await stamp(), mode: before.mode }]]));
						if (proof.handed || proof.launch.before !== ${JSON.stringify(first.after)}) throw new Error("未衔接前驱");
						await owner.versions.publishBash([proof.launch]);
					} finally { await publish.release(); }
				} finally { await lease.release(); }
			`;
			const worker = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", script], { cwd: workspace });
			let error = "";
			worker.stderr.on("data", (data) => { error += data; });
			expect((await once(worker, "close"))[0], error).toBe(0);
			const directory = join(registry, "tool-scopes-v1");
			for (const name of (await readdir(directory)).filter((n) => n.endsWith(".json"))) {
				expect(await readFile(join(directory, name), "utf8")).not.toMatch(/甲的内容|乙的内容/);
			}
			await lease.finishObservation!((_, proofs) => expect(proofs.get("A")).toMatchObject({ handed: true, launch: first }));
			expect(await owner.versions.head("A")).toMatch(new RegExp("^" + checksum("乙的内容") + ":"));
		} finally { await lease.release(); }
		expect(await readdir(join(registry, "tool-scopes-v1"))).toEqual([]);
	});

	it("已退出进程的共享租约过期后回收其观察凭据，不影响后续 Bash", async () => {
		const owner = await WorkspaceOwnership.open(registry, workspace);
		const script = `
			import { WorkspaceOwnership } from ${JSON.stringify(new URL("../src/workspace-ownership.ts", import.meta.url).href)};
			const owner = await WorkspaceOwnership.open(${JSON.stringify(registry)}, ${JSON.stringify(workspace)});
			await owner.acquireToolFence(undefined, { workspacePaths: [] });
		`;
		const worker = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", script]);
		expect((await once(worker, "close"))[0]).toBe(0);
		const dir = join(registry, "tool-scopes-v1");
		const scope = join(dir, (await readdir(dir)).find((s) => s.endsWith(".lock"))!);
		const file = join(scope, (await readdir(scope)).find((s) => s.startsWith("owner."))!);
		const dead = JSON.parse(await readFile(file, "utf8"));
		expect(dead.pid).toBe(worker.pid);
		await writeFile(file, JSON.stringify({ ...dead, leaseExpiresAt: Date.now() - 1 }));
		const next = await owner.acquireToolFence(undefined, { workspacePaths: [] });
		try { expect(await next.finishObservation!()).toBe(true); }
		finally { await next.release(); }
		expect(await readdir(dir)).toEqual([]);
	});

	it("Bash 混合写入、越界目标与未知范围不再独占整根", async () => {
		const parent = await WorkspaceOwnership.open(registry, workspace);
		const create = async (root: string) => {
			await mkdir(root);
			return WorkspaceOwnership.open(registry, root);
		};
		const [child, side, other] = await Promise.all([
			create(join(workspace, "子目录")), create(join(temp, "side")), create(join(temp, "other")),
		]);
		const limit = () => ({ deadlineMs: Date.now() + 100, label: "整根" });
		const scope = { workspacePaths: ["A"], sibling: side.workspace };
		const lease = await parent.acquireToolFence(undefined, scope);
		try {
			expect(lease.workspaceWide).toBe(true);
			await (await parent.acquireToolFence(limit(), { workspacePaths: [] })).release();
			await (await child.acquireToolFence(limit(), ["B"])).release();
			await (await side.acquireToolFence(limit(), ["B"])).release();
			await (await other.acquireToolFence(limit(), { workspacePaths: ["../side/B"] })).release();
			await (await other.acquireToolFence(limit())).release();
			await (await other.acquireToolFence(undefined, { workspacePaths: [] })).release();
		} finally { await lease.release(); }
		const occupied = await side.acquireToolFence(undefined, ["B"]);
		try {
			await (await parent.acquireToolFence(limit(), scope)).release();
			await (await parent.acquireToolFence(undefined, ["A"])).release();
		} finally { await occupied.release(); }
	});

	it("未知范围工具不再等待其他工作区或局部工具", async () => {
		const other = join(temp, "other");
		await mkdir(other);
		const a = await WorkspaceOwnership.open(registry, workspace);
		const b = await WorkspaceOwnership.open(registry, other);
		const first = await a.acquireToolFence(undefined, ["A"]);
		const waiting = vi.spyOn(WorkspaceLock.prototype, "waitForRelease");
		try {
			const global = await b.acquireToolFence({ deadlineMs: Date.now() + 500, label: "未知" });
			await (await b.acquireToolFence({ deadlineMs: Date.now() + 500, label: "独立" }, ["B"])).release();
			expect(waiting).not.toHaveBeenCalled();
			await global.release();
		} finally {
			waiting.mockRestore();
			await first.release();
		}
	});

	it("同根不同文件可并行；整批路径、大小写别名和父子路径冲突仍互斥", async () => {
		const a = await WorkspaceOwnership.open(registry, workspace);
		const b = await WorkspaceOwnership.open(registry, workspace);
		const first = await a.acquireToolFence(undefined, ["目录/Café", "B"]);
		const limit = (ms = 100) => ({ deadlineMs: Date.now() + ms, label: "局部" });
		try {
			await (await b.acquireToolFence(limit(500), ["目录/其他", "BA"])).release();
			for (const paths of [["目录"], ["目录/Cafe\u0301"], ["b/child"], ["其他", "b"], ["B"]]) {
				await expect(b.acquireToolFence(limit(), paths)).rejects.toMatchObject({ code: "lock_timeout" });
			}
		} finally { await first.release(); }
		await (await b.acquireToolFence(limit(500), ["B"])).release();
	});

	it("范围 owner 损坏仅在能证明根独立时放行；未知范围和恢复拒绝穿过", async () => {
		const other = join(temp, "other");
		await mkdir(other);
		const a = await WorkspaceOwnership.open(registry, workspace);
		const b = await WorkspaceOwnership.open(registry, other);
		const lease = await a.acquireToolFence(undefined, ["A"]);
		const dir = join(registry, "tool-scopes-v1");
		const scope = join(dir, (await readdir(dir)).find((s) => s.endsWith(".lock"))!);
		const name = (await readdir(scope)).find((s) => s.startsWith("owner."))!;
		await writeFile(join(scope, name), "{");
		try {
			await (await b.acquireToolFence({ deadlineMs: Date.now() + 500, label: "独立" }, ["B"])).release();
			await expect(a.acquireToolFence(undefined, ["A"])).rejects.toMatchObject({ code: "lock_compromised" });
			await expect(b.acquireToolFence()).rejects.toMatchObject({ code: "lock_compromised" });
		} finally { await expect(lease.release()).rejects.toMatchObject({ code: "lock_compromised" }); }
	});

	it("父事务等待全局锁时不占父归属锁，子目录可在持有全局锁时完成首次登记", async () => {
		const sub = join(workspace, "sub");
		await mkdir(sub);
		const a = await WorkspaceOwnership.open(registry, workspace);
		const b = await WorkspaceOwnership.open(registry, sub);
		const lock = new WorkspaceLock({ lockRoot: join(temp, "transactions") });
		const held = await b.acquireMutationLock(lock, true);
		const wait = vi.spyOn(WorkspaceLock.prototype, "waitForRelease");
		const pending = a.acquireMutationLock(lock, true, Date.now() + 2000).then((lease) => lease.release());
		try {
			await vi.waitFor(() => expect(wait).toHaveBeenCalled());
			await b.claim(Date.now() + 500);
			expect(await a.ownedPaths(["sub/A"])).toEqual([]);
		} finally {
			wait.mockRestore();
			await held.release();
			await pending;
		}
	});

	it("实际进程共用工具批次锁和版本头：另一进程不能穿过本次写入或冒领其版本", async () => {
		const owner = await WorkspaceOwnership.open(registry, workspace);
		const first = await owner.acquireFileFence(undefined);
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
		const tool = await owner.acquireFileFence(undefined);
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
				await vi.waitFor(() => expect(acquire.mock.calls.some(([key]) => key === "tool-writes-v1")).toBe(true));
				const key = workspace.normalize("NFC").toUpperCase().normalize("NFC");
				expect(acquire.mock.calls.some(([id]) => id === key)).toBe(false);
				await tool.release(); held = false;
				await (await file).release();
				expect(acquire.mock.calls.at(-1)?.[0]).toBe(key);
				expect(acquire.mock.calls.every(([, wait]) => wait?.deadlineMs === deadline)).toBe(true);
			} finally { acquire.mockRestore(); }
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
