import { constants } from "node:fs";
import { cp, link, lstat } from "node:fs/promises";
import { basename, dirname, relative } from "node:path";

import { fsyncDirectory } from "./atomic-fs.ts";
import { managedSlot } from "./object-pool.ts";

import { nativeHistory } from "./native-history.ts";
import { logicalPath, onApfs } from "./platform-fs.ts";

export async function cloneHistory(original: string, target: string) {
	if (await onApfs(original)) {
		// APFS 禁止按普通复制打散原有共享块。
		if (!await nativeHistory("clone-directory-v1", dirname(target), original, target)) throw new Error("缺少 APFS 整库克隆能力");
		return;
	}
	// 仅同一私有根的正式换库保留池链接；系统临时目录中的预演仍是独立副本。
	const local = logicalPath(relative(dirname(dirname(original)), target));
	const replacing = /^\.file-history-[0-9a-f]{24}\/stores\/[a-f0-9]{64}$/.test(local) && basename(target) === basename(original);
	const changed = new Set<string>();
	await cp(original, target, { recursive: true, force: false, errorOnExist: true,
		preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
		async filter(from, to) {
			if (!replacing || !/^[a-f0-9]{38}$/.test(basename(from))) return true;
			const stat = await lstat(from, { bigint: true });
			if (stat.nlink === 1n) return true;
			const slot = await managedSlot(from, stat);
			if (!slot) throw new Error("换库源不是已登记的共享对象");
			await link(from, to);
			if (await managedSlot(to, await lstat(to, { bigint: true })) !== slot) throw new Error("换库共享对象身份已变化");
			changed.add(dirname(to));
			return false;
		},
	});
	for (const dir of changed) await fsyncDirectory(dir);
}
