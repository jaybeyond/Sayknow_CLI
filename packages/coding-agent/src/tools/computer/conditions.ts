/**
 * `wait_for` conditions (plan stage 2) and the AX snapshot diff (plan K4).
 *
 * Pure logic: the caller supplies `observe()` (native AX snapshot, running apps,
 * live-stream change counters) and this module only polls and judges. Nothing here
 * touches the native controller, so exclusion policy (K6) is enforced by whoever
 * builds the observation — excluded apps must never appear in it.
 */
import * as z from "zod/v4";
import type { ComputerAxElement, ComputerAxSnapshotDetails } from "../computer";

/** K4 identity fields; optional until every snapshot source carries them. */
export type ConditionAxElement = ComputerAxElement & { ref?: string; token?: string; selector?: string };

/** A snapshot as `observe()` reports it. `windowTitles` comes from the native snapshot. */
export type ConditionAxSnapshot = ComputerAxSnapshotDetails & {
	elements?: readonly ConditionAxElement[];
	windowTitles?: string[];
};

export interface ConditionObservation {
	snapshot?: ConditionAxSnapshot;
	/** Bundle ids or app names currently running. Undefined means "not observed". */
	runningApps?: readonly string[];
	/** Live stream change state keyed by `stream_id` (plan stage 6). */
	screens?: Readonly<Record<string, { changeSeq: number; msSinceChange: number }>>;
}

const nonEmpty = z.string().trim().min(1).max(200);

/** K4 matcher: exactly a ref, or a role with optional name/identifier. Conditions match when ≥1 element fits. */
const matcherSchema = z.union([
	z.strictObject({ ref: nonEmpty }),
	z.strictObject({ role: nonEmpty, name: nonEmpty.optional(), identifier: nonEmpty.optional() }),
]);

const leafSchema = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("element_exists"), target: matcherSchema }),
	z.strictObject({ type: z.literal("element_gone"), target: matcherSchema }),
	z.strictObject({ type: z.literal("element_enabled"), target: matcherSchema }),
	z.strictObject({ type: z.literal("value_contains"), target: matcherSchema, text: z.string().min(1).max(200) }),
	z.strictObject({ type: z.literal("window_exists"), title_contains: nonEmpty.optional() }),
	z.strictObject({ type: z.literal("app_running"), app: nonEmpty }),
	z.strictObject({ type: z.literal("ax_changed") }),
	z.strictObject({
		type: z.literal("screen_stable"),
		stream_id: nonEmpty,
		quiet_ms: z.number().int().min(100).max(60_000),
	}),
	z.strictObject({ type: z.literal("screen_changed"), stream_id: nonEmpty }),
]);

const MAX_CHILDREN = 8;
const innerGroupSchema = z.strictObject({
	type: z.enum(["all", "any"]),
	conditions: z.array(leafSchema).min(1).max(MAX_CHILDREN),
});

/** Closed grammar: leaves plus `all`/`any` nested at most two levels deep. */
export const conditionSchema = z.union([
	leafSchema,
	z.strictObject({
		type: z.enum(["all", "any"]),
		conditions: z
			.array(z.union([leafSchema, innerGroupSchema]))
			.min(1)
			.max(MAX_CHILDREN),
	}),
]);

export type ComputerCondition = z.infer<typeof conditionSchema>;
type ElementMatcher = z.infer<typeof matcherSchema>;

const SECURE_ROLE = "AXSecureTextField";

function isSecure(element: ConditionAxElement): boolean {
	return element.role === SECURE_ROLE || element.subrole === SECURE_ROLE;
}

function normalizeName(value: string | undefined): string | undefined {
	const normalized = value?.trim().replace(/\s+/g, " ").toLowerCase();
	return normalized ? normalized : undefined;
}

function matches(element: ConditionAxElement, matcher: ElementMatcher): boolean {
	if ("ref" in matcher) return element.ref === matcher.ref;
	if (element.role !== matcher.role) return false;
	if (matcher.identifier !== undefined && element.identifier !== matcher.identifier) return false;
	if (matcher.name === undefined) return true;
	const wanted = normalizeName(matcher.name);
	return [element.title, element.label, element.placeholder].some(name => normalizeName(name) === wanted);
}

