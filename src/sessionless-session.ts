import { appendFile, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { fsyncDirectory, fsyncFile, writeBytesAtomic } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import type { HomeWorkspace } from "./external-directory.ts";
import { assertNoSymlinkEscape } from "./path-safety.ts";
import { isWithin, prospectiveCanonicalPath } from "./snapshot-store.ts";

type ReadonlySessionManager = ExtensionContext["sessionManager"];

interface SessionlessEntry {
	readonly type: string;
	readonly id: string;
	readonly parentId: string | null;
	readonly [key: string]: unknown;
}

interface SessionlessHeader {
	readonly type: "session";
	readonly version: 3;
	readonly id: string;
	readonly timestamp: string;
	readonly cwd: string;
}

function fold(path: string): string {
	return path.normalize("NFC").toUpperCase().normalize("NFC");
}

function hasErrorCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEntryRecord(value: unknown): value is SessionlessEntry {
	return isRecord(value) && typeof value.type === "string" && typeof value.id === "string" && value.id.length > 0 &&
		(value.parentId === null || typeof value.parentId === "string");
}

function isHeaderRecord(value: unknown, workspace: string): value is SessionlessHeader {
	return isRecord(value) && value.type === "session" && typeof value.id === "string" && value.id.length > 0 &&
		typeof value.timestamp === "string" && value.timestamp.length > 0 && typeof value.cwd === "string" &&
		fold(resolve(value.cwd)) === fold(workspace);
}

function sameEntryIgnoringParent(existing: SessionlessEntry, incoming: SessionlessEntry): boolean {
	return canonicalJson({ ...existing, parentId: null }) === canonicalJson({ ...incoming, parentId: null });
}

function parseSessionFile(text: string, workspace: string): {
	readonly header: SessionlessHeader;
	readonly entries: SessionlessEntry[];
	readonly needsLeadingNewline: boolean;
	readonly dirty: boolean;
} {
	const lines = text.split("\n");
	let rawHeader: unknown;
	try {
		rawHeader = JSON.parse(lines[0] ?? "");
	} catch {
		throw new Error("无会话私有历史缺乏有效的 session header");
	}
	if (!isHeaderRecord(rawHeader, workspace)) throw new Error("无会话私有历史的 session header 无效");
	const header: SessionlessHeader = {
		type: "session",
		version: 3,
		id: rawHeader.id,
		timestamp: rawHeader.timestamp,
		cwd: rawHeader.cwd,
	};
	const entries: SessionlessEntry[] = [];
	const seen = new Set<string>();
	let dirty = text.length > 0 && !text.endsWith("\n");
	for (let index = 1; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined || line.trim() === "") {
			if (index < lines.length - 1) dirty = true;
			continue;
		}
		let candidate: unknown;
		try {
			candidate = JSON.parse(line);
		} catch {
			dirty = true;
			continue;
		}
		if (!isEntryRecord(candidate) || seen.has(candidate.id)) {
			dirty = true;
			continue;
		}
		seen.add(candidate.id);
		entries.push(candidate);
	}
	return { header, entries, needsLeadingNewline: text.length > 0 && !text.endsWith("\n"), dirty };
}

/**
 * 无会话模式的私有会话日志：为空会话提供跨重启稳定的身份，并把 Pi 内存会话条目镜像到工作区外。
 * 镜像条目按顺序接在已有叶节点之后，重启后旧检查点仍位于同一棵可信会话树中。
 */
export class SessionlessSession {
	readonly path: string;
	readonly header: SessionlessHeader;

	private readonly workspace: string;
	private readonly privateRoot: string;
	private readonly relativePath: string;
	private readonly real: ReadonlySessionManager;
	private readonly entries: SessionlessEntry[];
	private readonly byId: Map<string, SessionlessEntry>;
	private readonly liveIds = new Set<string>();
	private leafId: string | null;
	private persistedCount: number;
	private needsLeadingNewline: boolean;
	private liveActive = false;
	private syncedRealCount = 0;
	private flushTail: Promise<void> = Promise.resolve();

