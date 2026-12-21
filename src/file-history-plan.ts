import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { canonicalJson, checksum, ignoredPresentClosure, sameWorkspaceSnapshot } from "./encoding.ts";
import { encodeFileVersions, fileScopes } from "./file-history-index.ts";
import { inventory, type CheckTree, type RunGit } from "./git-object-analysis.ts";
import type { isolatedGit } from "./git-repack.ts";
import { encodeOperations, MAX_DEPTH, needsReplay } from "./operation-history.ts";
import { transactionsSettled } from "./global-history-dedup.ts";
import { JournalStore } from "./journal.ts";
import { InspectionProofCache, slimLink } from "./manifest-storage.ts";
import type { CheckpointRecord, CursorState, ManifestId, SnapshotManifest } from "./model.ts";
import { pathManifest, projectRoot, projectTree, treeObjectClosure, type PathRoot, type Projection } from "./path-snapshot.ts";
import { hasValidPlanDigest, type RestorePlan } from "./restore-plan.ts";
import { SlimReferences } from "./slim-references.ts";
import { inactiveRootClosure, readPin, rootStoreId, SnapshotStore } from "./snapshot-store.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";
import { HistorySource, Unresolved } from "./file-history-source.ts";

type Entry = Parameters<CheckTree>[1][number];
type Files = Map<string, Entry>;
const empty = "paths:" + checksum("[]");

/** 无法缩小范围时，只允许进入独立核验、保留全部对象的重打包流程。 */
export class RepackOnly extends Error {}

export async function optionalNames(path: string) {
	return directoryNames(path).catch(e => { if (e.code !== "ENOENT") throw e; return [] as string[]; });
}

/** 游标只能凭同一日志、同一工作区的已提交事务解释；绝不把已结束等同于没有重做依赖。 */
export class FileReferences {
	private readonly records = new Map<string, { checkpoints: CheckpointRecord[]; cursors: { workspace: string; cursor: CursorState }[] }>();
	private readonly owners = new Map<string, string>();
	readonly refs = new SlimReferences(undefined, true, true, {
		checkpoint: (root, cp) => {
			this.at(root).checkpoints.push(cp);
			this.claim(root, [cp.beforeManifestId, cp.afterManifestId]);
		},
		cursor: (root, workspace, cursor) => {
			this.at(root).cursors.push({ workspace, cursor });
			this.claim(root, [cursor.targetManifestId, cursor.rollbackManifestId]);
		},
	});

	async scan(sessions: string, registry: string) {
		const sources = await this.refs.discover(sessions);
		await this.refs.readReferences(sources, registry);
		// 其他工作区的事务可能没有写入游标，不能只查 JSONL。
		for (const root of sources.indexes) {
			const ids = new Set<string>();
			await transactionsSettled(root, { protected: ids });
			this.claim(root, [...ids]);
		}
	}

	private at(root: string) {
		if (!this.records.has(root)) this.records.set(root, { checkpoints: [], cursors: [] });
		return this.records.get(root)!;
	}

	private claim(root: string, ids: string[]) {
		for (const id of ids) this.owners.set(id, (this.owners.get(id) ?? root) === root ? root : "");
	}

