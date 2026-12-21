import { isAbsolute, relative, sep } from "node:path";
import { readWorkspaceLeaf, safeFilePath } from "./filesystem-workspace.ts";
import { fileStamp } from "./manual-checkpoint.ts";
import { rethrowOperationFailure } from "./operation-context.ts";
import { assertNoSymlinkParents } from "./path-safety.ts";
import { FRAGMENT_BYTES } from "./text-fragments.ts";

// 只接受可以逐字验证输出的完整语句，不执行脚本，也不据此缩小工具锁范围。
const word = String.raw`('[^';&\n]*'|"[^"$\x60\\;&\n]*"|[\p{L}\p{N}\p{M}_+.,/:%=-]+)`;
// 引号内的分号和 & 是源代码正文，不是命令分隔符。仅在整条重定向完整匹配时接受。
const argument = String.raw`('[^'\n]*'|"[^"$\x60\\\n]*"|[\p{L}\p{N}\p{M}_+.,/:%=-]+)`;
const redirect = new RegExp(`^(printf|echo)[ \\t]+${argument}(?:[ \\t]+${argument})?[ \\t]*(>>?)[ \\t]*${word}$`, "u");
const remove = new RegExp(`^rm[ \\t]+(?:--[ \\t]+)?${word}$`, "u");
const move = new RegExp(`^mv[ \\t]+(?:--[ \\t]+)?${word}[ \\t]+${word}$`, "u");
const literal = (value: string) => /^["']/.test(value) ? value.slice(1, -1) : value;

function output(statement: string): { path: string; bytes: Buffer | null; append?: boolean } | undefined {
	const deletion = remove.exec(statement);
	if (deletion) return { path: literal(deletion[1]!), bytes: null };
	const match = redirect.exec(statement);
	if (!match) return;
	const [, tool, format, argument, direction, target] = match;
	const text = literal(format!);
	let value: string;
	if (text.startsWith("-")) return;
	if (tool === "echo") {
		if (argument || text.includes("\\")) return;
		value = text + "\n";
	} else if (argument) {
		if (text !== "%s" && text !== "%s\\n") return;
		value = literal(argument) + (text === "%s" ? "" : "\n");
	} else {
		if (text.includes("%") || /\\(?!n)/.test(text)) return;
		value = text.replaceAll("\\n", "\n");
	}
	return { path: literal(target!), bytes: Buffer.from(value), append: direction === ">>" };
}

/** 只确定单条字面量 mv 的两端，不伪造写入回执。目录、链接和工作区边界由调用方另行核验。 */
export function moveTargets(command: unknown) {
	if (typeof command !== "string" || command.length > 128 * 1024 || /[^\S \t\n]/u.test(command)) return;
	const match = move.exec(command.trim());
	if (!match) return;
	const paths = [literal(match[1]!), literal(match[2]!)];
	if (paths.every((p) => p && !p.startsWith("-") && !p.includes("\\"))) return paths;
}

export interface BashOutput { readonly path: string; readonly bytes: Buffer | null; readonly before: string; readonly append?: Buffer; readonly redirect?: boolean }

// 完整匹配只读等待语句；标记文件也要参与交集检测，不能把任意前后缀当成无副作用。
const waitLoop = new RegExp(`^while[ \\t]+\\[[ \\t]+!?[ \\t]*-[ef][ \\t]+${word}[ \\t]+\\][ \\t]*;[ \\t]*do[ \\t]+sleep[ \\t]+[0-9.]+[ \\t]*;[ \\t]*done$`, "u");
const touch = new RegExp(`^touch[ \\t]+(?:--[ \\t]+)?${word}$`, "u");

export function bashOutputs(command: unknown) {
	if (typeof command !== "string" || command.length > 128 * 1024 || /[^\S \t\n]/u.test(command)) return;
	const line = command.trim();
	const statements = redirect.test(line) ? [line] : line.split(/&&|;|\n/).map((s) => s.trim());
	if (statements.length > 512) return;
	const outputs: { path: string; bytes?: Buffer | null; append?: boolean }[] = [];
	for (let i = 0; i < statements.length; i++) {
		const statement = statements[i]!;
		if (/^(?:true|sleep[ \t]+[0-9.]+)$/.test(statement)) continue;
		if (i === statements.length - 1 && /^(?:false|exit(?:[ \t]+[0-9]+)?)$/.test(statement)) break;
		if (statement.startsWith("while ") && waitLoop.test(statements.slice(i, i + 3).join(";"))) { i += 2; continue; }
		const marker = touch.exec(statement);
		const entry = marker ? { path: literal(marker[1]!) } : output(statement);
		if (!entry || !entry.path || entry.path.startsWith("-") || entry.path.includes("\\")) return;
		outputs.push(entry);
	}
	return outputs;
}

// 只为本地回执展开有界字面量，不参与跨窗口重定向交接。只替换双引号内的路径变量。
function literalOutputs(command: unknown) {
	if (typeof command !== "string" || command.length > 128 * 1024 || /[^\S \t\n]/u.test(command)) return;
	let script = command.trim(), prefix = "";
	const directory = /^mkdir -p ([\w.\/-]+) && cd \1 && /.exec(script);
	if (directory) {
		prefix = directory[1] + "/";
		if (prefix.split("/").includes("..") || prefix.startsWith("/") || prefix.startsWith("-")) return;
		script = script.slice(directory[0].length);
	}
	const assignment = /^([a-zA-Z_]\w*)=([\w.\/-]+);\s*(.+)$/u.exec(script);
	const loop = /^for (\w+) in ([\w.-]+(?: +[\w.-]+)*);\s*do (.+);\s*done$/u.exec(script);
	const count = /^(\w+)=0;\s*while \[ "\$\1" -le (0|[1-9]\d{0,2}) \];\s*do (.+);\s*\1=\$\(\(\1\+1\)\);\s*done$/u.exec(script);
	const match = count ?? loop ?? assignment;
	if (!match) return;
	const [, name, raw, statement] = match;
	const values = count ? Array.from({ length: Number(raw) + 1 }, (_, i) => String(i)) : raw!.split(/ +/);
	if (values.length > 512 || values.length * statement!.length > 128 * 1024 || !/^[a-zA-Z_]/.test(name!)) return;
	const outputs = [];
	for (const value of values) {
		const line = statement!.replace(/"[\w./-]*\$(\w+)(?:[.\/-][\w./-]*)?"/g,
			(word, key) => key === name ? word.replace("$" + name, value) : word);
		const entries = !line.includes("$") && bashOutputs(line);
		if (!entries) return;
		for (const entry of entries) {
			if (outputs.length >= 512 || isAbsolute(entry.path) || entry.path.split("/").includes("..")) return;
			outputs.push({ ...entry, path: prefix + entry.path });
		}
	}
	return outputs;
}

// 脚本仍执行完整观察。只为整个程序都能静态读出的字面量写入签发预期值，不执行或导入脚本。
function scriptOutputs(command: unknown) {
	if (typeof command !== "string" || command.length > 128 * 1024 || /[\r\0]/.test(command)) return;
	const heredoc = /^(python3?|node)(?: -)?\s*<<\s*'([A-Za-z_]\w*)'\n([\s\S]*)\n\2\n?$/.exec(command);
	const inline = /^(python3? -c|node -e) (?:'([^']*)'|"([^"$\x60\\]*)")$/.exec(command);
	const body = heredoc?.[3] ?? inline?.[2] ?? inline?.[3];
	if (!body || (heredoc && body.split("\n").includes(heredoc[2]!))) return;
	const python = command.startsWith("python");
	const statements = body.split(/[;\n]/).map(s => s.trim()).filter(Boolean);
	if (python) {
		if (statements.shift() !== "from pathlib import Path") return;
	} else if (/^(?:const|let|var) fs\s*=\s*require\((['"])(?:node:)?fs\1\)$/.test(statements[0] ?? "")) statements.shift();
	else if (statements.some(line => !line.startsWith("require("))) return;
	if (!statements.length || statements.length > 512) return;
	const outputs: { path: string; bytes: Buffer; append?: boolean }[] = [];
	for (const line of statements) {
		const match = python
			? /^Path\((['"])([^'"\\]+)\1\)\.write_text\((['"])([^'"\\]*)\3(?:,\s*encoding=(?:'utf-8'|"utf-8"))?\)$/.exec(line)
			: /^(?:fs|require\((?:'fs'|"fs"|'node:fs'|"node:fs")\))\.writeFileSync\((['"])([^'"\\]+)\1,\s*(['"])([^'"\\]*)\3(?:,\s*(?:'utf8'|"utf8"))?\)$/.exec(line);
		if (!match) return;
		outputs.push({ path: match[2]!, bytes: Buffer.from(match[4]!) });
	}
	return outputs;
}

export async function prepareBashOutputs(cwd: string, command: unknown): Promise<BashOutput[] | undefined> {
	const parsed = bashOutputs(command) ?? literalOutputs(command) ?? scriptOutputs(command);
	if (!parsed) return;
	const outputs: BashOutput[] = [];
	try {
		for (const entry of parsed) {
			const local = isAbsolute(entry.path) ? relative(cwd, entry.path).split(sep).join("/") : entry.path.replace(/^(?:\.\/)+/, "");
			if (entry.bytes === undefined && local.startsWith("../")) continue;
			const path = safeFilePath(cwd, local);
			await assertNoSymlinkParents(cwd, [path]);
			let before = await fileStamp(cwd, path, undefined);
			if (!before && typeof command === "string" && command.startsWith("mkdir -p ") && entry.bytes) {
				// 目标目录还不存在时只能补证新增，不接受不可读、链接或其他特殊节点。
				const absent = await readWorkspaceLeaf(cwd, path, false, 0).then(() => false, (e) => e.code === "ENOENT");
				if (absent) before = "missing-parent/absent";
			}
			if (!before || (entry.bytes === null && before.endsWith("/absent"))) return;
			// touch 只能证明新增空文件；已有文件只改变时间，不提供内容回执。
			if (entry.bytes === undefined && !before.endsWith("/absent")) continue;
			const append = entry.append && entry.bytes ? entry.bytes : undefined;
			const bytes = append && !before.endsWith("/absent")
				? Buffer.concat([(await readWorkspaceLeaf(cwd, path, false, FRAGMENT_BYTES)).bytes, append])
				: entry.bytes === undefined ? Buffer.alloc(0) : entry.bytes;
			outputs.push({ path, bytes, before, append, redirect: !!entry.bytes });
		}
		return outputs;
	} catch (error) { rethrowOperationFailure(error); return; }
}

export async function verifyBashOutput(cwd: string, expected: BashOutput): Promise<string | undefined> {
	const { path, bytes } = expected;
	try {
		await assertNoSymlinkParents(cwd, [path]);
		if (bytes === null) return await fileStamp(cwd, path, false);
		const leaf = await readWorkspaceLeaf(cwd, path, false, bytes.length);
		if (!leaf.bytes.equals(bytes)) return;
		const stamp = await fileStamp(cwd, path, true, leaf.stat);
		if (!stamp || stamp === expected.before) return;
		const [parent, file] = expected.before.split("/"), [nextParent, next] = stamp.split("/");
		if (parent !== nextParent && parent !== "missing-parent") return;
		if (file !== "absent" && file.split(":", 4).join(":") !== next.split(":", 4).join(":")) return;
		return stamp;
	} catch (error) { rethrowOperationFailure(error); }
}
