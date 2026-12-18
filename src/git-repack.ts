import { mkdir, mkdtemp, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { inventory, LARGE_BLOB, MiB, OID, packIndex, SkipRepack, useful,
	type CheckTree, type ObjectInfo, type RunGit, type Source } from "./git-object-analysis.ts";
import { createStage, discardStage, publishPack, recoverRepack, transactionPath, type VerifyPack } from "./git-repack-transaction.ts";
import { GitRunner } from "./git-runner.ts";
import { buildDelta, gitHelper, unshared, verifyDelta } from "./native-git-delta.ts";
import { checkOperation, OperationError, operationHasUnconfirmedExit, operationProcessOptions, reportOperationProgress } from "./operation-context.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";

export function repackStats() {
	return { databases: 0, loose: 0, packs: 0, looseBytes: 0, packedBytes: 0, rawBytes: 0, deltas: 0,
		large: 0, candidates: 0, batches: 0, pairs: 0,
		saved: 0, skipped: 0, shared: 0, lowGain: 0, limited: 0 };
}
export type RepackStats = ReturnType<typeof repackStats>;

export function validateMemory(memory: number) {
	if (!Number.isSafeInteger(memory) || memory < 128 || memory > 4096) throw new Error("内存预算应为 128～4096 MiB");
	return memory;
}

// 独立的空裸库只借用对象目录。既不信任源库 config（含 include、替换引用），也不读调用窗口的仓库。
async function isolatedGit(scratch: string, memory: number): Promise<RunGit> {
	await mkdir(join(scratch, "refs"));
	await mkdir(join(scratch, "objects"));
	await writeFile(join(scratch, "HEAD"), "ref: refs/heads/empty\n", { flag: "wx" });
	const runner = new GitRunner();
	const clean = Object.fromEntries(Object.keys(process.env).filter((key) => /^GIT_/i.test(key)).map((k) => [k, undefined]));
	const opts = [
		"core.packedGitWindowSize=8m", "core.packedGitLimit=32m", "core.deltaBaseCacheLimit=8m",
		"core.bigFileThreshold=32m", "pack.threads=1", "pack.deltaCacheSize=8m", "pack.writeReverseIndex=false",
		"pack.windowMemory=" + Math.min(Math.floor(memory / 8), 64) + "m",
	].flatMap((v) => ["-c", v]);
	return async (objects, args, stdin) => {
		checkOperation();
		const result = await runner.run([...opts, "--no-replace-objects", ...args], {
			env: { ...clean, GIT_DIR: scratch, GIT_OBJECT_DIRECTORY: objects, GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_OPTIONAL_LOCKS: "0",
				GIT_TERMINAL_PROMPT: "0", GIT_ATTR_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1" },
			cwd: scratch, stdin, ...operationProcessOptions(3_600_000), stdoutLimit: Math.min(32, memory / 32) * MiB,
		});
		if (result.killed) throw new OperationError(result.timedOut ? "operation_timeout" : "operation_cancelled", "Git 重打包已停止");
		if (result.stderr.trim()) throw new Error("Git 对象读取有警告，保留原始对象");
		return result.stdout;
	};
}

interface Batch { sources: Source[]; large: boolean; reserve: number }

function batches(sources: Source[], info: Map<string, ObjectInfo>, memory: number, native: boolean, stats: RepackStats) {
	const plans: Batch[] = [];
	const large = new Map<string, Source[]>();
	const threshold = Math.min(LARGE_BLOB, memory * MiB / 16);
	const maximum = Math.min(2 ** 30, memory * MiB);
	let pending: Source[] = [], size = 0, count = 0;
	function flush() {
		if (pending.length && (pending.length > 1 || pending[0]!.kind === "pack")) {
			plans.push({ sources: pending, large: false, reserve: size + 16 * MiB });
		}
		pending = []; size = 0; count = 0;
	}
	const groupKey = (s: Source) => s.ids.length === 1 ? info.get(s.ids[0]!)?.path ?? "" : "";
	// 同一路径的历史版本尽量落在同一批。多对象旧包保持整包处理。
	sources.sort((a, b) => groupKey(a).localeCompare(groupKey(b)));
	for (const source of sources) {
		const objects = source.ids.map((id) => info.get(id)!);
		if (objects.some((v) => v.size >= threshold)) {
			const object = objects[0]!;
			if (native && objects.length === 1 && object.type === "blob" && object.path &&
				object.size >= LARGE_BLOB && object.size < 2 ** 32) {
				const group = large.get(object.path) ?? [];
				group.push(source);
				large.set(object.path, group);
			} else stats.limited++;
			continue;
		}
		const raw = objects.reduce((n, o) => n + o.size + 128, 0);
		if (raw > maximum || objects.length > 50000) { stats.limited++; continue; }
		if (size + raw > maximum || count + objects.length > 50000 || pending.length >= 16384) flush();
		size += raw;
		count += objects.length;
		pending.push(source);
	}
	flush();
	for (const group of large.values()) {
		const length = (s: Source) => info.get(s.ids[0]!)!.size;
		group.sort((a, b) => length(a) - length(b));
		for (let i = 0; i + 1 < group.length; i++) {
			const a = group[i]!, b = group[i + 1]!;
			if (a.ids[0] === b.ids[0] || length(b) > length(a) * 1.25) continue;
			plans.push({ sources: [a, b], large: true, reserve: 4 * length(b) + 32 * MiB });
			i++;
		}
	}
	return plans;
}

function verifier(git: RunGit, empty: string, helper: string | undefined, memory: number): VerifyPack {
	return async (base, hash, large) => {
		await checkDirectory(dirname(base));
		await regularFile(base + ".pack");
		const { ids } = await packIndex(base, hash, Math.min(300000, memory * 320));
		if (large) {
			if (!helper) throw new SkipRepack("没有流式验包助手");
			await verifyDelta(helper, base, hash, dirname(empty));
		} else {
			// 禁止借原库补全薄包；Git 重建并校验索引、CRC、对象 ID 及包摘要。
			await git(empty, ["index-pack", "--threads=1", "--verify", base + ".pack"]);
		}
		return new Set(ids);
	};
}

async function runBatch(batch: Batch, objects: string, work: string, git: RunGit, verify: VerifyPack,
	helper: string | undefined, execute: boolean, memory: number, stats: RepackStats, info: Map<string, ObjectInfo>) {
	const before = batch.sources.reduce((n, v) => n + v.bytes, 0);
	if (!useful(before, 0)) { stats.lowGain++; return; }
	stats.candidates++;
	const stage = execute ? transactionPath(objects) : join(work, "preview");
	const space = await statfs(dirname(stage), { bigint: true });
	if (space.bavail * space.bsize < BigInt(batch.reserve + 64 * MiB)) { stats.limited++; return; }
	if (execute && batch.large) {
		const scratch = await statfs(work, { bigint: true });
		if (scratch.bavail * scratch.bsize < BigInt(batch.reserve / 4 + 64 * MiB)) { stats.limited++; return; }
	}
	const ids = new Set(batch.sources.flatMap((s) => s.ids));
	reportOperationProgress(batch.large ? "流式压缩大文件" : "单线程重组 Git 对象");
	await createStage(stage);
	try {
		const hash = batch.large
			? await buildDelta(helper!, stage, objects, batch.sources, memory)
			: (await git(objects, ["pack-objects", "-q", "--threads=1", "--window=6", "--depth=6", "--delta-base-offset",
				"--no-reuse-delta", "--no-reuse-object", join(stage, "pack")],
				[...ids].map((id) => id + " " + (info.get(id)!.path ?? "")).join("\n") + "\n")).trim();
		if (!OID.test(hash)) throw new Error("Git 重打包结果无效");
		const base = join(stage, "pack-" + hash);
		const after = Number((await regularFile(base + ".pack")).size + (await regularFile(base + ".idx")).size);
		if (!useful(before, after) || batch.sources.some((s) => s.kind === "pack" && hash === s.hash)) { stats.lowGain++; return; }
		reportOperationProgress("隔离校验 Git 包");
		const verified = await verify(base, hash, batch.large);
		if (verified.size !== ids.size || ![...ids].every((id) => verified.has(id))) throw new Error("新旧对象集合不同");
		if (execute) await publishPack(objects, hash, batch.large, batch.sources, verify);
		stats.saved += before - after;
		stats.batches++;
		if (batch.large) stats.pairs++;
	} finally { await discardStage(stage); }
}

/** 调用方持有工作区和快照库的排他锁。usage 只做清点，不创建发布事务。 */
export async function repackGit(objects: string, trees: Set<string>, action: "usage" | "preview" | "collect" | "resume",
	memory: number, stats: RepackStats, checkTree?: CheckTree) {
	validateMemory(memory);
	await checkDirectory(objects);
	const root = dirname(objects);
	const names = await directoryNames(root);
	if (names.includes("commondir") || names.includes("gitdir") || names.includes("shallow")) throw new Error("Git 库不是独立裸库");
	const pending = names.includes(basename(transactionPath(objects)));
	if (action === "resume" && !pending) return;
	const work = await mkdtemp(join(await realpath(tmpdir()), "pi-undo-repack-"));
	try {
		const git = await isolatedGit(work, memory);
		const helper = await gitHelper(work);
		const verify = verifier(git, join(work, "objects"), helper, memory);
		await checkDirectory(join(objects, "pack"));
		if (action === "collect" || action === "resume") await recoverRepack(objects, verify);
		else if (pending) throw new SkipRepack("上次维护尚未收尾");
		if (action === "resume") return;
		reportOperationProgress("核对私有 Git 对象与历史根树");
		const { sources, info } = await inventory(objects, trees, git, memory, checkTree);
		stats.databases++;
		for (const source of sources) {
			if (source.kind === "pack") { stats.packs++; stats.packedBytes += source.bytes; }
			else { stats.loose++; stats.looseBytes += source.bytes; }
		}
		for (const o of info.values()) {
			stats.rawBytes += o.size;
			if (o.delta) stats.deltas++;
			if (o.size >= LARGE_BLOB) stats.large++;
		}
		const eligible = await unshared(helper, objects, sources);
		stats.shared += sources.length - eligible.length;
		const plans = batches(eligible, info, memory, !!helper, stats);
		for (const batch of plans) {
			checkOperation();
			if (action === "usage") {
				if (useful(batch.sources.reduce((n, s) => n + s.bytes, 0), 0)) stats.candidates++;
				continue;
			}
			await runBatch(batch, objects, work, git, verify, helper, action === "collect", memory, stats, info);
		}
	} catch (error) {
		if (!(error instanceof SkipRepack)) throw error;
		stats.skipped++;
	} finally {
		if (!operationHasUnconfirmedExit()) await rm(work, { recursive: true, force: true });
	}
}
