import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { renamePrivate as rename, unlinkPrivate as unlink } from "./platform-fs.ts";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";

import { fsyncDirectory, stageJsonReplacement, writeContentAddressed } from "./atomic-fs.ts";
import { canonicalJson, checksum, parseInspectionProof } from "./encoding.ts";
import { decodeFileVersions, FILE_VERSIONS } from "./file-history-index.ts";
import { decodeOperations, FILE_OPERATIONS, OPERATIONS } from "./operation-history.ts";
import type { ManifestId, SnapshotManifest } from "./model.ts";
import { checkOperation, reportOperationProgress } from "./operation-context.ts";
import { checkDirectory, regularFile, recheckFile } from "./storage-maintenance.ts";

const zip = promisify(gzip), unzip = promisify(gunzip);
export const PROOF_DIRECTORY = "ignored-v1";
export const MIN_PROOF_BYTES = 8 * 1024;
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
const FORMAT = "pi-undo:compact-v1";

const SLIM = "pi-undo:slim-v1";

export function slimLink(manifest: SnapshotManifest) {
	const link = { format: SLIM, source: manifest.slimSourceId, target: manifest.manifestId };
	return { ...link, checksum: checksum(canonicalJson(link)) };
}

/** 旧 ID 只允许解析到同库、与原 ID 双向绑定的内容寻址清单。不接受文件路径或链式跳转。 */
export function slimTarget(value: unknown, source: ManifestId): ManifestId | undefined {
	const link = value as ReturnType<typeof slimLink> | null;
	if (link?.format !== SLIM) return;
	if (link.source !== source || typeof link.target !== "string" || !/^[0-9a-f]{64}$/.test(link.target) ||
		link.target === source || link.checksum !== checksum(canonicalJson({ format: SLIM, source, target: link.target }))) {
		throw new Error("精简清单引用损坏");
	}
	return link.target;
}

interface ProofReference { gzip: string; bytes: number }
export interface ProofStamp { id: string; digest: string }

/** 仅改变磁盘表示。逻辑清单仍含全部路径，沿用原 manifestId、ignoreClosure 和校验流程。 */
async function proofDirectory(directory: string, create: boolean) {
	const base = await realpath(dirname(dirname(directory)));
	const store = join(base, "stores", basename(directory));
	await checkDirectory(store);
	const path = join(store, PROOF_DIRECTORY);
	if (create) {
		await mkdir(path, { mode: 0o700 }).catch((e) => { if (e.code !== "EEXIST") throw e; });
		await fsyncDirectory(store);
	}
	return path;
}

async function readProof(dir: string, id: string) {
	const path = join(dir, id + ".gz");
	const stat = await regularFile(path);
	if (stat.size > BigInt(MAX_EXPANDED_BYTES + 1024 * 1024)) throw new Error("忽略路径对象过大");
	return readFile(path);
}

async function expand(packed: Buffer, ref: ProofReference) {
	const raw = await unzip(packed, { maxOutputLength: ref.bytes });
	if (raw.length !== ref.bytes || checksum(raw) !== ref.gzip) throw new Error("忽略路径对象摘要不匹配");
	return raw;
}

/** 只读热缓存也要核对磁盘上的依赖，不能用内存清单掩盖共享对象的丢失或损坏。 */
export async function verifyProofStamps(directory: string, stamps: readonly ProofStamp[]) {
	const dir = await proofDirectory(directory, false);
	await checkDirectory(dir);
	for (const stamp of stamps) {
		checkOperation();
		if (checksum(await readProof(dir, stamp.id)) !== stamp.digest) throw new Error("忽略路径对象已变化");
	}
}

/** 只在一个库的精简扫描期间持有。每次重新读取并核对压缩字节，限制常驻的展开量。 */
export class InspectionProofCache {
	private readonly proofs = new Map<string, readonly string[]>();
	private bytes = 0;

	async read(packed: Buffer, ref: ProofReference, digest: string) {
		const key = ref.gzip + ":" + ref.bytes + ":" + digest;
		const found = this.proofs.get(key);
		if (found) return found;
		const raw = await expand(packed, ref);
		const limit = 16 * 1024 * 1024;
		if (raw.length > limit) return JSON.parse(raw.toString("utf8"));
		const parsed = parseInspectionProof(raw);
		if (this.bytes + raw.length > limit) {
			this.proofs.clear();
			this.bytes = 0;
		}
		this.proofs.set(key, parsed);
		this.bytes += raw.length;
		return parsed;
	}
}

export async function decodeManifest(directory: string, bytes: Buffer, cache?: InspectionProofCache) {
	const value = JSON.parse(bytes.toString("utf8"));
	if (value?.format === OPERATIONS || value?.format === FILE_OPERATIONS) return decodeOperations(value);
	if (value?.format === FILE_VERSIONS) return decodeFileVersions(value);
	if (value?.format !== FORMAT) return { value, stamps: undefined };
	const manifest = value.manifest;
	if (!Array.isArray(manifest?.roots)) throw new Error("压缩清单无效");
	const dir = await proofDirectory(directory, false);
	await checkDirectory(dir);
	const stamps: ProofStamp[] = [];
	let remaining = MAX_EXPANDED_BYTES;
	for (const root of manifest.roots) {
		const ref = root.ignoredPresentPaths;
		if (Array.isArray(ref)) continue;
		checkOperation();
		if (typeof ref?.gzip !== "string" || !/^[a-f0-9]{64}$/.test(ref.gzip) ||
			!Number.isSafeInteger(ref.bytes) || ref.bytes < MIN_PROOF_BYTES || ref.bytes > remaining) {
			throw new Error("忽略路径引用无效");
		}
		remaining -= ref.bytes;
		const packed = await readProof(dir, ref.gzip);
		const digest = checksum(packed);
		root.ignoredPresentPaths = cache ? await cache.read(packed, ref, digest) : JSON.parse((await expand(packed, ref)).toString("utf8"));
		stamps.push({ id: ref.gzip, digest });
	}
	if (!stamps.length) throw new Error("压缩清单缺少路径引用");
	return { value: manifest, stamps };
}

