import { readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { fsyncDirectory, writeJsonAtomic } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { MiB, type Source } from "./git-object-analysis.ts";
import { deltaStats, type DeltaBoundary } from "./history-delta.ts";
import type { SnapshotManifest } from "./model.ts";
import type { Candidate, RootPlan } from "./slim-root.ts";
import { bytes, regularFile } from "./storage-maintenance.ts";

export const DELTA_PENDING = "delta-pending-v1.json";

interface Pending {
	store: string;
	switches: (DeltaBoundary & { target: string })[];
	objects: string[];
}

function key(source: Source) {
	return source.kind + ":" + source.hash;
}

export function deltaReport(stats: ReturnType<typeof deltaStats>) {
	return ["检查点文件原始大小（按对象去重）：变动或待确认 " + bytes(stats.changed) + "，未变 " + bytes(stats.unchanged),
		"迁移含未绑定 " + stats.unbound + "、手动边界 " + stats.manual + " 份",
		"受保护引用或固定的清单 " + stats.guarded + " 份",
		"估算净释放分配量 " + bytes(stats.allocated) + (stats.uncertain ? "（另有 " + stats.uncertain + " 个库无法估算）" : ""),
		stats.unmeasured && "另有 " + stats.unmeasured + " 个多根或超限库未统计对象大小",
		stats.pending && "续办中断的迁移 " + stats.pending + " 个库",
		stats.indexes && "其中 " + stats.indexes + " 个库仅恢复包索引，完成后须重新预演并确认"].filter(Boolean).join("，");
}

/** 确认码约束全局预演；每个库重新取锁后仍需逐项核对，不能按预演中的路径删除。 */
export class DeltaMigration {
	readonly links = new Map<string, string>();
	readonly stats = deltaStats();
	readonly previous: DeltaBoundary[] = [];
	private pending?: Pending;
	private path = "";
	private store = "";
	private approved?: Pending;
	private original?: string;
	constructor(private readonly approvals: Map<string, string>, private readonly execute: boolean,
		private readonly available: () => Promise<boolean>) {}

	async load(directory: string) {
		this.store = checksum(directory);
		this.path = join(directory, DELTA_PENDING);
		const file = await regularFile(this.path).catch(e => { if (e.code !== "ENOENT") throw e; });
		if (!file) return;
		if (file.nlink !== 1n || file.size > 32n * BigInt(MiB)) throw new Error("增量迁移记录无效");
		const raw = await readFile(this.path, "utf8");
		this.original = checksum(raw);
		const { data, digest } = JSON.parse(raw) as { data: Pending; digest: string };
		if (digest !== checksum(canonicalJson(data)) || data.store !== this.store ||
			!Array.isArray(data.switches) || !data.switches.length || !Array.isArray(data.objects) ||
			data.objects.some(k => !/^(?:loose|pack):[0-9a-f]{40}$/.test(k)) ||
			new Set(data.switches.map(b => b.id)).size !== data.switches.length) throw new Error("增量迁移记录损坏");
		for (const b of data.switches) {
			if (![b.id, b.target, b.topology, b.closure].every(s => /^[a-f0-9]{64}$/.test(s)) ||
				!/^[a-f0-9]{40}$/.test(b.tree)) throw new Error("增量迁移边界无效");
			const link = this.links.get(b.id);
			if (link && link !== b.target) throw new Error("已切换的增量映射不匹配");
			if (link) this.previous.push(b);
		}
		this.pending = data;
		this.stats.pending++;
	}

	get switched() { return !!this.pending && this.previous.length === this.pending.switches.length; }
	get resuming() { return !!this.pending; }

	async recheck(protectedIds: Set<string>) {
		if (!await this.available() || (this.pending ?? this.approved)?.switches.some(b => protectedIds.has(b.id))) {
			throw new Error("增量迁移引用已变化");
		}
		const stat = await regularFile(this.path).catch(e => { if (e.code !== "ENOENT") throw e; });
		if (stat ? !this.original || stat.nlink !== 1n || checksum(await readFile(this.path)) !== this.original : !!this.original) {
			throw new Error("增量迁移记录已变化");
		}
	}

	/** 不捎带删除原有孤立对象。中断后仅限原批次，并且仍必须通过完整可达性和包校验。 */
	restrict(plan: RootPlan) {
		const allowed = this.pending && new Set(this.pending.objects);
		const orphans = new Set(plan.orphans);
		const remove = plan.remove.filter(s => allowed ? allowed.has(key(s)) : !orphans.has(s));
		const reclaimed = remove.reduce((sum, s) => sum + s.bytes, 0);
		plan.retained += plan.reclaimed - reclaimed;
		plan.reclaimed = reclaimed;
		plan.remove = remove;
		plan.orphans = [];
		plan.orphan = 0;
	}

	confirmIndexes(files: string[]) {
		if (!this.switched || files.length !== 1 || !this.pending!.objects.includes("pack:" + files[0]!.slice("pi-undo-slim-".length, -4))) {
			throw new Error("暂存索引不属于已确认的增量迁移");
		}
		this.stats.indexes++;
		this.confirm(files);
	}

	private confirm(value: unknown) {
		const digest = checksum(canonicalJson([this.original ?? null, value]));
		if (!this.execute) this.approvals.set(this.store, digest);
		else if (this.approvals.get(this.store) !== digest) throw new Error("迁移计划发生变化，请重新预演");
	}

	plan(candidates: Candidate[], manifests: SnapshotManifest[], plan: RootPlan) {
		if (!manifests.length && !this.pending) return;
		const sources = new Map(candidates.map(c => [c.source.manifestId, c.source]));
		const switches = manifests.map(m => {
			const source = sources.get(m.slimSourceId!)!;
			const root = source.roots[0]!;
			return { id: source.manifestId, target: m.manifestId, tree: root.treeId!, closure: root.objectClosure,
				topology: source.topologyFingerprint };
		}).sort((a, b) => a.id.localeCompare(b.id));
		const objects = plan.remove.map(key).sort();
		if (this.pending) {
			const expected = this.pending.switches.filter(b => !this.links.has(b.id));
			if (canonicalJson(expected) !== canonicalJson(switches)) throw new Error("中断前的投影已变化");
		}
		const data = { store: this.store, switches, objects };
		this.confirm(data);
		if (!this.pending) this.approved = data;
	}

	/** 只记原树校验值、切换目标和来源标识，不保存文件内容、绝对路径或可直接执行的删除名单。 */
	async begin() {
		if (!this.approved) return;
		const data = this.approved;
		const body = canonicalJson(data);
		if (Buffer.byteLength(body) > 31 * MiB) throw new Error("迁移记录超出预算");
		const value = { data, digest: checksum(body) };
		await writeJsonAtomic(this.path, value);
		this.original = checksum(canonicalJson(value));
		if (checksum(await readFile(this.path)) !== this.original) throw new Error("增量迁移记录发布失败");
	}

	async finish() {
		if (!this.original || this.original !== checksum(await readFile(this.path))) throw new Error("迁移记录已变化");
		await unlink(this.path);
		await fsyncDirectory(dirname(this.path));
	}
}
