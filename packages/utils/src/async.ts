/**
 * Wrap a promise with a timeout and optional abort signal.
 * Rejects with the given message if the timeout fires first.
 * Cleans up all listeners on settlement.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
	if (signal?.aborted) {
		// The operation has already started, even when cancellation wins immediately.
		void promise.catch(() => {});
		const reason = signal.reason instanceof Error ? signal.reason : new Error("Aborted");
		return Promise.reject(reason);
	}

	const { promise: wrapped, resolve, reject } = Promise.withResolvers<T>();
	let settled = false;
	const timeoutId = setTimeout(() => {
		if (settled) return;
		settled = true;
		if (signal) signal.removeEventListener("abort", onAbort);
		reject(new Error(message));
	}, ms);

	const onAbort = () => {
		if (settled) return;
		settled = true;
		clearTimeout(timeoutId);
		reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
	};

	if (signal) {
		signal.addEventListener("abort", onAbort, { once: true });
	}

	promise.then(
		value => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutId);
			if (signal) signal.removeEventListener("abort", onAbort);
			resolve(value);
		},
		err => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutId);
			if (signal) signal.removeEventListener("abort", onAbort);
			reject(err);
		},
	);

	return wrapped;
}

/**
 * Whether `work` settles, either way, within `ms`.
 *
 * Racing against `Bun.sleep` instead leaves the sleep running after `work` is done, and the
 * process cannot exit until it ends.
 */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
	const { promise: expired, resolve } = Promise.withResolvers<false>();
	const timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1), false);
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => true,
			),
			expired,
		]);
	} finally {
		clearTimeout(timer);
	}
}