function findMatches(observation: ConditionObservation, matcher: ElementMatcher): ConditionAxElement[] {
	return (observation.snapshot?.elements ?? []).filter(element => matches(element, matcher));
}

/**
 * Judge one observation. `baseline` is the first observation of the wait; `ax_changed`
 * and `screen_changed` compare against it. Unobserved inputs are false, never true.
 */
export function evaluateCondition(
	condition: ComputerCondition,
	observation: ConditionObservation,
	baseline: ConditionObservation,
): boolean {
	switch (condition.type) {
		case "all":
			return condition.conditions.every(child => evaluateCondition(child, observation, baseline));
		case "any":
			return condition.conditions.some(child => evaluateCondition(child, observation, baseline));
		case "element_exists":
			return findMatches(observation, condition.target).length > 0;
		case "element_gone":
			// A missing snapshot is not proof of absence.
			return observation.snapshot?.elements !== undefined && findMatches(observation, condition.target).length === 0;
		case "element_enabled":
			return findMatches(observation, condition.target).some(element => element.enabled);
		case "value_contains":
			return findMatches(observation, condition.target).some(
				element => !isSecure(element) && (element.valuePreview?.includes(condition.text) ?? false),
			);
		case "window_exists": {
			const titles = observation.snapshot?.windowTitles;
			if (!titles) return false;
			const wanted = normalizeName(condition.title_contains);
			if (wanted === undefined) return titles.length > 0;
			return titles.some(title => normalizeName(title)?.includes(wanted) ?? false);
		}
		case "app_running": {
			const wanted = condition.app.toLowerCase();
			return observation.runningApps?.some(app => app.toLowerCase() === wanted) ?? false;
		}
		case "ax_changed": {
			const before = baseline.snapshot;
			const after = observation.snapshot;
			if (!before?.elements || !after?.elements) return false;
			if (before.pid !== after.pid) return true;
			const diff = diffSnapshots(before, after);
			return diff.added.length + diff.removed.length + diff.changed.length > 0;
		}
		case "screen_stable": {
			const screen = observation.screens?.[condition.stream_id];
			return screen !== undefined && screen.msSinceChange >= condition.quiet_ms;
		}
		case "screen_changed": {
			const before = baseline.screens?.[condition.stream_id];
			const now = observation.screens?.[condition.stream_id];
			return before !== undefined && now !== undefined && now.changeSeq > before.changeSeq;
		}
	}
}

export type ConditionWaitStatus = "timeout" | "cancelled";

export class ConditionWaitError extends Error {
	readonly code: "COMPUTER_WAIT_TIMEOUT" | "COMPUTER_CANCELLED";
	constructor(
		readonly status: ConditionWaitStatus,
		readonly polls: number,
		readonly elapsedMs: number,
		/** Last observation seen, for the caller's own content-free summary. */
		readonly lastObservation: ConditionObservation | undefined,
	) {
		super(
			status === "timeout"
				? `Condition not met within ${elapsedMs}ms after ${polls} polls`
				: `Condition wait cancelled after ${polls} polls`,
		);
		this.name = "ConditionWaitError";
		this.code = status === "timeout" ? "COMPUTER_WAIT_TIMEOUT" : "COMPUTER_CANCELLED";
	}
}

export const MIN_POLL_MS = 100;
export const MAX_POLL_MS = 500;

const TIMED_OUT = Symbol("timeout");
const CANCELLED = Symbol("cancelled");

/**
 * Poll `observe()` until `condition` holds. Backoff 100 → 500ms. Resolves the satisfying
 * observation; rejects with `ConditionWaitError` on deadline or abort. A hung `observe()`
 * cannot outlive the deadline or the signal.
 */
