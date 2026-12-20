import { createReadStream } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";

import { assertCursor, canonicalJson, checksum } from "./encoding.ts";
import type { CheckpointRecord, CursorState, SnapshotManifest } from "./model.ts";
import { isSessionFork } from "./native-object-dedup.ts";
import { checkOperation, reportOperationProgress } from "./operation-context.ts";
import { checkpointFromEntry, isCheckpointChainTrusted, type SessionEntry } from "./session-state.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";

function id(value: unknown): string {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("历史引用格式无效");
	return value;
}

async function exists(path: string) {
	return lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}

async function json(path: string) {
	if ((await regularFile(path)).size > 32n * 1024n * 1024n) throw new Error("历史索引过大");
	return JSON.parse(await readFile(path, "utf8"));
}

function manualChain(barrier: SessionEntry, entries: Map<string, SessionEntry>, positions: Map<string, number>) {
	const data = barrier.data as { manual: { startEntryId: string; beforeManifestId: string } };
	const anchor = data.manual;
	if (Object.keys(data).sort().join() !== "manual,reason" ||
		Object.keys(anchor).sort().join() !== "afterManifestId,beforeManifestId,startEntryId") return false;
	const start = entries.get(anchor.startEntryId);
	const input = start?.data as { schemaVersion?: number; beforeManifestId?: string; inputCapturePending?: boolean } | undefined;
	if (start?.type !== "custom" || start.customType !== "pi-undo:start" || input?.schemaVersion !== 1 ||
		(input.beforeManifestId === undefined ? input.inputCapturePending !== true : input.beforeManifestId !== anchor.beforeManifestId)) return false;
	let node = barrier;
	// 只沿已经读到的父链回溯，不能跨过另一轮、游标或恢复屏障。
	for (let i = 0; node.parentId && i < entries.size; i++) {
		const parent = entries.get(node.parentId);
		if (!parent || parent.customType?.startsWith("pi-undo:") ||
			!(positions.get(parent.id)! < positions.get(node.id)!)) return false;
		if (parent.parentId === start.id) return positions.get(start.id)! < positions.get(parent.id)! && parent.type === "message" &&
			(parent as SessionEntry & { message: { role: string } }).message.role === "user";
		node = parent;
	}
	return false;
}

/** 不按当前分支裁剪。子代理、分叉及归档会话可能引用同一个旧 ID。 */
export class SlimReferences {
	readonly roots: string[] = [];
	readonly paths = new Map<string, Set<string>>();
	readonly protected = new Set<string>();
	readonly legacy = new Set<string>();
	readonly pairs = new Map<string, Set<string>>();
	readonly manual = new Set<string>();
	private readonly owners = new Map<string, string>();
	private readonly workspaces = new Map<string, string>();
	private readonly directories = new Map<string, string>();
	private readonly starts = new Set<string>();
	private readonly files = new Map<string, string>();

	/** 失效库整库回收只核对引用来源，不按可投影路径认领或精简检查点。 */
	constructor(private readonly onRecord?: (root: string, workspace: string | undefined, ids: string[]) => void,
		readonly baseline = false, readonly delta = false, private readonly migration?: {
			checkpoint(root: string, record: CheckpointRecord): void;
			cursor(root: string, workspace: string, cursor: CursorState): void;
		}) {}

	private pair(left: string, right: string) {
		for (const key of [left, right]) {
			const others = this.pairs.get(key) ?? new Set<string>();
			others.add(key === left ? right : left);
			this.pairs.set(key, others);
		}
	}

	private async stamp(path: string) {
		const s = await regularFile(path);
		return [s.dev, s.ino, s.size, s.ctimeNs].join(":");
	}

