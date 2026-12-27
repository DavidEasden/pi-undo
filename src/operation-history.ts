import { dirname } from "node:path/posix";

import { assertManifest, canonicalJson, checksum } from "./encoding.ts";
import { decodeFileVersions, localFileTrees } from "./file-history-index.ts";
import { LARGE_BLOB } from "./git-object-analysis.ts";
import { FILES_IGNORE_POLICY, type ManifestId, type SnapshotManifest } from "./model.ts";
import { checkOperation } from "./operation-context.ts";
import { changeType, checkImage, makeDelta, MAX_DELTA_FILE, replay, validImage, type Delta, type Image, type ImageFormat } from "./operation-delta.ts";

export const OPERATIONS = "pi-undo:operations-v1";
export const FILE_OPERATIONS = "pi-undo:files-operations-v1";
export const MAX_DEPTH = 8;
export interface Step {
	path: string;
	kind: "keep" | "create" | "delete" | "move" | "rename" | "chmod" | "rewrite" | Delta["kind"];
	before?: Image;
	after?: Image;
	from?: string;
	delta?: Delta;
	reuse?: true;
	deferred?: true;
}

export interface Operations {
	base: ManifestId;
	depth: number;
	steps: Map<string, Step>;
}

export type Images = ReadonlyMap<string, Image>;
export type ReadImage = (path: string, image: Image, after: boolean) => Promise<Uint8Array>;

function image(entry: Image): Image {
	const { mode, objectId, size } = entry;
	return { mode, objectId, size };
}

/** 只配对一进一出的同一内容；有歧义就独立记增删，不把复制推断成移动。 */
export function classify(paths: readonly string[], left: Images, right: Images, format: ImageFormat = "git") {
	const removed = new Map<string, string | null>(), added = new Set<string>(), multiple = new Set<string>();
	const steps: Step[] = [];
	for (const path of paths) {
		const a = left.get(path), b = right.get(path);
		if ((a && !validImage(a, format)) || (b && !validImage(b, format))) throw new Error("操作只接受常规文件");
		if (a && !b) removed.set(a.objectId, removed.has(a.objectId) ? null : path);
		if (!a && b) {
			if (added.has(b.objectId)) multiple.add(b.objectId);
			added.add(b.objectId);
		}
		steps.push({ path, kind: a && b ? changeType(a, b, format) : a ? "delete" : b ? "create" : "keep",
			...(a && { before: image(a) }), ...(b && { after: image(b) }) });
	}
	for (const step of steps) {
		if (step.kind !== "create") continue;
		const id = step.after!.objectId, from = removed.get(id);
		if (!from || multiple.has(id)) continue;
		if (left.get(from)!.size !== step.after!.size) throw new Error("移动文件长度不一致");
		step.kind = dirname(step.path) === dirname(from) ? "rename" : "move";
		step.from = from;
	}
	return steps;
}

// 延迟重做严格限于单个已核验的新建大文件；混合、待认领或离线历史都要保留正文。
function canDefer(steps: Step[]) {
	return steps.length === 1 && steps[0]!.kind === "create" && steps[0]!.after!.size >= LARGE_BLOB;
}

export function needsReplay(step: Step | undefined): boolean {
	return !!(step?.delta || step?.reuse);
}

