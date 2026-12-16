import { appendFile, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SessionlessSession } from "../src/sessionless-session.ts";

const temporaryRoots: string[] = [];

async function fixture(): Promise<{ root: string; workspace: string; privateRoot: string }> {
	const root = await mkdtemp(join(tmpdir(), "pi-undo-sessionless-store-"));
	temporaryRoots.push(root);
	const workspace = join(root, "workspace");
	const privateRoot = join(root, "private");
	await mkdir(workspace, { recursive: true });
	return { root, workspace, privateRoot };
}

function manager(entries: unknown[]) {
	let leafId: string | null = null;
	return {
		entries,
		getEntries: () => entries,
		getLeafId: () => leafId,
		getLeafEntry: () => entries.find((entry: any) => entry.id === leafId),
		getEntry: (id: string) => entries.find((entry: any) => entry.id === id),
		getSessionFile: () => undefined,
		getSessionDir: () => undefined,
		getSessionId: () => "memory-session",
		getHeader: () => null,
		getCwd: () => "/",
		getSessionName: () => undefined,
		getLabel: () => undefined,
		getBranch: () => [],
		setLeaf(id: string | null) { leafId = id; },
	};
}

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("SessionlessSession", () => {
	it("提供跨重启稳定 header，并把新会话首条记录接到旧叶之后", async () => {
		const { workspace, privateRoot } = await fixture();
		const firstEntries = [
			{ type: "message", id: "old-entry", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "assistant", content: [] } },
		];
		const firstReal = manager(firstEntries);
		firstReal.setLeaf("old-entry");
		const first = await SessionlessSession.open(privateRoot, workspace, firstReal as any);
		const header = first.getHeader();
		await first.activateLive();
		await first.flush();

		const secondEntries: any[] = [];
		const secondReal = manager(secondEntries);
		const second = await SessionlessSession.open(privateRoot, workspace, secondReal as any);
		expect(second.getHeader()).toEqual(header);
		expect(second.getEntries()).toHaveLength(1);
		expect(second.getLeafId()).toBe("old-entry");

		secondEntries.push({
			type: "message", id: "new-entry", parentId: null, timestamp: "2026-01-02T00:00:00.000Z",
			message: { role: "assistant", content: [] },
		});
		secondReal.setLeaf("new-entry");
		await second.activateLive();
		const entries = second.getEntries() as Array<Record<string, unknown>>;
		expect(entries).toHaveLength(2);
		expect(entries[1]).toMatchObject({ id: "new-entry", parentId: "old-entry" });
		expect(second.getLeafId()).toBe("new-entry");
	});

	it("打开时清理崩溃残留的损坏行并保留有效条目", async () => {
		const { workspace, privateRoot } = await fixture();
		const entries = [
			{ type: "message", id: "old-entry", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "assistant", content: [] } },
		];
		const real = manager(entries);
		real.setLeaf("old-entry");
		const first = await SessionlessSession.open(privateRoot, workspace, real as any);
		await first.activateLive();
		await first.flush();
		await appendFile(first.path, `{"broken":\n${JSON.stringify({
			type: "message", id: "second-entry", parentId: "old-entry", timestamp: "2026-01-02T00:00:00.000Z",
			message: { role: "assistant", content: [] },
		})}`);

		const second = await SessionlessSession.open(privateRoot, workspace, manager([]) as any);
		expect((second.getEntries() as Array<{ id: string }>).map((entry) => entry.id)).toEqual(["old-entry", "second-entry"]);
		const lines = (await readFile(first.path, "utf8")).trim().split("\n");
		expect(() => lines.map((line) => JSON.parse(line))).not.toThrow();
	});

	it.skipIf(process.platform === "win32")("拒绝把无会话日志目录链接到工作区", async () => {
		const { workspace, privateRoot } = await fixture();
		await mkdir(privateRoot, { recursive: true });
		await symlink(workspace, join(privateRoot, "sessionless-v1"), "dir");
		await expect(SessionlessSession.open(privateRoot, workspace, manager([]) as any)).rejects.toThrow("workspace 内");
	});
});
