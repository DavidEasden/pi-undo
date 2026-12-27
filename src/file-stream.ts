import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { checkOperation } from "./operation-context.ts";

export const LARGE_BLOB = 32 * 1024 ** 2;

/** 消费方须在下一次迭代前用完当前块。固定起始长度，防止并发追加导致读取永不结束。 */
export async function* fileChunks(handle: FileHandle, size: number) {
	if (!Number.isSafeInteger(size) || size < 0) throw new Error("流式文件长度无效");
	const buffer = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
	for (let offset = 0; offset < size;) {
		checkOperation();
		const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
		if (!bytesRead) throw new Error("流式文件提前结束");
		offset += bytesRead;
		yield buffer.subarray(0, bytesRead);
	}
	checkOperation();
	if ((await handle.stat()).size !== size) throw new Error("流式文件长度变化");
}

export async function streamDigest(chunks: AsyncIterable<Uint8Array>) {
	const hash = createHash("sha256");
	for await (const chunk of chunks) hash.update(chunk);
	return hash.digest("hex");
}

/** 交给恢复引擎前完整核验，安装时从同一个句柄重读并再次核验，绝不按路径重新打开。 */
export async function openFileBlob(directory: string, content: string, size: number, inspect?: (chunk: Uint8Array) => void) {
	if (!/^[0-9a-f]{64}$/.test(content)) throw new Error("文件对象摘要无效");
	const path = join(directory, content);
	const before = await lstat(path, { bigint: true });
	if (!before.isFile() || before.size !== BigInt(size)) throw new Error("对象类型或大小不匹配");
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const stat = await handle.stat({ bigint: true });
		if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) throw new Error("对象打开期间发生变化");
		async function* chunks() {
			const hash = createHash("sha256");
			for await (const chunk of fileChunks(handle, size)) { hash.update(chunk); yield chunk; }
			if (hash.digest("hex") !== content) throw new Error("文件快照对象摘要不匹配");
		}
		for await (const chunk of chunks()) inspect?.(chunk);
		return { content, chunks, close: () => handle.close() };
	} catch (error) {
		await handle.close();
		throw error;
	}
}

/** 先在同目录独占写入并刷盘，再按实际摘要无覆盖发布。父目录由批量提交屏障统一同步。 */
export async function publishFileStream(directory: string, chunks: AsyncIterable<Uint8Array>, size: number, expected?: string) {
	const temp = join(directory, "." + randomUUID() + ".tmp");
	const output = await open(temp, "wx", 0o600);
	try {
		const hash = createHash("sha256");
		let length = 0;
		try {
			for await (const chunk of chunks) {
				checkOperation();
				length += chunk.byteLength;
				if (length > size) throw new Error("流式对象超出预期长度");
				hash.update(chunk);
				await output.writeFile(chunk);
			}
			if (length !== size) throw new Error("流式对象不完整");
			await output.sync();
		} finally { await output.close(); }
		const id = hash.digest("hex");
		if (expected !== undefined && expected !== id) throw new Error("文件快照对象摘要不匹配");
		checkOperation();
		try { await link(temp, join(directory, id)); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			await (await openFileBlob(directory, id, size)).close();
		}
		return id;
	} finally { await unlink(temp); }
}
