import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { writeContentAddressed } from "./atomic-fs.ts";
import { canonicalJson, checksum, validWriteToken } from "./encoding.ts";
import type { ManifestId, PathVersion } from "./model.ts";
import { checkOperation } from "./operation-context.ts";
import type { FileImage } from "./session-file-writes.ts";
import { alignedChanges, splitUnits, type TextUnit } from "./text-fragments.ts";

export interface OriginStore { root: string; backend: "files" | "git"; workspace: string }
export interface OriginWrite extends OriginStore {
	path: string; before: string; after: string; left: ManifestId; right: ManifestId; append?: true;
}
export type OriginReader = (edge: OriginWrite) => Promise<readonly [FileImage, FileImage] | undefined>;

type Step = OriginWrite & { inactiveBefore: string[] };
interface History { writes: Step[]; disabled: Set<string> }
interface Selection { base: string; tip: string; disabled: string[] }
type Node = { head: string; write: OriginWrite } | { head: string; selection: Selection };
interface Trail { nodes: Node[]; ids: string[]; stopped?: boolean }
const MAX_EDGES = 32;
const manifestId = /^[a-f0-9]{64}$/;

function same<T>(a: T[], b: T[]) { return a.length === b.length && a.every((v, i) => v === b[i]); }

/** 账本只引用原检查点里的快照；重放必须再次核验实际正文、权限及版本，不搜索相似旧文本。 */
export class FragmentLineage {
	constructor(private readonly directory: string) {}

	private file(kind: "edge" | "selection", head: string) {
		if (!validWriteToken(head)) throw new Error("片段来源版本无效");
		return join(this.directory, "lineage-v1", kind + "-" + checksum(head));
	}
	private async get<T>(kind: "edge" | "selection", head: string): Promise<T | undefined> {
		const file = await open(this.file(kind, head), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(error => {
			if (error.code !== "ENOENT") throw error;
		});
		if (!file) return;
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("片段来源记录无效");
			const { value, digest } = JSON.parse(await file.readFile("utf8"));
			if (digest !== checksum(canonicalJson([kind, head, value]))) throw new Error("片段来源校验失败");
			return value;
		} finally { await file.close(); }
	}
	private async put<T>(kind: "edge" | "selection", head: string, value: T) {
		const digest = checksum(canonicalJson([kind, head, value]));
		await writeContentAddressed(this.file(kind, head), Buffer.from(canonicalJson({ value, digest })), 0o600);
	}
	async register(edge: OriginWrite) { await this.put("edge", edge.after, edge); }
	async select(head: string, value: Selection) { await this.put("selection", head, value); }

	private async node(head: string): Promise<Node | undefined> {
		const selection = await this.get<Selection>("selection", head);
		if (selection) {
			if (!validWriteToken(selection.tip) || !validWriteToken(selection.base) || !Array.isArray(selection.disabled) ||
				selection.disabled.length > MAX_EDGES || !selection.disabled.every(validWriteToken)) throw new Error("片段来源选择无效");
			return { head, selection };
		}
		const write = await this.get<OriginWrite>("edge", head);
		if (!write) return;
		if (!validWriteToken(write.before) || write.after !== head || !isAbsolute(write.root) || !isAbsolute(write.workspace) ||
			!["files", "git"].includes(write.backend) || !manifestId.test(write.left) || !manifestId.test(write.right)) throw new Error("片段来源写入无效");
		return { head, write };
	}

	/** 从两侧找最近的共同起点；只限制这次需要追的距离，不因文件历史总长而禁用以后所有撤销。 */
	async resolve(edge: PathVersion, action: "undo" | "redo", head: string, live: FileImage, read: OriginReader) {
		const latest = action === "undo" ? edge.before : edge.after;
		const now: Trail = { nodes: [], ids: [head] }, origin: Trail = { nodes: [], ids: [latest] };
		const cache = new Map<string, Promise<Node | undefined>>();
		const step = async (trail: Trail) => {
			if (trail.stopped) return;
			const id = trail.ids.at(-1)!;
			let lookup = cache.get(id);
			if (!lookup) { lookup = this.node(id); cache.set(id, lookup); }
			const node = await lookup;
			if (!node) { trail.stopped = true; return; }
			const parent = "write" in node ? node.write.before : node.selection.tip;
			if (trail.ids.includes(parent)) throw new Error("片段来源版本循环");
			trail.nodes.push(node); trail.ids.push(parent);
		};
		for (let depth = 0; depth < 2 * MAX_EDGES && !(now.stopped && origin.stopped); depth++) {
			checkOperation();
			await Promise.all([step(now), step(origin)]);
			if (!origin.nodes.length) break;
			for (let n = 1; n < origin.ids.length; n++) {
				const base = origin.ids[n]!, m = now.ids.indexOf(base);
				if (m < 0) continue;
				const current = interpret(now.nodes.slice(0, m), base), original = interpret(origin.nodes.slice(0, n), base);
				if (!current || !original) continue;
				const long = current.writes.length >= original.writes.length ? current : original;
				const short = long === current ? original : current;
				if (short.writes.some((w, i) => w.after !== long.writes[i]?.after) || long.writes.length > MAX_EDGES) continue;
				const chosen = long.writes.find(w => w.after === latest);
				if (!chosen || chosen.before !== (action === "undo" ? edge.after : edge.before)) continue;
				const previous = new Set([...current.disabled, ...long.writes.slice(current.writes.length).map(w => w.after)]);
				if (previous.has(latest) !== (action === "redo")) return;
				const next = new Set(previous);
				if (action === "undo") next.add(latest); else next.delete(latest);
				const selection = { base, tip: long.writes.at(-1)!.after, disabled: [...next].sort() };
				const observed: Array<readonly [FileImage, FileImage]> = [];
				for (const w of long.writes) {
					checkOperation();
					const pair = await read(w);
					if (!pair || pair.some(img => img.mode !== live.mode) ||
						!w.before.startsWith(checksum(pair[0].bytes) + ":") || !w.after.startsWith(checksum(pair[1].bytes) + ":")) return;
					observed.push(pair);
				}
				return { selection, bytes: mergeHistory(long.writes, observed, previous, next, live.bytes) };
			}
		}
	}
}

