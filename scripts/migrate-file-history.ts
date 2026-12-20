import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { fsyncDirectory, writeBytesExclusive } from "../src/atomic-fs.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { isolatedGit } from "../src/git-repack.ts";
import { activeStores, historyInventory } from "../src/orphaned-history.ts";
import { isWithin, SnapshotStore } from "../src/snapshot-store.ts";
import { checkDirectory, directoryNames, regularFile } from "../src/storage-maintenance.ts";
import { WorkspaceLock } from "../src/workspace-lock.ts";
import { FileReferences, optionalNames, planHistory } from "./file-history-plan.ts";
import { buildHistory, preserveArtifacts, verifyHistory } from "./file-history-store.ts";

// Node 的 rename 无法原子交换两个非空目录。只用系统原语；不支持时绝不退回两次改名。
async function exchange(a: string, b: string) {
	await promisify(execFile)("python3", ["-I", "-c", `
import ctypes, os, sys
lib = ctypes.CDLL(None, use_errno=True)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    result = lib.renamex_np(a, b, 2)
elif sys.platform == 'linux':
    result = lib.renameat2(-100, a, -100, b, 2)
else:
    raise SystemExit(1)
if result:
    raise OSError(ctypes.get_errno(), 'exchange')
`, a, b]);
	await fsyncDirectory(dirname(a));
	await fsyncDirectory(dirname(b));
}

type Action = "preview" | "apply" | "rollback" | "finalize";
export interface Request { project: string; action: Action; confirm?: string; store?: string }
const token = /^[a-f0-9]{24}$/;
const digest = async (directory: string, carry: string[] = []) => historyInventory(directory, true, carry, true);

async function idle(root: string, registry: string, refs: FileReferences) {
	if ((await activeStores(registry)).has(checksum(root))) throw new Error("目标仍有窗口登记");
	for (const name of ["recovery-backup", "recovery-boundaries", "checkpoint-after", "worktree-receipts"]) {
		if ((await optionalNames(join(root, name))).length) throw new Error("有恢复、物化或工作树依赖");
	}
	await refs.refs.protectIndexes(root);
}

/** 只删除经清单、对象、身份戳复核的隔离库；外层有未知内容时保留，不做递归删除。 */
async function retire(directory: string, expected: string) {
	if ((await digest(directory)).digest !== expected) throw new Error("隔离目录内容已变化，禁止清理");
	const stores = dirname(directory), stage = dirname(stores);
	await rm(directory, { recursive: true });
	await rmdir(stores);
	await unlink(join(stage, "receipt.json"));
	await rmdir(stage);
	await fsyncDirectory(dirname(stage));
}

