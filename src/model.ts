/** 文件后端记录实存的保护边界；旧 Git 证明仍按精确叶子解释。 */
export const FILES_IGNORE_POLICY = "files-opaque-gitignore-v1";
/** 仅把名为 node_modules 的忽略项解释为不可接管的边界，其他 Git 忽略项保持精确。 */
export const GIT_DEPENDENCY_IGNORE_POLICY = "git-check-ignore-node-modules-v2";
export function isDependencyBoundary(path: string): boolean {
	return path === "node_modules" || path.endsWith("/node_modules");
}

/** 兼容旧版手动检查点的范围校验；新记录按文件保存待确认项。 */
export const MAX_MANUAL_PATHS = 256;

export type RootState = "active" | "uninitialized" | "broken";

export type ManifestId = string & {
	readonly __manifestId: unique symbol;
};

export type TopologyFingerprint = string;
export type WorkspaceFingerprint = string;

export type ResultCode =
	| "ok"
	| "noop"
	| "busy"
	| "idle_timeout"
	| "operation_cancelled"
	| "operation_timeout"
	| "capture_failed"
	| "restore_failed_safe"
	| "nested_workspace_conflict"
	| "write_conflict"
	| "legacy_scope_unverified"
	| "partial_restore"
	| "recovery_required"
	| "review_required"
	| "history_paused"
	| "refill_skipped"
	| "refill_failed";

export interface RootTopologyIdentity {
	readonly relativeRoot: string;
	readonly parentRoot: string | null;
	readonly state: RootState;
	readonly sourceIdentity: string;
	readonly privateRepositoryId: string;
	readonly gitlinkOid?: string;
}

export interface DiscoveryRoot extends RootTopologyIdentity {
	/** 仅存在于现场发现结果。相同远端 URL 不能证明两个 checkout 共用 Git 元数据。 */
	readonly commonGitDir?: string;
	readonly treeId: string | null;
	readonly gitBacked: boolean;
}

export interface SnapshotRoot extends RootTopologyIdentity {
	readonly treeId: string | null;
	readonly coverage: string;
	readonly ignorePolicy: string;
	readonly ignoredPresentPaths: readonly string[];
	readonly ignoreClosure: string;
	readonly objectClosure: string;
}

export interface SnapshotManifest {
	readonly schemaVersion: 1;
	readonly manifestId: ManifestId;
	readonly workspaceIdentity: WorkspaceFingerprint;
	readonly topologyFingerprint: TopologyFingerprint;
	readonly coverage: string;
	/** 工具快照额外保存已核验的路径全集；未列出的路径既不证明存在，也不证明缺失。 */
	readonly scopePaths?: readonly string[];
	/** 历史投影绑定原始清单 ID，禁止用其他路径清单替换。 */
	readonly slimSourceId?: ManifestId;
	readonly roots: readonly SnapshotRoot[];
	readonly createdAt: string;
}

export interface PathVersion { readonly path: string; readonly before: string; readonly after: string }

export interface ReviewFile {
	readonly path: string;
	readonly status: "新增" | "修改" | "删除";
	readonly stamp: string;
	readonly head: string;
	readonly prior?: string;
	readonly beforeNonce: string;
	readonly afterNonce: string;
}

export interface CheckpointRecord {
	readonly schemaVersion: 1;
	readonly checkpointId: string;
	readonly runId: string;
	readonly sessionIdentity: SessionFileIdentity;
	readonly startEntryId: string;
	readonly userEntryId: string;
	readonly endLeafId: string;
	readonly rawPrompt: string;
	readonly review?: readonly ReviewFile[];
	/** 未核验的 Bash 输出只供主动补记，普通撤销、重做不包含这些路径。 */
	readonly reviewOptional?: true;
	/** 观察到但无法签发补记凭据的差异数；绝不据此扩大恢复范围。 */
	readonly unverifiedCount?: number;
	/** 仅供运行时使用，持久化时由校验过的游标投影生成，不是原检查点字段。 */
	readonly skippedConflicts?: number;
	readonly filesOnly?: true;
	readonly writeScope?: "tool-files-v1" | "manual-files-v1";
	readonly writeVersions?: readonly PathVersion[];
	readonly beforeManifestId: ManifestId;
	readonly afterManifestId: ManifestId;
	readonly changedPaths: readonly string[];
	readonly checksum: string;
}

export interface SessionFileIdentity {
	readonly path: string;
	readonly headerChecksum: string;
}

export interface HistoryProjection {
	readonly checkpointId: string;
	readonly paths?: readonly string[];
	readonly filesOnly?: true;
}

export interface CursorState {
	readonly schemaVersion: 1;
	readonly opId: string;
	readonly action: "undo" | "redo" | "tree";
	readonly sessionIdentity: SessionFileIdentity;
	readonly fromLogicalLeaf: string | null;
	readonly toLogicalLeaf: string | null;
	readonly targetManifestId: ManifestId;
	readonly rollbackManifestId: ManifestId;
	readonly undoHead: string | null;
	readonly redoStack: readonly string[];
	readonly undoIds?: readonly string[];
	readonly projections?: readonly HistoryProjection[];
	readonly descriptorChecksum: string;
	readonly checksum: string;
}

export type JournalPhase =
	| "PREPARING"
	| "PREPARED"
	| "SESSION_MOVED"
	| "APPLYING"
	| "FILES_VERIFIED"
	| "CURSOR_COMMITTED"
	| "COMMITTED"
	| "ABORTING"
	| "ABORTED"
	| "RECOVERY_REQUIRED";

export interface OperationDescriptor {
	readonly schemaVersion: 1;
	readonly opId: string;
	readonly sessionIdentity: SessionFileIdentity;
	readonly workspaceIdentity: WorkspaceFingerprint;
	readonly action: "undo" | "redo" | "tree";
	readonly fromLogicalLeaf: string | null;
	readonly toLogicalLeaf: string | null;
	readonly targetManifestId: ManifestId;
	readonly rollbackManifestId: ManifestId;
	readonly coverage: string;
	readonly scopePaths: readonly string[];
	readonly writeVersions?: readonly PathVersion[];
	readonly planDigest: string;
	readonly checksum: string;
}

export interface JournalState {
	readonly schemaVersion: 1;
	readonly opId: string;
	readonly phase: JournalPhase;
	readonly revision: number;
	readonly descriptorChecksum: string;
	readonly observedLogicalLeaf?: string | null;
	readonly checksum: string;
}

export type MutationState =
	| "INTENT"
	| "SOURCE_QUARANTINED"
	| "SOURCE_VERIFIED"
	| "TARGET_INSTALLED"
	| "TARGET_VERIFIED"
	| "CLEANED";

export interface MutationRecord {
	readonly schemaVersion: 1;
	readonly opId: string;
	readonly ordinal: number;
	readonly state: MutationState;
	readonly kind: "write" | "delete" | "symlink";
	readonly path: string;
	readonly sourceArtifact: string;
	readonly targetArtifact: string | null;
	readonly sourceFingerprint: string;
	readonly targetFingerprint: string;
	readonly previousChecksum: string | null;
	readonly checksum: string;
}

export interface RestorePath {
	readonly relativePath: string;
	readonly kind: "file" | "directory" | "symlink";
	readonly mode: number;
	readonly blobId: string | null;
	readonly size: number;
	readonly rootHash: string;
	readonly linkText?: string;
}