	private async scanLog(file: string) {
		const stamp = await this.stamp(file);
		const stream = createReadStream(file, { encoding: "utf8" });
		const lines = createInterface({ input: stream, crlfDelay: Infinity });
		const starts = new Map<string, string>();
		const entries = new Map<string, SessionEntry>(), positions = new Map<string, number>();
		const seen = new Set<string>();
		let header: string | undefined, workspace: string | undefined;
		try {
			for await (const line of lines) {
				checkOperation();
				if (!line.trim()) continue;
				const entry = JSON.parse(line);
				if (header === undefined) {
					// 旁置日志也可能是 JSONL。没有合法会话头时只保护引用，不授予精简权限。
					header = entry?.type === "session" && [entry.id, entry.timestamp, entry.cwd].every(v => typeof v === "string")
						? checksum(canonicalJson({ id: entry.id, timestamp: entry.timestamp, cwd: entry.cwd })) : "";
					workspace = header ? entry.cwd : undefined;
				} else if ((this.onRecord || this.delta) && entry?.type === "session") {
					throw new Error("会话头重复，无法确认归属");
				}
				if (this.onRecord) {
					if (entry?.type === "custom" && entry.customType?.startsWith("pi-undo:")) {
						this.onRecord(join(dirname(file), ".pi-undo"), workspace, canonicalJson(entry).match(/[a-f0-9]{64}/g) ?? []);
					}
					continue;
				}
				if (header && typeof entry?.id === "string" && entry.type !== "session") {
					if (entries.has(entry.id)) throw new Error("会话记录 ID 重复");
					positions.set(entry.id, entries.size);
					// 链校验只用父子关系和角色，不保留消息、工具输出及附件。
					const { id, type, parentId, customType } = entry;
					const stub = { id, type, parentId, customType, message: { role: entry.message?.role },
						data: customType === "pi-undo:barrier" || (this.delta && customType === "pi-undo:start") ? entry.data : undefined };
					entries.set(id, stub);
				}
				if (entry?.type !== "custom" || !entry.customType?.startsWith("pi-undo:")) continue;
				const data = entry.data;
				const owner = join(dirname(file), ".pi-undo");
				const compare = this.baseline || this.delta;
				switch (entry.customType) {
					case "pi-undo:checkpoint": {
						const cp = checkpointFromEntry(entry, data.sessionIdentity);
						if (seen.has(cp.checkpointId)) throw new Error("检查点 ID 重复");
						seen.add(cp.checkpointId);
						this.migration?.checkpoint(owner, cp);
						let trusted = !!header && isCheckpointChainTrusted(cp, entry.id, positions, entries);
						// 文件顺序包含分叉。不能仅凭一个更早出现的用户节点授权另一条分支上的投影。
						let ancestor: string | null | undefined = cp.endLeafId;
						while (trusted && ancestor !== cp.userEntryId) {
							const parent: string | null | undefined = ancestor && entries.get(ancestor)?.parentId;
							if (!parent || !ancestor || !positions.has(parent) || positions.get(parent)! >= positions.get(ancestor)!) trusted = false;
							ancestor = parent;
						}
						const paths = [...cp.changedPaths, ...(cp.review ?? []).map(f => f.path)];
						const start = starts.get(cp.startEntryId);
						if (start === cp.beforeManifestId) starts.delete(cp.startEntryId);
						if (this.delta) {
							if (start && start !== cp.beforeManifestId) trusted = false;
							this.pair(cp.beforeManifestId, cp.afterManifestId);
						}
						for (const key of [cp.beforeManifestId, cp.afterManifestId]) {
							if (!cp.writeScope) this.legacy.add(key);
							// 旧记录不授予文件写入权；只在另行核对原文件的模式中认领其范围，且起点必须吻合。
							if (!trusted || (!cp.writeScope && (!compare || start !== cp.beforeManifestId)) ||
								(compare && (!workspace || (this.workspaces.has(key) && this.workspaces.get(key) !== workspace))) ||
								cp.sessionIdentity.headerChecksum !== header || resolve(cp.sessionIdentity.path) !== file ||
								(this.owners.has(key) && this.owners.get(key) !== owner) ||
								paths.length > 8192 || paths.includes(".") || (paths.length && cp.beforeManifestId === cp.afterManifestId)) {
								this.protected.add(key);
								continue;
							}
							this.owners.set(key, owner);
							if (compare) this.workspaces.set(key, workspace!);
							const scope = this.paths.get(key) ?? new Set<string>();
							for (const path of paths) scope.add(path);
							this.paths.set(key, scope);
						}
						break;
					}
					case "pi-undo:start":
						if (starts.has(entry.id)) throw new Error("重复的轮次起点");
						if (data.beforeManifestId !== undefined) starts.set(entry.id, id(data.beforeManifestId));
						break;
					case "pi-undo:cursor": {
						const cursor = assertCursor(data);
						// 离线换库另行核对每一份已提交事务及其精确范围。普通精简仍保护全部游标。
						if (this.migration && workspace && header && cursor.sessionIdentity.headerChecksum === header &&
							resolve(cursor.sessionIdentity.path) === file) {
							this.migration.cursor(owner, workspace, cursor);
							break;
						}
						this.protected.add(cursor.targetManifestId);
						this.protected.add(cursor.rollbackManifestId);
						break;
					}
					case "pi-undo:barrier":
					case "pi-undo:review": {
						const ids = (this.delta ? canonicalJson(entry) : line).match(/[a-f0-9]{64}/g) ?? [];
						const anchor = data?.manual;
						// 只识别旧版明确冻结的手动恢复两端。未知格式、跨日志复用和分支错位均保留。
						if (this.delta && workspace && entry.customType === "pi-undo:barrier" &&
							data?.reason === "settled_capture_failed" && anchor && ids.length === 2 &&
							manualChain(entry, entries, positions) && anchor.beforeManifestId !== anchor.afterManifestId &&
							ids.includes(anchor.beforeManifestId) && ids.includes(anchor.afterManifestId) &&
							ids.every(key => (!this.owners.has(key) || this.owners.get(key) === owner) &&
								(!this.workspaces.has(key) || this.workspaces.get(key) === workspace))) {
							for (const key of ids) {
								this.manual.add(key);
								this.owners.set(key, owner);
								this.workspaces.set(key, workspace);
								if (!this.paths.has(key)) this.paths.set(key, new Set());
							}
							this.pair(anchor.beforeManifestId, anchor.afterManifestId);
							starts.delete(anchor.startEntryId);
						} else for (const m of ids) this.protected.add(m);
						break;
					}
					default: throw new Error("未知的撤销控制记录，无法确认精简范围");
				}
			}
		} finally { lines.close(); stream.destroy(); }
		for (const key of starts.values()) this.starts.add(key);
		if (stamp !== await this.stamp(file)) throw new Error("会话日志在核对期间发生变化");
		this.files.set(file, stamp);
	}

