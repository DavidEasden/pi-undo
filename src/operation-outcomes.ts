import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { writeJsonAtomic } from "./atomic-fs.ts";
import type { OperationResult } from "./controller.ts";
import type { WorkspaceLock } from "./workspace-lock.ts";

function counters() {
	return { files: 0, partial: 0, retainedOnly: 0, versionOnly: 0, sessionOnly: 0, failed: 0, changedFiles: 0, retainedItems: 0 };
}

/** 本地定长计数；不保存路径、正文、提示词或逐次事件。等待确认不算一次失败的撤销。 */
export async function recordOperationOutcome(lock: WorkspaceLock, file: string, action: "undo" | "redo", result: OperationResult) {
	if (["noop", "busy", "review_required", "operation_cancelled"].includes(result.code)) return;
	await lock.withLock("outcomes:" + file, async () => {
		const summary = { schemaVersion: 1, undo: counters(), redo: counters() };
		const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(error => {
			if (error.code !== "ENOENT") throw error;
		});
		if (handle) {
			try {
				const stat = await handle.stat();
				if (!stat.isFile() || stat.size > 4096) return;
				const data = JSON.parse(await handle.readFile("utf8"));
				if (data.schemaVersion !== 1) return;
				for (const side of ["undo", "redo"] as const) {
					for (const key of Object.keys(summary[side]) as (keyof ReturnType<typeof counters>)[]) {
						const value = data[side]?.[key];
						if (!Number.isSafeInteger(value) || value < 0) return;
						summary[side][key] = value;
					}
				}
			} finally { await handle.close(); }
		}
		const count = summary[action];
		if (result.code !== "ok") count.failed++;
		else {
			if (result.retainedFiles) count[result.changedFiles ? "partial" : "retainedOnly"]++;
			else if (result.changedFiles) count.files++;
			else count[result.versionOnly ? "versionOnly" : "sessionOnly"]++;
			count.changedFiles += result.changedFiles;
			count.retainedItems += result.retainedFiles ?? 0;
		}
		await writeJsonAtomic(file, summary);
	}, { deadlineMs: Date.now() + 100, label: "操作统计锁" });
}
