import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { FilesystemSnapshotStore } from "../src/filesystem-snapshot-store.ts";
import { FilesystemDiscovery } from "../src/filesystem-workspace.ts";
import { deduplicateSessions } from "../src/global-history-dedup.ts";
import type { ManifestId } from "../src/model.ts";
import { RootDiscovery } from "../src/root-discovery.ts";
import { SnapshotStore } from "../src/snapshot-store.ts";
import { volumeCapabilities } from "../src/volume-capabilities.ts";
import { createTempRoot } from "./pi-sdk.fixture.ts";

// 只测临时目录所在卷。du 不能扣除共享区间；只有 ext4 的硬链接场景按实际分配量断言。
const expected = process.env.PI_UNDO_VOLUME_BENCH;
describe.skipIf(expected !== "1" && expected !== "ntfs")("跨会话基线占用与并发维护耗时", () => {
	it.for(["files", "git"])("%s 三个会话保存同一份 16 MiB 数据", { timeout: 120_000 }, async (backend, ctx) => {
		const { root, sessionDir } = await createTempRoot();
		const volume = await volumeCapabilities(sessionDir);
		// Windows CI 的本地临时盘预期为 NTFS，助手未加载或能力探测失败不能悄悄跳过。
		if (expected === "ntfs") expect(volume).toMatchObject({ name: "ntfs", sharing: "link" });
		if (volume.sharing === "none") return ctx.skip();
		const data = randomBytes(16 * 1024 ** 2);
		const used = () => volume.name === "ext4" ? Number(execFileSync("du", ["-sB1", sessionDir], { encoding: "utf8" }).split(/\s/)[0]) : undefined;
		const group: { open: () => SnapshotStore; store: SnapshotStore; topology: Awaited<ReturnType<RootDiscovery["discover"]>>;
			id: ManifestId; blob: string; cwd: string; dir: string; path: string }[] = [];
		for (const name of ["a", "b", "c"]) {
			const cwd = join(root, name), dir = join(sessionDir, "--" + name + "--", ".pi-undo");
			await mkdir(dir, { recursive: true }); await mkdir(cwd);
			await writeFile(join(cwd, "input"), data);
			const discovery = backend === "files" ? new FilesystemDiscovery() : new RootDiscovery();
			ctx.onTestFinished(() => discovery.dispose());
			const open = () => discovery instanceof FilesystemDiscovery ? new FilesystemSnapshotStore(dir, discovery, sessionDir)
				: new SnapshotStore({ storeRoot: dir, discovery, sessionsRoot: sessionDir });
			const store = open(), topology = await discovery.discover(cwd);
			const id = (await store.capture(topology)).manifestId;
			const blob = (await store.listTree(id, "."))[0]!.blobId!;
			const stores = join(dir, backend === "files" ? "files-v1" : "", "stores");
			const db = join(stores, (await readdir(stores))[0]!);
			const path = backend === "files" ? join(db, "blobs", blob)
				: join(db, "roots", (await readdir(join(db, "roots")))[0]!, "git", "objects", blob.slice(0, 2), blob.slice(2));
			group.push({ open, store, topology, id, blob, cwd, dir, path });
		}
		const inodes = () => Promise.all(group.map(async item => (await lstat(item.path, { bigint: true })).ino));
		const before = used(), previous = await inodes();
		expect(new Set(previous).size).toBe(3);
		const start = performance.now();
		await Promise.all(group.map(item => item.store.maintain(item.topology, async () => true)));
		const ms = Math.round(performance.now() - start), after = used(), current = await inodes();
		console.log(JSON.stringify({ backend, volume: volume.name, before, after, ms }));
		if (before !== undefined && after !== undefined) expect(after).toBeLessThan(before * 0.4);
		expect(new Set(current).size).toBe(volume.sharing === "link" ? 1 : 3);
		// 对克隆卷，单凭 inode 无法证明共享了多少物理块，只要求可读和安全回退。
		if (volume.sharing === "link") expect(await deduplicateSessions(sessionDir, false, () => true)).toContain("预计可共享 0 个对象");
		for (const item of group.slice(0, 2)) await rm(dirname(item.dir), { recursive: true });
		const last = group[2]!, fresh = last.open();
		await writeFile(join(last.cwd, "input"), "新内容");
		await fresh.assertComplete(last.id);
		expect(Buffer.from(await fresh.readBlob(last.id, ".", last.blob, "input")).equals(data)).toBe(true);
	});
});
