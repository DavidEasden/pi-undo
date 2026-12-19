import { inventory, MiB, type CheckTree, type RunGit, type Source } from "./git-object-analysis.ts";
import { checkOperation, reportOperationProgress } from "./operation-context.ts";
import { sortedPathOverlaps } from "./path-safety.ts";
import { MAX_PROJECTION_PATHS, treeObjectClosure } from "./path-snapshot.ts";
import { identical } from "./slim-baseline.ts";
import type { SlimReferences } from "./slim-references.ts";
import type { SlimRoot, VerifyTree } from "./slim-root.ts";
import { checkDirectory, recheckFile } from "./storage-maintenance.ts";

type Leaf = Parameters<CheckTree>[1][number];
type Files = Map<string, Leaf>;
type Match = NonNullable<Awaited<ReturnType<typeof identical>>> & { leaf: Leaf };

export interface DeltaBoundary {
	id: string;
	tree: string;
	closure: string;
	topology: string;
}

export function deltaStats() {
	return { changed: 0, unchanged: 0, unbound: 0, manual: 0, guarded: 0, unmeasured: 0, pending: 0, indexes: 0, allocated: 0, uncertain: 0 };
}

function same(a: Leaf, b?: Leaf) {
	return b && a.objectId === b.objectId && a.mode === b.mode;
}

