#!/usr/bin/env bun
import * as fs from "node:fs";
import * as path from "node:path";

type PackageInventory = {
	bins: string[];
	name: string;
	path: string;
	version?: string;
};

type VisibleDefinition = {
	name: string;
	path: string;
	type: "agent" | "command" | "rule" | "skill";
};

type LegacyHit = {
	allowlist?: string;
	line: number;
	path: string;
	token: string;
};

type MetadataViolation = {
	field: string;
	reason: string;
};

const repoRoot = process.cwd();

const expectedBundledWorkflowSkills = ["blueprint", "octo", "sonar", "voyage"] as const;
const expectedBundledRoleAgents = ["architect", "critic", "executor", "planner"] as const;
const expectedPackageScope = "@sayknow-cli/";
const expectedCliBins = ["skc", "skc-stats"] as const;
const expectedRootPackageName = "sayknow-cli";
const allowedUnscopedPackageNames = new Set([expectedRootPackageName]);
const rootPublicMetadataFields = ["name", "description", "homepage", "repository", "bugs"] as const;
const rootLegacyScriptKeys = new Set(["test:py"]);

const ignoredDirs = new Set([".git", "node_modules", ".skc", "__pycache__", "dist", "build", "coverage", ".turbo"]);
const ignoredFiles = new Set(["bun.lock", "Cargo.lock"]);
const ignoredExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".node", ".wasm", ".pyc"]);

const forbiddenLegacyTokens = ["@oh-my" + "-pi", "oh-my" + "-pi", "om" + "p"] as const;
const legacyTokenPatterns = forbiddenLegacyTokens.map(token => ({
	token,
	pattern: new RegExp(token === "om" + "p" ? String.raw`\b${token}\b` : token.replaceAll("-", String.raw`\-`), "gi"),
}));

const legacyAllowlist = [
	{
		name: "attribution-and-license",
		path: /(^LICENSE$|(^|\/)(CHANGELOG|NOTICE|AUTHORS)\.md$)/,
		rationale: "Historical attribution may mention upstream names.",
	},
	{
		name: "compatibility-docs",
		path: /^docs\/(environment-variables|python-repl|task-agent-discovery|REBRANDING_PLAN_260525)\.md$/,
		rationale: "Compatibility docs and the approved rebranding plan may describe retained legacy env/protocol names and historical boundaries.",
	},
	{
		name: "tool-and-extension-reference-docs",
		path: /^docs\/(tools\/|skills\/|extension-loading|plugin-manager-installer-plumbing|natives-(addon-loader-runtime|architecture|build-release-debugging)|notebook-tool-runtime)/,
		rationale: "Reference docs may name retained internal protocols, artifacts, and compatibility paths without presenting them as the current product brand.",
	},

	{
		name: "legacy-runtime-root-scripts",
		path: /^package\.json$/,
		rationale: "Specific root package scripts may reference retained legacy runtime roots while public metadata remains SKC-branded.",
	},
	{
		name: "runtime-compatibility-internals",
		path: /^packages\/(coding-agent|agent|ai|tui|utils|stats|natives)\//,
		rationale: "Runtime internals may retain legacy aliases while user-facing copy is rebranded.",
	},
] as const;

function readJson(file: string): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

function relative(file: string): string {
	return path.relative(repoRoot, file).replaceAll(path.sep, "/");
}

function walk(dir: string, files: string[] = []): string[] {
	if (!fs.existsSync(dir)) return files;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!ignoredDirs.has(entry.name)) walk(path.join(dir, entry.name), files);
			continue;
		}
		if (entry.isFile() && !ignoredFiles.has(entry.name) && !ignoredExtensions.has(path.extname(entry.name).toLowerCase())) files.push(path.join(dir, entry.name));
	}
	return files;
}

