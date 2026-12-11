import { describe, expect, it } from "vitest";
import { textLines, transplant } from "../src/text-fragments.ts";

describe("按稳定行身份搬运片段", () => {
	it("同一轮多个片段保留中间的外来行和原始换行", () => {
		const result = transplant(["a", "m", "b"], ["A", "m", "B"], ["a", "other", "b"],
			["甲\r\n", "原来\r\n", "末行"], ["甲改过\r\n", "他人\r\n", "末行改过"]);
		expect(result?.bytes.toString()).toBe("甲\r\n他人\r\n末行");
	});
	it("删除片段只删除本轮的行；插回时不能跳过新占用的间隙", () => {
		expect(transplant(["l", "x", "r"], ["l", "r"], ["l", "x", "r", "z"], ["L\n", "R\n"], ["L\n", "X\n", "R\n", "Z\n"])?.ids)
			.toEqual(["l", "r", "z"]);
		expect(transplant(["l", "r"], ["l", "x", "r"], ["l", "z", "r"], ["L\n", "X\n", "R\n"], ["L\n", "Z\n", "R\n"])).toBeUndefined();
	});
	it("不切分非 UTF-8、二进制或超预算文本", () => {
		for (const bytes of [Buffer.from([255]), Buffer.from([0]), Buffer.alloc(128 * 1024 + 1, 65), Buffer.from("行\n".repeat(2049))]) {
			expect(textLines(bytes)).toBeUndefined();
		}
		expect(textLines(Buffer.from("行\r\n无尾换行"))).toEqual(["行\r\n", "无尾换行"]);
	});
});
