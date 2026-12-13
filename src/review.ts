import { canonicalJson, checksum, validWriteToken, validWriteVersions } from "./encoding.ts";
import type { CheckpointRecord, PathVersion, ReviewFile } from "./model.ts";

export function validReview(files: unknown, proven: readonly string[]): files is readonly ReviewFile[] {
	if (!Array.isArray(files) || (!files.length && proven.length > 0)) return false;
	const known = new Set(proven);
	return files.every((file, i) => file && typeof file === "object" &&
		Object.keys(file).filter((k) => k !== "prior").sort().join(":") === "afterNonce:beforeNonce:head:path:stamp:status" &&
		(file.prior === undefined || validWriteToken(file.prior)) &&
		typeof file.path === "string" && file.path !== "." && !known.has(file.path) && (!i || files[i - 1].path < file.path) &&
		["新增", "修改", "删除"].includes(file.status) && typeof file.stamp === "string" && !!file.stamp &&
		validWriteToken(file.head) && validWriteToken("absent:" + file.beforeNonce) && validWriteToken("absent:" + file.afterNonce));
}

/** 决定绑定原检查点的完整校验和；不替换原条目，游标和其他轮次仍引用同一个 ID。 */
export function reviewDecision(cp: CheckpointRecord, versions: readonly PathVersion[]) {
	const payload = { checkpointId: cp.checkpointId, source: cp.checksum, versions };
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}

export function applyDecision(cp: CheckpointRecord, value: unknown): CheckpointRecord {
	if (!cp.review || !value || typeof value !== "object" || !("versions" in value) || !Array.isArray(value.versions)) return cp;
	const versions: PathVersion[] = value.versions;
	if (!validWriteVersions(versions, versions.map((v) => v?.path)) ||
		canonicalJson(value) !== canonicalJson(reviewDecision(cp, versions))) return cp;
	const available = new Map(cp.review.map((file) => [file.path, file]));
	for (const version of versions) {
		const file = available.get(version.path);
		if (!file || (version.before !== file.prior && !version.before.endsWith(":" + file.beforeNonce)) ||
			!version.after.endsWith(":" + file.afterNonce) ||
			version.before.startsWith("absent:") !== (file.status === "新增") ||
			version.after.startsWith("absent:") !== (file.status === "删除")) return cp;
		available.delete(version.path);
	}
	const skipped = available.size;
	const unverifiedCount = (cp.unverifiedCount ?? 0) + skipped;
	const { review: _review, reviewOptional: _optional, checksum: _checksum, ...original } = cp;
	const writeVersions = [...(cp.writeVersions ?? []), ...versions].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	const payload = { ...original, ...(versions.length ? { writeScope: "manual-files-v1" as const } : {}),
		writeVersions, changedPaths: writeVersions.map((v) => v.path),
		...(unverifiedCount ? { unverifiedCount } : {}) };
	return { ...payload, checksum: checksum(canonicalJson(payload)) };
}
