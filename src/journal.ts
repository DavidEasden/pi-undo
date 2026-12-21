import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { renamePrivate as rename } from "./platform-fs.ts";
import { dirname, join } from "node:path";

import { fsyncDirectory, fsyncFile, writeBytesExclusive, writeContentAddressed, writeJsonAtomic } from "./atomic-fs.ts";
import { DurablePackPlanMismatchError, hasDurablePack, loadDurablePack } from "./durable-pack.ts";
import {
	assertCursor,
	assertJournalState,
	assertOperationDescriptor,
	canonicalJson,
	checksum,
} from "./encoding.ts";
import type {
	CursorState,
	JournalPhase,
	JournalState,
	MutationRecord,
	OperationDescriptor,
} from "./model.ts";
import { MutationJournal } from "./mutation-journal.ts";
import { allCompleted } from "./operation-context.ts";
import { assertNoSymlinkEscape } from "./path-safety.ts";
import { fingerprintAbsent } from "./quarantine.ts";

export interface PendingJournal {
	readonly descriptor: OperationDescriptor;
	readonly plan: unknown;
	readonly state: JournalState;
	/** 已选择保留当前文件；崩溃重启后只能继续备份隔离，禁止重放旧操作。 */
	readonly preserveCurrent?: true;
}

export interface JournalStoreOptions {
	readonly transactionsRoot: string;
}

export interface JournalPhaseOptions {
	readonly observedLogicalLeaf?: string | null;
}

export interface JournalPhaseTransition extends JournalPhaseOptions {
	readonly phase: JournalPhase;
}

export type CursorMarkerInspection =
	| { readonly kind: "absent" }
	| { readonly kind: "match"; readonly needsTrailingNewline: boolean }
	| { readonly kind: "conflict" };

export interface RecoveryDecision {
	readonly action: "rollback" | "roll_forward" | "lock" | "discard";
	readonly reason: string;
}

export class JournalStore {
	private readonly transactionsRoot: string;

	constructor(options: JournalStoreOptions) {
		this.transactionsRoot = options.transactionsRoot;
	}

	mutationJournal(opId: string): MutationJournal {
		return new MutationJournal(join(this.operationDirectory(opId), "mutations.jsonl"), opId);
	}

