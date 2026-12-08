import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import { fsyncDirectory, writeContentAddressed, writeJsonAtomic } from "./atomic-fs.ts";
import { FileVersions } from "./file-versions.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { operationHasUnconfirmedExit } from "./operation-context.ts";
import { relativeSafePath } from "./path-safety.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";
import { WorkspaceLock, type WorkspaceLockLease, type WorkspaceLockWait } from "./workspace-lock.ts";

const fold = (path: string) => path.normalize("NFC").toUpperCase().normalize("NFC");
const covers = (parent: string, path: string) => parent === "." || parent === path || path.startsWith(`${parent}/`);
interface Child { readonly path: string; readonly identity: string | null }
interface OwnershipIndex { readonly id: string; readonly children: Child[] }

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
	readonly versions: FileVersions;
	private indexId?: string;
	private claimed = false;

	private constructor(private readonly directory: string, readonly workspace: string, private readonly identity: string) {
		this.locks = new WorkspaceLock({ lockRoot: join(directory, "locks") });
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

	/** 同一配置目录的实际工具批次共享栅栏；仅持有至版本发布完毕，不等待模型输出或下一条输入。 */
	acquireToolFence(wait?: WorkspaceLockWait): Promise<WorkspaceLockLease> { return this.locks.acquire("tool-writes-v1", wait); }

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
