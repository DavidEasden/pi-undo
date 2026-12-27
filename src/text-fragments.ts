import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { diffArrays } from "diff";
import { writeContentAddressed } from "./atomic-fs.ts";
import { canonicalJson, checksum, validWriteToken } from "./encoding.ts";

export type TextUnit = "lines" | "points";

export function splitUnits(bytes: Buffer, unit: TextUnit) {
	if (unit === "lines") return textLines(bytes);
	if (!bytes.length || bytes.length > 8 * 1024 || bytes.includes(0) || !isUtf8(bytes)) return;
	const points = Array.from(bytes.toString("utf8"));
	return points.length <= MAX_LINES ? points : undefined;
}

// 超出预算时退回原有的整文件版本检查，不能用截断的 diff 分配身份。
export const FRAGMENT_BYTES = 128 * 1024;
const MAX_LINES = 2048;

export function textLines(bytes: Buffer): string[] | undefined {
	if (!bytes.length || bytes.length > FRAGMENT_BYTES || bytes.includes(0) || !isUtf8(bytes)) return;
	const lines = bytes.toString("utf8").match(/[^\n]*\n|[^\n]+/g)!;
	return lines.length <= MAX_LINES ? lines : undefined;
}

function parts(a: string[], b: string[]) {
	return diffArrays(a, b, { maxEditLength: 512 });
}

/** 不可变的行身份旁表，只保存随机标记和校验和，不在共用配置目录复制文件正文。 */
export class TextFragments {
	constructor(private readonly root: string, readonly unit: TextUnit = "lines") {}

	units(bytes: Buffer) {
		return splitUnits(bytes, this.unit);
	}

	private file(head: string) {
		if (!validWriteToken(head)) throw new Error("文件版本无效");
		return join(this.root, this.unit === "lines" ? "fragments-v1" : "fragment-points-v1", checksum(head));
	}

	async load(head: string): Promise<string[] | undefined> {
		const raw = await readFile(this.file(head), "utf8").catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (raw === undefined) return;
		const { ids, digest } = JSON.parse(raw);
		if (!Array.isArray(ids) || ids.length > MAX_LINES || new Set(ids).size !== ids.length ||
			ids.some(id => typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) ||
			digest !== checksum(canonicalJson([head, ids]))) throw new Error("文本片段身份记录损坏");
		return ids;
	}

	async save(head: string, ids: string[], batch?: Set<string>) {
		const file = this.file(head);
		await writeContentAddressed(file, Buffer.from(JSON.stringify({ ids, digest: checksum(canonicalJson([head, ids])) })), 0o600,
			{ deferDirectorySync: !!batch });
		batch?.add(dirname(file));
	}

	/** 只承认唯一对齐的未变行，现场新增行使用独立身份，绝不写回历史版本。 */
	async mergeExternal(edge: { before: string; after: string }, base: Buffer, goal: Buffer, live: Buffer) {
		const a = this.units(base), b = this.units(goal), current = this.units(live);
		if (!a || !b || !current) return;
		const change = alignedChanges(a, b), edits = alignedChanges(a, current);
		if (!change || !edits) return;
		const saved = await this.load(edge.before), destination = await this.load(edge.after);
		const source = saved ?? a.map(() => randomUUID());
		if (source.length !== a.length || (destination && destination.length !== b.length)) return;
		// 两端至少有一端已有片段身份时，缺失侧继承另一端的公共行，不能另造同一行的身份。
		if (!saved && destination) {
			let i = 0, j = 0;
			for (const part of change) {
				if (!part.added && !part.removed) for (let k = 0; k < part.count; k++) source[i + k] = destination[j + k]!;
				if (!part.added) i += part.count;
				if (!part.removed) j += part.count;
			}
		}
		const target = destination ?? inherit(source, change);
		const actual = inherit(source, edits);
		const merged = transplant(source, target, actual, b, current);
		if (!merged || !this.units(merged.bytes) || merged.bytes.equals(live)) return;
		// 确认反向应用能够逐字节回到真实现场；行尾粘连或边界歧义不参与自动合并。
		const back = transplant(target, source, merged.ids, a, this.units(merged.bytes)!);
		if (!back?.bytes.equals(live)) return;
		if (!saved) await this.save(edge.before, source);
		if (!destination) await this.save(edge.after, target);
		return merged;
	}

