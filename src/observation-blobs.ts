import { constants } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { fsyncDirectory, fsyncFile } from "./atomic-fs.ts";
import { checkPack, loosePath, packBase, packIndex, type RunGit } from "./git-object-analysis.ts";
import { isolatedGit } from "./git-repack.ts";
import { checkOperation, operationHasUnconfirmedExit } from "./operation-context.ts";
import { checkDirectory, regularFile } from "./storage-maintenance.ts";

/** 两侧均为私有库。在目标库外组装，只复制所需对象，不引入 Git alternates 或跨库硬链接。 */
export async function transferBlobs(from: string, to: string, ids: string[]) {
	if (!ids.length) return;
	await checkDirectory(from);
	await checkDirectory(to);
	const stage = await mkdtemp(join(dirname(to), "observe-"));
	try {
		const git = await isolatedGit(stage, 512);
		const missing = await missingBlobs(git, to, [...new Set(ids)]);
		const packed: string[] = [];
		const dirs = new Set<string>();
		for (const id of missing) {
			checkOperation();
			const src = loosePath(from, id), file = loosePath(to, id);
			const stat = await regularFile(src).catch(e => { if (e.code !== "ENOENT") throw e; });
			if (!stat) { packed.push(id); continue; }
			await checkDirectory(dirname(src));
			const dir = dirname(file);
			if (!dirs.has(dir)) {
				await mkdir(dir).catch(e => { if (e.code !== "EEXIST") throw e; });
				await checkDirectory(dir);
				dirs.add(dir);
			}
			const tmp = join(stage, id);
			await copyFile(src, tmp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
			await fsyncFile(tmp);
			await link(tmp, file);
		}
		if (packed.length) {
			// Git 可能把超大文件直接写成包。只导出选中的 blob，禁止跨包差量或带入整棵树。
			const hash = (await git(from, ["pack-objects", "-q", "--window=0", "--depth=0", "--no-reuse-delta",
				join(stage, "pack")], packed.join("\n") + "\n")).trim();
			const base = packBase(to, hash), tmp = join(stage, "pack-" + hash);
			const index = await packIndex(tmp, hash, packed.length);
			const expected = new Set(packed);
			if (index.ids.length !== expected.size || index.ids.some(id => !expected.has(id))) throw new Error("导出对象范围不一致");
			await checkPack(tmp, hash, packed.length);
			await checkDirectory(dirname(base));
			for (const suffix of [".pack", ".idx"]) {
				await fsyncFile(tmp + suffix);
				await link(tmp + suffix, base + suffix);
			}
			dirs.add(dirname(base));
		}
		for (const dir of dirs) await fsyncDirectory(dir);
		if (dirs.size) await fsyncDirectory(to);
	} finally {
		if (!operationHasUnconfirmedExit()) await rm(stage, { recursive: true, force: true });
	}
}

async function missingBlobs(git: RunGit, objects: string, ids: string[]) {
	const missing: string[] = [];
	for (let i = 0; i < ids.length; i += 8192) {
		const batch = ids.slice(i, i + 8192);
		const lines = (await git(objects, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], batch.join("\n") + "\n")).trimEnd().split("\n");
		if (lines.length !== batch.length) throw new Error("无法核验目标对象");
		for (const [j, id] of batch.entries()) {
			if (lines[j] === id + " missing") missing.push(id);
			else if (lines[j] !== id + " blob") throw new Error("目标对象类型无效");
		}
	}
	return missing;
}
