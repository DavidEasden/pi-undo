import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import type { FileVersions } from "./file-versions.ts";
import { fileStamp } from "./manual-checkpoint.ts";
import { MAX_MANUAL_PATHS, type PathVersion } from "./model.ts";
import { allCompleted, rethrowOperationFailure } from "./operation-context.ts";
import { assertNoSymlinkParents } from "./path-safety.ts";
import type { RootDiscovery, SiblingCheckout } from "./root-discovery.ts";
import { sameImage, type FileImage, type ToolWrite } from "./session-file-writes.ts";

interface SourceWrite extends ToolWrite { readonly stamp: string; readonly version: PathVersion }
export interface SiblingMerge {
	readonly from: string; readonly to: string; readonly common: string; readonly files: ReadonlyMap<string, ToolWrite>;
	readonly includeCommittedOutputs: boolean;
}
export interface SiblingWindow { finish(): Promise<SiblingMerge | undefined>; close(): Promise<void> }

/** 打开真实 HEAD 日志的尾部。即使同一工具删除工作树，仍可从原 inode 核验此次新增的一条记录。 */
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

async function gone(path: string): Promise<boolean> {
	try { await lstat(path); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** 只在本轮内保留一个已登记旁置根的回执。外部绝对路径永不作为主会话检查点路径。 */
export class SiblingWrites {
	private readonly files = new Map<string, SourceWrite>();
	invalid = false;
	private publishing = Promise.resolve();
	constructor(readonly binding: SiblingCheckout, private readonly workspace: string,
		private readonly discovery: RootDiscovery, private readonly versions: FileVersions,
		readonly includeCommittedOutputs: boolean) {}

	record(path: string, before: FileImage | null, after: FileImage, beforeStamp: string | undefined, stamp: string): Promise<void> {
		// 同一工具批里的并行编辑可能共享一个 JSON 分片，必须串行发布，且在工具栅栏释放前完成。
		return this.publishing = this.publishing.then(async () => {
			if (this.invalid) return;
			const previous = this.files.get(path);
			if ((!previous && this.files.size >= MAX_MANUAL_PATHS) || (previous &&
				(previous.stamp !== beforeStamp || !sameImage(previous.after, before)))) { this.invalid = true; return; }
			const collapse = previous && sameImage(previous.before, after) ? previous.version : undefined;
			const v = (await this.versions.record([{ path, before, after, collapse }])).get(path)!;
			if (previous && previous.version.after !== v.before) { this.invalid = true; return; }
			this.files.set(path, { before: previous ? previous.before : before, after, stamp, version: previous ? { ...v, before: previous.version.before } : v });
		}).catch((error) => { this.invalid = true; rethrowOperationFailure(error); });
	}

	private async unchanged(): Promise<boolean> {
		const paths = [...this.files.keys()];
		await assertNoSymlinkParents(this.binding.root, paths);
		for (const [path, w] of this.files) if (await fileStamp(this.binding.root, path, true) !== w.stamp) return false;
		return !(await this.versions.conflicts([...this.files.values()].map(({ version: v }) => ({ ...v, before: v.after })))).length;
	}

	async window(): Promise<SiblingWindow | undefined> {
		if (this.invalid || !this.files.size) return;
		let a: Awaited<ReturnType<typeof openLog>>, b: typeof a, keep = false;
		try {
			const info = await this.discovery.siblingCheckout(this.workspace, this.binding.root);
			if (info?.key !== this.binding.key || !await this.unchanged()) return;
			a = await openLog(info.mainDir); b = await openLog(info.sourceDir);
			if (!a || !b) return;
			const main = a, source = b;
			keep = true;
			return { close: async () => { await allCompleted([main.close(), source.close()]); }, finish: async () => {
				try {
					const m = movement(await main.appended(false));
					if (this.invalid || !m || m.from !== info.mainHead || m.to === m.from ||
						![`merge ${info.branch}: Fast-forward`, `merge refs/heads/${info.branch}: Fast-forward`].includes(m.action)) return;
					const tail = await source.appended(true), commit = movement(tail);
					if (info.sourceHead === m.to ? tail !== "" : !commit || commit.from !== info.sourceHead ||
						commit.to !== m.to || !commit.action.startsWith("commit: ")) return;
					const current = await this.discovery.siblingCheckout(this.workspace, info.root);
					if (current ? current.key !== info.key || current.sourceHead !== m.to || current.mainHead !== m.to || !await this.unchanged()
						: !await gone(info.root) || !await gone(info.sourceDir)) return;
					return { from: m.from, to: m.to, common: info.common, includeCommittedOutputs: this.includeCommittedOutputs,
						files: new Map([...this.files].filter(([, w]) => !sameImage(w.before, w.after))) };
				} catch (error) { rethrowOperationFailure(error); return; }
			} };
		} catch (error) { rethrowOperationFailure(error); return; }
		finally { if (!keep) await allCompleted([a?.close(), b?.close()]); }
	}
}
