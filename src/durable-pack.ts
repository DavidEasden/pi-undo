import { createHash, randomBytes } from "node:crypto";
import { copyFile, link, lstat, open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { fsyncDirectory, fsyncFile } from "./atomic-fs.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import type { MutationJournal } from "./mutation-journal.ts";
import { syncPackedTargets } from "./native-sync.ts";
import { checkOperation } from "./operation-context.ts";
import { assertNoSymlinkEscape, relativeSafePath } from "./path-safety.ts";
import { fingerprintAbsent, fingerprintFile, fingerprintFileDigest, fingerprintLeaf, fingerprintSymlink } from "./quarantine.ts";

export const PACK_FILE = "durable-pack-v1.bin";
const MAGIC = Buffer.from("PIUNDO-PACK-V1\0", "ascii");
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
const WRITE_BATCH_MAX_BYTES = 4 * 1024 * 1024;
const WRITE_BATCH_MAX_BUFFERS = 256;
const FINALIZE_CONCURRENCY = 32;

export type DurableLeafInput =
	| { readonly kind: "absent"; readonly fingerprint: string }
	| { readonly kind: "file"; readonly fingerprint: string; readonly mode: number; readonly bytes: Uint8Array }
	| { readonly kind: "symlink"; readonly fingerprint: string; readonly linkText: string };

export interface DurablePackEntryInput {
	readonly path: string;
	readonly sourceArtifact: string;
	readonly targetArtifact: string | null;
	readonly sourceFingerprint: string;
	readonly targetFingerprint: string | null;
	readonly variants: readonly DurableLeafInput[];
}

export interface DurablePackInput {
	readonly opId: string;
	readonly planDigest: string;
	readonly entries: readonly DurablePackEntryInput[];
	/**
	 * "transfer" 表示调用方放弃 `variants[].bytes` 的所有权（通常是刚从 store 读出的
	 * 独占 buffer）；pack 直接引用这些 buffer，不再复制一份完整 payload。
	 * 默认 "copy" 保留对调用方之后改写输入的隔离。
	 */
	readonly payloadOwnership?: "copy" | "transfer";
}

export interface DurablePackPreparationOptions {
	/** 阶段计时不包含路径或内容；回调异常不影响 pack 生成。 */
	readonly onTiming?: (phase: string, durationMs: number) => void;
	/** 成功生成 pack 后报告数量；writeCalls 是实际发起的写入调用次数（含短写重试）。 */
	readonly onDiagnostics?: (diagnostic: DurablePackWriteDiagnostic) => void;
}

export interface DurablePackWriteDiagnostic {
	readonly entries: number;
	readonly fileVariants: number;
	readonly payloadBytes: number;
	readonly packBytes: number;
	readonly writeCalls: number;
}

export function reportDurablePackTiming(
	options: DurablePackPreparationOptions,
	phase: string,
	startedAt: number,
): void {
	try { options.onTiming?.(phase, performance.now() - startedAt); } catch { /* 诊断失败不能改变事务结果。 */ }
}

interface PackedVariantHeader {
	readonly kind: DurableLeafInput["kind"];
	readonly fingerprint: string;
	readonly mode?: number;
	readonly linkText?: string;
	readonly offset?: number;
	readonly length?: number;
	readonly dataChecksum?: string;
}

interface PackedEntryHeader {
	readonly path: string;
	readonly sourceArtifact: string;
	readonly targetArtifact: string | null;
	readonly sourceFingerprint: string;
	readonly targetFingerprint: string | null;
	readonly variants: readonly PackedVariantHeader[];
}

interface PackHeaderPayload {
	readonly schemaVersion: 1;
	readonly opId: string;
	readonly planDigest: string;
	readonly entries: readonly PackedEntryHeader[];
}

interface PackHeader extends PackHeaderPayload {
	readonly checksum: string;
}

export type DurableLeaf =
	| { readonly kind: "absent"; readonly fingerprint: string }
	| { readonly kind: "file"; readonly fingerprint: string; readonly mode: number; readonly bytes: Uint8Array }
	| { readonly kind: "symlink"; readonly fingerprint: string; readonly linkText: string };

export class DurablePackPlanMismatchError extends Error {
	readonly planDigest: string;

	constructor(planDigest: string) {
		super("durable pack planDigest 不匹配");
		this.name = "DurablePackPlanMismatchError";
		this.planDigest = planDigest;
	}
}

export class DurablePack {
	readonly opId: string;
	readonly planDigest: string;
	readonly storagePath: string;
	readonly packChecksum: string;
	private readonly entries: ReadonlyMap<string, {
		readonly sourceArtifact: string;
		readonly targetArtifact: string | null;
		readonly sourceFingerprint: string;
		readonly targetFingerprint: string | null;
		readonly variants: ReadonlyMap<string, DurableLeaf>;
	}>;

	constructor(
		opId: string,
		planDigest: string,
		storagePath: string,
		packChecksum: string,
		entries: ReadonlyMap<string, {
			readonly sourceArtifact: string;
			readonly targetArtifact: string | null;
			readonly sourceFingerprint: string;
			readonly targetFingerprint: string | null;
			readonly variants: ReadonlyMap<string, DurableLeaf>;
		}>,
	) {
		this.opId = opId;
		this.planDigest = planDigest;
		this.storagePath = storagePath;
		this.packChecksum = packChecksum;
		this.entries = entries;
	}

	paths(): readonly string[] {
		return [...this.entries.keys()];
	}

	artifacts(path: string): { readonly source: string; readonly target: string | null } | undefined {
		const entry = this.entries.get(path);
		return entry === undefined ? undefined : { source: entry.sourceArtifact, target: entry.targetArtifact };
	}

	sourceFingerprint(path: string): string | undefined {
		return this.entries.get(path)?.sourceFingerprint;
	}

	targetFingerprint(path: string): string | null | undefined {
		return this.entries.get(path)?.targetFingerprint;
	}

	withStoragePath(storagePath: string): DurablePack {
		return new DurablePack(this.opId, this.planDigest, storagePath, this.packChecksum, this.entries);
	}

	leaf(path: string, fingerprint: string): DurableLeaf | undefined {
		const leaf = this.entries.get(path)?.variants.get(fingerprint);
		if (leaf === undefined) return undefined;
		return leaf.kind === "file" ? { ...leaf, bytes: new Uint8Array(leaf.bytes) } : leaf;
	}
}

export function durablePackPath(journal: MutationJournal): string {
	return join(dirname(journal.storagePath), PACK_FILE);
}

export async function createDurablePack(
	journal: MutationJournal,
	input: DurablePackInput,
	options: DurablePackPreparationOptions = {},
): Promise<DurablePack> {
	const validationStarted = performance.now();
	checkOperation();
	const opId = input.opId;
	const planDigest = input.planDigest;
	if (opId !== journal.operationId) throw new Error("durable pack opId 与 mutation journal 不匹配");
	assertDigest(planDigest, "planDigest");
	const payloadChecksums = new Map<DurableLeafInput, string>();
	const entries = canonicalEntries(input.entries, payloadChecksums, input.payloadOwnership ?? "copy");
	reportDurablePackTiming(options, "pack.validate", validationStarted);
	const encodingStarted = performance.now();
	const payloads: Buffer[] = [];
	let offset = 0;
	const headerEntries: PackedEntryHeader[] = entries.map((entry) => ({
		path: entry.path,
		sourceArtifact: entry.sourceArtifact,
		targetArtifact: entry.targetArtifact,
		sourceFingerprint: entry.sourceFingerprint,
		targetFingerprint: entry.targetFingerprint,
		variants: entry.variants.map((variant): PackedVariantHeader => {
			if (variant.kind === "absent") return variant;
			if (variant.kind === "symlink") return variant;
			// canonicalEntries 已取得私有副本；编码、写入和驻留共享该副本。
			const bytes = Buffer.from(variant.bytes.buffer, variant.bytes.byteOffset, variant.bytes.byteLength);
			payloads.push(bytes);
			const header = {
				kind: "file" as const,
				fingerprint: variant.fingerprint,
				mode: variant.mode,
				offset,
				length: bytes.length,
				dataChecksum: payloadChecksums.get(variant)!,
			};
			offset += bytes.length;
			return header;
		}),
	}));
	const headerPayload: PackHeaderPayload = {
		schemaVersion: 1,
		opId,
		planDigest,
		entries: headerEntries,
	};
	const header: PackHeader = {
		...headerPayload,
		checksum: checksum(canonicalJson(headerPayload)),
	};
	const headerBytes = Buffer.from(canonicalJson(header), "utf8");
	if (headerBytes.length > MAX_HEADER_BYTES) throw new Error("durable pack header 过大");
	const lengthBytes = Buffer.allocUnsafe(4);
	lengthBytes.writeUInt32BE(headerBytes.length);
	const packPath = durablePackPath(journal);
	const temporary = join(dirname(packPath), `.${PACK_FILE}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
	reportDurablePackTiming(options, "pack.encode", encodingStarted);
	let writeCalls = 0;
	let handle;
	// 写入时同步累积 pack checksum：writeAll 按实际写出的顺序哈希全部 buffer，
	// 发布后不再完整遍历一遍 payload。
	const digest = createHash("sha256");
	try {
		const writeStarted = performance.now();
		handle = await open(temporary, "wx", 0o600);
		writeCalls = await writeAll(handle, [MAGIC, lengthBytes, headerBytes, ...payloads], digest);
		reportDurablePackTiming(options, "pack.write", writeStarted);
		checkOperation();
		const syncStarted = performance.now();
		await handle.sync();
		await handle.close();
		handle = undefined;
		reportDurablePackTiming(options, "pack.sync", syncStarted);
		const publishStarted = performance.now();
		checkOperation();
		await rename(temporary, packPath);
		await fsyncDirectory(dirname(packPath));
		reportDurablePackTiming(options, "pack.publish", publishStarted);
	} catch (error) {
		await handle?.close().catch(() => {});
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
	const checksumStarted = performance.now();
	const packChecksum = digest.digest("hex");
	reportDurablePackTiming(options, "pack.checksum", checksumStarted);
	const residentStarted = performance.now();
	const pack = durablePackFromOwnedEntries(opId, planDigest, packPath, packChecksum, entries);
	reportDurablePackTiming(options, "pack.resident", residentStarted);
	try {
		options.onDiagnostics?.({
			entries: entries.length,
			fileVariants: payloads.length,
			payloadBytes: offset,
			packBytes: MAGIC.length + lengthBytes.length + headerBytes.length + offset,
			writeCalls,
		});
	} catch { /* 诊断失败不能改变事务结果。 */ }
	return pack;
}

export async function loadDurablePack(
	journal: MutationJournal,
	expectedPlanDigest?: string,
	allowForeignOperation = false,
): Promise<DurablePack> {
	const bytes = await readFile(durablePackPath(journal));
	if (bytes.length < MAGIC.length + 4 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
		throw new Error("durable pack magic 无效");
	}
	const headerLength = bytes.readUInt32BE(MAGIC.length);
	if (headerLength <= 0 || headerLength > MAX_HEADER_BYTES) throw new Error("durable pack header 长度无效");
	const headerStart = MAGIC.length + 4;
	const payloadStart = headerStart + headerLength;
	if (payloadStart > bytes.length) throw new Error("durable pack header 被截断");
	const parsed: unknown = JSON.parse(bytes.subarray(headerStart, payloadStart).toString("utf8"));
	const header = assertPackHeader(parsed);
	if (!allowForeignOperation && header.opId !== journal.operationId) throw new Error("durable pack opId 不匹配");
	if (expectedPlanDigest !== undefined && header.planDigest !== expectedPlanDigest) {
		throw new DurablePackPlanMismatchError(header.planDigest);
	}
	const result = new Map<string, {
		readonly sourceArtifact: string;
		readonly targetArtifact: string | null;
		readonly sourceFingerprint: string;
		readonly targetFingerprint: string | null;
		readonly variants: ReadonlyMap<string, DurableLeaf>;
	}>();
	for (const entry of header.entries) {
		const variants = new Map<string, DurableLeaf>();
		for (const variant of entry.variants) {
			let leaf: DurableLeaf;
			if (variant.kind === "absent") {
				leaf = { kind: "absent", fingerprint: variant.fingerprint };
			} else if (variant.kind === "symlink") {
				leaf = { kind: "symlink", fingerprint: variant.fingerprint, linkText: variant.linkText! };
			} else {
				const start = payloadStart + variant.offset!;
				const end = start + variant.length!;
				if (start < payloadStart || end > bytes.length) throw new Error("durable pack payload 越界");
				const content = bytes.subarray(start, end);
				if (checksum(content) !== variant.dataChecksum) throw new Error("durable pack payload checksum 不匹配");
				// payload 共享同一次 readFile 的 buffer；`leaf()` 返回时再复制，
				// 避免为每个 variant 额外保留一份完整 payload。
				leaf = {
					kind: "file",
					fingerprint: variant.fingerprint,
					mode: variant.mode!,
					bytes: content,
				};
			}
			const semanticFingerprint = leaf.kind === "absent"
				? fingerprintAbsent(entry.path)
				: leaf.kind === "file"
					// 本次从磁盘读回的 content 已与 dataChecksum 匹配；组合语义指纹无需再次扫描 payload。
					? fingerprintFileDigest(entry.path, variant.dataChecksum!, leaf.mode)
					: fingerprintSymlink(entry.path, leaf.linkText);
			if (semanticFingerprint !== leaf.fingerprint) {
				throw new Error(`durable pack semantic fingerprint 不匹配：${entry.path}`);
			}
			variants.set(variant.fingerprint, leaf);
		}
		result.set(entry.path, {
			sourceArtifact: entry.sourceArtifact,
			targetArtifact: entry.targetArtifact,
			sourceFingerprint: entry.sourceFingerprint,
			targetFingerprint: entry.targetFingerprint,
			variants,
		});
	}
	return new DurablePack(header.opId, header.planDigest, durablePackPath(journal), checksum(bytes), result);
}

export async function hasDurablePack(journal: MutationJournal): Promise<boolean> {
	try {
		const metadata = await lstat(durablePackPath(journal));
		return metadata.isFile() && !metadata.isSymbolicLink();
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return false;
		throw error;
	}
}

export async function publishResidentDurablePack(
	cached: DurablePack,
	journal: MutationJournal,
	expectedPlanDigest: string,
): Promise<DurablePack> {
	if (cached.planDigest !== expectedPlanDigest) throw new Error("durable cache planDigest 不匹配");
	const target = durablePackPath(journal);
	await rm(target, { force: true });
	try {
		await link(cached.storagePath, target);
		await fsyncDirectory(dirname(target));
	} catch (error) {
		if (!hasErrorCode(error, "EXDEV")) throw error;
		await copyFile(cached.storagePath, target);
		await fsyncFile(target);
		await fsyncDirectory(dirname(target));
	}
	return cached.withStoragePath(target);
}

export async function publishCachedDurablePack(
	cachedPath: string,
	journal: MutationJournal,
	expectedPlanDigest: string,
	expectedPackChecksum: string,
): Promise<DurablePack> {
	if (checksum(await readFile(cachedPath)) !== expectedPackChecksum) {
		throw new Error("durable cache pack checksum 不匹配");
	}
	const target = durablePackPath(journal);
	await rm(target, { force: true });
	try {
		await link(cachedPath, target);
		await fsyncDirectory(dirname(target));
	} catch (error) {
		if (!hasErrorCode(error, "EXDEV")) throw error;
		await copyFile(cachedPath, target);
		await fsyncFile(target);
		await fsyncDirectory(dirname(target));
	}
	const pack = await loadDurablePack(journal, expectedPlanDigest, true);
	if (pack.packChecksum !== expectedPackChecksum) throw new Error("durable published pack checksum 不匹配");
	return pack;
}

export async function finalizeDurablePack(
	journal: MutationJournal,
	workspaceRoot: string,
	options: { readonly allowCleanedOwnershipWithoutMarker?: boolean; readonly exactFileModes?: boolean } = {},
): Promise<void> {
	const pack = await loadDurablePack(journal, undefined, true);
	// 正常事务仍有全部归属标记；恢复或部分清理时必须逐项按 WAL 状态核验。
	if (options.allowCleanedOwnershipWithoutMarker === false &&
		await syncPackedTargets(resolve(workspaceRoot), pack, options.exactFileModes === true)) return;
	const mutationStates = options.allowCleanedOwnershipWithoutMarker === false
		? undefined
		: new Map((await journal.load()).map((record) => [record.path, record.state]));
	const canonicalRoot = resolve(workspaceRoot);
	const directories = new Set<string>();
	await mapConcurrent(pack.paths(), FINALIZE_CONCURRENCY, async (path) => {
		const targetFingerprint = pack.targetFingerprint(path);
		const targetLeaf = targetFingerprint === undefined || targetFingerprint === null
			? undefined
			: pack.leaf(path, targetFingerprint);
		relativeSafePath(canonicalRoot, path);
		await assertNoSymlinkEscape(canonicalRoot, path);
		const absolute = join(canonicalRoot, ...path.split("/"));
		directories.add(dirname(absolute));
		if (targetLeaf?.kind === "absent") {
			if (await fingerprintLeaf(absolute, path) !== fingerprintAbsent(path)) {
				throw new Error(`durable finalization delete 原路径不是 absent：${path}`);
			}
			const sourceFingerprint = pack.sourceFingerprint(path);
			const sourceArtifact = pack.artifacts(path)?.source;
			if (sourceFingerprint === undefined || sourceArtifact === undefined) {
				throw new Error(`durable finalization delete source 缺失：${path}`);
			}
			const sourcePath = join(canonicalRoot, ...sourceArtifact.split("/"));
			try {
				if (await fingerprintFile(sourcePath, path, options.exactFileModes) !== sourceFingerprint) {
					throw new Error(`durable finalization delete source fingerprint 冲突：${path}`);
				}
				await fsyncFile(sourcePath);
				directories.add(dirname(sourcePath));
			} catch (error) {
				if (!hasErrorCode(error, "ENOENT") || mutationStates?.get(path) !== "CLEANED") throw error;
			}
			return;
		}
		const leaf = targetLeaf;
		if (leaf === undefined) throw new Error(`durable pack target leaf 缺失：${path}`);
		if (leaf.kind === "file") {
			const artifacts = pack.artifacts(path);
			if (artifacts?.target === null || artifacts?.target === undefined) {
				throw new Error(`durable finalization target artifact 缺失：${path}`);
			}
			const targetArtifact = join(canonicalRoot, ...artifacts.target.split("/"));
			const targetArtifactExists = await lstat(targetArtifact).then(() => true, (error) => {
				if (hasErrorCode(error, "ENOENT")) return false;
				throw error;
			});
			if (targetArtifactExists) {
				// identity 已证明 absolute 与 target artifact 指向同一 inode，pre/post fsync 各确认一次绑定即可。
				await assertSameFileIdentity(absolute, targetArtifact, path);
				await fsyncFile(targetArtifact);
				await assertSameFileIdentity(absolute, targetArtifact, path);
			} else {
				if (mutationStates?.get(path) !== "CLEANED") {
					throw new Error(`durable finalization target ownership 缺失：${path}`);
				}
				await fsyncFile(absolute);
			}
			// 落盘后必须从磁盘读回比对：pack bytes 只证明 pack 自身一致，不能证明工作区文件已正确写入。
			if (await fingerprintFile(absolute, path, options.exactFileModes) !== leaf.fingerprint) {
				throw new Error(`durable finalization 后文件 fingerprint 冲突：${path}`);
			}
			return;
		}
		if (await fingerprintSymlink(absolute, path) !== leaf.fingerprint) {
			throw new Error(`durable finalization symlink fingerprint 冲突：${path}`);
		}
		if (await fingerprintSymlink(absolute, path) !== leaf.fingerprint) {
			throw new Error(`durable finalization 后 symlink fingerprint 冲突：${path}`);
		}
	});
	await mapConcurrent([...directories], FINALIZE_CONCURRENCY, fsyncDirectory);
}

export async function removeDurablePack(journal: MutationJournal): Promise<void> {
	await rm(durablePackPath(journal), { force: true });
	await fsyncDirectory(dirname(journal.storagePath));
}

async function assertSameFileIdentity(original: string, artifact: string, logicalPath: string): Promise<void> {
	const [originalMetadata, artifactMetadata] = await Promise.all([lstat(original), lstat(artifact)]);
	if (
		!originalMetadata.isFile() ||
		!artifactMetadata.isFile() ||
		originalMetadata.dev !== artifactMetadata.dev ||
		originalMetadata.ino !== artifactMetadata.ino
	) {
		throw new Error(`durable finalization target ownership 冲突：${logicalPath}`);
	}
}

function canonicalEntries(
	entries: readonly DurablePackEntryInput[],
	payloadChecksums?: Map<DurableLeafInput, string>,
	payloadOwnership: "copy" | "transfer" = "copy",
): DurablePackEntryInput[] {
	const sorted = [...entries].sort((left, right) => left.path.localeCompare(right.path));
	let previous: string | undefined;
	return sorted.map((entry) => {
		if (entry.path.length === 0 || entry.path.startsWith("/") || entry.path.split("/").some((part) => part === "" || part === "." || part === "..")) {
			throw new Error("durable pack path 无效");
		}
		if (entry.path === previous) throw new Error("durable pack path 重复");
		previous = entry.path;
		assertArtifact(entry.path, entry.sourceArtifact, "source");
		if (entry.targetArtifact !== null) assertArtifact(entry.path, entry.targetArtifact, "target");
		assertDigest(entry.sourceFingerprint, "sourceFingerprint");
		if (entry.targetFingerprint !== null) assertDigest(entry.targetFingerprint, "targetFingerprint");
		// 默认在校验及任何回调、await 之前复制 payload；调用方之后改写输入不影响 pack。
		// "transfer" 只用于内部刚读出的独占 buffer，避免再复制一份完整 payload。
		const variants = entry.variants.map((variant): DurableLeafInput => variant.kind === "file" && payloadOwnership === "copy"
			? { ...variant, bytes: new Uint8Array(variant.bytes) }
			: { ...variant }).sort((left, right) => left.fingerprint.localeCompare(right.fingerprint));
		const fingerprints = new Set<string>();
		for (const variant of variants) {
			assertDigest(variant.fingerprint, "fingerprint");
			if (fingerprints.has(variant.fingerprint)) throw new Error("durable pack variant fingerprint 重复");
			fingerprints.add(variant.fingerprint);
			if (variant.kind === "file" && (variant.mode !== 0o644 && variant.mode !== 0o755)) {
				throw new Error("durable pack file mode 无效");
			}
			// 解析头时这里只核验结构；真正的内容与语义指纹在读完磁盘 payload 后核对。
			if (payloadChecksums === undefined) continue;
			let semanticFingerprint: string;
			if (variant.kind === "file") {
				const digest = checksum(variant.bytes);
				payloadChecksums.set(variant, digest);
				semanticFingerprint = fingerprintFileDigest(entry.path, digest, variant.mode);
			} else {
				semanticFingerprint = variant.kind === "absent" ? fingerprintAbsent(entry.path) : fingerprintSymlink(entry.path, variant.linkText);
			}
			if (semanticFingerprint !== variant.fingerprint) {
				throw new Error(`durable pack semantic fingerprint 不匹配：${entry.path}`);
			}
		}
		if (!fingerprints.has(entry.sourceFingerprint)) throw new Error("durable pack 缺少 source variant");
		if (entry.targetFingerprint !== null && !fingerprints.has(entry.targetFingerprint)) {
			throw new Error("durable pack 缺少 target variant");
		}
		return { ...entry, variants };
	});
}

function assertPackHeader(value: unknown): PackHeader {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("durable pack header 无效");
	const record = value as Record<string, unknown>;
	if (record.schemaVersion !== 1 || typeof record.opId !== "string" || typeof record.planDigest !== "string" || typeof record.checksum !== "string" || !Array.isArray(record.entries)) {
		throw new Error("durable pack header 字段无效");
	}
	assertDigest(record.planDigest, "planDigest");
	assertDigest(record.checksum, "checksum");
	const entries: PackedEntryHeader[] = record.entries.map((entry): PackedEntryHeader => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error("durable pack entry 无效");
		const item = entry as Record<string, unknown>;
		if (
			typeof item.path !== "string" ||
			typeof item.sourceArtifact !== "string" ||
			(item.targetArtifact !== null && typeof item.targetArtifact !== "string") ||
			typeof item.sourceFingerprint !== "string" ||
			(item.targetFingerprint !== null && typeof item.targetFingerprint !== "string") ||
			!Array.isArray(item.variants)
		) {
			throw new Error("durable pack entry 字段无效");
		}
		assertDigest(item.sourceFingerprint, "sourceFingerprint");
		if (item.targetFingerprint !== null) assertDigest(item.targetFingerprint, "targetFingerprint");
		const variants = item.variants.map((variant): PackedVariantHeader => {
			if (typeof variant !== "object" || variant === null || Array.isArray(variant)) throw new Error("durable pack variant 无效");
			const candidate = variant as Record<string, unknown>;
			if ((candidate.kind !== "absent" && candidate.kind !== "file" && candidate.kind !== "symlink") || typeof candidate.fingerprint !== "string") {
				throw new Error("durable pack variant 字段无效");
			}
			assertDigest(candidate.fingerprint, "fingerprint");
			if (candidate.kind === "file") {
				if ((candidate.mode !== 0o644 && candidate.mode !== 0o755) || !Number.isSafeInteger(candidate.offset) || !Number.isSafeInteger(candidate.length) || typeof candidate.dataChecksum !== "string") {
					throw new Error("durable pack file variant 无效");
				}
				assertDigest(candidate.dataChecksum, "dataChecksum");
				return { kind: "file", fingerprint: candidate.fingerprint, mode: candidate.mode, offset: candidate.offset as number, length: candidate.length as number, dataChecksum: candidate.dataChecksum };
			}
			if (candidate.kind === "symlink") {
				if (typeof candidate.linkText !== "string") throw new Error("durable pack symlink variant 无效");
				return { kind: "symlink", fingerprint: candidate.fingerprint, linkText: candidate.linkText };
			}
			return { kind: "absent", fingerprint: candidate.fingerprint };
		});
		return {
			path: item.path,
			sourceArtifact: item.sourceArtifact,
			targetArtifact: item.targetArtifact as string | null,
			sourceFingerprint: item.sourceFingerprint,
			targetFingerprint: item.targetFingerprint as string | null,
			variants,
		};
	});
	const payload: PackHeaderPayload = { schemaVersion: 1, opId: record.opId, planDigest: record.planDigest, entries };
	if (checksum(canonicalJson(payload)) !== record.checksum) throw new Error("durable pack header checksum 不匹配");
	canonicalEntries(entries.map((entry) => ({
		path: entry.path,
		sourceArtifact: entry.sourceArtifact,
		targetArtifact: entry.targetArtifact,
		sourceFingerprint: entry.sourceFingerprint,
		targetFingerprint: entry.targetFingerprint,
		variants: entry.variants.map((variant): DurableLeafInput => {
			if (variant.kind === "file") return { kind: "file", fingerprint: variant.fingerprint, mode: variant.mode!, bytes: new Uint8Array() };
			if (variant.kind === "symlink") return { kind: "symlink", fingerprint: variant.fingerprint, linkText: variant.linkText! };
			return { kind: "absent", fingerprint: variant.fingerprint };
		}),
	})));
	return { ...payload, checksum: record.checksum };
}

function durablePackFromOwnedEntries(
	opId: string,
	planDigest: string,
	storagePath: string,
	packChecksum: string,
	entries: readonly DurablePackEntryInput[],
): DurablePack {
	return new DurablePack(
		opId,
		planDigest,
		storagePath,
		packChecksum,
		new Map(entries.map((entry) => [
			entry.path,
			{
				sourceArtifact: entry.sourceArtifact,
				targetArtifact: entry.targetArtifact,
				sourceFingerprint: entry.sourceFingerprint,
				targetFingerprint: entry.targetFingerprint,
				variants: new Map(entry.variants.map((variant) => [variant.fingerprint, variant])),
			},
		])),
	);
}

async function writeAll(
	handle: FileHandle,
	buffers: readonly Uint8Array[],
	digest?: ReturnType<typeof createHash>,
): Promise<number> {
	let calls = 0;
	let batch: Uint8Array[] = [];
	let batchBytes = 0;
	const flush = async (): Promise<void> => {
		let remaining = batch;
		let remainingBytes = batchBytes;
		while (remaining.length > 0) {
			checkOperation();
			calls += 1;
			const { bytesWritten } = await handle.writev(remaining);
			if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > remainingBytes) {
				throw new Error("durable pack 写入未推进或返回无效长度");
			}
			remainingBytes -= bytesWritten;
			// 短写可能停在任意 buffer 内，也可能跨过多个 buffer。
			// digest 只累积实际写出的字节，顺序与文件内容一致。
			let consumed = bytesWritten;
			let index = 0;
			while (index < remaining.length && consumed >= remaining[index]!.byteLength) {
				digest?.update(remaining[index]!);
				consumed -= remaining[index]!.byteLength;
				index += 1;
			}
			if (consumed > 0) digest?.update(remaining[index]!.subarray(0, consumed));
			remaining = remaining.slice(index);
			if (consumed > 0) remaining[0] = remaining[0]!.subarray(consumed);
		}
		batch = [];
		batchBytes = 0;
	};
	for (const bytes of buffers) {
		let offset = 0;
		while (offset < bytes.byteLength) {
			const length = Math.min(bytes.byteLength - offset, WRITE_BATCH_MAX_BYTES - batchBytes);
			batch.push(bytes.subarray(offset, offset + length));
			batchBytes += length;
			offset += length;
			if (batchBytes === WRITE_BATCH_MAX_BYTES || batch.length === WRITE_BATCH_MAX_BUFFERS) {
				await flush();
			}
		}
	}
	await flush();
	return calls;
}

function assertArtifact(path: string, artifact: string, role: "source" | "target"): void {
	const pathParts = path.split("/");
	const artifactParts = artifact.split("/");
	if (
		pathParts.slice(0, -1).join("/") !== artifactParts.slice(0, -1).join("/") ||
		!new RegExp(`^\\.pi-undo-q2-[0-9a-f]{32}-${role}$`).test(artifactParts.at(-1)!)
	) {
		throw new Error(`durable pack ${role} artifact 无效`);
	}
}

function assertDigest(value: string, name: string): void {
	if (!/^[0-9a-f]{64}$/.test(value)) throw new Error(`durable pack ${name} 无效`);
}

async function mapConcurrent<T>(
	values: readonly T[],
	concurrency: number,
	worker: (value: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	let firstFailure: unknown;
	const runners = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
		while (firstFailure === undefined) {
			const index = next;
			next += 1;
			if (index >= values.length) return;
			try {
				await worker(values[index]!);
			} catch (error) {
				firstFailure = error;
			}
		}
	});
	await Promise.all(runners);
	if (firstFailure !== undefined) throw firstFailure;
}

function hasErrorCode(error: unknown, code: string): error is NodeJS.ErrnoException {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
