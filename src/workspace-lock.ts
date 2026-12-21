import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { assertStoreReady, unlinkPrivate as unlink } from "./platform-fs.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as waitRetry } from "node:timers/promises";

import { checkOperation, currentOperationContext, operationHasUnconfirmedExit } from "./operation-context.ts";

const LEGACY_OWNER_FILE = "owner.json";
const OWNER_PREFIX = "owner.";
const OWNER_SUFFIX = ".json";
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_RETRY_MS = 50;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;
export const DEFAULT_TOOL_WAIT_MS = 60_000;
/** 会话登记、范围租约和归属核验共用一个亚秒级预算；不截断已开始的事务或补偿。 */
export const COMMAND_LOCK_WAIT_MS = 800;
/** 释放时遇到交接窗口的确认窗口：owner 文件由 open+write 创建，内容会短暂不可解析。 */
const RELEASE_HANDOFF_RETRY_MS = 2;
const RELEASE_HANDOFF_RETRIES = 5;
const inProcessQueues = new Map<string, Promise<void>>();

interface LockOwner {
	readonly pid: number;
	readonly processStartedAt: number;
	readonly workspaceIdentity: string;
	readonly nonce: string;
	readonly leaseExpiresAt: number;
	readonly tool?: string;
	readonly custom?: boolean;
}

interface ValidOwnerState {
	readonly kind: "valid";
	readonly fileName: string;
	readonly owner: LockOwner;
}

type OwnerState =
	| ValidOwnerState
	| { readonly kind: "missing" }
	| { readonly kind: "invalid" };

export interface WorkspaceLockOptions {
	readonly lockRoot?: string;
	readonly leaseMs?: number;
	readonly retryMs?: number;
	readonly acquireTimeoutMs?: number;
	readonly clock?: () => number;
	readonly pathFor?: typeof workspaceLockPath;
	readonly onReclaimed?: (identity: string) => Promise<void>;
}

export interface LiveOwnerWait {
	readonly signal: AbortSignal;
	readonly onWait?: (pid: number, detail?: string) => void;
	readonly deadlineMs?: number;
	readonly startedAt?: number;
	readonly tool?: string;
	readonly custom?: boolean;
	readonly label?: string;
}

export interface LockDeadline { readonly deadlineMs: number; readonly label: string; readonly startedAt?: number }
export type WorkspaceLockWait = LiveOwnerWait | LockDeadline;

export type WorkspaceLockErrorCode = "lock_timeout" | "lock_compromised";

export class WorkspaceLockError extends Error {
	readonly code: WorkspaceLockErrorCode;

	constructor(code: WorkspaceLockErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "WorkspaceLockError";
		this.code = code;
	}
}

export interface WorkspaceLock {
	withLock<T>(workspaceIdentity: string, fn: () => Promise<T>, limit?: LockDeadline): Promise<T>;
	acquire(workspaceIdentity: string, options?: WorkspaceLockWait): Promise<WorkspaceLockLease>;
}

export interface WorkspaceLockLease {
	readonly localPaths?: readonly string[];
	release(): Promise<void>;
}

export class WorkspaceLock {
	private readonly lockRoot: string;
	private readonly pathFor: typeof workspaceLockPath;
	private readonly onReclaimed?: WorkspaceLockOptions["onReclaimed"];
	private readonly leaseMs: number;
	private readonly retryMs: number;
	private readonly acquireTimeoutMs: number;
	private readonly clock: () => number;
	/** 同进程不同窗口也能在交接时立即重试；能否取得锁仍由磁盘 owner 和原子 rename 决定。 */
	private static readonly localReleases = new Map<string, AbortSignal>();

	constructor(options: WorkspaceLockOptions = {}) {
		this.lockRoot = options.lockRoot ?? join(tmpdir(), "pi-undo-workspace-locks");
		this.pathFor = options.pathFor ?? workspaceLockPath;
		this.onReclaimed = options.onReclaimed;
		this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
		this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
		this.acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
		this.clock = options.clock ?? Date.now;
		assertPositive(this.leaseMs, "leaseMs");
		assertPositive(this.retryMs, "retryMs");
		assertPositive(this.acquireTimeoutMs, "acquireTimeoutMs");
	}

