import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { fsyncDirectory, writeContentAddressed } from "./atomic-fs.ts";
import { assertManifest, canonicalJson, checksum, coversPaths, ignoredPresentClosure, sameWorkspaceSnapshot, topologyFingerprint } from "./encoding.ts";
import type { HomeWorkspace } from "./external-directory.ts";
import { fileOwner, localFileTrees } from "./file-history-index.ts";
import { COMPRESS_MIN, decodeBlob } from "./file-compression.ts";
import { fileChunks, LARGE_BLOB, openFileBlob, publishFileStream, publishFrozenBlob, streamDigest } from "./file-stream.ts";
import { FileScope, FilesystemDiscovery, MAX_FILE_BYTES, captureWorkspaceLeaves, safeFilePath } from "./filesystem-workspace.ts";
import { FILES_IGNORE_POLICY, type ManifestId, type RestorePath, type RootTopologyIdentity, type SnapshotManifest, type SnapshotRoot } from "./model.ts";
import { IDLE_MIN_BYTES } from "./native-object-dedup.ts";
import { NativeSmallObjectPublisher } from "./native-small-objects.ts";
import { allCompleted, checkOperation, currentOperationContext, rethrowOperationFailure, withCaptureRetry, type OperationContext } from "./operation-context.ts";
import { replay, type Image } from "./operation-delta.ts";
import { encodeOperations, MAX_DEPTH, needsReplay, type Operations } from "./operation-history.ts";
import { assertNoSymlinkEscape, sortedPathIsCovered, sortedPathOverlaps } from "./path-safety.ts";
import { filePermissions } from "./platform-fs.ts";
import { ignoredWorkspacePaths, workspacePath } from "./restore-plan.ts";
import type { RootTopology } from "./root-discovery.ts";
import { directoryNames, type StorageSweep } from "./storage-maintenance.ts";
import {
	captureCoverage, captureExclusions, inactiveRootClosure, isWithin, mapConcurrentOrdered, snapshotRoot, SnapshotStore, SnapshotStoreError,
	type CaptureOptions, type SnapshotBlobRequest, type SnapshotImage, type SnapshotMutationPath, type VisibleLeafOptions,
} from "./snapshot-store.ts";

type FileLeaf = Omit<RestorePath, "rootHash" | "kind" | "blobId"> & { kind: "file" | "symlink"; blobId: string };
interface BlobTree {
	readonly directory: string;
	readonly manifest: SnapshotManifest;
	readonly read: (leaf: FileLeaf) => Promise<Buffer>;
	readonly roots: ReadonlyMap<string, SnapshotRoot>;
	readonly byPath: ReadonlyMap<string, FileLeaf>;
	readonly byId: ReadonlyMap<string, FileLeaf>;
}
const DIGEST = /^[a-f0-9]{64}$/;
const FILE_IO = 4;
// 每次最多暂存一批独有内容；大文件直接落盘，满批后等它退出再继续收集。
const BUFFERED_BLOB_BYTES = 4 * 1024 * 1024;
const BUFFERED_BLOB_COUNT = 128;
const BUFFERED_PUBLISH_IO = 16;
const GROUP_SYNC_MIN_OBJECTS = 32;
const SMALL_OBJECT_READ_IO = 16;
const SMALL_OBJECT_READ_BYTES = 64 * 1024;

function fail(message: string): never { throw new SnapshotStoreError("object_missing", message); }

/** 仅提高小对象批次的并发；混有大文件时保留原上限，不扩大大块 Buffer 的在途预算。 */
function objectReadConcurrency(sizes: ReadonlyMap<string, number>): number {
	if (sizes.size < SMALL_OBJECT_READ_IO) return FILE_IO;
	for (const size of sizes.values()) if (size > SMALL_OBJECT_READ_BYTES) return FILE_IO;
	return SMALL_OBJECT_READ_IO;
}

function uniqueBlobs(leaves: readonly FileLeaf[], scope?: FileScope): Map<string, number> {
	const sizes = new Map<string, number>();
	for (const leaf of leaves) {
		if (scope && !scope.includes(leaf.relativePath)) continue;
		if (sizes.has(leaf.blobId) && sizes.get(leaf.blobId) !== leaf.size) fail("重复对象大小不一致");
		sizes.set(leaf.blobId, leaf.size);
	}
	return sizes;
}

function fileImages(leaves: readonly FileLeaf[]) {
	const images = new Map<string, Image>();
	for (const { relativePath, kind, blobId, mode, size } of leaves) {
		if (kind !== "file") return;
		images.set(relativePath, { objectId: blobId, mode, size });
	}
	return images;
}

function validateFileRoots(manifest: SnapshotManifest) {
	const outer = manifest.roots.find(r => r.relativeRoot === ".");
	const multi = outer?.sourceIdentity.startsWith("files-git-v2:");
	if (outer?.state !== "active" || (!multi && (manifest.roots.length !== 1 ||
		(outer.sourceIdentity !== `files-v1:${manifest.workspaceIdentity}` && outer.sourceIdentity !== `files-git-v1:${manifest.workspaceIdentity}`))) ||
		manifest.roots.some(root => root.ignorePolicy !== FILES_IGNORE_POLICY || root.coverage !== manifest.coverage ||
			(multi && !/^files-git-v2:[a-f0-9]{64}$/.test(root.sourceIdentity)) ||
			(root.relativeRoot === "." && root.gitlinkOid !== undefined) ||
			(root.state === "active" ? !root.treeId || !DIGEST.test(root.treeId) || root.objectClosure !== root.treeId :
				root.state !== "uninitialized" || root.objectClosure !== inactiveRootClosure(root)))) {
		throw new SnapshotStoreError("manifest_invalid", "清单不是受支持的文件快照");
	}
}

