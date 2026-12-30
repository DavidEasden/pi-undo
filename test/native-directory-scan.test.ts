import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, statfs, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as nativeCapabilities from "../src/native-capabilities.ts";
import { checksum } from "../src/encoding.ts";
import { NativeDirectoryScanner } from "../src/native-directory-scan.ts";
import { ResidentScanClient } from "../src/resident-scan-client.ts";
import { createOperationScope, runWithOperationContext } from "../src/operation-context.ts";
import { cleanGitEnvironment, RootDiscovery } from "../src/root-discovery.ts";
import { GitRunner } from "../src/git-runner.ts";
import { createGitRepo, createNestedRepo, readGitMetadata, runGit } from "./fixtures.ts";

const roots: string[] = [];
async function root(): Promise<string> {
	const path = await realpath(await mkdtemp(join(tmpdir(), "pi-undo-directory-scan-test-")));
	roots.push(path);
	return path;
}
async function helper(body: string): Promise<{ directory: string; path: string }> {
	const directory = await root();
	const path = join(directory, "helper.mjs");
	await writeFile(path, `#!${process.execPath}\n${body}`);
	await chmod(path, 0o755);
	return { directory, path };
}
const capabilities = `if (process.argv[2] === "--capabilities") console.log(JSON.stringify({ ok: true, capabilities: ["scan-directories-v1"] }));`;

