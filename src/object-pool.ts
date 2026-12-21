import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { fsyncDirectory, fsyncStagedGitFile, writeJsonAtomic } from "./atomic-fs.ts";
import { checkOperation, operationHasUnconfirmedExit, rethrowOperationFailure } from "./operation-context.ts";
import { logicalPath, renamePrivate, unlinkPrivate } from "./platform-fs.ts";
import { cloneForSharing, nativeVolumeAction, volumeCapabilities, type VolumeCapabilities } from "./volume-capabilities.ts";
import { WorkspaceLock } from "./workspace-lock.ts";

const POOL = ".pi-undo-cas-v1";
const STORE = /^[a-f0-9]{64}$/;
const GIT = /^[a-f0-9]{40}$/;
const locks = new WorkspaceLock({ acquireTimeoutMs: 2000 });
const STAGE = /^\.stage-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function isSessionFork(parts: string[]) {
	return parts.length === 2 && parts[1] === "forks" &&
		/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(parts[0]!);
}

/** 地址只定位同后端的候选，绝不以同名代替字节核验。只接受标准会话、子运行和分叉。 */
function address(sessions: string, directory: string, id: string) {
	const parts = relative(sessions, directory).split(sep);
	if (!/^--.+--$/.test(parts.shift() ?? "") || parts.some(p => !p || p === ".." || p === "." || /[\\/:\0]/.test(p))) return;
	const marker = parts.indexOf(".pi-undo");
	const child = parts.slice(0, marker);
	if (marker < 0 || child.length && !/^run-\d+$/.test(child.at(-1)!) && !isSessionFork(child)) return;
	const db = parts.slice(marker + 1).join("/");
	if (GIT.test(id) && /^stores\/[a-f0-9]{64}\/roots\/[a-f0-9]{64}\/git\/objects$/.test(db)) return join(directory, id.slice(0, 2), id.slice(2));
	if (STORE.test(id) && /^files-v1\/stores\/[a-f0-9]{64}\/blobs$/.test(db)) return join(directory, id);
}

async function stat(file: string) {
	return lstat(file, { bigint: true }).catch(error => { if (error.code !== "ENOENT") throw error; return undefined; });
}

function owned(s: BigIntStats) {
	return !!s.ino && (!process.getuid || s.uid === BigInt(process.getuid()) && !(s.mode & 0o7022n));
}

async function directory(path: string, device: bigint, create = false) {
	if (create) await mkdir(path, { mode: 0o700 }).catch(e => { if (e.code !== "EEXIST") throw e; });
	const s = await stat(path);
	if (!s?.isDirectory() || s.dev !== device || !owned(s) || await realpath(path) !== path) throw new Error("共享目录身份无效");
}

function same(a: BigIntStats, b: BigIntStats | undefined, allowLinkChange = false) {
	return b?.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
		a.uid === b.uid && a.gid === b.gid && a.mtimeNs === b.mtimeNs &&
		(a.nlink === b.nlink ? a.ctimeNs === b.ctimeNs : allowLinkChange);
}

async function digest(file: string, expected: BigIntStats) {
	const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		if (!same(expected, await handle.stat({ bigint: true }))) throw new Error("共享对象打开期间已变化");
		const hash = createHash("sha256");
		for await (const chunk of handle.createReadStream({ autoClose: false })) { checkOperation(); hash.update(chunk); }
		if (!same(expected, await handle.stat({ bigint: true }))) throw new Error("共享对象读取期间已变化");
		return hash.digest("hex");
	} finally { await handle.close(); }
}

/** 只认可指定地址下与池中对象同一身份的名字，不放宽其他多链接文件的回收限制。
 * 换库时旧库可能处在隔离区或 switching，仍用同一份池身份核验。 */
