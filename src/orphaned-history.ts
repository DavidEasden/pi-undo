import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { fsyncDirectory } from "./atomic-fs.ts";
import { sanitizeDisplayText } from "./diff-view.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { checkOperation, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { managedDigest, releaseSlots, type ManagedSlots } from "./object-pool.ts";
import { LOCAL_WORKTREE_DIRS } from "./path-safety.ts";
import { RootDiscovery } from "./root-discovery.ts";
import { SlimReferences } from "./slim-references.ts";
import { isWithin, SnapshotStore } from "./snapshot-store.ts";
import { bytes, checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLock } from "./workspace-lock.ts";

type Settled = (root: string, references?: { protected: Set<string> }) => Promise<boolean>;
interface Target { root: string; name: string; workspace: string }
interface Candidate extends Target { size: number; digest: string; count: number }

async function stat(path: string) {
	return lstat(path, { bigint: true }).catch(error => {
		if (error.code !== "ENOENT") throw error;
	});
}

// 普通路径必须能核验直接父目录。临时工作树允许连分组目录一起清理，但要求上层主仓仍在且已解除登记。
async function missing(workspace: string, sessions: string) {
	if (!isAbsolute(workspace) || resolve(workspace) !== workspace || isWithin(workspace, sessions) ||
		isWithin(sessions, workspace) || workspace.includes("\0")) throw new Error("工作区路径不安全");
	if (await stat(workspace)) return false;
	const index = Math.min(...LOCAL_WORKTREE_DIRS.map(dir => workspace.indexOf(sep + dir + sep)).filter(i => i >= 0));
	let parent = dirname(workspace);
	if (Number.isFinite(index)) {
		const project = workspace.slice(0, index);
		if (!isAbsolute(project) || dirname(project) === project) throw new Error("无法确认主仓路径");
		await checkDirectory(join(project, ".git"));
		while (parent !== project && !await stat(parent)) parent = dirname(parent);
		const records = await new RootDiscovery().registeredWorktrees(project);
		if (!records) throw new Error("无法核验主仓的工作树登记");
		const fold = (path: string) => path.normalize("NFC").toUpperCase().normalize("NFC");
		for (const path of records.keys()) {
			if (path !== project && (isWithin(fold(path), fold(workspace)) || isWithin(fold(workspace), fold(path)))) {
				throw new Error("原路径仍与登记工作树重叠");
			}
		}
	}
	await checkDirectory(parent);
	return !(await stat(workspace));
}

async function optionalNames(path: string) {
	return await stat(path) ? directoryNames(path) : [];
}

export async function activeStores(registry: string) {
	const active = new Set<string>();
	for (const name of await optionalNames(registry)) {
		if (!/^sessions-[a-f0-9]{64}\.json$/.test(name)) continue;
		const file = join(registry, name);
		if ((await regularFile(file)).size > 8n * 1024n * 1024n) throw new Error("窗口登记过大");
		const data = JSON.parse(await readFile(file, "utf8"));
		if (!Array.isArray(data.active)) throw new Error("无法核验窗口登记");
		for (const item of data.active) {
			if (!/^[a-f0-9]{64}$/.test(item?.store)) throw new Error("窗口存储登记无效");
			active.add(item.store);
		}
	}
	return active;
}

// 不把整个 .pi-undo 交给递归删除。只接收格式已知的私有 Git 文件；不接收暂存区、锁、用户文件和链接。
function knownFile(path: string) {
	if (path === "gc.json" || path === "leaf-cache.json" || /^(?:.*\/)?\.DS_Store$/.test(path)) return true;
	if (/^(?:manifests\/[a-f0-9]{64}\.json|ignored-v1\/[a-f0-9]{64}\.gz)$/.test(path)) return true;
	const git = /^roots\/[a-f0-9]{64}\/git\/(.+)$/.exec(path)?.[1];
	return !!git && (/^(?:HEAD|config|description|info\/exclude|hooks\/[\w-]+\.sample)$/.test(git) ||
		/^objects\/[a-f0-9]{2}\/(?:[a-f0-9]{38}|[a-f0-9]{62})$/.test(git) ||
		/^objects\/pack\/pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.(?:pack|idx|rev|bitmap)$/.test(git));
}