	async withLock<T>(workspaceIdentity: string, fn: () => Promise<T>, limit?: LockDeadline, exclusive = false): Promise<T> {
		if (workspaceIdentity.length === 0) {
			throw new WorkspaceLockError("lock_compromised", "workspace identity 不能为空");
		}
		const budget = limit ?? { deadlineMs: this.clock() + this.acquireTimeoutMs, label: "工作区锁" };
		const lockDirectory = this.pathFor(this.lockRoot, workspaceIdentity);
		return enqueue(lockDirectory, budget, this.clock, async () => {
			const lease = exclusive ? await this.acquireGroup(workspaceIdentity, undefined, budget)
				: await this.acquire(workspaceIdentity, budget);
			try {
				// 只能在取得同一库锁之后检查，防止排队中的写者在中断后重建空库。
				if (workspaceIdentity.startsWith("snapshot-store:")) {
					await assertStoreReady(dirname(workspaceIdentity.slice("snapshot-store:".length)));
				}
				return await fn();
			} finally {
				if (!operationHasUnconfirmedExit()) await lease.release();
			}
		});
	}

	/** 仅用于由外层入口锁保护发布的独立锁目录；释放和续租仍可能与读取交错。 */
	async activeIdentities(unrelated?: (name: string) => Promise<boolean>): Promise<string[]> {
		const result: string[] = [];
		const names = await readdir(this.lockRoot).catch((error) => {
			if (hasErrorCode(error, "ENOENT")) return [];
			throw error;
		});
		for (const name of names) {
			if (!name.endsWith(".lock")) continue;
			const dir = join(this.lockRoot, name);
			let state = await readOwnerState(dir);
			for (let i = 0; state.kind === "invalid" && i < RELEASE_HANDOFF_RETRIES; i++) {
				await delay(RELEASE_HANDOFF_RETRY_MS);
				state = await readOwnerState(dir);
			}
			if (state.kind === "missing") continue;
			if (state.kind !== "valid" && await unrelated?.(name)) continue;
			if (state.kind !== "valid" || this.pathFor(this.lockRoot, state.owner.workspaceIdentity) !== dir) {
				throw new WorkspaceLockError("lock_compromised", "无法核验在用的工作区写入锁");
			}
			// 共享租约不会触发 waitForRelease；扫描时也要回收已过期且确认退出的持有者。
			if (state.owner.leaseExpiresAt <= this.clock() && await this.reclaimStaleLease(dir, state.owner.workspaceIdentity, state)) continue;
			result.push(state.owner.workspaceIdentity);
		}
		return result;
	}

	async acquire(workspaceIdentity: string, options?: WorkspaceLockWait): Promise<WorkspaceLockLease> {
		return (await this.waitForTurn(workspaceIdentity, options, true))!;
	}

	/** 原锁只保护成员查重和发布。不同成员共享访问；不指定成员时独占，等待期间不占入口。 */
	async acquireGroup(identity: string, select?: (active: ReadonlySet<string>) => Promise<readonly string[]> | readonly string[],
		options?: LockDeadline): Promise<WorkspaceLockLease> {
		const budget = options ?? { deadlineMs: this.clock() + this.acquireTimeoutMs, label: "工作区锁" };
		const members = new WorkspaceLock({ lockRoot: workspaceLockPath(this.lockRoot, identity) + ".members",
			leaseMs: this.leaseMs, retryMs: this.retryMs, clock: this.clock, acquireTimeoutMs: this.acquireTimeoutMs });
		for (;;) {
			const gate = await this.acquire(identity, budget);
			let blocking: string | undefined;
			const held: WorkspaceLockLease[] = [];
			const release = async () => {
				const results = await Promise.allSettled(held.map((lease) => lease.release()));
				const failed = results.find((result) => result.status === "rejected");
				if (failed) throw failed.reason;
			};
			let exclusive = false;
			try {
				try {
					const active = new Set(await members.activeIdentities());
					if (!select) {
						blocking = active.values().next().value;
						if (!blocking) { exclusive = true; return gate; }
					} else {
						const keys = [...new Set(await select(active))];
						if (!keys.length) throw new Error("共享锁缺少成员");
						blocking = keys.find((key) => active.has(key));
						if (!blocking) {
							for (const key of keys) held.push(await members.acquire(key, budget));
							return { release };
						}
					}
				} finally {
					if (!exclusive && !operationHasUnconfirmedExit()) await gate.release();
				}
			} catch (error) {
				if (!operationHasUnconfirmedExit()) await release();
				throw error;
			}
			await members.waitForRelease(blocking, budget);
		}
	}