type TreeTopology = Pick<RootTopology, "workspaceIdentity" | "fingerprint"> & { roots: readonly RootTopologyIdentity[] };

/** 树内只存根相对路径；相同内容和空树可以跨根复用。 */
function fileTrees(topology: TreeTopology, coverage: string, leaves: FileLeaf[], ignored?: ReadonlyMap<string, readonly string[]>) {
	const byRoot = localFileTrees(topology.roots, leaves), trees = new Map<string, Buffer>();
	const roots = topology.roots.map(root => {
		const entries = byRoot.get(root.relativeRoot)!;
		const proof = { coverage, ignorePolicy: FILES_IGNORE_POLICY, ignoredPresentPaths: ignored?.get(root.relativeRoot) ?? [] };
		let treeId = null;
		if (root.state === "active") {
			const tree = Buffer.from(canonicalJson(entries));
			if (tree.length > MAX_FILE_BYTES) fail("文件树超过读取上限");
			treeId = checksum(tree);
			trees.set(treeId, tree);
		} else if (entries.length) fail("不能向未初始化的根写入文件");
		return snapshotRoot(root, { ...proof, ignoreClosure: ignoredPresentClosure(proof), treeId,
			objectClosure: treeId ?? inactiveRootClosure(root) });
	});
	const persist = async (directory: string) => {
		const dir = join(directory, "trees");
		await mapConcurrentOrdered([...trees], FILE_IO, ([id, tree]) => publishObject(dir, id, tree));
		await fsyncDirectory(dir);
	};
	return { roots, coverage, persist };
}

function validateLeaves(value: unknown, cwd: string): FileLeaf[] {
	if (!Array.isArray(value)) fail("文件树不是数组");
	let previous = "";
	const paths = new Set<string>();
	for (const entry of value) {
		if (entry === null || typeof entry !== "object" || typeof entry.relativePath !== "string" ||
			safeFilePath(cwd, entry.relativePath) <= previous || typeof entry.blobId !== "string" || !DIGEST.test(entry.blobId) ||
			!Number.isSafeInteger(entry.size) || entry.size < 0) fail("文件树叶子无效");
		if (entry.kind === "symlink") {
			if (entry.mode !== 0o120000 || typeof entry.linkText !== "string" || !entry.linkText || entry.linkText.includes("\0") ||
				Buffer.byteLength(entry.linkText) !== entry.size || checksum(entry.linkText) !== entry.blobId) fail("符号链接对象无效");
		} else if (entry.kind !== "file" || !Number.isInteger(entry.mode) || entry.mode < 0o100000 ||
			entry.mode > 0o100777 || entry.linkText !== undefined) fail("普通文件对象无效");
		previous = entry.relativePath;
		for (let i = previous.indexOf("/"); i >= 0; i = previous.indexOf("/", i + 1)) {
			if (paths.has(previous.slice(0, i))) fail("文件树有叶子前缀冲突");
		}
		paths.add(previous);
	}
	return value;
}

async function readObject(path: string, digest: string, size?: number): Promise<Buffer> {
	checkOperation();
	const stat = await lstat(path);
	if (!stat.isFile() || stat.size > MAX_FILE_BYTES || (size !== undefined && (stat.size > size || size > MAX_FILE_BYTES))) fail("对象类型或大小不匹配");
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const opened = await handle.stat();
		if (!opened.isFile() || opened.size !== stat.size || opened.dev !== stat.dev || opened.ino !== stat.ino) fail("对象打开期间发生变化");
		if (size !== undefined && stat.size < size) {
			const bytes = Buffer.allocUnsafe(size);
			let offset = 0;
			try {
				for await (const chunk of decodeBlob(handle, stat.size, size)) { bytes.set(chunk, offset); offset += chunk.length; }
			} catch (error) { rethrowOperationFailure(error); fail("文件快照对象摘要不匹配或压缩格式无效"); }
			if (offset !== size || checksum(bytes) !== digest) fail("文件快照对象摘要不匹配");
			return bytes;
		}
		const bytes = await handle.readFile();
		if (bytes.length !== stat.size || checksum(bytes) !== digest) fail("文件快照对象摘要不匹配");
		return bytes;
	} finally { await handle.close(); }
}

async function verifyObject(blobs: string, blobId: string, size: number) {
	if (size < LARGE_BLOB) await readObject(join(blobs, blobId), blobId, size);
	else await (await openFileBlob(blobs, blobId, size)).close();
}

/** 调用方一次同步同目录中的所有名字；函数返回前，新 inode 自身已独立刷盘。 */
async function publishObject(directory: string, id: string, bytes: Buffer): Promise<void> {
	const path = join(directory, id);
	const blob = basename(directory) === "blobs";
	try {
		await readObject(path, id, blob ? bytes.length : undefined);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (blob && bytes.length >= COMPRESS_MIN) await publishFileStream(directory, [bytes], bytes.length, id);
		else await writeContentAddressed(path, bytes, 0o600, { deferDirectorySync: true });
	}
}

/** 文件对象库只复用清单、pin/GC 和批量读取入口；工作区和对象的所有读写均走文件 API。 */
export class FilesystemSnapshotStore extends SnapshotStore {
	protected override readonly usesGitObjects = false;
	override readonly exactFileModes = process.platform !== "win32";
	private readonly smallObjects = new NativeSmallObjectPublisher();
	private readonly pendingBlobTrees = new Map<OperationContext | undefined, Map<ManifestId, Promise<BlobTree>>>();