	async prepare(descriptor: OperationDescriptor, plan: unknown): Promise<void> {
		assertOperationDescriptor(descriptor);
		if (!isPlanForDescriptor(plan, descriptor)) {
			throw new Error("restore plan 与 descriptor 不匹配");
		}
		const directory = this.operationDirectory(descriptor.opId);
		const statePath = join(directory, "state.json");
		let needsState = false;
		try {
			const existing = assertJournalState(JSON.parse(await readFile(statePath, "utf8")));
			if (existing.opId !== descriptor.opId || existing.descriptorChecksum !== descriptor.checksum) {
				throw new Error("已存在 journal state 与 descriptor 不匹配");
			}
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) throw error;
			needsState = true;
		}
		const controls = allCompleted([
			writeContentAddressed(join(directory, "descriptor.json"), Buffer.from(canonicalJson(descriptor))),
			writeContentAddressed(join(directory, "restore-plan.json"), Buffer.from(canonicalJson(plan))),
		]);
		if (!needsState) { await controls; return; }
		// 三份内容可以同时写临时 inode；只有两份不可变控制文件均已落盘，才能发布 PREPARED。
		const bytes = Buffer.from(canonicalJson(makeState(descriptor, "PREPARED", 1)));
		await allCompleted([controls, writeContentAddressed(statePath, bytes, 0o600, { beforeLink: () => controls })]);
	}

	async setPhase(opId: string, phase: JournalPhase, options: JournalPhaseOptions = {}): Promise<void> {
		await this.setPhases(opId, [{ phase, ...options }]);
	}

	async setPhases(opId: string, transitions: readonly JournalPhaseTransition[]): Promise<void> {
		if (transitions.length === 0) throw new Error("journal phase group 不能为空");
		const pending = await this.load(opId);
		let phase = pending.state.phase;
		let observedLogicalLeaf = pending.state.observedLogicalLeaf;
		for (const transition of transitions) {
			if (!canTransition(phase, transition.phase)) {
				throw new Error(`journal phase 不能回退或跳跃：${phase} -> ${transition.phase}`);
			}
			phase = transition.phase;
			if (transition.observedLogicalLeaf !== undefined) {
				observedLogicalLeaf = transition.observedLogicalLeaf;
			}
		}
		await writeJsonAtomic(
			join(this.operationDirectory(opId), "state.json"),
			makeState(
				pending.descriptor,
				phase,
				pending.state.revision + transitions.length,
				observedLogicalLeaf,
			),
		);
	}

	async loadPending(): Promise<readonly PendingJournal[]> {
		let entries;
		try {
			entries = await readdir(this.transactionsRoot, { withFileTypes: true });
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) return [];
			throw error;
		}
		const result: PendingJournal[] = [];
		for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			try {
				const state = await lstat(join(this.transactionsRoot, entry.name, "state.json"));
				if (!state.isFile() || state.isSymbolicLink()) throw new Error("journal state 文件类型无效");
			} catch (error) {
				if (hasErrorCode(error, "ENOENT")) continue;
				throw error;
			}
			const journal = await this.load(entry.name);
			if (journal.state.phase !== "COMMITTED" && journal.state.phase !== "ABORTED") {
				result.push(journal);
			}
		}
		return result;
	}

	/** 不相交的父子事务只有在计划、已有 WAL 和 pack 都能证明作用域时才可交给另一个工作区。 */
	async hasBoundMutationScope(pending: PendingJournal): Promise<boolean> {
		const { descriptor, plan } = pending;
		if (!isRecord(plan) || plan.currentManifestId !== descriptor.rollbackManifestId ||
			plan.targetManifestId !== descriptor.targetManifestId || !Array.isArray(plan.deletePaths) ||
			!Array.isArray(plan.writePaths) || plan.planDigest !== descriptor.planDigest) return false;
		try {
			const { planDigest, ...payload } = plan;
			if (checksum(canonicalJson(payload)) !== planDigest) return false;
			const paths = [...plan.deletePaths, ...plan.writePaths];
			const scope = new Set(descriptor.scopePaths);
			if (!paths.every((path) => typeof path === "string" && scope.has(path)) ||
				canonicalJson(plan.scopePaths ?? [...new Set(paths)].sort()) !== canonicalJson(descriptor.scopePaths)) return false;
			const mutations = this.mutationJournal(descriptor.opId);
			if ((await mutations.load()).some((record) => !scope.has(record.path))) return false;
			return !await hasDurablePack(mutations) ||
				(await loadDurablePack(mutations, descriptor.planDigest, true)).paths().every((path) => scope.has(path));
		} catch { return false; }
	}

	/**
	 * 判断 foreign PREPARED transaction 是否是严格意义上的 session-only 空操作。
	 * 这是纯只读检查；任何目录、控制文件或 plan 证据不确定时都返回 false。
	 */
	async isInertForeignPrepared(pending: PendingJournal): Promise<boolean> {
		if (
			pending.state.phase !== "PREPARED" ||
			pending.descriptor.scopePaths.length !== 0 ||
			!isInertRestorePlan(pending.plan, pending.descriptor)
		) return false;
		try {
			const current = await this.load(pending.descriptor.opId);
			if (!samePendingJournal(current, pending) || !isInertRestorePlan(current.plan, current.descriptor)) return false;
			if (!await hasOnlyControlFiles(this.operationDirectory(pending.descriptor.opId))) return false;
			const verified = await this.load(pending.descriptor.opId);
			return samePendingJournal(verified, current) && await hasOnlyControlFiles(this.operationDirectory(pending.descriptor.opId));
		} catch {
			return false;
		}
	}

	/**
	 * 判断 transaction 的 mutation 义务是否已全部履行且净效果回到操作前状态：
	 * 所有记录都达到 CLEANED，且按路径折叠的 fingerprint 链首尾相接（前向变更
	 * 被补偿变更精确抵消）；没有任何 mutation 记录且无 durable pack 时视为从未发生。
	 * 这是纯只读检查；评估期间 journal 发生变化或任何证据不确定时都返回 false。
	 */
	async isFullyCompensated(pending: PendingJournal): Promise<boolean> {
		try {
			const current = await this.load(pending.descriptor.opId);
			if (!samePendingJournal(current, pending)) return false;
			const mutationJournal = this.mutationJournal(pending.descriptor.opId);
			const records = await mutationJournal.load();
			const compensated = records.length === 0
				? !await hasDurablePack(mutationJournal)
				: fingerprintChainsFoldToIdentity(records);
			if (!compensated) return false;
			const verified = await this.load(pending.descriptor.opId);
			if (!samePendingJournal(verified, current)) return false;
			const reloaded = await mutationJournal.load();
			return reloaded.length === records.length && fingerprintChainsFoldToIdentity(reloaded);
		} catch {
			return false;
		}
	}

	/**
	 * 显式恢复时隔离已无文件义务的旧会话事务，不猜测其最终提交方向。
	 * 必须在 workspace lock 内调用；保留完整事务和可读的原 session，不修改工作区。
	 */
	async retireCleanedTransaction(pending: PendingJournal): Promise<string | undefined> {
		const opId = pending.descriptor.opId;
		const directory = this.operationDirectory(opId);
		const metadata = await lstat(directory);
		if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("事务目录类型无效");
		const current = await this.load(opId);
		if (!samePendingJournal(current, pending)) throw new Error("隔离前事务已变化");
		if (current.state.phase === "COMMITTED" || current.state.phase === "ABORTED") return undefined;
		const mutations = this.mutationJournal(opId);
		const records = await mutations.load();
		if (records.some((record) => record.state !== "CLEANED")) return undefined;
		if (await hasDurablePack(mutations)) {
			// 空 WAL 不代表 native pack 中没有尚未物化的 mutation。
			let pack;
			try {
				pack = await loadDurablePack(mutations, pending.descriptor.planDigest, true);
			} catch (error) {
				// 其他 planDigest 的 pack 属于补偿残留或损坏；不能据此证明事务已清理，交给显式恢复的保留现场流程。
				if (error instanceof DurablePackPlanMismatchError) return undefined;
				throw error;
			}
			if (pack.paths().length !== records.length || !pack.paths().every((path, index) => {
				const record = records[index]!;
				const artifacts = pack.artifacts(path);
				return record.path === path && record.sourceArtifact === artifacts?.source &&
					record.targetArtifact === artifacts?.target && record.sourceFingerprint === pack.sourceFingerprint(path) &&
					record.targetFingerprint === (pack.targetFingerprint(path) ?? fingerprintAbsent(path));
			})) return undefined;
		}
		const artifactsAbsent = async (): Promise<boolean> => {
			for (const record of records) {
				for (const artifact of [record.sourceArtifact, record.targetArtifact]) {
					if (artifact === null) continue;
					await assertNoSymlinkEscape(pending.descriptor.workspaceIdentity, artifact);
					try {
						await lstat(join(pending.descriptor.workspaceIdentity, artifact));
						return false;
					} catch (error) {
						if (!hasErrorCode(error, "ENOENT")) throw error;
					}
				}
			}
			return true;
		};
		if (!await artifactsAbsent()) return undefined;

		const backupRoot = join(dirname(this.transactionsRoot), "recovery-backup");
		await mkdir(backupRoot, { recursive: true });
		const backup = await mkdtemp(join(backupRoot, `${opId}-`));
		let sessionBackedUp = false;
		try {
			const sessionFile = pending.descriptor.sessionIdentity.path;
			const sessionMetadata = await lstat(sessionFile);
			if (sessionMetadata.isFile() && !sessionMetadata.isSymbolicLink()) {
				await writeBytesExclusive(join(backup, "session.jsonl.backup"), await readFile(sessionFile), 0o600);
				sessionBackedUp = true;
			}
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) throw error;
		}
		await writeJsonAtomic(join(backup, "recovery.json"), {
			schemaVersion: 1, opId, reason: "cleaned_foreign_transaction", sessionBackedUp,
			sessionIdentity: pending.descriptor.sessionIdentity,
		});
		if (!samePendingJournal(await this.load(opId), current) ||
			canonicalJson(await mutations.load()) !== canonicalJson(records) || !await artifactsAbsent()) {
			throw new Error("隔离期间事务已变化");
		}
		await rename(directory, join(backup, "transaction"));
		await fsyncDirectory(backup);
		await fsyncDirectory(backupRoot);
		await fsyncDirectory(this.transactionsRoot);
		return backup;
	}

	async assertLogicalCommitReady(opId: string, allowPendingMutations = false): Promise<void> {
		if (!allowPendingMutations) await this.mutationJournal(opId).assertCleaned();
		const pending = await this.load(opId);
		if (pending.state.phase !== "CURSOR_COMMITTED") {
			throw new Error("durable transaction 只能从 CURSOR_COMMITTED 开始 finalization");
		}
	}

	async markCommitted(opId: string): Promise<void> {
		await this.mutationJournal(opId).assertCleaned();
		await this.setPhase(opId, "COMMITTED");
	}

	/** 仅在恢复器已经重新验证 workspace 与 cursor 后，允许中间 phase 收敛到终态。 */
	async settleRecovery(opId: string, phase: "COMMITTED" | "ABORTED"): Promise<void> {
		await this.mutationJournal(opId).assertCleaned();
		const pending = await this.load(opId);
		if (pending.state.phase === phase) return;
		if (pending.state.phase === "COMMITTED" || pending.state.phase === "ABORTED") {
			throw new Error("journal 已处于不同终态");
		}
		await writeJsonAtomic(
			join(this.operationDirectory(opId), "state.json"),
			makeState(
				pending.descriptor,
				phase,
				pending.state.revision + 1,
				pending.state.observedLogicalLeaf,
			),
		);
	}

	async removeIfSettled(opId: string): Promise<void> {
		const pending = await this.load(opId);
		if (pending.state.phase !== "COMMITTED" && pending.state.phase !== "ABORTED") {
			return;
		}
		await rm(this.operationDirectory(opId), { recursive: true, force: true });
	}

	async load(opId: string): Promise<PendingJournal> {
		const directory = this.operationDirectory(opId);
		const [descriptorBytes, planBytes, stateBytes] = await Promise.all([
			readFile(join(directory, "descriptor.json"), "utf8"),
			readFile(join(directory, "restore-plan.json"), "utf8"),
			readFile(join(directory, "state.json"), "utf8"),
		]);
		const descriptor = assertOperationDescriptor(JSON.parse(descriptorBytes));
		if (descriptor.opId !== opId) {
			throw new Error("journal directory 与 descriptor opId 不匹配");
		}
		const plan: unknown = JSON.parse(planBytes);
		if (!isPlanForDescriptor(plan, descriptor)) {
			throw new Error("journal restore plan 与 descriptor 不匹配");
		}
		const state = assertJournalState(JSON.parse(stateBytes));
		if (state.opId !== descriptor.opId || state.descriptorChecksum !== descriptor.checksum) {
			throw new Error("journal state 与 descriptor 不匹配");
		}
		let preserveCurrent: true | undefined;
		try {
			const markerPath = join(directory, "preserve-current.json");
			const metadata = await lstat(markerPath);
			if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("保留现场标记类型无效");
			const marker = JSON.parse(await readFile(markerPath, "utf8"));
			if (canonicalJson(marker) !== canonicalJson({ schemaVersion: 1, opId, descriptorChecksum: descriptor.checksum })) {
				throw new Error("保留现场标记与事务不匹配");
			}
			preserveCurrent = true;
		} catch (error) {
			if (!hasErrorCode(error, "ENOENT")) throw error;
		}
		return { descriptor, plan, state, ...(preserveCurrent === undefined ? {} : { preserveCurrent }) };
	}

	private operationDirectory(opId: string): string {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opId)) {
			throw new Error("journal opId 无效");
		}
		return join(this.transactionsRoot, opId);
	}
}

