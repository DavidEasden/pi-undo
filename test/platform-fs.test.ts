import { execFileSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { fsyncStagedGitFile } from "../src/atomic-fs.ts";
import { windowsGitInvocation, type GitRunOptions } from "../src/git-runner.ts";
import { cloneHistory } from "../src/history-copy.ts";
import { allowsNativeRestore } from "../src/native-capabilities.ts";
import { nativeHistory } from "../src/native-history.ts";
import { relativeSafePath } from "../src/path-safety.ts";
import {
	allowsApfsAcceleration, canonicalRoot, copyPrivateFile, filePermissions, isApfs, logicalPath,
	onApfs, retrySharing, sameFileIdentity, windowsAlias,
} from "../src/platform-fs.ts";

const roots: string[] = [];
async function temporary() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-platform-")));
	roots.push(root);
	return root;
}
afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it("系统边界转换分隔符，清单不接受反斜杠或 Windows 设备别名", async () => {
	const root = await temporary();
	expect(canonicalRoot(root)).toBe(root);
	expect(logicalPath(join("目录", "文件"))).toBe("目录/文件");
	expect(() => relativeSafePath(root, "目录\\文件")).toThrow();
	for (const name of ["NUL.txt", "CoM¹.log", "lpt9", "conout$", "a:b", "git~1", "尾点.", "空格 "]) {
		expect(windowsAlias(name)).toBe(true);
		if (process.platform === "win32") expect(() => relativeSafePath(root, name)).toThrow();
	}
	for (const name of ["auxiliary.txt", "com10", "文件 A", ".gitignore"]) expect(windowsAlias(name)).toBe(false);
	expect(filePermissions(0o100640, true)).toBe(0o640);
	expect(filePermissions(0o100640)).toBe(0o644);
	expect(filePermissions(0o100750)).toBe(0o755);
});

it("Windows 长路径参数在真实 Git 中从工作区取文件、忽略规则和独立索引，不改源库", async () => {
	const root = await temporary(), cwd = join(root, "有 空格"), index = join(root, "index");
	const repo = join(root, ...Array.from({ length: 4 }, () => "a".repeat(64)), "git");
	await mkdir(cwd);
	await mkdir(repo, { recursive: true });
	const env = { GIT_DIR: repo, GIT_WORK_TREE: cwd, GIT_INDEX_FILE: index, GIT_CONFIG_NOSYSTEM: "1" };
	const git = (args: string[], options: GitRunOptions = { cwd, env }) => {
		const call = windowsGitInvocation(args, options);
		return execFileSync("git", call.args, { cwd: call.options.cwd, env: { ...process.env, ...call.options.env },
			input: call.options.stdin, encoding: "utf8" });
	};
	expect(repo.length).toBeGreaterThan(260);
	git(["init", "--bare", "--quiet", repo], { cwd });
	git(["read-tree", "--empty"]);
	await writeFile(join(cwd, ".gitignore"), "ignored\n");
	await writeFile(join(cwd, "ignored"), "不收录");
	await writeFile(join(cwd, "-有 空格"), "正文\r\n");
	expect(git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]).split("\0").sort()).toEqual(["", "-有 空格", ".gitignore"]);
	expect(git(["check-ignore", "--stdin", "-z"], { cwd, env, stdin: "ignored\0" })).toBe("ignored\0");
	const ids = git(["hash-object", "-w", "--no-filters", "--", "-有 空格", "ignored"]).trim().split("\n");
	expect(ids).toHaveLength(2);
	expect(git(["--git-dir", repo, "cat-file", "blob", ids[0]!], { cwd })).toBe("正文\r\n");
	expect(git(["cat-file", "blob", ids[1]!])).toBe("不收录");
	expect(env.GIT_DIR).toBe(repo);
	await expect(lstat(join(cwd, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
	const source = ["-C", cwd, "rev-parse", "--git-dir"];
	expect(windowsGitInvocation(source, {}).args.slice(2)).toEqual(source);
	expect(() => windowsGitInvocation(["hash-object", "--no-filters", "--", "a\nb"], { cwd, env })).toThrow();
});

it("不支持原生能力时不执行交换，普通复制独立且绝不覆盖", async () => {
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "1");
	const root = await temporary(), src = join(root, "旧库"), dst = join(root, "新库");
	await mkdir(src);
	const file = join(src, "对象"), copy = join(root, "副本"), alias = join(root, "链接");
	await writeFile(file, "原文");
	expect(isApfs(0x1a, "linux")).toBe(false);
	expect(isApfs(0x1a, "darwin")).toBe(true);
	expect(await allowsApfsAcceleration(root)).toBe(false);
	expect(allowsNativeRestore("linux")).toBe(false);
	expect(await nativeHistory("exchange-directories-v1", root, src, dst)).toBe(false);
	await copyPrivateFile(file, copy);
	await link(file, alias);
	expect(await sameFileIdentity(file, alias)).toBe(true);
	expect(await sameFileIdentity(file, copy)).toBe(false);
	await writeFile(copy, "副本");
	await expect(copyPrivateFile(file, copy)).rejects.toMatchObject({ code: "EEXIST" });
	expect(await readFile(copy, "utf8")).toBe("副本");
	if (await onApfs(src)) await expect(cloneHistory(src, dst)).rejects.toThrow("APFS");
	else {
		await cloneHistory(src, dst);
		await writeFile(join(dst, "对象"), "另一个库");
	}
	expect(await readFile(file, "utf8")).toBe("原文");
	vi.stubEnv("PI_UNDO_DISABLE_NATIVE", "0");
	expect(allowsNativeRestore("win32")).toBe(false);
});

it("Windows 仅在独占的暂存副本上临时解除只读属性，硬链接不能借道改权限", async () => {
	const root = await temporary(), file = join(root, "只读"), alias = join(root, "硬链接");
	await writeFile(file, "原文");
	await chmod(file, 0o444);
	const platform = process.platform;
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
	try {
		await fsyncStagedGitFile(file);
		await link(file, alias);
		await expect(fsyncStagedGitFile(alias)).rejects.toThrow("身份无效");
		expect((await lstat(file)).mode & 0o200).toBe(0);
		expect(await readFile(file, "utf8")).toBe("原文");
	} finally {
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
	}
});

it("仅 Windows 短暂共享冲突可重试，权限持续失败或磁盘已满必须上报", async () => {
	const busy = Object.assign(new Error("忙"), { code: "EBUSY" });
	const write = vi.fn().mockRejectedValueOnce(busy).mockResolvedValue("完成");
	expect(await retrySharing(write, "win32")).toBe("完成");
	expect(write).toHaveBeenCalledTimes(2);
	for (const [platform, code, count] of [["win32", "EPERM", 5], ["win32", "ENOSPC", 1], ["linux", "EBUSY", 1]] as const) {
		const fail = vi.fn().mockRejectedValue(Object.assign(new Error(code), { code }));
		await expect(retrySharing(fail, platform)).rejects.toMatchObject({ code });
		expect(fail).toHaveBeenCalledTimes(count);
	}
});
