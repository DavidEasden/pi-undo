const reasons = {
	unattributed_paths: "检测到没有写入回执的路径变化",
	opaque_capture_failed: "无法比较工具执行前后的工作区快照",
	duplicate_tool_call: "工具调用标识重复",
	overlapping_writes: "并行工具调用修改了同一文件",
	file_replaced: "工具执行期间文件被替换",
	input_changed: "工具参数在执行前发生变化",
	receipt_mismatch: "现场文件内容或权限与工具的预期写入不一致",
	hardlinked_file: "文件具有其他硬链接，不能仅撤回其中一个名字",
	interleaved_writes: "本轮写入之间出现了其他文件版本",
	file_observation_failed: "无法核验工具执行后的现场文件",
	missing_tool_result: "没有结果回执且不能证明文件未变",
	version_record_failed: "无法持久化写入凭据或安全结束工具批次",
	ownership_claim_failed: "无法登记已修改目录的归属",
	topology_changed: "工具写入期间工作区拓扑发生变化",
	path_not_visible: "无法在快照中确认工具写入的路径",
} as const;

const snapshotStages = {
	before: "执行前采集失败",
	after: "执行后采集失败",
	compare: "快照差异计算失败",
	merge: "工作树合并核验失败",
} as const;

/** 只将固定原因码写入诊断；有界的工作区相对路径样本仅用于当次通知。 */
export class WriteProofError extends Error {
	readonly snapshotStage?: keyof typeof snapshotStages;

	constructor(readonly code: keyof typeof reasons, paths: readonly string[] = [],
		snapshot?: { stage: keyof typeof snapshotStages; cause: unknown }) {
		const sample = paths.slice(0, 3).map((path) => {
			const clean = path.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "�");
			return clean.length <= 80 ? clean : clean.slice(0, 79) + "…";
		});
		const detail = snapshot ? `（${snapshotStages[snapshot.stage]}）` : "";
		super(reasons[code] + detail + (paths.length ? `（${paths.length} 项：${sample.join("、")}${paths.length > sample.length ? "等" : ""}）` : ""), snapshot);
		this.name = "WriteProofError";
		this.snapshotStage = snapshot?.stage;
	}
}