/** 一棵树可由不相干的轮次共用，范围属于清单而不是树。只在同一私有根、同一拓扑内比较。 */
export async function deltaScopes(db: SlimRoot, references: SlimReferences, workspace: string, git: RunGit,
	memory: number, verify: VerifyTree, previous: DeltaBoundary[], stats: ReturnType<typeof deltaStats>) {
	const byId = new Map(previous.map(b => [b.id, b]));
	const rows = [...db.trees.values()].flatMap(t => t.candidates);
	for (const { candidate: { source }, root } of rows) {
		byId.set(source.manifestId, { id: source.manifestId, tree: root.treeId!, closure: root.objectClosure,
			topology: source.topologyFingerprint });
	}
	const trees = new Map<string, Files>();
	const matches = new Map<string, Match>();
	const checked = new Set<Leaf>();
	const retained = new Set<string>();
	let sources: Source[] = [];
	const changed = new Set<string>(), unchanged = new Set<string>();
	const witnesses = new Map<string, Set<Leaf>>();
	const old = new Map(previous.map(b => [b.tree, b.closure]));
	// 同一文件版本只保存一份路径和元数据，避免长期持有 ls-tree 的输出切片。
	const versions = new Map<string, Leaf>();
	let cost = 0;
	function reserve(bytes: number) {
		cost += bytes;
		if (cost > memory * MiB / 3) throw new Error("历史增量比对超出工作预算");
	}
	if (rows.length && [...byId.keys()].some(id => references.pairs.has(id))) {
		await checkDirectory(workspace);
		const result = await inventory(db.objects, new Set([...db.trees.keys(), ...old.keys()]), git, memory, (tree, entries, subtrees) => {
			const current = db.trees.get(tree);
			if (current) verify(tree, entries, subtrees);
			if (old.has(tree)) {
				entries.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
				if (treeObjectClosure(tree, entries) !== old.get(tree)) throw new Error("中断前的原树已变化");
			}
			if (current?.full) for (const e of entries) retained.add(e.objectId);
			if (!db.complete.has(tree) && !old.has(tree)) return;
			const files: Files = new Map();
			for (const e of entries) {
				const key = e.objectId + ":" + e.mode + ":" + e.relativePath;
				let leaf = versions.get(key);
				if (!leaf) {
					reserve(384 + key.length * 4);
					leaf = { ...e, relativePath: Buffer.from(e.relativePath).toString() };
					versions.set(key, leaf);
				}
				reserve(48);
				files.set(leaf.relativePath, leaf);
			}
			trees.set(tree, files);
		});
		sources = result.sources;
	}
	const required = new Map<string, Set<string>>();
	const changedPaths = new Set<string>();
	// 两端都要证明新增、删除和模式变化。旧日志中未列出的实际差异也不得丢弃。
	for (const [id, boundary] of byId) {
		const pairs = references.pairs.get(id);
		if (!pairs || !trees.size) continue;
		const paths = new Set(references.paths.get(id));
		const left = trees.get(boundary.tree)!;
		let complete = true;
		for (const other of pairs) {
			const peer = byId.get(other);
			if (!peer || peer.topology !== boundary.topology) { complete = false; break; }
			const right = trees.get(peer.tree)!;
			if (left === right) continue;
			for (const [p, e] of left) if (!same(e, right.get(p))) paths.add(p);
			for (const p of right.keys()) if (!left.has(p)) paths.add(p);
		}
		if (!complete || paths.size > MAX_PROJECTION_PATHS) continue;
		reserve(paths.size * 64);
		required.set(id, paths);
		for (const p of paths) changedPaths.add(p);
	}
	// 单靠一个无引用 ID 或同一 ID 的自环不证明文件未变。手动边界也不能替未绑定快照作证。
	for (const [id, paths] of required) {
		const boundary = byId.get(id)!;
		const files = trees.get(boundary.tree)!;
		const scope = [...paths].sort();
		const peers = [...references.pairs.get(id)!];
		const trusted = !references.manual.has(id) && peers.some(other => other !== id &&
			!references.manual.has(other) && required.has(other));
		const set = witnesses.get(boundary.topology) ?? new Set<Leaf>();
		for (const [p, e] of files) {
			if (sortedPathOverlaps(scope, p)) changed.add(e.objectId);
			else {
				unchanged.add(e.objectId);
				if (trusted && peers.every(other => !references.paths.get(other)?.has(p))) set.add(e);
			}
		}
		witnesses.set(boundary.topology, set);
	}
	const protectedPaths = [...changedPaths].sort();
	for (const { candidate, root, scope } of rows) {
		checkOperation();
		const { manifestId: id, topologyFingerprint } = candidate.source;
		const files = trees.get(root.treeId!);
		if (!files || files.size > MAX_PROJECTION_PATHS) continue;
		const bound = references.pairs.has(id);
		const paths = required.get(id);
		if (bound && !paths) continue;
		const needed = [...(paths ?? [])].sort();
		const witness = witnesses.get(topologyFingerprint);
		if (!bound && !witness?.size) continue;
		if (root.ignoredPresentPaths.length && (needed.some(p => sortedPathOverlaps(root.ignoredPresentPaths, p)) ||
			[...files.keys()].some(p => sortedPathOverlaps(root.ignoredPresentPaths, p)))) continue;
		const keep = new Set(needed);
		let dropped = 0;
		for (const [p, leaf] of files) {
			if (sortedPathOverlaps(needed, p) || (!bound && (!witness?.has(leaf) || sortedPathOverlaps(protectedPaths, p))) || !leaf.size) {
				keep.add(p);
				continue;
			}
			if (!matches.has(p) && !checked.has(leaf)) {
				// 同一路径可能有多个历史版本，只有与现场完全相同的那个版本才可移除。
				if (!(checked.size % 128)) reportOperationProgress("核对历史文件 " + (checked.size + 1));
				checked.add(leaf);
				const match = await identical(workspace, leaf);
				if (match) {
					reserve(768 + p.length * 2);
					matches.set(p, { ...match, leaf });
				}
			}
			if (matches.get(p)?.leaf === leaf) dropped++;
			else keep.add(p);
		}
		if (!dropped || keep.size > MAX_PROJECTION_PATHS) continue;
		reserve(keep.size * 12);
		scope.splice(0, scope.length, ...[...keep].sort());
		candidate.selected = true;
	}
	// 排除只会改写清单却不可能释放任何文件内容的投影。最终仍由完整可达集裁决。
	for (const { candidate, root, scope } of rows) {
		const files = trees.get(root.treeId!);
		if (!files) continue;
		if (!candidate.selected) for (const e of files.values()) retained.add(e.objectId);
		else for (const p of scope) {
			const e = files.get(p);
			if (e) retained.add(e.objectId);
		}
	}
	const potential = new Set<string>();
	for (const source of sources) {
		if (!source.ids.some(id => retained.has(id))) for (const id of source.ids) potential.add(id);
	}
	for (const { candidate, root } of rows) {
		if (candidate.selected && ![...trees.get(root.treeId!)!.values()].some(e => potential.has(e.objectId))) {
			candidate.selected = false;
		}
	}
	const counted = new Set<string>();
	for (const leaf of versions.values()) {
		if (counted.has(leaf.objectId)) continue;
		counted.add(leaf.objectId);
		if (changed.has(leaf.objectId)) stats.changed += leaf.size;
		else if (unchanged.has(leaf.objectId)) stats.unchanged += leaf.size;
	}
	return async () => {
		for (const { path, stat } of matches.values()) {
			checkOperation();
			await recheckFile(path, stat);
		}
	};
}