	/** 只等待当前租约结束，不发布新租约；调用方须回到入口锁内重新核验所有冲突范围。 */
	async waitForRelease(workspaceIdentity: string, options?: WorkspaceLockWait): Promise<void> {
		await this.waitForTurn(workspaceIdentity, options, false);
	}

	private async waitForTurn(workspaceIdentity: string, options: WorkspaceLockWait | undefined, publish: boolean) {
		if (workspaceIdentity.length === 0) {
			throw new WorkspaceLockError("lock_compromised", "workspace identity 不能为空");
		}
		const wait = options && "signal" in options ? options : undefined;
		const started = options?.startedAt ?? this.clock();
		const ordinaryDeadline = this.clock() + this.acquireTimeoutMs;
		let hardDeadline = Math.min(options?.deadlineMs ?? (wait ? started + DEFAULT_TOOL_WAIT_MS : ordinaryDeadline),
			wait ? Infinity : ordinaryDeadline);
		let deadline = ordinaryDeadline, tryPublish = true, notified = false;
		let observed: LockOwner | undefined;
		const detail = () => observed && `等待 ${Math.max(0, this.clock() - started)}ms，${wait?.tool ?? options?.label ?? "当前操作"} → ${observed.tool ?? "工作区操作"}（PID ${observed.pid}）`;
		const timedOut = () => new WorkspaceLockError("lock_timeout",
			(options?.label ? `未取得${options.label}` : "workspace lock 获取超时") + (observed ? "；" + detail() : ""));
		wait?.signal.throwIfAborted();
		await mkdir(this.lockRoot, { recursive: true });
		const lockDirectory = this.pathFor(this.lockRoot, workspaceIdentity);

		while (true) {
			checkOperation();
			wait?.signal.throwIfAborted();
			if (this.clock() >= hardDeadline) throw timedOut();
			const localOwner = WorkspaceLock.localReleases.get(lockDirectory);
			if (publish && tryPublish) {
				const lease = await this.tryAcquire(lockDirectory, workspaceIdentity, wait);
				if (lease) {
					// 取消与原子发布交错时，交还自己刚取得的锁；不能遗留迟到的租约。
					try {
						checkOperation();
						wait?.signal.throwIfAborted();
						if (this.clock() >= hardDeadline) throw timedOut();
					} catch (error) {
						await lease.release();
						throw error;
					}
					return lease;
				}
			}
			const state = await readOwnerState(lockDirectory), now = this.clock();
			if (!publish && state.kind === "missing") return;
			if (!wait && state.kind === "valid") observed = state.owner;
			const live = wait && liveOwner(state, workspaceIdentity, now);
			tryPublish = !live; // 健康持锁期间只读轮询，不反复创建候选目录。
			if (live && (live.nonce !== observed?.nonce || live.leaseExpiresAt > observed.leaseExpiresAt)) {
				observed = live;
				// 自定义工具可能同步调用另一个 SDK 会话。疑似父调用时仅给短暂交接时间，不抢锁。
				if (wait?.tool && live.custom && (live.pid === process.pid || live.pid === process.ppid)) {
					hardDeadline = Math.min(hardDeadline, now + 2_000);
				}
				// 仅交接或续租能延长等待；单条远期时间戳不能使损坏的记录永久有效。
				deadline = Math.max(now + this.acquireTimeoutMs, Math.min(live.leaseExpiresAt, now + this.leaseMs));
			}
			if (!live && await this.reclaimStaleLease(lockDirectory, workspaceIdentity, state)) continue;
			if (now >= Math.min(deadline, hardDeadline)) throw timedOut();
			if (live && !notified && now >= Math.min(ordinaryDeadline, started + 5_000)) {
				notified = true;
				try { if (wait.tool) wait.onWait?.(live.pid, detail()); else wait.onWait?.(live.pid); } catch { /* 提示失败不影响锁协议。 */ }
			}
			const ms = Math.min(deadline - now, hardDeadline - now, live && notified ? Math.max(100, this.retryMs) : this.retryMs);
			const released = localOwner ?? WorkspaceLock.localReleases.get(lockDirectory);
			const signal = released && wait ? AbortSignal.any([released, wait.signal]) : released ?? wait?.signal;
			if (signal === undefined) await delay(ms);
			else await waitRetry(ms, undefined, { signal }).catch((error: unknown) => {
				wait?.signal.throwIfAborted();
				if (!signal.aborted) throw error;
			});
		}
	}

