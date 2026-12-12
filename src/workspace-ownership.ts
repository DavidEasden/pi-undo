import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import { fsyncDirectory, writeContentAddressed, writeJsonAtomic } from "./atomic-fs.ts";
import { FileVersions } from "./file-versions.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { operationHasUnconfirmedExit } from "./operation-context.ts";
import { assertNoSymlinkEscape, assertNoSymlinkParents, relativeSafePath } from "./path-safety.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";
import { WorkspaceLock, type WorkspaceLockLease, type WorkspaceLockWait } from "./workspace-lock.ts";

const fold = (path: string) => path.normalize("NFC").toUpperCase().normalize("NFC");
const covers = (parent: string, path: string) => parent === "." || parent === path || path.startsWith(`${parent}/`);
interface Child { readonly path: string; readonly identity: string | null }
interface OwnershipIndex { readonly id: string; readonly children: Child[] }
interface ActiveSession { readonly id: string; readonly pid: number; readonly store: string }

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

	private constructor(private readonly directory: string, readonly workspace: string, private readonly identity: string) {
		this.locks = new WorkspaceLock({ lockRoot: join(directory, "locks") });
		this.scopes = new WorkspaceLock({ lockRoot: join(directory, "tool-scopes-v1") });
		this.versions = new FileVersions(join(directory, "file-versions-v1"), workspace);
	}

	static async open(directory: string, cwd: string, privateRoot?: string): Promise<WorkspaceOwnership> {
		const workspace = await realpath(cwd), identity = await directoryIdentity(workspace);
		if (identity === undefined) throw new Error("工作区不是目录");
		const base = await prospectiveCanonicalPath(directory);
		if (isWithin(fold(workspace), fold(base)) || isWithin(fold(base), fold(workspace))) {
			throw new Error("嵌套工作区登记目录必须独立于工作区");
		}
		await mkdir(base, { recursive: true, mode: 0o700 });
		const owner = new WorkspaceOwnership(base, workspace, identity);
		const binding = privateRoot === undefined ? undefined : join(privateRoot, `workspace-owner-${checksum(fold(workspace))}`);
		const expected = binding === undefined ? undefined : await readFile(binding, "utf8").catch((error) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		const own = expected === undefined ? await owner.registerBelow(workspace) : await owner.read(workspace);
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
		if (await directoryIdentity(this.workspace) !== this.identity) throw new Error("workspace_identity_changed：工作区目录已替换或移动");
	}

	hasClaim(): boolean { return this.claimed; }

	async claim(): Promise<void> {
		await this.checkIdentity();
		if (this.claimed) return;
		for (let ancestor = dirname(this.workspace); !isWithin(fold(ancestor), fold(this.directory)); ancestor = dirname(ancestor)) {
			const path = relativeSafePath(ancestor, relative(ancestor, this.workspace).split(sep).join("/"));
			await this.registerBelow(ancestor, { path, identity: this.identity });
			if (dirname(ancestor) === ancestor) break;
		}
		await this.checkIdentity();
		this.claimed = true;
	}

	/** 入口串行化范围登记，不互相覆盖的本地批次只持各自的范围锁。未知工具和恢复必须等所有在途批次。 */
	async acquireToolFence(wait?: WorkspaceLockWait, paths?: readonly string[]): Promise<WorkspaceLockLease> {
		const root = fold(this.workspace);
		for (;;) {
			const gate = await this.locks.acquire("tool-writes-v1", wait);
			let blocking: string | undefined, scoped: WorkspaceLockLease | undefined;
			try {
				const active = await this.scopes.activeIdentities();
				if (paths?.length) blocking = active.find((other) => isWithin(root, other) || isWithin(other, root));
				if (!blocking) {
					if (!paths?.length || !await this.localTargets(paths)) {
						for (const other of active) {
							if (isWithin(root, other) || isWithin(other, root)) {
								await this.scopes.waitForRelease(other, wait);
								await gate.release();
								await this.scopes.waitForRelease(other, wait);
								return this.acquireToolFence(wait, paths);
							}
							await this.scopes.waitForRelease(other, wait);
						}
						return gate;
					}
					scoped = await this.scopes.acquire(root, wait);
				}
			} catch (error) {
				await gate.release();
				throw error;
			}
			try { await gate.release(); }
			catch (error) { await scoped?.release(); throw error; }
			if (scoped) return scoped;
			// 仅本项目排队时不能堵住其他项目。醒来后重新核对范围和实际文件，不能直接开始写。
			await this.scopes.waitForRelease(blocking!, wait);
		}
	}

	private async localTargets(paths: readonly string[]): Promise<boolean> {
		try {
			await this.checkIdentity();
			// 排除 Pi 会展开或改写的路径（~、@、特殊空格等）；普通中文文件名和空格无需全局锁。
			if (paths.some((p) => !/^[\p{L}\p{N}\p{M}_./ -]+$/u.test(p))) return false;
			await assertNoSymlinkParents(this.workspace, paths);
			for (const path of paths) {
				const file = await lstat(join(this.workspace, path)).catch((error) => {
					if (error.code !== "ENOENT") throw error;
					return undefined;
				});
				if (file && (!file.isFile() || file.nlink !== 1)) return false;
			}
			return true;
		} catch { return false; }
	}

	async withToolFence<T>(operation: () => Promise<T>): Promise<T> {
		const lease = await this.acquireToolFence();
		try { return await operation(); } finally { if (!operationHasUnconfirmedExit()) await lease.release(); }
	}

	async acquireTreeFence(): Promise<WorkspaceLockLease> {
		return couple(await this.locks.acquire(fold(this.workspace)), () => this.acquireToolFence());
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
	private async withSessions<T>(identity: string, fn: (active: ActiveSession[] | undefined) => Promise<T>) {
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
		});
	}

	async trackSession(privateRoot: string) {
		const identity = this.identity, store = checksum(privateRoot), id = randomUUID();
		const save = (active: ActiveSession[]) => writeJsonAtomic(join(this.directory, "sessions-" + checksum(identity) + ".json"),
			{ active, checksum: checksum(canonicalJson({ identity, active })) });
		await this.withSessions(identity, async (active) => {
			await this.checkIdentity();
			await save([...(active ?? []), { id, pid: process.pid, store }]);
		});
		let closed = false;
		return (clean: boolean) => this.withSessions(identity, async (active) => {
			if (closed) return;
			if (!active?.some((s) => s.id === id)) { closed = true; return; }
			await save(clean ? active.filter((s) => s.id !== id && (s.store !== store || !hasExited(s.pid)))
				: active.map((s) => s.id === id ? { ...s, pid: 0 } : s));
			closed = true;
		});
	}

	/** 调用方已持有父目录事务锁、登记锁与工具栅栏。交还仅解除当前父根的一条登记，不动文件、版本或更深的子根。 */
	async reclaim(path: string): Promise<void> {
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
		});
	}

	private async registerBelow(root: string, child?: Child): Promise<OwnershipIndex> {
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
		});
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

	async acquireMutationLock(workspaceLock: WorkspaceLock, toolFence = false, deadlineMs?: number): Promise<WorkspaceLockLease> {
		const limit = (label: string) => deadlineMs === undefined ? undefined : { deadlineMs, label };
		const lease = await couple(await workspaceLock.acquire(this.workspace, limit("工作区事务锁")),
			() => this.locks.acquire(fold(this.workspace), limit("工作区归属锁")));
		return toolFence ? couple(lease, () => this.acquireToolFence(limit("工具写入锁"))) : lease;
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
