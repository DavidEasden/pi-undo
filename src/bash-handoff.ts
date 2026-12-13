import { randomUUID } from "node:crypto";
import { checksum } from "./encoding.ts";
import type { PathVersion } from "./model.ts";
import type { FileImage } from "./session-file-writes.ts";

/** 共享租约只交换文件戳、摘要和版本号。文件内容留在执行者内存中。 */
export interface BashLaunch extends PathVersion {
	readonly head: string | null;
	readonly stamp: string;
	readonly mode: number | null;
	readonly append?: { size: number; digest: string };
}
export interface BashSlot {
	key: string;
	target: string;
	peer?: string | null;
	launch?: BashLaunch;
	handed?: number;
	previous?: { stamp: string; head: string };
	appendPeer?: BashLaunch;
	combined?: { stamp: string; head: string };
}
export interface BashSample { stamp: string; mode: number; combinedBytes?: Buffer }
export interface BashProof {
	launch: BashLaunch;
	mode: number;
	handed: boolean;
	publish?: BashLaunch;
	combined?: { before: Buffer; after: Buffer };
}

export function planBashWrite(path: string, stamp: string, image: FileImage | null, bytes: Buffer, head?: string, append?: Buffer): BashLaunch {
	const digest = image ? checksum(image.bytes) : "absent";
	const before = head?.startsWith(digest + ":") ? head : digest + ":" + randomUUID();
	const after = image?.bytes.equals(bytes) ? before : checksum(bytes) + ":" + randomUUID();
	return { path, stamp, mode: image?.mode ?? null, head: head ?? null, before, after,
		...(append?.length ? { append: { size: append.length, digest: checksum(append) } } : {}) };
}

/** > 和 >> 不替换已有 inode。不能只凭最终内容一致认领另一个进程换入的文件。 */
export function follows(launch: BashLaunch, stamp: string, mode: number) {
	if (launch.stamp === stamp || stamp.endsWith("/absent")) return false;
	const [parent, file] = launch.stamp.split("/"), [nextParent, next] = stamp.split("/");
	return parent === nextParent && (file === "absent" || (launch.mode === mode &&
		file.split(":", 3).join(":") === next.split(":", 3).join(":")));
}

/** 两条 >> 从同一版本出发。只接受恰好一种顺序能解释原文和两段连续完整的后缀。 */
export function splitAppends(mine: BashLaunch, other: BashLaunch, bytes: Buffer) {
	if (!mine.append || !other.append) return;
	const size = bytes.length - mine.append.size - other.append.size;
	if (size < 0 || !(mine.mode === null ? size === 0 : mine.before.startsWith(checksum(bytes.subarray(0, size)) + ":"))) return;
	const matches = (a: BashLaunch, b: BashLaunch) => {
		const end = size + a.append!.size;
		return a.after.startsWith(checksum(bytes.subarray(0, end)) + ":") &&
			a.append!.digest === checksum(bytes.subarray(size, end)) && b.append!.digest === checksum(bytes.subarray(end));
	};
	const first = matches(mine, other);
	if (first === matches(other, mine)) return;
	const [a, b] = first ? [mine, other] : [other, mine];
	const last = { ...b, path: mine.path, before: a.after, after: checksum(bytes) + b.after.slice(b.after.indexOf(":")) };
	return { launch: first ? mine : last, last,
		combined: first ? undefined : { before: bytes.subarray(0, size + a.append!.size), after: bytes } };
}

/** 只匹配恰好两条声明过同一目标的重定向。第三方或不透明脚本参与时不猜顺序。 */
export function pairSlots(slots: BashSlot[], other: BashSlot[], targets: string[] | null, id: string) {
	for (const slot of slots) {
		if (targets && !targets.includes(slot.key)) continue;
		const peer = other.find((s) => s.key === slot.key && s.target === slot.target);
		slot.peer = slot.peer === undefined && peer && peer.peer !== null ? id : null;
	}
}
