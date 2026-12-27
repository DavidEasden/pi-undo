import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { writeJsonAtomic } from "./atomic-fs.ts";
import { canonicalJson, checksum, validWriteToken } from "./encoding.ts";
import type { FileVersions } from "./file-versions.ts";
import { fileIdentity, fileStamp } from "./manual-checkpoint.ts";
import { MAX_MANUAL_PATHS, type PathVersion } from "./model.ts";
import { allCompleted, rethrowOperationFailure } from "./operation-context.ts";
import { assertNoSymlinkParents } from "./path-safety.ts";
import type { RootDiscovery, SiblingCheckout } from "./root-discovery.ts";
import type { FileImage } from "./session-file-writes.ts";

interface ImageId { readonly blob: string; readonly mode: number }
interface SourceWrite {
	readonly before: ImageId | null; readonly after: ImageId; readonly stamp: string; readonly version: PathVersion;
	/** 本次内置写接续的是已核验的脚本中间态，恢复起点仍取快进前的主提交。 */
	readonly scriptBase: boolean;
}
const sameId = (a: ImageId | null, b: ImageId | null) => a?.blob === b?.blob && a?.mode === b?.mode;
export const gitImageId = (image: FileImage, length: number): ImageId => ({
	mode: image.mode, blob: createHash(length === 64 ? "sha256" : "sha1").update("blob " + image.bytes.length + "\0").update(image.bytes).digest("hex"),
});

export interface SiblingHistory {
	readonly path: string;
	readonly active: (checkpoint: string) => boolean;
}
export interface SiblingMerge {
	readonly from: string; readonly to: string; readonly common: string; readonly files: ReadonlyMap<string, SourceWrite>;
	readonly includeCommittedOutputs: boolean;
}
export interface SiblingWindow { finish(): Promise<SiblingMerge | undefined>; close(): Promise<void> }

/** 打开真实 HEAD 日志的尾部。即使同一工具删除工作树，仍可从原 inode 核验此次追加的记录。 */
async function openLog(dir: string) {
	const path = join(dir, "logs", "HEAD");
	if (await realpath(path) !== path) return;
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	let keep = false;
	try {
		const stat = await handle.stat({ bigint: true });
		if (!stat.isFile() || !stat.ino || stat.nlink !== 1n || stat.size <= 0n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return;
		const size = Number(stat.size), start = Math.max(0, size - 256);
		const prefix = await readRange(handle, start, size - start);
		if (!prefix || prefix.at(-1) !== 10) return;
		keep = true;
		return { close: () => handle.close(), async appended(allowRemoved: boolean) {
			const now = await handle.stat({ bigint: true }), length = Number(now.size) - size;
			if ((now.nlink !== 1n && !(allowRemoved && now.nlink === 0n)) || length < 0 || length > 16 * 1024) return;
			if (now.nlink !== 0n) {
				const live = await lstat(path, { bigint: true });
				if (live.dev !== stat.dev || live.ino !== stat.ino || await realpath(path) !== path) return;
			}
			const data = await readRange(handle, start, prefix.length + length);
			if (!data || !data.subarray(0, prefix.length).equals(prefix) || (await handle.stat({ bigint: true })).size !== now.size) return;
			const bytes = data.subarray(prefix.length);
			return isUtf8(bytes) ? bytes.toString("utf8") : undefined;
		} };
	} finally { if (!keep) await handle.close(); }
}

async function readRange(handle: FileHandle, position: number, length: number) {
	const data = Buffer.alloc(length);
	return (await handle.read(data, 0, length, position)).bytesRead === length ? data : undefined;
}

function movement(log: string | undefined) {
	const match = log && /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) [^\r\n\t]+\t([^\r\n\t]+)\n$/.exec(log);
	return match ? { from: match[1]!, to: match[2]!, action: match[3]! } : undefined;
}

// 同一个 Bash 可以分批提交。每一步都必须是原工作树 HEAD 上首尾相接的普通提交。
function committedHead(log: string | undefined, from: string) {
	if (log === undefined || !log.endsWith("\n")) return;
	let head = from;
	for (const line of log.slice(0, -1).split("\n")) {
		const entry = movement(line + "\n");
		if (!entry || entry.from !== head || entry.to === head || !entry.action.startsWith("commit: ")) return;
		head = entry.to;
	}
	return head;
}

