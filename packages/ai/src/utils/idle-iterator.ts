import { $env } from "@sayknow-cli/utils";
import type { AssistantMessageEvent } from "../types";
import { isLocalBaseUrl, isLocalProvider } from "./local-endpoint";

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_FIRST_EVENT_TIMEOUT_MS = 100_000;
const KIMI_CODE_FIRST_EVENT_TIMEOUT_MS = 300_000;
const LOCAL_PROVIDER_STREAM_IDLE_TIMEOUT_MS = 300_000;
const LOCAL_PROVIDER_FIRST_EVENT_TIMEOUT_MS = 300_000;
/**
 * Anthropic models open a thinking block and can stay semantically silent for minutes
 * (only `ping` keepalives, which do not count as progress) before the tool call
 * arrives — observed: healthy Opus turns of ~10k output tokens taking 98–121 s, and
 * the next ones aborted at exactly 120 s. Ported from upstream #4097; widened to
 * 600 s by upstream #6441 after long-reasoning gaps still crossed 300 s.
 */
const ANTHROPIC_STREAM_IDLE_TIMEOUT_MS = 600_000;

/** Provider-specific idle window floor, or undefined for the shared default. */
export function getProviderStreamIdleTimeoutFallbackMs(provider: string, baseUrl?: string): number | undefined {
	if (provider === "anthropic") return ANTHROPIC_STREAM_IDLE_TIMEOUT_MS;
	if (isLocalProvider(provider) || isLocalBaseUrl(baseUrl)) return LOCAL_PROVIDER_STREAM_IDLE_TIMEOUT_MS;
	return undefined;
}

export function getProviderFirstEventTimeoutFallbackMs(provider: string, baseUrl?: string): number | undefined {
	if (provider === "kimi-code") return KIMI_CODE_FIRST_EVENT_TIMEOUT_MS;
	if (isLocalProvider(provider) || isLocalBaseUrl(baseUrl)) return LOCAL_PROVIDER_FIRST_EVENT_TIMEOUT_MS;
	return undefined;
}

function normalizeIdleTimeoutMs(value: string | undefined, fallback: number): number | undefined {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	if (parsed <= 0) return undefined;
	return Math.trunc(parsed);
}

/**
 * Returns the idle timeout used for provider streaming transports.
 *
 * `SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS` is honored first; `SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS` is a backward-compatible alias.
 * Set `SKC_STREAM_IDLE_TIMEOUT_MS=0` to disable the watchdog.
 *
 * Providers that legitimately stream much slower than the global default can pass
 * `fallbackMs` to widen the floor used when neither env var nor caller option is set.
 * Caller options still take precedence; env overrides still trump the fallback.
 */
export function getStreamIdleTimeoutMs(fallbackMs: number = DEFAULT_STREAM_IDLE_TIMEOUT_MS): number | undefined {
	return normalizeIdleTimeoutMs(
		$env.SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS ??
			$env.SKC_STREAM_IDLE_TIMEOUT_MS ??
			$env.SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS,
		fallbackMs,
	);
}

/**
 * Returns the `SKC_STREAM_IDLE_TIMEOUT_MS` value to suggest after a stream idle
 * watchdog fired. The suggestion must exceed the window that just elapsed, so it
 * doubles the larger of the configured override and the longest built-in
 * provider fallback; suggesting a provider's own default changes nothing.
 * Ported from upstream #6480.
 */
export function getStreamIdleTimeoutRemediationMs(): number {
	const configuredMs = getStreamIdleTimeoutMs(ANTHROPIC_STREAM_IDLE_TIMEOUT_MS) ?? 0;
	return 2 * Math.max(configuredMs, ANTHROPIC_STREAM_IDLE_TIMEOUT_MS);
}

/**
 * Returns the idle timeout used for OpenAI-family streaming transports.
 *
 * Honors `SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS` first (`SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS` is the legacy alias). Set `=0` to disable.
 */
export function getOpenAIStreamIdleTimeoutMs(fallbackMs: number = DEFAULT_STREAM_IDLE_TIMEOUT_MS): number | undefined {
	return normalizeIdleTimeoutMs($env.SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS ?? $env.SKC_STREAM_IDLE_TIMEOUT_MS, fallbackMs);
}