/** 选择只覆盖 (base,tip]。其前的开关沿用原状态；嵌套选择不能复活已撤回的写入。 */
function interpret(trail: Node[], base: string): History | undefined {
	const writes: Step[] = [], disabled = new Set<string>(), positions = new Map([[base, 0]]);
	for (const node of trail.reverse()) {
		if ("write" in node) writes.push({ ...node.write, inactiveBefore: [...disabled] });
		else {
			const sel = node.selection, start = positions.get(sel.base);
			if (start === undefined) return; // 候选起点截断了一个更早的选择，继续向前追溯。
			const range = new Set(writes.slice(start).map(w => w.after));
			if (!sel.disabled.every(v => range.has(v))) return;
			for (const id of range) disabled.delete(id);
			for (const id of sel.disabled) disabled.add(id);
		}
		positions.set(node.head, writes.length);
	}
	return { writes, disabled };
}

function groups(from: string[], to: string[]) {
	const diff = alignedChanges(from, to);
	if (!diff) return;
	const ranges = [];
	let i = 0, j = 0;
	for (let k = 0; k < diff.length;) {
		const c = diff[k]!;
		if (!c.added && !c.removed) { i += c.count; j += c.count; k++; continue; }
		const lo = i, start = j;
		while (k < diff.length && (diff[k]!.added || diff[k]!.removed)) {
			const change = diff[k++]!;
			if (change.added) j += change.count; else i += change.count;
		}
		ranges.push({ lo, end: i, value: to.slice(start, j) });
	}
	return ranges;
}

/** 槽可从一个字符变为多个；只有恰好覆盖整个既有槽时才允许叠加，半覆盖不能猜。 */
class Slots {
	private cells: { layers: { owner: string; value: string[] }[] }[];
	constructor(base: string[]) { this.cells = base.map(v => ({ layers: [{ owner: "", value: [v] }] })); }

	private visible(cell: Slots["cells"][number], disabled: Set<string>) {
		for (let i = cell.layers.length - 1; i > 0; i--) {
			if (!disabled.has(cell.layers[i]!.owner)) return cell.layers[i]!.value;
		}
		return cell.layers[0]!.value;
	}
	render(disabled: Set<string>) { return this.cells.flatMap(c => this.visible(c, disabled)); }

	append(owner: string, before: string[], after: string[], disabled: Set<string>, atEnd = false) {
		if (!same(this.render(disabled), before)) return false;
		// 已核验的 >> 只在末尾插入。即使换行符或整行重复，也不必从多种最短编辑中猜位置。
		const ranges = atEnd && after.length > before.length && before.every((v, i) => v === after[i])
			? [{ lo: before.length, end: before.length, value: after.slice(before.length) }] : groups(before, after);
		if (!ranges) return false;
		const boundary = new Map<number, number>();
		let offset = 0; boundary.set(0, 0);
		for (let i = 0; i < this.cells.length; i++) {
			offset += this.visible(this.cells[i]!, disabled).length;
			// 零宽槽两侧的位置不唯一，不跨越它追踪旧身份。
			boundary.set(offset, boundary.has(offset) ? -1 : i + 1);
		}
		for (const r of ranges.reverse()) {
			const left = boundary.get(r.lo), right = boundary.get(r.end);
			if (left === undefined || right === undefined || left < 0 || right < left) return false;
			const span = this.cells.slice(left, right);
			const pristine = span.every(c => c.layers.length === 1);
			if (span.length !== 1 && !pristine) return false;
			const slot = span.length === 1 ? span[0]! : { layers: [{ owner: "", value: before.slice(r.lo, r.end) }] };
			slot.layers.push({ owner, value: r.value });
			this.cells.splice(left, span.length, slot);
		}
		return true;
	}
}

function mergeHistory(writes: Step[], observed: Array<readonly [FileImage, FileImage]>, previous: Set<string>,
	disabled: Set<string>, live: Buffer) {
	const canUsePoints = observed.every(pair => pair.every(image => splitUnits(image.bytes, "points") !== undefined));
	const unit: TextUnit = canUsePoints ? "points" : "lines";
	const first = splitUnits(observed[0]![0].bytes, unit);
	if (!first) return;
	const slots = new Slots(first);
	for (const [i, pair] of observed.entries()) {
		checkOperation();
		const a = splitUnits(pair[0].bytes, unit), b = splitUnits(pair[1].bytes, unit);
		if (!a || !b || !slots.append(writes[i]!.after, a, b, new Set(writes[i]!.inactiveBefore), writes[i]!.append)) return;
	}
	if (!Buffer.from(slots.render(previous).join("")).equals(live)) return;
	const result = Buffer.from(slots.render(disabled).join(""));
	return splitUnits(result, unit) ? result : undefined;
}
