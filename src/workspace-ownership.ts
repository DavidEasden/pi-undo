import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import { fsyncDirectory, writeContentAddressed, writeJsonAtomic } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { operationHasUnconfirmedExit } from "./operation-context.ts";
import { MutationPathIndex, relativeSafePath } from "./path-safety.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";
import { WorkspaceLock, type WorkspaceLockLease } from "./workspace-lock.ts";

// 同一工作区可能通过不同的大小写或 Unicode 组合形式访问。宁可多保护，不漏保护。
const fold = (path: string) => path.normalize("NFC").toUpperCase().normalize("NFC");
const covers = (parent: string, path: string) => parent === path || path.startsWith(`${parent}/`);

interface OwnershipIndex { readonly id: string; readonly children: string[] }

/** 每个规范目录只索引与自己有关的独立子工作区，不扫描工作区文件或其他会话的历史。 */
export class WorkspaceOwnership {
	private readonly locks: WorkspaceLock;
	private indexId?: string;

	private constructor(private readonly directory: string, readonly workspace: string) {
		this.locks = new WorkspaceLock({ lockRoot: join(directory, "locks") });
	}

	static async register(directory: string, cwd: string, privateRoot?: string): Promise<WorkspaceOwnership> {
		const workspace = await realpath(cwd);
		const base = await prospectiveCanonicalPath(directory);
		if (isWithin(fold(workspace), fold(base)) || isWithin(fold(base), fold(workspace))) {
			throw new Error("嵌套工作区登记目录必须独立于工作区");
		}
		await mkdir(base, { recursive: true, mode: 0o700 });
		const owner = new WorkspaceOwnership(base, workspace);
		// 已使用本版的历史绑定登记记录的身份；换配置目录或丢失索引不能变成“没有子根”。
		const binding = privateRoot === undefined ? undefined : join(privateRoot, `workspace-owner-${checksum(fold(workspace))}`);
		const expected = binding === undefined ? undefined : await readFile(binding, "utf8").catch((error) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		const own = expected === undefined ? await owner.registerBelow(workspace) : await owner.read(workspace);
		if (own === undefined || (expected !== undefined && expected !== own.id)) throw new Error("工作区归属记录与撤销历史不匹配");
		owner.indexId = own.id;
		// 子会话就绪前必须通知所有可能管理它的祖先，包括尚未开过 Pi 的目录。一次只拿一把锁；
		// 新边界要么先于父事务可见，要么等它全部结束。包含登记目录的祖先不可能作为工作区。
		for (let ancestor = dirname(workspace); !isWithin(fold(ancestor), fold(base)); ancestor = dirname(ancestor)) {
			const child = fold(relative(ancestor, workspace).split(sep).join("/"));
			await owner.registerBelow(ancestor, relativeSafePath(ancestor, child));
			if (dirname(ancestor) === ancestor) break;
		}
		await fsyncDirectory(dirname(base));
		if (binding !== undefined && expected === undefined) await writeContentAddressed(binding, Buffer.from(own.id), 0o600);
		return owner;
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
			if (record.schemaVersion !== 1 || record.root !== fold(root) || typeof record.id !== "string" ||
				!/^[a-f0-9-]{36}$/.test(record.id) || !Array.isArray(record.children) ||
				digest !== checksum(canonicalJson(record))) throw new Error("工作区归属记录校验失败");
			let previous = "";
			for (const child of record.children) {
				if (typeof child !== "string" || child === "." || child <= previous || fold(child) !== child) {
					throw new Error("子工作区边界无效");
				}
				relativeSafePath(root, child);
				previous = child;
			}
			return { id: record.id, children: record.children };
		} finally { await file.close(); }
	}

	private async registerBelow(root: string, child?: string): Promise<OwnershipIndex> {
		const covered = (record: OwnershipIndex) => child === undefined || record.children.some((path) => covers(path, child));
		const observed = await this.read(root, true);
		if (observed !== undefined && covered(observed)) return observed;
		return this.locks.withLock(fold(root), async () => {
			const existing = await this.read(root, true);
			if (existing !== undefined && covered(existing)) return existing;
			// 较近的子根已经保护整棵子树。折叠只扩大保护范围，不会因会话退出而缩小。
			const children = child === undefined ? [] : [...(existing?.children ?? []).filter((path) => !covers(child, path)), child].sort();
			const record = { schemaVersion: 1, root: fold(root), id: existing?.id ?? randomUUID(), children };
			await writeJsonAtomic(this.indexPath(root), { ...record, checksum: checksum(canonicalJson(record)) });
			return record;
		});
	}

	private async children(): Promise<string[]> {
		const record = await this.read(this.workspace);
		if (record === undefined || record.id !== this.indexId) throw new Error("工作区归属记录已变化");
		return record.children;
	}

	/** undefined 表示没有独立子根；即使本次没有子路径变化，树导航也必须限制验证和补偿范围。 */
	async restoreScope(paths: readonly string[]): Promise<readonly string[] | undefined> {
		const children = await this.children();
		if (children.length === 0) return undefined;
		const index = new MutationPathIndex(children, []);
		// 不能删除或替换子根的祖先目录；同前缀的兄弟目录不受影响。
		return paths.filter((path) => path !== "." && !index.affects(fold(path)));
	}

	async ownedPaths(paths: readonly string[]): Promise<readonly string[]> {
		return paths.length === 0 ? paths : (await this.restoreScope(paths) ?? paths);
	}

	/** 共用 --session-dir 时只忽略证明不相交的嵌套事务；其他身份不匹配仍交给恢复器。 */
	async isDisjointJournal(otherRoot: string, paths: readonly string[]): Promise<boolean> {
		if (resolve(otherRoot) !== otherRoot || fold(otherRoot) === fold(this.workspace)) return false;
		if (isWithin(this.workspace, otherRoot)) {
			const subtree = fold(relative(this.workspace, otherRoot).split(sep).join("/"));
			return (await this.children()).some((child) => covers(child, subtree));
		}
		if (!isWithin(otherRoot, this.workspace)) return false;
		const child = fold(relative(otherRoot, this.workspace).split(sep).join("/"));
		return paths.every((path) => path !== "." && !covers(fold(path), child) && !covers(child, fold(path)));
	}

	async assertOwned(paths: readonly string[]): Promise<void> {
		if ((await this.ownedPaths(paths)).length !== paths.length) throw new Error("nested_workspace_conflict");
	}

	/** 保留旧版本使用的同根锁；登记锁放在共享私有目录，不依赖两个进程的 TMPDIR 相同。 */
	async acquireMutationLock(workspaceLock: WorkspaceLock): Promise<WorkspaceLockLease> {
		const lease = await workspaceLock.acquire(this.workspace);
		try {
			const fence = await this.locks.acquire(fold(this.workspace));
			return {
				release: async () => {
					try { await fence.release(); } finally { await lease.release(); }
				},
			};
		} catch (error) {
			if (!operationHasUnconfirmedExit()) await lease.release();
			throw error;
		}
	}
}