	async scopes(root: string, workspace: string, ids: Set<string>, selected = false, lossless = false) {
		const touches = (a: string, b: string) => ids.has(a) || ids.has(b);
		const local = (a: string, b: string) => ids.has(a) && ids.has(b);
		const records = this.at(root);
		const checkpoints = records.checkpoints.filter(cp => !selected || touches(cp.beforeManifestId, cp.afterManifestId));
		const cursors = records.cursors.filter(({ cursor: c }) => !selected || touches(c.targetManifestId, c.rollbackManifestId));
		if (!checkpoints.length && !(selected && lossless)) throw new RepackOnly("没有可核验的检查点");
		const byId = new Map(checkpoints.map(cp => [cp.checkpointId, cp]));
		if (byId.size !== checkpoints.length) throw new Error("跨会话检查点 ID 重复");
		// 分库迁移只缩小能独立证明的清单。跨库的另一端不在本次交换内，原样保留本端，绝不借用外库补全。
		const keep = new Set<string>();
		const preserve = (...keys: string[]) => {
			if (!selected) throw new Error("有受保护或外部会话引用");
			for (const key of keys) if (ids.has(key)) keep.add(key);
		};
		for (const id of ids) {
			if (this.refs.protected.has(id) || (this.owners.get(id) ?? root) !== root) preserve(id);
			for (const other of this.refs.pairs.get(id) ?? []) if (!ids.has(other)) preserve(id);
		}
		for (const cp of checkpoints) {
			const pair = [cp.beforeManifestId, cp.afterManifestId];
			if (!pair.every(id => ids.has(id) && this.refs.paths.has(id))) preserve(...pair);
		}
		const transactionsRoot = join(root, "transactions"), journal = new JournalStore({ transactionsRoot });
		if (cursors.some(c => c.workspace !== workspace)) throw new Error("游标工作区不符");
		const pending = new Map(cursors.map(c => [c.cursor.opId, c.cursor]));
		if (pending.size !== cursors.length) throw new Error("游标重复");
		const required = new Map<string, Set<string>>();
		const transactions: string[] = [];
		for (const id of (await optionalNames(transactionsRoot)).sort()) {
			const dir = join(transactionsRoot, id);
			await checkDirectory(dir);
			for (const file of ["descriptor.json", "restore-plan.json", "state.json"]) await regularFile(join(dir, file));
			const { descriptor: d, state, plan, preserveCurrent } = await journal.load(id);
			if (state.phase !== "COMMITTED" && state.phase !== "ABORTED") throw new Error("存在未完成的恢复事务");
			const { rollbackManifestId: rollback, targetManifestId: target } = d;
			if (selected && !touches(rollback, target)) continue;
			const restore = plan as RestorePlan;
			const cursor = pending.get(id);
			if (d.workspaceIdentity !== workspace || !hasValidPlanDigest(restore) || restore.currentManifestId !== rollback ||
				restore.targetManifestId !== target || !Array.isArray(restore.writePaths) || !Array.isArray(restore.deletePaths) ||
				(restore.scopePaths && canonicalJson(restore.scopePaths) !== canonicalJson(d.scopePaths)) ||
				(cursor && (state.phase !== "COMMITTED" || d.checksum !== cursor.descriptorChecksum || d.action !== cursor.action ||
					rollback !== cursor.rollbackManifestId || target !== cursor.targetManifestId ||
					canonicalJson(d.sessionIdentity) !== canonicalJson(cursor.sessionIdentity)))) {
				throw new Error("存在不可核验的恢复事务");
			}
			transactions.push(state.checksum);
			pending.delete(id);
			// 缺游标、已中止、保留现场、旧版无范围计划都不是释放依据。仍将两端列入本库保护集。
			if (!cursor || preserveCurrent || !local(rollback, target) || !restore.scopePaths ||
				!d.coverage.startsWith("paths:") || d.scopePaths.includes(".")) {
				preserve(target, rollback);
				continue;
			}
			const scope = new Set(d.scopePaths);
			if ([...restore.writePaths, ...restore.deletePaths].some(p => !scope.has(p))) throw new Error("恢复计划超出事务范围");
			for (const key of [target, rollback]) {
				const paths = required.get(key) ?? new Set<string>();
				for (const path of scope) paths.add(path);
				required.set(key, paths);
			}
			if (cursor.action === "undo" && cursor.redoStack.length) {
				const cp = byId.get(cursor.redoStack.at(-1)!);
				if (!cp || canonicalJson(cp.sessionIdentity) !== canonicalJson(cursor.sessionIdentity)) preserve(target, rollback);
				else for (const path of cp.changedPaths) required.get(rollback)!.add(path);
			}
		}
		if (pending.size) throw new Error("游标缺少对应事务");
		const binding = checksum(canonicalJson([transactions, [...keep].sort(), checkpoints.map(cp => cp.checksum), cursors.map(c => c.cursor.checksum)]));
		return { required, checkpoints, cursors: cursors.length, transactions: transactions.length, keep, binding };
	}
}

class Source extends SnapshotStore {
	private readonly cache = new InspectionProofCache();
	read(id: ManifestId) { return this.inspectManifest(id, this.cache); }
}

