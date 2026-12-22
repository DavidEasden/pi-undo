import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { fsyncDirectory, stageJsonReplacement, writeContentAddressed, writeJsonAtomic } from "./atomic-fs.ts";
import { follows, pairSlots, splitAppends, type BashLaunch, type BashProof, type BashSample, type BashSlot } from "./bash-handoff.ts";
import type { HomeWorkspace } from "./external-directory.ts";
import { FileVersions } from "./file-versions.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { operationHasUnconfirmedExit } from "./operation-context.ts";
import { logicalPath, renamePrivate as rename, unlinkPrivate as unlink, windowsAlias } from "./platform-fs.ts";
import { assertNoSymlinkEscape, assertNoSymlinkParents, pathSetsOverlap, relativeSafePath, sortedPathOverlaps } from "./path-safety.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";
import { DEFAULT_TOOL_WAIT_MS, WorkspaceLock, WorkspaceLockError, workspaceLockPath, type WorkspaceLockLease, type WorkspaceLockWait } from "./workspace-lock.ts";

/** 纯 Bash 与含 Bash 的混合批次使用共享或独立观察租约；未指定范围时使用独立观察租约。 */
export type ToolScope = readonly string[] | {
	readonly workspacePaths: readonly string[];
	readonly sibling?: string;
	readonly bashTargets?: readonly string[];
	readonly redirects?: readonly string[];
	readonly captureTargets?: readonly string[];
};

interface Observation { mine: string[] | null; peers: string[] | null; concurrent: boolean; slots?: BashSlot[]; finished?: boolean }
type Partition = (path: string) => "local" | "foreign" | "ambiguous";
const shellKey = (root: string, path: string) => fold(resolve(root, path)).split(sep).join("/");
const combine = (a: string[] | null, b: string[] | null) => a && b && a.length + b.length <= 2048 ? [...new Set([...a, ...b])].sort() : null;
export interface ToolFence extends WorkspaceLockLease {
	readonly workspaceWide?: true;
	/** 共享批次完成现场观察后只核销一次。即使重叠窗口已退出，也不能重新取得独占观察凭据。 */
	readonly finishObservation?: (classify?: (partition: Partition, proofs: ReadonlyMap<string, BashProof>) => void,
		verified?: ReadonlyMap<string, BashSample>) => Promise<boolean>;
	readonly launchBash?: (writes: readonly BashLaunch[], resample?: boolean) => Promise<boolean>;
}
/** false 仅协调事务，true 独占全部工具写入，workspace 仅用于复核本工作区的 Bash 变更。 */
export type MutationFence = boolean | "workspace";

const GLOBAL_SCOPE = "global-tool-v2";
const OPAQUE_SCOPE = "\0opaque:";
const BARRIER_SCOPE = "\0barrier";
const opaqueScope = (root: string) => root + OPAQUE_SCOPE + randomUUID();
const barrierScope = (root: string) => root + BARRIER_SCOPE;
const isOpaqueScope = (id: string) => {
	const split = id.indexOf("\0");
	return split >= 0 && id.slice(split + 1).startsWith("opaque:");
};
const isBarrierScope = (id: string) => id.endsWith(BARRIER_SCOPE);
const fold = (path: string) => path.normalize("NFC").toUpperCase().normalize("NFC");
const covers = (parent: string, path: string) => parent === "." || parent === path || path.startsWith(`${parent}/`);
interface Child { readonly path: string; readonly identity: string | null }
interface OwnershipIndex { readonly id: string; readonly children: Child[] }
interface ActiveSession { readonly id: string; readonly pid: number; readonly store: string }

const PUBLICATION = "\0publication";
const shellId = (id: string) => /^[^\0]+\0bash:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(id)?.[1];

// 独占批次复用整根锁名；精确和共享批次同时绑定根摘要与完整范围摘要。
function scopeLockPath(dir: string, id: string): string {
	if (id === GLOBAL_SCOPE) return join(dir, "global-v2.lock");
	const split = id.indexOf("\0");
	return split < 0 ? workspaceLockPath(dir, id) : join(dir, checksum(id.slice(0, split)) + "-" + checksum(id) + ".lock");
}

function conflicts(root: string, paths: readonly string[] | undefined, id: string): boolean {
	if (id === GLOBAL_SCOPE) return true;
	if (isOpaqueScope(id)) return false;
	const split = id.indexOf("\0"), other = split < 0 ? id : id.slice(0, split);
	if (!isAbsolute(other) || resolve(other) !== other || fold(other) !== other) throw new WorkspaceLockError("lock_compromised", "范围根无效");
	if (!paths || other !== root || split < 0 || shellId(id) || isBarrierScope(id) || id.endsWith(PUBLICATION)) return isWithin(root, other) || isWithin(other, root);
	const targets: unknown = JSON.parse(id.slice(split + 1));
	if (!Array.isArray(targets) || !targets.length || targets.some((p) => typeof p !== "string" || p === "." || fold(p) !== p)) {
		throw new WorkspaceLockError("lock_compromised", "工具写入范围无效");
	}
	return pathSetsOverlap(paths, targets);
}

