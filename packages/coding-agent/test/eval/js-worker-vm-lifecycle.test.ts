import { afterEach, describe, expect, it } from "bun:test";
import {
	disposeAllVmContexts,
	disposeVmContextsByOwner,
	executeInVmContext,
	liveVmContextCount,
} from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import { WorkerCore } from "../../src/eval/js/worker-core";
import type { Transport, WorkerInbound, WorkerOutbound } from "../../src/eval/js/worker-protocol";
import { disposeAllResourceOwners } from "../../src/runtime/process-lifecycle";
import type { ToolSession } from "../../src/tools";

function makeSession(): ToolSession {
	return {
		cwd: process.cwd(),
		settings: { get: () => undefined } as unknown as ToolSession["settings"],
		getToolByName: () => undefined,
	} as unknown as ToolSession;
}

async function expectSettles<T>(promise: Promise<T>, label: string): Promise<T> {
	return await Promise.race([
		promise,
		Bun.sleep(1_000).then(() => {
			throw new Error(`${label} did not settle`);
		}),
	]);
}

describe("JS worker VM lifecycle", () => {
	afterEach(async () => {
		delete process.env.SAYKNOW_CLI_JS_EVAL_INLINE_WORKER;
		await disposeAllVmContexts();
	});

	it("coalesces concurrent first acquire to one worker", async () => {
		const key = `u5-concurrent-${crypto.randomUUID()}`;
		const session = makeSession();
		await Promise.all([
			executeInVmContext({
				sessionKey: key,
				sessionId: key,
				cwd: process.cwd(),
				session,
				code: "1",
				filename: "a.js",
				runState: {},
			}),
			executeInVmContext({
				sessionKey: key,
				sessionId: key,
				cwd: process.cwd(),
				session,
				code: "2",
				filename: "b.js",
				runState: {},
			}),
		]);
		expect(liveVmContextCount()).toBe(1);
	});

	it("worker kill rejects pending and queued runs without hanging", async () => {
		const key = `u5-kill-${crypto.randomUUID()}`;
		const session = makeSession();
		const controller = new AbortController();
		const first = executeInVmContext({
			sessionKey: key,
			sessionId: key,
			cwd: process.cwd(),
			session,
			code: "await sleep(60_000)",
			filename: "blocked.js",
			runState: { signal: controller.signal },
		});
		const second = executeInVmContext({
			sessionKey: key,
			sessionId: key,
			cwd: process.cwd(),
			session,
			code: "1",
			filename: "queued.js",
			runState: {},
		});
		while (liveVmContextCount() === 0) await Bun.sleep(5);
		await Bun.sleep(20);
		controller.abort();
		await expectSettles(
			first.catch(error => error),
			"pending run",
		);
		const queuedResult = await expectSettles(
			second.catch(error => error),
			"queued run",
		);
		expect(queuedResult).toBeInstanceOf(Error);
	});

	it("disposes live VM contexts through resource-owner cleanup", async () => {
		const key = `u5-owner-${crypto.randomUUID()}`;
		await executeInVmContext({
			sessionKey: key,
			sessionId: key,
			cwd: process.cwd(),
			session: makeSession(),
			code: "globalThis.__u5 = 1",
			filename: "owner.js",
			runState: {},
		});
		expect(liveVmContextCount()).toBe(1);
		await disposeAllResourceOwners();
		expect(liveVmContextCount()).toBe(0);
	});

	it("disposes live VM contexts by eval owner rather than session key", async () => {
		const baseline = liveVmContextCount();
		const ownerId = `u5-owner-id-${crypto.randomUUID()}`;
		await executeInVmContext({
			sessionKey: `js:session:file:cwd:${process.cwd()}`,
			sessionId: "session-key-does-not-match-owner",
			ownerId,
			cwd: process.cwd(),
			session: makeSession(),
			code: "globalThis.__u5Owner = 1",
			filename: "owner-dispose.js",
			runState: {},
		});
		expect(liveVmContextCount()).toBe(baseline + 1);
		await disposeVmContextsByOwner(ownerId);
		expect(liveVmContextCount()).toBe(baseline);
	});

	it("re-registers VM resource cleanup after global resource disposal", async () => {
		await executeInVmContext({
			sessionKey: `u5-reregister-first-${crypto.randomUUID()}`,
			sessionId: "first",
			cwd: process.cwd(),
			session: makeSession(),
			code: "1",
			filename: "first.js",
			runState: {},
		});
		expect(liveVmContextCount()).toBe(1);
		await disposeAllResourceOwners();
		expect(liveVmContextCount()).toBe(0);
		await executeInVmContext({
			sessionKey: `u5-reregister-second-${crypto.randomUUID()}`,
			sessionId: "second",
			cwd: process.cwd(),
			session: makeSession(),
			code: "2",
			filename: "second.js",
			runState: {},
		});
		expect(liveVmContextCount()).toBe(1);
		await disposeAllResourceOwners();
		expect(liveVmContextCount()).toBe(0);
	});

	it("settles run-local pending tool promises when a run ends", async () => {
		const hostHandlers = new Set<(msg: WorkerInbound) => void>();
		const outbound: WorkerOutbound[] = [];
		const transport: Transport = {
			send: msg => outbound.push(msg),
			onMessage: handler => {
				hostHandlers.add(handler);
				return () => hostHandlers.delete(handler);
			},
			close: () => undefined,
		};
		new WorkerCore(transport);
		for (const handler of hostHandlers)
			handler({ type: "init", snapshot: { cwd: process.cwd(), sessionId: "tools" } });
		for (const handler of hostHandlers) {
			handler({
				type: "run",
				runId: "r1",
				code: "globalThis.toolPromise = tool.never({}).catch(() => undefined); 'done';",
				filename: "tool.js",
				snapshot: { cwd: process.cwd(), sessionId: "tools" },
			});
		}
		await expectSettles(
			(async () => {
				while (!outbound.some(msg => msg.type === "result")) await Bun.sleep(5);
			})(),
			"tool run",
		);
		const toolCall = outbound.find(
			(msg): msg is Extract<WorkerOutbound, { type: "tool-call" }> => msg.type === "tool-call",
		);
		expect(toolCall).toBeDefined();
		for (const handler of hostHandlers)
			handler({ type: "tool-reply", id: toolCall!.id, reply: { ok: true, value: "late" } });
		expect(outbound.some(msg => msg.type === "tool-call")).toBe(true);
		expect(outbound.some(msg => msg.type === "result" && msg.ok)).toBe(true);
	});

	it("fails closed when Worker construction fails outside explicit inline test mode", async () => {
		const OriginalWorker = globalThis.Worker;
		(globalThis as unknown as { Worker: typeof Worker }).Worker = class {
			constructor() {
				throw new Error("worker unavailable");
			}
		} as unknown as typeof Worker;
		try {
			await expect(
				executeInVmContext({
					sessionKey: `u5-fail-${crypto.randomUUID()}`,
					sessionId: "fail",
					cwd: process.cwd(),
					session: makeSession(),
					code: "1",
					filename: "fail.js",
					runState: {},
				}),
			).rejects.toThrow("inline fallback is disabled");
		} finally {
			(globalThis as unknown as { Worker: typeof Worker }).Worker = OriginalWorker;
		}
	});

	it("times out a queued cell at its deadline without disturbing the running cell or later queued cells", async () => {
		const key = `u5-queue-timeout-${crypto.randomUUID()}`;
		const session = makeSession();
		// Warm the worker first so the queue wait timing is deterministic.
		await executeJs("globalThis.order = []", { sessionId: key, session });

		const firstPromise = executeJs("order.push('a-start'); await sleep(350); order.push('a-end'); 'a-ok'", {
			sessionId: key,
			session,
			timeoutMs: 2_000,
		});
		await Bun.sleep(20);

		const t0 = performance.now();
		const queuedTimedOutPromise = executeJs("order.push('b-should-not-run'); 'b-ok'", {
			sessionId: key,
			session,
			timeoutMs: 80,
		});
		const thirdPromise = executeJs("order.push('c-ran'); order.join(',')", {
			sessionId: key,
			session,
			timeoutMs: 2_000,
		});

		const timedOut = await expectSettles(queuedTimedOutPromise, "queued timed-out cell");
		const elapsedMs = performance.now() - t0;
		expect(timedOut.cancelled).toBe(true);
		expect(timedOut.exitCode).toBeUndefined();
		expect(timedOut.output).toContain("Command timed out");
		// Must time out promptly while cell A (350ms) is still running, well before HOST_TIMEOUT_GRACE_MS (2s).
		expect(elapsedMs).toBeLessThan(300);

		const [first, third] = await Promise.all([firstPromise, thirdPromise]);
		expect(first.exitCode).toBe(0);
		expect(first.output).toContain("a-ok");
		expect(third.exitCode).toBe(0);
		expect(third.output).toContain("a-start,a-end,c-ran");
		expect(liveVmContextCount()).toBe(1);
	});

	it("aborts a queued cell via its own signal without killing the running cell or shared worker", async () => {
		const key = `u5-queue-abort-${crypto.randomUUID()}`;
		const session = makeSession();
		await executeJs("globalThis.events = []", { sessionId: key, session });

		const firstPromise = executeJs("events.push('first-start'); await sleep(250); events.push('first-end'); 'ok'", {
			sessionId: key,
			session,
			timeoutMs: 2_000,
		});
		await Bun.sleep(20);

		const abortController = new AbortController();
		const t0 = performance.now();
		const queuedAbortedPromise = executeJs("events.push('aborted-ran')", {
			sessionId: key,
			session,
			signal: abortController.signal,
			timeoutMs: 2_000,
		});
		const thirdPromise = executeJs("events.push('third-ran'); events.join(',')", {
			sessionId: key,
			session,
			timeoutMs: 2_000,
		});

		await Bun.sleep(40);
		abortController.abort(new Error("caller cancelled queued cell"));

		const aborted = await expectSettles(queuedAbortedPromise, "queued aborted cell");
		const elapsedMs = performance.now() - t0;
		expect(aborted.cancelled).toBe(true);
		expect(aborted.exitCode).toBeUndefined();
		expect(aborted.output).not.toContain("Command timed out");
		expect(elapsedMs).toBeLessThan(220);

		const [first, third] = await Promise.all([firstPromise, thirdPromise]);
		expect(first.exitCode).toBe(0);
		expect(third.exitCode).toBe(0);
		expect(third.output).toContain("first-start,first-end,third-ran");
		expect(liveVmContextCount()).toBe(1);
	});
});
