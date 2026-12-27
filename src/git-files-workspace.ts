import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

import { canonicalJson, checksum, topologyFingerprint } from "./encoding.ts";
import { fileOwner } from "./file-history-index.ts";
import { FileScope, FilesystemDiscovery, safeFilePath, scanFileWorkspace } from "./filesystem-workspace.ts";
import { gitFileVisibility } from "./git-file-visibility.ts";
import type { DiscoveryRoot } from "./model.ts";
import { sortedPathOverlaps, sortedStartsWith } from "./path-safety.ts";
import { workspacePath } from "./restore-plan.ts";
import { RootDiscovery, type RootDiscoveryReason, type RootTopology } from "./root-discovery.ts";
import { mapConcurrentOrdered, rootExclusions, rootRelativeScope, SnapshotStoreError } from "./snapshot-store.ts";

const ROOT_IO = 4;

/** 绑定本地检出而非远端地址或 HEAD。共用 Git 目录的不同工作树仍有各自的指针和索引。 */
async function identity(cwd: string, root: DiscoveryRoot) {
	const path = join(cwd, root.relativeRoot);
	let pointer = "";
	if (root.state === "active") {
		if (await realpath(path) !== path) throw new Error("工作树目录绑定已变化");
		const marker = join(path, ".git");
		const stat = await lstat(marker, { bigint: true }).catch(error => { if (error.code !== "ENOENT") throw error; });
		if (root.gitBacked) {
			if (stat?.isFile() && stat.size <= 8192n) pointer = checksum(await readFile(marker));
			else if (stat?.isDirectory()) pointer = stat.dev + ":" + stat.ino;
			else throw new Error("无效的 Git 工作树根");
		} else if (stat) throw new Error("工作区根绑定已变化");
	}
	return "files-git-v2:" + checksum(canonicalJson([path, root.gitBacked, root.commonGitDir ?? null, pointer]));
}

function local(root: string, path: string) { return root === "." ? path : path.slice(root.length + 1); }

/** 复用 Git 的根发现和工作树核验；内容、增量和历史读取仍全由文件库负责。 */
export class GitFilesDiscovery extends FilesystemDiscovery {
	readonly repositories = new RootDiscovery();

	constructor(private readonly gitRoot = true) { super(); }

	override async discover(workspaceRoot: string, reason?: RootDiscoveryReason): Promise<RootTopology> {
		const actual = await this.repositories.discover(workspaceRoot, reason);
		const { workspaceIdentity: cwd } = actual;
		// 主仓库的 .git 消失时，不能退回普通目录规则并读入原先被排除的文件。
		if (actual.roots.find(r => r.relativeRoot === ".")?.gitBacked !== this.gitRoot ||
			!actual.roots.some(r => r.gitBacked && r.state === "active")) throw new Error("Git 工作区根绑定已变化");
		const roots = await mapConcurrentOrdered(actual.roots, ROOT_IO, async root => {
			safeFilePath(cwd, root.relativeRoot, true);
			if (root.state === "broken" || (root.relativeRoot === "." && root.state !== "active")) {
				throw new SnapshotStoreError("capture_failed", "无法核验 Git 根：" + root.relativeRoot, { retryable: false });
			}
			const sourceIdentity = await identity(cwd, root);
			return { ...root, sourceIdentity, privateRepositoryId: checksum(sourceIdentity) };
		});
		return { ...actual, roots, fingerprint: topologyFingerprint(cwd, roots) };
	}

	mainWorktreeTopology(topology: RootTopology, paths?: readonly string[]) {
		return this.repositories.mainWorktreeTopology(topology, paths);
	}

	override async validateTopology(topology: RootTopology, validated: boolean) {
		if (validated) return await realpath(topology.workspaceIdentity) === topology.workspaceIdentity;
		const actual = await this.discover(topology.workspaceIdentity);
		const expected = topology.excludedWorktrees ? await this.mainWorktreeTopology(actual) : actual;
		return expected.fingerprint === topology.fingerprint && canonicalJson(expected.excludedWorktrees ?? []) ===
			canonicalJson(topology.excludedWorktrees ?? []);
	}

	override async scanTopology(topology: RootTopology, paths: readonly string[] | undefined, excluded: ReadonlySet<string>, proof: boolean,
		ignored: ReadonlySet<string>, targets?: readonly { path: string; directory: boolean }[]) {
		const { workspaceIdentity: cwd, roots } = topology;
		const selection = new FileScope(cwd, paths);
		const owners = new Set(roots.map(root => root.relativeRoot));
		const barriers = [...owners, ...(topology.excludedWorktrees ?? [])].filter(p => p !== ".").sort();
		const protectedTargets = new Set<string>();
		const scans = await mapConcurrentOrdered(roots, ROOT_IO, async root => {
			const name = root.relativeRoot, dir = join(cwd, name);
			if (selection.empty || root.state !== "active" || (name !== "." && !selection.intersects(name))) return;
			const skip = new Set(rootExclusions(topology, name, [...ignored]));
			if (skip.has(".")) return;
			const children = roots.filter(child => child.parentRoot === name);
			const boundaries = children.map(child => local(name, child.relativeRoot)).sort();
			const scope = new FileScope(dir, rootRelativeScope(name, paths));
			const links = new Map(children.flatMap(r => r.gitlinkOid ? [[local(name, r.relativeRoot), r.gitlinkOid] as const] : []));
			const visibility = root.gitBacked ? await gitFileVisibility(dir, scope, links) : undefined;
			const artifacts = new Set([...excluded].filter(p => fileOwner(owners, p) === name).map(p => local(name, p)));
			const mutations = targets?.filter(t => fileOwner(owners, t.path) === name).map(t => ({ ...t, path: local(name, t.path) }));
			const scan = await scanFileWorkspace(dir, scope, artifacts, proof, skip, visibility, mutations, boundaries);
			for (const t of mutations ?? []) if (scan.excludesTarget(t.path, t.directory)) protectedTargets.add(workspacePath(name, t.path));
			return { root, scan };
		});
		const active = scans.filter(s => s !== undefined);
		const ignoredByRoot = new Map(active.map(({ root, scan }) => [root.relativeRoot, scan.ignored]));
		return {
			visible: active.flatMap(({ root, scan }) => scan.visible.map(e => ({ ...e, path: workspacePath(root.relativeRoot, e.path) }))),
			ignored: active.flatMap(({ root, scan }) => scan.ignored.map(p => workspacePath(root.relativeRoot, p))).sort(),
			ignoredByRoot, directoriesVisited: active.reduce((n, s) => n + s.scan.directoriesVisited, 0),
			excludesTarget(path: string) {
				return protectedTargets.has(path) || !ignoredByRoot.has(fileOwner(owners, path)) ||
					sortedStartsWith(barriers, path + "/") || sortedPathOverlaps(topology.excludedWorktrees ?? [], path);
			},
			async verify() {
				await mapConcurrentOrdered(active, ROOT_IO, async ({ root, scan }) => {
					await scan.verify();
					if (await identity(cwd, root) !== root.sourceIdentity) throw new Error("扫描期间工作树绑定发生变化");
				});
			},
		};
	}

	override async dispose() { await this.repositories.dispose(); }
}
