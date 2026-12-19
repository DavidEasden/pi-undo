import { lstat, mkdtemp, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fsyncDirectory, stageJsonReplacement } from "./atomic-fs.ts";
import type { DeltaMigration } from "./delta-migration.ts";
import { deltaScopes } from "./history-delta.ts";
import { canonicalJson } from "./encoding.ts";
import { MiB, stamp, type RunGit } from "./git-object-analysis.ts";
import { isolatedGit } from "./git-repack.ts";
import { slimLink } from "./manifest-storage.ts";
import { GIT_DEPENDENCY_IGNORE_POLICY, type SnapshotManifest } from "./model.ts";
import { checkOperation, operationHasUnconfirmedExit } from "./operation-context.ts";
import { sortedPathIsCovered, sortedPathOverlaps } from "./path-safety.ts";
import { MAX_PROJECTION_PATHS, pathManifest, publishTrees } from "./path-snapshot.ts";
import { SlimRoot, verifyPlan, type Candidate, type RootPlan, type VerifyTree } from "./slim-root.ts";
import type { SlimPool } from "./slim-pool.ts";
import { deltaAllocation, hasPrivateGain, interruptedPrune, preparePrune, prune, verifyRemovals } from "./slim-prune.ts";
import type { SlimReferences } from "./slim-references.ts";
import { bytes, checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";

export function slimStats() {
	return { total: 0, candidates: 0, protected: 0, unknown: 0, legacy: 0, multi: 0, pinned: 0, lowGain: 0, mixed: 0, reclaim: 0, retained: 0, orphan: 0, net: 0 };
}
type Stats = ReturnType<typeof slimStats>;

export function slimReport(stats: Stats, execute: boolean) {
	return ["Git 对象 " + bytes(stats.total),
		(execute ? "已精简 " : "可精简 ") + stats.candidates + " 份清单",
		"保留 " + stats.protected + " 份（多根 " + stats.multi + "、固定 " + stats.pinned + "、缺少写入凭据 " + stats.legacy +
			"、未绑定 " + stats.unknown + "、其他 " + (stats.protected - stats.multi - stats.pinned - stats.legacy - stats.unknown) + "）",
		...(stats.lowGain ? ["APFS 独占收益不足，保留 " + stats.lowGain + " 份"] : []),
		(execute ? "已回收对象 " : "候选对象 ") + bytes(stats.reclaim) + "（含孤立 " + bytes(stats.orphan) + "）",
		"混合包保留 " + bytes(stats.mixed), "其他保留 " + bytes(stats.retained),
		(execute ? "逻辑净减少 " : "预计逻辑净减少 ") + bytes(stats.net)].join("，");
}

function paths(directory: string, id: string) {
	return join(directory, "manifests", id + ".json");
}

/** 每个检查点的路径必须能唯一归入一个根；根目录及其祖先不代表可精简的单个文件。 */
function splitScope(m: SnapshotManifest, paths: readonly string[]) {
	const scopes = new Map<string, string[]>();
	for (const root of m.roots) {
		const path = root.relativeRoot;
		if (/(?:^|\/)\.git(?:\/|$)/i.test(path) || (path !== "." && sortedPathIsCovered(paths, path)) ||
			!["git-check-ignore-v1", GIT_DEPENDENCY_IGNORE_POLICY].includes(root.ignorePolicy)) return;
		scopes.set(path, []);
	}
	for (const path of paths) {
		if (path === "." || /(?:^|\/)\.git(?:\/|$)/i.test(path)) return;
		let end = path.lastIndexOf("/");
		while (end > 0 && !scopes.has(path.slice(0, end))) end = path.lastIndexOf("/", end - 1);
		scopes.get(end < 0 ? "." : path.slice(0, end))!.push(path.slice(end + 1));
	}
	for (const root of m.roots) {
		if (scopes.get(root.relativeRoot)!.some(p => sortedPathOverlaps(root.ignoredPresentPaths, p))) return;
	}
	return scopes;
}

/** 根树可以被多份清单引用；对同一物理对象取所有分支、固定引用及未绑定快照所需范围的并集。 */
export class SlimHistory {
	private readonly databases = new Map<string, SlimRoot>();
	private readonly candidates: Candidate[] = [];
	private readonly files = new Map<string, Awaited<ReturnType<typeof regularFile>>>();
	private pins?: bigint;
	private overflow = false;
	private ignoredCount = 0;
	private directory = "";
	readonly stats = slimStats();
	constructor(readonly references: SlimReferences, private readonly pool?: SlimPool, readonly delta?: DeltaMigration) {}

	async track(directory: string, pinned: boolean, entries: string[], compact: boolean) {
		this.directory = directory;
		if (pinned) this.pins = (await lstat(join(directory, "pins"), { bigint: true })).ctimeNs;
		const manifests = join(directory, "manifests");
		const hints = new Map<string, string>();
		for (const file of entries) {
			checkOperation();
			const path = join(manifests, file);
			const stat = await regularFile(path);
			this.files.set(path, stat);
			// 文件名是随机分布的摘要。只用小清单里的首个证明名安排读取顺序，不据此确认引用。
			if (compact && stat.size < 65536n && entries.length > 16) {
				const hint = /"gzip":"([0-9a-f]{64})"/.exec(await readFile(path, "utf8"));
				if (hint) hints.set(file, hint[1]!);
			}
		}
		if (hints.size) entries.sort((a, b) => (hints.get(a) ?? "").localeCompare(hints.get(b) ?? ""));
	}

	private async unchanged() {
		const pins = join(this.directory, "pins");
		const current = (await directoryNames(this.directory)).includes("pins") ?
			(await lstat(pins, { bigint: true })).ctimeNs : undefined;
		if (current !== this.pins) throw new Error("清单固定引用已变化");
		const dir = join(this.directory, "manifests");
		if ((await directoryNames(dir)).length !== this.files.size) throw new Error("清单数量已变化");
		for (const [path, expected] of this.files) {
			checkOperation();
			if (stamp(await regularFile(path)) !== stamp(expected)) throw new Error("精简清单已变化");
		}
	}

	observe(m: SnapshotManifest, keys: string[], pinned: boolean) {
		if (this.delta && (pinned || this.references.protected.has(m.manifestId))) this.delta.stats.guarded++;
		const paths = !pinned && this.references.scope(m, dirname(dirname(this.directory)));
		const scope = paths && paths.size <= 8192 ? splitScope(m, [...paths].sort()) : undefined;
		const baseline = this.references.baseline;
		// 切换一半时，已发布投影中的变动范围不能在只剩一棵完整树时被重新判为未变。
		const previous = baseline && m.slimSourceId && this.references.paths.has(m.slimSourceId)
			? splitScope(m, m.scopePaths ?? []) : undefined;
		let candidate: Candidate | undefined;
		if (scope) {
			// 忽略路径已检查过；避免让每份历史清单长期持有展开后的证明。
			if (this.delta) {
				this.ignoredCount += m.roots[0]!.ignoredPresentPaths.length;
				if (this.ignoredCount > 65536) this.overflow = true;
			}
			const source = this.delta && !this.overflow ? m : { ...m, roots: m.roots.map(r => ({ ...r, ignoredPresentPaths: [] })) };
			candidate = { source, parts: new Map(), selected: !baseline && !this.delta };
			this.candidates.push(candidate);
		} else {
			this.stats.protected++;
			if (pinned) this.stats.pinned++;
			else if (m.roots.length > 1) this.stats.multi++;
			else if (this.references.legacy.has(m.manifestId)) this.stats.legacy++;
			else if (!m.slimSourceId && !this.references.paths.has(m.manifestId) && !this.references.protected.has(m.manifestId)) this.stats.unknown++;
		}
		for (const [index, root] of m.roots.entries()) {
			if (!root.treeId) continue;
			const key = keys[index]!, path = root.relativeRoot;
			const db = this.databases.get(key) ?? new SlimRoot(join(this.directory, "roots", key, "git", "objects"), path);
			this.databases.set(key, db);
			const local = scope?.get(path);
			db.add(candidate?.source.roots[index] ?? root, candidate, local);
			if (!baseline || this.overflow) continue;
			if (previous) {
				db.migrated = true;
				for (const p of previous.get(path)!) {
					db.previous.add(p);
					if (db.previous.size > MAX_PROJECTION_PATHS) { this.overflow = true; break; }
				}
			}
			if (!local) {
				if (m.coverage === "complete") db.blocked = true;
				continue;
			}
			for (const p of local) {
				db.required.add(p);
				if (db.required.size > 8192) { this.overflow = true; break; }
			}
			for (const p of root.ignoredPresentPaths) {
				if (db.ignored.has(p)) continue;
				if (++this.ignoredCount > 65536) { this.overflow = true; break; }
				db.ignored.add(p);
			}
			for (const child of m.roots) if (child.parentRoot === path) {
				db.children.add(path === "." ? child.relativeRoot : child.relativeRoot.slice(path.length + 1));
			}
		}
	}

	/** 所有新树与清单均已独立核对并刷盘后，才切换旧 ID。任一中断点都有可读的旧版或新版。 */
	private async publish(id: string, value: unknown, replace: boolean) {
		const path = paths(this.directory, id), content = Buffer.from(canonicalJson(value));
		const old = this.files.get(path);
		if (!replace && old) {
			if (!(await readFile(path)).equals(content)) throw new Error("已发布投影冲突");
			return;
		}
		// 临时名字不进入 manifests，进程中断不会污染下一次枚举。
		const tmp = await stageJsonReplacement(join(this.directory, id), value, 0o600);
		try {
			checkOperation();
			await checkDirectory(dirname(path));
			const live = await regularFile(path).catch(e => { if (e.code !== "ENOENT") throw e; });
			if (replace ? !old || !live || stamp(live) !== stamp(old) : !!live) throw new Error("精简目标发生变化");
			await rename(tmp, path);
		} catch (error) { await unlink(tmp).catch(() => {}); throw error; }
		await fsyncDirectory(dirname(path));
		await fsyncDirectory(this.directory);
		if (!(await readFile(path)).equals(content)) throw new Error("发布后清单不一致");
		this.files.set(path, await regularFile(path));
	}

	async inspect(memory: number, verify: VerifyTree, execute: boolean, workspace: string) {
		const dbs = [...this.databases.values()];
		if (this.delta) {
			await this.delta.load(this.directory);
			if (this.overflow || dbs.length !== 1 || dbs[0]!.relativeRoot !== ".") {
				if (this.delta.resuming) throw new Error("无法核验增量迁移的原根");
				this.delta.stats.unmeasured++;
				this.stats.protected += this.candidates.length;
				return;
			}
			if (this.delta.resuming) {
				const objects = dbs[0]!.objects, pending = await interruptedPrune(objects);
				if (pending.length) {
					this.delta.confirmIndexes(pending);
					if (execute) {
						await this.unchanged();
						await this.references.checkLogs();
						await this.delta.recheck(this.references.protected);
						await preparePrune(objects, true, pending[0]);
					}
					this.stats.protected += this.candidates.length;
					return;
				}
			}
		}
		const baseline = this.references.baseline;
		// 只有单根主库可能有 --slim 候选。其他根仍按原来的方式逐个核验和回收。
		if (baseline && (this.overflow || !dbs.some(db => db.migrated || (!db.blocked && db.complete.size)))) {
			this.stats.protected += this.candidates.length;
			return;
		}
		const work = await mkdtemp(join(await realpath(tmpdir()), "pi-undo-slim-"));
		try {
			const git = await isolatedGit(work, memory);
			if (this.delta) {
				await this.process(dbs, this.candidates, git, memory, verify, execute, workspace);
			} else if (baseline) {
				await this.process(dbs.filter(db => db.complete.size || db.migrated), this.candidates, git, memory, verify, execute, workspace);
			} else {
				for (const db of dbs) await this.process([db], db.complete.size ? this.candidates : [], git, memory, verify, execute, workspace);
			}
		} finally {
			if (!operationHasUnconfirmedExit()) await rm(work, { recursive: true, force: true });
		}
	}

	private async process(dbs: SlimRoot[], candidates: Candidate[], git: RunGit, memory: number, verify: VerifyTree,
		execute: boolean, workspace: string) {
		const delta = this.delta;
		let recheckFiles: (() => Promise<void>) | undefined;
		const plans: RootPlan[] = [];
		const manifests: SnapshotManifest[] = [];
		let planned = 0, added = 0, newFiles = 0, replaced = 0, gain = 0;
		const reserve = (bytes: number) => {
			planned += bytes;
			if (planned > memory * MiB / 4) throw new Error("路径投影超出工作预算");
		};
		if (this.references.baseline && candidates.length) await checkDirectory(workspace);
		for (const db of dbs) {
			await preparePrune(db.objects, execute && !delta);
			if (delta && !delta.switched) {
				recheckFiles = await deltaScopes(db, this.references, workspace, git, memory, verify, delta.previous, delta.stats);
			}
			if (!this.references.baseline || !db.complete.size) continue;
			const result = await db.compare(join(workspace, db.relativeRoot), git, memory, verify);
			if (!result) {
				this.stats.protected += candidates.length;
				return;
			}
			reserve(result.matches * 512 + result.scope.length * 128);
		}
		for (const db of dbs) {
			if (this.references.baseline && !db.migrated && !db.selected()) continue;
			const plan = await db.plan(git, memory, verify, reserve, delta);
			delta?.restrict(plan);
			plans.push(plan);
			gain += plan.reclaimed - plan.orphan;
			added += plan.overhead;
			newFiles += plan.trees.size;
		}
		for (const candidate of candidates) {
			if (!candidate.selected) continue;
			const m = pathManifest(candidate.source, candidate.parts);
			const size = Buffer.byteLength(canonicalJson(m));
			// 增量范围复用已计费的路径字符串；序列化缓冲仅逐份存在，不累计所有清单的磁盘大小。
			reserve(delta ? 2048 + (m.scopePaths?.length ?? 0) * 16 : size);
			manifests.push(m);
			if (!this.files.has(paths(this.directory, m.manifestId))) {
				added += size;
				newFiles++;
			}
			added += Buffer.byteLength(canonicalJson(slimLink(m)));
			replaced += Number(this.files.get(paths(this.directory, m.slimSourceId!))!.size);
		}
		// 旧 ID 是整份清单的提交点；树、清单和映射的净收益也须按整组计算，不能逐根决定。
		let overhead = added - replaced;
		// 中断后如果树和投影均已落盘，只需继续切换旧 ID，不重复估算已支付的分配量。
		const checkGain = !delta && gain - overhead >= 4096 && newFiles > 0 && manifests.some(m => m.roots.length > 1);
		const enough = () => hasPrivateGain(this.directory, plans, added, newFiles + manifests.length);
		const allocation = () => deltaAllocation(plans[0]!, added, newFiles + manifests.length);
		const diskGain = delta && (manifests.length || gain) ? await allocation() : undefined;
		const lowGain = (checkGain && !await enough()) || (!!delta && !delta.resuming && diskGain !== undefined && diskGain <= 0);
		if (lowGain) this.stats.lowGain += manifests.length;
		if (!delta?.resuming && manifests.length && (gain - overhead < 4096 || lowGain)) {
			manifests.length = 0;
			overhead = 0;
			for (const plan of plans) {
				plan.remove = plan.orphans;
				plan.retained += plan.reclaimed - plan.orphan;
				plan.reclaimed = plan.orphan;
				plan.roots = plan.originalRoots;
			}
		}
		if (delta) {
			if (manifests.length || delta.resuming) {
				if (diskGain === undefined) delta.stats.uncertain++;
				else delta.stats.allocated = Math.max(0, diskGain);
				for (const m of manifests) {
					if (this.references.manual.has(m.slimSourceId!)) delta.stats.manual++;
					else if (!this.references.pairs.has(m.slimSourceId!)) delta.stats.unbound++;
				}
			}
		}
		this.stats.protected += candidates.length - manifests.length;
		this.stats.candidates += manifests.length;
		for (const plan of plans) {
			this.stats.total += plan.total;
			this.stats.mixed += plan.mixed;
			this.stats.retained += plan.retained;
			this.stats.orphan += plan.orphan;
			this.stats.reclaim += plan.reclaimed;
			this.stats.net += plan.reclaimed;
			await verifyRemovals(plan.objects, plan.remove);
		}
		this.stats.net -= overhead;
		delta?.plan(candidates, manifests, plans[0]!);
		if (execute && (manifests.length || plans.some(p => p.remove.length) || delta?.resuming)) {
			const recheck = async () => {
				await this.unchanged();
				if (!manifests.length && !delta) return;
				await this.references.checkLogs();
				await recheckFiles?.();
				await delta?.recheck(this.references.protected);
				for (const db of dbs) await db.baseline?.recheck();
			};
			await recheck();
			if (manifests.length) {
				// 核验日志和原文件期间可能出现新的写时复制对端。
				if ((checkGain && !await enough()) || (delta && !delta.resuming && diskGain !== undefined && (await allocation() ?? 0) <= 0)) throw new Error("独占分配量已变化，停止精简");
				for (const plan of plans) await publishTrees(plan.objects, plan);
				for (const m of manifests) await this.publish(m.manifestId, m, false);
			}
			for (const plan of plans) {
				await verifyPlan(plan, git, memory);
				await preparePrune(plan.objects, false);
			}
			await recheck();
			await delta?.begin();
			for (const m of manifests) await this.publish(m.slimSourceId!, slimLink(m), true);
			await this.unchanged();
			if (delta) {
				await this.references.checkLogs();
				await recheckFiles?.();
				await delta.recheck(this.references.protected);
			}
			for (const plan of plans) {
				await preparePrune(plan.objects, false);
				await prune(plan.objects, plan.remove);
			}
			await delta?.finish();
		}
		for (const plan of plans) this.pool?.track(workspace, dirname(this.directory), plan.objects, plan.sources, plan.remove);
	}
}
