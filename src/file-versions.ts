import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { renamePrivate as rename, unlinkPrivate as unlink } from "./platform-fs.ts";
import { basename, dirname, join } from "node:path";
import { fsyncDirectory, stageJsonReplacement } from "./atomic-fs.ts";
import type { BashLaunch } from "./bash-handoff.ts";
import { canonicalJson, checksum, validWriteToken } from "./encoding.ts";
import type { PathVersion } from "./model.ts";
import { canSyncVersionShards, syncVersionShards } from "./native-sync.ts";
import { isUnconfirmedExit, operationHasUnconfirmedExit, rethrowOperationFailure } from "./operation-context.ts";
import { assertNoSymlinkParents, relativeSafePath } from "./path-safety.ts";
import { mapConcurrentOrdered } from "./snapshot-store.ts";
import { FragmentLineage, type OriginReader } from "./fragment-lineage.ts";
import { FRAGMENT_BYTES, TextFragments, transplant } from "./text-fragments.ts";
import type { FileImage } from "./session-file-writes.ts";
import { WorkspaceLock } from "./workspace-lock.ts";

const fingerprint = (image: FileImage | null) => image === null ? "absent" : checksum(image.bytes);
const token = (digest: string) => digest + ":" + randomUUID();

const SHARD_CONCURRENCY = 16;

// 只绑定文件对象，不把 mtime、ctime、长度当作身份。目录身份已经由分片键限定。
function stampKey(stamp?: string) {
	const id = stamp?.split("/")[1]?.split(":", 3).join(":");
	return id && /^\d+:\d+:-?\d+$/.test(id) ? checksum(id) : undefined;
}

type VisitOptions<T> = {
	allowMissingDirectory?: boolean;
	confirmDurability?: boolean;
	readOnly?: boolean;
	bind?: (item: T) => string | undefined | Promise<string | undefined>;
};

/** 分片仍使用 v1 的真实目录身份、JSON 和校验和；调用方持范围锁直到批量发布完毕。 */
export class FileVersions {
	readonly lineage: FragmentLineage;
	private readonly lines: TextFragments;
	private readonly points: TextFragments;
	private readonly publication: WorkspaceLock;
	constructor(private readonly directory: string, private readonly workspace: string) {
		this.publication = new WorkspaceLock({ lockRoot: join(dirname(directory), "version-locks-v1") });
		this.lineage = new FragmentLineage(directory);
		this.lines = new TextFragments(directory);
		this.points = new TextFragments(directory, "points");
	}

	/** 已核验的旁置工作树与独立在该目录启动的窗口共用真实父目录分片；不授予跨目录撤销权。 */
	forWorkspace(workspace: string): FileVersions { return new FileVersions(this.directory, workspace); }

	private async identity(path: string) {
		const file = await lstat(join(this.workspace, path), { bigint: true }).catch(error => {
			if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
		});
		return file?.isFile() && file.ino ? checksum(`${file.dev}:${file.ino}:${file.birthtimeNs}`) : undefined;
	}

	private async visit<T extends { path: string }>(changes: readonly T[],
		update: (item: T, head: string | undefined, binding?: string) => string | undefined,
		options: VisitOptions<T> = {}) {
		if (!changes.length) return;
		// 同根的不同文件可同时执行，但同一目录的版本头共享 JSON；只串行化分片读改写。
		// 父子根的 Bash 持整根发布租约；同根的恢复也可能与另一文件更新同一分片。
		const visit = () => this.visitLocked(changes, update, options);
		if (options.readOnly) return visit();
		return this.publication.withLock("versions:" + this.workspace.normalize("NFC").toUpperCase().normalize("NFC"), visit);
	}

