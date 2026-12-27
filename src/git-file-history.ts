import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { fsyncDirectory, writeContentAddressed } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { COMPRESS_MIN } from "./file-compression.ts";
import { LARGE_BLOB, openFileBlob, publishFileStream } from "./file-stream.ts";
import type { SnapshotRoot } from "./model.ts";
import { checkOperation, rethrowOperationFailure } from "./operation-context.ts";
import { checkImage, validImage, type Image } from "./operation-delta.ts";
import { MAX_PROJECTION_PATHS } from "./path-snapshot.ts";
import { assertNoSymlinkEscape, relativeSafePath, sortedPathOverlaps } from "./path-safety.ts";
import type { SnapshotBlobRequest } from "./snapshot-store.ts";
import { checkDirectory } from "./storage-maintenance.ts";

type Entry = Image & { readonly relativePath: string };
const MAX_INDEX = 16 * 1024 ** 2;
const DIGEST = /^[a-f0-9]{64}$/;

/** 副本只是额外的读取来源。磁盘不足、旧格式不支持或副本受损时仍可访问原库；取消不能降级。 */
export function legacyFallback(error: unknown) {
	rethrowOperationFailure(error);
	checkOperation();
	return undefined;
}

async function bounded(path: string, limit: number) {
	checkOperation();
	await checkDirectory(dirname(path));
	const stat = await lstat(path);
	if (!stat.isFile() || stat.size > limit) throw new Error("历史副本类型或长度无效");
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const opened = await handle.stat();
		if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw new Error("历史副本打开期间发生变化");
		const bytes = Buffer.allocUnsafe(stat.size);
		for (let at = 0; at < bytes.length;) {
			const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at);
			if (!bytesRead) throw new Error("历史副本不完整");
			at += bytesRead;
		}
		return bytes;
	} finally { await handle.close(); }
}

/** 不让意外的大对象或链接进入通用写入器的整文件去重比较。 */
async function publish(path: string, bytes: Uint8Array) {
	const existing = await bounded(path, bytes.length).catch(error => {
		if (error.code !== "ENOENT") throw error;
	});
	if (existing) {
		if (!existing.equals(bytes)) throw new Error("转存对象与已有内容冲突");
		return;
	}
	// ENOENT 也可能是父目录已移走，不能让通用写入器沿重定向路径重建目录。
	await checkDirectory(dirname(path));
	await writeContentAddressed(path, bytes, 0o600);
}

/** 保留 Git 清单的身份、模式和范围。树的文件名就是清单中已有的 SHA-256 闭包；
 * 只有实际请求的正文才发布到文件库，OID 映射只是提示，读回时必须同时匹配两种摘要。 */
export class GitFileHistory {
	private readonly byPath = new Map<string, Entry>();
	private readonly byId = new Map<string, Entry>();
	private readonly blobs: string;
	private readonly links: string;

	private constructor(directory: string, readonly closure: string, readonly entries: Entry[]) {
		this.blobs = join(directory, "blobs");
		this.links = join(directory, "links");
		for (const entry of entries) {
			this.byId.set(entry.objectId, entry);
			this.byPath.set(entry.relativePath, entry);
		}
	}

	static async prepare(privateRoot: string, storeId: string, root: SnapshotRoot, source: () => Promise<Entry[]>) {
		const closure = root.objectClosure;
		if (!closure || !DIGEST.test(closure) || !DIGEST.test(storeId)) return;
		const base = await realpath(privateRoot), local = "files-v1/git-history-v1/" + storeId;
		const directory = join(base, local);
		let created = false;
		for (const name of ["trees", "blobs", "links"]) {
			await assertNoSymlinkEscape(base, local + "/" + name + "/object");
			if (await mkdir(join(directory, name), { recursive: true, mode: 0o700 })) created = true;
			await checkDirectory(join(directory, name));
		}
		if (created) for (let dir = directory; ; dir = dirname(dir)) {
			await fsyncDirectory(dir);
			if (dir === base) break;
		}
		const path = join(directory, "trees", closure);
		const saved = await bounded(path, MAX_INDEX).catch(legacyFallback);
		let entries: Entry[];
		if (saved) {
			if (checksum(saved) !== closure) return;
			const value = JSON.parse(saved.toString("utf8"));
			if (value.treeId !== root.treeId || !Array.isArray(value.entries)) return;
			entries = value.entries;
		} else entries = await source();
		// 链接、超大目录和多根历史仍使用原始读取器，不把部分索引解释成完整树。
		if (entries.length > MAX_PROJECTION_PATHS) return;
		let previous = "";
		for (const entry of entries) {
			if (!validImage(entry) || relativeSafePath("/", entry.relativePath) <= previous ||
				sortedPathOverlaps(root.ignoredPresentPaths, entry.relativePath)) return;
			previous = entry.relativePath;
		}
		if (!saved) {
			const bytes = Buffer.from(canonicalJson({ entries, treeId: root.treeId }));
			if (bytes.length > MAX_INDEX || checksum(bytes) !== closure) return;
			await publish(path, bytes);
		}
		return new GitFileHistory(directory, closure, entries);
	}

	member({ rootPath, relativePath, blobId }: SnapshotBlobRequest) {
		const entry = relativePath === undefined ? this.byId.get(blobId) : this.byPath.get(relativeSafePath("/", relativePath));
		if (rootPath !== "." || !entry || entry.objectId !== blobId) throw new Error("对象不属于历史清单路径");
		return entry;
	}

	private async digest(entry: Entry) {
		const digest = (await bounded(join(this.links, entry.objectId), 64)).toString("utf8");
		if (!DIGEST.test(digest)) throw new Error("历史对象映射无效");
		return digest;
	}

	async read(entry: Entry) {
		if (entry.size >= LARGE_BLOB) return;
		const digest = await this.digest(entry);
		await checkDirectory(this.blobs);
		const bytes = Buffer.allocUnsafe(entry.size);
		let offset = 0;
		const blob = await openFileBlob(this.blobs, digest, entry.size, chunk => { bytes.set(chunk, offset); offset += chunk.length; });
		await blob.close();
		checkImage(entry, bytes);
		return bytes;
	}

	private async link(entry: Entry, digest: string) {
		checkOperation();
		await publish(join(this.links, entry.objectId), Buffer.from(digest));
	}

	async save(entry: Entry, bytes: Uint8Array) {
		if (entry.size >= LARGE_BLOB) return;
		checkOperation();
		const digest = checksum(bytes);
		if (bytes.length < COMPRESS_MIN) await publish(join(this.blobs, digest), bytes);
		else {
			await checkDirectory(this.blobs);
			await publishFileStream(this.blobs, [bytes], bytes.length, digest);
			await fsyncDirectory(this.blobs);
		}
		await this.link(entry, digest);
	}

	async stream(entry: Entry) {
		const digest = await this.digest(entry);
		await checkDirectory(this.blobs);
		const hash = createHash("sha1").update("blob " + entry.size + "\0");
		const blob = await openFileBlob(this.blobs, digest, entry.size, chunk => hash.update(chunk));
		if (hash.digest("hex") === entry.objectId) return blob;
		await blob.close();
		throw new Error("历史大文件与原对象不匹配");
	}

	async saveStream(entry: Entry, blob: { content: string; chunks(): AsyncIterable<Uint8Array> }) {
		await checkDirectory(this.blobs);
		await publishFileStream(this.blobs, blob.chunks(), entry.size, blob.content);
		await fsyncDirectory(this.blobs);
		await this.link(entry, blob.content);
	}
}
