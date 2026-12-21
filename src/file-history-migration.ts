import { mkdir, mkdtemp, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { interruptedExchange, switchHistory } from "./history-switch.ts";
import { logicalPath, unlinkPrivate as unlink } from "./platform-fs.ts";

import { fsyncDirectory, writeBytesExclusive } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { isolatedGit } from "./git-repack.ts";
import { releaseSlots, type ManagedSlots } from "./object-pool.ts";
import { activeStores, historyInventory } from "./orphaned-history.ts";
import { isWithin, SnapshotStore } from "./snapshot-store.ts";
import { checkDirectory, directoryNames, regularFile } from "./storage-maintenance.ts";
import { checkOperation, operationHasUnconfirmedExit, withRecoveryBudget } from "./operation-context.ts";
import { COMMAND_LOCK_WAIT_MS, WorkspaceLock } from "./workspace-lock.ts";
import { buildLossless, checkArtifacts, verifyLossless } from "./file-history-lossless.ts";
import { FileReferences, optionalNames, planHistory, RepackOnly, type FilePlan } from "./file-history-plan.ts";
import { recoveryBinding } from "./file-history-recovery.ts";
import { buildHistory, preserveArtifacts, verifyHistory } from "./file-history-store.ts";

type Action = "preview" | "apply" | "rollback" | "finalize";
export interface Request { project: string; action: Action; confirm?: string; store?: string; lossless?: boolean }
const token = /^[a-f0-9]{24}$/;
function planCode(root: string, name: string, selected: boolean, original: string, plan: FilePlan) {
	return checksum(canonicalJson(["file-versions-v2", root, name, selected, plan.binding, original, [...plan.changes.values()],
		[...plan.output].map(([id, bytes]) => [id, checksum(bytes)])])).slice(0, 24);
}

async function idle(root: string, registry: string, refs: FileReferences, lossless: boolean) {
	if ((await activeStores(registry)).has(checksum(root))) throw new Error("目标仍有窗口登记");
	await refs.refs.protectIndexes(root);
	return recoveryBinding(root, lossless, refs.refs.protected);
}

/** 只删除经清单、对象、身份戳复核的隔离库；外层有未知内容时保留，不做递归删除。 */
async function retire(directory: string, expected: string, lossless: boolean) {
	const slots: ManagedSlots = new Map();
	if ((await historyInventory(directory, true, [], true, lossless ? [] : undefined, slots)).digest !== expected) throw new Error("隔离目录内容已变化，禁止清理");
	const stores = dirname(directory), stage = dirname(stores);
	await rm(directory, { recursive: true });
	await rmdir(stores);
	await unlink(join(stage, "receipt.json"));
	await rmdir(stage);
	await fsyncDirectory(dirname(stage));
	await releaseSlots(slots);
}

async function migrate(root: string, request: Request, refs: FileReferences, lock: WorkspaceLock, registry: string, automatic: boolean) {
	const { action, confirm, lossless = false } = request;
	checkOperation();
	if (lossless && !request.store) throw new Error("无损重打包必须指定完整库 ID");
	const digest = (dir: string, carry: string[] = [], files: string[] = []) =>
		historyInventory(dir, true, carry, true, lossless ? files : undefined);
	if (action !== "preview" && (typeof confirm !== "string" || !token.test(confirm))) throw new Error("需要核对预演确认码");
	const stores = join(root, "stores");
	if (action === "rollback") {
		await interruptedExchange(root, confirm!, request.store, lossless, lock, async () => {
			if ((await activeStores(registry)).has(checksum(root))) throw new Error("目标仍有窗口登记");
		});
	}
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
		// 若在发布前中断，原库仍在线。rollback 仍须执行整套核验，且只能清理未发布的副本。
		const pending = finishing ? join(root, stages[0]!) : undefined;
		let unpublishedCopy = false;
		if (action === "rollback" && pending) {
			await checkDirectory(pending);
			const receipt = join(pending, "receipt.json");
			if ((await regularFile(receipt)).size > 1024n) throw new Error("切换回执无效");
			unpublishedCopy = JSON.parse(await readFile(receipt, "utf8")).original === (await digest(live)).digest;
		}
		const source = pending && !unpublishedCopy ? pending : root;
		await checkDirectory(source);
		const original = join(source, "stores", name);
		await checkDirectory(dirname(original));
		const carry: string[] = [], oldFiles: string[] = [], newFiles: string[] = [];
		if (automatic && !lossless && (await optionalNames(join(original, "transactions"))).some(n => /^baseline-[a-zA-Z0-9]{6}$/.test(n))) {
			throw new RepackOnly("基线索引需要完整保留原始对象");
		}
		const before = await digest(original, carry, oldFiles);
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
		const recovery = await idle(root, registry, refs, lossless);
		await checkStores();
		if (lossless) await checkArtifacts(original, workspace, ids, carry);
		const scratch = await mkdtemp(join(await realpath(tmpdir()), "pi-undo-migrate-"));
		let unpublished: string | undefined;
		try {
			const git = await isolatedGit(scratch, 1024);
			const plan = lossless ? undefined : await planHistory(root, source, name, workspace, refs, git, selected, pins, automatic);
			const scope = plan ?? await refs.scopes(root, workspace, ids, selected, lossless);
			const planned = plan && planCode(root, name, selected, before.digest, plan);
			if (planned && action !== "preview" && planned !== confirm) throw new Error("确认码失效，原库或历史依赖已变化");
			const stage = action === "preview" ? join(scratch, "preview") : join(root, ".file-history-" + confirm);
			const archived = join(stage, "stores", name), replacement = finishing && !unpublishedCopy ? live : archived;
			if (unpublishedCopy) await checkDirectory(dirname(archived));
			const receipt = join(stage, "receipt.json");
			if (!finishing) {
				await mkdir(stage, { mode: 0o700 });
				unpublished = stage;
				await mkdir(dirname(archived));
				if (plan) await buildHistory(replacement, plan, git);
				else await buildLossless(original, replacement, workspace, git, scratch);
			}
			if (plan) {
				const artifacts = [...carry, ...plan.proofs.map(id => "ignored-v1/" + id + ".gz")];
				await preserveArtifacts(original, replacement, artifacts, !finishing);
			}
			const retained: string[] = [];
			const after = await digest(replacement, retained, newFiles);
			if (canonicalJson(retained) !== canonicalJson(carry)) throw new Error("保留文件集合变化");
			const packed = plan ? undefined : await verifyLossless(original, replacement, oldFiles, newFiles, git, scratch);
			// 无损模式的确认码还需绑定实际通过核验的新包，不能仅凭原库的摘要批准另一组对象。
			const code = planned ?? checksum(canonicalJson(["lossless-v1", root, name, scope.binding, recovery,
				before.digest, packed!.binding])).slice(0, 24);
			if (action !== "preview" && code !== confirm) throw new Error("确认码失效，原库或历史依赖已变化");
			const proof = Buffer.from(canonicalJson({ code, original: before.digest, replacement: after.digest }));
			const checkReceipt = async () => {
				const stat = await regularFile(receipt);
				if (stat.size !== BigInt(proof.length) || !(await readFile(receipt)).equals(proof)) {
					throw new Error("切换后快照库已变化，不覆盖新写入");
				}
			};
			if (finishing) await checkReceipt();
			else {
				await writeBytesExclusive(receipt, proof, 0o600);
				await fsyncDirectory(stage);
				await fsyncDirectory(dirname(stage));
			}
			if (plan) await verifyHistory(replacement, plan, git, join(scratch, "objects"));
			const result = { action, code, store: name, before: before.size, after: after.size,
				checkpoints: typeof scope.checkpoints === "number" ? scope.checkpoints : scope.checkpoints.length,
				preserved: plan?.preserved ?? ids.size, transactions: scope.transactions, cursors: scope.cursors,
				roots: plan?.databases.size ?? (await directoryNames(join(original, "roots"))).filter(n => n !== ".DS_Store").length,
				manifests: plan?.targets.size ?? ids.size, versions: plan?.versions, operations: plan?.operations.size ?? 0, unbound: plan?.unbound, packed };
			if (after.size >= before.size) throw new Error("验证通过，但换库没有净收益");
			if ((await digest(original)).digest !== before.digest || (await digest(replacement)).digest !== after.digest) {
				throw new Error("核验期间快照库已变化");
			}
			const checkDependencies = async () => {
				if (recovery !== await idle(root, registry, refs, lossless)) throw new Error("恢复记录发生变化");
				await checkStores();
				if ((await refs.scopes(root, workspace, ids, selected, lossless)).binding !== scope.binding) throw new Error("恢复依赖发生变化");
				await refs.refs.checkLogs();
			};
			await checkDependencies();
			if (action === "preview") return result;
			if (action === "finalize" || unpublishedCopy) {
				await retire(archived, unpublishedCopy ? after.digest : before.digest, lossless);
				return result;
			}
			// 开始交换后不在两库之间响应取消；确认身份、日志和恢复依赖后才回收原库。
			// 系统调用结果不明或复核失败时保留两份及回执，禁止 finally 删除原库。
			checkOperation();
			unpublished = undefined;
			return await withRecoveryBudget(async () => {
				await switchHistory({ root, name, workspace, code, lossless, selected, action,
					original: before.digest, replacement: after.digest });
				const published = action === "apply" ? after.digest : before.digest;
				const isolated = action === "apply" ? before.digest : after.digest;
				if ((await digest(live)).digest !== published || (await digest(archived)).digest !== isolated) {
					throw new Error("切换后身份不符，保留两份快照库");
				}
				if (automatic) {
					await checkDependencies();
					await checkReceipt();
				}
				if (automatic || action === "rollback") await retire(archived, isolated, lossless);
				return result;
			});
		} finally {
			if (!operationHasUnconfirmedExit()) {
				if (unpublished && action === "apply") await rm(unpublished, { recursive: true, force: true });
				await rm(scratch, { recursive: true, force: true });
			}
		}
	}), undefined, true);
}