export async function inspectCursorMarkers(
	sessionFile: string,
	descriptor: OperationDescriptor,
	expectedLogicalLeaf: string | null = descriptor.toLogicalLeaf,
): Promise<CursorMarkerInspection> {
	assertOperationDescriptor(descriptor);
	let content: string;
	try {
		content = await readFile(sessionFile, "utf8");
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return { kind: "absent" };
		throw error;
	}
	const lines = content.split("\n");
	const finalLine = lines.length - 1;
	let matched: string | undefined;
	let needsTrailingNewline = false;
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined || line.trim() === "") continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isCursorEntry(entry)) continue;
		const rawData = entry.data;
		const rawOpId = isRecord(rawData) && typeof rawData.opId === "string" ? rawData.opId : undefined;
		let cursor: CursorState;
		try {
			cursor = assertCursor(rawData);
		} catch {
			if (rawOpId === descriptor.opId) return { kind: "conflict" };
			continue;
		}
		if (cursor.opId !== descriptor.opId) continue;
		if (!matchesDescriptor(cursor, descriptor) || cursor.fromLogicalLeaf !== descriptor.fromLogicalLeaf ||
			cursor.toLogicalLeaf !== expectedLogicalLeaf) return { kind: "conflict" };
		const encoded = canonicalJson(cursor);
		if (matched !== undefined && matched !== encoded) return { kind: "conflict" };
		matched = encoded;
		needsTrailingNewline = index === finalLine && !content.endsWith("\n");
	}
	return matched === undefined ? { kind: "absent" } : { kind: "match", needsTrailingNewline };
}