/**
 * Returns the timeout used while waiting for the first stream event.
 * The first token can legitimately take longer than later inter-event gaps,
 * so the default never undershoots the steady-state idle timeout.
 *
 * Set `SKC_STREAM_FIRST_EVENT_TIMEOUT_MS=0` to disable the watchdog.
 *
 * Providers whose first response can legitimately take longer (heavy reasoning,
 * slow cold-start proxies) can pass `fallbackMs` to widen the floor used when
 * neither env var nor caller option is set. Caller options still take precedence;
 * env overrides still trump the fallback.
 */
export function getStreamFirstEventTimeoutMs(
	idleTimeoutMs?: number,
	fallbackMs: number = DEFAULT_STREAM_FIRST_EVENT_TIMEOUT_MS,
): number | undefined {
	const fallback = idleTimeoutMs === undefined ? fallbackMs : Math.max(fallbackMs, idleTimeoutMs);
	return normalizeIdleTimeoutMs($env.SKC_STREAM_FIRST_EVENT_TIMEOUT_MS, fallback);
}

interface CodexStreamTimeoutPolicy {
	idleTimeoutMs: number | undefined;
	firstItemTimeoutMs: number;
	firstItemStartedAt: number;
}

const codexStreamTimeoutPolicies = new WeakMap<object, CodexStreamTimeoutPolicy>();

/** Resolve once at the stream boundary, without changing the raw WebSocket options. */
export function resolveCodexStreamTimeoutPolicy(options?: {
	streamIdleTimeoutMs?: number;
	streamFirstEventTimeoutMs?: number;
}): CodexStreamTimeoutPolicy {
	const idle = options?.streamIdleTimeoutMs;
	const first = options?.streamFirstEventTimeoutMs;
	const idleTimeoutMs =
		typeof idle === "number" && Number.isFinite(idle)
			? idle > 0
				? Math.trunc(idle)
				: undefined
			: getStreamIdleTimeoutMs(300_000);
	return {
		idleTimeoutMs,
		// Explicit zero prevents the iterator's legacy first-to-idle fallback.
		firstItemTimeoutMs:
			typeof first === "number" && Number.isFinite(first)
				? first > 0
					? Math.trunc(first)
					: 0
				: (getStreamFirstEventTimeoutMs(idleTimeoutMs, 300_000) ?? 0),
		firstItemStartedAt: Date.now(),
	};
}

/** Only fresh lazy-provider option objects are registered; callers may reuse theirs. */
export function carryCodexStreamTimeoutPolicy(options: object, policy: CodexStreamTimeoutPolicy): void {
	codexStreamTimeoutPolicies.set(options, policy);
}

export function takeCodexStreamTimeoutPolicy(options?: {
	streamIdleTimeoutMs?: number;
	streamFirstEventTimeoutMs?: number;
}): CodexStreamTimeoutPolicy {
	const policy = options && codexStreamTimeoutPolicies.get(options);
	if (options) codexStreamTimeoutPolicies.delete(options);
	return policy ?? resolveCodexStreamTimeoutPolicy(options);
}

export type Watchdog = NodeJS.Timeout | undefined;

/**
 * Longest delay setTimeout honors. Bun, like Node, fires any larger delay after 1 ms,
 * so a very long timeout (for example an env value meant as "effectively never")
 * would otherwise abort the stream immediately.
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

const dummyWatchdog = setTimeout(() => {}, 1);
clearTimeout(dummyWatchdog);

/**
 * Starts a watchdog that aborts a request if no first stream event arrives in time.
 * Call `markFirstEventReceived()` as soon as the first event is observed.
 */
export function createWatchdog(timeoutMs: number | undefined, onTimeout: () => void): Watchdog {
	if (timeoutMs !== undefined && timeoutMs > 0) {
		return setTimeout(onTimeout, Math.min(timeoutMs, MAX_TIMER_DELAY_MS));
	}
	return undefined;
}

/**
 * Semantic-progress predicate for {@link AssistantMessageEvent} streams: only a non-empty
 * text, thinking, reasoning-summary, or tool-call delta counts as model progress.
 */
export function isSemanticContentDelta(item: unknown): boolean {
	const event = item as AssistantMessageEvent;
	return (
		(event.type === "text_delta" ||
			event.type === "thinking_delta" ||
			event.type === "reasoning_summary_delta" ||
			event.type === "toolcall_delta") &&
		event.delta.length > 0
	);
}

