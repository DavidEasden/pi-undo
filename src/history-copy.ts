import { constants } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname } from "node:path";

import { nativeHistory } from "./native-history.ts";
import { onApfs } from "./platform-fs.ts";

export async function cloneHistory(original: string, target: string) {
	if (await onApfs(original)) {
		// APFS 禁止按普通复制打散原有共享块。
		if (!await nativeHistory("clone-directory-v1", dirname(target), original, target)) throw new Error("缺少 APFS 整库克隆能力");
		return;
	}
	await cp(original, target, { recursive: true, force: false, errorOnExist: true,
		preserveTimestamps: true, mode: constants.COPYFILE_FICLONE });
}
