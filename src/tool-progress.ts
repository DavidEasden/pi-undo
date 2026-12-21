import { constants } from "node:fs";
import { mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeBytesAtomic } from "./atomic-fs.ts";
import { canonicalJson, checksum, validWriteVersions } from "./encoding.ts";
import { readWorkspaceLeaf, safeFilePath } from "./filesystem-workspace.ts";
import { fileIdentity, fileStamp } from "./manual-checkpoint.ts";
import type { PathVersion, SessionFileIdentity } from "./model.ts";
import { checkOperation, rethrowOperationFailure } from "./operation-context.ts";
import { assertNoSymlinkParents } from "./path-safety.ts";
import { filePermissions } from "./platform-fs.ts";
import type { RunWrites } from "./session-file-writes.ts";
import { findLastIndex, isRecord, physicalBranch } from "./session-history.ts";
import { mapConcurrentOrdered } from "./snapshot-store.ts";
import type { WorkspaceOwnership } from "./workspace-ownership.ts";

const LIMIT = 128 * 1024 * 1024;
const active = new Set<string>();

type Manager = ExtensionContext["sessionManager"];

/** 只接续仍在当前物理分支末尾的那一次输入，不跨游标、分叉、屏障或下一轮输入。 */
function boundary(manager: Manager) {
	const branch = physicalBranch(manager, manager.getLeafId());
	const index = findLastIndex(branch, e => e.type === "custom" && String(e.customType).startsWith("pi-undo:"));
	const start = branch[index], user = branch[index + 1];
	if (start?.customType !== "pi-undo:start" || typeof start.id !== "string" || !isRecord(start.data) ||
		start.data.inputCapturePending !== true || user?.type !== "message" || typeof user.id !== "string" ||
		user.parentId !== start.id || !isRecord(user.message) || user.message.role !== "user") return;
	return { startEntryId: start.id, userEntryId: user.id };
}

/** 临时逐文件写前日志。写后正文仅在版本头、身份戳和摘要都吻合时从现场取得。 */
export class ToolProgress {
	private current?: { key: string; directory: string };
	private saved = false;

	constructor(private readonly root: string, private readonly session: Manager, private readonly identity: SessionFileIdentity,
		private readonly owner: WorkspaceOwnership, private readonly exactModes: boolean) {}

	private location(anchor: NonNullable<ReturnType<typeof boundary>>) {
		const key = checksum(canonicalJson({ ...anchor, session: this.identity, workspace: this.owner.workspace, exact: this.exactModes }));
		return { key, directory: join(this.root, "tool-progress-" + key) };
	}

	async save(run: RunWrites, paths: readonly string[]) {
		if (!paths.length || run.aliasedWrite || (run.failure && run.failure.code !== "unattributed_paths")) return;
		if (!this.current) {
			const anchor = boundary(this.session);
			if (!anchor) return;
			this.current = this.location(anchor);
			active.add(this.current.key);
		}
		const { key, directory } = this.current;
		await mkdir(directory, { mode: 0o700, recursive: true });
		if (await realpath(directory) !== directory) return;
		await mapConcurrentOrdered(paths, 8, async path => {
			const image = run.files.get(path), edge = run.versions.get(path);
			if (!image?.stamp || !edge || run.unverified?.has(path) || run.witnesses?.has(path)) return;
			const header = { key, pid: process.pid, edge, stamp: image.stamp, before: image.before?.mode ?? null, after: image.after.mode };
			const line = canonicalJson({ ...header, checksum: checksum(canonicalJson(header)) }) + "\n";
			const bytes = image.before ? Buffer.concat([Buffer.from(line), image.before.bytes]) : Buffer.from(line);
			await writeBytesAtomic(join(directory, checksum(path)), bytes, 0o600);
			this.saved = true;
		});
	}

	pending() { return this.saved; }