function listPackages(): PackageInventory[] {
	const packagesDir = path.join(repoRoot, "packages");
	if (!fs.existsSync(packagesDir)) return [];

	return fs
		.readdirSync(packagesDir, { withFileTypes: true })
		.filter(entry => entry.isDirectory())
		.map(entry => path.join(packagesDir, entry.name, "package.json"))
		.filter(file => fs.existsSync(file))
		.map(file => {
			const json = readJson(file);
			const bin = json.bin;
			const bins =
				typeof bin === "string"
					? [path.basename(String(json.name ?? ""))]
					: bin && typeof bin === "object"
						? Object.keys(bin as Record<string, unknown>)
						: [];
			return {
				bins,
				name: String(json.name ?? ""),
				path: relative(file),
				version: typeof json.version === "string" ? json.version : undefined,
			};
		});
}

function listDefinitionFiles(dir: string, type: VisibleDefinition["type"], extensions: readonly string[]) {
	const full = path.join(repoRoot, dir);
	if (!fs.existsSync(full)) return [];
	return fs
		.readdirSync(full, { withFileTypes: true })
		.filter(entry => entry.isFile() && extensions.some(extension => entry.name.endsWith(extension)))
		.map(entry => {
			const extension = extensions.find(candidate => entry.name.endsWith(candidate));
			return {
				name: extension ? entry.name.slice(0, -extension.length) : entry.name,
				path: `${dir}/${entry.name}`,
				type,
			};
		});
}

function listSkillDirs(dir: string): VisibleDefinition[] {
	const full = path.join(repoRoot, dir);
	if (!fs.existsSync(full)) return [];
	return fs
		.readdirSync(full, { withFileTypes: true })
		.filter(entry => entry.isDirectory() && fs.existsSync(path.join(full, entry.name, "SKILL.md")))
		.map(entry => ({ name: entry.name, path: `${dir}/${entry.name}/SKILL.md`, type: "skill" }));
}

