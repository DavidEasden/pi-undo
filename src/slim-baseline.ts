import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";

import { inventory, MiB, stamp, type CheckTree, type RunGit } from "./git-object-analysis.ts";
import { checkOperation, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { relativeSafePath, sortedPathOverlaps } from "./path-safety.ts";
import { MAX_PROJECTION_PATHS } from "./path-snapshot.ts";
import { checkDirectory, recheckFile, regularFile } from "./storage-maintenance.ts";

type Leaf = Parameters<CheckTree>[1][number];

/** 只核对当前普通文件与历史版本是否完全一致，不从原目录补写快照。 */
export async function identical(workspace: string, leaf: Leaf) {
	if (leaf.mode !== 0o100644 && leaf.mode !== 0o100755) return;
	const path = join(workspace, relativeSafePath(workspace, leaf.relativePath));
	if (leaf.relativePath.split("/").some(part => part.toLowerCase() === ".git")) return;
	try {
		await checkDirectory(dirname(path));
		const stat = await regularFile(path);
		if (stat.nlink !== 1n || stat.size !== BigInt(leaf.size) || !!(stat.mode & 0o100n) !== (leaf.mode === 0o100755)) return;
		const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			if (stamp(await handle.stat({ bigint: true })) !== stamp(stat)) return;
			const hash = createHash("sha1").update("blob " + leaf.size + "\0");
			for await (const chunk of handle.createReadStream({ autoClose: false })) {
				checkOperation();
				hash.update(chunk);
			}
			if (hash.digest("hex") !== leaf.objectId) return;
			await recheckFile(path, stat);
			return { path, stat };
		} finally { await handle.close(); }
	} catch (error) {
		rethrowOperationFailure(error);
		// 现场缺失、不可读、被替换或存在链接时，保留历史中的文件。
		return;
	}
}

interface BaselineRoot {
	readonly objects: string;
	readonly complete: Set<string>;
	readonly required: ReadonlySet<string>;
	readonly previous: ReadonlySet<string>;
	readonly ignored: ReadonlySet<string>;
	readonly children: ReadonlySet<string>;
	readonly blocked: boolean;
}

export async function verifiedBaseline(root: BaselineRoot, workspace: string, git: RunGit, memory: number, verify: CheckTree) {
	const required = new Set(root.required);
	const ignored = [...root.ignored].sort(), children = [...root.children].sort();
	const common = new Map<string, Leaf>();
	let first = true, cost = 0;
	await inventory(root.objects, root.complete, git, memory, (tree, entries, subtrees) => {
		verify(tree, entries, subtrees);
		const present = new Set<string>();
		for (const entry of entries) {
			const path = entry.relativePath;
			if (sortedPathOverlaps(children, path) || sortedPathOverlaps(ignored, path) || /(?:^|\/)\.git(?:\/|$)/i.test(path)) {
				throw new Error("未变文件与子根、忽略路径或 Git 元数据冲突");
			}
			present.add(path);
			if (first) {
				cost += path.length * 2 + 384;
				if (cost > memory * MiB / 8) throw new Error("未变文件核验超出工作预算");
				common.set(path, entry);
			} else {
				const old = common.get(path);
				if (!old || old.objectId !== entry.objectId || old.mode !== entry.mode) {
					required.add(path);
					common.delete(path);
				}
			}
		}
		for (const path of common.keys()) if (!present.has(path)) {
			required.add(path);
			common.delete(path);
		}
		if (required.size > 8192) throw new Error("需保留的变动路径过多");
		first = false;
	});
	// 已切换的投影也包含从未变动的小文件，重跑时不要把这些文件算进变动路径上限。
	for (const path of root.previous) required.add(path);
	const protectedPaths = [...required].sort();
	if (protectedPaths.length > MAX_PROJECTION_PATHS || protectedPaths.some(p => sortedPathOverlaps(children, p))) return;
	const matches: { path: string; stat: BigIntStats }[] = [];
	let checked = 0;
	for (const [path, leaf] of common) {
		checkOperation();
		if (!(checked++ % 128)) reportOperationProgress("比对未变文件 " + checked + "/" + common.size);
		// 小文件不值得逐一打开，保留在路径快照中。
		const match = !root.blocked && leaf.size >= 16384 && !sortedPathOverlaps(protectedPaths, path) && await identical(workspace, leaf);
		if (match) matches.push(match);
		else required.add(path);
		if (required.size > MAX_PROJECTION_PATHS) return;
	}
	const scope = [...required].sort();
	if (scope.some(p => sortedPathOverlaps(ignored, p))) return;
	return { scope, matches: matches.length, async recheck() {
		for (const { path, stat } of matches) {
			checkOperation();
			await recheckFile(path, stat);
		}
	} };
}
