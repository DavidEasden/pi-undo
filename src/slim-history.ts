import { lstat, mkdtemp, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";

import { fsyncDirectory, stageJsonReplacement } from "./atomic-fs.ts";
import { canonicalJson } from "./encoding.ts";
import { inventory, MiB, stamp, type CheckTree, type ObjectInfo, type Source } from "./git-object-analysis.ts";
import { isolatedGit } from "./git-repack.ts";
import { slimLink } from "./manifest-storage.ts";
import { GIT_DEPENDENCY_IGNORE_POLICY, type SnapshotManifest } from "./model.ts";
import { checkOperation, operationHasUnconfirmedExit, reportOperationProgress } from "./operation-context.ts";
import { sortedPathOverlaps } from "./path-safety.ts";
import { pathManifest, projectTree, publishTrees, treeObjectClosure } from "./path-snapshot.ts";
import { verifiedBaseline } from "./slim-baseline.ts";
import type { SlimPool } from "./slim-pool.ts";
import { preparePrune, prune, verifyRemovals } from "./slim-prune.ts";
import type { SlimReferences } from "./slim-references.ts";
import { bytes, checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";

export function slimStats() {
	return { total: 0, candidates: 0, protected: 0, unknown: 0, legacy: 0, multi: 0, pinned: 0, mixed: 0, reclaim: 0, retained: 0, orphan: 0, net: 0 };
}
type Stats = ReturnType<typeof slimStats>;

export function slimReport(stats: Stats, execute: boolean) {
	return ["Git 对象 " + bytes(stats.total),
		(execute ? "已精简 " : "可精简 ") + stats.candidates + " 份清单",
		"保留 " + stats.protected + " 份（多根 " + stats.multi + "、固定 " + stats.pinned + "、缺少写入凭据 " + stats.legacy +
			"、未绑定 " + stats.unknown + "、其他 " + (stats.protected - stats.multi - stats.pinned - stats.legacy - stats.unknown) + "）",
		(execute ? "已回收对象 " : "候选对象 ") + bytes(stats.reclaim) + "（含孤立 " + bytes(stats.orphan) + "）",
		"混合包保留 " + bytes(stats.mixed), "其他保留 " + bytes(stats.retained),
		(execute ? "逻辑净减少 " : "预计逻辑净减少 ") + bytes(stats.net)].join("，");
}

interface Tree {
	full: boolean;
	candidates: { source: SnapshotManifest; scope: string[] }[];
}

function paths(directory: string, id: string) {
	return join(directory, "manifests", id + ".json");
}

function keepBases(keep: Set<string>, info: Map<string, ObjectInfo>) {
	// Set 迭代会继续访问新加入的项，直至差量基链收敛。
	for (const id of keep) {
		const base = info.get(id)?.base;
		if (base) keep.add(base);
	}
}

/** 根树可以被多份清单引用；对同一物理对象取所有分支、固定引用及未绑定快照所需范围的并集。 */
export class SlimHistory {
	private readonly trees = new Map<string, Map<string, Tree>>();
	private readonly files = new Map<string, Awaited<ReturnType<typeof regularFile>>>();
	private pins?: bigint;
	private readonly ignored = new Set<string>();
	private readonly required = new Set<string>();
	private readonly migrated = new Set<string>();
	private blocked = false;
	private directory = "";
	readonly stats = slimStats();
	constructor(readonly references: SlimReferences, private readonly pool: SlimPool) {}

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
		const paths = !pinned && this.references.scope(m, dirname(dirname(this.directory)));
		const root = m.roots[0]!;
		const scope = paths && paths.size <= 8192 && ["git-check-ignore-v1", GIT_DEPENDENCY_IGNORE_POLICY].includes(root.ignorePolicy) &&
			![...paths].some(p => sortedPathOverlaps(root.ignoredPresentPaths, p)) ? [...paths].sort() : undefined;
		if (this.references.baseline && m.coverage === "complete") {
			// 任一完整树不能迁移时，其共同文件也不能回收。不对未知历史做路径推断。
			if (!scope || m.roots.length !== 1) this.blocked = true;
			if (!this.blocked && scope) for (const path of scope) {
				this.required.add(path);
				if (this.required.size > 8192) { this.blocked = true; break; }
			}
			if (!this.blocked) for (const path of root.ignoredPresentPaths) {
				if (this.ignored.size >= 65536) { this.blocked = true; break; }
				this.ignored.add(path);
			}
		}
		if (!scope) {
			this.stats.protected++;
			if (m.roots.length > 1) this.stats.multi++;
			else if (pinned) this.stats.pinned++;
			else if (this.references.legacy.has(m.manifestId)) this.stats.legacy++;
			else if (!m.slimSourceId && !this.references.paths.has(m.manifestId) && !this.references.protected.has(m.manifestId)) this.stats.unknown++;
		}
		for (const [index, root] of m.roots.entries()) {
			if (!root.treeId) continue;
			const key = keys[index]!;
			if (m.slimSourceId && this.references.paths.has(m.slimSourceId)) this.migrated.add(key);
			const db = this.trees.get(key) ?? new Map<string, Tree>();
			this.trees.set(key, db);
			const tree = db.get(root.treeId) ?? { full: false, candidates: [] };
			// 忽略路径已检查过，不能在内存中积累全部历史的展开列表。
			if (scope) tree.candidates.push({ source: { ...m, roots: [{ ...root, ignoredPresentPaths: [] }] }, scope });
			else tree.full = true;
			db.set(root.treeId, tree);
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

	async inspect(objects: string, key: string, memory: number, verify: (...args: Parameters<CheckTree>) => string, execute: boolean, workspace: string) {
		const db = this.trees.get(key)!;
		const complete = [...db].filter(([, tree]) => tree.candidates.length);
		const skip = () => {
			for (const [, tree] of complete) this.stats.protected += tree.candidates.length;
		};
		// 切完最后一个旧 ID 也可能在回收对象前中断。重跑时仍从已经发布的路径清单重新计算可达集。
		const compare = this.references.baseline && complete.length > 0;
		if (this.references.baseline && (this.blocked || (!compare && !this.migrated.has(key)) ||
			complete.some(([, tree]) => tree.full))) return skip();
		await preparePrune(objects, execute);
		const work = await mkdtemp(join(await realpath(tmpdir()), "pi-undo-slim-"));
		try {
			const git = await isolatedGit(work, memory);
			const baseline = compare ? await verifiedBaseline(objects, new Set(complete.map(([id]) => id)),
				git, memory, verify, workspace, new Set(this.required), [...this.ignored].sort()) : undefined;
			if (compare && !baseline) return skip();
			const keep = new Set<string>(), original = new Set<string>();
			const plans: SnapshotManifest[] = [];
			const roots = new Map<string, string>();
			const trees = new Map<string, Buffer>();
			let planned = 0, overhead = 0;
			reportOperationProgress("核对 Git 引用与待保留版本");
			const { sources, info } = await inventory(objects, new Set(db.keys()), git, memory, (id, entries, subtrees) => {
				const closure = verify(id, entries, subtrees);
				const tree = db.get(id)!;
				original.add(id);
				for (const sub of subtrees) original.add(sub);
				for (const entry of entries) original.add(entry.objectId);
				const start = plans.length;
				const added: string[] = [];
				if (!tree.full) for (const candidate of tree.candidates) {
					const scope = baseline?.scope ?? candidate.scope;
					const projection = projectTree(entries, scope);
					if (baseline && !projection) throw new Error("未变文件精简范围与历史树不相容");
					if (!projection) { tree.full = true; break; }
					const m = pathManifest(candidate.source, scope, projection, true);
					for (const [oid, raw] of projection.trees) {
						if (trees.has(oid)) continue;
						added.push(oid);
						planned += raw.length;
						trees.set(oid, raw);
					}
					planned += Buffer.byteLength(canonicalJson(m));
					if (planned > memory * MiB / 8) throw new Error("路径投影超出工作预算");
					plans.push(m);
				}
				if (tree.full) {
					// 同一旧树的任一范围无法投影时，撤销本组计划，不发布无引用的小树。
					for (const oid of added) trees.delete(oid);
					plans.length = start;
					this.stats.protected += tree.candidates.length;
					roots.set(id, closure);
					keep.add(id);
					for (const sub of subtrees) keep.add(sub);
					for (const entry of entries) keep.add(entry.objectId);
					return;
				}
				for (let i = start; i < plans.length; i++) {
					const m = plans[i]!;
					const root = m.roots[0]!;
					roots.set(root.treeId!, root.objectClosure);
					const selected = new Set(m.scopePaths);
					for (const entry of entries) if (selected.has(entry.relativePath)) keep.add(entry.objectId);
				}
			});
			for (const [id, raw] of trees) {
				keep.add(id);
				if (!info.has(id)) overhead += deflateSync(raw, { level: 1 }).length;
			}
			keepBases(keep, info);
			for (const m of plans) {
				if (!this.files.has(paths(this.directory, m.manifestId))) overhead += Buffer.byteLength(canonicalJson(m));
				overhead += Buffer.byteLength(canonicalJson(slimLink(m))) - Number(this.files.get(paths(this.directory, m.slimSourceId!))!.size);
			}
			// 即使精简不划算而退回原根，也不能回收其差量基础。
			keepBases(original, info);
			const remove: Source[] = [];
			let reclaimed = 0, orphan = 0;
			for (const source of sources) {
				checkOperation();
				this.stats.total += source.bytes;
				if (source.ids.some(id => keep.has(id))) {
					if (source.ids.some(id => !keep.has(id))) this.stats.mixed += source.bytes;
					else this.stats.retained += source.bytes;
				} else {
					remove.push(source);
					reclaimed += source.bytes;
					if (!source.ids.some(id => original.has(id))) orphan += source.bytes;
				}
			}
			// 不为零收益或零碎树对象改写历史；没有收益时仍可单独回收原本就无引用的来源。
			if (plans.length && reclaimed - orphan - overhead < 4096) {
				this.stats.protected += plans.length;
				this.stats.retained += reclaimed - orphan;
				plans.length = 0;
				overhead = 0;
				reclaimed = orphan;
				for (let i = remove.length - 1; i >= 0; i--) {
					if (remove[i]!.ids.some(id => original.has(id))) remove.splice(i, 1);
				}
			}
			this.stats.candidates += plans.length;
			this.stats.orphan += orphan;
			this.stats.reclaim += reclaimed;
			this.stats.net += reclaimed - overhead;
			const track = () => this.pool.track(workspace, dirname(this.directory), objects, sources, remove);
			await verifyRemovals(objects, remove);
			if (!execute || (!remove.length && !plans.length)) return track();
			await this.unchanged();
			if (plans.length) {
				await this.references.checkLogs();
				await baseline?.recheck();
				await publishTrees(objects, { trees }, new Set(info.keys()));
				for (const m of plans) await this.publish(m.manifestId, m, false);
			}
			// 从磁盘重读最终所有根，不借用预演缓存。保留项（含任何差量的基础对象）不能在删除列表里。
			const live = new Set<string>();
			const checked = await inventory(objects, plans.length ? new Set(roots.keys()) : new Set(db.keys()), git, memory,
				(id, entries, subtrees) => {
					if (!plans.length) verify(id, entries, subtrees);
					else {
						entries.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
						if (treeObjectClosure(id, entries) !== roots.get(id)) throw new Error("精简后的树闭包不匹配");
					}
					live.add(id);
					for (const sub of subtrees) live.add(sub);
					for (const entry of entries) live.add(entry.objectId);
				});
			keepBases(live, checked.info);
			if (remove.some(s => s.ids.some(id => live.has(id)))) throw new Error("候选仍被历史引用");
			if (plans.length) {
				await this.references.checkLogs();
				await this.unchanged();
				await baseline?.recheck();
				for (const m of plans) await this.publish(m.slimSourceId!, slimLink(m), true);
			}
			await this.unchanged();
			await preparePrune(objects, false);
			await prune(objects, remove);
			track();
		} finally {
			if (!operationHasUnconfirmedExit()) await rm(work, { recursive: true, force: true });
		}
	}
}