function hasExited(pid: number): boolean {
	if (pid === 0) return true;
	try { process.kill(pid, 0); return false; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

async function directoryIdentity(path: string): Promise<string | undefined> {
	const stat = await lstat(path, { bigint: true }).catch((error) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
		throw error;
	});
	if (!stat?.isDirectory()) return undefined;
	if (stat.ino === 0n) throw new Error("文件系统不能证明目录身份");
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** 打开目录只加载历史；真正产生文件修改才向祖先发布持久边界。 */
export class WorkspaceOwnership {
	private readonly locks: WorkspaceLock;
	private readonly scopes: WorkspaceLock;
	readonly versions: FileVersions;
	private indexId?: string;
	private claimed = false;

	private constructor(private readonly directory: string, readonly workspace: string, private readonly identity: string,
		private readonly home?: HomeWorkspace) {
		this.locks = new WorkspaceLock({ lockRoot: join(directory, "locks") });
		this.scopes = new WorkspaceLock({
			lockRoot: join(directory, "tool-scopes-v1"), pathFor: scopeLockPath,
			onReclaimed: async (id) => {
				const token = shellId(id);
				if (token) await this.clearObservation(token);
			},
		});
		this.versions = new FileVersions(join(directory, "file-versions-v1"), workspace);
	}

	static async open(directory: string, cwd: string, privateRoot?: string, deadlineMs?: number, home?: HomeWorkspace): Promise<WorkspaceOwnership> {
		const workspace = await realpath(cwd), identity = await directoryIdentity(workspace);
		if (identity === undefined) throw new Error("工作区不是目录");
		const base = await prospectiveCanonicalPath(directory);
		if ((isWithin(fold(workspace), fold(base)) && !home?.allows(workspace, base, "workspace-registry")) || isWithin(fold(base), fold(workspace))) {
			throw new Error("嵌套工作区登记目录必须独立于工作区");
		}
		await mkdir(base, { recursive: true, mode: 0o700 });
		const owner = new WorkspaceOwnership(base, workspace, identity, home);
		const binding = privateRoot === undefined ? undefined : join(privateRoot, `workspace-owner-${checksum(fold(workspace))}`);
		const expected = binding === undefined ? undefined : await readFile(binding, "utf8").catch((error) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		const own = expected === undefined ? await owner.registerBelow(workspace, undefined, deadlineMs) : await owner.read(workspace);
		if (own === undefined || (expected !== undefined && expected !== own.id)) throw new Error("工作区归属记录与撤销历史不匹配");
		owner.indexId = own.id;
		await fsyncDirectory(dirname(base));
		if (binding !== undefined && expected === undefined) await writeContentAddressed(binding, Buffer.from(own.id), 0o600);
		return owner;
	}

	static async register(directory: string, cwd: string, privateRoot?: string): Promise<WorkspaceOwnership> {
		const owner = await WorkspaceOwnership.open(directory, cwd, privateRoot);
		await owner.claim();
		return owner;
	}

	async checkIdentity(): Promise<void> {
		if (this.home) await this.home.check();
		if (await directoryIdentity(this.workspace) !== this.identity) throw new Error("workspace_identity_changed：工作区目录已替换或移动");
	}

	hasClaim(): boolean { return this.claimed; }

	async claim(deadlineMs?: number): Promise<void> {
		await this.checkIdentity();
		if (this.claimed) return;
		for (let ancestor = dirname(this.workspace); !isWithin(fold(ancestor), fold(this.directory)); ancestor = dirname(ancestor)) {
			const path = relativeSafePath(ancestor, relative(ancestor, this.workspace).split(sep).join("/"));
			await this.registerBelow(ancestor, { path, identity: this.identity }, deadlineMs);
			if (dirname(ancestor) === ancestor) break;
		}
		await this.checkIdentity();
		this.claimed = true;
	}

	/** 入口锁只保护扫描与发布；工具租约在入口外独立持有，排队时不占入口。 */
	async acquireToolFence(wait?: WorkspaceLockWait, scope?: ToolScope, checkout?: string,
		exclusiveObservation = false): Promise<ToolFence> {
		if (!exclusiveObservation) return this.acquireScope(wait, scope, false, undefined, checkout);
		const lease = await this.acquireScope(wait, undefined, false, undefined, checkout, true, true);
		return { release: lease.release, workspaceWide: true };
	}

	/** 发布只与重叠的发布、精确写入和恢复互斥，绝不等待 Bash 执行结束。 */
	async acquirePublication(wait?: WorkspaceLockWait): Promise<WorkspaceLockLease> {
		return this.acquireScope(wait, { workspacePaths: [] }, true);
	}

	private async acquireScope(wait?: WorkspaceLockWait, scope?: ToolScope, publication = false, handoff?: () => number,
		checkout = this.workspace, barrier = false, exclusiveBarrier = false): Promise<ToolFence> {
		const root = fold(checkout);
		const whole = scope !== undefined && "workspacePaths" in scope;
		const paths = whole ? scope.workspacePaths : scope;
		const sibling = whole && scope.sibling ? fold(scope.sibling) : undefined;
		const shared = whole && scope.workspacePaths.length === 0 && !publication;
		// 只用声明做归属排除，绝不缩小租约范围。不能证明真实目录时退回未知范围。
		const declared = shared && scope.bashTargets && !sibling ? await this.shellTargets(scope.bashTargets) : null;
		const redirects = declared && whole && scope.redirects && scope.redirects.length <= 32 && declared.length === scope.bashTargets?.length
			? scope.redirects.map((path) => ({ key: shellKey(this.workspace, path), target: resolve(this.workspace, path) }))
				.filter((s) => declared.includes(s.key)) : [];
		let budget = wait && "signal" in wait
			? { ...wait, deadlineMs: wait.deadlineMs ?? Date.now() + DEFAULT_TOOL_WAIT_MS }
			: wait ?? { deadlineMs: Date.now() + 30_000, label: "工具写入锁" };
		for (;;) {
			const gate = await this.locks.acquire("tool-writes-v1", budget);
			let blocking: string | undefined, lease: ToolFence | undefined;
			try {
				const local = paths && (whole || paths.length > 0) ? await this.localTargets(paths, checkout) : undefined;
				const targets = local && !whole ? [...new Set(local.map(fold))].sort() : undefined;
				const active = await this.scopes.activeIdentities(local ? async (name) =>
					await this.unrelatedScope(root, name) && (!sibling || await this.unrelatedScope(sibling, name)) : undefined);
				// 发布可能已持共享租约，绝不可退回全局等待自己。
				if (publication && !local) throw new WorkspaceLockError("lock_compromised", "无法核验版本发布目录");
				const peers = new Set<string>();
				const opaque = !local && !publication && !barrier;
				const mixed = whole && !!local && !shared && !publication && !barrier;
				blocking = active.find((other) => {
					if (other === GLOBAL_SCOPE) return exclusiveBarrier;
					if (isBarrierScope(other)) return conflicts(root, undefined, other);
					if (barrier) {
						if (isOpaqueScope(other)) {
							if (!exclusiveBarrier) return false;
							const otherRoot = other.slice(0, other.indexOf(String.fromCharCode(0)));
							return isWithin(root, otherRoot) || isWithin(otherRoot, root);
						}
						if (shellId(other) && !exclusiveBarrier) return false;
						return conflicts(root, undefined, other);
					}
					if (isOpaqueScope(other)) return false;
					if (opaque) return false;
					if (mixed) return false;
					if (publication) {
						if (shellId(other)) return false;
						return conflicts(root, undefined, other) || (sibling !== undefined && conflicts(sibling, undefined, other));
					}
					if (shared) {
						const peer = shellId(other);
						if (peer) {
							if (conflicts(root, undefined, other) || (sibling !== undefined && conflicts(sibling, undefined, other))) peers.add(peer);
							return false;
						}
						return false;
					}
					if (shellId(other)) return false;
					return conflicts(root, targets, other) || (sibling !== undefined && conflicts(sibling, undefined, other));
				});
				if (blocking && targets && handoff && blocking.startsWith(root + "\0[")) {
					// 两份已经校验的精确范围相撞：给正在写入或同步 WAL 的前驱一次交接，不随续租累加。
					budget = { ...budget, deadlineMs: handoff() };
					handoff = undefined;
				}
				if (!blocking) {
					if (barrier) {
						const held = await this.scopes.acquire(barrierScope(root), budget);
						lease = exclusiveBarrier ? { release: held.release, workspaceWide: true } : held;
					} else if (whole && local) {
						if (shared) {
							// 主根和旁置根共享一份观察记录。新窗口在入口内与所有交叠租约双向交换输出范围。
							const token = randomUUID();
							const suffix = "\0bash:" + token;
							const main = await this.scopes.acquire(root + suffix, budget);
							const held = sibling && sibling !== root ? await couple(main, () => this.scopes.acquire(sibling + suffix, budget)) : main;
							try { await this.startObservation(token, declared, peers, redirects); }
							catch (error) { await held.release(); throw error; }
							let finished = false;
							lease = {
								workspaceWide: true,
								launchBash: redirects.length ? async (writes, resample) => {
									const prior = await this.locks.withLock("tool-writes-v1", () => this.launchOutputs(token, writes, resample));
									if (!prior) return false;
									await this.versions.publishBash(prior);
									return true;
								} : undefined,
								finishObservation: async (classify, verified) => {
									if (finished) return false;
									finished = true;
									const { record, proofs } = await this.locks.withLock("tool-writes-v1", () => this.finishOutputs(token, verified));
									classify?.((path) => {
										const key = shellKey(this.workspace, path);
										const mine = !record.mine || sortedPathOverlaps(record.mine, key);
										if (record.concurrent) {
											if (!mine) return "foreign";
											return !record.peers || sortedPathOverlaps(record.peers, key) ? "ambiguous" : "local";
										}
										return record.mine && !mine ? "foreign" : "local";
									}, proofs);
									return !record.concurrent;
								},
								release: () => this.locks.withLock("tool-writes-v1", async () => {
									try { await held.release(); } finally { await this.clearObservation(token); }
								}),
							};
						} else if (publication) {
							const main = await this.scopes.acquire(root + PUBLICATION, budget);
							const held = sibling && sibling !== root ? await couple(main, () => this.scopes.acquire(sibling + PUBLICATION, budget)) : main;
							lease = { release: held.release, workspaceWide: true };
						} else {
							// 混合批次含 Bash，不再独占整根；用独立观察租约与其它窗口并行。
							const suffix = OPAQUE_SCOPE + randomUUID();
							const main = await this.scopes.acquire(root + suffix, budget);
							const held = sibling && sibling !== root ? await couple(main, () => this.scopes.acquire(sibling + suffix, budget)) : main;
							lease = { release: held.release, workspaceWide: true };
						}
					} else if (opaque) {
						lease = await this.scopes.acquire(opaqueScope(root), budget);
					} else {
						const key = targets ? root + "\0" + JSON.stringify(targets) : opaqueScope(root);
						const held = await this.scopes.acquire(key, budget);
						lease = local ? { release: held.release, localPaths: local } : held;
					}
				}
			} finally {
				try { await gate.release(); }
				catch (error) { await lease?.release(); throw error; }
			}
			if (lease) {
				if (Date.now() >= budget.deadlineMs || ("signal" in budget && budget.signal.aborted)) {
					await lease.release();
					if ("signal" in budget) budget.signal.throwIfAborted();
					throw new WorkspaceLockError("lock_timeout", "未取得工具写入锁");
				}
				return lease;
			}
			// 交接期间目录、链接、并发范围都可能变化，醒来后在入口内重验。
			await this.scopes.waitForRelease(blocking!, budget);
		}
	}

	private async shellTargets(paths: readonly string[]) {
		if (paths.length > 512) return null;
		const keys: string[] = [];
		try {
			for (const path of paths) {
				const target = resolve(this.workspace, path);
				if (path.includes("\0") || path.split(/[\\/]/).includes("..") || await realpath(dirname(target)) !== dirname(target)) return null;
				const file = await lstat(target).catch((e) => { if (e.code !== "ENOENT") throw e; });
				if (file && (!file.isFile() || file.nlink !== 1)) return null;
				keys.push(shellKey(this.workspace, path));
			}
			return [...new Set(keys)].sort();
		} catch { return null; }
	}

	private observationPath(token: string): string { return join(this.directory, "tool-scopes-v1", token + ".json"); }

	private async readObservation(token: string): Promise<Observation> {
		const { digest, ...record } = JSON.parse(await readFile(this.observationPath(token), "utf8"));
		if (digest !== checksum(canonicalJson([token, record]))) throw new Error("Bash 观察范围校验失败");
		return record;
	}

	// 只服务于活跃进程，随租约回收，不是持久化版本索引；入口锁内原子替换即可。
	private async saveObservation(id: string, data: Observation) {
		const file = this.observationPath(id);
		const temp = await stageJsonReplacement(file, { ...data, digest: checksum(canonicalJson([id, data])) }, 0o600, false);
		try { await rename(temp, file); }
		catch (error) { await unlink(temp).catch(() => {}); throw error; }
	}

	private async startObservation(token: string, mine: string[] | null, peers: Set<string>, slots: BashSlot[]) {
		const record: Observation = { mine, peers: [], concurrent: peers.size > 0, slots };
		for (const id of peers) {
			const peer = await this.readObservation(id);
			record.peers = combine(record.peers, peer.mine);
			pairSlots(slots, peer.finished ? [] : peer.slots ?? [], peer.mine, id);
			pairSlots(peer.slots ?? [], slots, mine, token);
			await this.saveObservation(id, { ...peer, peers: combine(peer.peers, mine), concurrent: true });
		}
		await this.saveObservation(token, record);
	}

	private async peerSlot(token: string, slot: BashSlot) {
		const id = slot.peer;
		if (!id || !/^[a-f0-9-]{36}$/.test(id)) return;
		const record = await this.readObservation(id).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		const other = record?.slots?.find((s) => s.key === slot.key && s.peer === token);
		if (record && other && !record.finished) return { other, save: () => this.saveObservation(id, record) };
	}

	/** 调用者已持发布租约。后继的实际输入就是前驱的输出样本，无需等待前驱脚本退出。 */
	private async launchOutputs(token: string, writes: readonly BashLaunch[], resample = false) {
		const record = await this.readObservation(token), prior: BashLaunch[] = [];
		if (resample) for (const slot of record.slots ?? []) {
			if (!slot.peer || slot.previous) continue;
			const first = (await this.peerSlot(token, slot))?.other.launch;
			if (!first) continue;
			const observed = writes.find((w) => shellKey(this.workspace, w.path) === slot.key);
			if (first.append && observed?.append && first.stamp === observed.stamp) continue;
			if (!observed || first.stamp === observed.stamp || first.after.split(":")[0] !== observed.before.split(":")[0]) return;
		}
		for (const write of writes) {
			const slot = record.slots?.find((s) => s.key === shellKey(this.workspace, write.path));
			if (!slot || slot.target !== resolve(this.workspace, write.path) || slot.peer === null || slot.launch) continue;
			if (slot.previous) {
				if (slot.previous.stamp === write.stamp && slot.previous.head === write.head && write.before === write.head) slot.launch = write;
				continue;
			}
			const peer = await this.peerSlot(token, slot);
			if (slot.peer && !peer) continue;
			if (!peer?.other.launch) { slot.launch = write; continue; }
			const first = peer.other.launch;
			// 同基线的两次追加可在退出时核对完整后缀；两次覆盖则必须实际见到中间版本。
			if (first.append && write.append && first.head === write.head && first.stamp === write.stamp &&
				first.mode === write.mode && first.before.split(":")[0] === write.before.split(":")[0]) {
				slot.launch = write;
				slot.appendPeer = first;
				peer.other.appendPeer = write;
			} else if (first.head !== write.head || write.mode === null || !follows(first, write.stamp, write.mode) ||
				first.after.split(":")[0] !== write.before.split(":")[0]) {
				slot.peer = null; peer.other.peer = null;
			} else {
				prior.push({ ...first, path: write.path });
				peer.other.handed = write.mode;
				slot.previous = { stamp: write.stamp, head: first.after };
				slot.launch = { ...write, head: first.after, before: first.after, after: write.after === write.before ? first.after : write.after };
			}
			await peer.save();
		}
		await this.saveObservation(token, record);
		return prior;
	}

	private async finishOutputs(token: string, verified?: ReadonlyMap<string, BashSample>) {
		const record = await this.readObservation(token), proofs = new Map<string, BashProof>();
		if (!record.slots?.length) return { record, proofs };
		for (const slot of record.slots) {
			const launch = slot.launch;
			if (!slot.peer || !launch) continue;
			if (slot.handed !== undefined) {
				proofs.set(launch.path, { launch, mode: slot.handed, handed: true });
				continue;
			}
			const output = verified?.get(launch.path);
			if (!output || !follows(launch, output.stamp, output.mode)) continue;
			const peer = await this.peerSlot(token, slot);
			if (output.combinedBytes) {
				if (!slot.appendPeer) continue;
				const pair = splitAppends(launch, slot.appendPeer, output.combinedBytes);
				if (!pair) continue;
				const { last, combined } = pair;
				if (slot.combined) {
					if (slot.combined.stamp !== output.stamp || slot.combined.head !== last.after) continue;
				} else if (slot.previous) {
					if (!combined || slot.previous.head !== last.before) continue;
				} else {
					if (!peer) continue;
					peer.other.combined = { stamp: output.stamp, head: last.after };
					await peer.save();
				}
				// 两侧都看到最终文件时，仅先结算者发布一次最终版本；每侧仍只持有自己的边。
				proofs.set(launch.path, { launch: pair.launch, mode: output.mode, handed: !!slot.combined,
					publish: { ...last, head: slot.previous?.head ?? launch.head }, combined });
				continue;
			}
			if (slot.combined || (!peer && (!slot.previous || slot.appendPeer))) continue;
			if (peer && (!peer.other.launch || slot.appendPeer)) {
				peer.other.previous = { stamp: output.stamp, head: launch.after };
				await peer.save();
			}
			proofs.set(launch.path, { launch, mode: output.mode, handed: false });
		}
		await this.saveObservation(token, { ...record, finished: true });
		return { record, proofs };
	}

	private async clearObservation(token: string) {
		await unlink(this.observationPath(token)).catch((error) => { if (error.code !== "ENOENT") throw error; });
	}

	/** 只信任可由完整登记记录反查的根。无法识别的锁、全局锁和重叠根都必须拒绝。 */
	private async unrelatedScope(root: string, name: string): Promise<boolean> {
		const digest = /^([a-f0-9]{64})(?:-[a-f0-9]{64})?\.lock$/.exec(name)?.[1];
		if (!digest) return false;
		try {
			const { root: other } = JSON.parse(await readFile(join(this.directory, digest + ".json"), "utf8"));
			if (typeof other !== "string" || !isAbsolute(other) || fold(other) !== other || resolve(other) !== other ||
				checksum(other) !== digest || isWithin(root, other) || isWithin(other, root)) return false;
			return await this.read(other) !== undefined;
		} catch { return false; }
	}

	async localTargets(paths: readonly string[], checkout = this.workspace, forCapture = false): Promise<string[] | undefined> {
		try {
			await this.checkIdentity();
			if (checkout !== this.workspace && (dirname(checkout) !== dirname(this.workspace) || await realpath(checkout) !== checkout)) return;
			const local = paths.map((p) => isAbsolute(p) && logicalPath(resolve(p)) === logicalPath(p)
				? logicalPath(relative(checkout, p)) : logicalPath(p));
			// 路径已按宿主工具展开。不同空格和引号仍是不同的文件，不能折叠成同一快照路径。
			if (local.some((p) => p === "." || !/^[\p{L}\p{N}\p{M}_./ @'’\u00a0\u2000-\u200a\u202f\u205f\u3000-]+$/u.test(p) ||
				p.split("/").some((part) => part.toLowerCase() === ".git" || (process.platform === "win32" && windowsAlias(part))))) return;
			await assertNoSymlinkParents(checkout, local);
			for (const path of local) {
				const file = await lstat(join(checkout, path)).catch((error) => {
					if (error.code !== "ENOENT") throw error;
					return undefined;
				});
				if (file && (!file.isFile() || (forCapture && file.nlink !== 1))) return;
				// 同一目标的不同拼写可能查到不同的 Git 路径；只收窄快照，不改变工具租约。
				if (forCapture && await prospectiveCanonicalPath(join(checkout, path)) !== join(checkout, path)) return;
			}
			return local;
		} catch { return; }
	}

	async withToolFence<T>(operation: () => Promise<T>): Promise<T> {
		const lease = await this.acquireScope(undefined, undefined, false, undefined, this.workspace, true);
		try { return await operation(); } finally { if (!operationHasUnconfirmedExit()) await lease.release(); }
	}

	/** 会话已经登记。先整批取文件范围，再共享读取归属索引；登记子根或交还时仍须独占索引。 */
	async acquireFileFence(paths: readonly string[] | undefined, deadlineMs?: number, handoffDeadlineMs?: number): Promise<WorkspaceLockLease> {
		const startedAt = Date.now();
		const limit = (label: string) => deadlineMs === undefined ? undefined : { deadlineMs, label, startedAt };
		const ownership = () => this.locks.acquireGroup(fold(this.workspace), () => [randomUUID()], limit("工作区归属锁"));
		if (paths?.length === 0) return ownership();
		if (paths === undefined) return this.acquireScope(limit("工具写入锁"), undefined, false, undefined, this.workspace, true);
		const handoff = handoffDeadlineMs === undefined ? undefined : () => {
			deadlineMs = handoffDeadlineMs;
			return handoffDeadlineMs;
		};
		return couple(await this.acquireScope(limit("工具写入锁"), paths, false, handoff), ownership);
	}

	/** 调用方已持工作区事务锁。只切换对话时不与其他窗口的文件工具互斥。 */
	async acquireTreeFence(changesFiles: MutationFence = true, deadlineMs?: number, startedAt = Date.now()): Promise<WorkspaceLockLease> {
		const limit = (label: string) => deadlineMs === undefined ? undefined : { deadlineMs, label, startedAt };
		const ownership = () => this.locks.acquireGroup(fold(this.workspace), undefined, limit("工作区归属锁"));
		if (!changesFiles) return ownership();
		const fence = changesFiles === "workspace" ? this.acquirePublication(limit("版本发布锁"))
			: this.acquireScope(limit("工具写入锁"), undefined, false, undefined, this.workspace, true);
		return couple(await fence, ownership);
	}

	private indexPath(root: string): string { return join(this.directory, `${checksum(fold(root))}.json`); }

	private async read(root: string, allowMissing = false): Promise<OwnershipIndex | undefined> {
		const file = await open(this.indexPath(root), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error) => {
			if (allowMissing && error.code === "ENOENT") return undefined;
			throw error;
		});
		if (file === undefined) return undefined;
		try {
			if (!(await file.stat()).isFile()) throw new Error("工作区归属记录不是普通文件");
			const { checksum: digest, ...record } = JSON.parse(await file.readFile("utf8"));
			if (![1, 2].includes(record.schemaVersion) || record.root !== fold(root) || typeof record.id !== "string" ||
				!/^[a-f0-9-]{36}$/.test(record.id) || !Array.isArray(record.children) ||
				digest !== checksum(canonicalJson(record))) throw new Error("工作区归属记录校验失败");
			// v1 没有 inode 证据；保留旧名字的保守保护，不凭一个恰好同名的目录补造身份。
			const children: Child[] = record.children.map((value: unknown) => record.schemaVersion === 1 ? { path: value, identity: null } : value);
			for (const child of children) {
				if (!child || typeof child.path !== "string" || child.path === "." ||
					(child.identity === null ? child.path !== fold(child.path) : !/^\d+:\d+:-?\d+$/.test(child.identity))) {
					throw new Error("子工作区边界无效");
				}
				relativeSafePath(root, child.path);
			}
			return { id: record.id, children };
		} finally { await file.close(); }
	}

	/** 目录身份而不是路径绑定在用窗口。崩溃或未完成恢复的窗口，须由同一存储完成恢复后再正常关闭。 */
	private async withSessions<T>(identity: string, fn: (active: ActiveSession[] | undefined) => Promise<T>, deadlineMs?: number) {
		const key = "sessions-" + checksum(identity);
		return this.locks.withLock(key, async () => {
			const file = join(this.directory, key + ".json");
			const raw = await readFile(file, "utf8").catch((error) => {
				if (error.code !== "ENOENT") throw error;
				return undefined;
			});
			const record = raw === undefined ? undefined : JSON.parse(raw);
			if (raw !== undefined && (!Array.isArray(record?.active) ||
				record.checksum !== checksum(canonicalJson({ identity, active: record.active })))) throw new Error("子工作区会话登记无法核验");
			const active: ActiveSession[] | undefined = record?.active;
			return fn(active);
		}, deadlineMs === undefined ? undefined : { deadlineMs, label: "会话登记锁" });
	}

	async trackSession(privateRoot: string, deadlineMs?: number) {
		const identity = this.identity, store = checksum(privateRoot), id = randomUUID();
		const save = (active: ActiveSession[]) => writeJsonAtomic(join(this.directory, "sessions-" + checksum(identity) + ".json"),
			{ active, checksum: checksum(canonicalJson({ identity, active })) });
		await this.withSessions(identity, async (active) => {
			await this.checkIdentity();
			await save([...(active ?? []), { id, pid: process.pid, store }]);
		}, deadlineMs);
		let closed = false;
		return (clean: boolean, closeDeadlineMs?: number) => this.withSessions(identity, async (active) => {
			if (closed) return;
			if (!active?.some((s) => s.id === id)) { closed = true; return; }
			await save(clean ? active.filter((s) => s.id !== id && (s.store !== store || !hasExited(s.pid)))
				: active.map((s) => s.id === id ? { ...s, pid: 0 } : s));
			closed = true;
		}, closeDeadlineMs);
	}

	/** 调用方已持有父目录事务锁、登记锁与工具栅栏。交还仅解除当前父根的一条登记，不动文件、版本或更深的子根。 */
	async reclaim(path: string, deadlineMs?: number): Promise<void> {
		if (path === ".") throw new Error("请选择独立的子工作区");
		await assertNoSymlinkEscape(this.workspace, path);
		const absolute = join(this.workspace, path);
		const identity = await directoryIdentity(absolute);
		if (!identity) throw new Error("子工作区不存在或不是普通目录");
		await this.withSessions(identity, async (active) => {
			if (!active || active.length) throw new Error("子工作区仍在使用或未确认正常关闭，请先在对应子会话中完成恢复并退出");
			const index = await this.index();
			const children = index.children.filter((c) => c.identity !== identity || fold(c.path) !== fold(path));
			if (children.length === index.children.length) throw new Error("没有与该目录身份匹配的独立子工作区登记");
			await assertNoSymlinkEscape(this.workspace, path);
			if (await directoryIdentity(absolute) !== identity) throw new Error("子工作区身份已变化");
			const value = { schemaVersion: 2, root: fold(this.workspace), id: index.id, children };
			await writeJsonAtomic(this.indexPath(this.workspace), { ...value, checksum: checksum(canonicalJson(value)) });
		}, deadlineMs);
	}

	private async registerBelow(root: string, child?: Child, deadlineMs?: number): Promise<OwnershipIndex> {
		const covered = (record: OwnershipIndex) => child === undefined || record.children.some((c) => c.identity === child.identity && c.path === child.path);
		const observed = await this.read(root, true);
		if (observed !== undefined && covered(observed)) return observed;
		return this.locks.withLock(fold(root), async () => {
			const existing = await this.read(root, true);
			if (existing !== undefined && covered(existing)) return existing;
			// 旧索引只有名字；只有同一位置现在发生了已确认的接管，才以真实身份取代该旧提示。
			const children = (existing?.children ?? []).filter((c) => child === undefined || c.identity !== null || c.path !== fold(child.path));
			if (child !== undefined) children.push(child);
			const record = { schemaVersion: 2, root: fold(root), id: existing?.id ?? randomUUID(), children };
			await writeJsonAtomic(this.indexPath(root), { ...record, checksum: checksum(canonicalJson(record)) });
			return record;
		}, deadlineMs === undefined ? undefined : { deadlineMs, label: "工作区归属锁" }, true);
	}

	private async index(): Promise<OwnershipIndex> {
		await this.checkIdentity();
		const record = await this.read(this.workspace);
		if (record === undefined || record.id !== this.indexId) throw new Error("工作区归属记录已变化");
		return record;
	}

	private async insideChild(record: OwnershipIndex, path: string, lookup: (p: string) => Promise<string | undefined>): Promise<boolean> {
		const ids = new Set(record.children.map((c) => c.identity));
		for (const child of record.children) {
			if (covers(fold(child.path), fold(path)) && (child.identity === null || await lookup(child.path) === child.identity)) return true;
		}
		for (let p = path; p !== "."; p = dirname(p).split(sep).join("/")) {
			const id = await lookup(p);
			if (id !== undefined && ids.has(id)) return true;
		}
		return false;
	}

	async restoreScope(paths: readonly string[]): Promise<readonly string[] | undefined> {
		const record = await this.index();
		if (record.children.length === 0) return undefined;
		const stats = new Map<string, Promise<string | undefined>>();
		const lookup = (path: string) => {
			let value = stats.get(path);
			if (value === undefined) { value = directoryIdentity(join(this.workspace, path)); stats.set(path, value); }
			return value;
		};
		const owned: string[] = [];
		for (const path of paths) {
			relativeSafePath(this.workspace, path);
			if (path === ".") continue;
			if (record.children.some((c) => c.identity === null && (covers(c.path, fold(path)) || covers(fold(path), c.path)))) continue;
			let protectedPath = await this.insideChild(record, path, lookup);
			if (!protectedPath && await lookup(path) !== undefined) {
				for (const child of record.children) {
					if (child.identity === null) continue;
					// 子根离开提示位置时，不能证明这个目录不包含它，不能整体删除此目录。
					if (covers(fold(path), fold(child.path)) || await lookup(child.path) !== child.identity) { protectedPath = true; break; }
				}
			}
			if (!protectedPath) owned.push(path);
		}
		return owned;
	}

	async ownedPaths(paths: readonly string[]): Promise<readonly string[]> {
		return paths.length === 0 ? paths : (await this.restoreScope(paths) ?? paths);
	}

	async isDisjointJournal(otherRoot: string, paths: readonly string[]): Promise<boolean> {
		if (resolve(otherRoot) !== otherRoot || fold(otherRoot) === fold(this.workspace)) return false;
		if (isWithin(this.workspace, otherRoot)) {
			// 仅“整个 foreign root 都受保护”才能跳过事务，祖先目录本身不可替换并不代表它的兄弟文件都不相交。
			return this.insideChild(await this.index(), relative(this.workspace, otherRoot).split(sep).join("/"),
				(p) => directoryIdentity(join(this.workspace, p)));
		}
		if (!isWithin(otherRoot, this.workspace)) return false;
		const child = fold(relative(otherRoot, this.workspace).split(sep).join("/"));
		return paths.every((path) => !covers(fold(path), child) && !covers(child, fold(path)));
	}

	async assertOwned(paths: readonly string[]): Promise<void> {
		if ((await this.ownedPaths(paths)).length !== paths.length) throw new Error("nested_workspace_conflict");
	}

	async acquireCommandLock(workspaceLock: WorkspaceLock, session: string, paths: readonly string[], deadlineMs: number) {
		const lease = await workspaceLock.acquireGroup(this.workspace, () => [session], { deadlineMs, label: "工作区事务锁" });
		return couple(lease, () => this.acquireFileFence(paths, deadlineMs, Date.now() + 3_000));
	}

	async acquireMutationLock(workspaceLock: WorkspaceLock, toolFence: MutationFence | (() => Promise<boolean>) = false,
		deadlineMs?: number): Promise<WorkspaceLockLease> {
		const startedAt = Date.now();
		// 首次补记可能在工具栅栏内登记祖先。所有事务均先取工具栅栏再取归属锁，禁止反向等待。
		const transaction = await workspaceLock.acquireGroup(this.workspace, undefined,
			deadlineMs === undefined ? undefined : { deadlineMs, label: "工作区事务锁", startedAt });
		return couple(transaction, async () => {
			const required = typeof toolFence === "function" ? await toolFence() : toolFence;
			return this.acquireTreeFence(required, deadlineMs, startedAt);
		});
	}
}

async function couple(outer: WorkspaceLockLease, acquire: () => Promise<WorkspaceLockLease>): Promise<WorkspaceLockLease> {
	try {
		const inner = await acquire();
		return { release: async () => { try { await inner.release(); } finally { await outer.release(); } } };
	} catch (error) {
		if (!operationHasUnconfirmedExit()) await outer.release();
		throw error;
	}
}
