import { realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import { sanitizeDisplayText } from "./diff-view.ts";
import { canonicalJson, checksum } from "./encoding.ts";
import { withFileHistory, type MigrationResult } from "./file-history-migration.ts";
import { optionalNames, RepackOnly } from "./file-history-plan.ts";
import { checkOperation, reportOperationProgress, rethrowOperationFailure } from "./operation-context.ts";
import { activeStores } from "./orphaned-history.ts";
import { bytes, directoryNames } from "./storage-maintenance.ts";

interface Candidate {
	project: string;
	store: string;
	lossless: boolean;
	result: MigrationResult;
}

function label(project: string, store?: string) {
	return sanitizeDisplayText(project, 140) + (store ? " / " + store.slice(0, 12) : "");
}

function reason(error: unknown) {
	rethrowOperationFailure(error);
	checkOperation();
	return error instanceof Error ? sanitizeDisplayText(error.message, 120) : "核验失败";
}

/** 预演不缓存计划或暂存库。确认时重新生成整批候选，随后在各库锁内再核验单库确认码。 */
export async function compactSessions(sessionsRoot: string, registry: string, originRoot: string, execute: boolean, confirmation?: string) {
	if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("旧历史换库需要 macOS 或 Linux 的原子目录交换");
	const sessions = join(await realpath(dirname(sessionsRoot)), "sessions");
	return withFileHistory(sessions, registry, true, async (roots, run) => {
		const active = await activeStores(registry);
		const candidates: Candidate[] = [];
		const skipped: string[] = [];
		let busy = 0;
		for (const [index, root] of roots.sort().entries()) {
			checkOperation();
			const project = relative(sessions, dirname(root)).split(sep).join("/");
			if (root === originRoot || active.has(checksum(root))) { busy++; continue; }
			reportOperationProgress(`核验旧会话 ${index + 1}/${roots.length}`);
			let names: string[];
			try {
				const pending = (await directoryNames(root)).filter(n => n.startsWith(".file-history-"));
				if (pending.length) throw new Error("保留待核验的隔离库 " + pending[0]);
				names = (await optionalNames(join(root, "stores"))).filter(n => n !== ".DS_Store").sort();
				if (names.some(n => !/^[a-f0-9]{64}$/.test(n))) throw new Error("有未知库或暂存目录");
			} catch (error) { skipped.push(label(project) + "：" + reason(error)); continue; }
			for (const store of names) {
				checkOperation();
				const request = { project, store, action: "preview" as const };
				try {
					// 只有已识别的恢复依赖、基线索引或无配对检查点才可改试无损模式，数据损坏不能降级通过。
					const result = await run(request).catch(error => {
						if (!(error instanceof RepackOnly)) throw error;
						return run({ ...request, lossless: true });
					});
					candidates.push({ project, store, lossless: !!result.packed, result });
				} catch (error) { skipped.push(label(project, store) + "：" + reason(error)); }
			}
		}
		checkOperation();
		const code = checksum(canonicalJson(["session-compact-v1", sessions,
			candidates.map(c => [c.project, c.store, c.lossless, c.result.code])])).slice(0, 24);
		const apply = execute && candidates.length > 0 && confirmation === code;
		const lines: string[] = [];
		let saved = 0, migrated = 0, packed = 0;
		for (const [index, candidate] of candidates.entries()) {
			checkOperation();
			const { project, store, lossless } = candidate;
			let { result } = candidate;
			if (apply) {
				reportOperationProgress(`压缩旧会话 ${index + 1}/${candidates.length}`);
				try {
					result = await run({ project, store, lossless, action: "apply", confirm: result.code });
				} catch (error) {
					lines.push(`${label(project, store)} 未完成：${reason(error)}。请检查 .file-history-${result.code}，保留隔离库。`);
					break;
				}
			}
			saved += result.before - result.after;
			if (lossless) packed++; else migrated++;
			lines.push(`${label(project, store)} · ${lossless ? "无损重打包" : "逐文件迁移"}${result.operations ? `（操作日志 ${result.operations} 份）` : ""} · ${bytes(result.before)} → ${bytes(result.after)}`);
		}
		const count = migrated + packed;
		const summary = `旧会话压缩${apply ? `已完成 ${count}/${candidates.length} 库` : "预演"} · 逐文件迁移 ${migrated} 库 · 无损重打包 ${packed} 库 · ${apply ? "" : "预计"}逻辑减少 ${bytes(saved)}`;
		return [execute && !apply && "确认码不匹配或候选已变化，未执行压缩。", summary, ...lines,
			`跳过在用目录 ${busy} 个，其他跳过 ${skipped.length} 项。`, ...skipped.slice(0, 8),
			skipped.length > 8 && `另有 ${skipped.length - 8} 项未列出。`,
			!apply && !count && "没有可压缩的旧 Git 快照库。请关闭目标项目的窗口，从其他工作区运行。",
			!apply && count && "确认后逐库替换并清除原库，未变文件的旧副本将不再保留。请先备份会话并暂停其他窗口写入。",
			!apply && count && `/undo-compact --confirm ${code}`,
		].filter(Boolean).join("\n");
	});
}
