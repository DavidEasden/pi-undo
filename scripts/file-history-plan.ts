import { join } from "node:path";

import { canonicalJson, checksum } from "../src/encoding.ts";
import { encodeFileVersions, fileScopes } from "../src/file-history-index.ts";
import { inventory, type CheckTree, type RunGit } from "../src/git-object-analysis.ts";
import { transactionsSettled } from "../src/global-history-dedup.ts";
import { JournalStore } from "../src/journal.ts";
import { InspectionProofCache, slimLink } from "../src/manifest-storage.ts";
import type { CheckpointRecord, CursorState, ManifestId, SnapshotManifest } from "../src/model.ts";
import { pathManifest, projectRoot, projectTree, treeObjectClosure, type PathRoot } from "../src/path-snapshot.ts";
import { hasValidPlanDigest, type RestorePlan } from "../src/restore-plan.ts";
import { SlimReferences } from "../src/slim-references.ts";
import { rootStoreId, SnapshotStore } from "../src/snapshot-store.ts";
import { checkDirectory, directoryNames, regularFile } from "../src/storage-maintenance.ts";
import { HistorySource } from "./file-history-source.ts";

type Entry = Parameters<CheckTree>[1][number];
type Files = Map<string, Entry>;
const empty = "paths:" + checksum("[]");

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

	async scopes(root: string, workspace: string, ids: Set<string>) {
		const { checkpoints, cursors } = this.at(root);
		if (!checkpoints.length) throw new Error("没有可核验的检查点");
		const byId = new Map(checkpoints.map(cp => [cp.checkpointId, cp]));
		if (byId.size !== checkpoints.length) throw new Error("跨会话检查点 ID 重复");
		for (const cp of checkpoints) {
			if (![cp.beforeManifestId, cp.afterManifestId].every(id => ids.has(id) && this.refs.paths.has(id))) {
				throw new Error("检查点缺少一端或归属不明");
			}
		}
		for (const id of ids) {
			if (this.refs.protected.has(id) || (this.owners.get(id) ?? root) !== root) throw new Error("有受保护或外部会话引用");
		}
		const transactionsRoot = join(root, "transactions"), journal = new JournalStore({ transactionsRoot });
		if (cursors.some(c => c.workspace !== workspace)) throw new Error("游标工作区不符");
		const pending = new Map(cursors.map(c => [c.cursor.opId, c.cursor]));
		if (pending.size !== cursors.length) throw new Error("游标重复");
		const required = new Map<string, Set<string>>();
		for (const id of (await optionalNames(transactionsRoot)).sort()) {
			const dir = join(transactionsRoot, id);
			await checkDirectory(dir);
			for (const file of ["descriptor.json", "restore-plan.json", "state.json"]) await regularFile(join(dir, file));
			const { descriptor: d, state, plan } = await journal.load(id);
			const restore = plan as RestorePlan;
			const cursor = pending.get(id);
			if (state.phase !== "COMMITTED" || !cursor || d.workspaceIdentity !== workspace || d.checksum !== cursor.descriptorChecksum ||
				!hasValidPlanDigest(restore) || restore.currentManifestId !== d.rollbackManifestId || restore.targetManifestId !== d.targetManifestId ||
				canonicalJson(restore.scopePaths) !== canonicalJson(d.scopePaths) ||
				d.action !== cursor.action || d.rollbackManifestId !== cursor.rollbackManifestId || d.targetManifestId !== cursor.targetManifestId ||
				canonicalJson(d.sessionIdentity) !== canonicalJson(cursor.sessionIdentity) || !d.coverage.startsWith("paths:") || d.scopePaths.includes(".")) {
				throw new Error("存在未完成或不可核验的恢复事务");
			}
			pending.delete(id);
			for (const key of [d.targetManifestId, d.rollbackManifestId]) {
				if (!ids.has(key)) throw new Error("游标指向库外清单");
				const paths = required.get(key) ?? new Set<string>();
				for (const path of d.scopePaths) paths.add(path);
				required.set(key, paths);
			}
			if (cursor.action === "undo" && cursor.redoStack.length) {
				const cp = byId.get(cursor.redoStack.at(-1)!);
				if (!cp) throw new Error("重做来源不明");
				for (const path of cp.changedPaths) required.get(d.rollbackManifestId)!.add(path);
			}
		}
		if (pending.size) throw new Error("游标缺少对应事务");
		return { required, checkpoints, cursors: cursors.length };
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
	trees: Map<string, Buffer>;
}

