/**
 * Runtime-only activity ledger for the activity map side pane.
 *
 * `reduceActivity` is a pure reducer over `ActivityEvent`s; `ActivityLedger`
 * wraps it with the session/Antigravity adapters, a `mutationEpoch` for render
 * memo keys, and a cached immutable snapshot. Kept: per-station counts,
 * `{ station, name }` rows, the current model ID, the old and new model ID of
 * each `◆` row, and
 * bounded tool call id and hook signature hash lists for pairing/dedupe; never
 * arguments, paths, titles, rule bodies, or tool output. No timers and no
 * render requests.
 */
import type { AntigravityToolActivity } from "../../antigravity/acp-runtime";
import type { AgentSessionEvent } from "../../session/agent-session";
import {
	type ActivityName,
	classifyAntigravityActivity,
	classifyToolCall,
	STATION_LABELS,
	type StationId,
	toActivityName,
	toModelName,
} from "./station-classifier";

const MAX_RUNNING = 256;
const MAX_ENDED_IDS = 256;
const MAX_ANTIGRAVITY_IDS = 256;
const MAX_HOOK_SIGNATURES = 64;
const MAX_FEED_KEPT = 64;
/** Rows the snapshot feed exposes; the renderer may select fewer via `selectFeedRows`. */
export const ACTIVITY_FEED_VISIBLE = 16;

const STATION_IDS = Object.keys(STATION_LABELS) as StationId[];

export type ActivityEvent =
	| { readonly type: "call_start"; readonly callId: string; readonly station: StationId; readonly name: ActivityName }
	| {
			readonly type: "call_end";
			readonly callId: string;
			/** Used only when the call was never started. */
			readonly station: StationId;
			readonly name: ActivityName;
			readonly failed: boolean;
			/** `details.async.state === "running"`: the call keeps running until `call_settle`. */
			readonly background: boolean;
	  }
	| { readonly type: "call_settle"; readonly callId: string; readonly failed: boolean }
	| { readonly type: "agent_start" }
	| { readonly type: "agent_end" }
	| { readonly type: "user_message" }
	| { readonly type: "model_start" }
	| { readonly type: "model_end"; readonly modelId: ActivityName }
	| { readonly type: "compaction_start" }
	| { readonly type: "compaction_end"; readonly failed: boolean }
	| { readonly type: "retry" }
	| { readonly type: "hook"; readonly signature: string; readonly name: ActivityName }
	| { readonly type: "rules"; readonly names: readonly ActivityName[] }
	| {
			readonly type: "antigravity";
			readonly callId: string;
			readonly failed: boolean;
			readonly station: StationId;
			readonly name: ActivityName;
	  }
	| { readonly type: "subagents"; readonly count: number }
	| { readonly type: "reset" };

export type FeedRowKind = "running" | "done" | "failed" | "model-change";

export interface FeedRow {
	readonly kind: FeedRowKind;
	readonly station: StationId;
	readonly name: ActivityName;
	/** Model-change rows only: the previous model id. */
	readonly previousName?: ActivityName;
	/** Extra rows folded into this one (`+N`). */
	readonly folded: number;
}

interface RunningCall {
	readonly callId: string;
	readonly station: StationId;
	readonly name: ActivityName;
	readonly background: boolean;
}

interface StationTally {
	readonly total: number;
	readonly errors: number;
}

export interface ActivityState {
	readonly tallies: Readonly<Record<StationId, StationTally>>;
	/** Start order, oldest first. */
	readonly running: readonly RunningCall[];
	/** Completed/failed/model-change rows after folding, oldest first. */
	readonly feed: readonly FeedRow[];
	readonly streaming: boolean;
	readonly compacting: boolean;
	readonly modelId: ActivityName | undefined;
	readonly activeSubagents: number;
	readonly endedIds: readonly string[];
	/**
	 * Calls `agent_end` cleared while running: already counted, so a late end is consumed here
	 * once. Kept apart from `endedIds` so a burst of newer ends cannot push them out first.
	 * ponytail: capped at 256, so more than 256 never-ended cleared calls across turns can be
	 * counted again when they finally end; widen the window if that ever shows up.
	 */
	readonly clearedIds: readonly string[];
	readonly antigravityIds: readonly string[];
	readonly hookSignatures: readonly string[];
}

