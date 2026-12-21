import { mkdir, mkdtemp, realpath, rm, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { inventory, LARGE_BLOB, MiB, OID, packBase, packIndex, SkipRepack, useful,
	type CheckTree, type ObjectInfo, type RunGit, type Source } from "./git-object-analysis.ts";
import { createStage, discardStage, publishPack, recoverRepack, transactionPath, type VerifyPack } from "./git-repack-transaction.ts";
import { GitRunner } from "./git-runner.ts";
import { buildDelta, gitHelper, MAX_VERSIONS, streamLayout, supportsMany, unshared, verifyDelta } from "./native-git-delta.ts";
import { checkOperation, OperationError, operationHasUnconfirmedExit, operationProcessOptions, reportOperationProgress } from "./operation-context.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";

export function repackStats() {
	return { databases: 0, loose: 0, packs: 0, looseBytes: 0, packedBytes: 0, rawBytes: 0, deltas: 0,
		large: 0, candidates: 0, batches: 0, pairs: 0, precompressed: 0,
		saved: 0, skipped: 0, shared: 0, sharedBytes: 0, tooSmall: 0, lowGain: 0, limited: 0,
		noHelper: 0, noPath: 0, unmatched: 0, retained: 0, packClones: 0, cloneBytes: 0, mixed: 0, overBudget: 0, noSpace: 0 };
}
export type RepackStats = ReturnType<typeof repackStats>;

export function addRepackStats(total: RepackStats, part: RepackStats) {
	for (const key of Object.keys(total) as (keyof RepackStats)[]) total[key] += part[key];
}

export type RootReport = (root: string, stats: RepackStats, reason?: string) => void;

export function validateMemory(memory: number) {
	if (!Number.isSafeInteger(memory) || memory < 128 || memory > 4096) throw new Error("内存预算应为 128～4096 MiB");
	return memory;
}

// 独立的空裸库只借用对象目录。既不信任源库 config（含 include、替换引用），也不读调用窗口的仓库。
export async function isolatedGit(scratch: string, memory: number) {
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
	const run = async (objects: string, args: string[], stdin?: string | Uint8Array) => {
		checkOperation();
		const result = await runner.run([...opts, "--no-replace-objects", ...args], {
			env: { ...clean, GIT_DIR: scratch, GIT_OBJECT_DIRECTORY: objects, GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_OPTIONAL_LOCKS: "0",
				GIT_TERMINAL_PROMPT: "0", GIT_ATTR_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1" },
			cwd: scratch, stdin, ...operationProcessOptions(3_600_000), stdoutLimit: Math.min(32, memory / 32) * MiB,
		});
		if (result.killed) throw new OperationError(result.timedOut ? "operation_timeout" : "operation_cancelled", "Git 重打包已停止");
		if (result.stderr.trim()) throw new Error("Git 对象读取有警告，保留原始对象");
		return result;
	};
	const git: RunGit = async (...args) => (await run(...args)).stdout;
	return Object.assign(git, {
		readBlob: async (objects: string, id: string) => (await run(objects, ["cat-file", "blob", id])).stdoutBytes,
		writeBlob: async (objects: string, bytes: Uint8Array) => (await run(objects, ["hash-object", "-w", "--stdin"], bytes)).stdout.trim(),
	});
}

interface Batch { sources: Source[]; large: boolean; reserve: number; mixed?: boolean }

// 混合包不能拆开回收。只在单个对象和整批都适合 Git 的内存窗口时放宽阈值，并限制为单层差量。
function mixedBatches(sources: Source[], info: Map<string, ObjectInfo>, memory: number, plans: Batch[]) {
	const limit = Math.min(64, memory / 8) * MiB;
	const budget = Math.min(512, memory / 2) * MiB;
	const groups = new Map<string, Source[]>();
	const used = new Set<Source>();
	for (const source of sources) {
		if (source.ids.length < 2 || source.ids.length > 50000) continue;
		const objects = source.ids.map((id) => info.get(id)!);
		const large = objects.find((v) => v.size >= LARGE_BLOB);
		if (!large || objects.some((v) => v.size >= limit) ||
			objects.reduce((n, o) => n + o.size + 128, 0) > budget) continue;
		const key = large.path ?? "";
		const group = groups.get(key) ?? [];
		group.push(source);
		groups.set(key, group);
		used.add(source);
	}
	for (const source of sources) {
		if (source.ids.length !== 1) continue;
		const object = info.get(source.ids[0]!)!;
		const group = object.path && groups.get(object.path);
		if (group && object.size >= LARGE_BLOB && object.size < limit) {
			group.push(source);
			used.add(source);
		}
	}
	for (const group of groups.values()) {
		let pending: Source[] = [], size = 0, count = 0;
		const flush = () => {
			if (pending.some((s) => s.ids.length > 1)) {
				plans.push({ sources: pending, large: false, mixed: true, reserve: size + 16 * MiB });
			} else for (const s of pending) used.delete(s);
			pending = []; size = 0; count = 0;
		};
		for (const source of group) {
			const raw = source.ids.reduce((n, id) => n + info.get(id)!.size + 128, 0);
			if (size + raw > budget || count + source.ids.length > 50000) flush();
			pending.push(source);
			size += raw;
			count += source.ids.length;
		}
		flush();
	}
	return used;
}

async function batches(directory: string, sources: Source[], info: Map<string, ObjectInfo>, memory: number,
	native: boolean, many: boolean, stats: RepackStats) {
	const plans: Batch[] = [];
	// 旧星形包可和后续单版本、其他星形包共用基础对象，不能拆出单个条目回收。
	const stars = new Set<Source>();
	if (many) for (const s of sources) {
		if (s.ids.length < 2 || s.ids.length > MAX_VERSIONS) continue;
		const key = info.get(s.ids[0]!)!.path;
		if (!key || !s.ids.every((id) => {
			const v = info.get(id)!;
			return v.path === key && v.type === "blob" && v.size >= LARGE_BLOB && v.size < 2 ** 32;
		})) continue;
		if (await streamLayout(packBase(directory, s.hash) + ".pack", s.offsets)) stars.add(s);
	}
	const mixed = mixedBatches(sources.filter((s) => !stars.has(s)), info, memory, plans);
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
		if (mixed.has(source)) continue;
		const objects = source.ids.map((id) => info.get(id)!);
		if (objects.some((v) => v.size >= threshold)) {
			const object = objects[0]!;
			if (native && (objects.length === 1 || stars.has(source)) && object.type === "blob" && object.path &&
				object.size >= LARGE_BLOB && object.size < 2 ** 32) {
				const group = large.get(object.path) ?? [];
				group.push(source);
				large.set(object.path, group);
			} else {
				if (objects.length > 1) stats.mixed++;
				else if (object.type !== "blob" || object.size < LARGE_BLOB || object.size >= 2 ** 32) stats.overBudget++;
				else if (!object.path) stats.noPath++;
				else stats.noHelper++;
				stats.limited++;
			}
			continue;
		}
		const raw = objects.reduce((n, o) => n + o.size + 128, 0);
		if (raw > maximum || objects.length > 50000) { stats.limited++; stats.overBudget++; continue; }
		if (size + raw > maximum || count + objects.length > 50000 || pending.length >= 16384) flush();
		size += raw;
		count += objects.length;
		pending.push(source);
	}
	flush();
	for (const group of large.values()) {
		// 索引按 ID 排序。已有差量包的完整基础版本位于偏移 12，不一定是首个 ID。
		const length = (s: Source) => {
			const base = s.ids.length === 1 ? 0 : s.offsets.indexOf(12);
			return info.get(s.ids[base]!)!.size;
		};
		group.sort((a, b) => length(a) - length(b));
		let batch: Source[] = [];
		const ids = new Set<string>();
		const flushLarge = () => {
			if (batch.length > 1) {
				const sizes = [...ids].map((id) => info.get(id)!.size);
				// 最坏情况下旧版本要解码到匿名文件，另需完整新包和一个差量缓冲。
				const decoded = batch.filter((s) => s.ids.length > 1).reduce((n, s) =>
					n + s.ids.reduce((sum, id) => sum + info.get(id)!.size, 0), 0);
				const reserve = decoded + sizes.reduce((n, size) => n + size, 0) + 2 * Math.max(...sizes) + 32 * MiB;
				plans.push({ sources: batch, large: true, reserve });
			} else if (batch[0] && stars.has(batch[0])) stats.retained++;
			else if (batch.length) stats.unmatched++;
			batch = [];
			ids.clear();
		};
		for (const s of group) {
			if (batch.length && (ids.size + s.ids.length > (many ? MAX_VERSIONS : 2) ||
				length(s) > length(batch[0]!) * 1.25 || s.ids.some((id) => ids.has(id)))) flushLarge();
			batch.push(s);
			for (const id of s.ids) ids.add(id);
		}
		flushLarge();
	}
	return plans;
}

export function verifier(git: RunGit, empty: string, helper: string | undefined, memory: number): VerifyPack {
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
	if (!useful(before, 0)) { stats.tooSmall++; return; }
	stats.candidates++;
	const stage = execute ? transactionPath(objects) : join(work, "preview");
	const space = await statfs(dirname(stage), { bigint: true });
	if (space.bavail * space.bsize < BigInt(batch.reserve + 64 * MiB)) { stats.limited++; stats.noSpace++; return; }
	if (execute && batch.large) {
		const scratch = await statfs(work, { bigint: true });
		if (scratch.bavail * scratch.bsize < BigInt(Math.ceil(batch.reserve / 4) + 64 * MiB)) { stats.limited++; stats.noSpace++; return; }
	}
	const ids = new Set(batch.sources.flatMap((s) => s.ids));
	reportOperationProgress(batch.large ? "流式压缩大文件" : "单线程重组 Git 对象");
	await createStage(stage);
	try {
		const hash = batch.large
			? await buildDelta(helper!, stage, objects, batch.sources, memory)
			: (await git(objects, [
				...(batch.mixed ? ["-c", "core.bigFileThreshold=" + Math.min(64 * MiB, memory * MiB / 8),
					"-c", "pack.windowMemory=" + Math.min(128 * MiB, memory * MiB / 4)] : []),
				"pack-objects", "-q", "--threads=1", "--window=6", batch.mixed ? "--depth=1" : "--depth=6", "--delta-base-offset",
				"--no-reuse-delta", "--no-reuse-object", join(stage, "pack")],
				[...ids].map((id) => id + " " + (info.get(id)!.path ?? "")).join("\n") + "\n")).trim();
		if (!OID.test(hash)) throw new Error("Git 重打包结果无效");
		const base = join(stage, "pack-" + hash);
		const after = Number((await regularFile(base + ".pack")).size + (await regularFile(base + ".idx")).size);
		if (!useful(before, after) || batch.sources.some((s) => s.kind === "pack" && hash === s.hash)) { stats.lowGain++; return; }
		reportOperationProgress("隔离校验 Git 包");
		const verified = await verify(base, hash, batch.large);
		if (verified.size !== ids.size || ![...ids].every((id) => verified.has(id))) throw new Error("新旧对象集合不同");
		if (execute) {
			// 压缩可能耗时数分钟，其间其他库仍可能从本库取得写时复制副本。
			const eligible = await unshared(helper, objects, batch.sources);
			if (eligible.length !== batch.sources.length) {
				stats.shared += batch.sources.length - eligible.length;
				stats.sharedBytes += before - eligible.reduce((n, s) => n + s.bytes, 0);
				return;
			}
			await publishPack(objects, hash, batch.large, batch.sources, verify);
		}
		stats.saved += before - after;
		stats.batches++;
		if (batch.large) stats.pairs += ids.size - 1;
	} finally { await discardStage(stage); }
}

/** 调用方持有工作区和快照库的排他锁。usage 只做清点，不创建发布事务。 */
export async function repackGit(objects: string, trees: Set<string>, action: "usage" | "preview" | "collect" | "resume",
	memory: number, stats: RepackStats, checkTree?: CheckTree, retainedPacks?: Map<string, number>,
	inspect?: (sources: Source[], info: Map<string, ObjectInfo>, helper?: string) => Promise<void>) {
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
		const { sources, info, shared, sharedBytes } = await inventory(objects, trees, git, memory, checkTree);
		stats.databases++;
		stats.loose += shared;
		stats.looseBytes += sharedBytes;
		stats.shared += shared;
		stats.sharedBytes += sharedBytes;
		for (const source of sources) {
			if (source.kind === "pack") { stats.packs++; stats.packedBytes += source.bytes; }
			else { stats.loose++; stats.looseBytes += source.bytes; }
		}
		for (const o of info.values()) {
			stats.rawBytes += o.size;
			if (o.delta) stats.deltas++;
			if (o.size >= LARGE_BLOB) stats.large++;
		}
		// 物理优化只在此处登记独立的候选，跨库分组后再单独取锁发布。
		if (inspect) {
			await inspect(sources, info, helper);
			return;
		}
		// 只把本次不会被重打包替换的旧包纳入跨库共享。预演也排除将被替换的旧包。
		if (retainedPacks) for (const s of sources) {
			if (s.kind === "pack" && s.bytes >= 16384) retainedPacks.set(s.hash, s.ids.length);
		}
		// 以物理来源为最小替换单位。不拆开含已压缩资源的包，也不为压缩格式反复构建差量。
		const compressible = sources.filter(s => !s.ids.some(id => info.get(id)?.precompressed));
		stats.precompressed += sources.length - compressible.length;
		const eligible = await unshared(helper, objects, compressible);
		if (!helper && !eligible.length) {
			stats.noHelper += compressible.length;
			stats.limited += compressible.length;
		} else {
			stats.shared += compressible.length - eligible.length;
			stats.sharedBytes += compressible.reduce((n, s) => n + s.bytes, 0) - eligible.reduce((n, s) => n + s.bytes, 0);
		}
		const many = !!helper && stats.large >= 2 && await supportsMany(helper, work);
		const plans = await batches(objects, eligible, info, memory, !!helper, many, stats);
		for (const batch of plans) {
			checkOperation();
			if (action === "usage") {
				if (useful(batch.sources.reduce((n, s) => n + s.bytes, 0), 0)) stats.candidates++;
				else stats.tooSmall++;
				continue;
			}
			const done = stats.batches;
			await runBatch(batch, objects, work, git, verify, helper, action === "collect", memory, stats, info);
			if (retainedPacks && stats.batches > done) {
				for (const s of batch.sources) if (s.kind === "pack") retainedPacks.delete(s.hash);
			}
		}
	} catch (error) {
		if (!(error instanceof SkipRepack)) throw error;
		stats.skipped++;
		return error.message;
	} finally {
		if (!operationHasUnconfirmedExit()) await rm(work, { recursive: true, force: true });
	}
}
