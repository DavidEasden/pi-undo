import { isUtf8 } from "node:buffer";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";

import { checksum } from "./encoding.ts";
import type { FileScope, FileVisibility } from "./filesystem-workspace.ts";
import { GitRunError, GitRunner } from "./git-runner.ts";
import { checkOperation } from "./operation-context.ts";
import { cleanGitEnvironment } from "./root-discovery.ts";

function binding(stat: BigIntStats) {
	return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** 仅为本次扫描证明常规独立索引未变。分离工作树、稀疏/分裂索引或不确定的绑定仍由 Git 二次读取。 */
async function indexProof(cwd: string) {
	const dir = join(cwd, ".git"), path = join(dir, "index");
	const root = await lstat(dir, { bigint: true });
	if (!root.isDirectory() || !root.ino || await realpath(dir) !== dir) return;
	const stat = await lstat(path, { bigint: true });
	if (!stat.isFile() || !stat.ino || stat.size < 32n || stat.size > 8n * 1024n ** 2n) return;
	const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const key = binding(stat);
		if (binding(await file.stat({ bigint: true })) !== key) return;
		const bytes = Buffer.allocUnsafe(Number(stat.size));
		for (let offset = 0; offset < bytes.length;) {
			const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
			if (!bytesRead) return;
			offset += bytesRead;
		}
		// 不解释索引项；扩展名误中普通路径时最多多查一次 Git。
		if (bytes.toString("latin1", 0, 4) !== "DIRC" || ![2, 3, 4].includes(bytes.readUInt32BE(4)) ||
			bytes.includes("link\0") || bytes.includes("sdir\0")) return;
		if (binding(await lstat(path, { bigint: true })) !== key || binding(await lstat(dir, { bigint: true })) !== binding(root)) return;
		return binding(root) + "/" + key + "/" + checksum(bytes);
	} finally { await file.close(); }
}

/** 仅读源仓库的索引和忽略规则。显式指定 .git，根消失时不能向上搜索到另一个仓库。 */
export async function gitFileVisibility(cwd: string, scope: FileScope, gitlinks?: ReadonlyMap<string, string>): Promise<FileVisibility> {
	const git = new GitRunner();
	const env = { ...cleanGitEnvironment(), GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: undefined,
		GIT_GLOB_PATHSPECS: undefined, GIT_NOGLOB_PATHSPECS: undefined, GIT_ICASE_PATHSPECS: undefined };
	const query = async (args: string[], stdin?: string) => {
		checkOperation();
		const result = await git.run(["--git-dir=.git", "--work-tree=.", "-c", "core.fsmonitor=false", ...args], { cwd, env, stdin })
			.catch(error => {
				// check-ignore 没有匹配时退出码为 1；其余错误不能降级为所有路径都可见。
				if (args[0] === "check-ignore" && error instanceof GitRunError && error.code === "git_failed" &&
					error.result?.code === 1 && !error.result.killed && !error.result.stderr && !error.result.stdoutBytes.length) return;
				throw error;
			});
		checkOperation();
		if (!result) return "";
		if (result.code !== 0 || result.killed || result.stderr || !isUtf8(result.stdoutBytes) ||
			(result.stdout && !result.stdout.endsWith("\0"))) throw new Error("无法核验 Git 工作区可见范围");
		return result.stdout;
	};
	const index = () => query(["ls-files", "--stage", "-z"]);
	const proof = await indexProof(cwd).catch(() => undefined);
	const raw = await index(), digest = checksum(raw);
	const tracked = new Set<string>(), links = new Set<string>();
	const fold = (path: string) => process.platform === "linux" ? path : path.normalize("NFC").toUpperCase().normalize("NFC");
	const inSubmodule = (name: string) => {
		if (!links.size) return false;
		const path = fold(name);
		for (let i = path.length; i > 0; i = path.lastIndexOf("/", i - 1)) if (links.has(path.slice(0, i))) return true;
		return false;
	};
	for (const record of raw.split("\0")) {
		if (!record) continue;
		const tab = record.indexOf("\t"), path = record.slice(tab + 1);
		if (tab < 0 || !path || !/^(100644|100755|120000|160000) [a-f0-9]{40,64} [0-3]$/.test(record.slice(0, tab))) {
			throw new Error("无法识别 Git 索引项");
		}
		if (record.startsWith("160000 ")) {
			if (gitlinks && (gitlinks.get(path) !== record.split(" ", 2)[1] || !record.slice(0, tab).endsWith(" 0"))) {
				throw new Error("子模块与工作区拓扑不一致");
			}
			links.add(fold(path));
		}
		if (!scope.intersects(path)) continue;
		if (!record.startsWith("160000 ")) tracked.add(path);
		// 被忽略的目录中也可能有强制纳入索引的文件，不能把整棵子树提前剪掉。
		for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) tracked.add(path.slice(0, i + 1));
	}
	if (gitlinks && links.size !== gitlinks.size) throw new Error("子模块与工作区拓扑不一致");
	const decisions = new Map<string, boolean>();
	const check = async (names: string[]) => {
		const ignored = new Set<string>();
		if (!names.length) return ignored;
		// 使用 ./ 前缀，避免冒号开头的合法文件名被解释成路径表达式。
		const output = await query(["check-ignore", "--no-index", "--stdin", "-z"], names.map(n => "./" + n + "\0").join(""));
		const candidates = new Set(names);
		for (const record of output.split("\0")) {
			if (!record) continue;
			if (!record.startsWith("./") || !candidates.has(record.slice(2))) throw new Error("Git 忽略查询返回了未知路径");
			ignored.add(record.slice(2));
		}
		return ignored;
	};
	return {
		async ignored(names) {
			const missing = names.filter(name => !tracked.has(name) && !decisions.has(name) && !inSubmodule(name));
			const result = await check(missing);
			for (const name of missing) decisions.set(name, result.has(name));
			return new Set(names.filter(name => decisions.get(name) || inSubmodule(name)));
		},
		async verify() {
			const current = await check([...decisions.keys()]);
			const unchanged = proof !== undefined && proof === await indexProof(cwd).catch(() => undefined);
			checkOperation();
			if ((!unchanged && checksum(await index()) !== digest) || [...decisions].some(([path, ignored]) => current.has(path) !== ignored)) {
				throw new Error("扫描期间 Git 索引或忽略规则发生变化");
			}
		},
	};
}