interface Database {
	objects: string;
	closures: Map<string, string>;
	files: Map<string, Files>;
	blobs: Map<string, number>;
	retained: Set<string>;
	trees: Map<string, Buffer>;
	subtrees: Map<string, string[]>;
	originalTrees: Set<string>;
}

/** 使用清单内的原根身份逐库验树。版本相同但根不同也不能相互代替。 */
async function readDatabase(db: Database, git: RunGit) {
	let count = 0;
	const referenced = new Set<string>();
	const { info } = await inventory(db.objects, new Set(db.closures.keys()), git, 1024, (tree, entries, subtrees) => {
		db.subtrees.set(tree, subtrees);
		count += entries.length;
		if (count > 1_000_000) throw new Error("历史树超过离线核验预算");
		entries.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
		if (treeObjectClosure(tree, entries) !== db.closures.get(tree)) throw new Error("原始树闭包不一致");
		const files = new Map(entries.map(e => [e.relativePath, e]));
		if (files.size !== entries.length) throw new Error("树路径重复");
		db.files.set(tree, files);
		for (const file of entries) referenced.add(file.objectId);
	});
	// 不能将本来就游离在清单之外的文件对象认定为未变副本。
	for (const [id, entry] of info) {
		if (entry.type === "blob" && (!referenced.has(id) || db.retained.has(id))) db.blobs.set(id, entry.size);
	}
}

function same(a: Entry, b?: Entry) {
	return a.objectId === b?.objectId && a.mode === b.mode && a.size === b.size;
}