export function decideRecovery(inspection: CursorMarkerInspection): RecoveryDecision {
	if (inspection.kind === "match") return { action: "roll_forward", reason: "durable_cursor" };
	if (inspection.kind === "absent") return { action: "rollback", reason: "cursor_absent" };
	return { action: "lock", reason: "cursor_conflict" };
}

export async function finalizeCursorMarker(
	sessionFile: string,
	descriptor: OperationDescriptor,
	inspection: Extract<CursorMarkerInspection, { kind: "match" }>,
	expectedLogicalLeaf: string | null = descriptor.toLogicalLeaf,
): Promise<void> {
	if (inspection.needsTrailingNewline) {
		await appendFile(sessionFile, "\n");
	}
	await fsyncFile(sessionFile);
	await fsyncDirectory(dirname(sessionFile));
	const verified = await inspectCursorMarkers(sessionFile, descriptor, expectedLogicalLeaf);
	if (verified.kind !== "match" || verified.needsTrailingNewline) {
		throw new Error("cursor marker 耐久化校验失败");
	}
}

function makeState(
	descriptor: OperationDescriptor,
	phase: JournalPhase,
	revision: number,
	observedLogicalLeaf?: string | null,
): JournalState {
	const content = {
		schemaVersion: 1 as const,
		opId: descriptor.opId,
		phase,
		revision,
		descriptorChecksum: descriptor.checksum,
		...(observedLogicalLeaf === undefined ? {} : { observedLogicalLeaf }),
	};
	return { ...content, checksum: checksum(canonicalJson(content)) };
}