	constructor(private readonly privateRoot: string, private readonly workspace: FilesystemDiscovery, sessionsRoot?: string,
		ignoredPaths?: readonly string[], home?: HomeWorkspace) {
		super({ storeRoot: join(privateRoot, "files-v1"), sessionsRoot, ignoredPaths, home });
	}

	protected override createObservationStore(directory: string): FilesystemSnapshotStore {
		return new FilesystemSnapshotStore(directory, this.workspace, undefined, this.ignoredPaths, this.home);
	}

	private async fileObservation(id: ManifestId) {
		const store = await this.observationFor(id);
		if (store && !(store instanceof FilesystemSnapshotStore)) fail("临时库不是文件快照后端");
		return store;
	}

	private ignoredDirectorySet(cwd: string): ReadonlySet<string> {
		return new Set(this.ignoredExclusions(cwd));
	}

	protected override validateStoredManifest(value: unknown): SnapshotManifest {
		const manifest = super.validateStoredManifest(value);
		validateFileRoots(manifest);
		return manifest;
	}

	private async directory(topology: RootTopology | SnapshotManifest, create: boolean): Promise<string> {
		const base = await realpath(this.privateRoot);
		const local = relative(resolve(this.privateRoot), this.storeDirectory(topology)).split(sep).join("/");
		if (isWithin(topology.workspaceIdentity, base) && !this.home?.coversStore(topology.workspaceIdentity, base, this.ignoredPaths)) {
			throw new SnapshotStoreError("capture_failed", "私有 store 不能位于 workspace 内", { retryable: false });
		}
		const directory = join(base, local);
		// 私有目录的子项不可被重定向到工作区；只允许 sessionDir 自身使用规范路径别名。
		const names = ["blobs", "trees", "manifests", "pins"];
		await allCompleted(names.map((name) => assertNoSymlinkEscape(base, `${local}/${name}/object`)));
		if (create) {
			const created = await allCompleted(names.map((name) => mkdir(join(directory, name), { recursive: true, mode: 0o700 })));
			if (created.some((path) => path !== undefined)) {
				for (let path = directory; path !== base; path = dirname(path)) await fsyncDirectory(dirname(path));
				await fsyncDirectory(directory);
			}
		}
		return directory;
	}

