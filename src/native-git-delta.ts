import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rename, rm, statfs, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loosePath, MiB, OID, packBase, packIndex, type Source } from "./git-object-analysis.ts";
import { GitRunError, runSupervisedProcess } from "./git-runner.ts";
import { probeNativeCapability } from "./native-capabilities.ts";
import { nativeExecutable } from "./native-restore.ts";
import { checkOperation, OperationError, operationHasUnconfirmedExit, operationProcessOptions } from "./operation-context.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";

export async function gitHelper(work: string) {
	const exe = nativeExecutable();
	if (exe && process.env.PI_UNDO_DISABLE_NATIVE !== "1" && await probeNativeCapability(exe, "git-delta-v1", work)) return exe;
}

async function native(command: string, cwd: string, ...args: string[]) {
	const result = await runSupervisedProcess({ command, cwd, args: ["--git-delta-v1", ...args],
		...operationProcessOptions(3_600_000), outputLimitBytes: 8192, outputOverflow: "terminate",
		diagnosticCommand: "native:git-delta" });
	if (!result.stopped) throw new GitRunError("git_termination_failed", "Git 流式助手未能确认退出");
	checkOperation();
	if (result.outcome === "cancelled") throw new OperationError("operation_cancelled", "大文件处理已取消");
	if (result.outcome === "timeout") throw new OperationError("operation_timeout", "大文件处理超时");
	if (result.outcome !== "exit" || result.code !== 0) throw new Error("流式 Git 包处理或校验失败");
	return result.stdout.toString("utf8").trim();
}

function file(objects: string, source: Source) {
	return source.kind === "loose" ? loosePath(objects, source.hash) : packBase(objects, source.hash) + ".pack";
}

export async function privateFiles(helper: string, objects: string, paths: string[]) {
	const bits = await native(helper, objects, "unshared", ...paths);
	if (bits.length !== paths.length || /[^01]/.test(bits)) throw new Error("共享块标志无效");
	return bits;
}

export async function unshared(helper: string | undefined, objects: string, sources: Source[]) {
	if (process.platform !== "darwin" || (await statfs(objects)).type !== 0x1a) return sources;
	if (!helper) return [];
	const result: Source[] = [];
	for (let i = 0; i < sources.length; i += 512) {
		const batch = sources.slice(i, i + 512);
		// 整包发布会一起移除索引与反向索引，不能只检查数据文件。
		const paths = batch.flatMap((s) => s.kind === "loose" ? [file(".", s)]
			: [".idx", ".pack", ".rev"].slice(0, s.stamps.length).map((ext) => packBase(".", s.hash) + ext));
		const bits = await privateFiles(helper, objects, paths);
		let pos = 0;
		for (const s of batch) {
			if (!bits.slice(pos, pos + s.stamps.length).includes("0")) result.push(s);
			pos += s.stamps.length;
		}
	}
	return result;
}

export const MAX_VERSIONS = 8;

export function supportsMany(helper: string, work: string) {
	return probeNativeCapability(helper, "git-delta-many-v1", work);
}

// 只把首项完整、其余 OFS_DELTA 全部指向首项的包交给流式助手。
// 此处仅识别布局，助手仍会重建并独立校验完整索引及内容。
export async function streamLayout(path: string, offsets: number[]) {
	if (!offsets.length || offsets.length > MAX_VERSIONS) return false;
	await regularFile(path);
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const buf = Buffer.alloc(16);
		if ((await handle.read(buf, 0, 13, 0)).bytesRead !== 13 || buf.toString("ascii", 0, 4) !== "PACK" ||
			buf.readUInt32BE(4) !== 2 || buf.readUInt32BE(8) !== offsets.length || ((buf[12]! >> 4) & 7) !== 3) return false;
		for (const pos of offsets) {
			if (pos === 12) continue;
			const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
			if (bytesRead < 2 || ((buf[0]! >> 4) & 7) !== 6) return false;
			let i = 0;
			while (i < bytesRead && buf[i]! >= 128) i++;
			if (++i >= bytesRead) return false;
			let distance = buf[i]! & 127;
			while (buf[i]! >= 128) {
				if (++i >= bytesRead) return false;
				distance = (distance + 1) * 128 + (buf[i]! & 127);
			}
			if (distance !== pos - 12) return false;
		}
		return true;
	} finally { await handle.close(); }
}