/** 预演只累加首次出现且尚未发布的压缩对象。摘要针对原始路径列表，不绑定 zlib 版本。 */
export async function encodeManifest(directory: string, manifest: SnapshotManifest, preview?: Set<string>) {
	let dir: string | undefined, additionalBytes = 0, remaining = MAX_EXPANDED_BYTES;
	const roots = [], stamps: ProofStamp[] = [];
	for (const root of manifest.roots) {
		const paths = root.ignoredPresentPaths;
		const raw = paths.length ? Buffer.from(JSON.stringify(paths)) : undefined;
		if (!raw || raw.length < MIN_PROOF_BYTES || raw.length > remaining) { roots.push(root); continue; }
		checkOperation();
		remaining -= raw.length;
		const ref = { gzip: checksum(raw), bytes: raw.length };
		roots.push({ ...root, ignoredPresentPaths: ref });
		if (!dir) {
			dir = await proofDirectory(directory, !preview);
			const exists = await lstat(dir).catch((e) => { if (e.code !== "ENOENT") throw e; });
			if (exists) await checkDirectory(dir);
		}
		const file = join(dir, ref.gzip + ".gz");
		if (preview?.has(file)) continue;
		let packed = await readProof(dir, ref.gzip).catch((e) => { if (e.code !== "ENOENT") throw e; });
		if (packed) {
			await expand(packed, ref);
		} else {
			packed = await zip(raw, { level: 1 });
			additionalBytes += packed.length;
			checkOperation();
			if (!preview) await writeContentAddressed(file, packed, 0o600, { deferDirectorySync: true });
		}
		preview?.add(file);
		stamps.push({ id: ref.gzip, digest: checksum(packed) });
	}
	if (dir && !preview) await fsyncDirectory(dir);
	const value = dir ? { format: FORMAT, manifest: { ...manifest, roots } } : manifest;
	return { bytes: Buffer.from(canonicalJson(value)), stamps: dir ? stamps : undefined, additionalBytes };
}

/** 按清单原子迁移；只替换已逐项核对逻辑内容且依赖已刷盘的文件。中断后可从剩余旧清单继续。 */
export async function compactManifest(path: string,
	validate: ((value: unknown) => SnapshotManifest | undefined) | { readonly verifiedDigest: string }, preview?: Set<string>) {
	const stat = await regularFile(path);
	const verified = typeof validate !== "function";
	if (stat.nlink !== 1n || (!verified && stat.size < BigInt(MIN_PROOF_BYTES))) return;
	const directory = dirname(dirname(path));
	const original = await readFile(path);
	if (verified && checksum(original) !== validate.verifiedDigest) throw new Error("核验后清单已变化");
	const value = JSON.parse(original.toString("utf8"));
	if (value?.format === FORMAT || value?.format === SLIM || value?.format === FILE_VERSIONS ||
		value?.format === OPERATIONS || value?.format === FILE_OPERATIONS) return;
	const manifest = verified ? value as SnapshotManifest : validate(value);
	if (!manifest) return;
	const encoded = await encodeManifest(directory, manifest, preview);
	if (!encoded.stamps) return;
	if (!preview) {
		const roundtrip = await decodeManifest(directory, encoded.bytes);
		if (!isDeepStrictEqual(roundtrip.value, manifest)) throw new Error("迁移前后清单不一致");
		checkOperation();
		// 迁移中断留下的临时名字不能混入 manifests，否则重启后会被当成未完成的快照发布。
		const staging = join(directory, PROOF_DIRECTORY);
		const tmp = await stageJsonReplacement(join(staging, basename(path)), JSON.parse(encoded.bytes.toString("utf8")), 0o600);
		try {
			await recheckFile(path, stat);
			checkOperation();
			await rename(tmp, path);
		} catch (e) {
			await unlink(tmp).catch(() => {});
			throw e;
		}
		await fsyncDirectory(dirname(path));
		await fsyncDirectory(staging);
	}
	return original.length - encoded.bytes.length - encoded.additionalBytes;
}

/** 整库核验后只保留旧清单的摘要。重新读到的字节完全相同时，才复用锁内的逻辑校验结果。 */
export async function compactVerifiedManifests(originals: ReadonlyMap<string, string>, execute: boolean) {
	const preview = execute ? undefined : new Set<string>();
	let count = 0, saved = 0, index = 0;
	for (const [path, digest] of originals) {
		checkOperation();
		reportOperationProgress((execute ? "压缩清单 " : "预估清单 ") + (++index) + "/" + originals.size);
		await checkDirectory(dirname(path));
		const delta = await compactManifest(path, { verifiedDigest: digest }, preview);
		if (delta !== undefined) { count++; saved += delta; }
	}
	return { count, saved };
}
