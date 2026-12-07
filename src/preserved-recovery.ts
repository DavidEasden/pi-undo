import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { fsyncDirectory, writeBytesExclusive, writeContentAddressed, writeJsonAtomic } from "./atomic-fs.ts";
import { hasDurablePack, loadDurablePack } from "./durable-pack.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import type { JournalStore, PendingJournal } from "./journal.ts";
import type { SessionFileIdentity } from "./model.ts";
import { checkOperation } from "./operation-context.ts";
import { assertNoSymlinkEscape } from "./path-safety.ts";
import { fingerprintAbsent, fingerprintBytes, fingerprintSymlink } from "./quarantine.ts";

/**
 * 只在显式恢复且旧事务的会话位置已过时时使用：保留用户当前文件，不再猜测回滚方向。
 * 调用方持有 workspace lock。完整备份先于隔离文件清理，持久标记阻止崩溃后的旧快照重放。
 */
export async function preserveStaleTransaction(
	pending: PendingJournal,
	journal: JournalStore,
	persistBoundary: () => Promise<void>,
	exactFileModes = false,
): Promise<string> {
	const descriptor = pending.descriptor;
	const workspace = descriptor.workspaceIdentity;
	const mutations = journal.mutationJournal(descriptor.opId);
	const directory = dirname(mutations.storagePath);
	const privateRoot = dirname(dirname(directory));
	const records = await mutations.load();
	const artifacts = new Map<string, { path: string; fingerprint: string }>();
	const paths = new Set<string>();
	const addArtifact = (path: string, artifact: string | null, fingerprint: string): void => {
		if (!descriptor.scopePaths.some((scope) => scope === "." || scope === path || path.startsWith(`${scope}/`))) {
			throw new Error("保留现场的 mutation 超出事务范围");
		}
		paths.add(path);
		if (artifact === null) return;
		if (dirname(artifact) !== dirname(path) || !/^\.pi-undo-q[12]-[0-9a-f]{32}-(source|target)$/.test(basename(artifact))) {
			throw new Error("隔离文件名称无效");
		}
		const previous = artifacts.get(artifact);
		if (previous !== undefined && (previous.path !== path || previous.fingerprint !== fingerprint)) {
			throw new Error("隔离文件证据冲突");
		}
		artifacts.set(artifact, { path, fingerprint });
	};
	for (const record of records) {
		addArtifact(record.path, record.sourceArtifact, record.sourceFingerprint);
		addArtifact(record.path, record.targetArtifact, record.targetFingerprint);
	}
	let packChecksum: string | undefined;
	if (await hasDurablePack(mutations)) {
		const pack = await loadDurablePack(mutations, descriptor.planDigest, true);
		packChecksum = pack.packChecksum;
		const packedPaths = pack.paths();
		if (records.length > packedPaths.length) throw new Error("pack 与 WAL 数量不匹配");
		for (const [index, path] of packedPaths.entries()) {
			const packedArtifacts = pack.artifacts(path)!;
			const source = pack.sourceFingerprint(path)!;
			const target = pack.targetFingerprint(path) ?? fingerprintAbsent(path);
			const record = records[index];
			if (record !== undefined && (record.path !== path || record.sourceArtifact !== packedArtifacts.source ||
				record.targetArtifact !== packedArtifacts.target || record.sourceFingerprint !== source || record.targetFingerprint !== target)) {
				throw new Error("pack 与 WAL 内容不匹配");
			}
			addArtifact(path, packedArtifacts.source, source);
			addArtifact(path, packedArtifacts.target, target);
		}
	}
	const verifyJournal = async (preserving: boolean): Promise<void> => {
		checkOperation();
		if (await realpath(workspace) !== workspace) throw new Error("工作区身份已变化");
		const current = (await journal.loadPending()).find((entry) => entry.descriptor.opId === descriptor.opId);
		if (canonicalJson(current ?? null) !== canonicalJson(preserving ? { ...pending, preserveCurrent: true } : pending) ||
			canonicalJson(await mutations.load()) !== canonicalJson(records)) throw new Error("备份期间事务已变化");
		if (packChecksum !== undefined && (await loadDurablePack(mutations, descriptor.planDigest, true)).packChecksum !== packChecksum) {
			throw new Error("备份期间 pack 已变化");
		}
	};
	await verifyJournal(pending.preserveCurrent === true);
	const backupRoot = join(privateRoot, "recovery-backup");
	await mkdir(backupRoot, { recursive: true });
	await fsyncDirectory(privateRoot);
	const backup = await mkdtemp(join(backupRoot, `${descriptor.opId}-preserved-`));
	const files: Array<{ path: string; role: string; kind: string; fingerprint: string; contentFile?: string; relocatedFile?: string }> = [];
	const checks: Array<() => Promise<void>> = [];
	const cleanup: Array<() => Promise<void>> = [];
	const save = async (path: string, role: "workspace" | "artifact", logicalPath = path, expected?: string): Promise<void> => {
		const absolute = join(workspace, path);
		const entry = await snapshotLeaf(absolute, logicalPath, () => assertNoSymlinkEscape(workspace, path), exactFileModes);
		if (expected !== undefined && entry.kind !== "absent" && entry.fingerprint !== expected) {
			throw new Error("隔离文件内容已被外部修改");
		}
		const contentFile = entry.bytes === undefined ? undefined : `file-${files.length}.backup`;
		if (contentFile !== undefined) await writeBytesExclusive(join(backup, contentFile), entry.bytes!, 0o600);
		const relocatedFile = role === "artifact" && entry.kind !== "absent" ? `artifact-${files.length}.preserved` : undefined;
		files.push({ path, role, kind: entry.kind, fingerprint: entry.fingerprint,
			...(contentFile === undefined ? {} : { contentFile }), ...(relocatedFile === undefined ? {} : { relocatedFile }) });
		checks.push(entry.verify);
		if (relocatedFile !== undefined) {
			cleanup.push(async () => {
				await entry.verify();
				// 原子移入私有备份，不 unlink 路径：即使竞争窗口里对象被替换，也不会销毁未备份内容。
				// 跨文件系统无法原子移动时停止并保留现场，不降级为 copy + unlink。
				const moved = join(backup, relocatedFile);
				await rename(absolute, moved);
				await fsyncDirectory(backup);
				await fsyncDirectory(dirname(absolute));
				await entry.verifyMoved(moved);
			});
		}
	};
	for (const path of paths) await save(path, "workspace");
	for (const [artifact, evidence] of artifacts) await save(artifact, "artifact", evidence.path, evidence.fingerprint);
	const session = await snapshotLeaf(descriptor.sessionIdentity.path, "session", async () => {});
	if (session.kind !== "file") throw new Error("原会话不可备份");
	await writeBytesExclusive(join(backup, "session.jsonl.backup"), session.bytes!, 0o600);
	checks.push(session.verify);
	await writeJsonAtomic(join(backup, "recovery.json"), {
		schemaVersion: 1, opId: descriptor.opId, reason: "session_leaf_mismatch", strategy: "preserve_current",
		sessionIdentity: descriptor.sessionIdentity, files,
	});
	await fsyncDirectory(backupRoot);
	await verifyJournal(pending.preserveCurrent === true);
	for (const verify of checks) await verify();
	// 此后任何失败都保留显式保留现场的决定，普通启动不得重新回滚旧文件。
	await writeContentAddressed(join(directory, "preserve-current.json"), Buffer.from(canonicalJson({
		schemaVersion: 1, opId: descriptor.opId, descriptorChecksum: descriptor.checksum,
	})));
	const sessionEntries = session.bytes!.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
	const sessionHeader = sessionEntries.shift();
	if (sessionHeader?.type !== "session" || checksum(canonicalJson({
		id: sessionHeader.id, timestamp: sessionHeader.timestamp, cwd: sessionHeader.cwd,
	})) !== descriptor.sessionIdentity.headerChecksum) throw new Error("备份的原会话身份不匹配");
	const throughEntryId: string | null = sessionEntries.at(-1)?.id ?? null;
	await persistRecoveryBoundary(privateRoot, descriptor.sessionIdentity, throughEntryId);
	await persistBoundary();
	for (const remove of cleanup) await remove();
	await verifyJournal(true);
	await rename(directory, join(backup, "transaction"));
	await fsyncDirectory(backup);
	await fsyncDirectory(dirname(directory));
	return backup;
}

