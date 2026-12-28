import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Snowflake } from "@sayknow-cli/utils";
import { type Goal, type MissionModeState, type MissionProvenance, normalizeMission } from "../missions/state";

import {
	buildSessionContext,
	loadEntriesFromFile,
	type ModeChangeEntry,
	type SessionEntry,
} from "../session/session-manager";
import { sessionStateDir, sessionVoyageDir } from "./session-layout";
import { resolveSkcSessionForRead, resolveSkcSessionForWrite, writeSessionActivityMarker } from "./session-resolution";
import { removeFileAudited, writeJsonAtomic } from "./state-writer";

export const SKC_SESSION_FILE_ENV = "SKC_SESSION_FILE";
export const SKC_SESSION_ID_ENV = "SKC_SESSION_ID";
export const SKC_SESSION_CWD_ENV = "SKC_SESSION_CWD";

const REQUEST_VERSION = 1;
export const DEFAULT_VOYAGE_OBJECTIVE =
	"Complete the durable voyage plan in .skc/voyage/goals.json, including later accepted/appended stories, under the original brief constraints; use .skc/voyage/ledger.jsonl as the audit trail.";

export interface PendingMissionModeRequest {
	version: typeof REQUEST_VERSION;
	kind: "mission_mode_request";
	source: "voyage";
	objective: string;
	createdAt: string;
	goalsPath?: string;
	provenance: Extract<MissionProvenance, { source: "voyage" }>;

	/**
	 * Session id that produced this request (from SKC_SESSION_ID). When present,
	 * only the originating session may consume it, so concurrent sessions sharing
	 * the same `.skc` project state never auto-run each other's voyage.
	 */
	sessionId?: string;
}

export type CurrentSessionGoalModeWriteResult =
	| { status: "unavailable"; reason: "missing_session_file" | "empty_session_file" }
	| { status: "existing_goal"; goal: Goal }
	| { status: "updated"; goal: Goal; sessionFile: string };

interface VoyagePlanShape {
	skcObjective?: unknown;
	goals?: Array<{ id?: unknown }>;
}

function isEnoent(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT"
	);
}

function requestPath(cwd: string, sessionId: string): string {
	return path.join(sessionStateDir(cwd, sessionId), "mission-mode-request.json");
}

function voyageGoalsPath(cwd: string, sessionId: string): string {
	return path.join(sessionVoyageDir(cwd, sessionId), "goals.json");
}

function isCreateGoalsArg(value: string): boolean {
	return value === "create-goals" || value === "create";
}

export function isVoyageCreateGoalsInvocation(args: readonly string[]): boolean {
	if (args.includes("--help") || args.includes("-h")) return false;
	const command = args.find(arg => !arg.startsWith("-"));
	return command !== undefined && isCreateGoalsArg(command);
}

export async function readVoyageSkcObjective(
	cwd: string,
	sessionId?: string | null,
): Promise<{ objective: string; goalsPath: string; provenance: Extract<MissionProvenance, { source: "voyage" }> }> {
	const session = sessionId?.trim()
		? { skcSessionId: sessionId.trim() }
		: await resolveSkcSessionForRead(cwd, { envSessionId: process.env.SKC_SESSION_ID });
	const goalsPath = voyageGoalsPath(cwd, session.skcSessionId);
	try {
		const plan = (await Bun.file(goalsPath).json()) as VoyagePlanShape;
		const objective = typeof plan.skcObjective === "string" ? plan.skcObjective.trim() : "";
		const goalId = typeof plan.goals?.[0]?.id === "string" ? plan.goals[0].id : "aggregate";
		return {
			objective: objective || DEFAULT_VOYAGE_OBJECTIVE,
			goalsPath,
			provenance: { source: "voyage", runId: session.skcSessionId, goalId },
		};
	} catch (error) {
		if (isEnoent(error)) {
			return {
				objective: DEFAULT_VOYAGE_OBJECTIVE,
				goalsPath,
				provenance: { source: "voyage", runId: session.skcSessionId, goalId: "aggregate" },
			};
		}

		throw error;
	}
}

export async function writePendingMissionModeRequest(input: {
	cwd: string;
	objective: string;
	goalsPath?: string;
	sessionId?: string | null;
	provenance?: Extract<MissionProvenance, { source: "voyage" }>;
}): Promise<PendingMissionModeRequest> {
	const objective = input.objective.trim();
	if (!objective) throw new Error("goal objective is required");
	const resolvedSessionId =
		input.sessionId?.trim() ||
		resolveSkcSessionForWrite(input.cwd, { envSessionId: process.env.SKC_SESSION_ID }).skcSessionId;
	const sessionId = resolvedSessionId;
	const request: PendingMissionModeRequest = {
		version: REQUEST_VERSION,
		kind: "mission_mode_request",
		source: "voyage",
		objective,
		createdAt: new Date().toISOString(),
		goalsPath: input.goalsPath,
		provenance: input.provenance ?? { source: "voyage", runId: sessionId, goalId: "aggregate" },

		...(sessionId ? { sessionId } : {}),
	};
	const filePath = requestPath(input.cwd, sessionId);
	await writeJsonAtomic(filePath, request, {
		cwd: input.cwd,
		audit: { category: "state", verb: "write", owner: "skc-runtime", sessionId },
	});
	await writeSessionActivityMarker(input.cwd, sessionId, { writer: "mission-mode-request", path: filePath });
	return request;
}

function goalFromModeData(modeData: Record<string, unknown> | undefined): Goal | null {
	return normalizeMission(modeData?.goal);
}

function isNonTerminalMission(goal: Goal | null): goal is Goal {
	return goal !== null && goal.status !== "complete" && goal.status !== "dropped";
}

