import type { FileHandle } from "node:fs/promises";
import { deflateSync, inflateSync } from "node:zlib";

import { checkOperation } from "./operation-context.ts";

export const COMPRESS_MIN = 64 * 1024;
const BLOCK = 1024 * 1024;
const MAGIC = Buffer.from("PIBZ1");

/** 每次只保留一个块。输入可能来自会复用缓冲区的文件句柄，也可能不是按块对齐的。 */
async function* blocks(source: AsyncIterable<Uint8Array>, size: number) {
	let pending: Buffer | undefined, used = 0;
	for await (const chunk of source) {
		checkOperation();
		for (let at = 0; at < chunk.length;) {
			if (chunk.length === size && size <= BLOCK) { yield chunk; break; }
			if (!used && chunk.length - at >= BLOCK) {
				yield chunk.subarray(at, at + BLOCK);
				at += BLOCK;
				continue;
			}
			pending ??= Buffer.allocUnsafe(BLOCK);
			const count = Math.min(BLOCK - used, chunk.length - at);
			pending.set(chunk.subarray(at, at + count), used);
			at += count; used += count;
			if (used === BLOCK) { yield pending; used = 0; }
		}
	}
	if (used) yield pending!.subarray(0, used);
}

function compress(block: Uint8Array) {
	// 先试压小样本，已压缩或高熵数据不做整块无效压缩。
	const sample = block.subarray(0, 8192);
	if (sample.length < 256 || deflateSync(sample, { level: 1 }).length > sample.length * 0.9) return block;
	const encoded = deflateSync(block, { level: 1 });
	return encoded.length < block.length ? encoded : block;
}

/** 索引始终记录原长度和原摘要。首块须付清所有块头的开销，否则整份沿用旧原文格式。 */
export async function* encodeBlob(source: AsyncIterable<Uint8Array>, size: number) {
	if (size < COMPRESS_MIN) { yield* source; return; }
	let packed: boolean | undefined;
	for await (const block of blocks(source, size)) {
		checkOperation();
		const body = packed === false ? block : compress(block);
		if (packed === undefined) {
			packed = body.length + MAGIC.length + 4 * Math.ceil(size / BLOCK) < block.length;
			if (packed) yield MAGIC;
		}
		if (!packed) { yield block; continue; }
		const header = Buffer.allocUnsafe(4);
		header.writeUInt32BE(body.length);
		yield header;
		yield body;
	}
}

function corrupt(cause?: unknown): never {
	throw new Error("文件快照对象摘要不匹配或压缩格式无效", { cause });
}

/** 只有磁盘长度小于已核验的原长度时才能进入解码器，旧原文即使以魔数开头也不歧义。 */
export async function* decodeBlob(handle: FileHandle, stored: number, size: number) {
	let at = 0;
	const read = async (length: number) => {
		if (at + length > stored) corrupt();
		const bytes = Buffer.allocUnsafe(length);
		for (let used = 0; used < length;) {
			checkOperation();
			const { bytesRead } = await handle.read(bytes, used, length - used, at);
			if (!bytesRead) corrupt();
			at += bytesRead; used += bytesRead;
		}
		return bytes;
	};
	if (size < COMPRESS_MIN || stored >= size || !(await read(MAGIC.length)).equals(MAGIC)) corrupt();
	for (let remaining = size; remaining > 0; remaining -= BLOCK) {
		const raw = Math.min(remaining, BLOCK), length = (await read(4)).readUInt32BE();
		if (!length || length > raw) corrupt();
		const bytes = await read(length);
		if (length === raw) { yield bytes; continue; }
		// Node 的声明未区分 info: true；额外核对输入消费量，拒绝合法压缩流后的尾随字节。
		let result: { buffer: Buffer; engine: { bytesWritten: number } };
		try { result = inflateSync(bytes, { info: true, maxOutputLength: raw }) as unknown as typeof result; }
		catch (error) { corrupt(error); }
		if (result.buffer.length !== raw || result.engine.bytesWritten !== length) corrupt();
		yield result.buffer;
	}
	if (at !== stored || (await handle.stat()).size !== stored) corrupt();
}