export async function historyInventory(directory: string, allowCompactionMarker = false, carry?: string[], preservePins = false,
	losslessFiles?: string[], slots?: ManagedSlots) {
	const base = await stat(directory);
	if (!base?.isDirectory() || !base.ino) throw new Error("快照库身份无效");
	const hash = createHash("sha256");
	hash.update([base.dev, base.ino, base.birthtimeNs].join(":"));
	let size = 0;
	const visit = async (dir: string, prefix: string) => {
		for (const name of (await directoryNames(dir)).sort()) {
			checkOperation();
			const file = join(dir, name), path = prefix + name, s = await stat(file);
			if (!s || s.dev !== base.dev || !s.ino) throw new Error("快照库目录已变化");
			// 增删其他会话的名字会改变共享 inode 的 ctime；换库回执改为绑定内容。
			const shared = s.isFile() && s.nlink > 1n ? await managedDigest(file, s, slots) : undefined;
			hash.update(JSON.stringify([path, s.dev, s.ino, s.size, shared ?? s.ctimeNs, s.mode].map(String)));
			if (s.isDirectory()) {
				const capture = carry && (/^transactions\/capture-[a-zA-Z0-9]{6}$/.test(path) ||
					losslessFiles && /^transactions\/baseline-[a-zA-Z0-9]{6}$/.test(path));
				if (capture && !(await directoryNames(file)).length) throw new Error("抓取目录为空，无法排除活动写入");
				if (!capture && !/^(?:manifests|ignored-v1|roots|transactions|pins|roots\/[a-f0-9]{64}(?:\/git(?:\/(?:branches|info|hooks|refs(?:\/(?:heads|tags))?|objects(?:\/(?:[a-f0-9]{2}|pack|info))?))?)?)$/.test(path)) {
					throw new Error("存在未识别的目录或未完成的事务");
				}
				if (((path === "transactions" && !carry) || (path === "pins" && !preservePins)) && (await directoryNames(file)).length) throw new Error("有活动事务或固定引用");
				await visit(file, path + "/");
			} else {
				const marker = allowCompactionMarker && /^roots\/[a-f0-9]{64}\/git\/pi-undo-compact\.json$/.test(path);
				// 只有显式分库迁移会验证并原样携带固定记录；失效库清理仍拒绝它们。
				if (preservePins && carry && /^pins\/[a-f0-9]{64}\.json$/.test(path) && s.isFile() && s.nlink === 1n) {
					carry.push(path);
				} else if (carry && s.isFile() && s.nlink === 1n && Number(s.mtimeMs) <= Date.now() - 86400000 &&
					(/^transactions\/capture-[a-zA-Z0-9]{6}\/[a-f0-9]{64}\.index$/.test(path) ||
						(losslessFiles && /^transactions\/baseline-[a-zA-Z0-9]{6}\/(?:[a-f0-9]{64}\.index|native-inspect-\d+-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json)$/.test(path)) ||
						(!(s.mode & 0o222n) && /^roots\/[a-f0-9]{64}\/git\/objects\/pack\/tmp_pack_[a-zA-Z0-9]{6}$/.test(path)))) {
					carry.push(path);
				} else if (!s.isFile() || (s.nlink !== 1n && !shared) || !(marker || knownFile(path))) throw new Error("快照库包含未知文件、链接或活动写入");
				losslessFiles?.push(path);
				size += Number(s.size);
			}
		}
	};
	await visit(directory, "");
	return { digest: hash.digest("hex"), size };
}

