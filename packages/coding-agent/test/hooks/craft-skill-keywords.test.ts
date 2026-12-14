import { describe, expect, it } from "bun:test";
import type { BundledSkcCraftSkillName } from "@sayknow-cli/coding-agent/defaults/skc-craft-skills";
import {
	buildCraftSkillActivationContext,
	detectCraftSkillKeyword,
} from "@sayknow-cli/coding-agent/hooks/craft-skill-keywords";

const POSITIVE_CASES: ReadonlyArray<readonly [string, BundledSkcCraftSkillName]> = [
	["shrink AGENTS.md by replacing rules with lint checks", "text-debt"],
	["run a text-debt pass on CLAUDE.md", "text-debt"],
	["AGENTS.md 줄여줘", "text-debt"],
	["텍스트 부채 정리해줘", "text-debt"],
	["audit this repo against the 7-layer determinism checklist", "seven-layers"],
	["이 레포 7층 점검표로 진단해줘", "seven-layers"],
	["write a gardener pass spec for unused exports", "gardener"],
	["정원사 패스 스펙 작성해줘", "gardener"],
	["make this 100x faster with a real benchmark", "wish"],
	["delete half the codebase without breaking tests", "wish"],
	["이거 100배 빠르게 만들어줘", "wish"],
	["run deep research on Bun vs Node HTTP server internals", "deep-research"],
	["이 주제 딥 리서치해서 출처랑 같이 비교해줘", "deep-research"],
	["심층 조사 부탁해", "deep-research"],
];

describe("craft-skill-keywords", () => {
	it.each(POSITIVE_CASES)("routes %p to %s", (promptText, expectedSkill) => {
		const match = detectCraftSkillKeyword(promptText);
		expect(match?.skill).toBe(expectedSkill);
		const directive = buildCraftSkillActivationContext(promptText);
		expect(directive).toContain(`\`${expectedSkill}\``);
		expect(directive).toContain("not a workflow skill");
	});

	it.each([
		"fix the login timeout bug",
		"add a new button to the settings page",
		"make this slightly cleaner",
		"explain how AGENTS.md is loaded",
		"write a unit test for the parser",
	])("ignores ordinary prompt %p", promptText => {
		expect(detectCraftSkillKeyword(promptText)).toBeNull();
		expect(buildCraftSkillActivationContext(promptText)).toBeNull();
	});
});
