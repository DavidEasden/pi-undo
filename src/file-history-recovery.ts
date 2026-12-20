import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { assertJournalState, assertOperationDescriptor, canonicalJson, checksum } from "./encoding.ts";
import { loadRecoveryBoundary } from "./preserved-recovery.ts";
import { hasValidPlanDigest } from "./restore-plan.ts";
import { directoryNames, recheckFile, regularFile } from "./storage-maintenance.ts";

import { optionalNames, RepackOnly } from "./file-history-plan.ts";

/** 只识别已移出活动事务目录的保留现场备份。备份只增加保护范围，不能授权精简。 */
export async function recoveryBinding(root: string, lossless: boolean, protect: Set<string>) {
	const stamps: string[][] = [];
	const names = async (path: string) => {
		const entries = (await optionalNames(join(root, path))).sort();
		if (entries.length && path === "worktree-receipts") throw new Error("有恢复、物化或工作树依赖");
		if (entries.length && !lossless) throw new RepackOnly("有恢复、物化或工作树依赖");
		return entries;
	};
	const record = async (file: string) => {
		const s = await regularFile(file);
		if (s.nlink !== 1n) throw new Error("恢复依赖含有链接");
		stamps.push([file, s.dev, s.ino, s.ctimeNs, s.size].map(String));
		return s;
	};
	const json = async (file: string) => {
		const s = await record(file);
		if (s.size > 32n * 1024n ** 2n) throw new Error("恢复记录过大");
		const value = JSON.parse(await readFile(file, "utf8"));
		await recheckFile(file, s);
		return value;
	};
	const id = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
	await names("worktree-receipts");
	for (const session of await names("checkpoint-after")) {
		const dir = join(root, "checkpoint-after", session);
		if (!id(session)) throw new Error("物化会话无效");
		for (const file of (await directoryNames(dir)).sort()) {
			const { checksum: digest, ...item } = await json(join(dir, file));
			if (item.schemaVersion !== 1 || !id(item.checkpointChecksum) || file !== checksum(item.checkpointChecksum) + ".json" ||
				!id(item.beforeManifestId) || !id(item.afterManifestId) || digest !== checksum(canonicalJson(item))) {
				throw new Error("物化索引无法核验");
			}
			protect.add(item.beforeManifestId);
			protect.add(item.afterManifestId);
		}
	}
	const boundaries = new Set(await names("recovery-boundaries"));
	const backups = await names("recovery-backup");
	const pending = new Set(backups.length ? await optionalNames(join(root, "transactions")) : []);
	for (const name of backups) {
		const dir = join(root, "recovery-backup", name), tx = join(dir, "transaction");
		const entries = await directoryNames(dir);
		const files = (await directoryNames(tx)).sort();
		const rec = await json(join(dir, "recovery.json"));
		const d = assertOperationDescriptor(await json(join(tx, "descriptor.json")));
		const state = assertJournalState(await json(join(tx, "state.json")));
		const plan = await json(join(tx, "restore-plan.json")), marker = await json(join(tx, "preserve-current.json"));
		const identity = d.sessionIdentity, boundary = checksum(canonicalJson(identity)) + ".json";
		if (pending.has(d.opId) || !name.startsWith(d.opId) || !/^-preserved-[a-zA-Z0-9]{6}$/.test(name.slice(d.opId.length)) ||
			rec.schemaVersion !== 1 || rec.opId !== d.opId || rec.strategy !== "preserve_current" || rec.reason !== "session_leaf_mismatch" ||
			!Array.isArray(rec.files) || canonicalJson(rec.sessionIdentity) !== canonicalJson(identity) || dirname(identity.path) !== dirname(root) ||
			state.opId !== d.opId || state.descriptorChecksum !== d.checksum ||
			(state.phase !== "RECOVERY_REQUIRED" && state.phase !== "APPLYING") ||
			!hasValidPlanDigest(plan) || plan.planDigest !== d.planDigest || plan.currentManifestId !== d.rollbackManifestId ||
			plan.targetManifestId !== d.targetManifestId || !boundaries.delete(boundary) ||
			canonicalJson(marker) !== canonicalJson({ schemaVersion: 1, opId: d.opId, descriptorChecksum: d.checksum })) {
			throw new Error("恢复备份与原事务或边界不匹配");
		}
		await record(join(root, "recovery-boundaries", boundary));
		const through = await loadRecoveryBoundary(root, identity);
		const expected = new Set(["recovery.json", "session.jsonl.backup", "transaction"]);
		for (const [i, item] of rec.files.entries()) {
			for (const [file, valid] of [[item.contentFile, `file-${i}.backup`], [item.relocatedFile, `artifact-${i}.preserved`]]) {
				if (file === undefined) continue;
				if (file !== valid) throw new Error("恢复备份文件名无效");
				expected.add(file);
				await record(join(dir, file));
			}
		}
		if (entries.length !== expected.size || entries.some(f => !expected.has(f))) throw new Error("恢复备份文件集合不符");
		for (const file of files) {
			if (["descriptor.json", "state.json", "restore-plan.json", "preserve-current.json"].includes(file)) continue;
			if (!["durable-pack-v1.bin", "mutations.jsonl", "native-request-v1.json"].includes(file)) throw new Error("未知恢复事务文件");
			await record(join(tx, file));
		}
		protect.add(d.targetManifestId);
		protect.add(d.rollbackManifestId);
		// 备份日志可能比当前分支多出检查点；绝不只看活动游标或当前 JSONL。
		const log = join(dir, "session.jsonl.backup"), stat = await record(log);
		const stream = createReadStream(log, { encoding: "utf8" });
		const lines = createInterface({ input: stream, crlfDelay: Infinity });
		let header = false, last: string | null = null;
		try {
			for await (const line of lines) {
				const row = JSON.parse(line);
				if (!header) {
					const { id, timestamp, cwd } = row;
					if (row.type !== "session" || checksum(canonicalJson({ id, timestamp, cwd })) !== identity.headerChecksum) {
						throw new Error("备份会话头不匹配");
					}
					header = true;
					continue;
				}
				if (row.type === "session" || typeof row.id !== "string") throw new Error("备份会话记录无效");
				last = row.id;
				if (row.type === "custom" && row.customType?.startsWith("pi-undo:")) {
					for (const key of line.match(/[a-f0-9]{64}/g) ?? []) protect.add(key);
				}
			}
		} finally { lines.close(); stream.destroy(); }
		if (!header || last !== through) throw new Error("备份与恢复边界不匹配");
		await recheckFile(log, stat);
	}
	if (boundaries.size) throw new Error("存在无法核验的恢复边界");
	return checksum(canonicalJson(stamps));
}