async function migrate(root: string, request: Request, refs: FileReferences, lock: WorkspaceLock, registry: string) {
	const { action, confirm } = request;
	if (action !== "preview" && !token.test(confirm ?? "")) throw new Error("需要核对预演确认码");
	const stores = join(root, "stores");
	const names = (await directoryNames(stores)).filter(n => n !== ".DS_Store");
	const selected = request.store !== undefined;
	const name = request.store ?? names[0];
	if ((!selected && names.length !== 1) || !name || !names.includes(name) || names.some(n => !/^[a-f0-9]{64}$/.test(n))) {
		throw new Error("必须选择唯一、无暂存的 Git 库，多库时请指定完整库 ID");
	}
	const live = join(stores, name);
	const workspace = await new SnapshotStore({ storeRoot: root }).historyOwner(name);
	if (!workspace || resolve(workspace) !== workspace || isWithin(workspace, root) || isWithin(root, workspace)) throw new Error("工作区归属无效");
	return lock.withLock(workspace, () => lock.withLock("snapshot-store:" + stores, async () => {
		const finishing = action === "finalize" || action === "rollback";
		const stages = (await directoryNames(root)).filter(n => n.startsWith(".file-history-"));
		if (finishing ? stages.length !== 1 || stages[0] !== ".file-history-" + confirm : stages.length > 0) {
			throw new Error("隔离目录状态与操作不符，请检查待确认的迁移");
		}
		const source = finishing ? join(root, stages[0]!) : root;
		await checkDirectory(source);
		const original = join(source, "stores", name);
		await checkDirectory(dirname(original));
		const carry: string[] = [];
		const before = await digest(original, carry);
		const pins = carry.filter(path => path.startsWith("pins/"));
		if (!selected && pins.length) throw new Error("有固定引用，需要显式分库核验");
		const ids = new Set((await directoryNames(join(original, "manifests"))).map(f => f.slice(0, -5)));
		const checkStores = async () => {
			const current = (await directoryNames(stores)).filter(n => n !== ".DS_Store");
			if (current.length !== names.length || current.some(n => !names.includes(n))) throw new Error("库列表发生变化");
			for (const other of current) if (other !== name) {
				for (const file of await directoryNames(join(stores, other, "manifests"))) {
					if (ids.has(file.slice(0, -5))) throw new Error("同一清单存在于多个库，无法确定归属");
				}
			}
		};
		await idle(root, registry, refs);
		await checkStores();
		const scratch = await mkdtemp(join(await realpath(tmpdir()), "pi-undo-migrate-"));
		let unpublished: string | undefined;
		try {
			const git = await isolatedGit(scratch, 1024);
			const plan = await planHistory(root, source, name, workspace, refs, git, selected, pins);
			const code = checksum(canonicalJson(["file-versions-v2", root, name, selected, plan.binding, before.digest, [...plan.changes.values()],
				[...plan.output].map(([id, bytes]) => [id, checksum(bytes)])])).slice(0, 24);
			if (action !== "preview" && code !== confirm) throw new Error("确认码失效，原库或历史依赖已变化");
			const stage = action === "preview" ? join(scratch, "preview") : join(root, ".file-history-" + code);
			const archived = join(stage, "stores", name), replacement = finishing ? live : archived;
			const receipt = join(stage, "receipt.json");
			if (!finishing) {
				await mkdir(stage, { mode: 0o700 });
				unpublished = stage;
				await mkdir(dirname(archived));
				await buildHistory(replacement, plan, git);
			}
			const artifacts = [...carry, ...plan.proofs.map(id => "ignored-v1/" + id + ".gz")];
			await preserveArtifacts(original, replacement, artifacts, !finishing);
			const retained: string[] = [];
			const after = await digest(replacement, retained);
			if (canonicalJson(retained) !== canonicalJson(carry)) throw new Error("保留文件集合变化");
			const proof = Buffer.from(canonicalJson({ code, original: before.digest, replacement: after.digest }));
			if (finishing) {
				await regularFile(receipt);
				if (!(await readFile(receipt)).equals(proof)) throw new Error("切换后快照库已变化，不覆盖新写入");
			} else {
				await writeBytesExclusive(receipt, proof, 0o600);
				await fsyncDirectory(dirname(stage));
			}
			await verifyHistory(replacement, plan, git, join(scratch, "objects"));
			const result = { action, code, store: name, before: before.size, after: after.size, checkpoints: plan.checkpoints,
				preserved: plan.preserved, transactions: plan.transactions, roots: plan.databases.size,
				cursors: plan.cursors, manifests: plan.targets.size, versions: plan.versions, unbound: plan.unbound };
			if (after.size >= before.size) throw new Error("验证通过，但换库没有净收益");
			if ((await digest(original)).digest !== before.digest || (await digest(replacement)).digest !== after.digest) {
				throw new Error("核验期间快照库已变化");
			}
			await idle(root, registry, refs);
			await checkStores();
			if ((await refs.scopes(root, workspace, ids, selected)).binding !== plan.binding) throw new Error("恢复依赖发生变化");
			await refs.refs.checkLogs();
			if (action === "preview") return result;
			if (action === "finalize") {
				await retire(archived, before.digest);
				return result;
			}
			// 从调用系统交换原语开始，即使进程退出状态不明也保留两份，绝不在 finally 中删除原库。
			unpublished = undefined;
			await exchange(live, archived);
			const published = action === "apply" ? after.digest : before.digest;
			const isolated = action === "apply" ? before.digest : after.digest;
			if ((await digest(live)).digest !== published || (await digest(archived)).digest !== isolated) {
				throw new Error("切换后身份不符，保留两份快照库");
			}
			if (action === "rollback") await retire(archived, isolated);
			return result;
		} finally {
			if (unpublished && action === "apply") await rm(unpublished, { recursive: true, force: true });
			await rm(scratch, { recursive: true, force: true });
		}
	}), undefined, true);
}

/** 全量扫描跨日志引用，但每次只换一个指定项目的库。 */
export async function migrateHistories(sessions: string, requests: Request[]) {
	if (basename(sessions) !== "sessions") throw new Error("必须指定 sessions 目录");
	await checkDirectory(sessions);
	const registry = join(dirname(sessions), "pi-undo-workspaces-v1");
	const lock = new WorkspaceLock();
	return lock.withLock("pi-undo:global-repack-v1", async () => {
		const refs = new FileReferences();
		await refs.scan(sessions, registry);
		const results = [];
		for (const request of requests) {
			const { project } = request, root = join(sessions, project, ".pi-undo");
			try {
				if (!project || project.includes("\\") || project.split("/").some(s => !s || s === "." || s === "..") ||
					!refs.refs.roots.includes(root) ||
					!["preview", "apply", "rollback", "finalize"].includes(request.action)) throw new Error("项目或操作无效");
				results.push({ project, ...await migrate(root, request, refs, lock, registry) });
			} catch (error) {
				results.push({ project, error: error instanceof Error ? error.message : "离线核验失败" });
			}
		}
		return results;
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [sessions, project, action = "preview", ...args] = process.argv.slice(2);
	const confirm = action === "preview" ? undefined : args.shift();
	const [option, store] = args;
	if (!sessions || !project || (args.length && (option !== "--store" || args.length !== 2))) {
		throw new Error("用法：migrate-file-history.ts <sessions> <项目相对目录> [preview|apply|rollback|finalize] [确认码] [--store 库ID]");
	}
	const [result] = await migrateHistories(resolve(sessions), [{ project, action: action as Action, confirm, store }]);
	console.log(JSON.stringify(result));
	if ("error" in result!) process.exitCode = 1;
}
