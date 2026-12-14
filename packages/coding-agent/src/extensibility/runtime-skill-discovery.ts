import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findRepoRoot } from "../capability/fs";
import type { Skill as CapabilitySkill } from "../capability/skill";
import type { SkillsSettings } from "../config/settings-schema";
import { BUNDLED_SKC_CRAFT_SKILL_NAMES } from "../defaults/skc-craft-skills";
import { BUNDLED_SKC_SECURITY_SKILL_NAMES } from "../defaults/skc-security-skills";
import { BUNDLED_SKC_UI_SKILL_NAMES } from "../defaults/skc-ui-skills";
import { compareSkillOrder, SOURCE_PATHS, scanSkillsFromDir } from "../discovery/helpers";
import { CANONICAL_SKC_WORKFLOW_SKILLS } from "../skill-state/canonical-skills";
import { expandTilde } from "../tools/path-utils";
import type { Skill } from "./skills";

export type RuntimeSkillDiscoverySource = "project" | "user";

export interface RuntimeSkillDiscoveryCandidate {
	name: string;
	description: string;
	source: RuntimeSkillDiscoverySource;
	path: string;
	useWhen?: string[];
}

export interface DiscoverRuntimeSkillsOptions {
	cwd: string;
	home?: string;
	query?: string;
	limit?: number;
	source?: RuntimeSkillDiscoverySource | "all";
	policy?: SkillsSettings;
}

function getRuntimeHome(): string {
	return process.env.HOME || os.homedir();
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const BUILT_IN_SKILL_NAMES = new Set<string>([
	...CANONICAL_SKC_WORKFLOW_SKILLS,
	...BUNDLED_SKC_UI_SKILL_NAMES,
	...BUNDLED_SKC_SECURITY_SKILL_NAMES,
	...BUNDLED_SKC_CRAFT_SKILL_NAMES,
]);

function normalizeLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
	return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
}