	async scan(sessions: string) {
		await this.readReferences(await this.discover(sessions), join(sessions, "..", "pi-undo-workspaces-v1"));
	}

	/** 先枚举目录。没有失效路径时不必解析全部 JSONL；实际删除前仍要核对目录和日志戳。 */
	async discover(sessions: string, physical?: { excluded: (path: string) => boolean }, includeForks = false) {
		const logs: string[] = [], indexes: string[] = [];
		const visit = async (dir: string, depth: number) => {
			if (depth > 32) throw new Error("会话目录嵌套过深");
			await checkDirectory(dir);
			this.directories.set(dir, String((await lstat(dir, { bigint: true })).ctimeNs));
			for (const item of await readdir(dir, { withFileTypes: true })) {
				checkOperation();
				const path = join(dir, item.name);
				// 物理优化不分析引用，也不进入非标准会话、排除项或链接。
				if (physical && (item.isSymbolicLink() || !item.isDirectory() ||
					(!depth && !/^--.*--$/.test(item.name)) || (item.name !== ".pi-undo" && physical.excluded(item.name)))) continue;
				if (item.isSymbolicLink()) throw new Error("会话目录存在链接，无法确认引用");
				if (item.name === ".pi-undo") {
					await checkDirectory(path);
					const parts = relative(sessions, dir).split(sep);
					// 只认标准分叉；普通精简仍不处理复制了其他日志前缀的分叉。
					const fork = (this.onRecord || physical || this.migration || includeForks) && isSessionFork(parts.slice(1));
					if (/^--.*--$/.test(parts[0]!) && (parts.length === 1 || /^run-\d+$/.test(parts.at(-1)!) || fork)) this.roots.push(path);
					indexes.push(path);
				} else if (item.isDirectory()) await visit(path, depth + 1);
				else if (item.name.endsWith(".jsonl")) logs.push(path);
			}
		};
		await visit(sessions, 0);
		return { logs, indexes };
	}