	async track(before: string, after: string, old: Buffer, next: Buffer, batch?: Set<string>) {
		const a = this.units(old), b = this.units(next);
		if (!a || !b || before === after) return;
		const changes = alignedChanges(a, b);
		if (!changes) return;
		const existing = await this.load(before), ids = existing ?? a.map(() => randomUUID());
		if (ids.length !== a.length) throw new Error("文本片段数量与版本不符");
		const out = inherit(ids, changes);
		if (!existing) await this.save(before, ids, batch);
		else batch?.add(dirname(this.file(before)));
		// 同轮次净变化为零时可能回到已有的历史版本。
		if (!await this.load(after)) await this.save(after, out, batch);
	}
}

function inherit(ids: string[], changes: NonNullable<ReturnType<typeof parts>>) {
	let i = 0;
	const out: string[] = [];
	for (const c of changes) {
		if (!c.removed) for (let j = 0; j < c.count; j++) out.push(c.added ? randomUUID() : ids[i + j]!);
		if (!c.added) i += c.count;
	}
	return out;
}

export function alignedChanges(a: string[], b: string[]) {
	const changes = parts(a, b);
	return changes && uniqueAlignment(a, b, changes) ? changes : undefined;
}

/** 只继承唯一最短编辑中的未变片段；两个同样合理的对齐方式不能任选一个当作归属。 */
function uniqueAlignment(a: string[], b: string[], changes: NonNullable<ReturnType<typeof parts>>) {
	const left = new Set(a), right = new Set(b);
	if (changes.every(c => c.added ? c.value.every(v => !left.has(v)) : !c.removed || c.value.every(v => !right.has(v)))) return true;
	const width = b.length + 1, cells = (a.length + 1) * width;
	if (cells > 1_000_000) return false;
	const suffix = new Uint16Array(cells);
	for (let i = a.length - 1; i >= 0; i--) {
		const row = i * width;
		for (let j = b.length - 1; j >= 0; j--) {
			const at = row + j;
			suffix[at] = a[i] === b[j] ? 1 + suffix[at + width + 1]! : Math.max(suffix[at + width]!, suffix[at + 1]!);
		}
	}
	// 前缀长 + 匹配对 + 后缀长 == 最优长度，即该匹配对可出现于某个最优对齐。
	// 每个最优对齐使用恰好 L 对，所有候选的并集超过 L 就证明至少存在两种对齐。
	const length = suffix[0]!, prefix = new Uint16Array(width);
	let candidates = 0;
	for (let i = 0; i < a.length; i++) {
		let diagonal = 0;
		for (let j = 0; j < b.length; j++) {
			const prev = prefix[j + 1]!;
			if (a[i] === b[j]) {
				if (diagonal + 1 + suffix[(i + 1) * width + j + 1]! === length && ++candidates > length) return false;
				prefix[j + 1] = diagonal + 1;
			} else prefix[j + 1] = Math.max(prev, prefix[j]!);
			diagonal = prev;
		}
	}
	return candidates === length;
}

/** 只搬运本轮替换的连续片段；插入必须能证明两个边界在现场仍相邻。 */
export function transplant(from: string[], to: string[], live: string[], targetLines: string[], liveLines: string[]) {
	if (to.length !== targetLines.length || live.length !== liveLines.length) return;
	const changes = parts(from, to);
	if (!changes) return;
	const ids = [...live], lines = [...liveLines];
	let a = 0, b = 0;
	for (let k = 0; k < changes.length;) {
		const c = changes[k]!;
		if (!c.added && !c.removed) { a += c.count; b += c.count; k++; continue; }
		const start = a, dest = b;
		while (k < changes.length) {
			const d = changes[k]!;
			if (!d.added && !d.removed) break;
			if (d.added) b += d.count; else a += d.count;
			k++;
		}
		const removed = from.slice(start, a), added = to.slice(dest, b);
		let at: number;
		if (removed.length) {
			at = ids.indexOf(removed[0]!);
			if (at < 0 || removed.some((v, j) => ids[at + j] !== v)) return;
		} else {
			const left = start ? ids.indexOf(from[start - 1]!) : -1;
			const right = start < from.length ? ids.indexOf(from[start]!) : ids.length;
			if ((start > 0 && left < 0) || right !== left + 1) return;
			at = right;
		}
		if (added.some(id => ids.includes(id))) return;
		ids.splice(at, removed.length, ...added);
		lines.splice(at, removed.length, ...targetLines.slice(dest, b));
	}
	return { ids, bytes: Buffer.from(lines.join("")) };
}
