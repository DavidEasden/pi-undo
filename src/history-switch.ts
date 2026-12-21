import { lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { fsyncDirectory, writeJsonAtomic } from "./atomic-fs.ts";
import { canonicalJson } from "./encoding.ts";
import { nativeHistory } from "./native-history.ts";
import { operationHasUnconfirmedExit } from "./operation-context.ts";
import { historyInventory } from "./orphaned-history.ts";
import { renamePrivate, SWITCH_MARKER, unlinkPrivate } from "./platform-fs.ts";
import { checkDirectory, regularFile } from "./storage-maintenance.ts";
import type { WorkspaceLock } from "./workspace-lock.ts";

interface Switch {
	root: string;
	name: string;
	workspace: string;
	code: string;
	lossless: boolean;
	selected: boolean;
	action: "apply" | "rollback";
	original: string;
	replacement: string;
}

function paths({ root, name, code }: Switch) {
	const stage = join(root, ".file-history-" + code);
	return { live: join(root, "stores", name), archived: join(stage, "stores", name),
		spare: join(stage, "switching"), marker: join(root, SWITCH_MARKER), receipt: join(stage, "receipt.json") };
}

async function exists(path: string) {
	try { await lstat(path); return true; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function readRecord(path: string) {
	const stat = await regularFile(path);
	if (stat.nlink !== 1n || stat.size > 256n * 1024n) throw new Error("切换记录无效");
	return readFile(path, "utf8");
}

async function move(from: string, to: string) {
	if (await exists(to)) throw new Error("切换目标已存在，禁止覆盖");
	await renamePrivate(from, to);
	await fsyncDirectory(dirname(to));
	await fsyncDirectory(dirname(from));
}

async function identity(path: string, lossless: boolean) {
	if (!await exists(path)) return undefined;
	return (await historyInventory(path, true, [], true, lossless ? [] : undefined)).digest;
}

async function clear(record: Switch, left: string, right: string) {
	const { live, archived, spare, marker } = paths(record);
	if (await exists(spare) || await identity(live, record.lossless) !== left ||
		await identity(archived, record.lossless) !== right || await readRecord(marker) !== canonicalJson(record)) {
		throw new Error("切换后身份不符，保留切换记录和两份快照库");
	}
	await unlinkPrivate(marker);
	await fsyncDirectory(record.root);
}

/** 持有工作区独占锁和库锁。只有明确不支持原子交换时才执行三次改名，不依赖修改阶段号。 */
export async function switchHistory(record: Switch) {
	const { live, archived, spare, marker } = paths(record);
	if (await nativeHistory("exchange-directories-v1", record.root, live, archived)) {
		await fsyncDirectory(dirname(live));
		await fsyncDirectory(dirname(archived));
		return;
	}
	if (await exists(spare) || await exists(marker)) throw new Error("检测到其他未完成的切换");
	await writeJsonAtomic(marker, record);
	await move(live, spare);
	await move(archived, live);
	await move(spare, archived);
	const { original, replacement } = record;
	await clear(record, record.action === "apply" ? replacement : original, record.action === "apply" ? original : replacement);
}

/** 离线回滚的第一步只补齐空位，不删除任何库。随后由常规迁移流程重新核验全部依赖和确认码。 */
export async function interruptedExchange(root: string, code: string, store: string | undefined, lossless: boolean,
	lock: WorkspaceLock, assertIdle: () => Promise<void>) {
	const marker = join(root, SWITCH_MARKER);
	if (!await exists(marker)) return;
	const raw = await readRecord(marker);
	const record: Switch = JSON.parse(raw);
	const { name, workspace, original, replacement, action } = record;
	if (record.root !== root || record.code !== code || !/^[a-f0-9]{24}$/.test(code) || record.lossless !== lossless ||
		record.selected !== (store !== undefined) || (store !== undefined && store !== name) ||
		![name, original, replacement].every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)) || original === replacement ||
		!isAbsolute(workspace) || resolve(workspace) !== workspace || (action !== "apply" && action !== "rollback") || raw !== canonicalJson(record)) {
		throw new Error("切换记录与单库回滚请求不符");
	}
	const { live, archived, spare, receipt } = paths(record);
	return lock.withLock(workspace, async () => {
		// 常规 withLock 会拒绝进入有标记的库；仅恢复流程直接取得同一把租约。
		const lease = await lock.acquire("snapshot-store:" + dirname(live));
		try {
			await assertIdle();
			for (const dir of [root, dirname(live), dirname(receipt), dirname(archived)]) await checkDirectory(dir);
			if (await readRecord(marker) !== raw || await readRecord(receipt) !== canonicalJson({ code, original, replacement })) {
				throw new Error("切换记录与回执不符");
			}
			const first = action === "apply" ? original : replacement, second = action === "apply" ? replacement : original;
			const left = await identity(live, lossless), right = await identity(archived, lossless), held = await identity(spare, lossless);
			if (held === first && !left && right === second) await move(spare, live);
			else if (held === first && left === second && !right) await move(spare, archived);
			else if (held || !((left === first && right === second) || (left === second && right === first))) {
				throw new Error("切换现场与回执不符，禁止覆盖或删除");
			}
			await clear(record, left ?? first, right ?? first);
		} finally {
			if (!operationHasUnconfirmedExit()) await lease.release();
		}
	}, undefined, true);
}
