import { expect, it } from "vitest";
import { WriteProofError } from "../src/write-proof-error.ts";

it("写入归属提示保留总数，限制路径样本长度，并去除终端和换行控制字符", () => {
	const error = new WriteProofError("unattributed_paths", ["报告.pdf", "子目录/换\n行\x1b[31m\u202e名", "长".repeat(100), "第四项"]);
	expect(error.code).toBe("unattributed_paths");
	expect(error.message).toContain("4 项：报告.pdf、子目录/换�行�[31m�名");
	expect(error.message).toContain("长".repeat(79) + "…");
	expect(error.message).not.toMatch(/[\n\x1b\u202e]|第四项/);
});
