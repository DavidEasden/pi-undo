import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { classify } from "../src/operation-history.ts";
import { blobId, changeType, makeDelta, replay } from "../src/operation-delta.ts";

function image(bytes: Buffer, mode = 0o100644) { return { objectId: blobId(bytes), size: bytes.length, mode }; }

it("二进制插入后仍能重新对齐远处的数据块，稀疏修改仅编码变化字节", () => {
	const a = randomBytes(3 * 1024 ** 2);
	const b = Buffer.concat([a.subarray(0, 137), Buffer.from([0, 0xff]), a.subarray(137)]);
	b[b.length - 101] ^= 0xff;
	const delta = makeDelta(a, b)!;
	expect(delta.kind).toBe("binary");
	expect(delta.spans).toHaveLength(2);
	expect(delta.data.length).toBeLessThan(32);
	expect(replay(delta, image(a), image(b), a).equals(b)).toBe(true);
	expect(replay(delta, image(a), image(b), b, true).equals(a)).toBe(true);
	expect(makeDelta(a, randomBytes(a.length))).toBeUndefined();
	expect(makeDelta(a, Buffer.alloc(17 * 1024 ** 2))).toBeUndefined();
});

it("新增、删除、移动与重命名只按无歧义的内容身份配对", () => {
	const a = image(Buffer.from("a")), b = image(Buffer.from("b")), c = image(Buffer.from("c"));
	const left = new Map([["old", a], ["sub/x", b], ["one", c]]);
	const right = new Map([["new", a], ["x", b], ["two", c], ["three", c]]);
	const steps = classify([...left.keys(), ...right.keys()], left, right);
	expect(steps.map(s => s.kind)).toEqual(["delete", "delete", "delete", "rename", "move", "create", "create"]);
	expect(steps.slice(3, 5).map(s => s.from)).toEqual(["old", "sub/x"]);
});

it("只修改可执行位时复用文件对象", () => {
	const a = image(Buffer.from("内容")), b = { ...a, mode: 0o100755 };
	expect(changeType(a, b)).toBe("chmod");
	expect(changeType(b, a)).toBe("chmod");
	expect(changeType(a, a)).toBe("keep");
	expect(() => changeType(a, { ...b, size: 9 })).toThrow();
});

it.each([
	["甲乙", "甲😀乙", "insert"], ["﻿甲\r\n", "﻿甲\r\n乙", "append"], ["abc", "ac", "remove"],
	["甲中乙", "甲串乙", "replace"], ["", "新文件正文", "append"], ["原始正文", "", "remove"],
])("文本操作：%s → %s 逐字节正反重放，拒绝错误现场和损坏记录", (a, b, kind) => {
	const left = Buffer.from(a), right = Buffer.from(b), before = image(left), after = image(right, 0o100755);
	const delta = makeDelta(left, right)!;
	expect(delta.kind).toBe(kind);
	expect(replay(delta, before, after, left)).toEqual(right);
	expect(replay(delta, before, after, right, true)).toEqual(left);
	expect(() => replay(delta, before, after, right)).toThrow();
	expect(() => replay({ ...delta, spans: [[123456, 0, 1]] }, before, after, left)).toThrow();
	expect(() => replay({ ...delta, data: "" }, before, after, left)).toThrow();
	expect(() => replay(delta, before, { ...after, objectId: before.objectId }, left)).toThrow();
});