export async function waitForCondition(
	condition: ComputerCondition,
	observe: () => Promise<ConditionObservation>,
	timeoutMs: number,
	signal?: AbortSignal,
	checkActive?: () => void,
): Promise<ConditionObservation> {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be a positive number");
	const parsed = conditionSchema.parse(condition);
	const started = Date.now();
	const deadline = started + timeoutMs;
	let polls = 0;
	let baseline: ConditionObservation | undefined;
	let last: ConditionObservation | undefined;
	let delay = MIN_POLL_MS;

	const fail = (status: ConditionWaitStatus) => new ConditionWaitError(status, polls, Date.now() - started, last);

	// Resolves to a sentinel when the deadline passes or the signal fires, whichever is first.
	const interrupt = <T>(work: Promise<T>, untilMs: number): Promise<T | typeof TIMED_OUT | typeof CANCELLED> => {
		const { promise, resolve, reject } = Promise.withResolvers<typeof TIMED_OUT | typeof CANCELLED>();
		// Supervisor suspension can arrive during an AX read or between polls.
		const monitor =
			checkActive &&
			setInterval(() => {
				try {
					checkActive();
				} catch (error) {
					reject(error);
				}
			}, MIN_POLL_MS);
		const onAbort = () => resolve(CANCELLED);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		const timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, untilMs - Date.now()));
		return Promise.race([work, promise]).finally(() => {
			clearTimeout(timer);
			if (monitor) clearInterval(monitor);
			signal?.removeEventListener("abort", onAbort);
		});
	};

	while (true) {
		if (signal?.aborted) throw fail("cancelled");
		if (Date.now() >= deadline) throw fail("timeout");
		const observed = await interrupt(observe(), deadline);
		checkActive?.();
		if (observed === CANCELLED) throw fail("cancelled");
		if (observed === TIMED_OUT) throw fail("timeout");
		polls++;
		last = observed;
		baseline ??= observed;
		if (evaluateCondition(parsed, observed, baseline)) return observed;
		const slept = await interrupt(Bun.sleep(delay), Math.min(deadline, Date.now() + delay));
		if (slept === CANCELLED) throw fail("cancelled");
		delay = Math.min(delay * 2, MAX_POLL_MS);
	}
}

export type AxChangedField = "name" | "value" | "enabled" | "frame";

export interface AxSnapshotDiff {
	added: { ref: string; role: string; name?: string }[];
	removed: { ref: string; role: string; name?: string }[];
	/** Field names only; values are never reported. */
	changed: { ref: string; role: string; name?: string; fields: AxChangedField[] }[];
	truncated: boolean;
}

export const MAX_DIFF_ENTRIES = 60;
const MAX_DIFF_NAME_CHARS = 80;

function displayName(element: ConditionAxElement): string | undefined {
	const name = (element.title ?? element.label ?? element.placeholder)?.trim().replace(/\s+/g, " ");
	return name ? name.slice(0, MAX_DIFF_NAME_CHARS) : undefined;
}

function nameKey(element: ConditionAxElement): string {
	return [element.title, element.label, element.placeholder].map(name => normalizeName(name) ?? "").join("\u0000");
}

/** Elements without a ref, and secure fields, are invisible to the diff (K4). */
function indexByRef(snapshot: ConditionAxSnapshot): Map<string, ConditionAxElement> {
	const byRef = new Map<string, ConditionAxElement>();
	for (const element of snapshot.elements ?? []) {
		if (!element.ref || isSecure(element)) continue;
		byRef.set(element.ref, element);
	}
	return byRef;
}

/**
 * Match two snapshots of the same app by ref. Reports role and a short display name,
 * plus which fields changed — never the old or new values.
 */
export function diffSnapshots(before: ConditionAxSnapshot, after: ConditionAxSnapshot): AxSnapshotDiff {
	const previous = indexByRef(before);
	const current = indexByRef(after);
	const diff: AxSnapshotDiff = { added: [], removed: [], changed: [], truncated: false };
	let count = 0;
	const push = <T>(list: T[], entry: T): void => {
		if (count >= MAX_DIFF_ENTRIES) {
			diff.truncated = true;
			return;
		}
		count++;
		list.push(entry);
	};

	for (const [ref, element] of current) {
		const old = previous.get(ref);
		if (!old) {
			push(diff.added, { ref, role: element.role, name: displayName(element) });
			continue;
		}
		const fields: AxChangedField[] = [];
		if (nameKey(old) !== nameKey(element)) fields.push("name");
		if (old.valuePreview !== element.valuePreview) fields.push("value");
		if (old.enabled !== element.enabled) fields.push("enabled");
		if (old.x !== element.x || old.y !== element.y || old.width !== element.width || old.height !== element.height)
			fields.push("frame");
		if (fields.length > 0) push(diff.changed, { ref, role: element.role, name: displayName(element), fields });
	}
	for (const [ref, element] of previous) {
		if (!current.has(ref)) push(diff.removed, { ref, role: element.role, name: displayName(element) });
	}
	return diff;
}