function canTransition(current: JournalPhase, next: JournalPhase): boolean {
	if (current === next || current === "COMMITTED" || current === "ABORTED") return false;
	if (next === "RECOVERY_REQUIRED") return true;
	if (next === "ABORTING") return current !== "ABORTING";
	if (next === "ABORTED") return current === "ABORTING";
	const order: JournalPhase[] = [
		"PREPARED", "SESSION_MOVED", "APPLYING", "FILES_VERIFIED", "CURSOR_COMMITTED", "COMMITTED",
	];
	return order.indexOf(next) === order.indexOf(current) + 1;
}

function matchesDescriptor(cursor: CursorState, descriptor: OperationDescriptor): boolean {
	return cursor.descriptorChecksum === descriptor.checksum &&
		cursor.action === descriptor.action &&
		cursor.targetManifestId === descriptor.targetManifestId &&
		cursor.rollbackManifestId === descriptor.rollbackManifestId &&
		cursor.sessionIdentity.path === descriptor.sessionIdentity.path &&
		cursor.sessionIdentity.headerChecksum === descriptor.sessionIdentity.headerChecksum;
}

function isPlanForDescriptor(value: unknown, descriptor: OperationDescriptor): boolean {
	return isRecord(value) && value.planDigest === descriptor.planDigest;
}