	private async tryAcquire(lockDirectory: string, workspaceIdentity: string, wait?: LiveOwnerWait): Promise<WorkspaceLockLease | undefined> {
		const owner: LockOwner = {
			pid: process.pid, processStartedAt: currentProcessStartedAt(this.clock()), workspaceIdentity,
			nonce: randomBytes(16).toString("hex"), leaseExpiresAt: this.clock() + this.leaseMs,
			...(wait?.tool ? { tool: wait.tool, custom: wait.custom === true } : {}),
		};
		const candidateDirectory = `${lockDirectory}.candidate.${process.pid}.${owner.nonce}`;
		const ownerFile = ownerFileName(owner.nonce);
		let published = false;
		try {
			await mkdir(candidateDirectory);
			await writeOwnerInitial(candidateDirectory, ownerFile, owner);
			await rename(candidateDirectory, lockDirectory);
			published = true;
		} catch (error) {
			if (!isPublishCollision(error) && !await pathExists(lockDirectory)) throw error;
		} finally {
			if (!published) await rm(candidateDirectory, { recursive: true, force: true }).catch(() => {});
		}
		return published ? this.startLease(lockDirectory, ownerFile, owner) : undefined;
	}

	private startLease(
		lockDirectory: string,
		ownerFile: string,
		owner: LockOwner,
	): { release(): Promise<void> } {
		const released = new AbortController();
		WorkspaceLock.localReleases.set(lockDirectory, released.signal);
		let renewal = Promise.resolve();
		let compromised: WorkspaceLockError | undefined;
		const heartbeat = setInterval(() => {
			renewal = renewal.then(async () => {
				if (compromised !== undefined) {
					return;
				}
				try {
					await this.renew(lockDirectory, ownerFile, owner);
				} catch (error) {
					compromised = asCompromised(error);
				}
			});
		}, Math.max(10, Math.floor(this.leaseMs / 3)));
		heartbeat.unref();

		return {
			release: async () => {
				clearInterval(heartbeat);
				try {
					await renewal;
					if (compromised !== undefined) throw compromised;
					await releaseOwner(lockDirectory, ownerFile, owner.nonce);
				} finally {
					if (WorkspaceLock.localReleases.get(lockDirectory) === released.signal) WorkspaceLock.localReleases.delete(lockDirectory);
					released.abort();
				}
			},
		};
	}

	private async renew(lockDirectory: string, ownerFile: string, owner: LockOwner): Promise<void> {
		const current = await readOwnerState(lockDirectory);
		if (!sameOwner(current, ownerFile, owner.nonce)) {
			throw new WorkspaceLockError("lock_compromised", "workspace lock owner 已变化");
		}
		const temporaryFile = `.renew.${owner.nonce}.${randomBytes(8).toString("hex")}`;
		const temporaryPath = join(lockDirectory, temporaryFile);
		try {
			await writeFile(
				temporaryPath,
				serializeOwner({ ...owner, leaseExpiresAt: this.clock() + this.leaseMs }),
				{ flag: "wx", mode: 0o600 },
			);
			const verified = await readOwnerState(lockDirectory, new Set([temporaryFile]));
			if (!sameOwner(verified, ownerFile, owner.nonce)) {
				throw new WorkspaceLockError("lock_compromised", "workspace lock owner 续租校验失败");
			}
			await rename(temporaryPath, join(lockDirectory, ownerFile));
		} finally {
			await rm(temporaryPath, { force: true }).catch(() => {});
		}
	}