const EMPTY_TALLY: StationTally = { total: 0, errors: 0 };

export const INITIAL_ACTIVITY_STATE: ActivityState = {
	tallies: Object.fromEntries(STATION_IDS.map(id => [id, EMPTY_TALLY])) as Record<StationId, StationTally>,
	running: [],
	feed: [],
	streaming: false,
	compacting: false,
	modelId: undefined,
	activeSubagents: 0,
	endedIds: [],
	clearedIds: [],
	antigravityIds: [],
	hookSignatures: [],
};

function pushCapped<T>(list: readonly T[], item: T, cap: number): readonly T[] {
	const next = [...list, item];
	return next.length > cap ? next.slice(next.length - cap) : next;
}

function tally(state: ActivityState, station: StationId, total: number, errors: number): ActivityState["tallies"] {
	const current = state.tallies[station];
	return { ...state.tallies, [station]: { total: current.total + total, errors: current.errors + errors } };
}

/** Consecutive completed rows of one station fold into the newest; failed and model-change rows never fold. */
function pushFeed(feed: readonly FeedRow[], row: FeedRow): readonly FeedRow[] {
	const last = feed.at(-1);
	if (row.kind === "done" && last?.kind === "done" && last.station === row.station) {
		return [...feed.slice(0, -1), { ...row, folded: last.folded + 1 }];
	}
	return pushCapped(feed, row, MAX_FEED_KEPT);
}

/** Record one finished activity (counts its errors and feed row; `total` is the caller's concern). */
function finish(
	state: ActivityState,
	station: StationId,
	name: ActivityName,
	failed: boolean,
	total: number,
): ActivityState {
	return {
		...state,
		tallies: tally(state, station, total, failed ? 1 : 0),
		feed: pushFeed(state.feed, { kind: failed ? "failed" : "done", station, name, folded: 0 }),
	};
}

function endRunning(state: ActivityState, call: RunningCall, failed: boolean): ActivityState {
	const ended: ActivityState = {
		...state,
		running: state.running.filter(entry => entry !== call),
		endedIds: pushCapped(state.endedIds, call.callId, MAX_ENDED_IDS),
	};
	return finish(ended, call.station, call.name, failed, 0);
}