export async function buildDelta(helper: string, stage: string, objects: string, sources: Source[], memory: number) {
	const paths = sources.map((s) => file(objects, s));
	for (const path of paths) await checkDirectory(dirname(path));
	const hash = sources.length === 2 && sources.every((s) => s.ids.length === 1)
		? await native(helper, stage, "build", ...paths, String(memory))
		: await native(helper, stage, "build-many", String(memory), ...paths);
	if (!OID.test(hash)) throw new Error("Git 流式包名无效");
	for (const ext of [".pack", ".idx"]) await rename(join(stage, "result" + ext), join(stage, "pack-" + hash + ext));
	return hash;
}

export async function verifyDelta(helper: string, base: string, hash: string, work: string) {
	if (await native(helper, work, "verify", base + ".pack") !== hash) throw new Error("Git 流式包摘要不符");
}

async function locate(objects: string, id: string) {
	const loose = loosePath(objects, id);
	const stat = await lstat(loose).catch((e) => {
		if (e.code !== "ENOENT") throw e;
	});
	if (stat) {
		await checkDirectory(dirname(loose));
		if (!stat.isFile()) throw new Error("Git 松散对象不是普通文件");
		return { path: loose, mode: "full", expected: id };
	}
	for (const name of await directoryNames(join(objects, "pack"))) {
		checkOperation();
		const hash = /^pack-([a-f0-9]{40})\.idx$/.exec(name)?.[1];
		if (!hash) continue;
		const base = packBase(objects, hash);
		const { size } = await regularFile(base + ".idx");
		if (size < 1100n || size > BigInt(1072 + 36 * MAX_VERSIONS)) continue;
		const index = await packIndex(base, hash, MAX_VERSIONS + 2);
		const at = index.ids.indexOf(id);
		if (at < 0) continue;
		const path = base + ".pack";
		if (!await streamLayout(path, index.offsets)) continue;
		if (index.ids.length === 1) return { path, mode: "full", expected: id };
		return { path, mode: "extract", expected: hash, offset: index.ids.length > 2 ? index.offsets[at] : undefined };
	}
}

/** 只把已验证的匿名临时文件交给逐项 WAL；不把整个 blob 发回 Node 的 stdout。 */
export async function stagedBlob(git: string, id: string, size: number) {
	if (!OID.test(id) || size >= 2 ** 32 || process.env.PI_UNDO_DISABLE_NATIVE === "1" || !nativeExecutable()) return;
	const objects = join(await realpath(git), "objects");
	await checkDirectory(objects);
	const location = await locate(objects, id);
	if (!location) return;
	const work = await mkdtemp(join(tmpdir(), "pi-undo-blob-"));
	let handle: FileHandle | undefined;
	try {
		const helper = await gitHelper(work);
		if (!helper || (location.offset !== undefined && !await supportsMany(helper, work))) return;
		const result = await native(helper, work, location.mode, location.path, id,
			...(location.offset === undefined ? [] : [String(location.offset)]));
		if (result !== location.expected) throw new Error("Git 流式恢复摘要不匹配");
		const path = join(work, "blob");
		handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		await unlink(path);
		if ((await handle.stat()).size !== size) throw new Error("Git 流式恢复长度不匹配");
		const reader = handle;
		async function* chunks() {
			const buf = Buffer.allocUnsafe(MiB);
			for (let pos = 0; pos < size;) {
				checkOperation();
				const { bytesRead } = await reader.read(buf, 0, Math.min(buf.length, size - pos), pos);
				if (!bytesRead) throw new Error("Git 临时文件不完整");
				pos += bytesRead;
				yield buf.subarray(0, bytesRead);
			}
		}
		const oid = createHash("sha1").update("blob " + size + "\0"), content = createHash("sha256");
		for await (const chunk of chunks()) { oid.update(chunk); content.update(chunk); }
		if (oid.digest("hex") !== id) throw new Error("Git 流式恢复对象 ID 不匹配");
		return { content: content.digest("hex"), chunks, close: () => reader.close() };
	} catch (error) {
		await handle?.close();
		throw error;
	} finally {
		if (!operationHasUnconfirmedExit()) await rm(work, { recursive: true, force: true });
	}
}
