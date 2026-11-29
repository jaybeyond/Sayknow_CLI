import type { CanonicalSkcWorkflowSkill } from "./active-state";

/**
 * Canonical initial phase for each SKC workflow skill. Used by both
 * `recordSkillActivation` (UserPromptSubmit hook seeding initial mode-state)
 * and the `skc state <caller> handoff --to <callee>` runtime when promoting
 * the callee.
 *
 * Keeping this mapping in a neutral skill-state module avoids cycles between
 * `skc-runtime/state-runtime.ts` and `hooks/skill-state.ts` (which pulls in
 * session-manager and voyage verification code).
 */
export function initialPhaseForSkill(skill: CanonicalSkcWorkflowSkill | string): string {
	if (skill === "sonar") return "interviewing";
	if (skill === "voyage") return "goal-planning";
	if (skill === "blueprint") return "planner";
	if (skill === "octo") return "starting";
	return "planning";
}