export async function encodeOperations(base: ManifestId, target: SnapshotManifest, left: Images, right: Images,
	read: ReadImage, depth: number, virtual: (path: string) => boolean, allowDeferred = false) {
	const { scopePaths, ...metadata } = target;
	const format = target.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY ? "files" : "git";
	if (!scopePaths?.length || depth > MAX_DEPTH || base === target.manifestId ||
		[left, right].some(files => [...files.values()].some(e => !validImage(e, format)))) return;
	const steps = classify(scopePaths, left, right, format);
	// 起点与上一轮终点可能只有清单 ID 不同。沿用已有补丁，不复制中间正文或再次写入补丁。
	for (const step of steps) {
		if (step.before && (step.kind === "keep" || step.kind === "chmod") && virtual(step.path)) step.reuse = true;
	}
	if (steps.every(step => step.kind === "keep" && !step.reuse)) return;
	let budget = 64 * 1024 ** 2, remaining = 128, space = 4 * 1024 ** 2;
	if (format === "git" && allowDeferred && canDefer(steps)) steps[0]!.deferred = true;
	for (const step of steps) {
		checkOperation();
		if (step.kind !== "rewrite" || remaining <= 0 || space <= 0) continue;
		const { path, before: a, after: b } = step;
		if (!a || !b || Math.max(a.size, b.size) > MAX_DELTA_FILE || a.size + b.size > budget) continue;
		budget -= a.size + b.size;
		remaining--;
		const left = Buffer.from(await read(path, a, false)), right = Buffer.from(await read(path, b, true));
		checkImage(a, left, format); checkImage(b, right, format);
		const delta = makeDelta(left, right, format);
		if (!delta || delta.data.length > space) continue;
		if (!replay(delta, a, b, left, false, format).equals(right) || !replay(delta, a, b, right, true, format).equals(left)) throw new Error("增量回放不一致");
		step.kind = delta.kind;
		step.delta = delta;
		space -= delta.data.length;
	}
	const body = { format: format === "files" ? FILE_OPERATIONS : OPERATIONS, metadata, base, depth, steps };
	const bytes = Buffer.from(canonicalJson({ ...body, digest: checksum(canonicalJson(body)) }));
	return { bytes, steps };
}

/** 操作本身生成目标文件表；原逻辑 ID 仍须逐根、逐路径重算，不能凭外层摘要授权路径。 */
export function decodeOperations(value: { format: string; metadata: SnapshotManifest; base: ManifestId; depth: number; steps: Step[]; digest: string }) {
	const { digest, ...body } = value;
	const { metadata, base, depth, steps } = body;
	const files = body.format === FILE_OPERATIONS;
	if (files !== (metadata.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY) || (!files && body.format !== OPERATIONS) ||
		!Array.isArray(steps) || !steps.length || typeof base !== "string" || !/^[a-f0-9]{64}$/.test(base) ||
		base === metadata.manifestId || !Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH ||
		checksum(canonicalJson(body)) !== digest) throw new Error("操作日志校验失败");
	const left = new Map<string, Image>(), right = new Map<string, Image>();
	const versions = steps.map(({ path, before, after }): [string] | [string, number, string, number] => {
		if (before) left.set(path, before);
		if (!after) return [path];
		right.set(path, after);
		return [path, after.mode, after.objectId, after.size];
	});
	// files 仍保留实体树，按其规范编码核对每条操作，不能使用 Git 的树 ID 或模式归一化。
	const decoded = files ? decodeFileTree(metadata, steps) : decodeFileVersions({ metadata, versions });
	const expected = classify(decoded.value.scopePaths!, left, right, files ? "files" : "git");
	for (const [i, step] of steps.entries()) {
		const item = expected[i]!;
		if (!files && step.deferred && canDefer(expected)) item.deferred = true;
		if (step.reuse && item.before && (item.kind === "keep" || item.kind === "chmod")) item.reuse = true;
		if (step.delta && item.kind === "rewrite" && ["append", "insert", "replace", "remove", "binary"].includes(step.delta.kind)) {
			item.kind = step.delta.kind;
			item.delta = step.delta;
		}
		if (canonicalJson(item) !== canonicalJson(step)) throw new Error("操作类型与文件版本不符");
	}
	const operations: Operations = { base, depth, steps: new Map(steps.map(s => [s.path, s])) };
	return { ...decoded, operations };
}

function decodeFileTree(metadata: SnapshotManifest, steps: Step[]) {
	const value = assertManifest({ ...metadata, scopePaths: steps.map(s => s.path) });
	const leaves = steps.flatMap(({ path, after }) => after ? [{ relativePath: path, kind: "file", mode: after.mode,
		blobId: after.objectId, size: after.size }] : []);
	const trees = localFileTrees(value.roots, leaves);
	if (metadata.scopePaths !== undefined || value.roots.some(root => {
		const tree = trees.get(root.relativeRoot)!;
		return root.ignoredPresentPaths.length || (root.state !== "active" ? tree.length : root.treeId !== checksum(canonicalJson(tree)));
	})) throw new Error("操作与文件树不匹配");
	return { value, index: undefined, stamps: undefined };
}