async function snapshotLeaf(file: string, logicalPath: string, assertPath: () => Promise<void>, exactFileModes = false) {
	await assertPath();
	const stat = async (): Promise<BigIntStats | null> => lstat(file, { bigint: true }).catch((error) => {
		if (error?.code === "ENOENT") return null;
		throw error;
	});
	const before = await stat();
	const identity = (value: BigIntStats | null) => value === null ? null :
		`${value.dev}:${value.ino}:${value.mode}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
	const verify = async (): Promise<void> => {
		checkOperation();
		await assertPath();
		if (identity(await stat()) !== identity(before)) throw new Error("备份期间文件已变化");
	};
	let kind: "absent" | "file" | "symlink" = "absent";
	let bytes: Buffer | undefined;
	let fingerprint = fingerprintAbsent(logicalPath);
	if (before?.isSymbolicLink()) {
		kind = "symlink";
		const target = await readlink(file);
		bytes = Buffer.from(target, "utf8");
		fingerprint = fingerprintSymlink(logicalPath, target);
	} else if (before?.isFile()) {
		kind = "file";
		const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
		try { bytes = await handle.readFile(); }
		finally { await handle.close(); }
		fingerprint = fingerprintBytes(logicalPath, bytes, Number(before.mode), exactFileModes);
	} else if (before !== null) {
		throw new Error("保留现场仅支持普通文件与符号链接");
	}
	await verify();
	const verifyMoved = async (moved: string): Promise<void> => {
		const after = await lstat(moved, { bigint: true });
		if (before === null || before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode ||
			before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
			throw new Error(`隔离文件在移动期间被替换，已保存在 ${moved}`);
		}
	};
	return { kind, bytes, fingerprint, verify, verifyMoved };
}

export async function persistRecoveryBoundary(privateRoot: string, identity: SessionFileIdentity, throughEntryId: string | null): Promise<void> {
	if (throughEntryId !== null && typeof throughEntryId !== "string") throw new Error("恢复历史边界无效");
	const payload = { schemaVersion: 1, sessionIdentity: identity, throughEntryId };
	await writeJsonAtomic(recoveryBoundaryPath(privateRoot, identity), { ...payload, checksum: checksum(canonicalJson(payload)) });
	await fsyncDirectory(privateRoot);
}

export async function loadRecoveryBoundary(privateRoot: string, identity: SessionFileIdentity): Promise<string | null | undefined> {
	let raw: string;
	try { raw = await readFile(recoveryBoundaryPath(privateRoot, identity), "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
	const { checksum: digest, ...payload } = JSON.parse(raw);
	if (payload.schemaVersion !== 1 || canonicalJson(payload.sessionIdentity) !== canonicalJson(identity) ||
		(payload.throughEntryId !== null && typeof payload.throughEntryId !== "string") || checksum(canonicalJson(payload)) !== digest) {
		throw new Error("持久化恢复历史边界无效");
	}
	return payload.throughEntryId;
}

function recoveryBoundaryPath(privateRoot: string, identity: SessionFileIdentity): string {
	return join(privateRoot, "recovery-boundaries", `${checksum(canonicalJson(identity))}.json`);
}