function listVisibleDefinitions(): VisibleDefinition[] {
	return [
		...listSkillDirs(".skc/skills"),
		...listDefinitionFiles(".skc/agents", "agent", [".md", ".toml"]),
		...listDefinitionFiles(".skc/commands", "command", [".md"]),
		...listDefinitionFiles(".skc/rules", "rule", [".md"]),
	].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function listBundledWorkflowSkills(): VisibleDefinition[] {
	return listSkillDirs("packages/coding-agent/src/defaults/skc/skills").sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function listBundledRoleAgents(): VisibleDefinition[] {
	return listDefinitionFiles("packages/coding-agent/src/prompts/agents", "agent", [".md"])
		.filter(def => expectedBundledRoleAgents.includes(def.name as (typeof expectedBundledRoleAgents)[number]))
		.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function allowlistFor(filePath: string, line: string): string | undefined {
	if (filePath === "package.json") return rootScriptAllowlistFor(line);
	return legacyAllowlist.find(entry => entry.path.test(filePath))?.name;
}

function rootScriptAllowlistFor(line: string): string | undefined {
	const match = line.match(/^\s*"([^"]+)"\s*:/);
	if (!match) return undefined;
	return rootLegacyScriptKeys.has(match[1] ?? "") ? "legacy-runtime-root-scripts" : undefined;
}

function scanLegacyHits(): LegacyHit[] {
	const roots = [
		"README.md",
		"docs",
		"packages",
		"python",
		"scripts",
		".skc/skills",
		".skc/agents",
		".skc/commands",
		".skc/rules",
		".skc/settings.json",
		"assets",
		"package.json",
		"Cargo.toml",
		"Dockerfile",
		"Dockerfile.dockerignore",
	];
	const files = roots.flatMap(root => {
		const full = path.join(repoRoot, root);
		if (!fs.existsSync(full)) return [];
		return fs.statSync(full).isDirectory() ? walk(full) : [full];
	});

	const hits: LegacyHit[] = [];
	for (const file of files) {
		const rel = relative(file);
		let content: string;
		try {
			content = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const lines = content.split(/\r?\n/);
		for (const [index, line] of lines.entries()) {
			for (const { token, pattern } of legacyTokenPatterns) {
				pattern.lastIndex = 0;
				if (pattern.test(line)) {
					hits.push({ allowlist: allowlistFor(rel, line), line: index + 1, path: rel, token });
				}
			}
		}
	}
	return hits;
}

function collectRootMetadataViolations(): MetadataViolation[] {
	const rootPackage = readJson(path.join(repoRoot, "package.json"));
	const violations: MetadataViolation[] = [];
	if (rootPackage.name !== expectedRootPackageName) {
		violations.push({ field: "name", reason: `expected ${expectedRootPackageName}, found ${String(rootPackage.name ?? "<missing>")}` });
	}

	for (const field of rootPublicMetadataFields) {
		const value = rootPackage[field];
		const serialized = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
		for (const { token, pattern } of legacyTokenPatterns) {
			pattern.lastIndex = 0;
			if (pattern.test(serialized)) {
				violations.push({ field, reason: `contains legacy token ${token}` });
			}
		}
	}

	return violations;
}

// ---------------------------------------------------------------------------
// Workflow-ID residue gate.
//
// SKC renamed its four workflow IDs to their public names with no backward
// compatibility. This file is the single place that may spell the retired IDs;
// every other file (tests included) imports them from here. They are built by
// concatenation so a plain text search for a retired ID never lands on this
// definition by accident.
// ---------------------------------------------------------------------------

export const RETIRED_WORKFLOW_IDS = {
	sonar: ["deep", "interview"].join("-"),
	blueprint: ["ral", "plan"].join(""),
	voyage: ["ultra", "goal"].join(""),
	octo: ["te", "am"].join(""),
} as const;

export type WorkflowIdFamily = "sonar" | "blueprint" | "voyage" | "octo";
export type WorkflowIdBucket = "id" | "team-workflow-id" | "octo-noun" | "spaced-form" | "review";
export const WORKFLOW_ID_GATED_BUCKETS: readonly WorkflowIdBucket[] = ["id", "team-workflow-id", "octo-noun", "spaced-form"];

export interface WorkflowIdHit {
	path: string;
	line: number;
	col: number;
	family: WorkflowIdFamily;
	form: string;
	bucket: WorkflowIdBucket;
	allowlist?: string;
}

export interface RenameMapEntry {
	from: string;
	to: string;
	story: string;
}

export interface WorkflowIdClassifyContext {
	/** Allowlist class that applies to this line, computed from the file's headings. */
	allowlist?: string;
	/** Optional rename map (G1–G4 runs only); never read by the permanent strict gate. */
	renameMap?: readonly RenameMapEntry[];
	/** The line sits inside the Octo section of a shared doc (see OCTO_DOC_SECTIONS). */
	octoSection?: boolean;
}

/**
 * Exactly three allowlist classes. This list is deliberately independent of
 * `legacyAllowlist` above: NOTICE files, compatibility docs and runtime
 * internals get no exemption from the workflow-ID gate.
 */
export const WORKFLOW_ID_ALLOWLIST = [
	{
		name: "changelog-released",
		path: /^packages\/[^/]+\/CHANGELOG\.md$/,
		rationale: "Released CHANGELOG sections record what shipped and are never edited.",
	},
	{
		name: "changelog-unreleased-breaking",
		path: /^packages\/(coding-agent|ai|bridge-client|telegram-remote)\/CHANGELOG\.md$/,
		rationale: "The [Unreleased] Breaking Changes entry has to name the removed commands so users can migrate.",
	},
	{
		name: "residue-gate-definition",
		path: /^scripts\/rebrand-inventory\.ts$/,
		rationale: "The residue gate defines the retired IDs it rejects.",
	},
] as const;

const [RETIRED_SONAR_HEAD, RETIRED_SONAR_TAIL] = RETIRED_WORKFLOW_IDS.sonar.split("-");
const SONAR_FAMILY_PATTERN = new RegExp(`${RETIRED_SONAR_HEAD}([^a-z0-9\\n]{0,10})${RETIRED_SONAR_TAIL}`, "gi");
const SIMPLE_FAMILY_PATTERNS: ReadonlyArray<{ family: WorkflowIdFamily; pattern: RegExp }> = [
	{ family: "blueprint", pattern: new RegExp(RETIRED_WORKFLOW_IDS.blueprint, "gi") },
	{ family: "voyage", pattern: new RegExp(RETIRED_WORKFLOW_IDS.voyage, "gi") },
];

const TEAM = RETIRED_WORKFLOW_IDS.octo;
const TEAM_CAP = `T${TEAM.slice(1)}`;
const TEAM_UPPER = TEAM.toUpperCase();
/** A `team` word segment: `team`, `Team` inside camelCase, or `TEAM` inside SCREAMING_CASE. */
const TEAM_SEGMENT_PATTERN = new RegExp(
	`(?<![A-Za-z])${TEAM}(?:s|mates?)?(?![a-z])|(?<![A-Z])${TEAM_CAP}(?:s|mates?)?(?![a-z])|(?<![A-Z])${TEAM_UPPER}S?(?![A-Z])`,
	"g",
);
/** Never renamed, never flagged: red-team vocabulary and third-party identifiers that only share the word. */
const TEAM_DENY_PATTERNS: readonly RegExp[] = [
	new RegExp(`(?<![A-Za-z])red[-_ ]?${TEAM}`, "gi"),
	new RegExp(`Red[-_ ]?${TEAM_CAP}`, "g"),
	new RegExp(`\\b${TEAM}_reviewers\\b`, "g"),
	new RegExp(`\\b(?:${TEAM}Id|${TEAM}_id|${TEAM}Ids|${TEAM}_ids|${TEAM}Credential\\w*)\\b`, "g"),
	new RegExp(`\\bCURSOR_RULE_SOURCE_${TEAM_UPPER}\\b`, "g"),
];
/** Octo domain nouns whose path segment comes right after these prefixes. */
const OCTO_NOUN_PATH_PREFIXES = ["state/", "reports/"];
const TEAM_WORKFLOW_PREFIX_PATTERN = /(?:skill:|\$|skc (?:state )?|--mode[ =]|--to[ =]|--skill[ =]|skc_delegate_|delegate_|--)$/;
const TEAM_RUNTIME_PATH_SUFFIX_PATTERN = /^-(?:gc|launch|notify|runtime|store|worker|workers|convergence)\b|^\.(?:ts|md)\b/;

/**
 * Octo identifiers recognized outside the Octo-owned files. Outside that scope a
 * `team` segment inside an unrelated identifier (an Anthropic team organization,
 * a Slack team) is not an Octo noun, so only these shapes count.
 */
const OCTO_IDENTIFIER_PATTERN = new RegExp(
	[
		`^\\w*SKC_${TEAM_UPPER}_\\w*$`,
		`^\\w*[Ss]kc${TEAM_CAP}\\w*$`,
		`^\\w*[a-z]_${TEAM}_[a-z]\\w*$`,
		`^${TEAM}_[a-z]\\w*$`,
		`^${TEAM_UPPER}_PATTERNS$`,
		`^\\w*${TEAM_CAP}(?:Hud|Status|Dir|Name|Config|Workers?|Notifications?|Mailbox|Messages?|Gc|Tasks?|Runtime|Launch|Tmux|Fallback|Lanes?|Target|Roots?|Events?|Mode|StateRoot|StateDir|ModeStatePath)\\w*$`,
		`^${TEAM}(?:Name|StateRoot|StateDir|ModeStatePath|Dir|DirPath|Root|Roots|Workers?\\w*|Tasks?\\w*|Mailbox\\w*|Notifications?\\w*|Gc\\w*|Tmux\\w*|Launch\\w*|Runtime\\w*|Phase|Skill)$`,
	].join("|"),
);

/** `team` as a path segment of an SKC workflow surface (`commands/team`, `skills/team/`, `ultragoal/team`). */
const TEAM_PATH_SEGMENT_PATTERN = new RegExp(
	`(?:commands|skills|skill-fragments|${RETIRED_WORKFLOW_IDS.voyage}|${RETIRED_WORKFLOW_IDS.blueprint}|interview|voyage|blueprint|sonar|executor|planning)/$`,
	"i",
);
/**
 * Files where `team` names a third-party concept (an Anthropic team organization,
 * an AWS profile, a Slack team). Hits there go to `review` and are never rewritten.
 */
const THIRD_PARTY_TEAM_SCOPE: readonly RegExp[] = [
	/^packages\/ai\/test\/auth-storage-anthropic-organizations\.test\.ts$/,
	/^packages\/ai\/test\/auth-broker-remote-store\.test\.ts$/,
	/^packages\/ai\/test\/(?:fixtures\/)?issue-1934-bedrock-auth[^/]*\.ts$/,
	/^packages\/coding-agent\/test\/sdk-(?:chat-daemon-worker|daemon-concurrency|slack-daemon|slack-thread-state)\.test\.ts$/,
	/^packages\/coding-agent\/src\/defaults\/skc\/(?:ui|security)-skills\/(?!NOTICE\.md$)/,
];

const OCTO_OWNED_SCOPE: readonly RegExp[] = [
	/^packages\/coding-agent\/src\/defaults\/skc\/skills\/octo\//,
	/^packages\/coding-agent\/src\/commands\/octo\.ts$/,
	/^packages\/coding-agent\/src\/skc-runtime\/octo-[^/]+\.ts$/,
	/^packages\/coding-agent\/test\/(?:.+\/)?octo-[^/]+\.test\.ts$/,
	/^plugins\/sayknow-cli\/commands\/delegate_octo\.md$/,
];

function renameMapCounterparts(filePath: string, renameMap: readonly RenameMapEntry[] | undefined): string[] {
	if (!renameMap) return [filePath];
	const paths = [filePath];
	for (const entry of renameMap) {
		if (filePath === entry.from || filePath.startsWith(`${entry.from}/`)) paths.push(entry.to + filePath.slice(entry.from.length));
		if (filePath === entry.to || filePath.startsWith(`${entry.to}/`)) paths.push(entry.from + filePath.slice(entry.to.length));
	}
	return paths;
}

/** True when the file belongs to the Octo-owned scope under its current, old, or new path. */
export function isOctoOwnedPath(filePath: string, renameMap?: readonly RenameMapEntry[]): boolean {
	return renameMapCounterparts(filePath, renameMap).some(candidate => OCTO_OWNED_SCOPE.some(scope => scope.test(candidate)));
}

function maskMatches(line: string, patterns: readonly RegExp[]): string {
	let masked = line;
	for (const pattern of patterns) {
		pattern.lastIndex = 0;
		masked = masked.replace(pattern, match => " ".repeat(match.length));
	}
	return masked;
}

function isIdentifierChar(char: string | undefined): boolean {
	return char !== undefined && /[A-Za-z0-9_]/.test(char);
}

function classifyTeamHit(masked: string, index: number, form: string, filePath: string, ctx: WorkflowIdClassifyContext): WorkflowIdBucket {
	const before = masked.slice(0, index);
	const after = masked.slice(index + form.length);
	if (OCTO_NOUN_PATH_PREFIXES.some(prefix => before.endsWith(prefix))) return "octo-noun";
	if (/^-commit-hygiene\b/.test(after)) return "octo-noun";
	if (/(?:^|[^A-Za-z0-9_-])(?:skc|active)-$/.test(before)) return "octo-noun";
	const quoted = /["'`]$/.test(before) && /^["'`]/.test(after);
	const thirdParty = THIRD_PARTY_TEAM_SCOPE.some(scope => scope.test(filePath));
	if (quoted && form === TEAM && !thirdParty) return "team-workflow-id";
	// A code span that opens with the word as a command keyword (`team fix …`, `force: team …`, `! team …`).
	if (form === TEAM && !thirdParty && /`(?:force: |! )?$/.test(before) && /^ \S/.test(after)) return "team-workflow-id";
	if (form === TEAM && TEAM_WORKFLOW_PREFIX_PATTERN.test(before)) return "team-workflow-id";
	if (form === TEAM && (TEAM_PATH_SEGMENT_PATTERN.test(before) || TEAM_RUNTIME_PATH_SUFFIX_PATTERN.test(after))) return "team-workflow-id";
	if (ctx.octoSection || isOctoOwnedPath(filePath, ctx.renameMap)) return "octo-noun";
	if (THIRD_PARTY_TEAM_SCOPE.some(scope => scope.test(filePath))) return "review";
	if (!isIdentifierChar(before.at(-1)) && !isIdentifierChar(after[0])) return "review";
	const identifier = (before.match(/[A-Za-z0-9_]*$/)?.[0] ?? "") + form + (after.match(/^[A-Za-z0-9_]*/)?.[0] ?? "");
	return OCTO_IDENTIFIER_PATTERN.test(identifier) ? "octo-noun" : "review";
}

/** Classify every retired workflow-ID occurrence on one line. */
export function classifyWorkflowIdLine(filePath: string, line: string, lineNo: number, ctx: WorkflowIdClassifyContext = {}): WorkflowIdHit[] {
	const hits: WorkflowIdHit[] = [];
	const push = (index: number, family: WorkflowIdFamily, form: string, bucket: WorkflowIdBucket) =>
		hits.push({ path: filePath, line: lineNo, col: index + 1, family, form, bucket, ...(ctx.allowlist ? { allowlist: ctx.allowlist } : {}) });

	for (const match of line.matchAll(SONAR_FAMILY_PATTERN)) {
		push(match.index, "sonar", match[0], match[1] === " " ? "spaced-form" : "id");
	}
	for (const { family, pattern } of SIMPLE_FAMILY_PATTERNS) {
		for (const match of line.matchAll(pattern)) push(match.index, family, match[0], "id");
	}
	const masked = maskMatches(line, TEAM_DENY_PATTERNS);
	for (const match of masked.matchAll(TEAM_SEGMENT_PATTERN)) {
		push(match.index, "octo", match[0], classifyTeamHit(masked, match.index, match[0], filePath, ctx));
	}
	return hits.sort((a, b) => a.col - b.col);
}

/**
 * Allowlist class for each line of a file. CHANGELOG lines are decided by the
 * heading they sit under, never by line numbers.
 */
export function workflowIdAllowlistForLines(filePath: string, lines: readonly string[]): Array<string | undefined> {
	const [released, breakingScope, residueGate] = WORKFLOW_ID_ALLOWLIST;
	if (residueGate.path.test(filePath)) return lines.map(() => residueGate.name);
	if (!released.path.test(filePath)) return lines.map(() => undefined);
	const breakingAllowed = breakingScope.path.test(filePath);
	let inReleased = false;
	let inUnreleased = false;
	let inBreaking = false;
	return lines.map(line => {
		if (/^## \[\d/.test(line)) inReleased = true;
		if (inReleased) return released.name;
		if (/^## /.test(line)) {
			inUnreleased = /^## \[Unreleased\]/i.test(line);
			inBreaking = false;
			return undefined;
		}
		if (/^### /.test(line)) {
			inBreaking = inUnreleased && /^### Breaking Changes\s*$/.test(line);
			return undefined;
		}
		return breakingAllowed && inBreaking ? breakingScope.name : undefined;
	});
}

/** Classify every line of a file's content. */
export function classifyWorkflowIdContent(filePath: string, content: string, renameMap?: readonly RenameMapEntry[]): WorkflowIdHit[] {
	const lines = content.split(/\r?\n/);
	const allowlists = workflowIdAllowlistForLines(filePath, lines);
	const octoSections = octoSectionLines(filePath, lines);
	return lines.flatMap((line, index) =>
		classifyWorkflowIdLine(filePath, line, index + 1, { allowlist: allowlists[index], renameMap, octoSection: octoSections[index] }),
	);
}

/**
 * Shared docs whose Octo section belongs to the Octo-owned scope. A section opens
 * at a matching `###` heading and closes at the next heading of level 1-3.
 */
const OCTO_DOC_SECTIONS: ReadonlyArray<{ path: RegExp; heading: RegExp }> = [
	{ path: /^docs\/environment-variables\.md$/, heading: new RegExp(`^### (?:${TEAM_CAP}|Octo)\\b`) },
];

export function octoSectionLines(filePath: string, lines: readonly string[]): boolean[] {
	const section = OCTO_DOC_SECTIONS.find(entry => entry.path.test(filePath));
	if (!section) return lines.map(() => false);
	let inside = false;
	return lines.map(line => {
		if (/^#{1,3} /.test(line)) {
			inside = section.heading.test(line);
			return inside;
		}
		return inside;
	});
}

function listScannedFiles(root: string): string[] {
	const result = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root });
	if (result.exitCode !== 0) throw new Error(`git ls-files failed in ${root}: ${result.stderr.toString()}`);
	return [...new Set(result.stdout.toString().split("\0").filter(Boolean))].sort();
}

export interface WorkflowIdScanOptions {
	renameMap?: readonly RenameMapEntry[];
}

/** Scan tracked and untracked-not-ignored files for retired workflow IDs. */
export function scanWorkflowIdResidue(root: string, opts: WorkflowIdScanOptions = {}): WorkflowIdHit[] {
	const hits: WorkflowIdHit[] = [];
	for (const rel of listScannedFiles(root)) {
		const base = path.basename(rel);
		if (ignoredFiles.has(base) || ignoredExtensions.has(path.extname(base).toLowerCase())) continue;
		const full = path.join(root, rel);
		let content: string;
		try {
			if (!fs.statSync(full).isFile()) continue;
			content = fs.readFileSync(full, "utf8");
		} catch {
			continue;
		}
		if (content.includes("\0")) continue;
		hits.push(...classifyWorkflowIdContent(rel, content, opts.renameMap));
	}
	return hits;
}

export interface WorkflowIdGateResult {
	ok: boolean;
	failing: WorkflowIdHit[];
	counts: Record<WorkflowIdBucket, number>;
	countsOutsideArtifacts: Record<WorkflowIdBucket, number>;
	artifactHits: number;
	allowlisted: number;
}

function emptyBucketCounts(): Record<WorkflowIdBucket, number> {
	return { id: 0, "team-workflow-id": 0, "octo-noun": 0, "spaced-form": 0, review: 0 };
}

/** The gate fails on any non-allowlisted hit outside the `review` bucket. */
export function evaluateWorkflowIdGate(hits: readonly WorkflowIdHit[]): WorkflowIdGateResult {
	const counts = emptyBucketCounts();
	const countsOutsideArtifacts = emptyBucketCounts();
	let artifactHits = 0;
	let allowlisted = 0;
	const failing: WorkflowIdHit[] = [];
	for (const hit of hits) {
		if (hit.allowlist) {
			allowlisted++;
			continue;
		}
		counts[hit.bucket]++;
		if (hit.path.startsWith("artifacts/")) artifactHits++;
		else countsOutsideArtifacts[hit.bucket]++;
		if (WORKFLOW_ID_GATED_BUCKETS.includes(hit.bucket)) failing.push(hit);
	}
	return { ok: failing.length === 0, failing, counts, countsOutsideArtifacts, artifactHits, allowlisted };
}

function main(): void {
	const workflowIdHits = scanWorkflowIdResidue(repoRoot);
	const workflowIdGate = evaluateWorkflowIdGate(workflowIdHits);
	const packages = listPackages();
	const visibleDefinitions = listVisibleDefinitions();
	const bundledWorkflowSkills = listBundledWorkflowSkills();
	const bundledRoleAgents = listBundledRoleAgents();
	const legacyHits = scanLegacyHits();
	const unexpectedDefinitions = visibleDefinitions;
	const unexpectedBundledWorkflowSkills = bundledWorkflowSkills.filter(def => !expectedBundledWorkflowSkills.includes(def.name as (typeof expectedBundledWorkflowSkills)[number]));
	const unexpectedBundledRoleAgents = bundledRoleAgents.filter(def => !expectedBundledRoleAgents.includes(def.name as (typeof expectedBundledRoleAgents)[number]));
	const missingBundledWorkflowSkills = expectedBundledWorkflowSkills.filter(name => !bundledWorkflowSkills.some(def => def.name === name));
	const missingBundledRoleAgents = expectedBundledRoleAgents.filter(name => !bundledRoleAgents.some(def => def.name === name));
	const nonSayknowPackages = packages.filter(pkg => pkg.name && !pkg.name.startsWith(expectedPackageScope) && !allowedUnscopedPackageNames.has(pkg.name));
	const observedBins = [...new Set(packages.flatMap(pkg => pkg.bins))].sort();
	const missingBins = expectedCliBins.filter(bin => !observedBins.includes(bin));
	const unexpectedLegacyHits = legacyHits.filter(hit => !hit.allowlist);
	const rootMetadataViolations = collectRootMetadataViolations();

	const report = {
		allowlists: {
			cliBins: expectedCliBins,
			bundledRoleAgents: expectedBundledRoleAgents,
			bundledWorkflowSkills: expectedBundledWorkflowSkills,
			legacyReferences: legacyAllowlist.map(entry => ({ name: entry.name, rationale: entry.rationale })),
			packageScope: expectedPackageScope,
			visibleDefinitions: [],
		},
		inventory: {
			bundledRoleAgents,
			bundledWorkflowSkills,
			legacyHits: {
				allowlisted: legacyHits.length - unexpectedLegacyHits.length,
				unexpected: unexpectedLegacyHits.slice(0, 50),
			},
			packages,
			visibleDefinitions,
		},
		violations: {
			missingBins,
			missingBundledRoleAgents,
			missingBundledWorkflowSkills,
			nonSayknowPackages,
			rootMetadataViolations,
			unexpectedBundledRoleAgents,
			unexpectedBundledWorkflowSkills,
			unexpectedDefinitions,
			unexpectedLegacyHitCount: unexpectedLegacyHits.length,
		},
		workflowIdResidue: {
			allowlist: WORKFLOW_ID_ALLOWLIST.map(entry => ({ name: entry.name, rationale: entry.rationale })),
			counts: workflowIdGate.counts,
			countsOutsideArtifacts: workflowIdGate.countsOutsideArtifacts,
			artifactHits: workflowIdGate.artifactHits,
			allowlisted: workflowIdGate.allowlisted,
			failingCount: workflowIdGate.failing.length,
			hits: workflowIdHits,
		},
	};

	if (process.argv.includes("--json")) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log("Rebrand inventory allowlists");
		console.log(JSON.stringify(report.allowlists, null, 2));
		console.log("Rebrand inventory summary");
		console.log(
			JSON.stringify(
				{
					legacyHits: report.inventory.legacyHits,
					bundledRoleAgents: bundledRoleAgents.map(def => `${def.type}:${def.name}`),
					bundledWorkflowSkills: bundledWorkflowSkills.map(def => `${def.type}:${def.name}`),
					packageCount: packages.length,
					visibleDefinitions: visibleDefinitions.map(def => `${def.type}:${def.name}`),
					violations: report.violations,
					workflowIdResidue: {
						counts: workflowIdGate.counts,
						failingCount: workflowIdGate.failing.length,
						failing: workflowIdGate.failing.slice(0, 20).map(hit => `${hit.path}:${hit.line}:${hit.col} ${hit.bucket} ${hit.form}`),
					},
				},
				null,
				2,
			),
		);
	}

	if (process.argv.includes("--strict") && hasStrictViolation(report.violations, workflowIdGate)) process.exit(1);
}

/** `--strict` verdict: any inventory violation or any gated workflow-ID residue fails the run. */
export function hasStrictViolation(
	violations: {
		missingBins: readonly unknown[];
		missingBundledRoleAgents: readonly unknown[];
		missingBundledWorkflowSkills: readonly unknown[];
		nonSayknowPackages: readonly unknown[];
		rootMetadataViolations: readonly unknown[];
		unexpectedBundledRoleAgents: readonly unknown[];
		unexpectedBundledWorkflowSkills: readonly unknown[];
		unexpectedDefinitions: readonly unknown[];
		unexpectedLegacyHitCount: number;
	},
	workflowIdGate: Pick<WorkflowIdGateResult, "ok">,
): boolean {
	return (
		violations.missingBins.length > 0 ||
		violations.missingBundledRoleAgents.length > 0 ||
		violations.missingBundledWorkflowSkills.length > 0 ||
		violations.nonSayknowPackages.length > 0 ||
		violations.rootMetadataViolations.length > 0 ||
		violations.unexpectedBundledRoleAgents.length > 0 ||
		violations.unexpectedBundledWorkflowSkills.length > 0 ||
		violations.unexpectedDefinitions.length > 0 ||
		violations.unexpectedLegacyHitCount > 0 ||
		!workflowIdGate.ok
	);
}

if (import.meta.main) main();