export interface IdleTimeoutIteratorOptions {
	watchdog?: Watchdog;
	idleTimeoutMs?: number;
	firstItemTimeoutMs?: number;
	firstItemStartedAt?: number;
	/** Enforce absolute deadlines even when the next item is already buffered. */
	strictDeadline?: boolean;
	errorMessage: string;
	firstItemErrorMessage?: string;
	onIdle?: () => void;
	onFirstItemTimeout?: () => void;
	/**
	 * Optional semantic-progress predicate. Non-progress items are still yielded,
	 * but they do not reset the idle deadline. This prevents provider
	 * keepalive/no-op events from keeping a stalled tool call alive forever.
	 */
	isProgressItem?: (item: unknown) => boolean;
	/**
	 * Cancel iteration as soon as this signal aborts. Required for caller-driven
	 * cancellation (ESC) when the underlying transport does not surface signal
	 * aborts to the iterator (HTTP/2 proxies, native sockets, mocked fetch).
	 * Without this, the consumer sleeps on iterator.next() until the idle/first
	 * -event watchdog fires — observable as the issue #912 "Working… forever"
	 * symptom on the github-copilot provider.
	 */
	abortSignal?: AbortSignal;
}

const IDLE_TIMEOUT_SENTINEL = Symbol("idle-timeout");
const IDLE_ABORT_SENTINEL = Symbol("idle-abort");

/**
 * Yields items from an async iterable while enforcing a maximum idle gap between items.
 *
 * The first item may use a shorter timeout so stuck requests can be aborted and retried
 * before any user-visible content has streamed.
 */
