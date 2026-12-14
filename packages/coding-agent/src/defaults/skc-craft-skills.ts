import { parseFrontmatter } from "@sayknow-cli/utils";
import type { Skill } from "../extensibility/skills";
import deepResearchSkill from "./skc/craft-skills/deep-research/SKILL.md" with { type: "text" };
import gardenerSkill from "./skc/craft-skills/gardener/SKILL.md" with { type: "text" };
import sevenLayersSkill from "./skc/craft-skills/seven-layers/SKILL.md" with { type: "text" };
import textDebtSkill from "./skc/craft-skills/text-debt/SKILL.md" with { type: "text" };
import wishSkill from "./skc/craft-skills/wish/SKILL.md" with { type: "text" };

/**
 * Bundled engineering craft skills. Like the UI and security skills, these are
 * NOT public SKC workflow skills: the four public workflows remain sonar,
 * blueprint, voyage, and octo.
 *
 * Provenance and deliberate exclusions are documented in
 * `skc/craft-skills/NOTICE.md`.
 */
export const BUNDLED_SKC_CRAFT_SKILL_NAMES = [
	"wish",
	"text-debt",
	"gardener",
	"seven-layers",
	"deep-research",
] as const;

export type BundledSkcCraftSkillName = (typeof BUNDLED_SKC_CRAFT_SKILL_NAMES)[number];

const BUNDLED_CRAFT_SKILL_CONTENT: Record<BundledSkcCraftSkillName, string> = {
	wish: wishSkill,
	"text-debt": textDebtSkill,
	gardener: gardenerSkill,
	"seven-layers": sevenLayersSkill,
	"deep-research": deepResearchSkill,
};

export function getEmbeddedSkcCraftSkills(): Skill[] {
	return BUNDLED_SKC_CRAFT_SKILL_NAMES.map(name => {
		const content = BUNDLED_CRAFT_SKILL_CONTENT[name];
		const filePath = `embedded:skc/craft-skills/${name}/SKILL.md`;
		const { frontmatter } = parseFrontmatter(content, { source: filePath, level: "warn" });
		return {
			name,
			description: typeof frontmatter.description === "string" ? frontmatter.description : `SKC craft skill ${name}`,
			filePath,
			baseDir: `embedded:skc/craft-skills/${name}`,
			source: "bundled:craft",
			hide: false,
			content,
		};
	});
}

export function withEmbeddedSkcCraftSkills(skills: Skill[]): Skill[] {
	const names = new Set(skills.map(skill => skill.name));
	return [...skills, ...getEmbeddedSkcCraftSkills().filter(skill => !names.has(skill.name))];
}
