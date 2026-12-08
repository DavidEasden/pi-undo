import { describe, expect, it } from "vitest";
import {
	assertCursor,
	assertManifest,
	assertMutationRecord,
	canonicalJson,
	checksum,
	sameWorkspaceSnapshot,
	standaloneRootChanges,
	topologyFingerprint,
} from "../src/encoding.ts";
import type {
	CursorState,
	DiscoveryRoot,
	ManifestId,
	MutationRecord,
	SnapshotManifest,
	SnapshotRoot,
} from "../src/model.ts";

const asManifestId = (value: string): ManifestId => value as ManifestId;

function ignoredProof(coverage: string, ignoredPresentPaths: readonly string[] = []) {
	const ignorePolicy = "git-check-ignore-v1";
	return {
		ignorePolicy,
		ignoredPresentPaths,
		ignoreClosure: checksum(canonicalJson({ coverage, ignorePolicy, ignoredPresentPaths })),
	};
}

const discoveryRoot = {
	relativeRoot: ".",
	parentRoot: null,
	state: "active" as const,
	sourceIdentity: "workspace-1",
	privateRepositoryId: checksum("workspace-1"),
	treeId: null,
	gitBacked: false,
} satisfies DiscoveryRoot;

// @ts-expect-error 持久化 root 必须包含 capture 元数据。
const incompleteSnapshotRoot: SnapshotRoot = {
	relativeRoot: ".",
	parentRoot: null,
	state: "active",
	sourceIdentity: "workspace-1",
	privateRepositoryId: checksum("workspace-1"),
	treeId: null,
};

void incompleteSnapshotRoot;

function manifest(overrides: Partial<SnapshotManifest> = {}): SnapshotManifest {
	const outerSourceIdentity = "source-outer";
	const childSourceIdentity = "source-child";
	const payload = {
		schemaVersion: 1 as const,
		workspaceIdentity: "workspace-1",
		coverage: "complete",
		roots: [
			{
				relativeRoot: ".",
				parentRoot: null,
				state: "active" as const,
				sourceIdentity: outerSourceIdentity,
				privateRepositoryId: checksum(outerSourceIdentity),
				treeId: "tree-outer",
				coverage: "complete",
				...ignoredProof("complete"),
				objectClosure: "a".repeat(64),
			},
			{
				relativeRoot: "packages/child",
				parentRoot: ".",
				state: "active" as const,
				sourceIdentity: childSourceIdentity,
				privateRepositoryId: checksum(childSourceIdentity),
				treeId: "tree-child",
				coverage: "complete",
				...ignoredProof("complete"),
				objectClosure: "b".repeat(64),
			},
		],
		createdAt: "2026-07-24T00:00:00.000Z",
	};
	const merged = { ...payload, ...overrides };
	const next = {
		...merged,
		topologyFingerprint: overrides.topologyFingerprint ?? topologyFingerprint(
			merged.workspaceIdentity,
			merged.roots,
		),
	};
	const { manifestId: _manifestId, ...content } = next as typeof next & {
		manifestId?: ManifestId;
	};
	return {
		...next,
		manifestId: overrides.manifestId ?? asManifestId(checksum(canonicalJson(content))),
	};
}

function cursor(overrides: Partial<CursorState> = {}): CursorState {
	const payload = {
		schemaVersion: 1 as const,
		opId: "operation-1",
		action: "undo" as const,
		sessionIdentity: {
			path: "/sessions/session-1.jsonl",
			headerChecksum: "d".repeat(64),
		},
		fromLogicalLeaf: "leaf-after",
		toLogicalLeaf: "leaf-before",
		targetManifestId: asManifestId("a".repeat(64)),
		rollbackManifestId: asManifestId("b".repeat(64)),
		undoHead: "checkpoint-1",
		redoStack: ["checkpoint-2", "checkpoint-3"],
		descriptorChecksum: "c".repeat(64),
	};
	const next = { ...payload, ...overrides };
	const { checksum: _checksum, ...content } = next as typeof next & { checksum?: string };
	return { ...next, checksum: overrides.checksum ?? checksum(canonicalJson(content)) };
}

function mutation(overrides: Partial<MutationRecord> = {}): MutationRecord {
	const payload = {
		schemaVersion: 1 as const,
		opId: "operation-1",
		ordinal: 1,
		state: "INTENT" as const,
		kind: "write" as const,
		path: "nested/file.txt",
		sourceArtifact: "nested/.file.txt.pi-undo-source",
		targetArtifact: "nested/.file.txt.pi-undo-target",
		sourceFingerprint: "a".repeat(64),
		targetFingerprint: "b".repeat(64),
		previousChecksum: "c".repeat(64),
	};
	const next = { ...payload, ...overrides };
	const { checksum: _checksum, ...content } = next as typeof next & { checksum?: string };
	return { ...next, checksum: overrides.checksum ?? checksum(canonicalJson(content)) };
}

