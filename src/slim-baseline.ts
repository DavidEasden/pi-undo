import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";

import { inventory, MiB, stamp, type CheckTree, type RunGit } from "./git-object-analysis.ts";
import { checkOperation, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { relativeSafePath, sortedPathOverlaps } from "./path-safety.ts";
import { checkDirectory, recheckFile, regularFile } from "./storage-maintenance.ts";

type Leaf = Parameters<CheckTree>[1][number];

/** 不从原目录补写快照；只用当前文件证明可去掉一份所有完整树中都相同的普通文件。 */
async function identical(workspace: string, leaf: Leaf) {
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

export async function verifiedBaseline(objects: string, trees: Set<string>, git: RunGit, memory: number,
	verify: CheckTree, workspace: string, required: Set<string>, ignored: readonly string[]) {
	await checkDirectory(workspace);
	const common = new Map<string, Leaf>();
	let first = true, cost = 0;
	await inventory(objects, trees, git, memory, (tree, entries, subtrees) => {
		verify(tree, entries, subtrees);
		const present = new Set<string>();
		for (const entry of entries) {
			const path = entry.relativePath;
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
	const protectedPaths = [...required].sort();
	const matches: { path: string; stat: BigIntStats }[] = [];
	let checked = 0;
	for (const [path, leaf] of common) {
		checkOperation();
		if (!(checked++ % 128)) reportOperationProgress("比对未变文件 " + checked + "/" + common.size);
		// 小文件不值得逐一打开，保留在路径快照中。
		const match = leaf.size >= 16384 && !sortedPathOverlaps(protectedPaths, path) && await identical(workspace, leaf);
		if (match) matches.push(match);
		else required.add(path);
		if (required.size > 8192) return;
	}
	const scope = [...required].sort();
	if (!matches.length || scope.some(p => sortedPathOverlaps(ignored, p))) return;
	return { scope, async recheck() {
		for (const { path, stat } of matches) {
			checkOperation();
			await recheckFile(path, stat);
		}
	} };
}
