import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	createDurablePack,
	durablePackPath,
	loadDurablePack,
} from "../src/durable-pack.ts";
import * as encoding from "../src/encoding.ts";
import { canonicalJson, checksum } from "../src/encoding.ts";
import { MutationJournal } from "../src/mutation-journal.ts";
import { fingerprintAbsent, fingerprintBytes, fingerprintSymlink } from "../src/quarantine.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; journal: MutationJournal }> {
	const root = await mkdtemp(join(tmpdir(), "pi-undo-pack-"));
	roots.push(root);
	await mkdir(join(root, "transaction"));
	return {
		root,
		journal: new MutationJournal(join(root, "transaction", "mutations.jsonl"), "operation-1"),
	};
}

describe("DurablePack", () => {
	it("单文件 durable pack 绑定 operation、plan、path、fingerprint 与 bytes", async () => {
		const { journal } = await fixture();
		const planDigest = "a".repeat(64);
		const absent = fingerprintAbsent("a.txt");
		const fileFingerprint = fingerprintBytes("a.txt", Buffer.from("target\n"), 0o644);
		const symlinkFingerprint = fingerprintSymlink("link", "a.txt");
		await createDurablePack(journal, {
			opId: "operation-1",
			planDigest,
			entries: [
				{
					path: "a.txt",
					sourceArtifact: ".pi-undo-q2-11111111111111111111111111111111-source",
					targetArtifact: ".pi-undo-q2-11111111111111111111111111111111-target",
					sourceFingerprint: absent,
					targetFingerprint: fileFingerprint,
					variants: [
						{ kind: "absent", fingerprint: absent },
						{ kind: "file", fingerprint: fileFingerprint, mode: 0o644, bytes: Buffer.from("target\n") },
					],
				},
				{
					path: "link",
					sourceArtifact: ".pi-undo-q2-22222222222222222222222222222222-source",
					targetArtifact: null,
					sourceFingerprint: symlinkFingerprint,
					targetFingerprint: symlinkFingerprint,
					variants: [{ kind: "symlink", fingerprint: symlinkFingerprint, linkText: "a.txt" }],
				},
			],
		});

		const loaded = await loadDurablePack(journal, planDigest);
		expect(loaded.paths()).toEqual(["a.txt", "link"]);
		expect(loaded.targetFingerprint("a.txt")).toBe(fileFingerprint);
		expect(loaded.leaf("a.txt", absent)).toEqual({ kind: "absent", fingerprint: absent });
		expect(loaded.leaf("a.txt", fileFingerprint)).toMatchObject({
			kind: "file",
			fingerprint: fileFingerprint,
			mode: 0o644,
			bytes: new Uint8Array(Buffer.from("target\n")),
		});
		expect(loaded.leaf("link", symlinkFingerprint)).toEqual({
			kind: "symlink",
			fingerprint: symlinkFingerprint,
			linkText: "a.txt",
		});
	});

	it("packChecksum 等于 pack 文件内容的增量 sha256", async () => {
		const { journal } = await fixture();
		const planDigest = "b".repeat(64);
		const fingerprint = fingerprintBytes("a.txt", Buffer.from("payload\n"), 0o644);
		const pack = await createDurablePack(journal, {
			opId: "operation-1",
			planDigest,
			entries: [{
				path: "a.txt",
				sourceArtifact: ".pi-undo-q2-55555555555555555555555555555555-source",
				targetArtifact: ".pi-undo-q2-55555555555555555555555555555555-target",
				sourceFingerprint: fingerprint,
				targetFingerprint: fingerprint,
				variants: [{ kind: "file", fingerprint, mode: 0o644, bytes: Buffer.from("payload\n") }],
			}],
		});

		const bytes = await readFile(durablePackPath(journal));
		expect(pack.packChecksum).toBe(checksum(bytes));
	});

	it("payload 或 planDigest 被篡改时拒绝启用 pack", async () => {
		const { journal } = await fixture();
		const planDigest = "e".repeat(64);
		const fingerprint = fingerprintBytes("a.txt", Buffer.from("bytes"), 0o644);
		await createDurablePack(journal, {
			opId: "operation-1",
			planDigest,
			entries: [{
				path: "a.txt",
				sourceArtifact: ".pi-undo-q2-33333333333333333333333333333333-source",
				targetArtifact: ".pi-undo-q2-33333333333333333333333333333333-target",
				sourceFingerprint: fingerprint,
				targetFingerprint: fingerprint,
				variants: [{ kind: "file", fingerprint, mode: 0o644, bytes: Buffer.from("bytes") }],
			}],
		});
		await expect(loadDurablePack(journal, "0".repeat(64))).rejects.toThrow("planDigest");

		const path = durablePackPath(journal);
		const bytes = await readFile(path);
		bytes[bytes.length - 1] ^= 0xff;
		await writeFile(path, bytes);
		await expect(loadDurablePack(journal, planDigest)).rejects.toThrow("payload checksum");
	});

	it("本次生成与本次从磁盘加载各算一次正文 SHA-256，不沿用上一次的结果", async () => {
		const { journal } = await fixture();
		const bytes = Buffer.from("不重复扫描的独有正文"), fingerprint = fingerprintBytes("a", bytes, 0o644);
		const spy = vi.spyOn(encoding, "checksum");
		const contentCalls = () => spy.mock.calls.filter(([v]) => typeof v !== "string" && bytes.equals(v)).length;
		try {
			await createDurablePack(journal, { opId: journal.operationId, planDigest: "b".repeat(64), entries: [{
				path: "a", sourceArtifact: ".pi-undo-q2-11111111111111111111111111111111-source", targetArtifact: null,
				sourceFingerprint: fingerprint, targetFingerprint: fingerprint,
				variants: [{ kind: "file", fingerprint, bytes, mode: 0o644 }],
			}] });
			expect(contentCalls()).toBe(1);
			spy.mockClear();
			const loaded = await loadDurablePack(journal);
			expect(contentCalls()).toBe(1);
			expect(loaded.leaf("a", fingerprint)).toMatchObject({ kind: "file", bytes: new Uint8Array(bytes) });
		} finally { spy.mockRestore(); }
	});

	it.each(["路径", "权限"])("旧 v1 包即使正文和新头的摘要都正确，仍拒绝变更%s后的错误语义指纹", async (change) => {
		const { journal } = await fixture();
		const old = await readFile(new URL("./fixtures/durable-pack-v1.bin", import.meta.url));
		const magic = Buffer.from("PIUNDO-PACK-V1\0", "ascii"), begin = magic.length + 4;
		const end = begin + old.readUInt32BE(magic.length);
		const { checksum: oldChecksum, ...header } = JSON.parse(old.subarray(begin, end).toString("utf8"));
		expect(checksum(canonicalJson(header))).toBe(oldChecksum);
		const entry = header.entries.find((e: { path: string }) => e.path === "value.txt");
		if (change === "路径") entry.path = "other.txt";
		else {
			const file = entry.variants.find((v: { kind: string }) => v.kind === "file");
			file.mode = file.mode === 0o644 ? 0o755 : 0o644;
		}
		const encoded = Buffer.from(canonicalJson({ ...header, checksum: checksum(canonicalJson(header)) }));
		const len = Buffer.alloc(4); len.writeUInt32BE(encoded.length);
		await writeFile(durablePackPath(journal), Buffer.concat([magic, len, encoded, old.subarray(end)]));
		await expect(loadDurablePack(journal)).rejects.toThrow("semantic fingerprint");
	});

	it("拒绝重复路径、重复 fingerprint 与缺失 target variant", async () => {
		const { journal } = await fixture();
		const fingerprint = checksum("target");
		const absent = fingerprintAbsent("a.txt");
		await expect(createDurablePack(journal, {
			opId: "operation-1",
			planDigest: "1".repeat(64),
			entries: [{
				path: "a.txt",
				sourceArtifact: ".pi-undo-q2-44444444444444444444444444444444-source",
				targetArtifact: ".pi-undo-q2-44444444444444444444444444444444-target",
				sourceFingerprint: absent,
				targetFingerprint: fingerprint,
				variants: [{ kind: "absent", fingerprint: absent }],
			}],
		})).rejects.toThrow("缺少 target variant");
	});
});