	private async visitLocked<T extends { path: string }>(changes: readonly T[],
		update: (item: T, head: string | undefined, binding?: string) => string | undefined,
		options: VisitOptions<T>) {
		await assertNoSymlinkParents(this.workspace, changes.map((c) => c.path));
		const dirs = new Map<string, T[]>();
		for (const c of changes) {
			const path = relativeSafePath(this.workspace, c.path);
			const d = dirname(join(this.workspace, path));
			const group = dirs.get(d) ?? []; group.push(c); dirs.set(d, group);
		}
		if (await mkdir(this.directory, { recursive: true, mode: 0o700 })) await fsyncDirectory(dirname(this.directory));
		const resolved = await mapConcurrentOrdered([...dirs], SHARD_CONCURRENCY, async ([dir, group]) => {
			const stat = await lstat(dir, { bigint: true }).catch((error) => {
				if (options.allowMissingDirectory && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
				throw error;
			});
			if (stat === undefined) return;
			if (!stat.isDirectory() || stat.ino === 0n) throw new Error("不能证明版本索引的父目录身份");
			return { id: checksum(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`), group };
		});
		const shards = new Map<string, T[]>();
		for (const shard of resolved) {
			if (!shard) continue;
			const existing = shards.get(shard.id);
			if (existing) for (const item of shard.group) existing.push(item);
			else shards.set(shard.id, shard.group);
		}
		const grouped = !options.readOnly && shards.size >= 8 && shards.size <= 64 && await canSyncVersionShards(this.directory);
		const binding = grouped ? await lstat(this.directory, { bigint: true }) : undefined;
		const sameIndex = async () => {
			if (!binding) return true;
			const now = await lstat(this.directory, { bigint: true });
			return now.isDirectory() && binding.ino !== 0n && now.dev === binding.dev && now.ino === binding.ino &&
				now.birthtimeNs === binding.birthtimeNs && await realpath(this.directory) === this.directory;
		};
		const checkIndex = async () => { if (!await sameIndex()) throw new Error("版本索引目录绑定已变化"); };
		if (grouped) await checkIndex();
		const staged = new Map<string, string>();
		const deferred: { file: string; temporary: string; mode: number; value: unknown; digest: string }[] = [];
		let directoryNeedsSync = false, stopped = true;
		try {
			await mapConcurrentOrdered([...shards], SHARD_CONCURRENCY, async ([id, group]) => {
				const file = join(this.directory, id + ".json");
				const { heads, bindings, mode } = await readHeads(file, id);
				let dirty = false;
				for (const item of group) {
					const key = checksum(basename(item.path).normalize("NFC").toUpperCase().normalize("NFC"));
					const next = update(item, heads[key], bindings[key]);
					if (next === undefined || next === heads[key]) continue;
					const binding = !next.startsWith("absent:") ? await options.bind?.(item) : undefined;
					if (binding) bindings[key] = binding;
					else delete bindings[key];
					heads[key] = next;
					dirty = true;
				}
				if (dirty) {
					const record = { schemaVersion: 1, id, heads, ...(Object.keys(bindings).length ? { bindings } : {}) };
					const value = { ...record, checksum: checksum(canonicalJson(record)) };
					const temporary = await stageJsonReplacement(file, value, mode, !grouped);
					staged.set(file, temporary);
					if (grouped) deferred.push({ file, temporary, mode, value, digest: checksum(canonicalJson(value)) });
				}
			});
			if (deferred.length) await checkIndex();
			if (deferred.length && !await syncVersionShards(this.directory, deferred)) {
				await checkIndex();
				// 明确不支持时使用原路径重新暂存且逐个刷盘，绝不直接 rename 未获回执的 inode。
				await mapConcurrentOrdered(deferred, SHARD_CONCURRENCY, async ({ file, temporary, mode, value }) => {
					await unlink(temporary);
					staged.delete(file);
					staged.set(file, await stageJsonReplacement(file, value, mode));
				});
			}
			if (grouped) await checkIndex();
			// 全批核验、各临时 inode 刷盘以后才发布；失败时等待已开始的 rename 全部结束再放锁。
			await mapConcurrentOrdered([...staged], SHARD_CONCURRENCY, async ([file, temporary]) => {
				await rename(temporary, file);
				staged.delete(file);
				directoryNeedsSync = true;
			});
			// 重放时头可能已到目标，但上一次目录同步失败；确认目录耐久后才能提交事务。
			if (options.confirmDurability) directoryNeedsSync = true;
		} catch (error) {
			stopped = !isUnconfirmedExit(error);
			throw error;
		} finally {
			const bound = !grouped || await sameIndex().catch(() => false);
			if (staged.size && bound && stopped && !operationHasUnconfirmedExit()) {
				await Promise.allSettled([...staged.values()].map((temporary) => unlink(temporary)));
			}
			if (directoryNeedsSync) {
				if (!bound) throw new Error("版本发布后索引目录绑定变化");
				await fsyncDirectory(this.directory);
			}
		}
	}

	/** 乐观读不占发布锁；必须在取得目标租约后再核对，不能仅凭字节一致跳过版本检查。 */
	async head(path: string): Promise<string | undefined> {
		return (await this.readHead(path)).head;
	}

	/** 发布时仍要比对真实版本头；只有启动时的文件身份相符，才能把旧头用作写前版本。 */
	async readHead(path: string, stamp?: string) {
		let head: string | undefined, binding: string | undefined;
		await this.visit([{ path }], (_, value, id) => { head = value; binding = id; return undefined; },
			{ readOnly: true, allowMissingDirectory: true });
		return { head, binding, continuous: !binding || binding === stampKey(stamp) };
	}

	/** 只有看到真实输出后才发布启动时预留的版本。后退出的前驱不得再次推进版本头。 */
	async publishBash(writes: readonly BashLaunch[], verified?: ReadonlyMap<string, { stamp: string }>) {
		await this.visit(writes, (write, head) => {
			if ((head ?? null) !== write.head || !validWriteToken(write.after)) throw new Error("Bash 写入版本已变化");
			return write.after;
		}, { bind: w => stampKey(verified?.get(w.path)?.stamp ?? w.stamp) ?? this.identity(w.path) });
	}

	async record(writes: readonly { path: string; before: FileImage | null; after: FileImage; stamp?: string; collapse?: PathVersion }[]): Promise<Map<string, PathVersion>> {
		const versions = new Map<string, PathVersion>();
		await this.visit(writes, (write, head, binding) => {
			const digest = fingerprint(write.before);
			const continuous = !binding || binding === stampKey(write.stamp);
			const before = continuous && head?.startsWith(digest + ":") ? head : token(digest);
			const after = write.collapse?.after === before ? write.collapse.before : token(fingerprint(write.after));
			versions.set(write.path, { path: write.path, before, after });
			return after;
		}, { bind: w => stampKey(w.stamp) });
		// 只并行写互不相交的片段旁表。大小写别名、版本回折等共用端点的批次仍按原顺序继承身份。
		const endpoints = new Set<string>();
		for (const edge of versions.values()) { endpoints.add(edge.before); endpoints.add(edge.after); }
		const independent = endpoints.size === 2 * writes.length;
		const directories = independent && writes.length > 1 ? new Set<string>() : undefined;
		try {
			await mapConcurrentOrdered(writes, independent ? SHARD_CONCURRENCY : 1, async write => {
				const edge = versions.get(write.path)!;
				if (!write.before || write.before.mode !== write.after.mode || write.before.bytes.length > FRAGMENT_BYTES ||
					write.after.bytes.length > FRAGMENT_BYTES) return;
				if (write.before.bytes.includes(10) || write.after.bytes.includes(10)) {
					await this.lines.track(edge.before, edge.after, write.before.bytes, write.after.bytes, directories);
				}
				if (Math.max(write.before.bytes.length, write.after.bytes.length) > 1) {
					await this.points.track(edge.before, edge.after, write.before.bytes, write.after.bytes, directories);
				}
			});
		} finally {
			// 只合并同一目录的名字同步；所有文件仍在发布前单独刷盘，失败也等待在途任务退出。
			if (directories) for (const directory of directories) await fsyncDirectory(directory);
		}
		return versions;
	}

	/** 外部手改没有自己的版本头。只允许以仍在生效的原始版本为基准，不能越过失效或其他窗口的版本。 */
	async mergeExternal(edge: PathVersion, source: FileImage, live: FileImage, target: FileImage) {
		if (source.mode !== live.mode || source.mode !== target.mode || source.bytes.equals(live.bytes) ||
			!edge.before.startsWith(checksum(source.bytes) + ":") || !edge.after.startsWith(checksum(target.bytes) + ":") ||
			await this.head(edge.path) !== edge.before) return;
		// 整行无法分离的格式化（如等号两侧加空格）再按 Unicode 码点尝试，仍要求唯一对齐和逐字节逆向验证。
		for (const table of [this.lines, this.points]) {
			const merged = await table.mergeExternal(edge, source.bytes, target.bytes, live.bytes);
			if (!merged) continue;
			const after = token(checksum(merged.bytes));
			await table.save(after, merged.ids);
			return { image: { mode: live.mode, bytes: merged.bytes }, version: { ...edge, after } };
		}
	}

	/** 调用方持恢复栅栏；这里只暂存不可变的片段身份，版本头仍由原事务提交。 */
	async rebase(edge: PathVersion, live: FileImage, target: FileImage, action: "undo" | "redo", readOrigin: OriginReader) {
		const { head, binding } = await this.readHead(edge.path);
		// 同头冲突代表文件已被替换，不能借相同字节或旧片段身份绕过保护。
		if (head === edge.before || (binding && binding !== await this.identity(edge.path))) return;
		if (!head || live.mode !== target.mode || !head.startsWith(checksum(live.bytes) + ":") || !edge.after.startsWith(checksum(target.bytes) + ":")) return;
		const candidates = [];
		for (const table of [this.lines, this.points]) {
			const units = table.units(live.bytes), goal = table.units(target.bytes);
			if (!units || !goal) continue;
			const [from, to, current] = await Promise.all([edge.before, edge.after, head].map(v => table.load(v)));
			if (!from || !to || !current) continue;
			const result = transplant(from, to, current, goal, units);
			if (!result || table.units(result.bytes)?.length !== result.ids.length) continue;
			const exact = result.ids.length === to.length && result.ids.every((v, i) => v === to[i]);
			candidates.push({ table, ...result, exact });
		}
		const first = candidates[0];
		if (first && candidates.some(c => !c.bytes.equals(first.bytes))) return;
		// 合成头即便字节没变也必须进入 WAL；否则下一窗口会把已撤销的中间值复活。
		let traced;
		try { traced = await this.lineage.resolve(edge, action, head, live, readOrigin); }
		catch (error) { rethrowOperationFailure(error); return; }
		if (traced) {
			// 对旧的非重叠片段，原身份算法有时比槽重放更精细，但同样要保留版本开关。
			if (traced.bytes && first && !first.bytes.equals(traced.bytes)) return;
			const bytes = traced.bytes ?? first?.bytes;
			if (!bytes) return;
			const after = token(checksum(bytes));
			await this.lineage.select(after, traced.selection);
			for (const c of candidates) await c.table.save(after, c.ids);
			return { image: { bytes, mode: live.mode }, version: { path: edge.path, before: head, after } };
		}
		if (!first) return;
		const after = candidates.every(c => c.exact) && first.bytes.equals(target.bytes) ? edge.after : token(checksum(first.bytes));
		for (const c of candidates) await c.table.save(after, c.ids);
		return { image: { bytes: first.bytes, mode: live.mode }, version: { path: edge.path, before: head, after } };
	}

	/** 不明工具的变动不能获得撤销权，也不能让旧所有者借同内容复现而重新获权。 */
	async invalidate(paths: readonly string[], candidates?: ReadonlySet<string>) {
		const heads = new Map<string, { previous?: string; invalid: string }>();
		await this.visit(paths.map((path) => ({ path })), (v, head) => {
			const witness = candidates?.has(v.path);
			if (!head && !witness) return undefined;
			const invalid = token(checksum(randomUUID()));
			if (witness) heads.set(v.path, { previous: head, invalid });
			return invalid;
		}, { allowMissingDirectory: true });
		return heads;
	}

	async conflicts(versions: readonly PathVersion[], allowTarget = false, journalReplay = false): Promise<string[]> {
		const conflicts: string[] = [], check: { path: string; binding: string }[] = [];
		await this.visit(versions, (v, head, binding) => {
			if (head !== v.before && (!allowTarget || head !== v.after)) conflicts.push(v.path);
			else if (binding && !journalReplay) check.push({ path: v.path, binding });
			return undefined;
		}, { readOnly: true });
		// 恢复日志可能已经安装了目标 inode，现场由事务自己的隔离材料核验。
		await mapConcurrentOrdered(check, SHARD_CONCURRENCY, async ({ path, binding }) => {
			if (await this.identity(path) !== binding) conflicts.push(path);
		});
		return conflicts.sort();
	}

	async advance(versions: readonly PathVersion[]): Promise<void> {
		await this.visit(versions, (v, head) => {
			if (head !== v.before && head !== v.after) throw new Error(`文件写入版本已变化：${v.path}`);
			return v.after;
		}, { confirmDurability: true, bind: v => this.identity(v.path) });
	}
}

async function readHeads(file: string, id: string): Promise<{ heads: Record<string, string>; bindings: Record<string, string>; mode: number }> {
	const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	if (handle === undefined) return { heads: {}, bindings: {}, mode: 0o600 };
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("文件版本索引不是普通文件");
		const { checksum: hash, ...record } = JSON.parse(await handle.readFile("utf8"));
		if (record.schemaVersion !== 1 || record.id !== id || !record.heads || typeof record.heads !== "object" ||
			Array.isArray(record.heads) || checksum(canonicalJson(record)) !== hash ||
			Object.entries(record.heads).some(([key, v]) => !/^[a-f0-9]{64}$/.test(key) || !validWriteToken(v))) throw new Error("文件版本索引校验失败");
		const bindings = record.bindings ?? {};
		if (typeof bindings !== "object" || Array.isArray(bindings) || Object.entries(bindings).some(([key, value]) =>
			!Object.hasOwn(record.heads, key) || typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))) throw new Error("文件身份索引校验失败");
		return { heads: record.heads, bindings, mode: stat.mode & 0o7777 };
	} finally { await handle.close(); }
}