async function getProjectSkillDirs(cwd: string, home: string): Promise<{ dirs: string[]; repoRoot: string | null }> {
	const dirs: string[] = [];
	let current = path.resolve(cwd);
	const resolvedHome = path.resolve(home);
	const repoRoot = await findRepoRoot(current);
	const stop = path.resolve(repoRoot ?? current);
	while (true) {
		if (current !== resolvedHome) {
			dirs.push(path.join(current, ".skc", "skills"));
		}
		if (current === stop) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return { dirs, repoRoot };
}

function getUserSkillDirs(home: string): string[] {
	const canonicalUserDir = SOURCE_PATHS.native.userAgent;
	const configuredLegacyDir = SOURCE_PATHS.native.userBase;
	return [
		...new Set([
			path.join(home, canonicalUserDir, "skills"),
			path.join(home, configuredLegacyDir, "skills"),
			path.join(home, ".skc", "skills"),
		]),
	];
}

function getUseWhen(skill: CapabilitySkill): string[] | undefined {
	const frontmatter = skill.frontmatter as Record<string, unknown> | undefined;
	const values: string[] = [];
	const globs = frontmatter?.globs;
	if (Array.isArray(globs)) {
		values.push(...globs.filter((value): value is string => typeof value === "string"));
	} else if (typeof globs === "string") {
		values.push(globs);
	}
	for (const key of ["use_when", "useWhen", "conditions"]) {
		const raw = frontmatter?.[key];
		if (typeof raw === "string") values.push(raw);
		if (Array.isArray(raw)) values.push(...raw.filter((value): value is string => typeof value === "string"));
	}
	return values.length > 0 ? values : undefined;
}

function toRuntimeSkill(skill: CapabilitySkill, source: RuntimeSkillDiscoverySource): Skill {
	return {
		name: skill.name,
		description: typeof skill.frontmatter?.description === "string" ? skill.frontmatter.description : "",
		filePath: skill.path,
		baseDir: skill.path.replace(/[\\/]SKILL\.md$/, ""),
		source: `runtime:${source}`,
		hide: skill.frontmatter?.hide === true,
		_source: { ...skill._source, providerName: "Runtime skill discovery" },
	};
}
function sourceEnabled(source: RuntimeSkillDiscoverySource, policy: SkillsSettings | undefined): boolean {
	if (policy?.enabled !== true) return false;
	if (source === "project") return policy.enableSkcProject === true;
	if (source === "user") return policy.enableSkcUser === true;
	return false;
}

/**
 * `skills.customDirectories` are an explicit user-level opt-in, so they are
 * searched whenever filesystem skills are enabled, independent of the
 * `enableSkcUser` scan of the default home directories — the same rule
 * `loadSkills()` applies when it builds the session skill list.
 */
function getCustomSkillDirs(policy: SkillsSettings | undefined, home: string): string[] {
	if (policy?.enabled !== true) return [];
	return (policy.customDirectories ?? []).map(dir => expandTilde(dir, home));
}

function matchesIncludePatterns(name: string, includeSkills: string[] | undefined): boolean {
	if (!includeSkills || includeSkills.length === 0) return true;
	return includeSkills.some(pattern => new Bun.Glob(pattern).match(name));
}

function matchesIgnorePatterns(name: string, ignoredSkills: string[] | undefined): boolean {
	if (!ignoredSkills || ignoredSkills.length === 0) return false;
	return ignoredSkills.some(pattern => new Bun.Glob(pattern).match(name));
}

function isDisabledSkill(name: string, disabledExtensions: string[] | undefined): boolean {
	return (disabledExtensions ?? []).some(id => id === `skill:${name}`);
}

function isAllowedByPolicy(
	skill: CapabilitySkill,
	source: RuntimeSkillDiscoverySource,
	policy: SkillsSettings | undefined,
	configured: boolean,
): boolean {
	if (BUILT_IN_SKILL_NAMES.has(skill.name)) return false;
	if (!configured && !sourceEnabled(source, policy)) return false;
	if (isDisabledSkill(skill.name, policy?.disabledExtensions)) return false;
	if (matchesIgnorePatterns(skill.name, policy?.ignoredSkills)) return false;
	if (!matchesIncludePatterns(skill.name, policy?.includeSkills)) return false;
	return true;
}

interface ScannedRuntimeSkill {
	skill: CapabilitySkill;
	source: RuntimeSkillDiscoverySource;
	/** Found in a `skills.customDirectories` entry rather than a default scan. */
	configured: boolean;
}

/**
 * Scan every runtime skill location in precedence order: project directories
 * nearest first, the default user directories, then configured custom
 * directories. Callers keep the first entry per name.
 */
async function scanRuntimeSkillLocations(
	cwd: string,
	home: string,
	source: RuntimeSkillDiscoverySource | "all",
	policy: SkillsSettings | undefined,
): Promise<ScannedRuntimeSkill[]> {
	const scanJobs: Array<Promise<ScannedRuntimeSkill[]>> = [];
	const projectSkills = await getProjectSkillDirs(cwd, home);
	const projectContext = { cwd, home, repoRoot: projectSkills.repoRoot };
	if ((source === "all" || source === "project") && sourceEnabled("project", policy)) {
		for (const dir of projectSkills.dirs) {
			scanJobs.push(
				scanSkillsFromDir(projectContext, {
					dir,
					providerId: "runtime",
					level: "project",
					requireDescription: true,
				}).then(result => result.items.map(skill => ({ skill, source: "project" as const, configured: false }))),
			);
		}
	}
	if (source === "all" || source === "user") {
		const userContext = { cwd, home, repoRoot: home };
		if (sourceEnabled("user", policy)) {
			for (const dir of getUserSkillDirs(home)) {
				scanJobs.push(
					scanSkillsFromDir(userContext, {
						dir,
						providerId: "runtime",
						level: "user",
						requireDescription: true,
					}).then(result => result.items.map(skill => ({ skill, source: "user" as const, configured: false }))),
				);
			}
		}
		for (const dir of getCustomSkillDirs(policy, home)) {
			scanJobs.push(
				scanSkillsFromDir(userContext, {
					dir,
					providerId: "runtime",
					level: "user",
					requireDescription: true,
				}).then(result => result.items.map(skill => ({ skill, source: "user" as const, configured: true }))),
			);
		}
	}
	return (await Promise.all(scanJobs)).flat();
}
function matchesQuery(candidate: RuntimeSkillDiscoveryCandidate, query: string): boolean {
	const normalized = query.trim().toLowerCase();
	if (!normalized) return true;
	const haystack = [candidate.name, candidate.description, candidate.source, ...(candidate.useWhen ?? [])]
		.join("\n")
		.toLowerCase();
	return normalized
		.split(/\s+/)
		.filter(Boolean)
		.every(term => haystack.includes(term));
}

async function realPathOrSelf(filePath: string): Promise<string> {
	try {
		return await fs.realpath(filePath);
	} catch {
		return filePath;
	}
}

export async function discoverRuntimeSkills(
	options: DiscoverRuntimeSkillsOptions,
): Promise<RuntimeSkillDiscoveryCandidate[]> {
	const home = options.home ?? getRuntimeHome();
	const source = options.source ?? "all";
	const policy = options.policy;
	const seenNames = new Set<string>();
	const seenPaths = new Set<string>();
	const candidates: RuntimeSkillDiscoveryCandidate[] = [];
	for (const entry of await scanRuntimeSkillLocations(options.cwd, home, source, policy)) {
		if (!isAllowedByPolicy(entry.skill, entry.source, policy, entry.configured)) continue;
		const realPath = await realPathOrSelf(entry.skill.path);
		if (seenPaths.has(realPath) || seenNames.has(entry.skill.name)) continue;
		seenPaths.add(realPath);
		seenNames.add(entry.skill.name);

		const candidate: RuntimeSkillDiscoveryCandidate = {
			name: entry.skill.name,
			description:
				typeof entry.skill.frontmatter?.description === "string" ? entry.skill.frontmatter.description : "",
			source: entry.source,
			path: entry.skill.path,
			useWhen: getUseWhen(entry.skill),
		};
		if (matchesQuery(candidate, options.query ?? "")) candidates.push(candidate);
	}
	candidates.sort((a, b) => {
		// Project scope is reported first: a populated user-home catalog must not
		// exhaust the bounded result budget before a project skill is ever named.
		const scopeRank = (source: RuntimeSkillDiscoverySource) => (source === "project" ? 0 : 1);
		return scopeRank(a.source) - scopeRank(b.source) || compareSkillOrder(a.name, a.path, b.name, b.path);
	});
	return candidates.slice(0, normalizeLimit(options.limit));
}

export async function findRuntimeSkillByName(
	cwd: string,
	name: string,
	policy?: SkillsSettings,
	home = getRuntimeHome(),
): Promise<Skill | undefined> {
	const normalized = name.trim();
	if (!normalized) return undefined;
	for (const entry of await scanRuntimeSkillLocations(cwd, home, "all", policy)) {
		if (entry.skill.name === normalized && isAllowedByPolicy(entry.skill, entry.source, policy, entry.configured)) {
			return toRuntimeSkill(entry.skill, entry.source);
		}
	}
	return undefined;
}
