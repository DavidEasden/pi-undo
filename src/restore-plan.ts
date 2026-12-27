import { canonicalJson, checksum, coversPaths } from "./encoding.ts";
import { FILES_IGNORE_POLICY, GIT_DEPENDENCY_IGNORE_POLICY, isDependencyBoundary, type ManifestId, type RestorePath, type SnapshotManifest, type SnapshotRoot } from "./model.ts";
import { sortedPathIsCovered, sortedPathOverlaps, sortDeletePaths, sortWritePaths } from "./path-safety.ts";

/** 仅根据已核验的两侧清单和路径表生成计划，不接触工作区或写入事务日志。 */
export function buildRestorePlan(
	current: SnapshotManifest,
	target: SnapshotManifest,
	scope: ReadonlySet<string> | undefined,
	currentPaths: ReadonlyMap<string, OwnedPath>,
	targetPaths: ReadonlyMap<string, OwnedPath>,
): RestorePlan {
	const isScopedPath = (path: string): boolean => scope === undefined || scope.has(path);
	const targetIgnoredProof = new IgnoredProofIndex(ignoredWorkspacePaths(target));
	// 任一侧明确排除的子树留给用户。恢复规则本身不等于接管其中的内容。
	const opaque = opaqueWorkspacePaths([current, target]);
	const deleteByRoot = new Map<string, string[]>();
	const writeByRoot = new Map<string, string[]>();

	for (const [path, owned] of currentPaths) {
		if (!isScopedPath(path) || (opaque.length > 0 && sortedPathOverlaps(opaque, path))) continue;
		const targetOwned = targetPaths.get(path);
		if (targetOwned !== undefined && !sameEntry(owned.entry, targetOwned.entry)) {
			if (targetOwned.entry.kind !== owned.entry.kind || targetOwned.entry.kind === "symlink") {
				appendPath(deleteByRoot, owned.root.relativeRoot, path);
			}
			continue;
		}
		if (targetOwned === undefined) {
			if (targetIgnoredProof.isProtected(path, owned.entry.kind)) {
				continue;
			}
			appendPath(deleteByRoot, owned.root.relativeRoot, path);
		}
	}

	for (const [path, owned] of targetPaths) {
		if (!isScopedPath(path) || (opaque.length > 0 && (owned.entry.kind === "directory"
			? sortedPathIsCovered(opaque, path) : sortedPathOverlaps(opaque, path)))) continue;
		const currentOwned = currentPaths.get(path);
		if (currentOwned === undefined || !sameEntry(currentOwned.entry, owned.entry)) {
			appendPath(writeByRoot, owned.root.relativeRoot, path);
		}
	}

	const boundaryRoots = [...new Set([
		...current.roots.map((root) => root.relativeRoot),
		...target.roots.map((root) => root.relativeRoot),
	])].sort(comparePaths);
	const deletePaths = sortDeletePaths([...deleteByRoot.values()].flat());
	const writePaths = orderedWritePaths(target.roots, writeByRoot, targetPaths);
	const semanticPlan = {
		currentManifestId: current.manifestId,
		targetManifestId: target.manifestId,
		boundaryRoots,
		deletePaths,
		writePaths,
		...(scope === undefined ? {} : { scopePaths: [...scope] }),
	};
	return {
		...semanticPlan,
		planDigest: checksum(canonicalJson(semanticPlan)),
	};
}

export interface RestorePlan {
	currentManifestId: ManifestId;
	targetManifestId: ManifestId;
	boundaryRoots: string[];
	deletePaths: string[];
	writePaths: string[];
	scopePaths?: string[];
	planDigest: string;
}

export interface OwnedPath {
	readonly absolutePath: string;
	readonly entry: RestorePath;
	readonly root: SnapshotRoot;
}

export function cloneRestorePlan(plan: RestorePlan): RestorePlan {
	return {
		currentManifestId: plan.currentManifestId,
		targetManifestId: plan.targetManifestId,
		boundaryRoots: [...plan.boundaryRoots],
		deletePaths: [...plan.deletePaths],
		writePaths: [...plan.writePaths],
		...(plan.scopePaths === undefined ? {} : { scopePaths: [...plan.scopePaths] }),
		planDigest: plan.planDigest,
	};
}

export function sameEntry(left: RestorePath, right: RestorePath): boolean {
	return left.kind === right.kind &&
		left.mode === right.mode &&
		left.blobId === right.blobId &&
		left.size === right.size &&
		left.linkText === right.linkText;
}