export async function managedSlot(file: string, s: BigIntStats) {
	if (!s.isFile() || s.nlink < 2n || !owned(s)) return;
	const marker = sep + ".pi-undo" + sep, pos = file.lastIndexOf(marker);
	if (pos < 0) return;
	const prefix = file.slice(0, pos), offset = prefix.lastIndexOf(sep + "sessions" + sep + "--");
	if (offset < 0) return;
	const root = prefix.slice(0, offset + 1 + "sessions".length);
	const [project, ...child] = relative(root, prefix).split(sep);
	if (!/^--.+--$/.test(project!) || child.length && !/^run-\d+$/.test(child.at(-1)!) && !isSessionFork(child)) return;
	const local = logicalPath(file.slice(pos + marker.length));
	const git = /^(?:stores\/(?:[a-f0-9]{64}|\.retired-[a-f0-9]{64}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})|\.file-history-[0-9a-f]{24}\/(?:stores\/[a-f0-9]{64}|switching))\/roots\/[a-f0-9]{64}\/git\/objects\/([a-f0-9]{2})\/([a-f0-9]{38})$/.exec(local);
	const id = git ? git[1]! + git[2]! : /^files-v1\/stores\/[a-f0-9]{64}\/blobs\/([a-f0-9]{64})$/.exec(local)?.[1];
	if (!id) return;
	const shard = join(root, POOL, id.slice(0, 2)), slot = join(shard, id);
	if (!same(s, await stat(slot))) return;
	await directory(shard, s.dev);
	await directory(dirname(file), s.dev);
	return slot;
}

/** 整库隔离删除后仅复查本次核验过的池名字，不递归删除对象池。 */
export type ManagedSlots = Map<string, { dev: bigint; ino: bigint }>;

export async function managedDigest(file: string, s: BigIntStats, slots?: ManagedSlots) {
	const slot = await managedSlot(file, s);
	if (!slot) return;
	slots?.set(slot, { dev: s.dev, ino: s.ino });
	return digest(file, s);
}

async function releaseLast(slot: string, expected: { dev: bigint; ino: bigint }) {
	const last = await stat(slot);
	if (last?.isFile() && last.dev === expected.dev && last.ino === expected.ino && last.nlink === 1n) {
		await directory(dirname(slot), last.dev);
		if (!same(last, await stat(slot))) return;
		await unlinkPrivate(slot);
		await fsyncDirectory(dirname(slot));
	}
}

export async function releaseSlots(slots: ManagedSlots) {
	for (const [slot, expected] of slots) {
		// 整库已经提交删除；清理失败留给后续空闲抽查，不把成功的切换报告为失败。
		try { await locks.withLock("cas:" + dirname(slot), () => releaseLast(slot, expected)); }
		catch (error) { rethrowOperationFailure(error); }
	}
}

/** 只解除已核验的本库名字。最后一个会话释放后，池的单链接也可删除。 */
export async function dropManaged(file: string, expected: BigIntStats, slot: string) {
	await locks.withLock("cas:" + dirname(slot), async () => {
		// 同一轮清理可能已移除其他根中的同一对象，导致链接数和 ctime 一起变化。
		// 只在锁内接纳这种变化，并重新核对池名、本库名字和完整的新身份戳。
		const live = await stat(file);
		if (!live || !same(expected, live, true) || await managedSlot(file, live) !== slot || !same(live, await stat(file))) {
			throw new Error("共享对象已变化");
		}
		checkOperation();
		await unlinkPrivate(file);
		await releaseLast(slot, expected);
	});
}

/** 手动移除会话或进程在暂存后中断时，不需要重建全局引用表。每次空闲只抽查一个分片。 */
export async function sweepPoolShard(sessions: string) {
	if (basename(sessions) !== "sessions" || await realpath(sessions) !== sessions) return;
	const pool = join(sessions, POOL), base = await stat(pool);
	if (!base?.isDirectory()) return;
	await directory(pool, base.dev);
	const shards = (await readdir(pool)).filter(n => /^[a-f0-9]{2}$/.test(n));
	const prefix = shards[Math.floor(Math.random() * shards.length)];
	if (!prefix) return;
	const shard = join(pool, prefix);
	await locks.withLock("cas:" + shard, async () => {
		await directory(shard, base.dev);
		const entries = await readdir(shard);
		let changed = false, cursor = Math.floor(Math.random() * entries.length);
		for (let i = 0; i < Math.min(128, entries.length); i++) {
			checkOperation();
			const name = entries[cursor++ % entries.length]!;
			const id = name.endsWith(".ref") ? name.slice(0, -4) : name;
			if (!STAGE.test(name) && !(id.startsWith(prefix) && (GIT.test(id) || STORE.test(id)))) continue;
			const file = join(shard, name), s = await stat(file);
			if (!s?.isFile() || !owned(s) || s.dev !== base.dev || (!STAGE.test(name) && s.nlink !== 1n)) continue;
			if (Date.now() - Number(s.ctimeMs) < 86400000) continue;
			if (id !== name && await cloneSource(sessions, join(shard, id), id)) continue;
			await directory(shard, base.dev);
			if (!same(s, await stat(file))) continue;
			await unlinkPrivate(file);
			changed = true;
		}
		if (changed) await fsyncDirectory(shard);
	});
}

