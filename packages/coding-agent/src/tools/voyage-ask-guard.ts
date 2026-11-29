import type { AgentTool } from "@sayknow-cli/agent-core";
import { consumeVoyageAskNudge, isVoyageAskBlocked, type VoyageAskBlockDiagnostic } from "../skc-runtime/voyage-guard";
import { ToolError } from "./tool-errors";

const VOYAGE_ASK_GUARD = Symbol.for("sayknow-cli.voyageAskGuard");

type GuardedTool = AgentTool & { [VOYAGE_ASK_GUARD]?: true };

export interface VoyageAskGuardContext {
	activeSkillState?: { skill?: string; session_id?: string } | null;
	sessionId?: string | null;
}

const UPSTREAM_PLANNING_ASK_SKILLS = new Set(["sonar", "blueprint"]);

function normalizedActiveSkill(context?: VoyageAskGuardContext): string | undefined {
	const skill = context?.activeSkillState?.skill?.trim();
	return skill || undefined;
}

function sessionScopedAskGuardId(context: VoyageAskGuardContext, activeSkill: string | undefined): string | undefined {
	if (activeSkill !== "voyage" && !UPSTREAM_PLANNING_ASK_SKILLS.has(activeSkill ?? "")) return undefined;
	const activeSessionId = context.activeSkillState?.session_id?.trim();
	if (activeSessionId) return activeSessionId;
	const sessionId = context.sessionId?.trim();
	return sessionId || undefined;
}

export function formatVoyageAskBlockMessage(diagnostic: VoyageAskBlockDiagnostic): string {
	return [
		diagnostic.message,
		`Voyage ask guard blocked ask (source: ${diagnostic.source}; reason: ${diagnostic.reason}).`,
		"Use `skc voyage record-review-blockers` to record the blocker instead of asking the user.",
	].join("\n");
}

export async function assertVoyageAskAllowed(cwd: string, context: VoyageAskGuardContext = {}): Promise<void> {
	const activeSkill = normalizedActiveSkill(context);
	// Sonar and blueprint are upstream planning workflows whose core gates
	// are `ask` calls. Scope their Voyage check to the current session so stale
	// or ambiguous Voyage durable state from another session cannot hijack those
	// prompts; same-session active Voyage state still falls through to the
	// blocker/nudge checks below.
	const sessionId = sessionScopedAskGuardId(context, activeSkill);
	const diagnostic = await isVoyageAskBlocked(cwd, { sessionId });
	if (!diagnostic.active) return;
	const nudge = await consumeVoyageAskNudge(cwd, sessionId);
	if (nudge.nudged) throw new ToolError(nudge.message);
	throw new ToolError(formatVoyageAskBlockMessage(diagnostic));
}

export function guardToolForVoyageAsk<T extends AgentTool>(
	tool: T,
	getCwd: () => string,
	getContext: () => VoyageAskGuardContext = () => ({}),
): T {
	if (tool.name !== "ask") return tool;
	const candidate = tool as GuardedTool;
	if (candidate[VOYAGE_ASK_GUARD]) return tool;
	const wrapped = new Proxy(tool, {
		get(target, prop, receiver) {
			if (prop === VOYAGE_ASK_GUARD) return true;
			if (prop !== "execute") return Reflect.get(target, prop, receiver);
			return async (...args: unknown[]): Promise<unknown> => {
				await assertVoyageAskAllowed(getCwd(), getContext());
				return Reflect.apply(target.execute, target, args);
			};
		},
	}) as T & GuardedTool;
	wrapped[VOYAGE_ASK_GUARD] = true;
	return wrapped as T;
}
