import type { UsageStatistics } from "../session/session-manager";

export type MissionStatus = "active" | "paused" | "complete" | "dropped";

export type MissionProvenance = { source: "voyage"; runId: string; goalId: string } | { source: "user" };

export interface Goal {
	id: string;
	objective: string;
	status: MissionStatus;
	tokensUsed: number;
	timeUsedSeconds: number;
	createdAt: number;
	updatedAt: number;
	provenance?: MissionProvenance;
}

export interface MissionModeState {
	enabled: boolean;
	mode: "active" | "exiting";
	reason?: "completed";
	goal: Goal;
}
export interface MissionToolDetails {
	op: "create" | "get" | "complete" | "resume" | "drop" | "pause";
	goal?: Goal | null;
}

export type MissionRuntimeEvent =
	| { type: "mission_updated"; goal: Goal | null; state?: MissionModeState }
	| { type: "goal_continuation_requested"; prompt: string };

export type GoalTokenUsage = Pick<UsageStatistics, "input" | "output" | "cacheRead" | "cacheWrite">;

export function normalizeMission(candidate: unknown): Goal | null {
	if (typeof candidate !== "object" || candidate === null) return null;
	const value = candidate as Record<string, unknown>;
	if (
		typeof value.id !== "string" ||
		typeof value.objective !== "string" ||
		typeof value.status !== "string" ||
		typeof value.tokensUsed !== "number" ||
		typeof value.timeUsedSeconds !== "number" ||
		typeof value.createdAt !== "number" ||
		typeof value.updatedAt !== "number"
	) {
		return null;
	}
	const status = value.status === "budget-limited" ? "active" : value.status;
	if (status !== "active" && status !== "paused" && status !== "complete" && status !== "dropped") {
		return null;
	}
	const provenance = value.provenance;
	if (
		provenance !== undefined &&
		(!provenance ||
			typeof provenance !== "object" ||
			((provenance as Record<string, unknown>).source === "voyage" &&
				(typeof (provenance as Record<string, unknown>).runId !== "string" ||
					typeof (provenance as Record<string, unknown>).goalId !== "string")) ||
			((provenance as Record<string, unknown>).source !== "voyage" &&
				(provenance as Record<string, unknown>).source !== "user"))
	) {
		return null;
	}

	return {
		id: value.id,
		objective: value.objective,
		status,
		tokensUsed: value.tokensUsed,
		timeUsedSeconds: value.timeUsedSeconds,
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
		...(provenance ? { provenance: provenance as MissionProvenance } : {}),
	};
}

export function normalizeMissionModeState(candidate: MissionModeState | undefined): MissionModeState | undefined {
	if (!candidate) return undefined;
	const goal = normalizeMission(candidate.goal);
	if (!goal) return undefined;
	return { ...candidate, goal };
}