export async function planHistory(root: string, source: string, name: string, workspace: string, refs: FileReferences, git: Awaited<ReturnType<typeof isolatedGit>>,
	selected: boolean, pins: string[], legacyOnly = false) {
	const directory = join(source, "stores", name), store = new Source({ storeRoot: source });
	const ids = (await directoryNames(join(directory, "manifests"))).sort().map(file => {
		if (!/^[a-f0-9]{64}\.json$/.test(file)) throw new Error("未知清单");
		return file.slice(0, -5) as ManifestId;
	});
	const localIds = new Set(ids);
	const { required, checkpoints, cursors, transactions, keep, binding } = await refs.scopes(root, workspace, localIds, selected);
	for (const path of pins) {
		const id = path.slice(5, -5) as ManifestId;
		if (!localIds.has(id) || !await readPin(join(directory, path), id)) throw new Error("固定引用无法核验");
		keep.add(id);
	}
	const manifests = new Map<string, SnapshotManifest>(), databases = new Map<string, Database>();
	const scopes = new Map<string, Set<string>>();
	const aliases = new Map<ManifestId, ManifestId>(), inherited = new Set<ManifestId>();
	let proofBytes = 0;
	const proofArrays = new WeakSet<readonly string[]>();
	for (const id of ids) {
		const m = await store.read(id);
		const legacy = required.get(id);
		const cursorOnly = legacy && !refs.refs.pairs.has(id) && m.coverage === "paths:" + checksum(canonicalJson([...legacy].sort()));
		if (m.workspaceIdentity !== workspace) throw new Error("快照工作区归属不明");
		if (m.manifestId !== id) {
			if (!selected || m.slimSourceId !== id || !localIds.has(m.manifestId)) throw new Error("旧清单引用不完整");
			aliases.set(id, m.manifestId);
			continue;
		}
		// 同一库可能既有旧快照又有新版写入。已有日志及其基线逐字节保留，禁止给链中端点改写深度。
		const base = store.operationBaseId(m);
		if (base) {
			if (!selected || !localIds.has(base)) throw new Error("操作基线不在所选库内");
			inherited.add(id);
			keep.add(id);
			keep.add(base);
		}
		const indexed = selected && m.scopePaths && store.hasFileIndex(m);
		const paths = m.coverage !== "complete" ? new Set<string>(indexed ? m.scopePaths : []) : refs.refs.scope(m, root);
		if (!paths || (!indexed && (m.scopePaths || (!["complete", empty].includes(m.coverage) && !cursorOnly)))) {
			if (!selected) throw new Error("已有路径快照或无法确定原始范围");
			keep.add(id);
		}
		scopes.set(id, new Set([...(paths ?? []), ...(legacy ?? [])]));
		manifests.set(id, m);
		for (const r of m.roots) {
			if (selected && r.state === "uninitialized" && r.relativeRoot !== "." && !r.treeId &&
				r.objectClosure === inactiveRootClosure(r)) continue;
			if (r.state !== "active" || !r.treeId) throw new Error("根不可用");
			if (r.ignoredPresentPaths.length && !proofArrays.has(r.ignoredPresentPaths)) {
				proofArrays.add(r.ignoredPresentPaths);
				proofBytes += Buffer.byteLength(JSON.stringify(r.ignoredPresentPaths));
				if (proofBytes > 256 * 1024 ** 2) throw new Error("忽略路径证明超出离线核验预算");
			}
			const key = rootStoreId(r);
			const db = databases.get(key) ?? { objects: join(directory, "roots", key, "git", "objects"),
				closures: new Map(), files: new Map(), blobs: new Map(), retained: new Set<string>(), trees: new Map(), subtrees: new Map(), originalTrees: new Set<string>() };
			const entries = store.operationEntries(m, r);
			if (entries) {
				for (const e of entries.values()) db.retained.add(e.objectId);
			} else {
				if ((db.closures.get(r.treeId) ?? r.objectClosure) !== r.objectClosure) throw new Error("同一树的闭包冲突");
				db.closures.set(r.treeId, r.objectClosure);
			}
			databases.set(key, db);
		}
	}
	for (const m of manifests.values()) {
		if (m.slimSourceId && aliases.get(m.slimSourceId) !== m.manifestId) throw new Error("旧清单引用无法核验");
	}
	for (const [id, target] of aliases) if (keep.has(id)) keep.add(target);
	// 拓扑变化只能兼容读取，不能把子根的出现或消失解释成普通文件增删。
	for (const [id, m] of manifests) for (const other of refs.refs.pairs.get(id) ?? []) {
		const peer = manifests.get(other);
		if (!peer || peer.topologyFingerprint !== m.topologyFingerprint || peer.coverage !== m.coverage) {
			if (!selected) throw new Error("检查点拓扑或覆盖范围不一致");
			keep.add(id);
			if (peer) keep.add(other);
		}
	}
	for (const key of await directoryNames(join(directory, "roots"))) {
		if (!databases.has(key) && key !== ".DS_Store") throw new Error("有未归属的 Git 根");
	}
	const hasLegacy = [...manifests].some(([id, m]) => m.coverage === "complete" && !keep.has(id));
	for (const db of databases.values()) await readDatabase(db, git);

	const reader = new HistorySource(source, git);
	const changes = new Map<CheckpointRecord, string>();
	for (const cp of checkpoints) {
		if (!cp.changedPaths.length && !cp.review?.length) continue;
		if (keep.has(cp.beforeManifestId) || keep.has(cp.afterManifestId)) {
			for (const id of [cp.beforeManifestId, cp.afterManifestId]) if (manifests.has(id)) keep.add(id);
			continue;
		}
		try {
			const result = await reader.changes(cp, workspace);
			if (result.archiveOnly) throw new Unresolved("存在只能归档的检查点");
			changes.set(cp, checksum(canonicalJson(result.changes)));
		} catch (error) {
			if (!selected || !(error instanceof Unresolved)) throw error;
			keep.add(cp.beforeManifestId);
			keep.add(cp.afterManifestId);
		}
	}

	// 除日志声明的路径，还保留每对原树的全部净变化（包括老手动屏障、模式和删除）。
	// 游离观察只消去在同拓扑、同路径有相同版本的检查点副本；孤立版本仍保留。
	const witnessed = new Set<string>();
	const keyOf = (m: SnapshotManifest, root: string, e: Entry) =>
		[m.topologyFingerprint, root, e.mode, e.objectId, e.relativePath].join("\0");
	for (const [id, m] of manifests) for (const other of refs.refs.pairs.get(id) ?? []) {
		const peer = manifests.get(other);
		if (!peer || id > other || m.coverage !== "complete" || peer.coverage !== "complete" ||
			peer.topologyFingerprint !== m.topologyFingerprint || (keep.has(id) && keep.has(other))) continue;
		for (const [i, r] of m.roots.entries()) {
			if (!r.treeId) continue;
			const db = databases.get(rootStoreId(r))!;
			const left = db.files.get(r.treeId!)!, right = db.files.get(peer.roots[i]!.treeId!)!;
			const add = (local: string) => {
				const path = r.relativeRoot === "." ? local : r.relativeRoot + "/" + local;
				scopes.get(id)!.add(path); scopes.get(other)!.add(path);
			};
			for (const [p, e] of left) {
				if (!same(e, right.get(p))) add(p);
				else witnessed.add(keyOf(m, r.relativeRoot, e));
			}
			for (const p of right.keys()) if (!left.has(p)) add(p);
		}
	}
	const output = new Map<string, Buffer>(), targets = new Map<ManifestId, SnapshotManifest>();
	const projected = new Map<ManifestId, Map<string, { db: Database; tree: Projection }>>();
	for (const [id] of aliases) output.set(id, await readFile(join(directory, "manifests", id + ".json")));
	let versions = 0, unbound = 0;
	const proofs = new Set<string>();
	for (const [id, m] of manifests) {
		if (keep.has(id)) {
			// 保留原始字节、压缩证明及整棵树；不把归档端点伪装成可恢复的文件范围。
			const bytes = await readFile(join(directory, "manifests", id + ".json"));
			const raw = JSON.parse(bytes.toString("utf8"));
			if (raw.format === "pi-undo:compact-v1") for (const r of raw.manifest.roots) {
				if (!Array.isArray(r.ignoredPresentPaths)) proofs.add(r.ignoredPresentPaths.gzip);
			}
			for (const r of m.roots) {
				if (!r.treeId || inherited.has(m.manifestId)) continue;
				const db = databases.get(rootStoreId(r))!;
				if (db.originalTrees.has(r.treeId!)) continue;
				db.originalTrees.add(r.treeId!);
				for (const oid of db.subtrees.get(r.treeId!)!) db.originalTrees.add(oid);
				for (const e of db.files.get(r.treeId!)!.values()) db.blobs.set(e.objectId, e.size);
			}
			output.set(id, bytes);
			targets.set(m.manifestId, m);
			continue;
		}
		const paths = scopes.get(id)!;
		if (m.coverage === "complete" && !refs.refs.pairs.has(id)) {
			unbound++;
			for (const r of m.roots) if (r.treeId) for (const e of databases.get(rootStoreId(r))!.files.get(r.treeId)!.values()) {
				if (!witnessed.has(keyOf(m, r.relativeRoot, e))) paths.add(r.relativeRoot === "." ? e.relativePath : r.relativeRoot + "/" + e.relativePath);
			}
		}
		if (m.coverage === empty && (paths.size || refs.refs.paths.get(id)?.size)) throw new Error("空快照不能证明文件版本");
		const parts = new Map<string, PathRoot>(), versionsByRoot = new Map<string, Entry[]>();
		const roots = new Map<string, { db: Database; tree: Projection }>();
		const local = fileScopes(m.roots, [...paths].sort());
		for (const r of m.roots) {
			const scope = local.get(r.relativeRoot)!;
			if (!r.treeId) {
				// 保留未初始化子仓库的边界，不创建 Git 树，也不为其子路径签发缺失证明。
				if (scope.length) throw new Error("文件范围落入未初始化的子仓库");
				const root = { ...r, coverage: "none" };
				parts.set(r.relativeRoot, { scope, root: { ...root, ignoreClosure: ignoredPresentClosure(root) } });
				continue;
			}
			const db = databases.get(rootStoreId(r))!;
			const tree = projectTree([...db.files.get(r.treeId!)!.values()], scope, true);
			if (!tree) throw new Error("文件与目录边界不可投影");
			if (m.coverage !== "complete" && tree.treeId !== r.treeId) throw new Error("游标范围未完整覆盖原树");
			parts.set(r.relativeRoot, projectRoot(r, scope, tree));
			versionsByRoot.set(r.relativeRoot, tree.leaves);
			roots.set(r.relativeRoot, { db, tree });
			versions += tree.leaves.length;
		}
		const target = m.coverage === "complete" ? pathManifest(m, parts) : m;
		if (target !== m) output.set(id, Buffer.from(canonicalJson(slimLink(target))));
		// 旧游标的范围仅有摘要，保留原始清单及 ID，不反推范围或增加恢复权。
		output.set(target.manifestId, target === m && !m.scopePaths ? Buffer.from(canonicalJson(m)) : encodeFileVersions(target, versionsByRoot));
		targets.set(m.manifestId, target);
		projected.set(target.manifestId, roots);
	}
	// 先决定每一端的表示，再汇总实体对象的并集。另一个检查点、固定树或孤立对象仍引用的内容不会被扣掉。
	const operations = new Map<ManifestId, Set<string>>(), depths = new Map<ManifestId, number>();
	const bases = new Set<ManifestId>();
	const files = (id: ManifestId) => {
		const entries = new Map<string, Entry>(), objects = new Map<string, string>();
		for (const [root, { db, tree }] of projected.get(id)!) for (const e of tree.leaves) {
			const path = root === "." ? e.relativePath : root + "/" + e.relativePath;
			entries.set(path, e); objects.set(path, db.objects);
		}
		return { entries, objects };
	};
	let logBytes = 0;
	const record = async (a: SnapshotManifest, b: SnapshotManifest) => {
		const depth = (depths.get(a.manifestId) ?? 0) + 1;
		if (depth > MAX_DEPTH || logBytes > 64 * 1024 ** 2 || operations.has(b.manifestId) || bases.has(b.manifestId)) return;
		const left = files(a.manifestId), right = files(b.manifestId);
		const log = await encodeOperations(a.manifestId, b, left.entries, right.entries, (path, file, after) =>
			git.readBlob((after ? right : left).objects.get(path)!, file.objectId), depth, path => operations.get(a.manifestId)?.has(path) ?? false);
		if (!log) return;
		bases.add(a.manifestId);
		depths.set(b.manifestId, depth);
		logBytes += log.bytes.length;
		output.set(b.manifestId, log.bytes);
		operations.set(b.manifestId, new Set(log.steps.filter(needsReplay).map(s => s.path)));
	};
	let previous: { session: string; result: SnapshotManifest } | undefined;
	for (const cp of changes.keys()) {
		const a = targets.get(aliases.get(cp.beforeManifestId) ?? cp.beforeManifestId);
		const b = targets.get(aliases.get(cp.afterManifestId) ?? cp.afterManifestId);
		const prior = previous?.session === cp.sessionIdentity.path ? previous.result : undefined;
		previous = undefined;
		if (!a || !b || !a.scopePaths || !b.scopePaths || a.coverage !== b.coverage || a.topologyFingerprint !== b.topologyFingerprint ||
			!projected.has(a.manifestId) || !projected.has(b.manifestId)) continue;
		// 仅在同一会话、同一范围和全部根闭包相同时桥接旧 ID，并为本轮操作留下深度。
		if (prior && prior.manifestId !== a.manifestId && operations.get(prior.manifestId)?.size &&
			depths.get(prior.manifestId)! + 2 <= MAX_DEPTH && sameWorkspaceSnapshot(prior, a)) await record(prior, a);
		await record(a, b);
		previous = { session: cp.sessionIdentity.path, result: b };
	}
	if (legacyOnly && !hasLegacy && !operations.size) throw new Error("没有可迁移的快照或文件版本");
	for (const [id, roots] of projected) for (const [root, { db, tree }] of roots) {
		const log = operations.get(id);
		for (const e of tree.leaves) {
			if (!log?.has(root === "." ? e.relativePath : root + "/" + e.relativePath)) db.blobs.set(e.objectId, e.size);
		}
		if (!log) for (const [oid, bytes] of tree.trees) db.trees.set(oid, bytes);
	}
	for (const db of databases.values()) for (const tree of db.trees.keys()) db.originalTrees.delete(tree);
	return { workspace, changes, databases, output, targets, operations, inherited, versions, unbound, checkpoints: checkpoints.length, cursors,
		transactions, binding, preserved: keep.size, proofs: [...proofs].sort() };
}

export type FilePlan = Awaited<ReturnType<typeof planHistory>>;