/** 使用清单内的原根身份逐库验树。版本相同但根不同也不能相互代替。 */
async function readDatabase(db: Database, git: RunGit) {
	let count = 0;
	const referenced = new Set<string>();
	const { info } = await inventory(db.objects, new Set(db.closures.keys()), git, 1024, (tree, entries) => {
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
	for (const [id, entry] of info) if (entry.type === "blob" && !referenced.has(id)) db.blobs.set(id, entry.size);
}

function same(a: Entry, b?: Entry) {
	return a.objectId === b?.objectId && a.mode === b.mode && a.size === b.size;
}

export async function planHistory(root: string, source: string, name: string, workspace: string, refs: FileReferences, git: RunGit) {
	const directory = join(source, "stores", name), store = new Source({ storeRoot: source });
	const ids = (await directoryNames(join(directory, "manifests"))).sort().map(file => {
		if (!/^[a-f0-9]{64}\.json$/.test(file)) throw new Error("未知清单");
		return file.slice(0, -5) as ManifestId;
	});
	const { required, checkpoints, cursors } = await refs.scopes(root, workspace, new Set(ids));
	const manifests = new Map<string, SnapshotManifest>(), databases = new Map<string, Database>();
	const scopes = new Map<string, Set<string>>();
	for (const id of ids) {
		const m = await store.read(id);
		const legacy = required.get(id);
		const cursorOnly = legacy && !refs.refs.pairs.has(id) && m.coverage === "paths:" + checksum(canonicalJson([...legacy].sort()));
		if (m.manifestId !== id || m.slimSourceId || m.scopePaths || m.workspaceIdentity !== workspace ||
			(!["complete", empty].includes(m.coverage) && !cursorOnly)) {
			throw new Error("已有路径快照、来源不明或非完整历史");
		}
		const paths = m.coverage !== "complete" ? new Set<string>() : refs.refs.scope(m, root);
		if (!paths) throw new Error("无法确定原始范围");
		scopes.set(id, new Set([...paths, ...(legacy ?? [])]));
		manifests.set(id, m);
		for (const r of m.roots) {
			if (r.state !== "active" || !r.treeId) throw new Error("根不可用");
			const key = rootStoreId(r);
			const db = databases.get(key) ?? { objects: join(directory, "roots", key, "git", "objects"),
				closures: new Map(), files: new Map(), blobs: new Map(), trees: new Map() };
			if ((db.closures.get(r.treeId) ?? r.objectClosure) !== r.objectClosure) throw new Error("同一树的闭包冲突");
			db.closures.set(r.treeId, r.objectClosure);
			databases.set(key, db);
		}
	}
	for (const key of await directoryNames(join(directory, "roots"))) {
		if (!databases.has(key) && key !== ".DS_Store") throw new Error("有未归属的 Git 根");
	}
	for (const db of databases.values()) await readDatabase(db, git);

	const reader = new HistorySource(source, git);
	const changes = new Map<CheckpointRecord, string>();
	for (const cp of checkpoints) {
		if (!cp.changedPaths.length && !cp.review?.length) continue;
		const result = await reader.changes(cp, workspace);
		if (result.archiveOnly) throw new Error("存在只能归档的检查点");
		changes.set(cp, checksum(canonicalJson(result.changes)));
	}

	// 除日志声明的路径，还保留每对原树的全部净变化（包括老手动屏障、模式和删除）。
	// 游离观察只消去在同拓扑、同路径有相同版本的检查点副本；孤立版本仍保留。
	const witnessed = new Set<string>();
	const keyOf = (m: SnapshotManifest, root: string, e: Entry) =>
		[m.topologyFingerprint, root, e.mode, e.objectId, e.relativePath].join("\0");
	for (const [id, m] of manifests) for (const other of refs.refs.pairs.get(id) ?? []) {
		const peer = manifests.get(other);
		if (!peer || peer.topologyFingerprint !== m.topologyFingerprint || peer.coverage !== m.coverage) throw new Error("检查点拓扑或覆盖范围不一致");
		if (id > other || m.coverage === empty) continue;
		for (const [i, r] of m.roots.entries()) {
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
	let versions = 0, unbound = 0;
	for (const [id, m] of manifests) {
		const paths = scopes.get(id)!;
		if (m.coverage === "complete" && !refs.refs.pairs.has(id)) {
			unbound++;
			for (const r of m.roots) for (const e of databases.get(rootStoreId(r))!.files.get(r.treeId!)!.values()) {
				if (!witnessed.has(keyOf(m, r.relativeRoot, e))) paths.add(r.relativeRoot === "." ? e.relativePath : r.relativeRoot + "/" + e.relativePath);
			}
		}
		if (m.coverage === empty && (paths.size || refs.refs.paths.get(id)?.size)) throw new Error("空快照不能证明文件版本");
		const parts = new Map<string, PathRoot>(), versionsByRoot = new Map<string, Entry[]>();
		const local = fileScopes(m.roots, [...paths].sort());
		for (const r of m.roots) {
			const db = databases.get(rootStoreId(r))!, scope = local.get(r.relativeRoot)!;
			const tree = projectTree([...db.files.get(r.treeId!)!.values()], scope, true);
			if (!tree) throw new Error("文件与目录边界不可投影");
			if (m.coverage !== "complete" && tree.treeId !== r.treeId) throw new Error("游标范围未完整覆盖原树");
			parts.set(r.relativeRoot, projectRoot(r, scope, tree));
			versionsByRoot.set(r.relativeRoot, tree.leaves);
			for (const e of tree.leaves) db.blobs.set(e.objectId, e.size);
			for (const [oid, bytes] of tree.trees) db.trees.set(oid, bytes);
			versions += tree.leaves.length;
		}
		const target = m.coverage === "complete" ? pathManifest(m, parts) : m;
		if (target !== m) output.set(id, Buffer.from(canonicalJson(slimLink(target))));
		// 旧游标的范围仅有摘要，保留原始清单及 ID，不反推范围或增加恢复权。
		output.set(target.manifestId, target === m ? Buffer.from(canonicalJson(m)) : encodeFileVersions(target, versionsByRoot));
		targets.set(m.manifestId, target);
	}
	return { workspace, changes, databases, output, targets, versions, unbound, checkpoints: checkpoints.length, cursors };
}

export type FilePlan = Awaited<ReturnType<typeof planHistory>>;