function isCursorEntry(value: unknown): value is { type: "custom"; customType: "pi-undo:cursor"; data: unknown } {
	return isRecord(value) && value.type === "custom" && value.customType === "pi-undo:cursor";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInertRestorePlan(value: unknown, descriptor: OperationDescriptor): boolean {
	if (!isRecord(value)) return false;
	const expectedKeys = [
		"boundaryRoots",
		"currentManifestId",
		"deletePaths",
		"planDigest",
		"scopePaths",
		"targetManifestId",
		"writePaths",
	].sort();
	if (canonicalJson(Object.keys(value).sort()) !== canonicalJson(expectedKeys)) return false;
	if (
		value.currentManifestId !== descriptor.rollbackManifestId ||
		value.targetManifestId !== descriptor.targetManifestId ||
		!isEmptyArray(value.boundaryRoots) ||
		!isEmptyArray(value.deletePaths) ||
		!isEmptyArray(value.writePaths) ||
		!isEmptyArray(value.scopePaths) ||
		typeof value.planDigest !== "string" ||
		!/^[0-9a-f]{64}$/.test(value.planDigest)
	) return false;
	try {
		return checksum(canonicalJson({
			currentManifestId: value.currentManifestId,
			targetManifestId: value.targetManifestId,
			boundaryRoots: value.boundaryRoots,
			deletePaths: value.deletePaths,
			writePaths: value.writePaths,
			scopePaths: value.scopePaths,
		})) === value.planDigest;
	} catch {
		return false;
	}
}

async function hasOnlyControlFiles(directory: string): Promise<boolean> {
	const expected = ["descriptor.json", "restore-plan.json", "state.json"];
	try {
		const metadata = await lstat(directory);
		if (!metadata.isDirectory() || metadata.isSymbolicLink()) return false;
	} catch {
		return false;
	}
	let entries;
	try {
		entries = await readdir(directory, { withFileTypes: true });
	} catch {
		return false;
	}
	if (entries.length !== expected.length || !expected.every((name) => entries.some((entry) => entry.name === name))) {
		return false;
	}
	try {
		for (const name of expected) {
			const entry = entries.find((candidate) => candidate.name === name);
			if (entry === undefined || !entry.isFile() || entry.isSymbolicLink()) return false;
			const stats = await lstat(join(directory, name));
			if (!stats.isFile() || stats.isSymbolicLink()) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function samePendingJournal(left: PendingJournal, right: PendingJournal): boolean {
	try {
		return canonicalJson(left) === canonicalJson(right);
	} catch {
		return false;
	}
}

function fingerprintChainsFoldToIdentity(records: readonly MutationRecord[]): boolean {
	const chains = new Map<string, { source: string; target: string }>();
	for (const record of records) {
		if (record.state !== "CLEANED") return false;
		const chain = chains.get(record.path);
		if (chain === undefined) {
			chains.set(record.path, { source: record.sourceFingerprint, target: record.targetFingerprint });
			continue;
		}
		if (record.sourceFingerprint !== chain.target) return false;
		chain.target = record.targetFingerprint;
	}
	for (const chain of chains.values()) {
		if (chain.target !== chain.source) return false;
	}
	return true;
}

function isEmptyArray(value: unknown): value is readonly unknown[] {
	return Array.isArray(value) && value.length === 0;
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
