import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { getEmbeddedSkcUiSkills } from "@sayknow-cli/coding-agent/defaults/skc-ui-skills";
import {
	parseHybridSkillContent,
	resolveHybridSkillBody,
	searchHybridSkillSections,
} from "@sayknow-cli/coding-agent/defaults/ui-skill-hybrid";
import {
	buildSkillPromptMessage,
	resetActiveSkillsForTests,
	setActiveSkills,
} from "@sayknow-cli/coding-agent/extensibility/skills";
import { parseInternalUrl } from "@sayknow-cli/coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@sayknow-cli/coding-agent/internal-urls/skill-protocol";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@sayknow-cli/coding-agent/session/messages";
import type { ToolSession } from "@sayknow-cli/coding-agent/tools";
import { SkillTool } from "@sayknow-cli/coding-agent/tools/skill";

afterEach(() => {
	resetActiveSkillsForTests();
});

describe("hybrid UI skill architecture and stylegallery bundle", () => {
	it("splits bundled UI skills into mandatory core + compact appendix index", async () => {
		const skills = getEmbeddedSkcUiSkills();
		const byName = new Map(skills.map(skill => [skill.name, skill]));

		const stageshow = byName.get("stageshow")!;
		const impeccable = byName.get("impeccable")!;
		const stylegallery = byName.get("stylegallery")!;

		expect(stylegallery).toBeDefined();
		expect(stylegallery.source).toBe("bundled:ui");

		const parsedStage = parseHybridSkillContent(stageshow.name, stageshow.content!);
		const parsedImp = parseHybridSkillContent(impeccable.name, impeccable.content!);
		const parsedSg = parseHybridSkillContent(stylegallery.name, stylegallery.content!);

		expect(parsedStage.appendices.length).toBeGreaterThanOrEqual(10);
		expect(parsedImp.appendices.length).toBeGreaterThanOrEqual(10);
		expect(parsedSg.appendices.map(a => a.id)).toEqual(["CATALOG.md", "GUIDE.md"]);

		// Default prompt build uses hybrid-core for bundled UI skills with appendices.
		const builtStage = await buildSkillPromptMessage(stageshow, "");
		expect(builtStage.message).toContain("## SKC: the design center — mandatory for all frontend work");
		expect(builtStage.message).toContain("## SKC Hybrid Appendices (On-Demand)");
		expect(builtStage.message).toContain("skill://stageshow/craft.md");
		expect(builtStage.message).not.toContain("## Appendix: craft.md");
		expect(builtStage.message.length).toBeLessThan(stageshow.content!.length * 0.25);

		const builtImp = await buildSkillPromptMessage(impeccable, "");
		expect(builtImp.message).toContain("## SKC Hybrid Appendices (On-Demand)");
		expect(builtImp.message).toContain("skill://impeccable/polish.md");
		expect(builtImp.message.length).toBeLessThan(impeccable.content!.length * 0.25);

		const builtSg = await buildSkillPromptMessage(stylegallery, "");
		expect(builtSg.message).toContain("npx stylegallery search");
		expect(builtSg.message).toContain("skill://stylegallery/CATALOG.md");
		expect(builtSg.message).toContain("skill://stylegallery/GUIDE.md");
		expect(builtSg.message).not.toContain("## Appendix: CATALOG.md");
		expect(builtSg.message.length).toBeLessThan(stylegallery.content!.length * 0.35);

		// Explicit full mode still returns complete content with appendices.
		const fullSg = await buildSkillPromptMessage(stylegallery, "", { full: true });
		expect(fullSg.message).toContain("## Appendix: CATALOG.md");
		expect(fullSg.message).toContain("## Appendix: GUIDE.md");
	});

	it("resolves specific appendices, outlines, and cross-skill search via skill:// URLs", async () => {
		const skills = getEmbeddedSkcUiSkills();
		setActiveSkills(skills);
		const handler = new SkillProtocolHandler();

		// Direct appendix read (both bare filename and references/ prefix).
		const craft = await handler.resolve(parseInternalUrl("skill://stageshow/craft.md"));
		expect(craft.content).toContain("## Appendix: craft.md");
		expect(craft.size).toBeLessThan(30_000);

		const craftViaPrefix = await handler.resolve(parseInternalUrl("skill://stageshow/references/craft"));
		expect(craftViaPrefix.content).toBe(craft.content);

		// StyleGallery CATALOG appendix read.
		const catalog = await handler.resolve(parseInternalUrl("skill://stylegallery/CATALOG.md"));
		expect(catalog.content).toContain("## Appendix: CATALOG.md");
		expect(catalog.content).toContain("sticky-header");

		// Outline route.
		const outline = await handler.resolve(parseInternalUrl("skill://stylegallery?outline=1"));
		expect(outline.content).toContain("# stylegallery — Hybrid Skill Outline");
		expect(outline.content).toContain("skill://stylegallery/CATALOG.md");

		// Bundled UI skills catalog route.
		const uiCatalog = await handler.resolve(parseInternalUrl("skill://ui-skills"));
		const parsedCatalog = JSON.parse(uiCatalog.content) as {
			skillCount: number;
			skills: { name: string; appendices: string[] }[];
		};
		expect(parsedCatalog.skillCount).toBe(skills.length);
		expect(parsedCatalog.skills.some(s => s.name === "stylegallery")).toBe(true);

		// Cross-skill section search route.
		const searchRes = await handler.resolve(parseInternalUrl("skill://ui-skills/search?q=sticky+header&limit=5"));
		const parsedSearch = JSON.parse(searchRes.content) as {
			count: number;
			results: { skill: string; sectionId: string; uri: string }[];
		};
		expect(parsedSearch.count).toBeGreaterThan(0);
		expect(parsedSearch.results.some(hit => hit.skill === "stylegallery")).toBe(true);

		// Backwards-compatibility: plain skill://<name> still returns full embedded SKILL.md.
		const rawStage = await handler.resolve(parseInternalUrl("skill://stageshow"));
		expect(rawStage.content).toContain("## Appendix: craft.md");

		// Unknown appendix fails cleanly with available list.
		await expect(handler.resolve(parseInternalUrl("skill://stylegallery/does-not-exist.md"))).rejects.toThrow(
			/CATALOG\.md/,
		);
	});

	it("supports single-turn batch loading and section reads in SkillTool", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-hybrid-skill-tool-"));
		const sent: { customType: string; content: string; details?: unknown }[] = [];
		const skills = getEmbeddedSkcUiSkills();

		const session = {
			cwd,
			skills,
			settings: Settings.isolated({ "skill.enabled": true, "skills.enabled": true }),
			sendCustomMessage: async (msg: { customType: string; content: unknown; details?: unknown }) => {
				sent.push({ customType: msg.customType, content: String(msg.content), details: msg.details });
			},
		} as unknown as ToolSession;

		const tool = new SkillTool(session);

		try {
			// 1. Batch-load stageshow + stylegallery + emil-design-eng in ONE tool call.
			const batchResult = await tool.execute("call-batch", {
				names: ["stageshow", "stylegallery", "emil-design-eng"],
			});
			expect(sent).toHaveLength(1);
			expect(sent[0]?.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
			expect(sent[0]?.content).toContain("<!-- skc-skill: stageshow -->");
			expect(sent[0]?.content).toContain("<!-- skc-skill: stylegallery -->");
			expect(sent[0]?.content).toContain("<!-- skc-skill: emil-design-eng -->");
			expect(sent[0]?.content).toContain("skill://stageshow/craft.md");
			expect(sent[0]?.content).toContain("skill://stylegallery/CATALOG.md");
			expect(sent[0]?.content).not.toContain("## Appendix: craft.md");
			expect(batchResult.details?.names).toEqual(["stageshow", "stylegallery", "emil-design-eng"]);

			// Total injected payload is drastically smaller than loading all 3 raw SKILL.md files.
			const rawCombinedLen =
				(skills.find(s => s.name === "stageshow")?.content?.length ?? 0) +
				(skills.find(s => s.name === "stylegallery")?.content?.length ?? 0) +
				(skills.find(s => s.name === "emil-design-eng")?.content?.length ?? 0);
			expect(sent[0]!.content.length).toBeLessThan(rawCombinedLen * 0.35);

			// 2. Load only two specific appendices via `section`.
			const secResult = await tool.execute("call-sec", {
				name: "stageshow",
				section: "craft.md,framing.md",
			});
			expect(sent).toHaveLength(2);
			expect(sent[1]?.content).toContain("## Appendix: craft.md");
			expect(sent[1]?.content).toContain("## Appendix: framing.md");
			expect(sent[1]?.content).not.toContain("## Appendix: kit.md");
			expect(secResult.details?.section).toBe("craft.md,framing.md");

			// 3. Reject canonical workflow skills in multi-skill `names` batch calls.
			await expect(tool.execute("call-bad-batch", { names: ["blueprint", "stageshow"] })).rejects.toThrow(
				/canonical workflow skill/i,
			);

			// 4. Reject glob patterns inside `names`.
			await expect(tool.execute("call-glob", { names: ["stageshow", "anti*"] })).rejects.toThrow(
				/glob or wildcard/i,
			);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("returns ranked hits from searchHybridSkillSections across bundled UI skills", () => {
		const skills = getEmbeddedSkcUiSkills();
		const hits = searchHybridSkillSections(skills, "contrast wcag", { limit: 5 });
		expect(hits.length).toBeGreaterThan(0);
		expect(hits[0]?.uri).toMatch(/^skill:\/\//);
		expect(hits.some(hit => hit.skill === "antislop-human")).toBe(true);

		const resolved = resolveHybridSkillBody(
			{ name: "antislop-human", source: "bundled:ui" },
			skills.find(s => s.name === "antislop-human")!.content!,
			{ section: "WCAG" },
		);
		expect(resolved.mode).toBe("section");
		expect(resolved.body).toContain("## Appendix: WCAG.md");
	});
});
