import { lstat, mkdtemp, realpath, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fsyncFile } from "./atomic-fs.ts";
import { loosePath, MiB, OID, packBase, stamp, type ObjectInfo, type RunGit, type Source } from "./git-object-analysis.ts";
import { isolatedGit, verifier } from "./git-repack.ts";
import { createStage, discardStage, publishPack, repackPending, transactionPath, type VerifyPack } from "./git-repack-transaction.ts";
import { privateFiles } from "./native-git-delta.ts";
import { checkOperation, operationHasUnconfirmedExit, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { onApfs } from "./platform-fs.ts";
import type { SlimPool } from "./slim-pool.ts";
import { bytes, checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLock } from "./workspace-lock.ts";

const SMALL = 16 * 1024;
const MIN_GROUP = 8;
interface Database {
	workspace: string;
	stores: string;
	objects: string;
	helper: string;
	label: string;
}
interface Entry { id: string; raw: number; members: number[] }
interface Member extends Database {
	packDirectory: string;
	stamps: Map<string, string>;
	groups: Entry[][];
	rest: Entry[];
}

type Ready = (root: string) => Promise<boolean>;

async function packDirectoryStamp(objects: string) {
	const dir = join(objects, "pack");
	await checkDirectory(dir);
	const s = await lstat(dir, { bigint: true });
	return [s.dev, s.ino, s.ctimeNs].join(":");
}

/** 不保留每库的对象元数据、路径或清单。相同成员集只做一次排序和分批。 */
export class PhysicalPacks {
	private readonly members: Member[] = [];
	private readonly entries = new Map<string, Entry>();
	private readonly preview = new Set<string>();
	private remaining: number;
	private readonly stats = { objects: 0, packs: 0, before: 0, after: 0, input: 0, output: 0, matching: 0, matches: 0, changed: 0,
		shared: 0, limited: 0, compressed: 0, lowGain: 0, noSpace: 0, skipped: 0, failed: 0 };

	constructor(private readonly memory: number, private readonly pool: SlimPool) {
		this.remaining = Math.min(1_000_000, memory * 768);
	}

	async track(db: Database, sources: Source[], info: Map<string, ObjectInfo>) {
		const packed = new Set<string>();
		for (const s of sources) if (s.kind === "pack") for (const id of s.ids) packed.add(id);
		const candidates: Source[] = [];
		for (const s of sources) {
			if (s.kind !== "loose" || s.bytes >= SMALL || packed.has(s.hash)) continue;
			const object = info.get(s.hash)!;
			if (object.precompressed) { this.stats.compressed++; continue; }
			if (object.size >= Math.min(8, this.memory / 32) * MiB || candidates.length >= this.remaining) {
				this.stats.limited++;
				continue;
			}
			candidates.push(s);
		}
		if (!candidates.length) return;
		reportOperationProgress("核对小对象独占分配量");
		const stamps = new Map<string, string>();
		for (let i = 0; i < candidates.length; i += 512) {
			const batch = candidates.slice(i, i + 512);
			const flags = await privateFiles(db.helper, db.objects, batch.map(s => loosePath(".", s.hash)));
			for (const [j, s] of batch.entries()) {
				if (flags[j] === "1") stamps.set(s.hash, s.stamps[0]!);
				else this.stats.shared++;
			}
		}
		if (!stamps.size) return;
		this.remaining -= stamps.size;
		const index = this.members.length;
		this.members.push({ ...db, packDirectory: await packDirectoryStamp(db.objects), stamps, groups: [], rest: [] });
		for (const id of stamps.keys()) {
			const entry = this.entries.get(id) ?? { id, raw: info.get(id)!.size, members: [] };
			entry.members.push(index);
			this.entries.set(id, entry);
		}
	}

	private plan() {
		const common = new Map<string, Entry[]>();
		for (const entry of this.entries.values()) {
			if (entry.members.length === 1) this.members[entry.members[0]!]!.rest.push(entry);
			else {
				const key = entry.members.join(",");
				const group = common.get(key) ?? [];
				group.push(entry);
				common.set(key, group);
			}
		}
		this.entries.clear();
		const split = (group: Entry[], owners: number[], residual: boolean) => {
			group.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
			let batch: Entry[] = [], raw = 0;
			const flush = () => {
				for (const i of owners) {
					const member = this.members[i]!;
					if (batch.length >= MIN_GROUP) member.groups.push(batch);
					else if (!residual) member.rest.push(...batch);
					else this.stats.limited += batch.length;
				}
				batch = [];
				raw = 0;
			};
			for (const entry of group) {
				if (batch.length === 8192 || raw + entry.raw + 128 > Math.min(64, this.memory / 4) * MiB) flush();
				batch.push(entry);
				raw += entry.raw + 128;
			}
			flush();
		};
		for (const group of common.values()) split(group, group[0]!.members, false);
		for (const [i, member] of this.members.entries()) {
			split(member.rest, [i], true);
			member.rest = [];
		}
	}

	async finish(execute: boolean, ready: Ready, details?: string[]) {
		this.plan();
		const stats = this.stats;
		const lock = new WorkspaceLock();
		for (const [index, member] of this.members.entries()) {
			checkOperation();
			if (!member.groups.length) { member.stamps.clear(); continue; }
			reportOperationProgress("整理小对象根库 " + (index + 1) + "/" + this.members.length);
			const { workspace, stores, objects, helper, label } = member;
			const initial = { ...stats };
			const deadlineMs = Date.now() + COMMAND_LOCK_WAIT_MS;
			try {
				await lock.withLock(workspace, () => lock.withLock("snapshot-store:" + stores, async () => {
					await checkDirectory(objects);
					if (!await ready(dirname(stores)) || await repackPending(objects) || await this.pool.helper(stores) !== helper) {
						stats.skipped++;
						return;
					}
					// 规划和发布之间释放过锁。再次拒绝外部引用，并在每批读取前核对分片和文件身份。
					const files = await directoryNames(dirname(objects));
					if (files.some(n => ["commondir", "gitdir", "shallow"].includes(n)) ||
						(await directoryNames(objects)).includes("info") && (await directoryNames(join(objects, "info"))).length) {
						throw new Error("对象库已变化");
					}
					if (await packDirectoryStamp(objects) !== member.packDirectory) { stats.skipped++; return; }
					const work = await mkdtemp(join(await realpath(tmpdir()), "pi-undo-physical-"));
					try {
						if (!await onApfs(objects) || (!execute && (await lstat(objects)).dev !== (await lstat(work)).dev)) {
							stats.skipped++;
							return;
						}
						const git = await isolatedGit(work, this.memory);
						const verify = verifier(git, join(work, "objects"), helper, this.memory);
						for (const group of member.groups) {
							checkOperation();
							await this.pack(member, group, git, verify, execute, work, ready);
						}
					} finally {
						if (!operationHasUnconfirmedExit()) await rm(work, { recursive: true, force: true });
					}
				}, { deadlineMs, label: "快照存储锁" }), { deadlineMs, label: "工作区事务锁" }, true);
			} catch (error) {
				rethrowOperationFailure(error);
				stats.failed++;
			} finally {
				member.stamps.clear();
				member.groups = [];
			}
			if (details) details.push(label + "：小对象 " + (stats.objects - initial.objects) + " 个，" + (stats.packs - initial.packs) +
				" 包，分配量 " + bytes(stats.before - initial.before) + " → " + bytes(stats.after - initial.after) +
				(stats.failed > initial.failed ? "，核验或处理失败" : stats.skipped > initial.skipped ? "，状态变化已跳过" : ""));
		}
		this.members.length = 0;
		return [
			(execute ? "已打包 " : "预计可打包 ") + stats.objects + " 个小对象，" + stats.packs + " 包（含索引）",
			"打包部分逻辑大小 " + bytes(stats.input) + " → " + bytes(stats.output),
			"打包部分分配量 " + bytes(stats.before) + " → " + bytes(stats.after) + (execute ? "，减少 " : "，预计减少 ") + bytes(stats.before - stats.after),
			stats.matches && "另有 " + stats.matches + " 个同摘要新包分配量 " + bytes(stats.matching) + "，执行时逐字节核验后才计入共享",
			stats.shared && "保留共享或无法确认独占的小对象 " + stats.shared + " 个",
			stats.changed && "打包期间独占状态变化，保留 " + stats.changed + " 批",
			stats.compressed && "跳过已压缩格式 " + stats.compressed + " 个",
			stats.limited && "不足成组或超预算 " + stats.limited + " 个",
			stats.lowGain && "收益不足 " + stats.lowGain + " 批",
			stats.noSpace && "磁盘不足 " + stats.noSpace + " 批",
			stats.skipped && "状态变化或不支持 " + stats.skipped + " 个根库",
			stats.failed && "核验或处理失败 " + stats.failed + " 个根库，可重跑",
		].filter(Boolean).join(" · ");
	}

	private async pack(db: Member, group: Entry[], git: RunGit, verify: VerifyPack, execute: boolean, work: string, ready: Ready) {
		const { objects, helper, stores, workspace } = db;
		const stage = execute ? transactionPath(objects) : join(work, "preview");
		const space = await statfs(dirname(stage), { bigint: true });
		const reserve = group.reduce((n, entry) => n + entry.raw + 256, 64 * MiB);
		if (space.bavail * space.bsize < BigInt(reserve)) { this.stats.noSpace++; return; }
		const ids = group.map(e => e.id);
		const sources: Source[] = [];
		let before = 0, input = 0;
		let previous = "";
		for (const hash of ids) {
			checkOperation();
			const path = loosePath(objects, hash);
			if (previous !== dirname(path)) {
				previous = dirname(path);
				await checkDirectory(previous);
			}
			const stat = await regularFile(path);
			const expected = db.stamps.get(hash)!;
			if (stamp(stat) !== expected) throw new Error("小对象已变化");
			before += Number(stat.blocks * 512n);
			input += Number(stat.size);
			sources.push({ kind: "loose", hash, ids: [hash], bytes: Number(stat.size), stamps: [expected], offsets: [] });
		}
		await createStage(stage);
		try {
			// 不输入路径或其他库的对象。固定排序、单线程和无差量保证相同集合可生成相同的独立包。
			const hash = (await git(objects, ["pack-objects", "-q", "--threads=1", "--window=0", "--no-reuse-object",
				"--no-reuse-delta", join(stage, "pack")], ids.join("\n") + "\n")).trim();
			if (!OID.test(hash)) throw new Error("小对象包名无效");
			const base = join(stage, "pack-" + hash);
			for (const ext of [".pack", ".idx"]) await fsyncFile(base + ext);
			const pack = await regularFile(base + ".pack"), idx = await regularFile(base + ".idx");
			const after = Number((pack.blocks + idx.blocks) * 512n);
			const output = Number(pack.size + idx.size);
			if (after < output || before - after < SMALL) { this.stats.lowGain++; return; }
			const covered = await verify(base, hash, false);
			if (covered.size !== ids.length || ids.some(id => !covered.has(id))) throw new Error("新旧小对象集合不同");
			if (execute && !await ready(dirname(stores))) throw new Error("快照库已在使用");
			// 试打包期间可能出现新的克隆对端，不以最初的独占标志决定发布。
			for (let i = 0; i < ids.length; i += 512) {
				const flags = await privateFiles(helper, objects, ids.slice(i, i + 512).map(id => loosePath(".", id)));
				if (flags.includes("0")) { this.stats.changed++; return; }
			}
			if (execute) {
				await publishPack(objects, hash, false, sources, verify);
				const live = packBase(objects, hash);
				const stamps = [stamp(await regularFile(live + ".idx")), stamp(await regularFile(live + ".pack"))];
				this.pool.track(workspace, stores, objects, [{ kind: "pack", hash, bytes: output, ids, stamps }], []);
			} else if (this.preview.has(hash)) {
				this.stats.matches++;
				this.stats.matching += Number(pack.blocks * 512n);
			} else this.preview.add(hash);
			this.stats.objects += ids.length;
			this.stats.packs++;
			this.stats.before += before;
			this.stats.after += after;
			this.stats.input += input;
			this.stats.output += output;
		} finally { await discardStage(stage); }
	}
}