describe("sameWorkspaceSnapshot", () => {
	it("忽略 manifest identity 与创建时间，但要求完整 workspace 语义一致", () => {
		const before = manifest();
		const after = manifest({ createdAt: "2026-07-24T00:01:00.000Z" });

		expect(after.manifestId).not.toBe(before.manifestId);
		expect(sameWorkspaceSnapshot(before, after)).toBe(true);
	});

	it("任一 root tree、object closure 或 ignored proof 变化时不等价", () => {
		const before = manifest();
		const roots = before.roots.map((root, index) => index === 0
			? { ...root, treeId: "tree-changed" }
			: root);
		const ignoredRoots = before.roots.map((root, index) => index === 0
			? { ...root, ignoredPresentPaths: ["ignored.txt"] }
			: root);

		expect(sameWorkspaceSnapshot(before, { ...before, roots })).toBe(false);
		expect(sameWorkspaceSnapshot(before, { ...before, roots: ignoredRoots })).toBe(false);
		expect(sameWorkspaceSnapshot(before, {
			...before,
			roots: before.roots.map((root, index) => index === 1
				? { ...root, objectClosure: "c".repeat(64) }
				: root),
		})).toBe(false);
	});
});

describe("canonicalJson", () => {
	it("discovery root 不需要持久化阶段的 capture 元数据", () => {
		expect(discoveryRoot.gitBacked).toBe(false);
	});

	it("递归排序对象 key，并保留数组的语义顺序", () => {
		const a = canonicalJson({ z: 1, a: { y: 2, x: 3 }, items: [{ b: 2, a: 1 }, "二"] });
		const b = canonicalJson({ items: [{ a: 1, b: 2 }, "二"], a: { x: 3, y: 2 }, z: 1 });

		expect(a).toBe('{"a":{"x":3,"y":2},"items":[{"a":1,"b":2},"二"],"z":1}');
		expect(a).toBe(b);
	});

	it("不规范化 Unicode 字符串，并稳定计算文本与二进制 SHA-256", () => {
		expect(canonicalJson({ text: "你好", decomposed: "e\u0301" })).toBe(
			'{"decomposed":"é","text":"你好"}',
		);
		expect(checksum("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		expect(checksum(new Uint8Array([0, 1, 2, 255]))).toBe(
			"3d1f57c984978ef98a18378c8166c1cb8ede02c03eeb6aee7e2f121dfeee3e56",
		);
	});

	it("二进制 checksum 只读取 view 的有效区间，不改写调用方 buffer", () => {
		for (const bytes of [new Uint8Array([9, 0, 1, 2, 255, 8]), Buffer.from([9, 0, 1, 2, 255, 8])]) {
			const view = bytes.subarray(1, 5);
			expect(checksum(view)).toBe("3d1f57c984978ef98a18378c8166c1cb8ede02c03eeb6aee7e2f121dfeee3e56");
			expect(checksum(view.subarray(0, 0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
			expect([...bytes]).toEqual([9, 0, 1, 2, 255, 8]);
		}
	});

	it("拒绝稀疏数组，避免规范编码静默改变数组内容", () => {
		const sparse = new Array(1);

		expect(() => canonicalJson(sparse)).toThrow();
	});

	it("拒绝带额外属性或 symbol 属性的数组", () => {
		const withProperty = [1] as number[] & { extra?: number };
		withProperty.extra = 2;
		const withSymbol = [1];
		Object.defineProperty(withSymbol, Symbol("extra"), { value: 2 });

		expect(() => canonicalJson(withProperty)).toThrow();
		expect(() => canonicalJson(withSymbol)).toThrow();
	});

	it("topology fingerprint 只包含 workspace identity 与 root 拓扑身份字段", () => {
		const sourceIdentity = "source-outer";
		const roots = [{
			relativeRoot: ".",
			parentRoot: null,
			state: "active" as const,
			sourceIdentity,
			privateRepositoryId: checksum(sourceIdentity),
			gitlinkOid: undefined,
			treeId: "a".repeat(40),
			coverage: "complete",
			ignorePolicy: "git-check-ignore-v1",
			objectClosure: "b".repeat(64),
		}];
		const captureChanged = [{
			...roots[0],
			treeId: "c".repeat(40),
			coverage: "paths:" + "d".repeat(64),
			objectClosure: "e".repeat(64),
		}];

		expect(topologyFingerprint("workspace-1", roots))
			.toBe(topologyFingerprint("workspace-1", captureChanged));
		expect(topologyFingerprint("workspace-2", roots))
			.not.toBe(topologyFingerprint("workspace-1", roots));
		expect(topologyFingerprint("workspace-1", [{ ...roots[0], state: "broken" }]))
			.not.toBe(topologyFingerprint("workspace-1", roots));
	});

});

it("只允许完整快照中独立子根的增删参与补记路径筛选", () => {
	const both = manifest(), [outer, child] = both.roots, single = manifest({ roots: [outer!] });
	expect(standaloneRootChanges(single, both)).toEqual([child!.relativeRoot]);
	expect(standaloneRootChanges(both, single)).toEqual([child!.relativeRoot]);
	for (const changed of [
		manifest({ roots: [{ ...outer!, sourceIdentity: "其他仓库" }, child!] }),
		manifest({ roots: [outer!, { ...child!, gitlinkOid: "1".repeat(40) }] }),
		manifest({ roots: [outer!, { ...child!, state: "uninitialized" }] }),
		manifest({ workspaceIdentity: "另一个工作区" }), manifest({ coverage: "paths:" + "1".repeat(64) }),
	]) expect(standaloneRootChanges(single, changed)).toBeUndefined();
});

describe("assertManifest", () => {
	it("接受 checksum 和 roots 顺序均规范的 manifest", () => {
		const value = manifest();

		expect(assertManifest(value)).toBe(value);
	});

	it("拒绝未知 schema version", () => {
		expect(() => assertManifest({ ...manifest(), schemaVersion: 2 })).toThrowError(
			expect.objectContaining({ code: "unsupported_schema" }),
		);
	});

	it.each(["/absolute", "../escape", "nested/../escape", "C:\\absolute", "not/canonical/"])(
		"拒绝绝对、越界或非规范 root：%s",
		(relativeRoot) => {
			const value = manifest({
				roots: [{ ...manifest().roots[0], relativeRoot }],
			});

			expect(() => assertManifest(value)).toThrowError(expect.objectContaining({ code: "invalid_root_path" }));
		},
	);

	it("拒绝未按 relativeRoot 排序的 roots", () => {
		const value = manifest({ roots: [...manifest().roots].reverse() });

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "noncanonical_roots" }),
		);
	});

	it("拒绝 manifest ID 校验和不匹配", () => {
		const value = manifest({ manifestId: asManifestId("0".repeat(64)) });

		expect(() => assertManifest(value)).toThrowError(expect.objectContaining({ code: "checksum_mismatch" }));
	});

	it("拒绝内容 checksum 正确但 topology fingerprint 与 roots 不一致的 manifest", () => {
		const value = manifest({ topologyFingerprint: "0".repeat(64) });

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "checksum_mismatch" }),
		);
	});

	it("拒绝 privateRepositoryId 不是 sourceIdentity SHA-256 的 manifest", () => {
		const base = manifest();
		const roots = [{ ...base.roots[0], privateRepositoryId: "0".repeat(64) }, base.roots[1]];
		const value = manifest({ roots });

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it.each([
		["active", null],
		["uninitialized", "tree-uninitialized"],
		["broken", "tree-broken"],
	] as const)("拒绝 state/treeId 非法组合：%s + %s", (state, treeId) => {
		const base = manifest();
		const value = manifest({
			roots: [{ ...base.roots[0], state, treeId }, base.roots[1]],
		});

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it.each(["invalid", "paths:not-a-checksum", "none"])("拒绝非法全局 coverage：%s", (coverage) => {
		const value = manifest({ coverage });

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝非法 root coverage", () => {
		const base = manifest();
		const value = manifest({ roots: [{ ...base.roots[0], coverage: "invalid" }, base.roots[1]] });

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝全局 complete 但存在非 complete root coverage 的 manifest", () => {
		const base = manifest();
		const value = manifest({
			roots: [{ ...base.roots[0], coverage: `paths:${"a".repeat(64)}` }, base.roots[1]],
		});

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝缺少 root coverage、ignore policy 或对象闭包校验值的 manifest", () => {
		const [root] = manifest().roots;
		const missingCoverage = { ...root } as Record<string, unknown>;
		delete missingCoverage.coverage;
		const value = manifest({ roots: [missingCoverage as unknown as SnapshotManifest["roots"][number]] });

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝缺少 ignored-present proof 的旧 manifest", () => {
		const base = manifest();
		const legacyRoot = { ...base.roots[0] } as Record<string, unknown>;
		delete legacyRoot.ignoredPresentPaths;
		delete legacyRoot.ignoreClosure;
		const value = manifest({
			roots: [legacyRoot as unknown as SnapshotManifest["roots"][number], base.roots[1]],
		});

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it.each([
		["未排序", ["z.txt", "a.txt"]],
		["重复", ["same.txt", "same.txt"]],
		["前缀冲突", ["dir", "dir/file.txt"]],
		["非相邻的深层前缀冲突", ["pkg/lib", "pkg/lib.js", "pkg/lib/deep/file"]],
		["越界", ["../escape.txt"]],
		["Git metadata", [".git/config"]],
		["深层 Git metadata", ["pkg/lib/.GiT"]],
	] as const)("拒绝 ignored-present proof 路径%s", (_name, ignoredPresentPaths) => {
		const base = manifest();
		const roots = [{
			...base.roots[0],
			...ignoredProof(base.roots[0].coverage, ignoredPresentPaths),
		}, base.roots[1]];
		const value = manifest({ roots });

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it.each(["packages", "packages/child", "packages/child/ignored.txt"])(
		"拒绝父 root ignored-present proof 与 descendant root 冲突：%s",
		(ignoredPath) => {
			const base = manifest();
			const value = manifest({
				roots: [{
					...base.roots[0],
					...ignoredProof("complete", [ignoredPath]),
				}, base.roots[1]],
			});

			expect(() => assertManifest(value)).toThrowError(
				expect.objectContaining({ code: "invalid_manifest" }),
			);
		},
	);

	it.each([
		["层", true], ["层/实际", true], ["层/实际/文件", true], ["层/实际.txt", false], ["层旁/实际", false],
	] as const)("中间根相对的忽略项 %s 只匹配真正重叠的后代根", (path, conflict) => {
		const { roots } = manifest();
		const middle = { ...roots[1], ...ignoredProof("complete", [path]) };
		const child = { ...roots[1], relativeRoot: "packages/child/层/实际", parentRoot: middle.relativeRoot };
		const value = manifest({ roots: [roots[0], middle, child] });
		if (conflict) expect(() => assertManifest(value)).toThrowError(expect.objectContaining({ code: "invalid_manifest" }));
		else expect(assertManifest(value)).toBe(value);
	});

	it("拒绝 ignored-present proof closure 不匹配", () => {
		const base = manifest();
		const value = manifest({
			roots: [{ ...base.roots[0], ignoreClosure: "0".repeat(64) }, base.roots[1]],
		});

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝 inactive root 携带 ignored-present proof", () => {
		const base = manifest();
		const value = manifest({
			roots: [{
				...base.roots[0],
				state: "uninitialized",
				treeId: null,
				...ignoredProof("complete", ["ignored.txt"]),
			}, base.roots[1]],
		});

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝不存在的 parentRoot", () => {
		const value = manifest({
			roots: [
				manifest().roots[0],
				{ ...manifest().roots[1], parentRoot: "missing" },
			],
		});

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝跳过最近祖先的 parentRoot", () => {
		const base = manifest();
		const value = manifest({
			roots: [
				base.roots[0],
				{
					relativeRoot: "packages",
					parentRoot: ".",
					state: "active",
					sourceIdentity: "source-packages",
					privateRepositoryId: checksum("source-packages"),
					treeId: "tree-packages",
					coverage: "complete",
					...ignoredProof("complete"),
					objectClosure: "c".repeat(64),
				},
				{ ...base.roots[1], parentRoot: "." },
			],
		});

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝非 plain object manifest", () => {
		const value = Object.create(manifest()) as SnapshotManifest;

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝从原型继承 manifest 字段的对象", () => {
		const inherited = Object.create(manifest()) as Record<string, unknown>;

		expect(() => assertManifest(inherited)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝通过非枚举字段脱离 checksum 的 manifest", () => {
		const source = manifest();
		const value = { schemaVersion: 1 } as Record<string, unknown>;
		for (const [key, field] of Object.entries(source)) {
			if (key === "schemaVersion" || key === "manifestId") continue;
			Object.defineProperty(value, key, { value: field, enumerable: false });
		}
		Object.defineProperty(value, "manifestId", {
			value: asManifestId(checksum(canonicalJson({ schemaVersion: 1 }))),
			enumerable: false,
		});

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});

	it("拒绝缺少 workspace 根的 detached forest", () => {
		const root = { ...manifest().roots[1], relativeRoot: "child", parentRoot: null };
		const value = manifest({ roots: [root] });

		expect(() => assertManifest(value)).toThrowError(
			expect.objectContaining({ code: "invalid_manifest" }),
		);
	});
});

describe("assertCursor", () => {
	it("接受 checksum 正确的 cursor，并保留 redoStack 顺序", () => {
		const value = cursor();

		expect(assertCursor(value)).toBe(value);
		expect(assertCursor(value).redoStack).toEqual(["checkpoint-2", "checkpoint-3"]);
	});

	it("拒绝未知 schema version", () => {
		expect(() => assertCursor({ ...cursor(), schemaVersion: 2 })).toThrowError(
			expect.objectContaining({ code: "unsupported_schema" }),
		);
	});

	it("拒绝缺失 manifest ID", () => {
		expect(() => assertCursor({ ...cursor(), targetManifestId: undefined })).toThrowError(
			expect.objectContaining({ code: "invalid_manifest_id" }),
		);
	});

	it.each(["../escape", "/absolute", "nested/escape", "a\\b"]) (
		"拒绝不安全的 opId：%s",
		(opId) => {
			expect(() => assertCursor({ ...cursor(), opId })).toThrowError(
				expect.objectContaining({ code: "invalid_operation_id" }),
			);
		},
	);

	it("拒绝稀疏 redoStack", () => {
		const redoStack = new Array<string>(1);

		expect(() => assertCursor({ ...cursor(), redoStack })).toThrowError(
			expect.objectContaining({ code: "invalid_cursor" }),
		);
	});

	it("拒绝 cursor 校验和不匹配", () => {
		expect(() => assertCursor({ ...cursor(), checksum: "0".repeat(64) })).toThrowError(
			expect.objectContaining({ code: "checksum_mismatch" }),
		);
	});
});

describe("assertMutationRecord", () => {
	it("接受 checksum 正确且路径安全的 mutation record", () => {
		const value = mutation();

		expect(assertMutationRecord(value)).toBe(value);
	});

	it("拒绝 checksum 不匹配", () => {
		expect(() => assertMutationRecord({ ...mutation(), checksum: "0".repeat(64) })).toThrowError(
			expect.objectContaining({ code: "checksum_mismatch" }),
		);
	});

	it.each([
		".git/config",
		"nested/.GIT/config",
		"/absolute",
		"../escape",
		"nested/../escape",
		"nested\\file.txt",
		"nested/fi\0le.txt",
	])("拒绝不安全的 workspace 路径：%s", (path) => {
		expect(() => assertMutationRecord(mutation({ path }))).toThrowError(
			expect.objectContaining({ code: "invalid_mutation_record" }),
		);
	});

	it.each([
		["sourceArtifact", "/absolute"],
		["sourceArtifact", "nested/.git/source"],
		["targetArtifact", "../target"],
		["targetArtifact", "nested\\target"],
	] as const)("拒绝不安全的 %s 路径", (field, path) => {
		expect(() => assertMutationRecord(mutation({ [field]: path }))).toThrowError(
			expect.objectContaining({ code: "invalid_mutation_record" }),
		);
	});

	it.each([
		["sourceArtifact", "other/source"],
		["targetArtifact", "other/target"],
	] as const)("拒绝与 path 不同父目录的 %s", (field, path) => {
		expect(() => assertMutationRecord(mutation({ [field]: path }))).toThrowError(
			expect.objectContaining({ code: "invalid_mutation_record" }),
		);
	});

	it.each([
		["state", "UNKNOWN"],
		["kind", "rename"],
		["ordinal", 0],
		["ordinal", 1.5],
		["sourceFingerprint", "A".repeat(64)],
		["targetFingerprint", "b".repeat(63)],
		["previousChecksum", "not-a-checksum"],
	] as const)("拒绝非法字段 %s", (field, invalid) => {
		expect(() => assertMutationRecord(mutation({ [field]: invalid } as Partial<MutationRecord>))).toThrowError(
			expect.objectContaining({ code: "invalid_mutation_record" }),
		);
	});

	it("write 必须包含 targetArtifact", () => {
		expect(() => assertMutationRecord(mutation({ kind: "write", targetArtifact: null }))).toThrowError(
			expect.objectContaining({ code: "invalid_mutation_record" }),
		);
	});

	it("delete 接受 null targetArtifact 与 previousChecksum", () => {
		const value = mutation({ kind: "delete", targetArtifact: null, previousChecksum: null });

		expect(assertMutationRecord(value)).toBe(value);
	});
});
