import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { checksum } from "./encoding.ts";
import { checkOperation } from "./operation-context.ts";

export const MAX_DELTA_FILE = 16 * 1024 ** 2;
const MAX_CHANGE = 2 * 1024 ** 2;
const MAX_SPANS = 4096;

export interface Image {
	readonly objectId: string;
	readonly size: number;
	readonly mode: number;
}

// 跳过的原样字节数、原字节数、新字节数。原文与新文只保留被改动的片段。
type Span = [number, number, number];
export interface Delta {
	kind: "insert" | "append" | "remove" | "replace" | "binary";
	spans: Span[];
	data: string;
}

export function blobId(bytes: Uint8Array) {
	return createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}

export type ImageFormat = "git" | "files";

export function validImage(image: Image, format: ImageFormat = "git") {
	if (format === "files") return typeof image.objectId === "string" && /^[a-f0-9]{64}$/.test(image.objectId) &&
		Number.isSafeInteger(image.size) && image.size >= 0 && Number.isInteger(image.mode) &&
		image.mode >= 0o100000 && image.mode <= 0o100777;
	return typeof image.objectId === "string" && /^[a-f0-9]{40}$/.test(image.objectId) &&
		Number.isSafeInteger(image.size) && image.size >= 0 && [0o100644, 0o100755].includes(image.mode);
}

export function changeType(before: Image, after: Image, format: ImageFormat = "git") {
	if (!validImage(before, format) || !validImage(after, format)) throw new Error("操作文件信息无效");
	if (before.objectId !== after.objectId) return "rewrite";
	if (before.size !== after.size) throw new Error("相同文件指纹对应不同长度");
	return before.mode === after.mode ? "keep" : "chmod";
}

export function checkImage(image: Image, bytes: Uint8Array, format: ImageFormat = "git") {
	if (!validImage(image, format) || image.size !== bytes.length || image.objectId !== (format === "files" ? checksum(bytes) : blobId(bytes))) throw new Error("操作与文件指纹不符");
}

function kind(spans: Span[], size: number, binary: boolean): Delta["kind"] {
	if (binary) return "binary";
	const [skip, old, added] = spans[0]!;
	if (spans.length > 1) return "replace";
	return !old ? (skip === size ? "append" : "insert") : !added ? "remove" : "replace";
}

/** 字节坐标保留 BOM、换行、组合字符和末尾空行；不做文本规范化。 */
export function makeDelta(before: Buffer, after: Buffer, format: ImageFormat = "git"): Delta | undefined {
	if (Math.max(before.length, after.length) > MAX_DELTA_FILE || before.equals(after)) return;
	const binary = [before, after].some(b => b.includes(0) || !isUtf8(b));
	const spans: Span[] = [], fragments: Buffer[] = [];
	let previous = 0, total = 0, a = 0, b = 0;
	function change(left: number, right: number) {
		while (a < left && b < right && before[a] === after[b]) { a++; b++; }
		while (a < left && b < right && before[left - 1] === after[right - 1]) { left--; right--; }
		if (left === a && right === b) return;
		spans.push([a - previous, left - a, right - b]);
		fragments.push(before.subarray(a, left), after.subarray(b, right));
		total += left - a + right - b;
		previous = left;
	}
	// 固定基块、滑动目标窗口。短锚点只做候选，整块相等才允许跳过；限制重复前缀造成的比较放大。
	const block = 4096;
	const anchors = new Map<number, number>();
	for (let i = 0; i + block <= before.length; i += block) {
		const key = before.readUInt32LE(i);
		anchors.set(key, anchors.has(key) ? -1 : i);
	}
	let probes = Math.ceil(MAX_DELTA_FILE / block) * 4;
	for (let i = 0; i + block <= after.length;) {
		if ((i & 0xffff) === 0) checkOperation();
		let pos = a + i - b;
		if (pos % block || pos + block > before.length || before.readUInt32LE(pos) !== after.readUInt32LE(i)) {
			pos = anchors.get(after.readUInt32LE(i)) ?? -1;
		}
		if (pos < a || !before.subarray(pos, pos + block).equals(after.subarray(i, i + block))) {
			if (pos >= a && --probes <= 0) break;
			i++; continue;
		}
		change(pos, i);
		if (spans.length > MAX_SPANS || total > MAX_CHANGE) return;
		a = pos + block;
		b = i += block;
	}
	change(before.length, after.length);
	if (total > MAX_CHANGE || spans.length > MAX_SPANS) return;
	const data = deflateRawSync(Buffer.concat(fragments), { level: 3 }).toString("base64");
	// 大面积改写不应比独立保存目标更费空间；小文本仍优先保留可逆语义。
	const cost = data.length + 16 * spans.length + 96;
	if (format === "files" ? cost >= after.length : after.length >= 1024 && cost >= Math.ceil(after.length / 1024) &&
		cost >= deflateRawSync(after, { level: 1 }).length) return;
	return { kind: kind(spans, before.length, binary), spans, data };
}

/** 先约束解码和输出，再核对每一段原文以及整文件两端的内容指纹。 */
export function replay(delta: Delta, before: Image, after: Image, input: Buffer, reverse = false, format: ImageFormat = "git") {
	checkOperation();
	const { spans, data } = delta;
	if (!validImage(before, format) || !validImage(after, format) || Math.max(before.size, after.size) > MAX_DELTA_FILE ||
		!Array.isArray(spans) || !spans.length || spans.length > MAX_SPANS || typeof data !== "string" ||
		data.length > MAX_CHANGE * 2) throw new Error("操作增量无效");
	const source = reverse ? after : before, target = reverse ? before : after;
	checkImage(source, input, format);
	let total = 0, left = 0, right = 0;
	for (const span of spans) {
		if (!Array.isArray(span) || span.length !== 3 || !span.every(n => Number.isSafeInteger(n) && n >= 0 && n <= MAX_DELTA_FILE)) {
			throw new Error("变更范围无效");
		}
		const [skip, old, added] = span;
		left += skip + old; right += skip + added;
		total += old + added;
		if (!(old + added) || left > before.size || right > after.size || total > MAX_CHANGE) throw new Error("变更范围越界");
	}
	if (before.size - left !== after.size - right) throw new Error("操作长度不一致");
	const packed = Buffer.from(data, "base64");
	const raw = inflateRawSync(packed, { maxOutputLength: total });
	if (packed.toString("base64") !== data || raw.length !== total) throw new Error("变更数据长度无效");
	const result = Buffer.allocUnsafe(target.size);
	let pos = 0, out = 0, offset = 0;
	for (const [skip, old, added] of spans) {
		input.copy(result, out, pos, pos + skip);
		pos += skip; out += skip;
		const a = raw.subarray(offset, offset + old), b = raw.subarray(offset + old, offset + old + added);
		const from = reverse ? b : a, to = reverse ? a : b;
		if (!input.subarray(pos, pos + from.length).equals(from)) throw new Error("原片段不匹配");
		to.copy(result, out);
		pos += from.length; out += to.length; offset += old + added;
	}
	input.copy(result, out, pos);
	checkImage(target, result, format);
	if (delta.kind !== kind(spans, before.size, [input, result].some(b => b.includes(0) || !isUtf8(b)))) throw new Error("变更类型不匹配");
	return result;
}