export type MigrationResult = Awaited<ReturnType<typeof migrate>>;

/** 跨日志引用只扫描一次。全局排他锁下仍对每个库单独加锁、重新核验。 */
export async function withFileHistory<T>(sessions: string, registry: string, automatic: boolean,
	body: (roots: string[], run: (request: Request) => Promise<MigrationResult>) => Promise<T>) {
	if (basename(sessions) !== "sessions") throw new Error("必须指定 sessions 目录");
	await checkDirectory(sessions);
	const lock = new WorkspaceLock(automatic ? { acquireTimeoutMs: COMMAND_LOCK_WAIT_MS } : {});
	return lock.withLock("pi-undo:global-repack-v1", async () => {
		const refs = new FileReferences();
		await refs.scan(sessions, registry);
		return body([...refs.refs.roots], async request => {
			const project = logicalPath(request.project), root = join(sessions, project, ".pi-undo");
			if (!project || project.includes("\\") || project.split("/").some(s => !s || s === "." || s === "..") ||
				!refs.refs.roots.includes(root) || !["preview", "apply", "rollback", "finalize"].includes(request.action) ||
				(automatic && (!request.store || (request.action !== "preview" && request.action !== "apply")))) {
				throw new Error("项目或操作无效");
			}
			return migrate(root, request, refs, lock, registry, automatic);
		});
	});
}
