import { describe, expect, it } from "vitest";

import {
	allCompleted,
	checkOperation,
	markProcessExitUnconfirmed,
	operationHasUnconfirmedExit,
	withCaptureRetry,
	withRecoveryBudget,
	createOperationScope,
	currentOperationContext,
	operationProcessOptions,
	type OperationContext,
	type CaptureStats,
	reportOperationProgress,
	runWithOperationContext,
} from "../src/operation-context.ts";

function contextWith(options: { readonly timeoutMs?: number } = {}): OperationContext {
	return {
		signal: new AbortController().signal,
		deadline: options.timeoutMs === undefined
			? Number.POSITIVE_INFINITY
			: Date.now() + options.timeoutMs,
	};
}

describe("operation context", () => {
	it("并行分支失败仍等待其他分支结束才把错误交给回滚", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let finished = false;
		const error = new Error("第一分支失败");
		const pending = allCompleted([Promise.reject(error), gate]).catch((failure) => {
			finished = true;
			return failure;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(finished).toBe(false);
		release();
		expect(await pending).toBe(error);
	});

	it("恢复预算独立于前向取消，但未确认退出的隔离状态传播回父作用域", async () => {
		const scope = createOperationScope();
		scope.cancel();
		try {
			await runWithOperationContext(scope.context, async () => {
				await expect(withRecoveryBudget(async () => {
					checkOperation();
					markProcessExitUnconfirmed();
				})).rejects.toMatchObject({ code: "process_exit_unconfirmed" });
				expect(operationHasUnconfirmedExit()).toBe(true);
				await expect(withRecoveryBudget(async () => {})).rejects.toMatchObject({ code: "process_exit_unconfirmed" });
			});
		} finally {
			scope.dispose();
		}
	});
	it("在 context 内传播并返回 body 结果", async () => {
		const context = contextWith();
		const result = await runWithOperationContext(context, async () => {
			await Promise.resolve();
			return currentOperationContext();
		});

		expect(result).toBe(context);
	});

	it("没有 context 时 currentOperationContext 与 checkOperation 都是空操作", () => {
		expect(currentOperationContext()).toBeUndefined();
		expect(() => checkOperation()).not.toThrow();
		expect(operationProcessOptions()).toEqual({ timeoutMs: 120_000 });
	});

	it("undefined 清除继承的 context，而不是复用外层", () => {
		const outer = contextWith();
		runWithOperationContext(outer, () => {
			expect(currentOperationContext()).toBe(outer);
			runWithOperationContext(undefined, () => {
				expect(currentOperationContext()).toBeUndefined();
				expect(() => checkOperation()).not.toThrow();
			});
			expect(currentOperationContext()).toBe(outer);
		});
	});

	it.each(["operation_cancelled", "operation_timeout", "process_exit_unconfirmed", "lock_compromised", "ENOSPC", "EACCES", "EDQUOT", "EPERM", "EROFS", "object_missing", "content_mismatch"])(
		"快照捕获包装的 %s 不触发重试", async (code) => {
			const cause = Object.assign(new Error("底层失败"), { code });
			const error = Object.assign(new Error("捕获失败", { cause }), { name: "SnapshotStoreError", code: "capture_failed" });
			let attempts = 0;
			await expect(withCaptureRetry(async () => { attempts++; throw error; })).rejects.toBe(error);
			expect(attempts).toBe(1);
		},
	);

	it("连续资源争用按采集而非尝试计数，恢复后不丢首次失败", async () => {
		const stats: CaptureStats = {};
		let attempts = 0;
		const capture = async () => {
			if (++attempts < 4) throw Object.assign(new Error("短暂争用"), { code: ["EBUSY", "EAGAIN", "EMFILE"][attempts - 1] });
			return "完成";
		};
		await expect(withCaptureRetry(capture, { phase: "after", stats })).resolves.toBe("完成");
		await withCaptureRetry(capture, { phase: "after", stats });
		expect(stats.after).toEqual({ total: 2, firstFailures: 1, retries: 3, failed: 0 });
	});

	it("已放行、退避中关窗、上层预算不足均不开始新一轮读取", async () => {
		const stats: CaptureStats = {};
		const error = Object.assign(new Error("争用"), { code: "EBUSY" });
		let attempts = 0, open = false;
		const capture = async () => { attempts++; throw error; };
		const options = { stats, canRetry: () => open, onRetryDelay: () => { open = false; } };
		await expect(withCaptureRetry(capture, options)).rejects.toBe(error);
		open = true;
		await expect(withCaptureRetry(capture, options)).rejects.toBe(error);
		await runWithOperationContext(contextWith({ timeoutMs: 25 }), () =>
			expect(withCaptureRetry(capture, { stats })).rejects.toBe(error));
		expect(attempts).toBe(3);
		expect(stats.input).toEqual({ total: 3, firstFailures: 3, retries: 0, failed: 3 });
	});

	it.each([false, true])("退避期间响应取消且不再采集，外层信号=%s", async (parent) => {
		const scope = createOperationScope(), local = new AbortController();
		let attempts = 0;
		try {
			await runWithOperationContext(scope.context, () => expect(withCaptureRetry(async () => {
				attempts++;
				setImmediate(() => parent ? scope.cancel() : local.abort());
				throw Object.assign(new Error("短暂争用"), { code: "EBUSY" });
			}, { signal: local.signal })).rejects.toMatchObject({ code: "operation_cancelled" }));
			expect(attempts).toBe(1);
		} finally { scope.dispose(); }
	});

	it("明确不可重试的捕获错误和未包装的缺失对象不会被重新读取", async () => {
		for (const error of [Object.assign(new Error("已损坏"), { name: "SnapshotStoreError", code: "capture_failed", retryable: false }),
			Object.assign(new Error("对象不存在"), { code: "ENOENT" })]) {
			let attempts = 0;
			await expect(withCaptureRetry(async () => { attempts++; throw error; })).rejects.toBe(error);
			expect(attempts).toBe(1);
		}
	});

	it("signal aborted 时抛 operation_cancelled", () => {
		const controller = new AbortController();
		controller.abort();

		expect(() => runWithOperationContext(
			{ signal: controller.signal, deadline: Number.POSITIVE_INFINITY },
			() => checkOperation(),
		)).toThrow(expect.objectContaining({ code: "operation_cancelled" }));
	});

	it("deadline 过期时抛 operation_timeout", () => {
		expect(() => runWithOperationContext(
			{ signal: new AbortController().signal, deadline: Date.now() - 1 },
			() => checkOperation(),
		)).toThrow(expect.objectContaining({ code: "operation_timeout" }));
	});

	it("区分超时 reason 与主动取消", async () => {
		const scope = createOperationScope({ timeoutMs: 10 });
		try {
			expect(() => runWithOperationContext(scope.context, () => checkOperation())).not.toThrow();
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(() => runWithOperationContext(scope.context, () => checkOperation()))
				.toThrow(expect.objectContaining({ code: "operation_timeout" }));
		} finally {
			scope.dispose();
		}
	});

	it("createOperationScope 的 cancel 产生 operation_cancelled，父 signal 也会传播", () => {
		const parent = new AbortController();
		const scope = createOperationScope({ timeoutMs: 60_000, signal: parent.signal });
		try {
			parent.abort();
			expect(() => runWithOperationContext(scope.context, () => checkOperation()))
				.toThrow(expect.objectContaining({ code: "operation_cancelled" }));
		} finally {
			scope.dispose();
		}

		const own = createOperationScope();
		own.cancel();
		expect(() => runWithOperationContext(own.context, () => checkOperation()))
			.toThrow(expect.objectContaining({ code: "operation_cancelled" }));
		own.dispose();
	});

	it("operationProcessOptions 取剩余 deadline 与默认值的较小者并带上 signal", () => {
		const context = contextWith({ timeoutMs: 5_000 });

		const budget = runWithOperationContext(context, () => operationProcessOptions(120_000));

		expect(budget.signal).toBe(context.signal);
		expect(budget.timeoutMs).toBeLessThanOrEqual(5_000);
		expect(budget.timeoutMs).toBeGreaterThan(4_000);

		const defaulted = runWithOperationContext(contextWith({ timeoutMs: 600_000 }), () => operationProcessOptions());
		expect(defaulted.timeoutMs).toBe(120_000);
	});

	it("operationProcessOptions 在已取消或已超时时拒绝继续", () => {
		const controller = new AbortController();
		controller.abort();
		expect(() => runWithOperationContext(
			{ signal: controller.signal, deadline: Number.POSITIVE_INFINITY },
			() => operationProcessOptions(),
		)).toThrow(expect.objectContaining({ code: "operation_cancelled" }));

		expect(() => runWithOperationContext(
			{ signal: new AbortController().signal, deadline: Date.now() - 1 },
			() => operationProcessOptions(),
		)).toThrow(expect.objectContaining({ code: "operation_timeout" }));
	});

	it("reportOperationProgress 转发可读阶段，没有回调时静默", () => {
		const phases: string[] = [];
		runWithOperationContext(
			{ signal: new AbortController().signal, deadline: Number.POSITIVE_INFINITY, onProgress: (phase) => phases.push(phase) },
			() => reportOperationProgress("scan_directories"),
		);
		expect(phases).toEqual(["scan_directories"]);
		expect(() => reportOperationProgress("discover_roots")).not.toThrow();
	});
});