export async function orphanedHistory(sessionsRoot: string, execute: boolean, confirmation: string | undefined,
	ready: (root: string) => boolean, settled: Settled, registry?: string) {
	if (basename(sessionsRoot) !== "sessions") throw new Error("会话根目录无效");
	if (execute && !confirmation) throw new Error("请先预演并提供确认码");
	const sessions = join(await realpath(dirname(sessionsRoot)), "sessions");
	if (!await stat(sessions)) return "未发现失效工作区快照库";
	const directory = registry ?? join(dirname(sessions), "pi-undo-workspaces-v1");
	let scanned = 0;
	const owners = new Map<string, string | null>();
	const references = new SlimReferences((root, cwd, ids) => {
		const owner = cwd ? root + "\0" + cwd : null;
		for (const id of ids) owners.set(id, owners.has(id) && owners.get(id) !== owner ? null : owner);
	});
	const sources = await references.discover(sessions);
	const skipped: string[] = [], targets: Target[] = [];
	const protectedRoots = new Set<string>();
	const transactions = new Map<string, string | null>();
	const refuse = (path: string, reason: string) => skipped.push(sanitizeDisplayText(path, 500) + "：" + reason);
	for (const root of references.roots.sort()) {
		checkOperation();
		const stores = join(root, "stores");
		const store = new SnapshotStore({ storeRoot: root });
		for (const name of (await optionalNames(stores)).sort()) {
			if (name.startsWith(".retired-")) refuse(join(stores, name), "存在未完成的隔离目录，请手动核对");
			if (!/^[a-f0-9]{64}$/.test(name)) continue;
			scanned++;
			try {
				const workspace = await store.historyOwner(name);
				if (!workspace) { refuse(name.slice(0, 12), "无清单，无法证明归属"); continue; }
				if (await missing(workspace, sessions)) targets.push({ root, name, workspace });
			} catch (error) { rethrowOperationFailure(error); refuse(name.slice(0, 12), "原路径或归属无法核验"); }
		}
	}

	// 自定义位置的私有目录也可能有引用，只检查依赖，不把它们作为删除目标。
	if (targets.length) {
		await references.readReferences(sources, directory);
		for (const root of sources.indexes) {
			const ids = new Set<string>();
			if (!await settled(root, { protected: ids })) protectedRoots.add(root);
			for (const id of ids) transactions.set(id, transactions.has(id) && transactions.get(id) !== root ? null : root);
		}
	}
	const busy = targets.length ? await activeStores(directory) : new Set<string>();
	const lock = new WorkspaceLock();
	const inspect = async (target: Target, approved?: Candidate): Promise<Candidate> => {
		const { root, name, workspace } = target, stores = join(root, "stores"), path = join(stores, name);
		const deadlineMs = Date.now() + COMMAND_LOCK_WAIT_MS;
		return lock.withLock(workspace, () => lock.withLock("snapshot-store:" + stores, async () => {
			checkOperation();
			if (protectedRoots.has(root) || !ready(root) || busy.has(checksum(root)) || !await settled(root) ||
				!await missing(workspace, sessions)) throw new Error("工作区已恢复、窗口在用或待恢复");
			for (const dir of ["recovery-backup", "recovery-boundaries"]) {
				if ((await optionalNames(join(root, dir))).length) throw new Error("有恢复记录");
			}
			await references.protectIndexes(root);
			const ids = await new SnapshotStore({ storeRoot: root }).verifyHistoryOwner(name, workspace);
			if (ids.some(id => references.protected.has(id) || (owners.has(id) && owners.get(id) !== root + "\0" + workspace) ||
				(transactions.has(id) && transactions.get(id) !== root))) throw new Error("有跨会话、索引或版本依赖");
			const candidate = { ...target, ...await historyInventory(path), count: ids.length };
			if (!approved) return candidate;
			if (candidate.digest !== approved.digest || !ready(root) || (await activeStores(directory)).has(checksum(root))) {
				throw new Error("候选库已变化或在用");
			}
			await references.checkLogs();
			await checkDirectory(stores);
			if (!await missing(workspace, sessions)) throw new Error("工作区已恢复");
			checkOperation();
			// 同文件系统改名隔离，复核原目录及所有子项后才删除；失败不覆盖后续生成的新库。
			const stage = join(stores, ".retired-" + name + "-" + randomUUID());
			const slots: ManagedSlots = new Map();
			await rename(path, stage);
			try {
				await fsyncDirectory(stores);
				if ((await historyInventory(stage, false, undefined, false, undefined, slots)).digest !== candidate.digest || !await missing(workspace, sessions)) throw new Error("隔离复核失败");
			} catch (error) {
				if (!await stat(path)) {
					await rename(stage, path);
					await fsyncDirectory(stores);
				}
				throw error;
			}
			await rm(stage, { recursive: true });
			await fsyncDirectory(stores);
			await releaseSlots(slots);
			return candidate;
		}, { deadlineMs, label: "快照存储锁" }), { deadlineMs, label: "工作区事务锁" }, true);
	};

	const candidates: Candidate[] = [];
	for (const target of targets) {
		reportOperationProgress("复核失效工作区");
		try { candidates.push(await inspect(target)); }
		catch (error) { rethrowOperationFailure(error); refuse(target.workspace, error instanceof Error ? sanitizeDisplayText(error.message) : "无法核验"); }
	}
	const code = checksum(canonicalJson(candidates)).slice(0, 16);
	if (execute && (!candidates.length || code !== confirmation)) throw new Error("确认码不匹配或候选已变化，请重新预演");
	const lines: string[] = [];
	let size = 0, count = 0;
	for (const item of candidates) {
		if (execute) {
			try { await inspect(item, item); }
			catch (error) { rethrowOperationFailure(error); refuse(item.workspace, "执行时复核或回收失败，请检查暂存目录"); continue; }
		}
		lines.push(sanitizeDisplayText(item.workspace, 500) + " · " + item.name.slice(0, 12) + " · " + item.count + " 份清单 · " + bytes(item.size));
		size += item.size; count++;
	}
	return [(execute ? "已回收" : "只读预演：可回收") + "失效工作区 Git 库 " + count + " 个，表观 " + bytes(size) +
		"，共检查 " + scanned + " 个库，跳过 " + skipped.length + " 项；保留对话", ...lines, ...skipped.map(s => "跳过 " + s),
		...(!execute && count ? ["删除后无法撤销对应文件。确认所有路径确已废弃、并非迁移或离线后执行：",
			"/undo-compact --orphaned --all --confirm " + code] : [])].join("\n");
}
