import { sanitizeDisplayLine, sanitizeText } from "@sayknow-cli/utils";
import type { CanonicalSkcWorkflowSkill } from "../skill-state/active-state";
import type { SkillManifest } from "./workflow-manifest";

/** Markdown prose. Newlines stay; terminal controls are removed. */
function terminalText(value: string): string {
	return sanitizeText(value);
}

/** One status row. Breaks collapse, then terminal controls are removed. */
function terminalLine(value: string): string {
	return sanitizeDisplayLine(value);
}

function scalar(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stateObject(stateJson: Record<string, unknown>): Record<string, unknown> {
	const nested = stateJson.state;
	return isRecord(nested) ? nested : stateJson;
}

function receiptObject(state: Record<string, unknown>): Record<string, unknown> | undefined {
	return isRecord(state.receipt) ? state.receipt : undefined;
}

function artifactLinks(state: Record<string, unknown>): string[] {
	const links = new Set<string>();
	for (const key of [
		"artifact",
		"artifact_path",
		"artifact_url",
		"plan_path",
		"spec_path",
		"ledger_path",
		"storage_path",
		"state_path",
	]) {
		const value = scalar(state[key]);
		if (value) links.add(value);
	}
	const artifacts = state.artifacts;
	if (Array.isArray(artifacts)) {
		for (const artifact of artifacts) {
			const value = scalar(artifact);
			if (value) links.add(value);
			if (isRecord(artifact)) {
				for (const key of ["path", "url", "href"]) {
					const nested = scalar(artifact[key]);
					if (nested) links.add(nested);
				}
			}
		}
	}
	return [...links];
}

function keyStateFields(state: Record<string, unknown>, manifest: SkillManifest): Array<[string, string]> {
	const keys = new Set<string>([
		"active",
		"current_phase",
		"phase",
		"status",
		"updated_at",
		"session_id",
		...manifest.hudFields,
	]);
	const fields: Array<[string, string]> = [];
	for (const key of keys) {
		const value = scalar(state[key]);
		if (value !== undefined) fields.push([key, value]);
		if (fields.length >= 10) break;
	}
	return fields;
}

const COMPACT_ELIDE_KEYS = new Set([
	"rounds",
	"ontology_snapshots",
	"architect_findings",
	"new_requirements",
	"ci_gates",
	"research_findings",
]);

export const STATE_FIELD_ALLOWLIST = [
	"skill",
	"phase",
	"current_phase",
	"next",
	"active",
	"status",
	"fresh",
	"fresh_until",
	"receipt",
	"artifact_path",
	"plan_path",
	"spec_path",
	"run_id",
	"stage",
	"stage_n",
	"session_id",
	"updated_at",
	"handoff_to",
	"handoff_from",
	"counts",
	"hud",
] as const;

export type StateProjectionField = (typeof STATE_FIELD_ALLOWLIST)[number];

export interface StateStatusSummary {
	skill: CanonicalSkcWorkflowSkill;
	phase: string;
	active: boolean;
	fresh: boolean;
	fresh_until?: string;
	next: string[];
	receipt_status: string;
	storage_path: string;
}

function compactStateFields(state: Record<string, unknown>): Array<[string, string]> {
	const fields: Array<[string, string]> = [];
	const nested = isRecord(state.state) ? state.state : undefined;
	for (const key of COMPACT_ELIDE_KEYS) {
		const value = Array.isArray(state[key])
			? state[key]
			: nested && Array.isArray(nested[key])
				? nested[key]
				: undefined;
		if (Array.isArray(value)) fields.push([key, `${value.length} entries (elided)`]);
	}
	return fields;
}

export function compactProjectStateJson(
	skill: CanonicalSkcWorkflowSkill,
	stateJson: Record<string, unknown>,
	manifest: SkillManifest,
): Record<string, unknown> {
	const state = stateObject(stateJson);
	const compact = projectStateFields(skill, stateJson, manifest, STATE_FIELD_ALLOWLIST);
	const elisions: Record<string, unknown> = {};
	const nested = isRecord(state.state) ? state.state : undefined;
	for (const key of COMPACT_ELIDE_KEYS) {
		if (Array.isArray(state[key])) {
			elisions[key] = { type: "array", count: (state[key] as unknown[]).length, pointer: `/${key}` };
		} else if (nested && Array.isArray(nested[key])) {
			elisions[key] = { type: "array", count: (nested[key] as unknown[]).length, pointer: `/state/${key}` };
		}
	}
	if (Object.keys(elisions).length) compact.elided = elisions;
	return compact;
}

export function projectStateFields(
	skill: CanonicalSkcWorkflowSkill,
	stateJson: Record<string, unknown>,
	manifest: SkillManifest,
	fields: readonly StateProjectionField[],
): Record<string, unknown> {
	const state = stateObject(stateJson);
	const phase = scalar(state.current_phase) ?? scalar(state.phase) ?? manifest.initialState;
	const receipt = receiptObject(state);
	const freshUntil = receipt ? scalar(receipt.fresh_until) : undefined;
	const projected: Record<string, unknown> = {};
	for (const field of fields) {
		switch (field) {
			case "skill":
				projected.skill = skill;
				break;
			case "phase":
			case "current_phase":
				projected[field] = phase;
				break;
			case "next":
				projected.next = manifest.transitions
					.filter(transition => transition.from === phase)
					.map(transition => transition.to);
				break;
			case "fresh":
				projected.fresh = freshUntil ? Date.parse(freshUntil) > Date.now() : false;
				break;
			case "fresh_until":
				projected.fresh_until = freshUntil;
				break;
			case "receipt":
				projected.receipt = receipt;
				break;
			default:
				projected[field] = state[field];
		}
	}
	return projected;
}

export function buildStateStatusSummary(
	skill: CanonicalSkcWorkflowSkill,
	stateJson: Record<string, unknown>,
	manifest: SkillManifest,
	storagePath: string,
): StateStatusSummary {
	const state = stateObject(stateJson);
	const phase = scalar(state.current_phase) ?? scalar(state.phase) ?? manifest.initialState;
	const receipt = receiptObject(state);
	const freshUntil = receipt ? scalar(receipt.fresh_until) : undefined;
	return {
		skill,
		phase,
		active: state.active !== false,
		fresh: freshUntil ? Date.parse(freshUntil) > Date.now() : false,
		...(freshUntil ? { fresh_until: freshUntil } : {}),
		next: manifest.transitions.filter(transition => transition.from === phase).map(transition => transition.to),
		receipt_status: receipt ? (scalar(receipt.status) ?? "present") : "missing",
		storage_path: storagePath,
	};
}

export function renderStateStatusLine(summary: StateStatusSummary): string {
	const freshness = summary.fresh ? "fresh" : "stale";
	const phase = terminalLine(summary.phase);
	const next = summary.next.length ? summary.next.map(item => terminalLine(item)).join(",") : "none";
	return `${summary.skill}: phase=${phase} ${freshness} next=${next}\n`;
}

export function renderContractMarkdown(skill: CanonicalSkcWorkflowSkill, contract: unknown): string {
	const record = isRecord(contract) ? contract : {};
	const lines = [`# ${skill} state contract`, ""];
	for (const [key, value] of Object.entries(record)) {
		const label = terminalLine(key);
		if (Array.isArray(value)) lines.push(`- ${label}: ${value.length} entries (--json for full)`);
		else if (isRecord(value)) lines.push(`- ${label}: object (${Object.keys(value).length} keys, --json for full)`);
		else if (value !== undefined) lines.push(`- ${label}: ${terminalText(String(value))}`);
	}
	return `${lines.join("\n")}\n`;
}

export function renderHistoryMarkdown(history: {
	entries: unknown[];
	limit: number;
	since?: string;
	truncated: boolean;
}): string {
	const lines = ["# state audit history", "", `- entries: ${history.entries.length}`, `- limit: ${history.limit}`];
	if (history.since) lines.push(`- since: ${terminalLine(history.since)}`);
	lines.push(`- truncated: ${history.truncated ? "yes" : "no"}`);
	for (const entry of history.entries) {
		if (!isRecord(entry)) continue;
		const ts = terminalLine(scalar(entry.ts) ?? "unknown-time");
		const skill = terminalLine(scalar(entry.skill) ?? "unknown-skill");
		const verb = terminalLine(scalar(entry.verb) ?? "unknown-verb");
		lines.push(`- ${ts} ${skill} ${verb}`);
	}
	return `${lines.join("\n")}\n`;
}

export function renderVoyageStatusMarkdown(summary: {
	exists: boolean;
	status: string;
	paths: { goalsPath: string; ledgerPath?: string };
	skcObjective?: string;
	currentGoal?: { id: string; status: string; title?: string; objective?: string };
	counts: Record<string, number>;
	goals: unknown[];
	nudgeBudget?: number;
	nudgeCount?: number;
	nudgeRemaining?: number;
	nudgeGoalId?: string;
	nudgeTargetKind?: string;
	legacyVerificationRecords?: {
		preservedReadOnly: true;
		requiresReverificationForCompletion: true;
		goalIds: string[];
	};
}): string {
	const goalsPath = terminalLine(summary.paths.goalsPath);
	if (!summary.exists)
		return `# Voyage status\n\n- status: missing\n- No Voyage plan found at ${goalsPath}. Run \`skc voyage create-goals --brief "..."\` first.\n`;
	const counts = Object.entries(summary.counts)
		.map(([key, value]) => `${terminalLine(key)}=${value}`)
		.join(" ");
	const lines = [
		"# Voyage status",
		"",
		`- status: ${terminalLine(summary.status)}`,
		`- goals: ${summary.goals.length} (${counts})`,
	];
	if (summary.skcObjective) lines.push(`- objective: ${terminalText(summary.skcObjective)}`);
	if (summary.currentGoal)
		lines.push(`- current: ${terminalLine(summary.currentGoal.id)} (${terminalLine(summary.currentGoal.status)})`);
	if (summary.nudgeBudget !== undefined && summary.nudgeGoalId) {
		const used = summary.nudgeCount ?? 0;
		const remaining = summary.nudgeRemaining ?? Math.max(0, summary.nudgeBudget - used);
		const target = summary.nudgeTargetKind ? ` target=${terminalLine(summary.nudgeTargetKind)}` : "";
		lines.push(
			`- nudge: ${terminalLine(summary.nudgeGoalId)} ${used}/${summary.nudgeBudget} used (${remaining} remaining)${target}`,
		);
	}
	if (summary.legacyVerificationRecords && summary.legacyVerificationRecords.goalIds.length > 0) {
		const ids = summary.legacyVerificationRecords.goalIds.map(id => terminalLine(id)).join(", ");
		lines.push(
			`- legacy_verification_records: ${ids} (preserved for read-only lookup; new completion judgments require re-verification)`,
		);
	}
	lines.push(`- goals_path: ${goalsPath}`);
	if (summary.paths.ledgerPath) lines.push(`- ledger_path: ${terminalLine(summary.paths.ledgerPath)}`);
	return `${lines.join("\n")}\n`;
}

export function renderOctoStatusMarkdown(snapshot: {
	octo_name: string;
	phase: string;
	tmux_target?: string;
	tmux_session?: string;
	state_dir: string;
	task_total: number;
	task_counts: Record<string, number>;
	workers: Array<{ id: string; status: string }>;
	notification_summary?: { total: number; replay_eligible: number; by_state: Record<string, number> };
	integration_by_worker?: Record<string, { status?: string; conflict_files?: string[] }>;
}): string {
	const counts = Object.entries(snapshot.task_counts)
		.map(([key, value]) => `${key}=${value}`)
		.join(" ");
	const lines = [
		"# octo status",
		"",
		`- octo: ${snapshot.octo_name}`,
		`- phase: ${snapshot.phase}`,
		`- tmux: ${snapshot.tmux_target || snapshot.tmux_session || "none"}`,
		`- state: ${snapshot.state_dir}`,
		`- tasks: ${snapshot.task_total} (${counts})`,
		`- workers: ${snapshot.workers.length} (${snapshot.workers.map(worker => `${worker.id}:${worker.status}`).join(" ")})`,
	];
	if (snapshot.notification_summary) {
		lines.push(
			`- notifications: total=${snapshot.notification_summary.total} replay_eligible=${snapshot.notification_summary.replay_eligible}`,
		);
	}
	const integrations = Object.entries(snapshot.integration_by_worker ?? {});
	if (integrations.length)
		lines.push(
			`- integrations: ${integrations.map(([worker, state]) => `${worker}:${state.status ?? "unknown"}`).join(" ")}`,
		);
	return `${lines.join("\n")}\n`;
}

export function renderStateMarkdown(
	skill: CanonicalSkcWorkflowSkill,
	stateJson: Record<string, unknown>,
	manifest: SkillManifest,
): string {
	const state = stateObject(stateJson);
	const phase = scalar(state.current_phase) ?? scalar(state.phase) ?? manifest.initialState;
	const next = manifest.transitions.filter(transition => transition.from === phase).map(transition => transition.to);
	const receipt = receiptObject(state);
	const receiptStatus = receipt ? (scalar(receipt.status) ?? "present") : "missing";
	const artifacts = artifactLinks(state);
	const fields = keyStateFields(state, manifest);

	const lines = [`# ${skill} state`, "", `- Current phase: ${terminalText(phase)}`];
	lines.push(`- Valid next transitions: ${next.length ? next.map(item => terminalLine(item)).join(", ") : "none"}`);
	if (fields.length) {
		lines.push("- Key fields:");
		for (const [key, value] of fields) lines.push(`  - ${terminalLine(key)}: ${terminalText(value)}`);
	} else {
		lines.push("- Key fields: none");
	}
	lines.push(`- Receipt: ${terminalText(receiptStatus)}`);
	if (receipt) {
		const mutationId = scalar(receipt.mutation_id);
		const freshUntil = scalar(receipt.fresh_until);
		if (mutationId) lines.push(`  - mutation_id: ${terminalText(mutationId)}`);
		if (freshUntil) lines.push(`  - fresh_until: ${terminalText(freshUntil)}`);
	}
	if (artifacts.length) {
		lines.push("- Artifacts:");
		for (const artifact of artifacts) lines.push(`  - ${terminalText(artifact)}`);
	}
	const compactFields = compactStateFields(state);
	if (compactFields.length) {
		lines.push("- Compact elisions:");
		for (const [key, value] of compactFields) lines.push(`  - ${terminalLine(key)}: ${terminalText(value)}`);
	}
	return `${lines.join("\n")}\n`;
}