export function assertCompatibleManifests(
	current: SnapshotManifest,
	target: SnapshotManifest,
	scope?: ReadonlySet<string>,
): void {
	if (current.workspaceIdentity !== target.workspaceIdentity) {
		throw new Error("restore manifest 不属于同一 workspace");
	}
	if ((current.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY || target.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY) &&
		current.roots[0]?.sourceIdentity !== target.roots[0]?.sourceIdentity) {
		throw new Error("不能跨工作区可见性规则恢复文件快照");
	}
	if (current.roots[0]?.ignorePolicy === FILES_IGNORE_POLICY && current.topologyFingerprint !== target.topologyFingerprint) {
		throw new Error("文件快照不能跨仓库根或子模块边界恢复");
	}
	if (current.roots.some((root) => root.state === "broken") || target.roots.some((root) => root.state === "broken")) {
		const brokenRoots = [...current.roots, ...target.roots]
			.filter((root, index, all) => root.state === "broken" && all.findIndex((candidate) => candidate.relativeRoot === root.relativeRoot) === index)
			.map((root) => root.relativeRoot);
		throw new Error(`broken root 不能用于 restore: ${brokenRoots.join(", ")}`);
	}
	const scopedCoverage = scope === undefined
		? undefined
		: `paths:${checksum(canonicalJson([...scope]))}`;
	if (scope && (current.scopePaths || target.scopePaths) &&
		[current, target].every((m) => m.coverage === scopedCoverage || coversPaths(m, scope))) return;
	if (current.coverage === target.coverage) {
		if (
			scopedCoverage !== undefined && current.coverage !== "complete" &&
			current.coverage !== scopedCoverage
		) {
			throw new Error("restore manifest coverage 与 scope 不匹配");
		}
		return;
	}
	if (
		scopedCoverage === undefined ||
		![current.coverage, target.coverage].every(
			(coverage) => coverage === "complete" || coverage === scopedCoverage,
		)
	) {
		throw new Error("restore manifest coverage 不一致，不能推断缺失路径");
	}
}

function orderedWritePaths(
	roots: readonly SnapshotRoot[],
	paths: ReadonlyMap<string, readonly string[]>,
	targetPaths: ReadonlyMap<string, OwnedPath>,
): string[] {
	const directories = [...paths.values()].flat().filter(
		(path) => targetPaths.get(path)?.entry.kind === "directory",
	);
	const result: string[] = [];
	for (const root of roots) {
		const leaves = (paths.get(root.relativeRoot) ?? []).filter(
			(path) => targetPaths.get(path)?.entry.kind !== "directory",
		);
		result.push(...sortWritePaths(leaves));
	}
	return [...sortWritePaths(directories), ...result];
}

function appendPath(paths: Map<string, string[]>, root: string, path: string): void {
	const owned = paths.get(root);
	if (owned === undefined) {
		paths.set(root, [path]);
		return;
	}
	owned.push(path);
}

export function workspacePath(root: string, path: string): string {
	return root === "." ? path : path === "." ? root : `${root}/${path}`;
}

export function opaqueWorkspacePaths(manifests: readonly SnapshotManifest[]): string[] {
	return manifests.flatMap((manifest) => manifest.roots.flatMap((root) => {
		const boundaries = root.ignorePolicy === FILES_IGNORE_POLICY ? root.ignoredPresentPaths :
			root.ignorePolicy === GIT_DEPENDENCY_IGNORE_POLICY ? root.ignoredPresentPaths.filter(isDependencyBoundary) : [];
		return boundaries.map((path) => workspacePath(root.relativeRoot, path));
	})).sort();
}

export function ignoredWorkspacePaths(manifest: SnapshotManifest): Set<string> {
	return new Set(manifest.roots.flatMap((root) =>
		root.ignoredPresentPaths.map((path) => workspacePath(root.relativeRoot, path))
	));
}

/**
 * ignored 证明的前缀索引。
 *
 * 目录判定需要回答"是否存在以 `${path}/` 开头的 ignored 路径"。逐次线性扫描
 * 整个 set 会让"目录数 × ignored 数"变成平方项，因此这里预排序一次，
 * 之后每次判定用二分下界定位第一个不小于前缀的元素。
 *
 * 语义与线性扫描完全一致：只回答存在性，不改变 fail-closed 行为，也不放宽
 * 任何 ignored 保护。非目录仍走精确 `has()`。
 */
class IgnoredProofIndex {
	private readonly exact: ReadonlySet<string>;
	private sortedPaths: readonly string[] | undefined;

	constructor(paths: ReadonlySet<string>) {
		this.exact = paths;
	}

	isProtected(path: string, kind: RestorePath["kind"]): boolean {
		if (kind !== "directory") {
			return this.exact.has(path);
		}
		if (this.exact.size === 0) return false;
		// 排序成本只在第一次目录判定时付出，纯文件计划完全不触发。
		this.sortedPaths ??= [...this.exact].sort();
		return sortedStartsWith(this.sortedPaths, `${path}/`);
	}
}

/** 排序数组中第一个以 prefix 开头的项；相同逻辑供 ignored proof 与 mutation 索引复用。 */
function sortedStartsWith(sorted: readonly string[], prefix: string): boolean {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (sorted[middle]! < prefix) low = middle + 1;
		else high = middle;
	}
	return low < sorted.length && sorted[low]!.startsWith(prefix);
}

export function comparePaths(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

export function hasValidPlanDigest(plan: RestorePlan): boolean {
	const keys = Object.keys(plan).sort();
	const expectedKeys = [
		"boundaryRoots",
		"currentManifestId",
		"deletePaths",
		"planDigest",
		...(plan.scopePaths === undefined ? [] : ["scopePaths"]),
		"targetManifestId",
		"writePaths",
	].sort();
	if (canonicalJson(keys) !== canonicalJson(expectedKeys)) {
		return false;
	}
	try {
		return checksum(canonicalJson({
			currentManifestId: plan.currentManifestId,
			targetManifestId: plan.targetManifestId,
			boundaryRoots: plan.boundaryRoots,
			deletePaths: plan.deletePaths,
			writePaths: plan.writePaths,
			...(plan.scopePaths === undefined ? {} : { scopePaths: plan.scopePaths }),
		})) === plan.planDigest;
	} catch {
		return false;
	}
}
