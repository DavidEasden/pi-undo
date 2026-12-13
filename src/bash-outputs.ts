import { readWorkspaceLeaf, safeFilePath } from "./filesystem-workspace.ts";
import { fileStamp } from "./manual-checkpoint.ts";
import { rethrowOperationFailure } from "./operation-context.ts";
import { assertNoSymlinkParents } from "./path-safety.ts";

// 只接受可以逐字验证输出的完整语句，不执行脚本、不展开变量，也不据此缩小工具锁范围。
const word = String.raw`('[^';&\n]*'|"[^"$\x60\\;&\n]*"|[\p{L}\p{N}\p{M}_+.,/:%=-]+)`;
const redirect = new RegExp(`^(printf|echo)[ \\t]+${word}(?:[ \\t]+${word})?[ \\t]*>[ \\t]*${word}$`, "u");
const remove = new RegExp(`^rm[ \\t]+(?:--[ \\t]+)?${word}$`, "u");
const literal = (value: string) => /^["']/.test(value) ? value.slice(1, -1) : value;

function output(statement: string): { path: string; bytes: Buffer | null } | undefined {
	const deletion = remove.exec(statement);
	if (deletion) return { path: literal(deletion[1]!), bytes: null };
	const match = redirect.exec(statement);
	if (!match) return;
	const [, tool, format, argument, target] = match;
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
	return { path: literal(target!), bytes: Buffer.from(value) };
}

export interface BashOutput { readonly path: string; readonly bytes: Buffer | null; readonly before: string }

export async function prepareBashOutputs(cwd: string, command: unknown): Promise<BashOutput[] | undefined> {
	if (typeof command !== "string" || command.length > 128 * 1024 || /[^\S \t\n]/u.test(command)) return;
	const statements = command.trim().split(/&&|;|\n/);
	if (statements.length > 512) return;
	const outputs: BashOutput[] = [];
	try {
		for (const statement of statements) {
			const entry = output(statement.trim());
			if (!entry || entry.path.startsWith("-") || entry.path.includes("\\")) return;
			const path = safeFilePath(cwd, entry.path);
			await assertNoSymlinkParents(cwd, [path]);
			const before = await fileStamp(cwd, path, undefined);
			if (!before || (entry.bytes === null && before.endsWith("/absent"))) return;
			outputs.push({ ...entry, before });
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
		if (leaf.bytes.equals(bytes)) return await fileStamp(cwd, path, true, leaf.stat);
	} catch (error) { rethrowOperationFailure(error); }
}