	private async reclaimStaleLease(lockDirectory: string, workspaceIdentity: string, state: OwnerState): Promise<boolean> {
		if (state.kind === "invalid") {
			return false;
		}
		if (state.kind === "missing") {
			const metadata = await stat(lockDirectory).catch(() => null);
			if (metadata === null) {
				return true;
			}
			if (this.clock() - metadata.mtimeMs <= this.leaseMs) {
				return false;
			}
			return removeEmptyDirectory(lockDirectory);
		}
		if (
			state.owner.workspaceIdentity !== workspaceIdentity ||
			state.owner.leaseExpiresAt > this.clock() ||
			!ownerProcessIsConfirmedDead(state.owner)
		) {
			return false;
		}

		const verified = await readOwnerState(lockDirectory);
		if (!sameOwner(verified, state.fileName, state.owner.nonce)) {
			return false;
		}
		try {
			await unlink(join(lockDirectory, state.fileName));
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) {
				return false;
			}
			throw error;
		}
		await this.onReclaimed?.(workspaceIdentity);
		return removeEmptyDirectory(lockDirectory);
	}
}

export function workspaceLockPath(lockRoot: string, workspaceIdentity: string): string {
	const digest = createHash("sha256").update(workspaceIdentity).digest("hex");
	return join(lockRoot, `${digest}.lock`);
}

async function enqueue<T>(queueKey: string, limit: LockDeadline, clock: () => number, fn: () => Promise<T>): Promise<T> {
	const previous = inProcessQueues.get(queueKey);
	let finish!: () => void;
	const done = new Promise<void>((resolve) => { finish = resolve; });
	// 即使本项取消，其后继也必须等前驱完成，不能让超时的排队者执行迟到的 fn。
	const current = previous ? previous.then(() => done) : done;
	inProcessQueues.set(queueKey, current);
	try {
		if (previous) {
			const signal = currentOperationContext()?.signal;
			const timer = new AbortController();
			try {
				checkOperation();
				await Promise.race([previous, waitRetry(Math.max(0, limit.deadlineMs - clock()), undefined, {
					signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
				}).then(() => { throw new WorkspaceLockError("lock_timeout", `未取得${limit.label}（进程内排队）`); })]);
			} catch (error) { checkOperation(); throw error; }
			finally { timer.abort(); }
		}
		return await fn();
	} finally {
		finish();
		void current.then(() => { if (inProcessQueues.get(queueKey) === current) inProcessQueues.delete(queueKey); });
	}
}

async function readOwnerState(lockDirectory: string, ignoredFiles = new Set<string>()): Promise<OwnerState> {
	let entries;
	try {
		entries = await readdir(lockDirectory, { withFileTypes: true });
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return { kind: "missing" };
		}
		return { kind: "invalid" };
	}
	const visible = entries.filter((entry) => !ignoredFiles.has(entry.name));
	if (visible.length === 0) {
		return { kind: "missing" };
	}
	if (visible.length !== 1 || !visible[0].isFile() || !isOwnerFileName(visible[0].name)) {
		return { kind: "invalid" };
	}
	const fileName = visible[0].name;
	try {
		const value: unknown = JSON.parse(await readFile(join(lockDirectory, fileName), "utf8"));
		if (!isLockOwner(value) || (fileName !== LEGACY_OWNER_FILE && fileName !== ownerFileName(value.nonce))) {
			return { kind: "invalid" };
		}
		return { kind: "valid", fileName, owner: value };
	} catch {
		return { kind: "invalid" };
	}
}

async function writeOwnerInitial(lockDirectory: string, fileName: string, owner: LockOwner): Promise<void> {
	await writeFile(join(lockDirectory, fileName), serializeOwner(owner), { flag: "wx", mode: 0o600 });
}