type Materialize = (source: string, stage: string, volume: VolumeCapabilities) => Promise<boolean>;

/** 调用方持有目标库锁。总是先在同卷私有池暂存，逐字节摘要匹配后才原子替换目标名。 */
async function replace(source: string, target: string, shard: string, before: BigIntStats,
	volume: VolumeCapabilities, materialize: Materialize, preview: boolean) {
	const peer = await stat(source);
	if (!peer?.isFile() || !owned(peer) || peer.dev !== before.dev || peer.ino === before.ino || peer.size !== before.size ||
		peer.mode !== before.mode || peer.gid !== before.gid || volume.sharing === "clone" && peer.nlink !== 1n) return false;
	await directory(dirname(source), before.dev);
	if (preview) return await digest(source, peer) === await digest(target, before);
	const stage = join(shard, ".stage-" + randomUUID());
	let created = false;
	try {
		if (volume.sharing === "link") {
			if (peer.nlink < 2n) return false;
			await link(source, stage);
			created = true;
		} else created = await materialize(source, stage, volume);
		if (!created) return false;
		// 在替换已持久化的目标前也刷盘硬链接来源。Windows 不能为了刷盘而修改共享的只读属性。
		if (volume.sharing === "clone" || process.platform !== "win32") await fsyncStagedGitFile(stage);
		const copy = await stat(stage);
		if (!copy?.isFile() || !owned(copy) || copy.dev !== before.dev || copy.size !== before.size || copy.mode !== before.mode ||
			copy.gid !== before.gid || (volume.sharing === "link" ? copy.ino !== peer.ino : copy.ino === peer.ino || copy.nlink !== 1n)) return false;
		if (await digest(stage, copy) !== await digest(target, before)) return false;
		await directory(shard, before.dev);
		await directory(dirname(target), before.dev);
		if (!same(before, await stat(target)) || !same(copy, await stat(stage))) return false;
		checkOperation();
		if (process.platform === "win32" && !(before.mode & 0o200n)) {
			if (!await nativeVolumeAction("replace-stage-v1", shard, stage, target)) return false;
		} else await renamePrivate(stage, target);
		created = false;
		await fsyncDirectory(dirname(target));
		await fsyncDirectory(shard);
		return true;
	} finally {
		if (created && !operationHasUnconfirmedExit()) await unlinkPrivate(stage);
	}
}

/** 弱索引只用来找候选和避免重复克隆；不在读取或恢复链路中。 */
function identity(stat: BigIntStats) {
	return [stat.dev, stat.ino, stat.ctimeNs].join(":");
}

async function cloneSource(sessions: string, slot: string, id: string) {
	const pointer = slot + ".ref", current = await stat(pointer);
	if (!current) return;
	if (!current.isFile() || !owned(current) || current.nlink !== 1n || current.size > 8192n) throw new Error("共享索引无效");
	const { path, copies } = JSON.parse(await readFile(pointer, "utf8"));
	if (typeof path !== "string" || path.split("/").some(p => !p || p === ".." || p === ".") ||
		!Array.isArray(copies) || copies.length > 32 || !copies.every(s => typeof s === "string")) throw new Error("共享索引格式无效");
	const folder = join(sessions, path);
	const file = address(sessions, folder, id);
	if (!file || logicalPath(relative(sessions, folder)) !== path) throw new Error("共享位置无效");
	if (await stat(file)) return { file, path, copies };
}

