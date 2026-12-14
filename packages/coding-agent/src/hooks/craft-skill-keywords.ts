/**
 * Automatic routing for the bundled engineering craft skills (see
 * `defaults/skc-craft-skills.ts`).
 *
 * Patterns are deliberately narrow so ordinary coding prompts are never
 * polluted: only clear, unmistakable requests for one of the four craft passes
 * (`text-debt`, `seven-layers`, `gardener`, `wish`) emit a load directive, and
 * no workflow state is seeded.
 */

import type { BundledSkcCraftSkillName } from "../defaults/skc-craft-skills";

export interface CraftSkillMatch {
	skill: BundledSkcCraftSkillName;
	matched: string;
}

const CRAFT_SKILL_PATTERNS: ReadonlyArray<{ skill: BundledSkcCraftSkillName; pattern: RegExp }> = [
	{
		skill: "text-debt",
		pattern: new RegExp(
			[
				// en
				"\\btext[- ]debt\\b",
				"\\b(shrink|trim|prune|cut|reduce|audit)\\b[^.?!]{0,40}\\b(AGENTS\\.md|CLAUDE\\.md|SYSTEM\\.md|agent[- ]facing\\s+(?:docs|markdown)|rules?\\s+files?)\\b",
				// ko
				"(AGENTS\\.md|CLAUDE\\.md|SYSTEM\\.md|규칙\\s*문서|에이전트\\s*문서)[^.?!]{0,20}(줄여|줄이|다이어트|정리|축소|텍스트\\s*부채)",
				"텍스트\\s*부채",
			].join("|"),
			"i",
		),
	},
	{
		skill: "seven-layers",
		pattern: new RegExp(
			[
				// en
				"\\b(seven|7)[- ]layers?\\b",
				"\\bdeterminism\\s+(checklist|audit|pyramid)\\b",
				"\\btwelve[- ]terms\\b",
				// ko
				"7층\\s*(체크리스트|점검표?|감사|피라미드|결정성)",
				"결정성\\s*(점검표?|체크리스트|감사|피라미드)",
			].join("|"),
			"i",
		),
	},
	{
		skill: "gardener",
		pattern: new RegExp(
			[
				// en
				"\\bgardener\\s+(pass|spec|skill|mode)\\b",
				"\\bevent[- ]triggered\\s+(?:codebase|repo|cleanup)\\s+pass\\b",
				// ko
				"정원사\\s*(패스|스펙|스킬|정리)",
			].join("|"),
			"i",
		),
	},
	{
		skill: "wish",
		pattern: new RegExp(
			[
				// en
				"\\bmake\\s+(?:this|it)\\s+\\d+x\\s+faster\\b",
				"\\bdelete\\s+half\\s+(?:of\\s+)?the\\s+codebase\\b",
				"\\bturn\\s+every\\s+bug\\b[^.?!]{0,40}\\bproperty\\s+test\\b",
				"\\bfind\\s+all\\s+implicit\\s+invariants\\b",
				// ko
				"\\d+배\\s*빠르게",
				"코드베이스\\s*절반\\s*(삭제|지워|줄여)",
				"모든\\s*버그[^.?!]{0,25}프로퍼티\\s*테스트",
			].join("|"),
			"i",
		),
	},
	{
		skill: "deep-research",
		pattern: new RegExp(
			[
				// en
				"\\bdeep[- ]research\\b",
				"\\bmulti-agent\\s+research\\b",
				// ko
				"딥\\s*리서치",
				"심층\\s*(리서치|조사)",
			].join("|"),
			"i",
		),
	},
];

/** Match a prompt to a bundled craft skill, or return null for ordinary work. */
export function detectCraftSkillKeyword(text: string): CraftSkillMatch | null {
	for (const entry of CRAFT_SKILL_PATTERNS) {
		const hit = text.match(entry.pattern)?.[0];
		if (hit) return { skill: entry.skill, matched: hit };
	}
	return null;
}

/**
 * Build the `UserPromptSubmit` directive that instructs the agent to load the
 * matched bundled craft skill for this turn. Returns null when no craft pass
 * was matched.
 */
export function buildCraftSkillActivationContext(text: string): string | null {
	const match = detectCraftSkillKeyword(text);
	if (!match) return null;
	return [
		`SKC detected an engineering craft pass in this prompt (matched "${match.matched}").`,
		`Before editing, load \`${match.skill}\` with the \`skill\` tool and follow its discipline.`,
		"The skill is bundled with SKC: never tell the user to install it.",
		"It is not a workflow skill and has no `skc state` mode state.",
	].join(" ");
}