async function releaseOwner(lockDirectory: string, ownerFile: string, nonce: string): Promise<void> {
	const current = await readOwnerState(lockDirectory);
	if (!sameOwner(current, ownerFile, nonce)) {
		throw new WorkspaceLockError("lock_compromised", "workspace lock release 时 owner 已变化");
	}
	await unlink(join(lockDirectory, ownerFile));
	if (await removeEmptyDirectory(lockDirectory)) return;
	// 目录非空：可能已有新 owner 接管，也可能正处于「目录已重建、owner 文件尚未写完」的交接窗口。
	// owner 文件由 open+write 创建，内容会短暂不可解析；给接管方一个有限窗口，避免把正常交接误判为 compromised。
	for (let attempt = 0; attempt <= RELEASE_HANDOFF_RETRIES; attempt += 1) {
		const replacement = await readOwnerState(lockDirectory);
		if (replacement.kind === "valid") {
			if (replacement.owner.nonce !== nonce) return;
			break;
		}
		// 无 owner 文件说明目录已被删除或刚由下一个 owner 重建：锁已经交出。
		if (replacement.kind === "missing") return;
		await delay(RELEASE_HANDOFF_RETRY_MS);
	}
	throw new WorkspaceLockError("lock_compromised", "workspace lock release 时目录已被复用");
}

async function removeEmptyDirectory(directory: string): Promise<boolean> {
	try {
		await rmdir(directory);
		return true;
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return true;
		}
		if (hasErrorCode(error, "ENOTEMPTY") || hasErrorCode(error, "EEXIST")) {
			return false;
		}
		throw error;
	}
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) {
			return false;
		}
		throw error;
	}
}

function sameOwner(state: OwnerState, fileName: string, nonce: string): state is ValidOwnerState {
	return state.kind === "valid" && state.fileName === fileName && state.owner.nonce === nonce;
}

function isOwnerFileName(fileName: string): boolean {
	return fileName === LEGACY_OWNER_FILE || (
		fileName.startsWith(OWNER_PREFIX) &&
		fileName.endsWith(OWNER_SUFFIX) &&
		/^[0-9a-f]{32}$/.test(fileName.slice(OWNER_PREFIX.length, -OWNER_SUFFIX.length))
	);
}

function ownerFileName(nonce: string): string {
	return `${OWNER_PREFIX}${nonce}${OWNER_SUFFIX}`;
}

function serializeOwner(owner: LockOwner): string {
	return `${JSON.stringify(owner)}\n`;
}

function isLockOwner(value: unknown): value is LockOwner {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	return (
		typeof record.pid === "number" &&
		Number.isInteger(record.pid) &&
		typeof record.processStartedAt === "number" &&
		Number.isFinite(record.processStartedAt) &&
		typeof record.workspaceIdentity === "string" &&
		record.workspaceIdentity.length > 0 &&
		typeof record.nonce === "string" &&
		record.nonce.length > 0 &&
		(record.tool === undefined || (typeof record.tool === "string" && /^[\p{L}\p{N}_.:-]{1,96}$/u.test(record.tool))) &&
		(record.custom === undefined || typeof record.custom === "boolean") &&
		typeof record.leaseExpiresAt === "number" &&
		Number.isFinite(record.leaseExpiresAt)
	);
}

function currentProcessStartedAt(now: number): number {
	return Math.floor(now - process.uptime() * 1_000);
}

function liveOwner(state: OwnerState, identity: string, now: number): LockOwner | undefined {
	if (state.kind !== "valid" || state.owner.workspaceIdentity !== identity || state.owner.pid <= 0 || state.owner.leaseExpiresAt <= now) return;
	try { process.kill(state.owner.pid, 0); return state.owner; } catch { return; }
}

function ownerProcessIsConfirmedDead(owner: LockOwner): boolean {
	if (owner.pid <= 0 || !Number.isFinite(owner.processStartedAt)) {
		return false;
	}
	try {
		process.kill(owner.pid, 0);
		return false;
	} catch (error) {
		return hasErrorCode(error, "ESRCH");
	}
}

function asCompromised(error: unknown): WorkspaceLockError {
	return error instanceof WorkspaceLockError
		? error
		: new WorkspaceLockError("lock_compromised", "workspace lock 续租失败", { cause: error });
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function assertPositive(value: number, name: string): void {
	if (!Number.isFinite(value) || value <= 0) {
		throw new RangeError(`${name} 必须是正数`);
	}
}

function isPublishCollision(error: unknown): boolean {
	return hasErrorCode(error, "EEXIST") || hasErrorCode(error, "ENOTEMPTY");
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