/** 手动维护只枚举私有 blob 和 Git 松散对象，不递归搜索或接触 pack。 */
async function* candidates(folder: string, ids: ReadonlySet<string> | undefined, device: bigint) {
	if (ids) { yield* ids; return; }
	await directory(folder, device);
	if (basename(folder) === "blobs") {
		for (const id of await readdir(folder)) if (STORE.test(id)) yield id;
	} else if (basename(folder) === "objects") {
		for (const shard of await readdir(folder)) {
			if (!/^[0-9a-f]{2}$/.test(shard)) continue;
			const path = join(folder, shard);
			await directory(path, device);
			for (const name of await readdir(path)) if (GIT.test(shard + name)) yield shard + name;
		}
	}
}

interface ShareOptions {
	/** 预演只保留本轮看到的来源，绝不在磁盘登记首个对象。 */
	readonly preview?: Map<string, string>;
	readonly materialize?: Materialize;
}

/** 调用方持有本库锁。跨进程按分片串行登记，不同时锁两份会话库。 */
export async function shareObjects(root: string, targets: ReadonlyMap<string, ReadonlySet<string> | undefined>,
	{ preview, materialize = cloneForSharing }: ShareOptions = {}) {
	if (process.env.PI_UNDO_DISABLE_NATIVE === "1") return;
	const sessions = await realpath(root);
	if (basename(sessions) !== "sessions") return;
	const volume = await volumeCapabilities(sessions);
	if (volume.sharing === "none" || volume.name === "apfs") return;
	const pool = join(sessions, POOL);
	await directory(sessions, volume.device);
	const result = { count: 0, size: 0 };
	for (const [folder, ids] of targets) for await (const id of candidates(folder, ids, volume.device)) {
		checkOperation();
		const file = address(sessions, folder, id);
		if (!file) continue;
		try {
			const before = await stat(file);
			if (!before?.isFile() || !owned(before) || before.dev !== volume.device || before.nlink !== 1n ||
				(!ids && before.size < 16384n)) continue;
			await directory(dirname(file), volume.device);
			const shard = join(pool, id.slice(0, 2)), slot = join(shard, id);
			if (!preview || await stat(pool)) await directory(pool, volume.device, !preview);
			if (!preview || await stat(shard)) await directory(shard, volume.device, !preview);
			const share = async () => {
				if (!same(before, await stat(file))) return;
				if (!preview) await directory(shard, volume.device);
				const clone = volume.sharing === "clone" ? await cloneSource(sessions, slot, id) : undefined;
				if (clone?.copies.includes(identity(before))) return;
				const anchor = volume.sharing === "link" ? await stat(slot) : undefined;
				// 历史可能被外部整体移除。若已无会话引用，重新从当前库登记，不能把旧池名当作活来源。
				if (anchor?.isFile() && anchor.nlink === 1n && !preview && owned(anchor)) await releaseLast(slot, anchor);
				const source = anchor && anchor.nlink > 1n ? slot : clone?.file ?? preview?.get(slot);
				if (source) {
					if (await replace(source, file, shard, before, volume, materialize, !!preview)) {
						result.count++;
						result.size += Number(before.size);
						if (clone && !preview) {
							const current = await stat(file);
							if (current) await writeJsonAtomic(slot + ".ref", { path: clone.path, copies: [...clone.copies.slice(-31), identity(current)] });
						}
					}
				} else if (preview) {
					if (preview.size < 32768) preview.set(slot, file);
				} else if (volume.sharing === "clone") {
					await writeJsonAtomic(slot + ".ref", { path: logicalPath(relative(sessions, folder)), copies: [] });
				} else {
					// 首个名字也来自已发布的私有单链接对象，绝不把工作区或可变暂存文件挂进池。
					await link(file, slot);
					const live = await stat(slot);
					if (!live?.isFile() || live.ino !== before.ino || live.dev !== before.dev || live.nlink !== 2n) {
						await unlinkPrivate(slot);
						return;
					}
					await fsyncDirectory(shard);
					await fsyncDirectory(pool);
					await fsyncDirectory(sessions);
				}
			};
			if (preview) await share();
			else await locks.withLock("cas:" + shard, share);
		} catch (error) { rethrowOperationFailure(error); }
	}
	if (!preview) await sweepPoolShard(sessions);
	return result;
}