/** Pure reducer. Returns `state` itself when the event changes nothing. */
export function reduceActivity(state: ActivityState, event: ActivityEvent): ActivityState {
	switch (event.type) {
		case "call_start": {
			if (
				state.endedIds.includes(event.callId) ||
				state.clearedIds.includes(event.callId) ||
				state.running.some(call => call.callId === event.callId)
			) {
				return state;
			}
			// Past the running cap a start is dropped uncounted; its end then counts it once as an
			// end without start. Evicting an older call instead would count that call twice.
			// ponytail: an over-cap call that never ends is never counted; track ids if that matters.
			if (state.running.length >= MAX_RUNNING) return state;
			const call: RunningCall = {
				callId: event.callId,
				station: event.station,
				name: event.name,
				background: false,
			};
			return {
				...state,
				running: [...state.running, call],
				tallies: tally(state, event.station, 1, 0),
			};
		}
		case "call_end": {
			const call = state.running.find(entry => entry.callId === event.callId);
			if (call) {
				if (!event.background) return endRunning(state, call, event.failed);
				if (call.background) return state;
				return {
					...state,
					running: state.running.map(entry => (entry === call ? { ...call, background: true } : entry)),
				};
			}
			if (state.clearedIds.includes(event.callId)) {
				return {
					...state,
					clearedIds: state.clearedIds.filter(id => id !== event.callId),
					endedIds: pushCapped(state.endedIds, event.callId, MAX_ENDED_IDS),
				};
			}
			if (state.endedIds.includes(event.callId)) return state;
			if (event.background) {
				if (state.running.length >= MAX_RUNNING) {
					// Over the cap: count the detached call now; its later settle is ignored.
					return {
						...state,
						endedIds: pushCapped(state.endedIds, event.callId, MAX_ENDED_IDS),
						tallies: tally(state, event.station, 1, 0),
					};
				}
				const started: RunningCall = {
					callId: event.callId,
					station: event.station,
					name: event.name,
					background: true,
				};
				return {
					...state,
					running: [...state.running, started],
					tallies: tally(state, event.station, 1, 0),
				};
			}
			// End without start: record the completion directly.
			const ended = { ...state, endedIds: pushCapped(state.endedIds, event.callId, MAX_ENDED_IDS) };
			return finish(ended, event.station, event.name, event.failed, 1);
		}
		case "call_settle": {
			const call = state.running.find(entry => entry.callId === event.callId);
			return call ? endRunning(state, call, event.failed) : state;
		}
		case "agent_start":
			return state.antigravityIds.length === 0 ? state : { ...state, antigravityIds: [] };
		case "agent_end": {
			const kept = state.running.filter(call => call.background);
			if (kept.length === state.running.length && !state.streaming) return state;
			let clearedIds = state.clearedIds;
			for (const call of state.running) {
				if (!call.background) clearedIds = pushCapped(clearedIds, call.callId, MAX_RUNNING);
			}
			return {
				...state,
				running: kept.length === state.running.length ? state.running : kept,
				clearedIds,
				streaming: false,
			};
		}
		case "user_message": {
			const cleared = STATION_IDS.some(id => state.tallies[id].errors > 0)
				? {
						...state,
						tallies: Object.fromEntries(
							STATION_IDS.map(id => [id, { total: state.tallies[id].total, errors: 0 }]),
						) as Record<StationId, StationTally>,
					}
				: state;
			return finish(cleared, "you", "message" as ActivityName, false, 1);
		}
		case "model_start":
			return { ...state, streaming: true, tallies: tally(state, "model", 1, 0) };
		case "model_end": {
			if (!state.streaming && state.modelId === event.modelId) return state;
			const next: ActivityState = { ...state, streaming: false, modelId: event.modelId };
			if (state.modelId === undefined || state.modelId === event.modelId) return next;
			return {
				...next,
				feed: pushFeed(state.feed, {
					kind: "model-change",
					station: "model",
					name: event.modelId,
					previousName: state.modelId,
					folded: 0,
				}),
			};
		}
		case "compaction_start":
			return state.compacting ? state : { ...state, compacting: true };
		case "compaction_end":
			return finish({ ...state, compacting: false }, "model", "compaction" as ActivityName, event.failed, 0);
		case "retry":
			return finish(state, "model", "retry" as ActivityName, false, 0);
		case "hook": {
			if (state.hookSignatures.includes(event.signature)) return state;
			const recorded = {
				...state,
				hookSignatures: pushCapped(state.hookSignatures, event.signature, MAX_HOOK_SIGNATURES),
			};
			return finish(recorded, "hooks", event.name, false, 1);
		}
		case "rules": {
			let next = state;
			for (const name of event.names) next = finish(next, "hooks", name, false, 1);
			return next;
		}
		case "antigravity": {
			if (state.antigravityIds.includes(event.callId)) return state;
			const recorded = {
				...state,
				antigravityIds: pushCapped(state.antigravityIds, event.callId, MAX_ANTIGRAVITY_IDS),
			};
			return finish(recorded, event.station, event.name, event.failed, 1);
		}
		case "subagents": {
			const count = Number.isFinite(event.count) ? Math.max(0, Math.floor(event.count)) : 0;
			return count === state.activeSubagents ? state : { ...state, activeSubagents: count };
		}
		case "reset":
			return INITIAL_ACTIVITY_STATE;
	}
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

export interface StationSnapshot {
	readonly running: number;
	/** Session total. */
	readonly total: number;
	/** Failures since the last non-synthetic user message. */
	readonly errors: number;
	/** Running calls; Agents uses `max(running calls, active subagents)`. */
	readonly concurrency: number;
}

export interface ActivitySnapshot {
	readonly stations: Readonly<Record<StationId, StationSnapshot>>;
	readonly model: { readonly streaming: boolean; readonly compacting: boolean };
	/** Running calls across all stations (title row). */
	readonly runningCount: number;
	/** Completed rows (end order) then running rows (start order), at most `ACTIVITY_FEED_VISIBLE`. */
	readonly feed: readonly FeedRow[];
	/** Newest running tool call plus how many others run; with none running, Model `request` / `compaction` while the model streams or auto-compaction runs; otherwise undefined. */
	readonly now: { readonly station: StationId; readonly name: ActivityName; readonly more: number } | undefined;
}

/**
 * Pick at most `maxRows` feed rows: running rows stay pinned but take at most
 * half the rows (at least one); the excess folds into the last shown running
 * row as `+N`. Completed rows fill the rest, newest kept.
 */
export function selectFeedRows(rows: readonly FeedRow[], maxRows: number): readonly FeedRow[] {
	if (maxRows <= 0) return [];
	const running = rows.filter(row => row.kind === "running");
	const completed = rows.filter(row => row.kind !== "running");
	const runningCap = Math.max(1, Math.floor(maxRows / 2));
	let shownRunning = running;
	if (running.length > runningCap) {
		const hidden = running.slice(runningCap).reduce((sum, row) => sum + 1 + row.folded, 0);
		shownRunning = running.slice(0, runningCap);
		const last = shownRunning[runningCap - 1]!;
		shownRunning = [...shownRunning.slice(0, -1), { ...last, folded: last.folded + hidden }];
	}
	const completedRoom = maxRows - shownRunning.length;
	const shownCompleted = completedRoom > 0 ? completed.slice(-completedRoom) : [];
	return [...shownCompleted, ...shownRunning];
}

function buildSnapshot(state: ActivityState): ActivitySnapshot {
	const runningBy = new Map<StationId, number>();
	for (const call of state.running) runningBy.set(call.station, (runningBy.get(call.station) ?? 0) + 1);
	const modelRunning = (state.streaming ? 1 : 0) + (state.compacting ? 1 : 0);
	const stations = Object.fromEntries(
		STATION_IDS.map(id => {
			const running = (runningBy.get(id) ?? 0) + (id === "model" ? modelRunning : 0);
			const concurrency = id === "agents" ? Math.max(running, state.activeSubagents) : running;
			const { total, errors } = state.tallies[id];
			return [id, { running, total, errors, concurrency }];
		}),
	) as Record<StationId, StationSnapshot>;
	const runningRows = state.running.map(
		(call): FeedRow => ({ kind: "running", station: call.station, name: call.name, folded: 0 }),
	);
	const newest = state.running.at(-1);
	// With no tool call running, the model's own work is the newest activity: the now row never
	// reads idle while the model streams or compacts.
	const modelWork = state.compacting ? "compaction" : state.streaming ? "request" : undefined;
	return {
		stations,
		model: { streaming: state.streaming, compacting: state.compacting },
		runningCount: state.running.length,
		feed: selectFeedRows([...state.feed, ...runningRows], ACTIVITY_FEED_VISIBLE),
		now: newest
			? { station: newest.station, name: newest.name, more: state.running.length - 1 }
			: modelWork && { station: "model", name: modelWork as ActivityName, more: 0 },
	};
}

// ---------------------------------------------------------------------------
// Ledger + adapters
// ---------------------------------------------------------------------------

function asyncStateOf(details: unknown): string | undefined {
	if (typeof details !== "object" || details === null) return undefined;
	const asyncInfo = (details as { async?: unknown }).async;
	if (typeof asyncInfo !== "object" || asyncInfo === null) return undefined;
	const state = (asyncInfo as { state?: unknown }).state;
	return typeof state === "string" ? state : undefined;
}

function resultDetails(result: unknown): unknown {
	return typeof result === "object" && result !== null ? (result as { details?: unknown }).details : undefined;
}

/** Map one session event to the ledger event it implies, if any. */
export function toActivityEvent(event: AgentSessionEvent): ActivityEvent | undefined {
	switch (event.type) {
		case "message_start": {
			const { message } = event;
			if (message.role === "user") return message.synthetic ? undefined : { type: "user_message" };
			if (message.role === "assistant") return { type: "model_start" };
			if (message.role === "hookMessage") {
				// Same dedupe key as the event controller, kept only as a hash.
				const signature = String(Bun.hash(`${message.role}:${message.customType}:${message.timestamp}`));
				return { type: "hook", signature, name: toActivityName(message.customType, "hook") };
			}
			return undefined;
		}
		case "message_end": {
			if (event.message.role !== "assistant") return undefined;
			return { type: "model_end", modelId: toModelName(event.message.model) };
		}
		case "tool_execution_start": {
			const { station, name } = classifyToolCall(event.toolName, event.args);
			return { type: "call_start", callId: event.toolCallId, station, name };
		}
		case "tool_execution_update": {
			const state = asyncStateOf(resultDetails(event.partialResult));
			if (state !== "completed" && state !== "failed") return undefined;
			return { type: "call_settle", callId: event.toolCallId, failed: state === "failed" };
		}
		case "tool_execution_end": {
			const { station, name } = classifyToolCall(event.toolName, undefined);
			return {
				type: "call_end",
				callId: event.toolCallId,
				station,
				name,
				failed: event.isError === true,
				background: asyncStateOf(resultDetails(event.result)) === "running",
			};
		}
		case "agent_start":
			return { type: "agent_start" };
		case "agent_end":
			return { type: "agent_end" };
		case "auto_compaction_start":
			return { type: "compaction_start" };
		case "auto_compaction_end":
			return { type: "compaction_end", failed: event.errorMessage !== undefined };
		case "auto_retry_start":
			return { type: "retry" };
		case "stream_rule_triggered":
			return { type: "rules", names: event.rules.map(rule => toActivityName(rule.name, "rule")) };
		default:
			return undefined;
	}
}

export class ActivityLedger {
	#state: ActivityState = INITIAL_ACTIVITY_STATE;
	#epoch = 0;
	#snapshot: ActivitySnapshot | undefined;

	/** Increments only when the snapshot-visible state changes. */
	get mutationEpoch(): number {
		return this.#epoch;
	}

	apply(event: ActivityEvent): void {
		const prev = this.#state;
		const next = reduceActivity(prev, event);
		if (next === prev) return;
		this.#state = next;
		if (
			next.tallies !== prev.tallies ||
			next.running !== prev.running ||
			next.feed !== prev.feed ||
			next.streaming !== prev.streaming ||
			next.compacting !== prev.compacting ||
			next.activeSubagents !== prev.activeSubagents
		) {
			this.#epoch++;
			this.#snapshot = undefined;
		}
	}

	applySessionEvent(event: AgentSessionEvent): void {
		const activity = toActivityEvent(event);
		if (activity) this.apply(activity);
	}

	applyAntigravityActivity(activity: AntigravityToolActivity): void {
		const classified = classifyAntigravityActivity(activity);
		if (classified.status === "ignored") return;
		this.apply({
			type: "antigravity",
			callId: activity.toolCallId,
			failed: classified.status === "failed",
			station: classified.station,
			name: classified.name,
		});
	}

	/** Agents concurrency is `max(running agent calls, this count)`. */
	setActiveSubagentCount(count: number): void {
		this.apply({ type: "subagents", count });
	}

	/** Same object until the next visible mutation. */
	snapshot(): ActivitySnapshot {
		this.#snapshot ??= buildSnapshot(this.#state);
		return this.#snapshot;
	}

	reset(): void {
		this.apply({ type: "reset" });
	}
}