	async readReferences(sources: { logs: string[]; indexes: string[] }, registry: string) {
		for (const path of sources.indexes) await this.protectIndexes(path);
		for (const path of sources.logs) {
			reportOperationProgress("核对会话引用 " + (this.files.size + 1));
			await this.scanLog(path);
		}
		for (const key of this.starts) this.protected.add(key);
		// 片段合并需要检查点之外的原始版本。无法核验的登记不当作无引用。
		const lineage = join(registry, "file-versions-v1", "lineage-v1");
		if (await exists(lineage)) {
			await checkDirectory(lineage);
			this.directories.set(lineage, String((await lstat(lineage, { bigint: true })).ctimeNs));
		}
		if (this.directories.has(lineage)) for (const name of await directoryNames(lineage)) {
			checkOperation();
			if (!name.startsWith("edge-")) continue;
			const file = join(lineage, name);
			this.files.set(file, await this.stamp(file));
			const { value, digest } = await json(file);
			if (digest !== checksum(canonicalJson(["edge", value.after, value]))) throw new Error("片段版本无法核验");
			if (value.backend !== "git") continue;
			for (const key of [id(value.left), id(value.right)]) {
				if (!this.paths.get(key)?.has(value.path)) this.protected.add(key);
			}
		}
	}

	async checkLogs() {
		for (const [dir, stamp] of this.directories) {
			await checkDirectory(dir);
			if (String((await lstat(dir, { bigint: true })).ctimeNs) !== stamp) throw new Error("会话目录已变化，请重试");
		}
		for (const [file, stamp] of this.files) {
			checkOperation();
			if (stamp !== await this.stamp(file)) throw new Error("会话日志已变化，请重试");
		}
	}

	async protectIndexes(root: string) {
		const index = join(root, "checkpoint-after");
		if (await exists(index)) for (const sub of await directoryNames(index)) {
			for (const name of await directoryNames(join(index, sub))) {
				checkOperation();
				const { checksum: digest, ...item } = await json(join(index, sub, name));
				if (digest !== checksum(canonicalJson(item))) throw new Error("物化索引无法核验");
				this.protected.add(id(item.beforeManifestId));
				this.protected.add(id(item.afterManifestId));
			}
		}
		const cache = join(root, "durable-cache");
		if (await exists(cache) && (await directoryNames(cache)).includes("index.json")) {
			const index = await json(join(cache, "index.json"));
			if (index.schemaVersion !== 1 || !Array.isArray(index.entries)) throw new Error("恢复缓存索引无法核验");
			for (const item of index.entries) {
				this.protected.add(id(item.currentManifestId));
				this.protected.add(id(item.targetManifestId));
			}
		}
	}

	scope(m: SnapshotManifest, root: string) {
		if (m.coverage !== "complete" || (!this.baseline && m.roots.length !== 1) ||
			m.roots.some(r => r.state !== "active" && !(this.migration && r.state === "uninitialized")) ||
			this.protected.has(m.manifestId)) return;
		// 未绑定不是丢弃依据。先留作候选，稍后还需本库检查点两端和现场的逐文件证明。
		if (this.delta && !this.owners.has(m.manifestId) && !this.pairs.has(m.manifestId)) return new Set<string>();
		if (this.owners.get(m.manifestId) !== root ||
			((this.baseline || this.delta) && this.workspaces.get(m.manifestId) !== m.workspaceIdentity)) return;
		return this.paths.get(m.manifestId);
	}
}
