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

export async function unshared(helper: string | undefined, objects: string, sources: Source[]) {
	if (process.platform !== "darwin" || (await statfs(objects)).type !== 0x1a) return sources;
	if (!helper) return [];
	const result: Source[] = [];
	for (let i = 0; i < sources.length; i += 512) {
		const batch = sources.slice(i, i + 512);
		const bits = await native(helper, objects, "unshared", ...batch.map((s) => file(".", s)));
		if (bits.length !== batch.length || /[^01]/.test(bits)) throw new Error("共享块标志无效");
		for (const [j, s] of batch.entries()) if (bits[j] === "1") result.push(s);
	}
	return result;
}

export async function buildDelta(helper: string, stage: string, objects: string, sources: Source[], memory: number) {
	const paths = sources.map((s) => file(objects, s));
	for (const path of paths) await checkDirectory(dirname(path));
	const hash = await native(helper, stage, "build", ...paths, String(memory));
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
		if (size !== 1100n && size !== 1128n && size !== 1136n) continue;
		const index = await packIndex(base, hash, 2);
		if (!index.ids.includes(id)) continue;
		const path = base + ".pack";
		await regularFile(path);
		const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const header = Buffer.alloc(13);
			if ((await handle.read(header, 0, header.length, 0)).bytesRead !== header.length ||
				header.readUInt32BE(4) !== 2 || ((header[12]! >> 4) & 7) !== 3) continue;
			if (index.ids.length === 1) return { path, mode: "full", expected: id };
			await handle.read(header, 0, 1, Math.max(...index.offsets));
			if (((header[0]! >> 4) & 7) === 6) return { path, mode: "extract", expected: hash };
		} finally { await handle.close(); }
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
		if (!helper) return;
		const result = await native(helper, work, location.mode, location.path, id);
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