	private constructor(options: {
		readonly workspace: string;
		readonly privateRoot: string;
		readonly relativePath: string;
		readonly path: string;
		readonly header: SessionlessHeader;
		readonly entries: SessionlessEntry[];
		readonly needsLeadingNewline: boolean;
		readonly real: ReadonlySessionManager;
	}) {
		this.workspace = options.workspace;
		this.privateRoot = options.privateRoot;
		this.relativePath = options.relativePath;
		this.path = options.path;
		this.header = options.header;
		this.entries = options.entries;
		this.byId = new Map(options.entries.map((entry) => [entry.id, entry]));
		this.leafId = options.entries.at(-1)?.id ?? null;
		this.persistedCount = options.entries.length;
		this.needsLeadingNewline = options.needsLeadingNewline;
		this.real = options.real;
	}

	static async open(privateRoot: string, cwd: string, real: ReadonlySessionManager, home?: HomeWorkspace): Promise<SessionlessSession> {
		const workspace = await realpath(cwd);
		const root = await prospectiveCanonicalPath(privateRoot);
		const internal = home?.allows(workspace, root);
		if (isWithin(workspace, root) && !internal) throw new Error("无会话私有 store 不能位于 workspace 内");
		const key = checksum(fold(workspace));
		const relativePath = `sessionless-v1/${key}.jsonl`;
		const path = join(root, "sessionless-v1", `${key}.jsonl`);
		const canonical = await prospectiveCanonicalPath(path);
		if (internal ? canonical !== path : isWithin(workspace, canonical)) {
			throw new Error("无会话私有历史不能位于 workspace 内");
		}
		await assertNoSymlinkEscape(root, relativePath);
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await assertNoSymlinkEscape(root, relativePath);

		let text: string | undefined;
		try {
			const metadata = await lstat(path);
			if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("无会话私有历史文件无效");
			text = await readFile(path, "utf8");
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) throw error;
		}
		const header: SessionlessHeader = {
			type: "session", version: 3, id: `sessionless-${key}`,
			timestamp: new Date().toISOString(), cwd: workspace,
		};
		const created = `${JSON.stringify(header)}\n`;
		if (text === undefined) {
			try {
				await writeFile(path, created, { encoding: "utf8", flag: "wx", mode: 0o600 });
				await fsyncFile(path);
				await fsyncDirectory(dirname(path));
				text = created;
			} catch (error) {
				if (!hasErrorCode(error, "EEXIST")) throw error;
				const metadata = await lstat(path);
				if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("无会话私有历史文件无效");
				text = await readFile(path, "utf8");
			}
		}
		if (text.length === 0) {
			// 首次创建在写入前中断时可能留下空文件，用完整 header 重新初始化。
			await writeFile(path, created, { encoding: "utf8", mode: 0o600 });
			await fsyncFile(path);
			await fsyncDirectory(dirname(path));
			text = created;
		}
		let parsed = parseSessionFile(text, workspace);
		if (parsed.dirty) {
			const cleaned = `${[parsed.header, ...parsed.entries].map((value) => JSON.stringify(value)).join("\n")}\n`;
			await writeBytesAtomic(path, Buffer.from(cleaned, "utf8"), 0o600);
			parsed = parseSessionFile(cleaned, workspace);
		}
		return new SessionlessSession({
			workspace, privateRoot: root, relativePath, path,
			header: parsed.header, entries: parsed.entries, needsLeadingNewline: parsed.needsLeadingNewline, real,
		});
	}

	/** 启动恢复、历史边界和旧检查点都只读取已经持久化的私有日志。 */
	realEntryIds(): ReadonlySet<string> {
		const ids = new Set<string>();
		for (const value of this.real.getEntries() as unknown[]) {
			if (isEntryRecord(value)) ids.add(value.id);
		}
		return ids;
	}

	async activateLive(): Promise<void> {
		if (this.liveActive) return;
		this.liveActive = true;
		this.syncMemory();
		await this.flush();
	}

	async flush(): Promise<void> {
		const task = this.flushTail.then(() => this.flushNow());
		this.flushTail = task.catch(() => {});
		await task;
	}

	private syncMemory(): void {
		if (!this.liveActive) return;
		const live = this.real.getEntries() as unknown[];
		if (live.length < this.syncedRealCount) {
			this.syncedRealCount = 0;
			this.liveIds.clear();
		}
		for (let index = this.syncedRealCount; index < live.length; index += 1) {
			const raw = live[index];
			if (!isEntryRecord(raw)) continue;
			this.liveIds.add(raw.id);
			const existing = this.byId.get(raw.id);
			if (existing !== undefined) {
				if (!sameEntryIgnoringParent(existing, raw)) throw new Error("无会话私有历史 entry ID 冲突");
				continue;
			}
			let parentId = raw.parentId;
			if (parentId === null || !this.byId.has(parentId)) parentId = this.leafId;
			const copy = { ...raw, parentId };
			this.entries.push(copy);
			this.byId.set(copy.id, copy);
			this.leafId = copy.id;
		}
		this.syncedRealCount = live.length;
		const realLeaf = this.real.getLeafId();
		if (realLeaf !== null && this.byId.has(realLeaf)) this.leafId = realLeaf;
		else if (realLeaf === null && this.liveIds.size > 0) this.leafId = null;
	}

	private async flushNow(): Promise<void> {
		this.syncMemory();
		const pending = this.entries.slice(this.persistedCount);
		if (pending.length === 0) return;
		await assertNoSymlinkEscape(this.privateRoot, this.relativePath);
		const metadata = await lstat(this.path);
		if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("无会话私有历史文件无效");
		const prefix = this.needsLeadingNewline ? "\n" : "";
		const content = `${prefix}${pending.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
		try {
			await appendFile(this.path, content, { encoding: "utf8", mode: 0o600 });
			await fsyncFile(this.path);
			await fsyncDirectory(dirname(this.path));
		} catch (error) {
			// 不确定末尾是否留下半行，下次写入前先换行隔离，避免后续有效记录被拼接损坏。
			this.needsLeadingNewline = true;
			throw error;
		}
		this.needsLeadingNewline = false;
		this.persistedCount += pending.length;
	}

	getEntries(): readonly unknown[] {
		this.syncMemory();
		return this.entries.slice();
	}

	getLeafId(): string | null {
		this.syncMemory();
		return this.leafId;
	}

	getLeafEntry(): unknown {
		this.syncMemory();
		return this.leafId === null ? undefined : this.byId.get(this.leafId);
	}

	getEntry(id: string): unknown {
		this.syncMemory();
		return this.byId.get(id);
	}

	getHeader(): unknown {
		return this.header;
	}

	getSessionId(): string {
		return this.header.id;
	}

	getSessionFile(): string {
		return this.path;
	}

	getSessionDir(): string {
		return dirname(this.path);
	}

	getCwd(): string {
		return this.workspace;
	}

	getSessionName(): string | undefined {
		return undefined;
	}

	getLabel(): string | undefined {
		return undefined;
	}

	getBranch(fromId?: string): readonly unknown[] {
		this.syncMemory();
		const branch: unknown[] = [];
		const visited = new Set<string>();
		let current = fromId ?? this.leafId;
		while (current !== null && current !== undefined) {
			if (visited.has(current)) throw new Error("无会话私有历史存在 parent cycle");
			visited.add(current);
			const entry = this.byId.get(current);
			if (entry === undefined) throw new Error("无会话私有历史 parent 缺失");
			branch.push(entry);
			current = entry.parentId;
		}
		return branch.reverse();
	}
}
