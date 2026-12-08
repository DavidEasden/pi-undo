import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		testTimeout: 30_000,
		// 多文件并行时每个 fork 都会在 tmpdir 里建大量文件（performance/snapshot 用例单文件就有上千个），
		// 按 CPU 核数（常见 16）并发会让 IO 与调度相互干扰，导致个别用例从 1.7s 涨到超时。
		// 限制并发数把总负载控在可控范围；单文件内部的用例仍是串行。
		maxWorkers: 4,
		minWorkers: 1,
	},
});