export async function* iterateWithIdleTimeout<T>(
	iterable: AsyncIterable<T>,
	options: IdleTimeoutIteratorOptions,
): AsyncGenerator<T> {
	let watchdog = options.watchdog;
	const rawFirstItemTimeoutMs = options.firstItemTimeoutMs ?? options.idleTimeoutMs;
	const firstItemTimeoutMs =
		rawFirstItemTimeoutMs !== undefined && rawFirstItemTimeoutMs > 0 ? rawFirstItemTimeoutMs : undefined;
	const idleTimeoutMs =
		options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0 ? options.idleTimeoutMs : undefined;
	const abortSignal = options.abortSignal;
	const iterator = iterable[Symbol.asyncIterator]();
	let naturallyExhausted = false;
	let closed = false;

	const closeIterator = (): void => {
		if (closed) return;
		closed = true;
		const returnPromise = iterator.return?.();
		if (returnPromise) {
			void returnPromise.catch(() => {});
		}
	};

	if (abortSignal?.aborted) {
		closeIterator();
		throw abortReason(abortSignal);
	}

	let awaitingFirstItem = true;
	const markFirstItemReceived = (): void => {
		watchdog && clearTimeout(watchdog);
		watchdog = undefined;
		awaitingFirstItem = false;
	};

	const firstItemOrigin = options.firstItemStartedAt ?? (firstItemTimeoutMs !== undefined ? Date.now() : 0);
	const firstItemDeadlineAt = firstItemTimeoutMs !== undefined ? firstItemOrigin + firstItemTimeoutMs : undefined;
	let deadlineAt: number | undefined = firstItemDeadlineAt;
	let timer: NodeJS.Timeout | undefined;
	let timerTargetAt = 0;

	let activeResolve: ((result: IteratorResult<T>) => void) | undefined;
	let activeReject: ((error: unknown) => void) | undefined;

	const clearTimer = (): void => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
			timerTargetAt = 0;
		}
	};

	const onNextFulfilled = (result: IteratorResult<T>): void => {
		const resolve = activeResolve;
		if (resolve === undefined) return;
		activeResolve = undefined;
		activeReject = undefined;
		resolve(result);
	};

	const onNextRejected = (error: unknown): void => {
		const reject = activeReject;
		if (reject === undefined) return;
		activeResolve = undefined;
		activeReject = undefined;
		reject(error);
	};

	const onTimer = (): void => {
		timer = undefined;
		timerTargetAt = 0;
		const reject = activeReject;
		if (reject === undefined || deadlineAt === undefined) return;
		const now = Date.now();
		if (now < deadlineAt) {
			const delay = Math.min(deadlineAt - now, MAX_TIMER_DELAY_MS);
			timerTargetAt = now + delay;
			timer = setTimeout(onTimer, delay);
			return;
		}
		activeResolve = undefined;
		activeReject = undefined;
		reject(IDLE_TIMEOUT_SENTINEL);
	};

	const onAbort = (): void => {
		clearTimer();
		const reject = activeReject;
		if (reject === undefined) return;
		activeResolve = undefined;
		activeReject = undefined;
		reject(IDLE_ABORT_SENTINEL);
	};

	if (abortSignal) {
		abortSignal.addEventListener("abort", onAbort, { once: true });
	}

	const progressPredicate = options.isProgressItem;

	try {
		while (true) {
			if (abortSignal?.aborted) {
				closeIterator();
				throw abortReason(abortSignal);
			}

			if (options.strictDeadline && deadlineAt !== undefined && Date.now() >= deadlineAt) {
				if (awaitingFirstItem) options.onFirstItemTimeout?.();
				else options.onIdle?.();
				closeIterator();
				throw new Error(
					awaitingFirstItem ? (options.firstItemErrorMessage ?? options.errorMessage) : options.errorMessage,
				);
			}

			let result: IteratorResult<T>;
			if (deadlineAt === undefined && !abortSignal) {
				result = await iterator.next();
			} else {
				if (deadlineAt !== undefined) {
					const now = Date.now();
					// Arm/reschedule BEFORE calling iterator.next() so equal-deadline
					// periodic keepalives inside next() cannot register ahead of the watchdog.
					// Also reschedule when switching from a longer first-item window to a
					// shorter idle window (`deadlineAt < timerTargetAt`), or when a slow
					// consumer already overran `deadlineAt` (0ms timer lets buffered
					// microtask items settle first, matching the slow-consumer contract).
					if (timer === undefined || deadlineAt < timerTargetAt || now >= deadlineAt) {
						clearTimer();
						const delay = Math.min(Math.max(0, deadlineAt - now), MAX_TIMER_DELAY_MS);
						timerTargetAt = now + delay;
						timer = setTimeout(onTimer, delay);
					}
				}

				const { promise, resolve, reject } = Promise.withResolvers<IteratorResult<T>>();
				activeResolve = resolve;
				activeReject = reject;
				let nextPromise: Promise<IteratorResult<T>>;
				try {
					nextPromise = iterator.next();
				} catch (err) {
					activeResolve = undefined;
					activeReject = undefined;
					void promise.catch(() => {});
					if (abortSignal?.aborted) {
						closeIterator();
						throw abortReason(abortSignal);
					}
					throw err;
				}
				nextPromise.then(onNextFulfilled, onNextRejected);
				try {
					result = await promise;
				} catch (err) {
					if (err === IDLE_ABORT_SENTINEL) {
						closeIterator();
						throw abortReason(abortSignal!);
					}
					if (err === IDLE_TIMEOUT_SENTINEL) {
						if (!awaitingFirstItem) {
							options.onIdle?.();
						} else {
							options.onFirstItemTimeout?.();
						}
						closeIterator();
						throw new Error(
							!awaitingFirstItem
								? options.errorMessage
								: (options.firstItemErrorMessage ?? options.errorMessage),
						);
					}
					throw err;
				}
			}

			if (awaitingFirstItem && firstItemDeadlineAt !== undefined && Date.now() >= firstItemDeadlineAt) {
				options.onFirstItemTimeout?.();
				closeIterator();
				throw new Error(options.firstItemErrorMessage ?? options.errorMessage);
			}

			if (result.done) {
				naturallyExhausted = true;
				markFirstItemReceived();
				return;
			}

			const item = result.value;
			// Non-progress items (e.g. provider keepalives, synthetic `start` events that
			// arrive before the model has produced any tokens) MUST NOT flip us out of
			// `awaitingFirstItem` or extend `deadlineAt`.
			let progress = true;
			if (progressPredicate) {
				try {
					progress = progressPredicate(item);
				} catch {
					progress = true;
				}
			}
			if (progress) {
				markFirstItemReceived();
				if (idleTimeoutMs !== undefined) {
					deadlineAt = Date.now() + idleTimeoutMs;
				} else {
					deadlineAt = undefined;
					clearTimer();
				}
			}
			yield item;
		}
	} finally {
		activeResolve = undefined;
		activeReject = undefined;
		clearTimer();
		if (abortSignal) {
			abortSignal.removeEventListener("abort", onAbort);
		}
		if (!naturallyExhausted) closeIterator();
	}
}

function abortReason(signal: AbortSignal): Error {
	const reason = signal.reason;
	if (reason instanceof Error) return reason;
	if (typeof reason === "string") return new Error(reason);
	return new Error("Request was aborted");
}