afterEach(async () => {
	await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32" || process.env.PI_UNDO_DISABLE_NATIVE === "1")("NativeDirectoryScanner", () => {
	it.skipIf(process.platform !== "linux")("只读识别挂载类型，无法查询时保守回退", async () => {
		const workspace = await root();
		expect(await nativeCapabilities.allowsNativeMountFastPaths(workspace)).toBe((await statfs(workspace)).type !== 0x65735546);
		expect(await nativeCapabilities.allowsNativeMountFastPaths(join(workspace, "missing"))).toBe(false);
		expect(await readdir(workspace)).toEqual([]);
	});

	it("不可靠挂载不启动监听，逐次枚举发现 ignored 目录中新增、删除的仓库标记", async () => {
		const workspace = await root();
		const value = await helper(`import {writeFileSync} from "node:fs"; writeFileSync(new URL("started", import.meta.url), "x");`);
		const mount = vi.spyOn(nativeCapabilities, "allowsNativeMountFastPaths").mockResolvedValue(false);
		const discovery = new RootDiscovery(undefined, new NativeDirectoryScanner(value.path));
		try {
			await writeFile(join(workspace, ".gitignore"), "vendor/\n");
			await Promise.all(Array.from({ length: 64 }, (_, i) => mkdir(join(workspace, "vendor", `p${i}`), { recursive: true })));
			const initial = await discovery.discover(workspace);
			expect(initial.directoriesVisited).toBe(66);
			discovery.warmScanCache(workspace);
			const marker = join(workspace, "vendor/p0/.git");
			await writeFile(marker, "无效的仓库指针\n");
			expect((await discovery.discover(workspace)).roots).toContainEqual(expect.objectContaining({
				relativeRoot: "vendor/p0", state: "broken",
			}));
			await rm(marker);
			expect((await discovery.discover(workspace)).fingerprint).toBe(initial.fingerprint);
			await expect(lstat(join(value.directory, "started"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await discovery.dispose();
			mount.mockRestore();
		}
	});

	it.skipIf(process.platform !== "darwin")("多仓批读逐次反映 HEAD、远端、split index 和 gitlink，指针/损坏 index 不被漏报", async (ctx) => {
		const workspace = await root();
		await createGitRepo(workspace);
		const names = Array.from({ length: 8 }, (_, i) => "包 仓库-" + i);
		await Promise.all(names.map((name) => createNestedRepo(workspace, name)));
		await Promise.all(Array.from({ length: 64 }, (_, i) => mkdir(join(workspace, "dir" + i))));
		const primary = join(workspace, names[0]!);
		await runGit(workspace, ["worktree", "add", "--detach", "工作树"]);
		await runGit(workspace, ["init", "空仓"]);
		const scanner = new NativeDirectoryScanner();
		const batch = new RootDiscovery(undefined, scanner);
		const direct = new RootDiscovery(new GitRunner(), { scan: async () => undefined });
		const invoke = vi.spyOn(scanner, "readGitBatch");
		try {
			const initial = await batch.discover(workspace);
			if (!await scanner.canBatchGit(workspace)) return ctx.skip();
			const compare = async (reason: "restore-pre" | "restore-post") => {
				const actual = await batch.discover(workspace, reason), expected = await direct.discover(workspace, reason);
				expect(actual.roots).toEqual(expected.roots);
				expect(actual.fingerprint).toBe(expected.fingerprint);
				return actual;
			};
			expect(initial.roots).toEqual((await direct.discover(workspace)).roots);
			expect(invoke.mock.calls.map((args) => args[2])).toEqual(["identity", "gitlinks"]);
			await runGit(primary, ["commit", "--allow-empty", "-m", "移动 HEAD"]);
			const oid = (await runGit(primary, ["rev-parse", "HEAD"])).trim();
			const included = join(await root(), "include.cfg");
			await writeFile(included, '[remote "origin"]\n url = https://example.invalid/new\n');
			await runGit(primary, ["config", "--add", "include.path", included]);
			await runGit(primary, ["update-index", "--add", "--cacheinfo", `160000,${oid},未初始化\n子模块`]);
			await runGit(primary, ["update-index", "--split-index"]);
			const metadata = await readGitMetadata(primary);
			const next = await compare("restore-pre");
			expect(next.roots).toContainEqual(expect.objectContaining({ relativeRoot: names[0], treeId: oid, sourceIdentity: "https://example.invalid/new" }));
			expect(next.roots).toContainEqual(expect.objectContaining({ relativeRoot: names[0] + "/未初始化\n子模块", gitlinkOid: oid }));
			expect(await readGitMetadata(primary)).toEqual(metadata);
			await runGit(primary, ["rm", "--cached", "--", "未初始化\n子模块"]);
			await writeFile(included, '[remote "origin"]\n url = https://example.invalid/again\n');
			expect((await compare("restore-post")).fingerprint).not.toBe(next.fingerprint);
			await writeFile(join(primary, ".git/index"), "损坏");
			await expect(batch.discover(workspace)).rejects.toMatchObject({ code: "discovery_failed" });
		} finally { invoke.mockRestore(); await batch.dispose(); await direct.dispose(); }
	});

	it.skipIf(process.platform !== "darwin")("项目内工作树批读与逐仓拓扑一致，重读 HEAD 和索引，反向登记不匹配时逐根回退", async ctx => {
		const workspace = await root();
		await createGitRepo(workspace);
		const paths = Array.from({ length: 8 }, (_, i) => (i % 2 ? ".worktrees/" : ".worktree/") + "分组/树 " + i);
		for (const [i, path] of paths.entries()) await runGit(workspace, ["worktree", "add", "-b", "topic-" + i, path]);
		await Promise.all(Array.from({ length: 64 }, (_, i) => mkdir(join(workspace, "dir" + i))));
		const scanner = new NativeDirectoryScanner(), batch = new RootDiscovery(undefined, scanner);
		const direct = new RootDiscovery(new GitRunner(), { scan: async () => undefined });
		try {
			await scanner.scan(workspace);
			if (!await scanner.canBatchGit(workspace)) return ctx.skip();
			const run = vi.spyOn(GitRunner.prototype, "run");
			const initial = await batch.discover(workspace, "restore-pre").then(topology => {
				expect(run.mock.calls.filter(([args]) => args.includes("rev-parse"))).toHaveLength(1);
				expect(run.mock.calls.some(([args]) => args.includes("ls-files"))).toBe(false);
				return topology;
			}).finally(() => run.mockRestore());
			expect(initial.roots).toEqual((await direct.discover(workspace)).roots);
			expect((await batch.mainWorktreeTopology(initial, ["README.md"])).excludedWorktrees).toEqual([...paths].sort());
			const child = join(workspace, paths[0]!);
			await runGit(child, ["commit", "--allow-empty", "-m", "变更工作树 HEAD"]);
			const oid = (await runGit(child, ["rev-parse", "HEAD"])).trim();
			await runGit(child, ["update-index", "--add", "--cacheinfo", `160000,${oid},子模块`]);
			const next = await batch.discover(workspace, "restore-post");
			expect(next.roots).toEqual((await direct.discover(workspace)).roots);
			expect(next.roots).toContainEqual(expect.objectContaining({ relativeRoot: paths[0], treeId: oid, commonGitDir: join(workspace, ".git") }));
			expect(await batch.mainWorktreeTopology(next)).toBe(next);
			const backlink = join((await runGit(child, ["rev-parse", "--absolute-git-dir"])).trim(), "gitdir");
			await writeFile(backlink, join(workspace, paths[1]!, ".git") + "\n");
			for (const kind of ["identity", "gitlinks"] as const) {
				const results = await scanner.readGitBatch(workspace, paths, kind, cleanGitEnvironment());
				expect([...results!.keys()]).toEqual(paths.slice(1));
			}
		} finally { await batch.dispose(); await direct.dispose(); }
	});

	it.skipIf(process.platform !== "darwin")("同仓批读只共享无条件配置，排除子根前重新核对主分支、工作树锁、指针与主索引", async ctx => {
		const workspace = await root();
		await createGitRepo(workspace);
		const home = await root();
		vi.stubEnv("HOME", home);
		vi.stubEnv("XDG_CONFIG_HOME", home);
		ctx.onTestFinished(() => { vi.unstubAllEnvs(); });
		const paths = Array.from({ length: 8 }, (_, i) => ".worktree/组/树-" + i);
		for (const [i, path] of paths.entries()) await runGit(workspace, ["worktree", "add", "-b", "topic-" + i, path]);
		await Promise.all(Array.from({ length: 64 }, (_, i) => mkdir(join(workspace, "dir" + i))));
		const scanner = new NativeDirectoryScanner(), batch = new RootDiscovery(undefined, scanner);
		const direct = new RootDiscovery(new GitRunner(), { scan: async () => undefined });
		const reads = vi.spyOn(scanner, "readGitBatch");
		try {
			await scanner.scan(workspace);
			if (!await scanner.canBatchWorktrees(workspace)) return ctx.skip();
			const initial = await batch.discover(workspace, "restore-pre");
			expect((await batch.mainWorktreeTopology(initial)).excludedWorktrees).toEqual(paths);
			expect(reads.mock.calls.map(args => args[2])).toEqual(["branches", "gitlinks", "branches"]);
			const path = paths[0]!, child = join(workspace, path);
			await runGit(workspace, ["worktree", "lock", path]);
			expect(await batch.mainWorktreeTopology(initial)).toBe(initial);
			await runGit(workspace, ["worktree", "unlock", path]);
			await runGit(workspace, ["add", "-f", "--", path]);
			expect(await batch.mainWorktreeTopology(initial)).toBe(initial);
			await runGit(workspace, ["reset", "--", path]);
			await runGit(workspace, ["commit", "--allow-empty", "-m", "主分支移动"]);
			expect(await batch.mainWorktreeTopology(initial)).toBe(initial);
			const updated = await batch.discover(workspace);
			await runGit(child, ["commit", "--allow-empty", "-m", "子分支移动"]);
			expect(await batch.mainWorktreeTopology(updated)).toBe(updated);
			const included = join(await root(), "local.cfg");
			await writeFile(included, '[remote "origin"]\n url = https://example.invalid/only-topic\n');
			await runGit(workspace, ["config", "includeIf.onbranch:topic-0.path", included]);
			const withInclude = await batch.discover(workspace, "restore-post");
			expect(withInclude.roots).toEqual((await direct.discover(workspace)).roots);
			expect(withInclude.roots.find(r => r.relativeRoot === path)?.sourceIdentity).toBe("https://example.invalid/only-topic");
			await runGit(workspace, ["config", "--unset", "includeIf.onbranch:topic-0.path"]);
			await runGit(workspace, ["config", "extensions.worktreeConfig", "true"]);
			reads.mockClear();
			const enabled = await batch.discover(workspace);
			expect(enabled.roots).toEqual((await direct.discover(workspace)).roots);
			expect(reads.mock.calls.map(args => args[2])).toEqual(["branches", "gitlinks"]);
			await runGit(workspace, ["config", "--worktree", "remote.origin.url", "https://example.invalid/main"]);
			expect((await batch.discover(workspace)).roots).toEqual((await direct.discover(workspace)).roots);
			await rm(join(workspace, ".git/config.worktree"));
			await runGit(child, ["config", "--worktree", "remote.origin.url", "https://example.invalid/local"]);
			const privateConfig = await batch.discover(workspace);
			expect(privateConfig.roots).toEqual((await direct.discover(workspace)).roots);
			expect(privateConfig.roots.find(r => r.relativeRoot === path)?.sourceIdentity).toBe("https://example.invalid/local");
			const gitDir = (await runGit(child, ["rev-parse", "--absolute-git-dir"])).trim();
			await rm(join(gitDir, "config.worktree"));
			expect((await scanner.readGitBatch(workspace, paths, "branches", cleanGitEnvironment()))?.has(path)).toBe(true);
			await writeFile(join(gitDir, "commondir"), join(workspace, ".git") + "\n");
			expect((await scanner.readGitBatch(workspace, paths, "branches", cleanGitEnvironment()))?.has(path)).toBe(false);
		} finally { reads.mockRestore(); await batch.dispose(); await direct.dispose(); }
	});

	it.skipIf(process.platform !== "darwin")("无 gitlink 证明仅同次恢复消费一次，外部替换、分裂索引和新增子模块逐根重查", async ctx => {
		const workspace = await root(), home = await root();
		vi.stubEnv("HOME", home);
		vi.stubEnv("XDG_CONFIG_HOME", home);
		ctx.onTestFinished(() => { vi.unstubAllEnvs(); });
		await createGitRepo(workspace);
		const paths = Array.from({ length: 8 }, (_, i) => (i % 2 ? ".worktrees/" : ".worktree/") + "组/工作树 " + i);
		for (const [i, path] of paths.entries()) await runGit(workspace, ["worktree", "add", "-b", "proof-" + i, path]);
		await Promise.all(Array.from({ length: 64 }, (_, i) => mkdir(join(workspace, "dir" + i))));
		const scanner = new NativeDirectoryScanner(), batch = new RootDiscovery(undefined, scanner);
		const direct = new RootDiscovery(new GitRunner(), { scan: async () => undefined });
		const a = createOperationScope(), b = createOperationScope();
		const discover = (reason: "restore-pre" | "restore-post", scope = a) =>
			runWithOperationContext(scope.context, () => batch.discover(workspace, reason));
		const reads = vi.spyOn(scanner, "readGitBatch"), git = vi.spyOn(GitRunner.prototype, "run");
		const stages = () => git.mock.calls.filter(([args]) => args.includes("--stage")).map(([args]) => args[args.indexOf("-C") + 1]);
		try {
			await scanner.scan(workspace);
			if (!await scanner.canBatchWorktrees(workspace)) return ctx.skip();
			const initial = await discover("restore-pre");
			expect((await discover("restore-post", b)).roots).toEqual(initial.roots);
			expect((await discover("restore-post")).roots).toEqual(initial.roots);
			expect(stages()).toEqual([workspace]);
			await discover("restore-post");
			expect(reads.mock.calls.filter(args => args[2] === "gitlinks").map(args => args[1].length)).toEqual([9, 9, 9]);

			const [child, split, swapped, locked] = paths.map(p => join(workspace, p));
			const index = async (root: string) => join((await runGit(root, ["rev-parse", "--absolute-git-dir"])).trim(), "index");
			const swap = await index(swapped!), oid = (await runGit(child!, ["rev-parse", "HEAD"])).trim();
			await runGit(split!, ["update-index", "--split-index"]);
			const lock = await index(locked!) + ".lock";
			await writeFile(lock, "");
			await discover("restore-pre");
			await runGit(child!, ["update-index", "--add", "--cacheinfo", `160000,${oid},新增子模块`]);
			await writeFile(swap + ".new", await readFile(swap));
			await rename(swap + ".new", swap);
			git.mockClear();
			const changed = await discover("restore-post");
			expect(stages().sort()).toEqual([workspace, child, split, swapped, locked].sort());
			await rm(lock);
			expect(changed.roots).toEqual((await direct.discover(workspace)).roots);
			expect(changed.roots).toContainEqual(expect.objectContaining({ relativeRoot: paths[0] + "/新增子模块", gitlinkOid: oid }));
			await discover("restore-pre");
			await runGit(child!, ["rm", "--cached", "--", "新增子模块"]);
			expect((await discover("restore-post")).roots).toEqual(initial.roots);

			await discover("restore-pre");
			const broken = await index(child!), bytes = await readFile(broken);
			bytes[0] = 0;
			await writeFile(broken, bytes);
			await expect(discover("restore-post")).rejects.toMatchObject({ code: "discovery_failed" });
		} finally {
			git.mockRestore(); reads.mockRestore(); a.dispose(); b.dispose();
			await batch.dispose(); await direct.dispose();
		}
	});

	it.skipIf(process.platform !== "darwin")("索引证明拒绝稀疏标记、超限大小、缺失索引与符号链接", async ctx => {
		const workspace = await root(), path = ".worktree/feature";
		await createGitRepo(workspace);
		await runGit(workspace, ["worktree", "add", "-b", "feature", path]);
		const dir = (await runGit(join(workspace, path), ["rev-parse", "--absolute-git-dir"])).trim();
		const file = join(dir, "index"), original = await readFile(file);
		const scanner = new NativeDirectoryScanner();
		const probe = async () => (await scanner.readGitBatch(workspace, [path], "branches", cleanGitEnvironment(), true))?.get(path);
		try {
			await scanner.scan(workspace);
			if (!await scanner.canBatchWorktrees(workspace)) return ctx.skip();
			expect(await probe()).toEqual(["feature", expect.stringMatching(/^[a-f0-9]{64}$/)]);
			for (const extra of [Buffer.from("sdir\0\0\0\0"), Buffer.alloc(512 * 1024)]) {
				await writeFile(file, Buffer.concat([original, extra]));
				expect(await probe()).toEqual(["feature"]);
			}
			await rm(file);
			expect(await probe()).toEqual(["feature"]);
			await symlink(join(workspace, ".git/index"), file);
			expect(await probe()).toEqual(["feature"]);
		} finally { await scanner.dispose(); }
	});

	it.skipIf(process.platform !== "darwin")("索引证明只接受已协商的空 gitlink 或工作树分支，不接受主仓、错误摘要和额外字段", async ctx => {
		const ws = await root();
		const value = await helper(`
if (process.argv[2] === "--capabilities") console.log(JSON.stringify({ok:true,capabilities:["scan-directories-v1","git-read-batch-v1","git-read-batch-v2","git-worktree-branches-v1","git-index-proof-v1"]}));
else if (process.argv[2] === "--scan-directories") console.log(JSON.stringify({ok:true,directories:1,repositories:[]}));
else {
 const kind = process.argv[3], path = process.argv[5];
 const fields = [path.endsWith("link") ? "160000 " + "a".repeat(40) + " 0\\tmod\\0" : "", "f".repeat(path.endsWith("short") ? 63 : 64)];
 if (path.endsWith("extra")) fields.push("bad");
 console.log(JSON.stringify({ok:true,kind,rows:[[path,fields]]}));
}`);
		const scanner = new NativeDirectoryScanner(value.path);
		try {
			await scanner.scan(ws);
			if (!await scanner.canBatchWorktrees(ws)) return ctx.skip();
			for (const path of [".", ".worktree/link", ".worktree/short", ".worktree/extra"]) {
				await expect(scanner.readGitBatch(ws, [path], "gitlinks", {}, true)).rejects.toThrow("Git 批读记录无效");
			}
			await expect(scanner.readGitBatch(ws, [".worktree/tree"], "gitlinks", {})).rejects.toThrow("Git 批读记录无效");
		} finally { await scanner.dispose(); }
	});

	it.skipIf(process.platform !== "darwin").for(["旧协议", "非工作树路径", "错误标记"])("拒绝越界的工作树批读回执：%s", async (fault, ctx) => {
		const ws = await root(), v2 = fault !== "旧协议";
		const value = await helper(`
if (process.argv[2] === "--capabilities") console.log(JSON.stringify({ok:true,capabilities:["scan-directories-v1","git-read-batch-v1"${v2 ? ',"git-read-batch-v2"' : ''}]}));
else if (process.argv[2] === "--scan-directories") console.log(JSON.stringify({ok:true,directories:1,repositories:[]}));
else {
 if(process.argv[2] !== "--git-read-batch-${v2 ? 'v2' : 'v1'}") process.exit(2);
 console.log(JSON.stringify({ok:true,kind:"identity",rows:[[process.argv[5],["1".repeat(40),"","${fault === "错误标记" ? 'other' : 'worktree'}"]]]}));
}`);
		const scanner = new NativeDirectoryScanner(value.path);
		try {
			await scanner.scan(ws);
			if (!await scanner.canBatchGit(ws)) return ctx.skip();
			const path = fault === "非工作树路径" ? ".worktree-old/a" : ".worktree/a";
			await expect(scanner.readGitBatch(ws, [path], "identity", {})).rejects.toThrow("Git 批读记录无效");
		} finally { await scanner.dispose(); }
	});

	it.skipIf(process.platform !== "darwin").for(["缺行", "错根", "错类型", "坏 gitlink"])("Git 批读拒绝异常回执：%s", async (fault, ctx) => {
		const ws = await root();
		const value = await helper(`
if (process.argv[2] === "--capabilities") console.log(JSON.stringify({ok:true,capabilities:["scan-directories-v1","git-read-batch-v1"]}));
else if (process.argv[2] === "--scan-directories") console.log(JSON.stringify({ok:true,directories:1,repositories:[]}));
else {
 const kind = process.argv[3], rows = process.argv.slice(5).map(p => [p, [""]]);
 const fault = ${JSON.stringify(fault)};
 if(fault === "缺行") rows.pop(); else if(fault === "错根") rows[0][0] = "other";
 else if(fault === "错类型") rows[0][1] = false; else rows[0][1] = ["160000 NotAnOid 0\\tpath\\0"];
 console.log(JSON.stringify({ok:true,kind,rows}));
}`);
		const scanner = new NativeDirectoryScanner(value.path);
		try {
			await scanner.scan(ws);
			if (!await scanner.canBatchGit(ws)) return ctx.skip();
			await expect(scanner.readGitBatch(ws, ["a", "b"], "gitlinks", {})).rejects.toThrow("Git 批读");
		} finally { await scanner.dispose(); }
	});

	it("旧 helper 在私有目录探测且仅探测一次", async () => {
		const value = await helper(`
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(new URL("counter", import.meta.url), "x");
try { readFileSync(process.argv[2]); appendFileSync(new URL("mutated", import.meta.url), "x"); } catch {}
process.exit(2);
`);
		await writeFile(join(value.directory, "--capabilities"), "危险请求");
		const scanner = new NativeDirectoryScanner(value.path);
		await expect(scanner.scan(value.directory)).resolves.toBeUndefined();
		await expect(scanner.scan(value.directory)).resolves.toBeUndefined();
		await expect(scanner.readGitBatch(value.directory, ["a", "b"], "identity", {})).resolves.toBeUndefined();
		expect(await readFile(join(value.directory, "counter"), "utf8")).toBe("x");
		await expect(lstat(join(value.directory, "mutated"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("v2 helper 使用稳定 cachePath，并在连续检查点间复用同一协议", async () => {
		const value = await helper(`
import { appendFileSync, readFileSync } from "node:fs";
if (process.argv[2] === "--capabilities") {
 console.log(JSON.stringify({ ok: true, capabilities: ["scan-directories-v2"] }));
} else {
 const request = JSON.parse(readFileSync(process.argv[3], "utf8"));
 appendFileSync(new URL("requests", import.meta.url), JSON.stringify(request) + "\\n");
 console.log(JSON.stringify({ ok: true, directories: 1, repositories: [] }));
}
`);
		const scanner = new NativeDirectoryScanner(value.path);
		await expect(scanner.scan(value.directory)).resolves.toEqual({ directories: 1, repositories: [] });
		await expect(scanner.scan(value.directory)).resolves.toEqual({ directories: 1, repositories: [] });
		const requests = (await readFile(join(value.directory, "requests"), "utf8"))
			.trim().split("\n").map((line) => JSON.parse(line));
		expect(requests).toHaveLength(2);
		expect(requests[0]).toMatchObject({ schemaVersion: 2, workspaceRoot: value.directory });
		expect(requests[1]).toMatchObject({ schemaVersion: 2, workspaceRoot: value.directory });
		expect(requests[1].cachePath).toBe(requests[0].cachePath);
	});

	it.each([
		undefined, null, ["../escape"], ["other/file"], ["deps/.git/config"], ["deps/one", "deps/one"],
	])("叶子协议对不完整或越界响应回退：%j", async (leaves) => {
		const value = await helper(`console.log(JSON.stringify({ ok: true, capabilities: ["scan-directories-v2", "scan-serve-v1", "scan-serve-leaves-v1"] }));`);
		const mount = vi.spyOn(nativeCapabilities, "allowsNativeLeafCache").mockResolvedValue(true);
		const response = { ok: true, directories: 1, repositories: [], leaves };
		const scan = vi.spyOn(ResidentScanClient.prototype, "scan").mockResolvedValue(response);
		const reset = vi.spyOn(ResidentScanClient.prototype, "reset");
		const scanner = new NativeDirectoryScanner(value.path);
		try {
			await scanner.scan(value.directory);
			await expect(scanner.scanLeaves(value.directory, ["deps"])).resolves.toBeUndefined();
			expect(scan).toHaveBeenLastCalledWith(undefined, ["deps"]);
			expect(reset).toHaveBeenCalledTimes(leaves === null ? 0 : 1);
		} finally {
			await scanner.dispose();
			scan.mockRestore();
			reset.mockRestore();
			mount.mockRestore();
		}
	});

	it("只接受本次为同一组根发送的摘要，且不与调用方共享缓存数组", async () => {
		const value = await helper(`console.log(JSON.stringify({ ok: true, capabilities: ["scan-directories-v2", "scan-serve-v1", "scan-serve-leaves-v1", "scan-serve-leaf-digest-v1"] }));`);
		const base = { ok: true, directories: 1, repositories: [] };
		const paths = ["deps/换\n行", "deps/\uE000", "deps/𐀀"];
		const digest = checksum(`${paths.join("\0")}\0`);
		const scan = vi.spyOn(ResidentScanClient.prototype, "scan").mockResolvedValue(base);
		const reset = vi.spyOn(ResidentScanClient.prototype, "reset");
		const mount = vi.spyOn(nativeCapabilities, "allowsNativeLeafCache").mockResolvedValue(true);
		const scanner = new NativeDirectoryScanner(value.path);
		const leaves = (roots = ["deps"]) => scanner.scanLeaves(value.directory, roots);
		try {
			await scanner.scan(value.directory);
			// 有叶子摘要能力的旧助手不一定能低成本复核冷目录。
			await expect(scanner.canVerifyColdLeaves(value.directory)).resolves.toBe(false);
			scan.mockResolvedValueOnce({ ...base, leaves: [...paths] });
			(await leaves())!.pop();
			scan.mockResolvedValue({ ...base, matchedLeafDigest: digest });
			const hit = await leaves();
			expect(scan).toHaveBeenLastCalledWith(undefined, ["deps"], digest);
			expect(hit).toEqual(paths);
			hit!.reverse();
			await expect(leaves()).resolves.toEqual(paths);
			await expect(leaves(["other"])).resolves.toBeUndefined();
			expect(scan).toHaveBeenLastCalledWith(undefined, ["other"]);
			scan.mockResolvedValueOnce({ ...base, matchedLeafDigest: "0".repeat(64) });
			await expect(leaves()).resolves.toBeUndefined();
			scan.mockResolvedValueOnce({ ...base, matchedLeafDigest: digest, leaves: [] });
			await expect(leaves()).resolves.toBeUndefined();
			expect(reset).toHaveBeenCalledTimes(3);
			// 超过数量或字节预算仍可使用本次完整响应，下一次不得引用它。
			for (const oversized of [Array.from({ length: 65_537 }, (_, i) => `deps/${i}`), ["deps/" + "x".repeat(4 * 1024 * 1024)]]) {
				scan.mockResolvedValueOnce({ ...base, leaves: oversized });
				expect(await leaves()).toHaveLength(oversized.length);
				scan.mockResolvedValueOnce({ ...base, leaves: paths });
				await expect(leaves()).resolves.toEqual(paths);
				expect(scan).toHaveBeenLastCalledWith(undefined, ["deps"]);
			}
		} finally {
			await scanner.dispose();
			scan.mockRestore();
			reset.mockRestore();
			mount.mockRestore();
		}
	});

	it("未验证的文件系统不请求叶子缓存", async () => {
		const value = await helper(`console.log(JSON.stringify({ ok: true, capabilities: ["scan-directories-v2", "scan-serve-v1", "scan-serve-leaves-v1"] }));`);
		const scan = vi.spyOn(ResidentScanClient.prototype, "scan").mockResolvedValue({ ok: true, directories: 1, repositories: [] });
		const mount = vi.spyOn(nativeCapabilities, "allowsNativeLeafCache").mockResolvedValue(false);
		const scanner = new NativeDirectoryScanner(value.path);
		try {
			await scanner.scan(value.directory);
			await expect(scanner.scanLeaves(value.directory, ["deps"])).resolves.toBeUndefined();
			expect(scan).toHaveBeenCalledTimes(1);
		} finally {
			await scanner.dispose();
			scan.mockRestore();
			mount.mockRestore();
		}
	});

	it("旧 helper 不接收新叶子字段；挂载失去支持时也不继续请求缓存", async () => {
		const value = await helper(`console.log(JSON.stringify({ ok: true, capabilities: ["scan-directories-v2", "scan-serve-v1"] }));`);
		const scan = vi.spyOn(ResidentScanClient.prototype, "scan").mockResolvedValue({ ok: true, directories: 1, repositories: [] });
		const scanner = new NativeDirectoryScanner(value.path);
		try {
			await scanner.scan(value.directory);
			await expect(scanner.scanLeaves(value.directory, ["deps"])).resolves.toBeUndefined();
			expect(scan).toHaveBeenCalledTimes(1);
			const mount = vi.spyOn(nativeCapabilities, "allowsNativeMountFastPaths").mockResolvedValue(false);
			try {
				await expect(scanner.scanLeaves(value.directory, ["deps"])).resolves.toBeUndefined();
				expect(scan).toHaveBeenCalledTimes(1);
			} finally { mount.mockRestore(); }
		} finally {
			await scanner.dispose();
			scan.mockRestore();
		}
	});

	it.for([false, true])("临时目录位于工作区内时安全回退（符号链接=%s）", async (useSymlink) => {
		const workspace = await root();
		const temporaryRoot = join(workspace, "temporary");
		await mkdir(temporaryRoot);
		const outside = await root();
		const temporaryLink = join(outside, "temporary-link");
		await symlink(temporaryRoot, temporaryLink);
		const value = await helper(`${capabilities} else console.log(JSON.stringify({ ok: true, directories: 1, repositories: [] }));`);
		vi.stubEnv("TMPDIR", useSymlink ? temporaryLink : temporaryRoot);
		try {
			await expect(new NativeDirectoryScanner(value.path).scan(workspace)).resolves.toBeUndefined();
			expect(await readdir(temporaryRoot)).toEqual([]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("原生与 TypeScript 对 ignored、嵌套仓库、损坏标记及 symlink 得到相同拓扑", async (context) => {
		const repository = await createGitRepo();
		roots.push(repository.root);
		const workspace = await realpath(repository.root);
		await writeFile(join(workspace, ".gitignore"), "node_modules/\n");
		await createNestedRepo(workspace, "node_modules/pkg");
		await createNestedRepo(workspace, "node_modules/pkg/deep");
		await mkdir(join(workspace, "broken"));
		await writeFile(join(workspace, "broken/.git"), "invalid");
		await symlink(join(workspace, "node_modules"), join(workspace, "link"));
		const scanner = new NativeDirectoryScanner();
		const result = await scanner.scan(workspace);
		if (result === undefined) return context.skip();
		expect(result.repositories.map((entry) => entry.path).sort()).toEqual(["broken", "node_modules/pkg", "node_modules/pkg/deep"]);
		const fallback = new RootDiscovery(undefined, { scan: async () => undefined });
		await expect(new RootDiscovery(undefined, scanner).discover(workspace)).resolves.toEqual(await fallback.discover(workspace));
	});

	it("大小写不同的 Git 标记与当前文件系统的 TypeScript 语义一致", async (context) => {
		const workspace = await root();
		await createNestedRepo(workspace, "nested");
		await rename(join(workspace, "nested/.git"), join(workspace, "nested/.GIT"));
		const scanner = new NativeDirectoryScanner();
		if (await scanner.scan(workspace) === undefined) return context.skip();
		const fallback = new RootDiscovery(undefined, { scan: async () => undefined });
		await expect(new RootDiscovery(undefined, scanner).discover(workspace)).resolves.toEqual(await fallback.discover(workspace));
	});

	it("超过原生句柄深度时完整回退，仍能发现深层 Git 标记", async () => {
		const workspace = await root();
		const deep = Array.from({ length: 130 }, () => "d").join("/");
		await mkdir(join(workspace, deep), { recursive: true });
		await writeFile(join(workspace, deep, ".git"), "invalid");
		const scanner = new NativeDirectoryScanner();
		await expect(scanner.scan(workspace)).resolves.toBeUndefined();
		const topology = await new RootDiscovery(undefined, scanner).discover(workspace);
		expect(topology.roots.map((entry) => entry.relativeRoot)).toContain(deep);
	});

	it("检查点间复用目录 cache 且结构变化仍能发现新增嵌套仓库", async (context) => {
		const workspace = await root();
		const scanner = new NativeDirectoryScanner();
		if (await scanner.scan(workspace) === undefined) return context.skip();
		await mkdir(join(workspace, "later/.git"), { recursive: true });
		expect((await scanner.scan(workspace))?.repositories.map((entry) => entry.path)).toEqual(["later"]);
	});

	it.for(["replaced", "removed"])("原生候选在 Git 识别前发生 %s 时结构化失败", async (change) => {
		const workspace = await root();
		await mkdir(join(workspace, "repo"));
		const metadata = await lstat(join(workspace, "repo"), { bigint: true });
		const discovery = new RootDiscovery(undefined, { scan: async () => {
			if (change === "removed") await rm(join(workspace, "repo"), { recursive: true });
			else {
				await rename(join(workspace, "repo"), join(workspace, "moved"));
				await symlink(join(workspace, "moved"), join(workspace, "repo"));
			}
			return { directories: 2, repositories: [{ path: "repo", dev: metadata.dev, ino: metadata.ino }] };
		} });
		await expect(discovery.discover(workspace)).rejects.toMatchObject({ name: "RootDiscoveryError", code: "discovery_failed" });
	});

	it.each([
		{ directories: 0, repositories: [] },
		{ directories: 2, repositories: [{ path: "../escape", dev: "1", ino: "2" }] },
		{ directories: 2, repositories: [{ path: "repo", dev: "18446744073709551616", ino: "2" }] },
		{ directories: 3, repositories: [{ path: "repo", dev: "1", ino: "2" }, { path: "repo", dev: "1", ino: "2" }] },
	])("拒绝不完整或不安全的扫描响应：%j", async (response) => {
		const value = await helper(`${capabilities} else console.log(${JSON.stringify(JSON.stringify({ ok: true, ...response }))});`);
		await expect(new NativeDirectoryScanner(value.path).scan(value.directory)).rejects.toThrow("native");
	});

	it("能力确认后的扫描失败向上传递", async () => {
		const value = await helper(`${capabilities} else { console.error("目录已替换"); process.exit(2); }`);
		await expect(new NativeDirectoryScanner(value.path).scan(value.directory)).rejects.toThrow("目录已替换");
	});

	it("首次能力探测取消后，下次操作仍可重新探测", async () => {
		const value = await helper(`
import { existsSync, writeFileSync } from "node:fs";
const marker = new URL("probe-started", import.meta.url);
if (process.argv[2] === "--capabilities") {
 if (!existsSync(marker)) { writeFileSync(marker, "x"); setTimeout(() => {}, 30000); }
 else console.log(JSON.stringify({ ok: true, capabilities: ["scan-directories-v1"] }));
} else console.log(JSON.stringify({ ok: true, directories: 1, repositories: [] }));
`);
		const scanner = new NativeDirectoryScanner(value.path);
		const scope = createOperationScope({ timeoutMs: 5_000 });
		const pending = runWithOperationContext(scope.context, () => scanner.scan(value.directory));
		const outcome = expect(pending).rejects.toMatchObject({ code: "operation_cancelled" });
		try {
			const deadline = Date.now() + 3_000;
			while (!await lstat(join(value.directory, "probe-started")).catch(() => undefined)) {
				if (Date.now() > deadline) throw new Error("能力探测未启动");
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			scope.cancel();
			await outcome;
			await expect(scanner.scan(value.directory)).resolves.toEqual({ directories: 1, repositories: [] });
		} finally { scope.cancel(); scope.dispose(); }
	});

	it.for(["operation_cancelled", "operation_timeout"] as const)("%s 终止扫描进程并清理私有请求", async (code) => {
		const value = await helper(`
import { writeFileSync } from "node:fs";
${capabilities} else {
 writeFileSync(new URL("request-path", import.meta.url), process.argv[3]);
 setTimeout(() => {}, 30000);
}
`);
		const scope = createOperationScope(code === "operation_timeout" ? { timeoutMs: 200 } : {});
		const pending = runWithOperationContext(scope.context, () => new NativeDirectoryScanner(value.path).scan(value.directory));
		if (code === "operation_cancelled") setTimeout(() => scope.cancel(), 200);
		try {
			await expect(pending).rejects.toMatchObject({ code });
			const request = await readFile(join(value.directory, "request-path"), "utf8").catch(() => undefined);
			if (request !== undefined) await expect(lstat(request)).rejects.toMatchObject({ code: "ENOENT" });
		} finally { scope.dispose(); }
	});

	it("常驻协议接收合并的握手和首行、跨字节分块的 UTF-8 正文", async () => {
		const value = await helper(`
import { createInterface } from "node:readline";
let first = true;
createInterface({ input: process.stdin }).on("line", () => {
 if (first) {
  first = false;
  process.stdout.write([JSON.stringify({ ok: true, ready: true }), JSON.stringify({ ok: true }), ""].join("\\r\\n"));
 } else {
  const bytes = Buffer.from(JSON.stringify({ name: "目录/测试" }) + "\\r\\n");
  const split = bytes.indexOf(Buffer.from("目")) + 1;
  process.stdout.write(bytes.subarray(0, split));
  setImmediate(() => process.stdout.write(bytes.subarray(split)));
 }
});`);
		const client = new ResidentScanClient(value.path, value.directory, 5_000);
		try {
			await expect(client.scan()).resolves.toEqual({ name: "目录/测试" });
		} finally { await client.close(); }
	});

	it("常驻响应超过 32 MiB 时丢弃半行，下一次请求重新握手", async () => {
		const value = await helper(`
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const marker = new URL("started", import.meta.url);
const restart = existsSync(marker);
writeFileSync(marker, "x");
let first = true;
createInterface({ input: process.stdin }).on("line", () => {
 if (first) {
  first = false;
  console.log(JSON.stringify({ ok: true, ready: true }));
  console.log(JSON.stringify({ ok: true }));
 } else if (restart) console.log(JSON.stringify({ ok: true, restarted: true }));
 else process.stdout.write(" ".repeat(32 * 1024 * 1024) + JSON.stringify({ ok: true }) + "\\n");
});`);
		const client = new ResidentScanClient(value.path, value.directory, 10_000);
		try {
			await expect(client.scan()).resolves.toBeUndefined();
			await expect(client.scan()).resolves.toEqual({ ok: true, restarted: true });
		} finally { await client.close(); }
	});

	it("只延长最近发布文件检查点的常驻扫描，不心跳、不拉起已退出的进程", async () => {
		const value = await helper(`
import { createInterface } from "node:readline";
let first = true, count = 0;
createInterface({ input: process.stdin }).on("line", () => {
 if (first) {
  first = false;
  console.log(JSON.stringify({ ok: true, ready: true }));
  console.log(JSON.stringify({ ok: true, undoIdleMs: 30000 }));
 } else console.log(JSON.stringify({ ok: true, pid: process.pid, count: ++count }));
});`);
		const a = new ResidentScanClient(value.path, value.directory, 5_000, undefined, 40);
		const b = new ResidentScanClient(value.path, value.directory, 5_000, undefined, 40);
		try {
			const first = await a.scan();
			a.retainForUndo();
			const second = await b.scan();
			await new Promise(resolve => setTimeout(resolve, 120));
			expect(await a.scan()).toMatchObject({ pid: first!.pid, count: 2 });
			b.retainForUndo();
			const restarted = await b.scan();
			expect(restarted!.pid).not.toBe(second!.pid);
			b.retainForUndo();
			await new Promise(resolve => setTimeout(resolve, 120));
			expect(await b.scan()).toMatchObject({ pid: restarted!.pid, count: 2 });
			expect((await a.scan())!.pid).not.toBe(first!.pid);
		} finally { await a.close(); await b.close(); }
	});

	it("闲置回收 serve 子进程后，下一次扫描按需重启", async () => {
		const value = await helper(`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(new URL("starts", import.meta.url), "x");
let handshake = true;
createInterface({ input: process.stdin }).on("line", (line) => {
 if (handshake) {
  handshake = false;
  console.log(JSON.stringify({ ok: true, ready: true }));
  console.log(JSON.stringify({ ok: true, initial: true }));
 } else setTimeout(() => console.log(JSON.stringify({ ok: true, schemaVersion: JSON.parse(line).schemaVersion })), 30);
});
`);
		// timeout 是每次请求的预算，包含 spawn Node helper 与握手；实测一次约 750ms，1s 在负载下会偶发超时。
		const client = new ResidentScanClient(value.path, value.directory, 5_000, undefined, 15);
		try {
			const first = client.scan();
			const second = client.scan();
			await expect(first).resolves.toMatchObject({ ok: true, schemaVersion: 1 });
			await new Promise((resolve) => setTimeout(resolve, 80));
			await expect(second).resolves.toMatchObject({ ok: true, schemaVersion: 1 });
			expect((await readFile(join(value.directory, "starts"), "utf8"))).toBe("x");
			await new Promise((resolve) => setTimeout(resolve, 80));
			const third = client.scan();
			await expect(third).resolves.toMatchObject({ ok: true, schemaVersion: 1 });
			expect((await readFile(join(value.directory, "starts"), "utf8"))).toBe("xx");
		} finally {
			await client.close();
		}
	});
});
