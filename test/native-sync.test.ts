import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checksum } from "../src/encoding.ts";
import * as processes from "../src/git-runner.ts";
import { runNative } from "../src/native-restore.ts";
import { canSyncVersionShards, syncVersionShards } from "../src/native-sync.ts";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });

describe("分组刷盘回执", () => {
	it.each(["不支持", "空回执", "个数错误", "异常退出", "退出未确认"] as const)("不得将%s当成刷盘成功", async (kind) => {
		const body = kind === "不支持" ? { ok: true, processed: 0, unsupported: true } :
			kind === "个数错误" ? { ok: true, processed: 2 } : kind === "空回执" ? {} : { ok: true, processed: 1 };
		vi.spyOn(processes, "runSupervisedProcess").mockResolvedValue({
			code: kind === "异常退出" ? 2 : 0, outcome: kind === "退出未确认" ? "timeout" : "exit", stopped: kind !== "退出未确认",
			stdout: Buffer.from(JSON.stringify(body)), stderr: Buffer.alloc(0),
		});
		const result = runNative("模拟助手", [], 1, { timeoutMs: 1000 }, { directory: ".", command: "native:sync-pack-targets" });
		if (kind === "不支持") await expect(result).resolves.toBe(false);
		else if (kind === "退出未确认") await expect(result).rejects.toMatchObject({ code: "git_termination_failed" });
		else await expect(result).rejects.toThrow();
	});

	it.skipIf(process.platform !== "darwin" || process.env.PI_UNDO_DISABLE_NATIVE === "1")(
		"真实分片屏障只接受生成的临时名字和精确内容，不跟随链接、不改变既有名字和权限", async (ctx) => {
			const root = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-shard-sync-"))); roots.push(root);
			const directory = join(root, "file-versions-v1"); await mkdir(directory);
			if (!await canSyncVersionShards(directory)) return ctx.skip();
			const temporary = join(directory, "." + "a".repeat(64) + ".json.123.0000000000000000.tmp");
			const value = Buffer.from("版本正文");
			const spec = { temporary, digest: checksum(value), mode: 0o640 };
			await writeFile(temporary, value); await chmod(temporary, spec.mode);
			if (!await syncVersionShards(directory, [spec])) return ctx.skip();
			await expect(syncVersionShards(directory, [{ ...spec, digest: checksum("其他正文") }])).rejects.toThrow();
			await expect(syncVersionShards(directory, [{ ...spec, mode: 0o600 }])).rejects.toThrow();
			await expect(syncVersionShards(directory, [spec, spec])).rejects.toThrow();
			const other = join(directory, "外部"); await link(temporary, other);
			await expect(syncVersionShards(directory, [spec])).rejects.toThrow();
			await unlink(temporary); await symlink(other, temporary);
			await expect(syncVersionShards(directory, [spec])).rejects.toThrow();
			expect(await readFile(other)).toEqual(value);
		});
});