async function gone(path: string): Promise<boolean> {
	try { await lstat(path); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** 只保留已登记旁置根的来源摘要；外部路径永不作为主会话检查点恢复目标。 */
export class SiblingWrites {
	private readonly files = new Map<string, SourceWrite>();
	invalid = false;
	private publishing = Promise.resolve();
	private dirty = new Map<string, string>();
	private sourceHead: string;
	constructor(readonly binding: SiblingCheckout, private readonly workspace: string,
		private readonly discovery: RootDiscovery, private readonly versions: FileVersions,
		readonly includeCommittedOutputs: boolean) { this.sourceHead = binding.sourceHead; }

	/** 私有记录绑定会话、活跃检查点、两个 Git 根及目录身份。正文不写入日志。 */
	async save(history: SiblingHistory, checkpoint: string) {
		if (this.invalid) return;
		const { key, root, mainHead } = this.binding;
		const data = { schemaVersion: 1, checkpoint, key, root, mainHead, sourceHead: this.sourceHead,
			created: this.includeCommittedOutputs, files: [...this.files], dirty: [...this.dirty] };
		await writeJsonAtomic(history.path, { ...data, checksum: checksum(canonicalJson(data)) });
	}

	static async resume(history: SiblingHistory, workspace: string, discovery: RootDiscovery, versions: FileVersions) {
		const file = await open(history.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return;
			const { checksum: hash, ...data } = JSON.parse(await file.readFile("utf8"));
			if (data.schemaVersion !== 1 || checksum(canonicalJson(data)) !== hash || !history.active(data.checkpoint) ||
				!Array.isArray(data.files) || !Array.isArray(data.dirty) || data.files.length > MAX_MANUAL_PATHS || data.dirty.length > MAX_MANUAL_PATHS) return;
			const binding = await discovery.siblingCheckout(workspace, data.root);
			if (!binding || binding.key !== data.key || binding.mainHead !== data.mainHead || binding.sourceHead !== data.sourceHead) return;
			const source = new SiblingWrites(binding, workspace, discovery, versions.forWorkspace(binding.root), data.created === true);
			for (const [path, entry] of data.files) {
				if (path !== entry.version.path || !validWriteToken(entry.version.before) || !validWriteToken(entry.version.after)) return;
				source.files.set(path, entry);
			}
			source.dirty = new Map(data.dirty);
			if (await source.unchanged()) return source;
		} finally { await file.close(); }
	}

	private async pendingOutputs() {
		const paths = await this.discovery.siblingChanges(this.binding.root);
		if (!paths) return;
		await assertNoSymlinkParents(this.binding.root, paths);
		const dirty = new Map<string, string>();
		for (const path of paths) {
			if (this.files.has(path)) continue;
			const stamp = await fileStamp(this.binding.root, path, undefined);
			if (!stamp) return;
			dirty.set(path, stamp);
		}
		return dirty;
	}

	async observeOutputs() {
		if (!this.includeCommittedOutputs) return;
		// 仅本轮新建的旁置树允许脚本在工具窗口内就地格式化内置写入。
		// 放弃过期的内容回执，改按脚本产物核验后续提交。窗口外改动仍由 unchanged 拒绝。
		for (const [path, entry] of this.files) {
			const stamp = await fileStamp(this.binding.root, path, true);
			if (stamp === entry.stamp) continue;
			if (!fileIdentity(stamp) || fileIdentity(stamp) !== fileIdentity(entry.stamp) ||
				await this.versions.head(path) !== entry.version.after) { this.invalid = true; return; }
			this.files.delete(path);
		}
		const dirty = await this.pendingOutputs();
		if (!dirty) this.invalid = true;
		else this.dirty = dirty;
	}

	record(path: string, before: FileImage | null, after: FileImage, beforeStamp: string | undefined, stamp: string): Promise<void> {
		// 同一工具批里的并行编辑可能共享一个 JSON 分片，必须串行发布，且在工具栅栏释放前完成。
		return this.publishing = this.publishing.then(async () => {
			if (this.invalid) return;
			const previous = this.files.get(path), size = this.binding.mainHead.length;
			const left = before && gitImageId(before, size), right = gitImageId(after, size);
			if ((!previous && this.files.size >= MAX_MANUAL_PATHS) || (previous &&
				(previous.stamp !== beforeStamp || !sameId(previous.after, left)))) { this.invalid = true; return; }
			const output = this.dirty.get(path);
			if (output && output !== beforeStamp) { this.invalid = true; return; }
			const scriptBase = previous?.scriptBase ?? (this.includeCommittedOutputs && !!output);
			this.dirty.delete(path);
			const collapse = previous && sameId(previous.before, right) ? previous.version : undefined;
			const v = (await this.versions.record([{ path, before, after, stamp, collapse }])).get(path)!;
			if (previous && previous.version.after !== v.before) { this.invalid = true; return; }
			this.files.set(path, { before: previous ? previous.before : left, after: right, stamp, scriptBase,
				version: previous ? { ...v, before: previous.version.before } : v });
		}).catch((error) => { this.invalid = true; rethrowOperationFailure(error); });
	}

	private async unchanged(): Promise<boolean> {
		const paths = [...this.files.keys()];
		await assertNoSymlinkParents(this.binding.root, paths);
		for (const [path, w] of this.files) if (await fileStamp(this.binding.root, path, true) !== w.stamp) return false;
		if (this.includeCommittedOutputs) {
			const dirty = await this.pendingOutputs();
			if (!dirty || dirty.size !== this.dirty.size || [...dirty].some(([path, stamp]) => this.dirty.get(path) !== stamp)) return false;
		}
		return !(await this.versions.conflicts([...this.files.values()].map(({ version: v }) => ({ ...v, before: v.after })))).length;
	}

	async window(): Promise<SiblingWindow | undefined> {
		if (this.invalid || (!this.files.size && !this.includeCommittedOutputs)) return;
		let a: Awaited<ReturnType<typeof openLog>>, b: typeof a, keep = false;
		try {
			const info = await this.discovery.siblingCheckout(this.workspace, this.binding.root);
			if (info?.key !== this.binding.key || info.mainHead !== this.binding.mainHead || info.sourceHead !== this.sourceHead ||
				!await this.unchanged()) { this.invalid = true; return; }
			a = await openLog(info.mainDir); b = await openLog(info.sourceDir);
			if (!a || !b) return;
			const main = a, source = b;
			keep = true;
			return { close: async () => { await allCompleted([main.close(), source.close()]); }, finish: async () => {
				try {
					const change = await main.appended(false), m = movement(change);
					const tail = await source.appended(true), commit = committedHead(tail, info.sourceHead);
					if (change === "") {
						if (tail !== "") {
							if (!commit) { this.invalid = true; return; }
							this.sourceHead = commit;
						}
						await this.observeOutputs();
						return;
					}
					if (this.invalid || !m || m.from !== info.mainHead || m.to === m.from ||
						![`merge ${info.branch}: Fast-forward`, `merge refs/heads/${info.branch}: Fast-forward`].includes(m.action)) return;
					if (info.sourceHead === m.to ? tail !== "" : commit !== m.to) return;
					const current = await this.discovery.siblingCheckout(this.workspace, info.root);
					if (current && commit) await this.observeOutputs();
					if (current ? current.key !== info.key || current.sourceHead !== m.to || current.mainHead !== m.to || !await this.unchanged()
						: !await gone(info.root) || !await gone(info.sourceDir)) return;
					if (this.invalid) return;
					this.invalid = true; // 合并回执只可消费一次。
					return { from: m.from, to: m.to, common: info.common, includeCommittedOutputs: this.includeCommittedOutputs,
						files: new Map([...this.files].filter(([, w]) => !sameId(w.before, w.after))) };
				} catch (error) { rethrowOperationFailure(error); return; }
			} };
		} catch (error) { rethrowOperationFailure(error); return; }
		finally { if (!keep) await allCompleted([a?.close(), b?.close()]); }
	}
}
