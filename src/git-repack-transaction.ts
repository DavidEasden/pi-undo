import { link, lstat, mkdir, readFile, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { fsyncDirectory, fsyncStagedGitFile, writeJsonAtomic } from "./atomic-fs.ts";
import { checkPack, loosePath, MiB, OID, packBase, packIndex, stamp, type Source } from "./git-object-analysis.ts";
import { checkOperation, operationHasUnconfirmedExit, reportOperationProgress } from "./operation-context.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";

export type VerifyPack = (base: string, hash: string, large: boolean) => Promise<Set<string>>;
type Old = Pick<Source, "kind" | "hash" | "stamps">;
interface Intent {
	version: 1;
	hash: string;
	large: boolean;
	old: Old[];
}

async function present(path: string) {
	return lstat(path, { bigint: true }).catch((e) => {
		if (e.code !== "ENOENT") throw e;
		return undefined;
	});
}

const name = "pi-undo-repack-v1";
const journal = "intent.json";

export function transactionPath(objects: string) { return join(dirname(objects), name); }

export async function repackPending(objects: string) { return !!await present(transactionPath(objects)); }

/** 暂存区不在 objects 下。只清理协议产生的平面文件，不递归删除未识别目录。 */
export async function discardStage(stage: string) {
	if (operationHasUnconfirmedExit() || !await present(stage)) return;
	const names = await directoryNames(stage);
	if (names.includes(journal)) return;
	for (const f of names) {
		if (!/^(?:pack-[a-f0-9]{40}\.(?:pack|idx|rev)|tmp_(?:pack|idx|rev)_[a-zA-Z0-9]{6}|base|delta|result\.pack|result\.idx|\.intent\.json\.[a-z0-9.-]+)$/.test(f)) {
			throw new Error("重打包暂存目录有未知内容");
		}
		const path = join(stage, f);
		await regularFile(path);
		await checkDirectory(stage);
		await unlink(path);
	}
	await rmdir(stage);
}

async function install(source: string, dest: string) {
	const staged = await regularFile(source);
	const live = await present(dest);
	if (!live) await link(source, dest);
	else if (!live.isFile() || staged.dev !== live.dev || staged.ino !== live.ino) throw new Error("Git 包发布冲突");
}

async function removeOriginal(path: string, expected: string) {
	checkOperation();
	await checkDirectory(dirname(path));
	const stat = await present(path);
	if (!stat) return;
	if (!stat.isFile() || stamp(stat) !== expected) throw new Error("重打包源文件已变化");
	await unlink(path);
}

/** 先刷盘再发布，.idx 最后可见。即使中断发生在删除中途，也已存在独立完整的新包。 */
async function finish(objects: string, intent: Intent, verify: VerifyPack, recovering = false) {
	const stage = transactionPath(objects);
	if (intent.version !== 1 || typeof intent.hash !== "string" || !OID.test(intent.hash) ||
		typeof intent.large !== "boolean" || !Array.isArray(intent.old) || !intent.old.length) throw new Error("重打包事务无效");
	const { hash } = intent;
	const base = packBase(objects, hash), src = join(stage, "pack-" + hash);
	await checkDirectory(stage);
	const names = await directoryNames(dirname(base));
	if (names.some((file) => !/^(?:pack-[a-f0-9]{40}\.(?:idx|pack|rev)|tmp_pack_[a-zA-Z0-9]{6})$/.test(file)) ||
		(await directoryNames(objects)).includes("info") && (await directoryNames(join(objects, "info"))).length) {
		throw new Error("发布期间出现保留标志、辅助索引或额外引用");
	}
	// 恢复时不能信任上次进程的验包结论。先验暂存副本，防止把半写或受损的索引挂入正式库。
	if (recovering) await verify(src, hash, intent.large);
	checkOperation();
	await install(src + ".pack", base + ".pack");
	await install(src + ".idx", base + ".idx");
	await fsyncDirectory(dirname(base));
	reportOperationProgress("复核已发布的独立 Git 包");
	const pack = await regularFile(base + ".pack"), idx = await regularFile(base + ".idx");
	const covered = await verify(base, hash, intent.large);
	for (const item of intent.old) {
		checkOperation();
		if (!item || typeof item.hash !== "string" || !OID.test(item.hash) || !Array.isArray(item.stamps) ||
			!item.stamps.every((s) => typeof s === "string")) throw new Error("重打包来源无效");
		if (item.kind === "loose") {
			if (!covered.has(item.hash) || item.stamps.length !== 1) throw new Error("新包未覆盖松散对象");
		} else if (item.kind === "pack" && item.hash !== hash) {
			const old = packBase(objects, item.hash);
			if (item.stamps.length !== 2 && item.stamps.length !== 3) throw new Error("旧包记录异常");
			if (await present(old + ".rev") && stamp(await regularFile(old + ".rev")) !== item.stamps[2]) throw new Error("旧反向索引已变化");
			if (!await present(old + ".idx")) {
				if (await present(old + ".pack") || await present(old + ".rev")) throw new Error("旧包缺少索引");
				continue;
			}
			const index = await packIndex(old, item.hash, covered.size);
			if (!index.ids.every((id) => covered.has(id))) throw new Error("新包未覆盖旧包");
			if (await present(old + ".pack")) {
				if (stamp(await regularFile(old + ".pack")) !== item.stamps[1]) throw new Error("旧包已变化");
				await checkPack(old, item.hash, index.ids.length);
			}
			if (stamp(await regularFile(old + ".idx")) !== item.stamps[0]) throw new Error("旧索引已变化");
		} else throw new Error("未知重打包来源");
	}
	const assertPublished = async () => {
		await checkDirectory(dirname(base));
		for (const [ext, s] of [[".pack", pack], [".idx", idx]] as const) {
			const now = await regularFile(base + ext);
			if (now.dev !== s.dev || now.ino !== s.ino || now.ctimeNs !== s.ctimeNs) throw new Error("正式包已变化");
		}
	};
	const changed = new Set<string>();
	for (const [i, item] of intent.old.entries()) {
		if (i % 128 === 0 || item.kind === "pack") await assertPublished();
		if (item.kind === "loose") {
			const path = loosePath(objects, item.hash);
			await removeOriginal(path, item.stamps[0]!);
			changed.add(dirname(path));
		} else {
			const old = packBase(objects, item.hash);
			if (item.stamps[2]) await removeOriginal(old + ".rev", item.stamps[2]);
			await removeOriginal(old + ".pack", item.stamps[1]!);
			// 保留旧索引至包删除持久化；重启时仍能核验被替换的全部对象。
			await fsyncDirectory(dirname(old));
			await removeOriginal(old + ".idx", item.stamps[0]!);
			changed.add(dirname(old));
		}
	}
	for (const dir of changed) await fsyncDirectory(dir);
	await unlink(join(stage, journal));
	await fsyncDirectory(stage);
	await discardStage(stage);
	await fsyncDirectory(dirname(stage));
}

export async function recoverRepack(objects: string, verify: VerifyPack) {
	const stage = transactionPath(objects);
	if (!await present(stage)) return;
	await checkDirectory(stage);
	const path = join(stage, journal);
	if (!await present(path)) return discardStage(stage);
	const stat = await regularFile(path);
	if (stat.size > BigInt(32 * MiB) || stat.nlink !== 1n) throw new Error("重打包日志异常");
	await finish(objects, JSON.parse(await readFile(path, "utf8")), verify, true);
}

export async function createStage(stage: string) {
	await checkDirectory(dirname(stage));
	await mkdir(stage, { mode: 0o700 });
}

export async function publishPack(objects: string, hash: string, large: boolean, sources: Source[], verify: VerifyPack) {
	const stage = transactionPath(objects);
	const base = packBase(objects, hash), src = join(stage, "pack-" + hash);
	if (await present(base + ".pack") || await present(base + ".idx")) throw new Error("Git 包已存在");
	for (const ext of [".pack", ".idx"]) await fsyncStagedGitFile(src + ext);
	await fsyncDirectory(stage);
	await fsyncDirectory(dirname(stage));
	const old = sources.map(({ kind, hash, stamps }) => ({ kind, hash, stamps }));
	const intent: Intent = { version: 1, hash, large, old };
	checkOperation();
	await writeJsonAtomic(join(stage, journal), intent);
	await finish(objects, intent, verify);
}
