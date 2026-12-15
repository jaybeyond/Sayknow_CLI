import { afterEach, describe, expect, it, vi } from "bun:test";
import { iterateWithIdleTimeout } from "../src/utils/idle-iterator";

async function waitForTimerRegistration(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("iterateWithIdleTimeout lazy watchdog parity", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("handles an empty iterator without closing or firing callbacks", async () => {
		let returnCalls = 0;
		let idleCalls = 0;
		let firstItemCalls = 0;
		const controller = new AbortController();
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						return { done: true as const, value: undefined };
					},
					async return() {
						returnCalls++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};
		const items: string[] = [];
		for await (const item of iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 50,
			idleTimeoutMs: 50,
			errorMessage: "stream idle",
			abortSignal: controller.signal,
			onIdle: () => {
				idleCalls++;
			},
			onFirstItemTimeout: () => {
				firstItemCalls++;
			},
		})) {
			items.push(item);
		}
		expect(items).toEqual([]);
		expect(returnCalls).toBe(0);
		expect(idleCalls).toBe(0);
		expect(firstItemCalls).toBe(0);
	});

	it("rejects immediately when AbortSignal is already aborted and closes the source once", async () => {
		let returnCalls = 0;
		let nextCalls = 0;
		const controller = new AbortController();
		controller.abort(new Error("already cancelled"));
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						nextCalls++;
						return { done: false as const, value: "never" };
					},
					async return() {
						returnCalls++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};
		const iterator = iterateWithIdleTimeout(source, {
			idleTimeoutMs: 50,
			errorMessage: "stream idle",
			abortSignal: controller.signal,
		});
		await expect(iterator.next()).rejects.toThrow("already cancelled");
		expect(nextCalls).toBe(0);
		expect(returnCalls).toBe(1);
	});

	it("aborts immediately while awaiting next() and removes the abort listener on cleanup", async () => {
		const controller = new AbortController();
		const addSpy = vi.spyOn(controller.signal, "addEventListener");
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
		let returnCalls = 0;
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						return Promise.withResolvers<IteratorResult<string>>().promise;
					},
					async return() {
						returnCalls++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};

		const iterator = iterateWithIdleTimeout(source, {
			idleTimeoutMs: 60_000,
			errorMessage: "stream idle",
			abortSignal: controller.signal,
		});

		const pending = iterator.next();
		await waitForTimerRegistration();
		controller.abort("esc pressed");
		await expect(pending).rejects.toThrow("esc pressed");
		expect(returnCalls).toBe(1);
		expect(addSpy).toHaveBeenCalledTimes(1);
		expect(removeSpy).toHaveBeenCalledTimes(1);
	});

	it("detects an AbortSignal fired between yielded items before calling next() again", async () => {
		const controller = new AbortController();
		let nextCalls = 0;
		let returnCalls = 0;
		const source: AsyncIterable<number> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						nextCalls++;
						return { done: false as const, value: nextCalls };
					},
					async return() {
						returnCalls++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};

		const seen: number[] = [];
		const consume = async () => {
			for await (const value of iterateWithIdleTimeout(source, {
				idleTimeoutMs: 5_000,
				errorMessage: "stream idle",
				abortSignal: controller.signal,
			})) {
				seen.push(value);
				controller.abort(new Error("aborted between yields"));
			}
		};
		await expect(consume()).rejects.toThrow("aborted between yields");
		expect(seen).toEqual([1]);
		expect(nextCalls).toBe(1);
		expect(returnCalls).toBe(1);
	});

	it("propagates both async rejections and synchronous throws from source.next()", async () => {
		const asyncFailure = new Error("async next failed");
		const syncFailure = new Error("sync next failed");
		let asyncReturns = 0;
		let syncReturns = 0;

		const asyncSource: AsyncIterable<number> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						throw asyncFailure;
					},
					async return() {
						asyncReturns++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};
		const syncSource: AsyncIterable<number> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						throw syncFailure;
					},
					async return() {
						syncReturns++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};

		const controller = new AbortController();
		await expect(
			iterateWithIdleTimeout(asyncSource, {
				idleTimeoutMs: 1000,
				errorMessage: "stream idle",
				abortSignal: controller.signal,
			}).next(),
		).rejects.toBe(asyncFailure);
		await expect(
			iterateWithIdleTimeout(syncSource, {
				idleTimeoutMs: 1000,
				errorMessage: "stream idle",
				abortSignal: controller.signal,
			}).next(),
		).rejects.toBe(syncFailure);
		expect(asyncReturns).toBe(1);
		expect(syncReturns).toBe(1);
	});

	it("uses a single lazy timer without re-arming setTimeout on every progress item", async () => {
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
		const controller = new AbortController();
		let step = 0;
		const waiters: Array<(res: IteratorResult<string>) => void> = [];
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						if (step < 5) {
							step++;
							const { promise, resolve } = Promise.withResolvers<IteratorResult<string>>();
							waiters.push(resolve);
							return promise;
						}
						return Promise.resolve({ done: true as const, value: undefined });
					},
				};
			},
		};

		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 50,
			idleTimeoutMs: 50,
			errorMessage: "stream idle",
			abortSignal: controller.signal,
		});

		const received: string[] = [];
		for (let i = 0; i < 5; i++) {
			const nextPromise = iterator.next();
			await waitForTimerRegistration();
			// Advance 20ms per item: cumulative 100ms > 50ms window, proving deadline reset on yield.
			vi.advanceTimersByTime(20);
			waiters[i]!({ done: false, value: `tok-${i}` });
			const res = await nextPromise;
			if (!res.done) received.push(res.value);
		}
		expect((await iterator.next()).done).toBe(true);
		expect(received).toEqual(["tok-0", "tok-1", "tok-2", "tok-3", "tok-4"]);
		// Initial timer + lazy reschedules at 50ms/100ms — strictly fewer than 5 per-item timers.
		expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(3);
		expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
	});

	it("reschedules promptly when transitioning from a longer first-item timeout to a shorter idle timeout", async () => {
		vi.useFakeTimers();
		let idleFired = 0;
		const source = (async function* () {
			yield "first";
			await Promise.withResolvers<never>().promise;
		})();
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 5_000,
			idleTimeoutMs: 25,
			errorMessage: "stream idle",
			onIdle: () => {
				idleFired++;
			},
		});

		expect((await iterator.next()).value).toBe("first");
		const pending = iterator.next();
		await waitForTimerRegistration();
		vi.advanceTimersByTime(25);
		const error = await pending.catch(err => err);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe("stream idle");
		expect(idleFired).toBe(1);
	});

	it("lets a slow consumer win a buffered microtask item ahead of a 0ms idle budget, while rejecting a stalled source", async () => {
		let now = 0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		let deliverBuffered = true;
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						if (deliverBuffered) {
							return Promise.resolve({ done: false as const, value: "buffered-item" });
						}
						return Promise.withResolvers<IteratorResult<string>>().promise;
					},
				};
			},
		};
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 10,
			idleTimeoutMs: 10,
			errorMessage: "stream idle",
		});

		// First progress item arrives at t=0 -> idle deadline is t=10.
		expect((await iterator.next()).value).toBe("buffered-item");
		// Consumer stalls past the idle deadline before reading the next item.
		now = 50;
		// Buffered microtask item must still win over the clamped 0ms watchdog timer.
		expect((await iterator.next()).value).toBe("buffered-item");

		// Now source genuinely hangs and consumer is already past deadline (t=100 vs deadline 60).
		deliverBuffered = false;
		now = 100;
		await expect(iterator.next()).rejects.toThrow("stream idle");
	});
});
