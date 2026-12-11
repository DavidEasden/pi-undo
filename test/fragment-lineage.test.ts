import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checksum } from "../src/encoding.ts";
import { FragmentLineage, type OriginReader, type OriginWrite } from "../src/fragment-lineage.ts";
import type { ManifestId, PathVersion } from "../src/model.ts";
import type { FileImage } from "../src/session-file-writes.ts";

const image = (text: string): FileImage => ({ bytes: Buffer.from(text), mode: 0o100644 });
const version = (text: string) => checksum(text) + ":" + randomUUID();
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "pi-undo-lineage-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function history(initial: string) {
	let store = new FragmentLineage(root), live = initial, head = version(initial);
	const pairs = new Map<string, readonly [FileImage, FileImage]>();
	const read: OriginReader = async w => pairs.get(w.after);
	return {
		get text() { return live; },
		async write(text: string) {
			const after = version(text);
			const edge: OriginWrite = { path: "X", before: head, after, workspace: root, root, backend: "files",
				left: checksum(live) as ManifestId, right: checksum(text) as ManifestId };
			await store.register(edge);
			pairs.set(after, [image(live), image(text)]);
			live = text; head = after;
			return edge;
		},
		async toggle(write: PathVersion, action: "undo" | "redo") {
			const edge = action === "undo" ? { path: write.path, before: write.after, after: write.before } : write;
			const result = await store.resolve(edge, action, head, image(live), read);
			if (!result?.bytes) return false;
			live = result.bytes.toString(); head = version(live);
			await store.select(head, result.selection);
			store = new FragmentLineage(root);
			return true;
		},
		forget(write: PathVersion) { pairs.delete(write.after); },
	};
}

describe("重叠片段的来源链", () => {
	it("三次覆盖可以按任意次序反复切换，覆盖期间的撤销不必修改可见内容", async () => {
		const h = history("x=A"), writes = [], active = [true, true, true];
		for (const v of ["B", "C", "D"]) writes.push(await h.write("x=" + v));
		for (const i of [1, 0, 2, 1, 2, 0, 1, 2, 0, 0, 2, 1]) {
			expect(await h.toggle(writes[i]!, active[i] ? "undo" : "redo")).toBe(true);
			active[i] = !active[i];
			expect(h.text).toBe("x=" + (["B", "C", "D"][active.lastIndexOf(true)] ?? "A"));
		}
	});
	it("在停用旧写入的现场又写一轮，后续撤销不能令已停用层重新生效", async () => {
		const h = history("A"), b = await h.write("B"), c = await h.write("C");
		expect(await h.toggle(b, "undo")).toBe(true);
		const d = await h.write("D");
		expect(await h.toggle(c, "undo")).toBe(true); expect(h.text).toBe("D");
		expect(await h.toggle(d, "undo")).toBe(true); expect(h.text).toBe("A");
		expect(await h.toggle(b, "redo")).toBe(true); expect(h.text).toBe("B");
	});
	it("较长的文件历史只回读当前片段所需的区间；丢失原快照则不猜", async () => {
		const h = history("0");
		for (let i = 0; i < 40; i++) await h.write(String(i + 1));
		const a = await h.write("A"), b = await h.write("B");
		expect(await h.toggle(a, "undo")).toBe(true); expect(h.text).toBe("B");
		h.forget(a);
		expect(await h.toggle(b, "undo")).toBe(false); expect(h.text).toBe("B");
	});
});
