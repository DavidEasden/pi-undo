import { isUtf8 } from "node:buffer";

import { checksum } from "./encoding.ts";
import type { FileScope, FileVisibility } from "./filesystem-workspace.ts";
import { GitRunError, GitRunner } from "./git-runner.ts";
import { checkOperation } from "./operation-context.ts";
import { cleanGitEnvironment } from "./root-discovery.ts";

/** 仅读源仓库的索引和忽略规则。显式指定 .git，根消失时不能向上搜索到另一个仓库。 */
export async function gitFileVisibility(cwd: string, scope: FileScope): Promise<FileVisibility> {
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
		if (record.startsWith("160000 ")) links.add(fold(path));
		if (!scope.intersects(path)) continue;
		if (!record.startsWith("160000 ")) tracked.add(path);
		// 被忽略的目录中也可能有强制纳入索引的文件，不能把整棵子树提前剪掉。
		for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) tracked.add(path.slice(0, i + 1));
	}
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
			if (checksum(await index()) !== digest || [...decisions].some(([path, ignored]) => current.has(path) !== ignored)) {
				throw new Error("扫描期间 Git 索引或忽略规则发生变化");
			}
		},
	};
}
