/**
 * Pure parse + summarize for ledger-backed skill observability.
 *
 * Workflow progress for voyage/blueprint cannot be observed via subagent tool
 * events (those skills persist through `bash`-backed `skc` CLI calls whose tool
 * `details` carry no structured payload). The durable source of truth is the
 * append-only ledgers:
 *   - voyage: `.skc/voyage/ledger.jsonl`
 *   - blueprint:   `.skc/plans/blueprint/<run-id>/index.jsonl`
 *
 * This module is I/O-free: callers read the files and pass lines or already-parsed
 * rows. It feeds the compact HUD chip builders in `skill-state/workflow-hud.ts`
 * via the runtime sync paths. Display-string helpers stay theme-free.
 */

/* ------------------------------- voyage ------------------------------- */

/** Minimal projection of a voyage ledger row used for the HUD chip. */
export interface VoyageLedgerEventLite {
	/** Normalized from the row's `event` field, or `type` for reconcile rows. */
	event: string;
	goalId?: string;
	status?: string;
	timestamp?: string;
}

/**
 * Coerce an already-parsed ledger row into the lite shape. Accepts both the
 * `event`-keyed vocabulary (plan_created, goal_started, goal_checkpointed,
 * steering_accepted/rejected, review_blockers_recorded) and the `type`-keyed
 * reconcile-failure row (`type: "reconcile_failed"`). Returns undefined when no
 * event/type discriminator is present.
 */
export function coerceVoyageLedgerEvent(row: Record<string, unknown>): VoyageLedgerEventLite | undefined {
	const event = typeof row.event === "string" ? row.event : typeof row.type === "string" ? row.type : undefined;
	if (!event) return undefined;
	const lite: VoyageLedgerEventLite = { event };
	if (typeof row.goalId === "string") lite.goalId = row.goalId;
	if (typeof row.status === "string") lite.status = row.status;
	if (typeof row.timestamp === "string") lite.timestamp = row.timestamp;
	return lite;
}

/** Parse a single voyage ledger JSONL line; undefined for blank/malformed lines. */
export function parseVoyageLedgerLine(line: string): VoyageLedgerEventLite | undefined {
	const trimmed = line.trim();
	if (!trimmed) return undefined;
	let row: unknown;
	try {
		row = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
	return coerceVoyageLedgerEvent(row as Record<string, unknown>);
}

/** The most recent event, or undefined when the ledger is empty. */
export function latestVoyageLedgerEvent(events: readonly VoyageLedgerEventLite[]): VoyageLedgerEventLite | undefined {
	return events.length > 0 ? events[events.length - 1] : undefined;
}

/**
 * Best-effort latest event from raw ledger text: parses line-by-line and skips
 * blank/malformed rows so a torn or hand-edited ledger never throws on the HUD
 * path. Strict receipt consumers should keep using the validating reader.
 */
export function latestVoyageLedgerEventFromText(text: string): VoyageLedgerEventLite | undefined {
	const events: VoyageLedgerEventLite[] = [];
	for (const line of text.split(/\r?\n/)) {
		const event = parseVoyageLedgerLine(line);
		if (event) events.push(event);
	}
	return latestVoyageLedgerEvent(events);
}

/* -------------------------------- blueprint -------------------------------- */

/** Minimal projection of a blueprint `index.jsonl` row. */
export interface BlueprintIndexRow {
	stage: string;
	stageN?: number;
}

/** Stages that open a new consensus iteration when they appear in append order. */
const BLUEPRINT_ITERATION_OPENERS = new Set(["planner", "revision"]);

const BLUEPRINT_STAGE_CODES: Record<string, string> = {
	planner: "P",
	revision: "R",
	architect: "A",
	critic: "C",
	adr: "D",
	"post-interview": "I",
	final: "F",
};

const DEFAULT_STAGE_PRESENCE_CAP = 6;

/** Parse a single blueprint index JSONL line; undefined for blank/malformed lines. */
export function parseBlueprintIndexLine(line: string): BlueprintIndexRow | undefined {
	const trimmed = line.trim();
	if (!trimmed) return undefined;
	let row: unknown;
	try {
		row = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
	const record = row as Record<string, unknown>;
	if (typeof record.stage !== "string") return undefined;
	const out: BlueprintIndexRow = { stage: record.stage };
	if (typeof record.stage_n === "number") out.stageN = record.stage_n;
	return out;
}

export interface BlueprintIndexSummary {
	/** Number of consensus iterations (planner/revision boundaries), >= 0. */
	iteration: number;
	/** Stage names present in the current (latest) iteration, in append order. */
	currentStages: string[];
}

/**
 * Derive iteration count and current-iteration stage presence from index rows.
 *
 * `stage_n` is NOT used as the iteration key: it is stored verbatim per row and a
 * single planner/architect/critic pass can span multiple stage_n values. Instead,
 * a `planner` or `revision` row opens a new iteration and subsequent rows attach
 * to it. No verdict is derived here (index rows carry none).
 */
export function summarizeBlueprintIndex(rows: readonly BlueprintIndexRow[]): BlueprintIndexSummary {
	let iteration = 0;
	let currentStages: string[] = [];
	for (const row of rows) {
		if (BLUEPRINT_ITERATION_OPENERS.has(row.stage)) {
			iteration += 1;
			currentStages = [row.stage];
		} else {
			if (iteration === 0) iteration = 1;
			currentStages.push(row.stage);
		}
	}
	return { iteration, currentStages };
}

/**
 * Compact, theme-free presence string for the blueprint `stages` chip, e.g.
 * `P·A·C`. Collapses past `cap` with a "… N more" suffix. Returns undefined when
 * there are no stages.
 */
export function formatBlueprintStagePresence(
	stages: readonly string[],
	cap = DEFAULT_STAGE_PRESENCE_CAP,
): string | undefined {
	if (stages.length === 0) return undefined;
	const codes = stages.map(stage => BLUEPRINT_STAGE_CODES[stage] ?? stage.charAt(0).toUpperCase());
	if (codes.length <= cap) return codes.join("·");
	const shown = codes.slice(0, cap).join("·");
	const remaining = codes.length - cap;
	return `${shown} … ${remaining} more ${remaining === 1 ? "stage" : "stages"}`;
}
