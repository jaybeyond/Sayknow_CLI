import { beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@sayknow-cli/coding-agent/config/settings";
import { SkillMessageComponent } from "@sayknow-cli/coding-agent/modes/components/skill-message";
import * as themeModule from "@sayknow-cli/coding-agent/modes/theme/theme";
import {
	type CustomMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
	type SkillPromptDetails,
} from "@sayknow-cli/coding-agent/session/messages";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await themeModule.initTheme(false, undefined, undefined, "red-octopus", "blue-octopus");
});

function makeMessage(details: SkillPromptDetails, content: string): CustomMessage<SkillPromptDetails> {
	return {
		role: "custom",
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content,
		display: true,
		details,
		timestamp: Date.now(),
	};
}

function render(message: CustomMessage<SkillPromptDetails>, expanded: boolean, width = 120): string {
	const component = new SkillMessageComponent(message);
	component.setExpanded(expanded);
	return component
		.render(width)
		.map(line => Bun.stripANSI(line))
		.join("\n");
}

const DETAILS: SkillPromptDetails = {
	name: "sonar",
	path: "embedded:skc/skills/sonar/SKILL.md",
	lineCount: 858,
};

describe("SkillMessageComponent rendering", () => {
	it("collapsed view shows `[skill] <name>` with readable args and no debug metadata", () => {
		const out = render(makeMessage({ ...DETAILS, args: "fix the login bug" }, "PROMPT BODY TEXT"), false);

		expect(out).toContain("[skill] sonar");
		expect(out).toContain("fix the login bug");

		// Debug-only detail must be hidden when collapsed.
		expect(out).not.toContain("Skill:");
		expect(out).not.toContain("Args:");
		expect(out).not.toContain("Path:");
		expect(out).not.toContain("embedded:skc/skills/sonar/SKILL.md");
		expect(out).not.toContain("858 lines");
		expect(out).not.toContain("PROMPT BODY TEXT");
	});

	it("renders just `[skill] <name>` when there are no args", () => {
		const out = render(makeMessage(DETAILS, "BODY"), false);
		expect(out).toContain("[skill] sonar");
		// No colon summary when the user typed nothing.
		expect(out).not.toContain("sonar:");
	});

	it("collapsed view preserves multi-line args in a bounded preview", () => {
		const args = [
			"to re-architect our problem banks into source-based architecture, and",
			"make sure gaebal-sayknow skill-invocation modal does not truncate skill args,",
			"even though we need few lines to use.",
		].join("\n");
		const out = render(makeMessage({ ...DETAILS, args }, "BODY"), false);

		expect(out).toContain("[skill] sonar");
		expect(out).toContain("to re-architect our problem banks");
		expect(out).toContain("make sure gaebal-sayknow skill-invocation modal");
		expect(out).toContain("even though we need few lines to use.");
	});

	it("collapsed args preview reflows when the terminal grows instead of keeping a fixed narrow cap", () => {
		const longArgs = "A".repeat(120);
		const component = new SkillMessageComponent(makeMessage({ ...DETAILS, args: longArgs }, "BODY"));

		const narrowOut = component
			.render(80)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(narrowOut).not.toContain(longArgs);

		const wideOut = component
			.render(160)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(wideOut).toContain(longArgs);
	});

	it("bounds over-long args without leaking the full payload", () => {
		const longArgs = Array.from({ length: 8 }, (_, index) => `line ${index + 1} ${"A".repeat(120)}`).join("\n");
		const out = render(makeMessage({ ...DETAILS, args: longArgs }, "BODY"), false);

		expect(out).toContain("line 1");
		expect(out).toContain("…");
		expect(out).not.toContain("line 8");
	});

	it("expanded view reveals path, line count, args, and full prompt body", () => {
		const out = render(makeMessage({ ...DETAILS, args: "fix the login bug" }, "PROMPT BODY TEXT"), true);

		expect(out).toContain("[skill] sonar");
		expect(out).toContain("Arguments");
		expect(out).toContain("fix the login bug");
		expect(out).toContain("Path:");
		expect(out).toContain("embedded:skc/skills/sonar/SKILL.md");
		expect(out).toContain("858 lines");
		expect(out).toContain("Prompt");
		expect(out).toContain("PROMPT BODY TEXT");
	});

	it("shows the public workflow name for every bundled workflow ID and leaves other skills unchanged", () => {
		const header = (name: string) => render(makeMessage({ name, path: "", lineCount: 0 }, ""), false);
		expect(header("blueprint")).toContain("[skill] blueprint");
		expect(header("voyage")).toContain("[skill] voyage");
		expect(header("octo")).toContain("[skill] octo");
		expect(header("rust-testing")).toContain("[skill] rust-testing");
	});

	it("falls back to 'unknown' when name is missing", () => {
		const out = render(makeMessage({ path: "", lineCount: 0 } as unknown as SkillPromptDetails, ""), false);
		expect(out).toContain("unknown");
	});
});
