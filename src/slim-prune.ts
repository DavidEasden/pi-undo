import { lstat, readFile, rename, statfs, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { fsyncDirectory } from "./atomic-fs.ts";
import { checkPack, loosePath, packBase, packIndex, stamp, type Source } from "./git-object-analysis.ts";
import { repackPending } from "./git-repack-transaction.ts";
import { gitHelper, unshared } from "./native-git-delta.ts";
import { checkOperation, reportOperationProgress } from "./operation-context.ts";
import { allocatedBytes, isApfs } from "./platform-fs.ts";
import type { RootPlan } from "./slim-root.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";

const pending = /^pi-undo-slim-([a-f0-9]{40})\.idx$/;

export async function interruptedPrune(objects: string) {
	return (await directoryNames(dirname(objects))).filter(n => pending.test(n)).sort();
}

async function present(path: string) {
	return lstat(path).catch(e => { if (e.code !== "ENOENT") throw e; });
}

/** 移出索引之前已验证整包无引用。中断后若包尚在则还原索引、重新标记，不沿用旧删除决定。 */
export async function preparePrune(objects: string, execute: boolean, expectedIndex?: string) {
	const root = dirname(objects), names = await directoryNames(root);
	if (expectedIndex && names.filter(n => pending.test(n)).join() !== expectedIndex) throw new Error("暂存索引已变化");
	// 未知伪引用（如 ORIG_HEAD）同样可能保留对象，不能只排除 refs 和 packed-refs。
	const known = new Set(["HEAD", "config", "description", "objects", "refs", "hooks", "info", "branches", ".DS_Store", "pi-undo-compact.json"]);
	if (names.some(n => !known.has(n) && !pending.test(n)) || await repackPending(objects) ||
		(names.includes("branches") && (await directoryNames(join(root, "branches"))).length) ||
		(names.includes("info") && (await directoryNames(join(root, "info"))).some(n => n !== "exclude"))) {
		throw new Error("Git 根含额外引用或未完成事务");
	}
	const head = join(root, "HEAD");
	if ((await regularFile(head)).size > 1024n || !/^ref: refs\/heads\/[^\n]+\n?$/.test(await readFile(head, "utf8"))) {
		throw new Error("不是空引用私有库");
	}
	const refs = join(root, "refs");
	for (const dir of await directoryNames(refs)) {
		if (!["heads", "tags"].includes(dir) || (await directoryNames(join(refs, dir))).length) throw new Error("Git 库不是无引用私有库");
	}
	await checkDirectory(join(objects, "pack"));
	for (const file of names) {
		const hash = pending.exec(file)?.[1];
		if (!hash) continue;
		if (!execute) throw new Error("上次精简中断，需重新执行");
		const saved = join(root, file), base = packBase(objects, hash);
		if ((await regularFile(saved)).nlink !== 1n || await present(base + ".idx")) throw new Error("暂存索引冲突");
		const index = await packIndex(saved.slice(0, -4), hash, 300_000);
		if (await present(base + ".pack")) {
			await checkPack(base, hash, index.ids.length);
			await rename(saved, base + ".idx");
			await fsyncDirectory(dirname(base));
		} else await unlink(saved);
		await fsyncDirectory(root);
	}
}

function paths(objects: string, s: Source) {
	if (s.kind === "loose") return [loosePath(objects, s.hash)];
	return [".idx", ".pack", ".rev"].slice(0, s.stamps.length).map(ext => packBase(objects, s.hash) + ext);
}

async function confirm(objects: string, source: Source) {
	const files = paths(objects, source);
	await checkDirectory(dirname(files[0]!));
	for (const [i, path] of files.entries()) {
		if (stamp(await regularFile(path)) !== source.stamps[i]) throw new Error("精简来源已变化");
	}
	return files;
}

/** 只计入能核验的独占分配量。新树、清单和映射按文件另扣一块取整余量。 */
export async function deltaAllocation(plan: RootPlan, added: number, files: number) {
	const disk = await statfs(plan.objects);
	const apfs = isApfs(disk.type);
	const helper = apfs ? await gitHelper(plan.objects) : undefined;
	if (apfs && !helper) return;
	let blocks = 0;
	for (const source of await unshared(helper, plan.objects, plan.remove)) {
		checkOperation();
		for (const path of await confirm(plan.objects, source)) blocks += allocatedBytes(await regularFile(path));
	}
	return blocks - added - files * (disk.bsize - 1);
}

/** 只以迁移新增的独占回收量抵扣开销，不把孤立对象、共享块或旧清单算成必然收益。 */
export async function hasPrivateGain(directory: string, plans: RootPlan[], bytes: number, files: number) {
	if (process.platform !== "darwin") return true;
	const disk = await statfs(directory);
	if (!isApfs(disk.type)) return true;
	const helper = await gitHelper(directory);
	if (!helper) return true;
	// 每个新文件至多再占一个块的取整开销，另留一块余量。
	let needed = bytes + files * (disk.bsize - 1) + disk.bsize;
	for (const { objects, remove, orphans } of plans) {
		const excluded = new Set(orphans);
		for (const source of await unshared(helper, objects, remove.filter(s => !excluded.has(s)))) {
			checkOperation();
			for (const [index, path] of paths(objects, source).entries()) {
				const stat = await regularFile(path);
				if (stamp(stat) !== source.stamps[index]) throw new Error("精简来源已变化");
				needed -= allocatedBytes(stat);
			}
			if (needed <= 0) return true;
		}
	}
	return false;
}

export async function verifyRemovals(objects: string, remove: readonly Source[]) {
	for (const source of remove) {
		checkOperation();
		await confirm(objects, source);
		if (source.kind === "pack") await checkPack(packBase(objects, source.hash), source.hash, source.ids.length);
	}
}

/** 删除阶段只接收两次可达性检查均未命中的完整来源。混合包从不拆包。 */
export async function prune(objects: string, remove: readonly Source[]) {
	const dirs = new Set<string>();
	for (const [i, source] of remove.entries()) {
		checkOperation();
		if (!(i % 128)) reportOperationProgress("回收无引用 Git 对象 " + (i + 1) + "/" + remove.length);
		const [first, pack, rev] = await confirm(objects, source);
		const dir = dirname(first!);
		if (!pack) {
			await unlink(first!);
			dirs.add(dir);
			continue;
		}
		const root = dirname(objects), saved = join(root, "pi-undo-slim-" + source.hash + ".idx");
		if (await present(saved)) throw new Error("精简索引已存在");
		await rename(first!, saved);
		await fsyncDirectory(root);
		await fsyncDirectory(dir);
		if (rev) await unlink(rev);
		await unlink(pack);
		await fsyncDirectory(dir);
		await unlink(saved);
		await fsyncDirectory(root);
	}
	for (const dir of dirs) await fsyncDirectory(dir);
}