	/** 中断时只补记缺少独立回执的项数，不用这些路径或正文授权恢复。 */
	async prepareResume(run: RunWrites) {
		if (!this.saved || !this.current || run.aliasedWrite || run.witnesses === null ||
			(run.failure && run.failure.code !== "unattributed_paths")) return false;
		const { key, directory } = this.current;
		try {
			if (await realpath(directory) !== directory) return false;
			const saved = new Set(await readdir(directory));
			const paths = new Set([...run.files.keys(), ...(run.handoffs?.keys() ?? []),
				...(run.witnesses?.keys() ?? []), ...(run.unverified ?? [])]);
			let count = run.uncaptured ?? 0;
			for (const path of paths) if (!saved.has(checksum(path))) count++;
			if (count) await writeBytesAtomic(join(directory, "retained.json"),
				Buffer.from(canonicalJson({ count, digest: checksum(canonicalJson([key, count])) })), 0o600);
		} catch (error) { rethrowOperationFailure(error); /* 统计写入失败不能丢弃已落盘的独立回执。 */ }
		return true;
	}

	async load() {
		const anchor = boundary(this.session);
		if (!anchor) return;
		const { key, directory } = this.location(anchor);
		if ((active.has(key) && this.current?.key !== key) || await realpath(directory) !== directory) return;
		const names = (await readdir(directory)).filter(n => n === "retained.json" || /^[0-9a-f]{64}$/.test(n));
		const run: RunWrites = { opaque: false, files: new Map(), versions: new Map(), unverified: new Set() };
		let budget = LIMIT;
		for (const name of names) {
			checkOperation();
			const handle = await open(join(directory, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
			try {
				const stat = await handle.stat();
				if (!stat.isFile() || stat.nlink !== 1 || stat.size > budget + 32768) return;
				if (name === "retained.json") {
					if (stat.size > 256) return;
					const { count, digest } = JSON.parse(await handle.readFile("utf8"));
					if (!Number.isSafeInteger(count) || count < 1 || digest !== checksum(canonicalJson([key, count]))) return;
					run.uncaptured = count;
					continue;
				}
				const bytes = await handle.readFile(), split = bytes.indexOf(10);
				if (split < 0 || split > 32768) return;
				const { checksum: digest, ...header } = JSON.parse(bytes.toString("utf8", 0, split));
				const { edge, before, after, stamp, pid } = header;
				if (header.key !== key || checksum(canonicalJson(header)) !== digest || !Number.isSafeInteger(pid) || pid <= 0) return;
				if (pid !== process.pid) {
					try { process.kill(pid, 0); return; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return; }
				}
				const path = safeFilePath(this.owner.workspace, edge.path), old = bytes.subarray(split + 1);
				if (checksum(path) !== name || !validWriteVersions([edge], [path]) || !edge.before.startsWith((before === null ? "absent" : checksum(old)) + ":") ||
					(before === null ? old.length !== 0 : before !== after) || typeof stamp !== "string" || !fileIdentity(stamp)) return;
				budget -= old.length;
				if (budget < 0) return;
				try {
					await assertNoSymlinkParents(this.owner.workspace, [path]);
					const leaf = await readWorkspaceLeaf(this.owner.workspace, path, false, budget);
					const mode = 0o100000 | filePermissions(Number(leaf.stat.mode & 0o777n), this.exactModes);
					if (mode === after && edge.after.startsWith(checksum(leaf.bytes) + ":") &&
						fileIdentity(await fileStamp(this.owner.workspace, path, true, leaf.stat)) === fileIdentity(stamp) &&
						await this.owner.versions.head(path) === edge.after) {
						budget -= leaf.bytes.length;
						run.versions.set(path, edge as PathVersion);
						run.files.set(path, { before: before === null ? null : { bytes: old, mode }, after: { bytes: leaf.bytes, mode }, stamp });
						continue;
					}
				} catch (error) { rethrowOperationFailure(error); }
				run.unverified!.add(path);
			} finally { await handle.close(); }
		}
		if (!run.files.size) return;
		this.current = { key, directory };
		return { ...anchor, run };
	}

	close() {
		if (this.current) active.delete(this.current.key);
		this.current = undefined;
		this.saved = false;
	}

	async clear() {
		const current = this.current;
		this.close();
		if (current && await realpath(current.directory) === current.directory) await rm(current.directory, { recursive: true, force: true });
	}
}
