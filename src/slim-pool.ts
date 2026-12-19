import { dirname, join } from "node:path";

import { checkPack, loosePath, packBase, stamp, type Source } from "./git-object-analysis.ts";
import { repackPending } from "./git-repack-transaction.ts";
import { privateFiles } from "./native-git-delta.ts";
import { NativeObjectDedup } from "./native-object-dedup.ts";
import { checkOperation, rethrowOperationFailure } from "./operation-context.ts";
import { bytes, checkDirectory, regularFile } from "./storage-maintenance.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLock } from "./workspace-lock.ts";

type PoolSource = Pick<Source, "kind" | "hash" | "stamps" | "bytes" | "ids">;

interface Candidate {
	kind: Source["kind"];
	hash: string;
	file: string;
	stamp: string;
	count: number;
}

interface Member {
	workspace: string;
	stores: string;
	objects: string;
	matches: Map<string, Candidate>;
}

/** 池只在本次命令中存活。Git 始终有自己的对象；APFS 负责共享块的生存期，不需要跨库引用计数。 */
export class SlimPool {
	private readonly native: NativeObjectDedup;
	private readonly first = new Map<string, { member: Member; candidate: Candidate }>();
	private readonly members = new Set<Member>();
	private remaining: number;
	private limited = false;

	constructor(sessions: string, memory: number, private readonly physical = false) {
		this.native = new NativeObjectDedup(sessions, undefined, physical);
		this.remaining = Math.min(131072, memory * 128);
	}

	helper(stores: string) { return this.native.poolHelper(stores); }

	track(workspace: string, stores: string, objects: string, sources: PoolSource[], remove: PoolSource[]) {
		if (process.platform !== "darwin" || process.env.PI_UNDO_DISABLE_NATIVE === "1") return;
		const excluded = new Set(remove);
		const member: Member = { workspace, stores, objects, matches: new Map() };
		for (const s of sources) {
			if ((s.bytes < 16384 && !(this.physical && s.kind === "pack")) || excluded.has(s)) continue;
			if (!this.remaining) { this.limited = true; break; }
			this.remaining--;
			// 不在全局表中保留包的对象数组，只保留数据文件身份。索引不参与替换。
			const file = s.kind === "loose" ? loosePath(".", s.hash) : packBase(".", s.hash) + ".pack";
			const candidate = { kind: s.kind, hash: s.hash, file, stamp: s.stamps[s.kind === "pack" ? 1 : 0]!, count: s.ids.length };
			const peer = this.first.get(file);
			if (!peer) { this.first.set(file, { member, candidate }); continue; }
			peer.member.matches.set(file, peer.candidate);
			member.matches.set(file, candidate);
			this.members.add(peer.member);
			this.members.add(member);
		}
	}

	async share(execute: boolean, ready: (root: string) => Promise<boolean>) {
		if (!this.members.size && !this.limited && !this.physical) return;
		this.first.clear();
		const lock = new WorkspaceLock(), sources = new Map<string, Member>();
		const targets = new Map<Member, Candidate[]>();
		let loose = 0, packs = 0, size = 0, allocated = 0, skipped = 0;
		// 先选已共享的来源，才不会因扫描顺序错误地漏掉唯一独占副本。
		// 标志只用于安排候选，助手在替换前仍须核对目标独占、目录绑定和实际字节。
		for (const member of this.members) {
			checkOperation();
			const { stores, objects, matches } = member;
			try {
				await checkDirectory(objects);
				const helper = await this.native.poolHelper(stores);
				if (!helper || await repackPending(objects) || !await ready(dirname(stores))) { skipped++; continue; }
				const list = [...matches.values()], own: Candidate[] = [], shared: Candidate[] = [];
				for (let i = 0; i < list.length; i += 512) {
					const batch = list.slice(i, i + 512);
					const flags = await privateFiles(helper, objects, batch.map(c => c.file));
					for (const [j, c] of batch.entries()) {
						checkOperation();
						if (stamp(await regularFile(join(objects, c.file))) !== c.stamp) continue;
						(flags[j] === "1" ? own : shared).push(c);
					}
				}
				for (const c of shared) sources.set(c.file, member);
				for (const c of own) if (!sources.has(c.file)) sources.set(c.file, member);
				if (own.length) targets.set(member, own);
			} catch (error) {
				rethrowOperationFailure(error);
				skipped++;
			}
		}
		for (const [member, own] of targets) {
			checkOperation();
			const { workspace, stores, objects } = member;
			const batches = new Map<Member, Candidate[]>();
			for (const c of own) {
				const peer = sources.get(c.file)!;
				if (peer === member) continue;
				const batch = batches.get(peer) ?? [];
				batch.push(c);
				batches.set(peer, batch);
			}
			if (!batches.size) continue;
			const deadlineMs = Date.now() + COMMAND_LOCK_WAIT_MS;
			try {
				await lock.withLock(workspace, () => lock.withLock("snapshot-store:" + stores, async () => {
					await checkDirectory(objects);
					if (!await ready(dirname(stores)) || await repackPending(objects)) { skipped++; return; }
					for (const [peer, batch] of batches) {
						if (this.physical && !await ready(dirname(peer.stores))) { skipped++; continue; }
						await checkDirectory(peer.objects);
						for (const kind of ["loose", "pack"] as const) {
							const items = batch.filter(c => c.kind === kind);
							for (let i = 0; i < items.length; i += 512) {
								const ids = new Set<string>();
								for (const c of items.slice(i, i + 512)) {
									checkOperation();
									if (stamp(await regularFile(join(objects, c.file))) !== c.stamp) continue;
									if (kind === "pack") await checkPack(packBase(objects, c.hash), c.hash, c.count);
									ids.add(c.hash);
								}
								if (!ids.size) continue;
								const result = await this.native.share(stores, new Map([[objects, ids]]), execute,
									{ directory: peer.objects, kind });
								if (!result) { if (this.physical) skipped++; continue; }
								allocated += result.allocated ?? 0;
								if (kind === "pack") packs += result.count;
								else loose += result.count;
								size += result.size;
							}
						}
					}
				}, { deadlineMs, label: "快照存储锁" }), { deadlineMs, label: "工作区事务锁" }, true);
			} catch (error) {
				rethrowOperationFailure(error);
				skipped++;
			}
		}
		return "APFS 对象池" + (execute ? "已共享 " : "预计可共享 ") + loose + " 个松散对象、" + packs +
			" 个完整包，" + bytes(size) + "（不计入逻辑减量）" +
			(this.physical ? "，共享目标原独占分配量 " + bytes(allocated) : "") + (skipped ? "，另跳过 " + skipped + " 个根库" : "") +
			(this.limited ? "，部分对象超出共享索引预算" : "");
	}
}