	private async publishBuffered(directory: string, buffered: ReadonlyMap<string, Buffer>): Promise<void> {
		let pending = [...buffered];
		if (pending.length >= GROUP_SYNC_MIN_OBJECTS && await this.smallObjects.available(directory)) {
			// 热批次仍逐个读回核对，不把缓存命中猜成耐久证明；只为足够多的新对象启动助手。
			const missing = await mapConcurrentOrdered(pending, FILE_IO, async ([id, bytes]) => {
				try { await readObject(join(directory, id), id, bytes.length); return false; }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return true; }
			});
			pending = pending.filter((_, i) => missing[i]);
			// 原生助手按暂存正文核对摘要，只把保留原格式的对象交给它。
			const raw = pending.filter(([, bytes]) => bytes.length < COMPRESS_MIN);
			if (raw.length >= GROUP_SYNC_MIN_OBJECTS && await this.smallObjects.publish(directory, raw)) {
				pending = pending.filter(([, bytes]) => bytes.length >= COMPRESS_MIN);
			}
		}
		await mapConcurrentOrdered(pending, BUFFERED_PUBLISH_IO, ([id, bytes]) => publishObject(directory, id, bytes));
	}

	private blobWriter(directory: string | Promise<string>) {
		const buffered = new Map<string, Buffer>(), published = new Map<string, Promise<void>>();
		let size = 0, draining: Promise<void> | undefined;
		let canRotate: boolean | undefined, capability: Promise<boolean> | undefined;
		const flush = () => {
			if (draining || !buffered.size) return draining ?? Promise.resolve();
			const batch = new Map(buffered);
			// 只有整批成功才能释放原字节；放行后的重试不能跳过先前未落盘的对象。
			draining = Promise.resolve(directory).then((dir) => this.publishBuffered(dir, batch)).then(() => {
				buffered.clear(); size = 0;
			}).finally(() => { draining = undefined; });
			for (const id of batch.keys()) published.set(id, draining);
			return draining;
		};
		const add = async (id: string, bytes: Buffer): Promise<void> => {
			for (;;) {
				if (buffered.has(id)) return;
				const previous = published.get(id);
				if (previous) return previous;
				if (draining) { await draining; continue; }
				if (buffered.size < BUFFERED_BLOB_COUNT && size + bytes.length <= BUFFERED_BLOB_BYTES) {
					buffered.set(id, bytes); size += bytes.length; return;
				}
				if (bytes.length <= BUFFERED_BLOB_BYTES && buffered.size >= GROUP_SYNC_MIN_OBJECTS && canRotate !== false) {
					// 无助手时保留旧的放行时机：现场阶段只写溢出的对象，不提前逐个刷整批 128 个。
					if (canRotate === undefined) {
						canRotate = await (capability ??= Promise.resolve(directory).then((dir) => this.smallObjects.available(dir)));
						continue;
					}
					await flush(); continue;
				}
				const ready = Promise.resolve(directory).then((dir) => publishObject(dir, id, bytes));
				published.set(id, ready); return ready;
			}
		};
		return { add, flush };
	}

	private async checkTopology(topology: RootTopology, options: CaptureOptions): Promise<void> {
		if (topology.fingerprint !== topologyFingerprint(topology.workspaceIdentity, topology.roots) ||
			!await this.workspace.validateTopology(topology, !!options.topologyAlreadyValidated)) {
			throw new SnapshotStoreError("capture_failed", "文件快照工作区身份不匹配", { retryable: false });
		}
	}

	override capture(topology: RootTopology, scope?: readonly string[], options: CaptureOptions = {}): Promise<SnapshotManifest> {
		return this.captureFiles(topology, scope, options);
	}

	override captureBaseline(topology: RootTopology, baseline: SnapshotManifest, scope?: readonly string[],
		options: CaptureOptions = {}): Promise<SnapshotManifest> {
		return this.captureFiles(topology, scope, options, baseline);
	}

	private async captureFiles(topology: RootTopology, scope: readonly string[] | undefined, options: CaptureOptions,
		baseline?: SnapshotManifest): Promise<SnapshotManifest> {
		this.home?.assertScope(scope);
		const cwd = topology.workspaceIdentity;
		await this.checkTopology(topology, options);
		const excluded = new Set(captureExclusions(cwd, options.excludePaths));
		const ignoredPaths = this.ignoredDirectorySet(cwd);
		return this.withCaptureStoreLock(cwd, async () => {
			// 冷会话创建私有目录和同步目录链时即可读现场；有界写入器只在真正落盘前等目录就绪。
			const blobsReady = this.directory(topology, true).then((dir) => join(dir, "blobs"));
			const writer = this.blobWriter(blobsReady);
			const [blobs, { scan, leaves }] = await allCompleted([blobsReady, (async () => {
				const scan = await this.workspace.scanTopology(topology, scope, excluded, true, ignoredPaths);
				const modeOf = (path: string, mode: bigint) => {
					if (this.exactFileModes && (mode & 0o7000n) !== 0n) {
						throw new SnapshotStoreError("capture_failed", `文件具有不受支持的特殊权限位：${path}`, { retryable: false });
					}
					return 0o100000 | filePermissions(Number(mode), this.exactFileModes);
				};
				const leaves = await captureWorkspaceLeaves<FileLeaf>(cwd, scan.visible, FILE_IO, async ({ path, symlink }, { bytes, stat }) => {
					const mode = symlink ? 0o120000 : modeOf(path, stat.mode), blobId = checksum(bytes);
					await writer.add(blobId, bytes);
					return { relativePath: path, kind: symlink ? "symlink" : "file", mode,
						size: bytes.length, blobId, ...(symlink ? { linkText: bytes.toString("utf8") } : {}) };
				}, async ({ path }, handle, stat) => {
					const mode = modeOf(path, stat.mode), size = Number(stat.size);
					const blobId = await publishFileStream(await blobsReady, fileChunks(handle, size), size);
					return { relativePath: path, kind: "file", mode, size, blobId };
				});
				return { scan, leaves };
			})()]);
			// 私有目录也可能迟到；在放行前的最后一步重新检查目录绑定及忽略规则。
			await scan.verify();
			const directory = dirname(blobs);
			checkOperation();
			leaves.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
			const coverage = captureCoverage(cwd, scope);
			const { roots, persist } = fileTrees(topology, coverage, leaves, scan.ignoredByRoot);
			// 扫描、绑定复核和全部现场读取都已结束。大文件已独立落盘，后续不再读取工作区。
			options.onWorkspaceObserved?.();
			const retry = options.onWorkspaceObserved ? options : undefined;
			const persistObjects = async () => {
				const persistBlobs = async () => {
					await writer.flush();
					// 包含读取循环内已发布的对象。上次可能止于 link，重试时即便对象全在也要确认目录耐久。
					if (leaves.length) await fsyncDirectory(blobs);
					for (const leaf of leaves) if (leaf.size >= IDLE_MIN_BYTES) {
						this.dedup.remember(join(basename(directory), "blobs"), leaf.blobId);
					}
				};
				await allCompleted([persistBlobs(), persist(directory)]);
			};
			if (baseline !== undefined && baseline.topologyFingerprint === topology.fingerprint &&
				sameWorkspaceSnapshot(baseline, { ...baseline, coverage, roots })) {
				const disk = await this.loadManifest(baseline.manifestId, { immutable: true });
				if (disk.topologyFingerprint === topology.fingerprint && sameWorkspaceSnapshot(disk, { ...disk, coverage, roots })) {
					await this.commitManifest(directory, retry, persistObjects);
					return disk;
				}
			}
			checkOperation();
			return this.publishManifest(topology, roots, coverage, persistObjects, true, options.recordScope ? scope : undefined, retry);
		});
	}

	/** 读取已冻结的临时树，绝不按轮末现场重建旧版本，也不把未观察的路径推断成删除。 */
	override async persistObservation(snapshot: SnapshotManifest, scope: string[],
		options: Parameters<SnapshotStore["persistObservation"]>[2] = {}) {
		const scratch = await this.fileObservation(snapshot.manifestId);
		if (!scratch) return snapshot;
		const paths = captureExclusions(snapshot.workspaceIdentity, scope);
		this.assertOutsideIgnoredPaths(paths);
		return withCaptureRetry(async () => {
			const { manifest, directory: from, leaves } = await scratch.tree(snapshot.manifestId);
			const topology = { ...manifest, fingerprint: manifest.topologyFingerprint };
			const ignored = [...ignoredWorkspacePaths(manifest)].sort();
			if (manifest.workspaceIdentity !== snapshot.workspaceIdentity || snapshot.topologyFingerprint !== manifest.topologyFingerprint ||
				(paths.length && !coversPaths(manifest, paths)) || paths.some(p => sortedPathOverlaps(ignored, p))) {
				throw new Error("发布路径超出文件临时快照的可见范围");
			}
			const selected = new Set(paths);
			const projected = leaves.filter(leaf => {
				if (selected.has(leaf.relativePath)) return true;
				if (sortedPathOverlaps(paths, leaf.relativePath)) throw new Error("发布路径与文件临时快照的目录边界冲突");
				return false;
			});
			const proof = fileTrees(topology, captureCoverage(manifest.workspaceIdentity, paths), projected);
			return this.withCaptureStoreLock(manifest.workspaceIdentity, async () => {
				const directory = await this.directory(manifest, true);
				const writer = this.blobWriter(join(directory, "blobs"));
				if (paths.length && options.reuse && !await this.isObservation(options.reuse)) {
					const prior = await this.loadManifest(options.reuse, { immutable: true }).catch(error => { rethrowOperationFailure(error); });
					if (prior?.scopePaths && (this.operations.get(prior)?.depth ?? 0) < MAX_DEPTH &&
						sameWorkspaceSnapshot(prior, { ...manifest, coverage: proof.coverage, roots: proof.roots })) {
						await this.assertComplete(prior.manifestId);
						await this.touchStore(directory);
						return prior;
					}
				}
				const log = options.base && paths.length ? await this.fileLog(options.base, manifest, proof, paths, projected, from) : undefined;
				const objects = uniqueBlobs(log ? projected.filter(e => !log.virtual.has(e.relativePath)) : projected);
				await mapConcurrentOrdered([...objects], objectReadConcurrency(objects), async ([blobId, size]) => {
					if (size < COMPRESS_MIN) return writer.add(blobId, await readObject(join(from, "blobs", blobId), blobId, size));
					await publishFrozenBlob(join(from, "blobs"), join(directory, "blobs"), blobId, size);
				});
				return this.publishLeaves(topology, proof, directory, projected, writer, paths, log);
			});
		}, { phase: "publish", stats: options.captureStats });
	}

	/** 只对相同范围的正式基线编码；临时观察即使字节相同也不能成为长期依赖。 */
	private async fileLog(before: SnapshotManifest, source: SnapshotManifest, target: ReturnType<typeof fileTrees>, paths: string[],
		leaves: FileLeaf[], from: string) {
		if (before.coverage !== target.coverage || before.topologyFingerprint !== source.topologyFingerprint ||
			!before.scopePaths || await this.isObservation(before.manifestId)) return;
		const { manifest: base, leaves: prior, directory } = await this.tree(before.manifestId);
		const left = fileImages(prior), right = fileImages(leaves), selected = new Set(paths);
		if (!left || !right || !base.scopePaths || base.coverage !== target.coverage || base.workspaceIdentity !== source.workspaceIdentity ||
			base.topologyFingerprint !== source.topologyFingerprint || prior.some(e => !selected.has(e.relativePath))) return;
		const content = { schemaVersion: source.schemaVersion, workspaceIdentity: source.workspaceIdentity,
			topologyFingerprint: source.topologyFingerprint, coverage: target.coverage, scopePaths: paths, roots: target.roots,
			createdAt: new Date(Math.max(Date.now(), Date.parse(source.createdAt) + 1)).toISOString() };
		const manifest = assertManifest({ ...content, manifestId: checksum(canonicalJson(content)) });
		const read = await this.fileReader(base, directory);
		const byPath = new Map(prior.map(e => [e.relativePath, e]));
		const log = await encodeOperations(base.manifestId, manifest, left, right, (path, image, after) =>
			after ? readObject(join(from, "blobs", image.objectId), image.objectId, image.size) : read(byPath.get(path)!),
			(this.operations.get(base)?.depth ?? 0) + 1, path => this.needsReplay(base, path));
		if (!log) return;
		const virtual = new Set(log.steps.filter(needsReplay).map(s => s.path));
		if (!virtual.size && !log.steps.some(s => s.kind === "rename" || s.kind === "move" || s.kind === "chmod")) return;
		// 多路径时操作元数据可能比省掉的正文还大；相同摘要只计一次，并扣掉仍需独立保存的对象。
		if (virtual.size) {
			const saved = uniqueBlobs(leaves);
			for (const leaf of leaves) if (!virtual.has(leaf.relativePath)) saved.delete(leaf.blobId);
			let bytes = Buffer.byteLength(canonicalJson(manifest));
			for (const size of saved.values()) bytes += size;
			if (log.bytes.length >= bytes) return;
		}
		return { manifest, bytes: log.bytes, virtual };
	}

	override async patchFileImages(topology: RootTopology, baseline: SnapshotManifest,
		images: ReadonlyMap<string, SnapshotImage>, mode?: "receipts"): Promise<SnapshotManifest> {
		if (images.size === 0) return baseline;
		if (this.ignoredPaths.length) this.assertOutsideIgnoredPaths([...images.keys()]);
		SnapshotStore.validateManifest(this, baseline);
		const scratch = await this.fileObservation(baseline.manifestId);
		if (scratch) return scratch.patchFileImages(topology, baseline, images, mode);
		if (!coversPaths(baseline, images.keys()) || baseline.workspaceIdentity !== topology.workspaceIdentity ||
			baseline.topologyFingerprint !== topology.fingerprint) throw new Error("写入凭据超出快照范围");
		return this.withCaptureStoreLock(topology.workspaceIdentity, async () => {
			const { manifest, directory, leaves } = await this.tree(baseline.manifestId);
			const paths = mode === "receipts" ? FilesystemSnapshotStore.receiptScope(baseline, images) : undefined;
			const result = new Map((paths ? [] : leaves).map((e) => [e.relativePath, e]));
			const blobs = join(directory, "blobs");
			const writer = this.blobWriter(blobs);
			// 合成快照没有操作基线，未被覆盖的虚拟文件也必须先写成独立对象。
			if (!paths && this.isOperation(manifest)) {
				const read = await this.fileReader(manifest, directory);
				for (const leaf of leaves) if (!images.has(leaf.relativePath) && this.needsReplay(manifest, leaf.relativePath)) {
					await writer.add(leaf.blobId, await read(leaf));
				}
			}
			for (const [path, image] of images) {
				safeFilePath(topology.workspaceIdentity, path);
				if (image === null) { result.delete(path); continue; }
				if ("blobId" in image) {
					if (!DIGEST.test(image.blobId)) fail("文件对象摘要无效");
					await verifyObject(blobs, image.blobId, image.size);
					result.set(path, { relativePath: path, kind: "file", mode: image.mode, size: image.size, blobId: image.blobId });
					continue;
				}
				const blobId = checksum(image.bytes);
				await writer.add(blobId, image.bytes);
				result.set(path, { relativePath: path, kind: "file", mode: image.mode, size: image.bytes.length, blobId });
			}
			const sorted = validateLeaves([...result.values()].sort((a, b) => a.relativePath < b.relativePath ? -1 : 1), topology.workspaceIdentity);
			const proof = fileTrees(topology, paths ? captureCoverage(topology.workspaceIdentity, paths) : manifest.coverage, sorted,
				paths ? undefined : new Map(manifest.roots.map(root => [root.relativeRoot, root.ignoredPresentPaths])));
			return this.publishLeaves(topology, proof, directory, sorted, writer, paths ?? baseline.scopePaths);
		});
	}

	private async publishLeaves(topology: TreeTopology, proof: ReturnType<typeof fileTrees>, directory: string, leaves: FileLeaf[],
		writer: { flush(): Promise<void> }, scope?: readonly string[], log?: Awaited<ReturnType<FilesystemSnapshotStore["fileLog"]>>) {
		const blobs = join(directory, "blobs");
		// 仅有硬链接等不可认领的变化时，手动复核仍需区分写前与写后两个空范围。
		const reuse = scope?.length !== 0;
		const persist = async () => {
			await allCompleted([writer.flush().then(() => fsyncDirectory(blobs)), proof.persist(directory)]);
			for (const leaf of leaves) if (leaf.size >= IDLE_MIN_BYTES && !log?.virtual.has(leaf.relativePath)) {
				this.dedup.remember(join(basename(directory), "blobs"), leaf.blobId);
			}
		};
		if (!log) return this.publishManifest(topology, proof.roots, proof.coverage, persist, reuse, scope);
		const id = log.manifest.manifestId, path = join(directory, "manifests", id + ".json");
		await this.commitManifest(directory, undefined, persist, { path, bytes: log.bytes });
		return this.loadPublishedManifest(id, path);
	}

	/** 文件后端不承诺增量变更游标；不能把局部路径当作完整快照。 */
	override async captureIncremental(): Promise<SnapshotManifest> {
		throw new SnapshotStoreError("capture_failed", "文件后端需要完整结算");
	}

	override async maintain(topology: RootTopology, canSweep?: () => Promise<boolean>): Promise<void> {
		checkOperation();
		if (!this.dedup.hasPending || !canSweep) return;
		await this.withCaptureStoreLock(topology.workspaceIdentity, async () => {
			if (!await canSweep()) return;
			const directory = await this.directory(topology, false);
			await this.dedup.flush(dirname(directory), basename(directory));
		});
	}

	protected override async objectDirectories(directory: string) { return [join(directory, "blobs")]; }

	protected override async markOrphans(directory: string, workspace: string, roots: ReadonlyMap<string, Set<string>>, sweep: StorageSweep) {
		const trees = new Set<string>(), blobs = new Set<string>();
		const treeDir = join(directory, "trees"), blobDir = join(directory, "blobs");
		const names = await directoryNames(treeDir);
		for (const ids of roots.values()) for (const id of ids) {
			if (trees.has(id)) continue;
			const bytes = await readObject(join(treeDir, id), id);
			for (const leaf of validateLeaves(JSON.parse(bytes.toString("utf8")), workspace)) blobs.add(leaf.blobId);
			trees.add(id);
		}
		for (const id of names) if (DIGEST.test(id) && !trees.has(id)) await sweep.consider(join(treeDir, id));
		for (const id of await directoryNames(blobDir)) if (DIGEST.test(id) && !blobs.has(id)) await sweep.consider(join(blobDir, id));
	}

	override async listVisibleLeafPaths(topology: RootTopology, options: VisibleLeafOptions = {}): Promise<readonly string[]> {
		this.home?.assertScope(options.includePaths);
		await this.checkTopology(topology, options);
		const cwd = topology.workspaceIdentity;
		const scan = await this.workspace.scanTopology(topology, options.includePaths,
			new Set(captureExclusions(cwd, options.excludePaths)), false, this.ignoredDirectorySet(cwd));
		await scan.verify();
		return scan.visible.map((entry) => entry.path).sort();
	}

	override async assertMutablePaths(topology: RootTopology, paths: readonly SnapshotMutationPath[]): Promise<void> {
		if (paths.length === 0) return;
		const cwd = topology.workspaceIdentity;
		await super.assertMutablePaths(topology, paths);
		const scan = await this.workspace.scanTopology(topology, paths.map((item) => item.path), new Set(), true, this.ignoredDirectorySet(cwd), paths);
		await mapConcurrentOrdered(paths, FILE_IO, async ({ path, directory, removing, fileModes }) => {
			const protectedPath = removing || !directory ? sortedPathOverlaps : sortedPathIsCovered;
			if (scan.excludesTarget(path, directory) || protectedPath(scan.ignored, path)) {
				throw new Error(`现场忽略规则不允许修改：${path}`);
			}
			// 标准 pack 只识别可执行位。进入原生路径前也拒绝把外部刚收紧的 0600 等权限放宽。
			if (this.exactFileModes && fileModes.length > 0) {
				const metadata = await lstat(join(cwd, path)).catch((error) => {
					if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
					throw error;
				});
				if (metadata?.isFile() && !fileModes.includes(metadata.mode & 0o7777)) throw new Error(`现场文件权限已变化：${path}`);
			}
		});
		await scan.verify();
	}

	private async tree(id: ManifestId, onlyRoot?: string) {
		const manifest = await this.loadManifest(id, { immutable: true });
		const roots = new Map(manifest.roots.map(root => [root.relativeRoot, root]));
		if (onlyRoot !== undefined && !roots.has(onlyRoot)) throw new SnapshotStoreError("root_not_found", "文件快照没有指定的根");
		const owner = await this.fileObservation(id) ?? this;
		const directory = await owner.directory(manifest, false);
		const groups = await mapConcurrentOrdered(manifest.roots.filter(r => r.treeId && (onlyRoot === undefined || r.relativeRoot === onlyRoot)),
			FILE_IO, async root => {
				const bytes = await readObject(join(directory, "trees", root.treeId!), root.treeId!);
				const entries = validateLeaves(JSON.parse(bytes.toString("utf8")), manifest.workspaceIdentity);
				if (roots.size === 1) return entries;
				return entries.map(entry => {
					const path = workspacePath(root.relativeRoot, entry.relativePath);
					if (fileOwner(roots, path) !== root.relativeRoot) fail("文件树路径跨越嵌套根");
					return onlyRoot !== undefined ? entry : { ...entry, relativePath: path };
				});
			});
		const leaves = groups.length === 1 ? groups[0]! : groups.flat().sort((a, b) => a.relativePath < b.relativePath ? -1 : 1);
		return { manifest, roots, directory, leaves };
	}

	/** 同一批读取共享链校验，不跨批缓存。每条依赖都必须回到同一工作区、同一作用域，且深度严格递减。 */
	private async fileReader(manifest: SnapshotManifest, directory: string) {
		const chain: Operations[] = [];
		while (this.isOperation(manifest)) {
			const log = this.operations.get(manifest)!;
			if (await this.isObservation(log.base)) fail("文件操作引用了临时基线");
			const { manifest: base, leaves, directory: parent } = await this.tree(log.base);
			const images = fileImages(leaves);
			if (directory !== parent || !images || !base.scopePaths || base.coverage !== manifest.coverage ||
				base.topologyFingerprint !== manifest.topologyFingerprint || (this.operations.get(base)?.depth ?? 0) + 1 !== log.depth ||
				leaves.some(e => !log.steps.has(e.relativePath))) fail("文件操作基线不匹配");
			for (const [path, step] of log.steps) {
				const prior = images.get(path), expected = step.before;
				if (prior?.objectId !== expected?.objectId || prior?.size !== expected?.size || prior?.mode !== expected?.mode ||
					(step.reuse && !this.needsReplay(base, path))) fail("文件操作与写前版本不符");
			}
			chain.push(log);
			manifest = base;
		}
		return async (leaf: FileLeaf) => {
			let id = leaf.blobId, size = leaf.size, count = 0;
			for (const log of chain) {
				const step = log.steps.get(leaf.relativePath)!;
				if (!needsReplay(step)) break;
				id = step.before!.objectId;
				size = step.before!.size;
				count++;
			}
			let bytes = await readObject(join(directory, "blobs", id), id, size);
			while (count) {
				const step = chain[--count]!.steps.get(leaf.relativePath)!;
				if (step.delta) bytes = replay(step.delta, step.before!, step.after!, bytes, false, "files");
			}
			return bytes;
		};
	}

	private async indexedBlobTree(id: ManifestId): Promise<BlobTree> {
		const { manifest, roots, directory, leaves } = await this.tree(id);
		const byPath = new Map<string, FileLeaf>(), byId = new Map<string, FileLeaf>();
		for (const leaf of leaves) {
			byPath.set(leaf.relativePath, leaf);
			byId.set(fileOwner(roots, leaf.relativePath) + ":" + leaf.blobId, leaf);
		}
		return { manifest, roots, directory, read: await this.fileReader(manifest, directory), byPath, byId };
	}

	/** 只合并磁盘读取尚未开始的请求。读前摘队，不把前一批完成或在途的证明交给后来者。 */
	private nextBlobTree(id: ManifestId): Promise<BlobTree> {
		checkOperation();
		const context = currentOperationContext();
		const batch = this.pendingBlobTrees.get(context) ?? new Map<ManifestId, Promise<BlobTree>>();
		const previous = batch.get(id);
		if (previous) return previous;
		this.pendingBlobTrees.set(context, batch);
		const pending = new Promise<void>((done) => setImmediate(done)).then(() => {
			batch.delete(id);
			if (!batch.size) this.pendingBlobTrees.delete(context);
			checkOperation();
			return this.indexedBlobTree(id);
		});
		batch.set(id, pending);
		return pending;
	}

	// 两个路径即使最终内容相同，也必须分别核验各自的补丁链；只有实体对象可以按摘要合并。
	private readKey(manifest: SnapshotManifest, leaf: FileLeaf) {
		return this.needsReplay(manifest, leaf.relativePath) ? "path:" + leaf.relativePath : leaf.blobId;
	}

	override async assertComplete(id: ManifestId, scopePaths?: readonly string[]): Promise<void> {
		const { manifest, directory, leaves } = await this.tree(id);
		const read = await this.fileReader(manifest, directory);
		const scope = new FileScope(manifest.workspaceIdentity, scopePaths);
		const selected = new Map<string, FileLeaf>();
		for (const leaf of leaves) if (scope.includes(leaf.relativePath)) {
			selected.set(this.readKey(manifest, leaf), leaf);
		}
		await mapConcurrentOrdered([...selected.values()], this.isOperation(manifest) ? FILE_IO : objectReadConcurrency(uniqueBlobs(leaves, scope)),
			async leaf => {
				if (leaf.size >= LARGE_BLOB && !this.needsReplay(manifest, leaf.relativePath)) {
					await verifyObject(join(directory, "blobs"), leaf.blobId, leaf.size);
				} else await read(leaf);
			});
	}

	override async listTree(id: ManifestId, rootPath: string, rootScopePaths?: readonly string[]): Promise<readonly RestorePath[]> {
		const { manifest, roots, leaves } = await this.tree(id, rootPath);
		const treeId = roots.get(rootPath)!.treeId;
		if (!treeId) return [];
		const selection = new FileScope(manifest.workspaceIdentity, rootScopePaths);
		const result: RestorePath[] = [];
		const parents = new Set<string>();
		for (const leaf of leaves) {
			const path = leaf.relativePath;
			if (!selection.includes(path)) continue;
			result.push({ ...leaf, rootHash: treeId });
			for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) parents.add(path.slice(0, i));
		}
		for (const relativePath of parents) result.push({ relativePath, kind: "directory", mode: 0o755, size: 0, blobId: null, rootHash: treeId });
		return result.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
	}

	override async streamBlob(id: ManifestId, rootPath: string, entry: RestorePath) {
		if (!SnapshotStore.streamCandidate(this, entry.size) || entry.kind !== "file" || !entry.blobId) return;
		const { manifest, roots, directory, byPath } = await this.indexedBlobTree(id);
		const path = workspacePath(rootPath, safeFilePath(manifest.workspaceIdentity, entry.relativePath));
		const leaf = byPath.get(path);
		if (fileOwner(roots, path) !== rootPath || leaf?.kind !== "file" || leaf.blobId !== entry.blobId || leaf.mode !== entry.mode ||
			leaf.size !== entry.size || entry.rootHash !== roots.get(rootPath)?.treeId || this.needsReplay(manifest, path)) {
			fail("大文件不属于指定清单路径");
		}
		return openFileBlob(join(directory, "blobs"), leaf.blobId, leaf.size);
	}

	private selectBlobs({ manifest, roots, byPath, byId }: BlobTree, requests: readonly SnapshotBlobRequest[]) {
		const selected = new Map<string, FileLeaf>();
		const keys = requests.map(({ rootPath, relativePath, blobId }) => {
			if (!roots.get(rootPath)?.treeId || !DIGEST.test(blobId)) fail("文件快照对象引用无效");
			const leaf = relativePath === undefined ? byId.get(rootPath + ":" + blobId) :
				byPath.get(workspacePath(rootPath, safeFilePath(manifest.workspaceIdentity, relativePath)));
			if (leaf?.blobId !== blobId || fileOwner(roots, leaf.relativePath) !== rootPath) fail("对象不属于指定文件树路径");
			const key = this.readKey(manifest, leaf);
			selected.set(key, leaf);
			return key;
		});
		return { keys, selected };
	}

	protected override async readBlobOperation(id: ManifestId, requests: readonly SnapshotBlobRequest[],
		revalidateManifest: boolean): Promise<readonly Uint8Array[]> {
		const tree = await (revalidateManifest ? this.indexedBlobTree(id) : this.nextBlobTree(id));
		const { manifest, read } = tree, { keys, selected } = this.selectBlobs(tree, requests);
		const concurrency = this.isOperation(manifest) ? FILE_IO : objectReadConcurrency(uniqueBlobs([...selected.values()]));
		const bytes = new Map(await mapConcurrentOrdered([...selected], concurrency, async ([key, leaf]) => [key, await read(leaf)] as const));
		if (revalidateManifest) await this.loadManifest(id, { immutable: true });
		return keys.map(key => new Uint8Array(bytes.get(key)!));
	}

	override async prefetchBlobs(id: ManifestId, requests: readonly SnapshotBlobRequest[]): Promise<void> {
		if (requests.some((request) => request.relativePath === undefined)) fail("预取对象必须有成员路径");
		if (!requests.length) return;
		const tree = await this.indexedBlobTree(id);
		const { selected } = this.selectBlobs(tree, requests);
		await mapConcurrentOrdered([...selected.values()], FILE_IO, async leaf => {
			if (this.needsReplay(tree.manifest, leaf.relativePath)) await tree.read(leaf);
			else await verifyObject(join(tree.directory, "blobs"), leaf.blobId, leaf.size);
		});
		await this.loadManifest(id, { immutable: true });
	}

	override async hashWorkspaceFiles(cwd: string, relativePaths: readonly string[]): Promise<readonly string[]> {
		return captureWorkspaceLeaves(cwd, relativePaths.map(path => ({ path, symlink: false })), FILE_IO,
			async (_, { bytes }) => checksum(bytes), (_, handle, stat) => streamDigest(fileChunks(handle, Number(stat.size))));
	}
}
