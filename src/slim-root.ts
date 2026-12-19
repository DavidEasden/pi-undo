import { deflateSync } from "node:zlib";

import { inventory, type CheckTree, type ObjectInfo, type RunGit, type Source } from "./git-object-analysis.ts";
import type { SnapshotManifest, SnapshotRoot } from "./model.ts";
import { checkOperation, reportOperationProgress } from "./operation-context.ts";
import { projectRoot, projectTree, treeObjectClosure, type PathRoot } from "./path-snapshot.ts";
import { verifiedBaseline } from "./slim-baseline.ts";

export interface Candidate {
	source: SnapshotManifest;
	parts: Map<string, PathRoot>;
	selected: boolean;
}

interface Tree {
	full: boolean;
	candidates: { candidate: Candidate; root: SnapshotRoot; scope: string[] }[];
}

export type VerifyTree = (...args: Parameters<CheckTree>) => string;

function keepBases(keep: Set<string>, info: Map<string, ObjectInfo>) {
	// Set 迭代会继续访问新加入的项，直至差量基链收敛。
	for (const id of keep) {
		const base = info.get(id)?.base;
		if (base) keep.add(base);
	}
}

/** 路径和对象 ID 均以私有 Git 根为界，不能按同名文件或相同树 ID 跨库合并。 */
export class SlimRoot {
	readonly trees = new Map<string, Tree>();
	readonly complete = new Set<string>();
	readonly required = new Set<string>();
	readonly previous = new Set<string>();
	readonly ignored = new Set<string>();
	readonly children = new Set<string>();
	blocked = false;
	migrated = false;
	baseline?: Awaited<ReturnType<typeof verifiedBaseline>>;

	constructor(readonly objects: string, readonly relativeRoot: string) {}

	add(root: SnapshotRoot, candidate?: Candidate, scope: string[] = []) {
		const id = root.treeId!;
		const tree = this.trees.get(id) ?? { full: false, candidates: [] };
		if (candidate) {
			this.complete.add(id);
			tree.candidates.push({ candidate, root, scope });
		} else tree.full = true;
		this.trees.set(id, tree);
	}

	selected() {
		for (const id of this.complete) if (this.trees.get(id)!.candidates.some(c => c.candidate.selected)) return true;
		return false;
	}

	async compare(workspace: string, git: RunGit, memory: number, verify: VerifyTree) {
		this.baseline = await verifiedBaseline(this, workspace, git, memory, verify);
		if (this.baseline?.matches) for (const id of this.complete) {
			for (const { candidate } of this.trees.get(id)!.candidates) candidate.selected = true;
		}
		return this.baseline;
	}

	/** 不在根之间累积 inventory 的对象表和原始树输出。仅留下发布、核验和回收所需的数据。 */
	async plan(git: RunGit, memory: number, verify: VerifyTree, reserve: (bytes: number) => void, delta?: { readonly resuming: boolean }) {
		const keep = new Set<string>(), original = new Set<string>();
		const roots = new Map<string, string>(), originalRoots = new Map<string, string>();
		const trees = new Map<string, Buffer>();
		const { objects } = this;
		reportOperationProgress("核对 Git 引用与待保留版本");
		const { sources, info } = await inventory(objects, new Set(this.trees.keys()), git, memory, (id, entries, subtrees) => {
			const closure = verify(id, entries, subtrees);
			originalRoots.set(id, closure);
			const tree = this.trees.get(id)!;
			original.add(id);
			for (const sub of subtrees) original.add(sub);
			for (const entry of entries) original.add(entry.objectId);
			const candidates = tree.candidates.filter(c => c.candidate.selected);
			// 普通 --slim 只处理单根，同一原树有保护引用或任一范围不相容时，整组保留。
			if (!delta && !this.baseline && (tree.full || candidates.some(c => !projectTree(entries, c.scope)))) {
				for (const { candidate } of candidates) candidate.selected = false;
			}
			if (tree.full || tree.candidates.some(c => !c.candidate.selected)) {
				roots.set(id, closure);
				keep.add(id);
				for (const sub of subtrees) keep.add(sub);
				for (const entry of entries) keep.add(entry.objectId);
			}
			// 同一私有根的一棵完整树只需按共同基线投影一次。
			const shared = this.baseline && candidates.length ? projectTree(entries, this.baseline.scope, true) : undefined;
			for (const { candidate, root, scope } of candidates) {
				if (!candidate.selected) continue;
				const local = this.baseline?.scope ?? scope;
				const projection = this.baseline ? shared : projectTree(entries, local, !!delta);
				if (!projection) throw new Error("精简范围与历史树不相容");
				const part = projectRoot(root, local, projection);
				candidate.parts.set(root.relativeRoot, part);
				roots.set(projection.treeId, part.root.objectClosure);
				for (const entry of projection.leaves) keep.add(entry.objectId);
				for (const [oid, raw] of projection.trees) {
					keep.add(oid);
					if (trees.has(oid)) continue;
					reserve(raw.length + 128);
					trees.set(oid, raw);
				}
			}
		});
		keepBases(original, info);
		// 增量迁移不兼做孤立对象清理。同一包内只要有一个原本不可达的对象，也必须保留整包。
		// 续跑时旧树可能已不再可达，改由已确认的迁移记录限定可回收来源。
		if (delta && !delta.resuming) for (const id of info.keys()) if (!original.has(id)) keep.add(id);
		keepBases(keep, info);
		let overhead = 0;
		for (const [oid, raw] of trees) {
			if (info.has(oid)) trees.delete(oid);
			else overhead += deflateSync(raw, { level: 1 }).length;
		}
		const remove: Source[] = [], orphans: Source[] = [];
		let total = 0, retained = 0, mixed = 0, reclaimed = 0, orphan = 0;
		for (const source of sources) {
			checkOperation();
			reserve(384 + source.ids.length * 128);
			total += source.bytes;
			if (source.ids.some(id => keep.has(id))) {
				if (source.ids.some(id => !keep.has(id))) mixed += source.bytes;
				else retained += source.bytes;
			} else {
				remove.push(source);
				reclaimed += source.bytes;
				if (!source.ids.some(id => original.has(id))) {
					orphans.push(source);
					orphan += source.bytes;
				}
			}
		}
		return { objects, roots, originalRoots, trees, sources, remove, orphans, overhead, total, retained, mixed, reclaimed, orphan };
	}
}

export type RootPlan = Awaited<ReturnType<SlimRoot["plan"]>>;

/** 全部根复核成功后才能切换任一旧 ID。回收列表不允许包含保留对象或它的差量基础。 */
export async function verifyPlan(plan: RootPlan, git: RunGit, memory: number) {
	const live = new Set<string>();
	const checked = await inventory(plan.objects, new Set(plan.roots.keys()), git, memory, (id, entries, subtrees) => {
		entries.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
		if (treeObjectClosure(id, entries) !== plan.roots.get(id)) throw new Error("精简后的树闭包不匹配");
		live.add(id);
		for (const sub of subtrees) live.add(sub);
		for (const entry of entries) live.add(entry.objectId);
	});
	keepBases(live, checked.info);
	if (plan.remove.some(s => s.ids.some(id => live.has(id)))) throw new Error("候选仍被历史引用");
}