function matchesMissionModeRequest(existingMission: Goal, objective: string, provenance: Goal["provenance"]): boolean {
	const existingProvenance = existingMission.provenance;
	if (existingProvenance?.source === "voyage" && provenance?.source === "voyage") {
		return existingProvenance.runId === provenance.runId && existingProvenance.goalId === provenance.goalId;
	}
	// Legacy goals have no durable identity. Only an exact normalized objective can
	// establish that they are the same goal.
	return existingMission.objective.trim() === objective;
}

function hasProvenDifferentDurablePlan(existingMission: Goal, provenance: Goal["provenance"]): boolean {
	const existingProvenance = existingMission.provenance;
	return (
		existingProvenance?.source === "voyage" &&
		provenance?.source === "voyage" &&
		existingProvenance.runId !== provenance.runId
	);
}

function createMissionModeState(objective: string, provenance: Goal["provenance"]): MissionModeState {
	const now = Date.now();
	const goal: Goal = {
		id: String(Snowflake.next()),
		objective,
		status: "active",
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: now,
		updatedAt: now,
		...(provenance ? { provenance } : {}),
	};
	return { enabled: true, mode: "active", goal };
}

function nextSessionEntryId(entries: readonly SessionEntry[]): string {
	const existing = new Set(entries.map(entry => entry.id));
	for (let index = 0; index < 100; index++) {
		const id = crypto.randomUUID().slice(-8);
		if (!existing.has(id)) return id;
	}
	return String(Snowflake.next());
}

export async function writeCurrentSessionMissionModeState(input: {
	sessionFile?: string | null;
	objective: string;
	provenance?: Goal["provenance"];
}): Promise<CurrentSessionGoalModeWriteResult> {
	const sessionFile = input.sessionFile?.trim();
	if (!sessionFile) return { status: "unavailable", reason: "missing_session_file" };

	const objective = input.objective.trim();
	if (!objective) throw new Error("goal objective is required");

	const fileEntries = await loadEntriesFromFile(sessionFile);
	const entries = fileEntries.filter((entry): entry is SessionEntry => entry.type !== "session");
	if (fileEntries.length === 0) return { status: "unavailable", reason: "empty_session_file" };

	const requestedProvenance = input.provenance;
	const context = buildSessionContext(entries);
	const existingMission = goalFromModeData(context.modeData);
	if ((context.mode === "mission" || context.mode === "mission_paused") && isNonTerminalMission(existingMission)) {
		if (matchesMissionModeRequest(existingMission, objective, requestedProvenance)) {
			return { status: "existing_goal", goal: existingMission };
		}
		// A legacy or user goal cannot establish that the incoming voyage request
		// belongs to a different durable plan. Preserve it rather than overwriting
		// active user work; only a distinct voyage run ID may replace it.
		if (!hasProvenDifferentDurablePlan(existingMission, requestedProvenance)) {
			return { status: "existing_goal", goal: existingMission };
		}
	}

	const state = createMissionModeState(objective, requestedProvenance);
	const entry: ModeChangeEntry = {
		type: "mode_change",
		id: nextSessionEntryId(entries),
		parentId: entries.at(-1)?.id ?? null,
		timestamp: new Date().toISOString(),
		mode: "mission",
		data: { goal: state.goal },
	};
	// The session transcript file lives outside `.skc/` (SKC_SESSION_FILE), so it is not a
	// sanctioned-writer target; append directly.
	await fs.appendFile(sessionFile, `${JSON.stringify(entry)}\n`);
	return { status: "updated", goal: state.goal, sessionFile };
}

export async function consumePendingMissionModeRequest(
	cwd: string,
	currentSessionId?: string | null,
): Promise<PendingMissionModeRequest | null> {
	const session = currentSessionId?.trim()
		? { skcSessionId: currentSessionId.trim() }
		: await resolveSkcSessionForRead(cwd, { envSessionId: process.env.SKC_SESSION_ID });
	const filePath = requestPath(cwd, session.skcSessionId);
	let raw: unknown;
	try {
		raw = await Bun.file(filePath).json();
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	const candidate = raw as Partial<PendingMissionModeRequest>;
	if (
		candidate.version !== REQUEST_VERSION ||
		candidate.kind !== "mission_mode_request" ||
		candidate.source !== "voyage" ||
		typeof candidate.objective !== "string" ||
		candidate.objective.trim().length === 0
	) {
		return null;
	}
	// Session isolation: a request stamped with an owning session id may only be
	// consumed by that same session. Leave another session's request untouched
	// (do not delete it) so its rightful owner can still pick it up. Legacy/unscoped
	// requests (no sessionId) remain consumable by any session in this cwd.
	const ownerSessionId = typeof candidate.sessionId === "string" ? candidate.sessionId.trim() : "";
	if (ownerSessionId && ownerSessionId !== session.skcSessionId) {
		return null;
	}
	await removeFileAudited(filePath, {
		cwd,
		audit: { category: "prune", verb: "remove", owner: "skc-runtime", sessionId: session.skcSessionId },
	}).catch(error => {
		if (!isEnoent(error)) throw error;
	});
	return { ...candidate, objective: candidate.objective.trim() } as PendingMissionModeRequest;
}

export function buildSkcRuntimeSessionEnv(input: {
	sessionFile?: string | null;
	sessionId?: string | null;
	cwd?: string | null;
}): Record<string, string> {
	const env: Record<string, string> = {};
	if (input.sessionFile) env[SKC_SESSION_FILE_ENV] = input.sessionFile;
	if (input.sessionId) env[SKC_SESSION_ID_ENV] = input.sessionId;
	if (input.cwd) env[SKC_SESSION_CWD_ENV] = input.cwd;
	return env;
}
