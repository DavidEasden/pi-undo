import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { withFileHistory, type Request } from "../src/file-history-migration.ts";
export type { Request } from "../src/file-history-migration.ts";

/** 离线入口仍保留隔离库，供手工核对、回滚或收尾。 */
export async function migrateHistories(sessions: string, requests: Request[]) {
	return withFileHistory(sessions, join(dirname(sessions), "pi-undo-workspaces-v1"), false, async (_roots, run) => {
		const results = [];
		for (const request of requests) {
			const { project } = request;
			try {
				results.push({ project, ...await run(request) });
			} catch (error) {
				results.push({ project, error: error instanceof Error ? error.message : "离线核验失败" });
			}
		}
		return results;
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [sessions, project, action = "preview", ...args] = process.argv.slice(2);
	const confirm = action === "preview" ? undefined : args.shift();
	const lossless = args.at(-1) === "--lossless";
	if (lossless) args.pop();
	const [option, store] = args;
	if (!sessions || !project || (args.length && (option !== "--store" || args.length !== 2))) {
		throw new Error("用法：migrate-file-history.ts <sessions> <项目相对目录> [preview|apply|rollback|finalize] [确认码] [--store 库ID [--lossless]]");
	}
	const [result] = await migrateHistories(resolve(sessions), [{ project, action: action as Request["action"], confirm, store, lossless }]);
	console.log(JSON.stringify(result));
	if ("error" in result!) process.exitCode = 1;
}
