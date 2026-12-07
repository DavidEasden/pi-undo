import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checksum } from "../src/encoding.ts";
import * as processes from "../src/git-runner.ts";
import { NativeSmallObjectPublisher } from "../src/native-small-objects.ts";
import { createOperationScope, runWithOperationContext } from "../src/operation-context.ts";

const temp: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(temp.splice(0).map((root) => rm(root, { force: true, recursive: true }))); });

async function fixture(script: string) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-blob-batch-")));
	temp.push(root);
	const dir = join(root, "files-v1", "stores", "a".repeat(64), "blobs");
	await mkdir(dir, { recursive: true });
	const helper = join(root, "helper");
	await writeFile(helper, "#!/bin/sh\n" + script); await chmod(helper, 0o755);
	return { root, dir, publisher: new NativeSmallObjectPublisher(helper) };
}
const entries = [[checksum("内容"), Buffer.from("内容")]] as const;

describe.skipIf(process.platform === "win32")("小对象助手的回退和进程退出", () => {
	it("随包助手直接发布摘要名，缓存文件按原权限和字节可读", async (ctx) => {
		const { dir } = await fixture("exit 1");
		const publisher = new NativeSmallObjectPublisher();
		if (!await publisher.available(dir)) return ctx.skip();
		if (!await publisher.publish(dir, entries)) { expect(await readdir(dir)).toEqual([]); return ctx.skip(); }
		expect(await readdir(dir)).toEqual([entries[0][0]]);
		expect(await readFile(join(dir, entries[0][0]))).toEqual(entries[0][1]);
		expect((await lstat(join(dir, entries[0][0]))).mode & 0o7777).toBe(0o600);
	});

	it("未确认进程退出时保留临时材料，不伪报安全回退", async () => {
		const { dir, publisher } = await fixture("exit 1");
		vi.spyOn(processes, "runSupervisedProcess").mockResolvedValue({
			outcome: "timeout", code: null, stopped: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
		});
		await expect(publisher.publish(dir, entries)).rejects.toMatchObject({ code: "git_termination_failed" });
		const names = await readdir(dir);
		expect(names).toHaveLength(1);
		expect(names[0]).toMatch(/^\.[0-9a-f]{64}\.\d+\.[0-9a-f]{16}\.tmp$/);
	});

	it("旧助手的能力探测不会在工作区创建请求", async () => {
		const { publisher, dir } = await fixture(`printf '%s\\n' '{"ok":true,"capabilities":["restore-v1"]}'\n`);
		expect(await publisher.available(dir)).toBe(false);
		expect(await readdir(dir)).toEqual([]);
	});

	it.each(["不支持", "回执错误", "非零退出"])("发布后等待进程退出并清掉暂存名：%s", async (reason) => {
		const script = reason === "不支持" ? `echo '{"ok":true,"processed":0,"unsupported":true}'` :
			reason === "回执错误" ? `echo '{"ok":true,"processed":2}'` : "exit 2";
		const { publisher, dir } = await fixture(script);
		const result = publisher.publish(dir, entries);
		if (reason === "不支持") await expect(result).resolves.toBe(false);
		else await expect(result).rejects.toThrow(reason === "回执错误" ? "回执无效" : "发布失败");
		expect(await readdir(dir)).toEqual([]);
	});

	it("取消已启动的子进程组后不遗留暂存名或迟到写入", async () => {
		const { publisher, dir } = await fixture("touch started\n(sleep 0.8; touch late) &\nwait");
		const scope = createOperationScope();
		const task = runWithOperationContext(scope.context, () => publisher.publish(dir, entries));
		try {
			await vi.waitFor(async () => expect(await lstat(join(dir, "started"))).toBeDefined(), { timeout: 3_000 });
			scope.cancel();
			await expect(task).rejects.toMatchObject({ code: "operation_cancelled" });
			await new Promise((done) => setTimeout(done, 900));
			expect(await readdir(dir)).toEqual(["started"]);
		} finally { scope.cancel(); await task.catch(() => {}); scope.dispose(); }
	});
});
