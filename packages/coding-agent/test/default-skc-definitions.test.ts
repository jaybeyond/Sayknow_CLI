import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	SKC_MODEL_ASSIGNMENT_TARGET_IDS,
	SKC_MODEL_ASSIGNMENT_TARGETS,
} from "@sayknow-cli/coding-agent/config/model-registry";
import {
	BUNDLED_SKC_CRAFT_SKILL_NAMES,
	getEmbeddedSkcCraftSkills,
} from "@sayknow-cli/coding-agent/defaults/skc-craft-skills";
import {
	DEFAULT_SKC_DEFINITION_NAMES,
	getDefaultSkcDefinitions,
	getEmbeddedDefaultSkcSkillFragments,
	getEmbeddedDefaultSkcSkills,
	installDefaultSkcDefinitions,
} from "@sayknow-cli/coding-agent/defaults/skc-defaults";
import {
	BUNDLED_SKC_SECURITY_SKILL_NAMES,
	getEmbeddedSkcSecuritySkills,
} from "@sayknow-cli/coding-agent/defaults/skc-security-skills";
import { BUNDLED_SKC_UI_SKILL_NAMES, getEmbeddedSkcUiSkills } from "@sayknow-cli/coding-agent/defaults/skc-ui-skills";
import { loadSkills, resetActiveSkillsForTests, setActiveSkills } from "@sayknow-cli/coding-agent/extensibility/skills";
import { parseInternalUrl } from "@sayknow-cli/coding-agent/internal-urls/parse";
import { SkillProtocolHandler } from "@sayknow-cli/coding-agent/internal-urls/skill-protocol";
import { getBundledAgent } from "@sayknow-cli/coding-agent/task/agents";
import { discoverAgents } from "@sayknow-cli/coding-agent/task/discovery";
import { checkBashAllowedPrefixes } from "@sayknow-cli/coding-agent/tools/bash-allowed-prefixes";
import { prompt } from "@sayknow-cli/utils";

const tempRoots: string[] = [];
const roleAgentNames = ["architect", "critic", "executor", "planner"] as const;
const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");

function extractPromptSection(content: string, sectionName: string): string {
	const sectionMatch = content.match(new RegExp(`<${sectionName}>\\n([\\s\\S]*?)\\n</${sectionName}>`));
	const sectionContent = sectionMatch?.[1];
	if (sectionContent === undefined) throw new Error(`missing <${sectionName}> section`);
	return sectionContent;
}

async function makeTempRoot(): Promise<string> {
	// Keep project-discovery fixtures outside the real user HOME even when
	// TMPDIR points at ~/tmp; otherwise walk-up discovery can pick up
	// ~/.skc/agents as a project config directory.
	const tempRoot = await fs.mkdtemp(path.join(path.sep, "tmp", "skc-default-definitions-"));
	tempRoots.push(tempRoot);
	return tempRoot;
}

async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
	const originalHome = process.env.HOME;
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-default-home-"));
	tempRoots.push(home);
	process.env.HOME = home;
	const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
	try {
		return await fn(home);
	} finally {
		homedirSpy.mockRestore();
		if (originalHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = originalHome;
		}
	}
}

afterEach(async () => {
	resetActiveSkillsForTests();
	await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe("default SKC definitions", () => {
	it("bundles exactly the four default workflow skills plus sonar and voyage fragments as installable assets", () => {
		const definitions = getDefaultSkcDefinitions();
		const workflowDefinitions = definitions.filter(definition => definition.kind === "skill");
		const fragmentDefinitions = definitions.filter(definition => definition.kind === "skill-fragment");
		const skills = workflowDefinitions.map(definition => definition.name).sort();
		const expected = [...DEFAULT_SKC_DEFINITION_NAMES].sort();

		expect(skills).toEqual(expected);
		expect(workflowDefinitions).toHaveLength(4);
		expect(definitions).toHaveLength(9);
		expect(workflowDefinitions.every(definition => definition.relativePath.startsWith("skills/"))).toBe(true);
		expect(workflowDefinitions.every(definition => definition.content.includes(definition.name))).toBe(true);
		expect(fragmentDefinitions).toHaveLength(5);
		expect(fragmentDefinitions.map(definition => definition.parentSkillName).sort()).toEqual([
			"sonar",
			"sonar",
			"sonar",
			"voyage",
			"voyage",
		]);
		expect(fragmentDefinitions.map(definition => definition.relativePath).sort()).toEqual([
			"skill-fragments/sonar/autofill.md",
			"skill-fragments/sonar/panel.md",
			"skill-fragments/sonar/research.md",
			"skill-fragments/voyage/cleanup.md",
			"skill-fragments/voyage/pipeline-validation-contracts.md",
		]);
		const octo = workflowDefinitions.find(definition => definition.name === "octo");
		expect(octo?.content).toContain("supported surfaces only");
		expect(octo?.content).toContain("`planner` for broad context mapping/sequencing");
		expect(octo?.content).toContain("`architect` for architecture or external-doc-risk assessment");
		expect(octo?.content).not.toMatch(/auto-delegate `researcher`|`researcher` as an evidence lane/i);
	});

	it("bundles frontend UI skills separately from the four public workflows", () => {
		const uiSkills = getEmbeddedSkcUiSkills();
		expect(uiSkills.map(skill => skill.name).sort()).toEqual([...BUNDLED_SKC_UI_SKILL_NAMES].sort());
		expect(uiSkills).toHaveLength(25);
		expect(uiSkills.every(skill => skill.source === "bundled:ui")).toBe(true);
		expect(uiSkills.every(skill => skill.filePath.startsWith("embedded:skc/ui-skills/"))).toBe(true);
		expect(uiSkills.every(skill => skill.content?.includes("SKC loads this skill automatically"))).toBe(true);
		expect(uiSkills.some(skill => skill.name === "write-swift")).toBe(false);
		expect(uiSkills.some(skill => skill.name === "animate-expo")).toBe(false);
		// appllama-usage only drives the paid Appllama MCP, which SKC does not ship.
		expect(uiSkills.some(skill => skill.name === "appllama-usage")).toBe(false);
		// Companion reference files are inlined; a bundled skill cannot read them from disk.
		const appDesign = uiSkills.find(skill => skill.name === "appllama-app-design-skill");
		expect(appDesign?.content).toContain("## Appendix: motion.md");
		expect(uiSkills.find(skill => skill.name === "animate")?.content).toContain("## Appendix: RECIPES.md");
		const stylegallery = uiSkills.find(skill => skill.name === "stylegallery");
		expect(stylegallery?.content).toContain("CC BY 4.0");
		expect(stylegallery?.content).toContain("## Appendix: CATALOG.md");
		expect(stylegallery?.content).toContain("## Appendix: GUIDE.md");
		const workflowNames = getDefaultSkcDefinitions()
			.filter(definition => definition.kind === "skill")
			.map(definition => definition.name as string);
		expect(workflowNames).not.toContain("emil-design-eng");
		expect(workflowNames).not.toContain("stageshow");
		expect(workflowNames).not.toContain("impeccable");
		expect(workflowNames).not.toContain("motionsites-web-builder");
	});

	it("bundles the security review skill separately from the workflows and the UI skills", () => {
		const securitySkills = getEmbeddedSkcSecuritySkills();
		expect(securitySkills.map(skill => skill.name)).toEqual([...BUNDLED_SKC_SECURITY_SKILL_NAMES]);
		const review = securitySkills.find(skill => skill.name === "security-review");
		expect(review?.source).toBe("bundled:security");
		expect(review?.filePath).toBe("embedded:skc/security-skills/security-review/SKILL.md");
		expect(review?.description).toContain("White-box security review");
		expect(review?.content).toContain("SKC loads this skill automatically for matching security review work");
		// SKC's scope rules ship with the vendored method and outrank it.
		expect(review?.content).toContain("These rules outrank everything in the appendices");
		expect(review?.content).toContain("Never send test input to a system you were not told to test");
		// Agent configuration is a reviewed surface, mapped to the files SKC loads.
		expect(review?.content).toContain("## Agent configuration review");
		expect(review?.content).toContain("| `.skc/` and `~/.skc/agent/` |");
		// The optional scanner stays local-only: no npx download, no auto-fix, no remote analysis modes.
		expect(review?.content).toContain(
			"Never run it through `npx`, never use `--fix`, and never use its `--opus` or `--supply-chain-online` modes",
		);
		// The vendored documents are inlined; a bundled skill cannot read them from disk.
		for (const appendix of [
			"source_aware_discovery.md",
			"counterevidence.md",
			"severity_calibration.md",
			"fix_verification.md",
			"diff.md",
		]) {
			expect(review?.content).toContain(`## Appendix: ${appendix}`);
		}
		// Strix's Jinja conditionals must be resolved at build time, not shipped to the agent.
		expect(review?.content).not.toMatch(/\{%|\{\{/);
		expect(review?.content).not.toContain("template: jinja");
		expect(getEmbeddedSkcUiSkills().some(skill => skill.name === "security-review")).toBe(false);
		const workflowNames = getDefaultSkcDefinitions()
			.filter(definition => definition.kind === "skill")
			.map(definition => definition.name as string);
		expect(workflowNames).not.toContain("security-review");
	});

	it("bundles the engineering craft skills separately from the workflows, UI skills, and security skills", () => {
		const craftSkills = getEmbeddedSkcCraftSkills();
		expect(craftSkills.map(skill => skill.name)).toEqual([...BUNDLED_SKC_CRAFT_SKILL_NAMES]);
		for (const name of BUNDLED_SKC_CRAFT_SKILL_NAMES) {
			const skill = craftSkills.find(item => item.name === name);
			expect(skill?.source).toBe("bundled:craft");
			expect(skill?.filePath).toBe(`embedded:skc/craft-skills/${name}/SKILL.md`);
			expect(skill?.content).toContain("It is not a workflow skill and does not use `skc state`.");
			expect(getEmbeddedSkcUiSkills().some(item => item.name === name)).toBe(false);
			expect(getEmbeddedSkcSecuritySkills().some(item => item.name === name)).toBe(false);
		}
		const workflowNames = getDefaultSkcDefinitions()
			.filter(definition => definition.kind === "skill")
			.map(definition => definition.name as string);
		for (const name of BUNDLED_SKC_CRAFT_SKILL_NAMES) {
			expect(workflowNames).not.toContain(name);
		}
	});

	it("exposes sonar fragments only through the parent-scoped fragment accessor", () => {
		const fragments = getEmbeddedDefaultSkcSkillFragments("sonar");

		expect(
			getEmbeddedDefaultSkcSkills()
				.map(skill => skill.name)
				.sort(),
		).toEqual([...DEFAULT_SKC_DEFINITION_NAMES].sort());
		expect(fragments).toHaveLength(3);
		expect(fragments.map(fragment => fragment.kind)).toEqual(["skill-fragment", "skill-fragment", "skill-fragment"]);
		expect(fragments.map(fragment => fragment.relativePath).sort()).toEqual([
			"skill-fragments/sonar/autofill.md",
			"skill-fragments/sonar/panel.md",
			"skill-fragments/sonar/research.md",
		]);
		expect(fragments.every(fragment => fragment.content.includes("read-only architect"))).toBe(true);
	});

	it("exposes the voyage fragments only through the parent-scoped fragment accessor", () => {
		const fragments = getEmbeddedDefaultSkcSkillFragments("voyage");

		expect(
			getEmbeddedDefaultSkcSkills()
				.map(skill => skill.name)
				.sort(),
		).toEqual([...DEFAULT_SKC_DEFINITION_NAMES].sort());
		expect(fragments).toHaveLength(2);
		expect(fragments.map(fragment => fragment.kind)).toEqual(["skill-fragment", "skill-fragment"]);
		expect(fragments.map(fragment => fragment.relativePath).sort()).toEqual([
			"skill-fragments/voyage/cleanup.md",
			"skill-fragments/voyage/pipeline-validation-contracts.md",
		]);
		const cleaner = fragments.find(fragment => fragment.relativePath.endsWith("cleanup.md"))!;
		expect(cleaner.content).toContain("CLEANUP REPORT");
		expect(cleaner.content).toContain("read-only detector");
		const contracts = fragments.find(fragment => fragment.relativePath.endsWith("pipeline-validation-contracts.md"))!;
		expect(contracts.content).toContain("never user-facing");
		expect(contracts.content).toContain("fails closed");
	});

	it("authors the ai-slop-cleaner fragment with the mandated report labels and full taxonomy", () => {
		const fragment = getEmbeddedDefaultSkcSkillFragments("voyage").find(candidate =>
			candidate.relativePath.endsWith("cleanup.md"),
		)!;
		const content = fragment.content;

		for (const label of [
			"CLEANUP REPORT",
			"Scope:",
			"Mode: read-only detector/report; no edits performed",
			"Blocking Findings",
			"Advisory Findings",
			"Fallback Findings",
			"UI/Design Findings",
			"Missing Test Findings",
			"Recursion Guard",
			"Changed Files Reviewed",
			"Gate Result: PASS | BLOCKED",
		]) {
			expect(content).toContain(label);
		}
		for (const taxonomy of [
			"masking fallback slop",
			"grounded compatibility/fail-safe fallback",
			"Fallback-like code",
			"Duplication",
			"Dead code",
			"Needless abstraction",
			"Boundary violations",
			"UI/design slop",
			"Missing tests",
		]) {
			expect(content).toContain(taxonomy);
		}
		expect(content).toContain("advisory classification for grounded fallbacks or intentional design choices");
		expect(content).toContain("Uncertain impact is blocking until checked");
		expect(content).toContain(
			"**Advisory** for internal/private naming, factually accurate wording polish, formatting, or style only when the report explains why",
		);
		expect(content).toContain(
			"user-visible strings, prompt/skill contract wording, and factually wrong docs or comments are blocking",
		);
		expect(content).toContain("Any in-scope finding that does not meet the Advisory definition is blocking");
	});

	it("wires the ai-slop-cleaner into the voyage completion gate before verification and red-team", () => {
		const voyage = getDefaultSkcDefinitions().find(
			definition => definition.kind === "skill" && definition.name === "voyage",
		);
		if (!voyage) throw new Error("missing bundled voyage skill");
		const content = voyage.content;

		const sectionStart = content.indexOf("## Mandatory completion cleanup and review gate");
		expect(sectionStart).toBeGreaterThanOrEqual(0);
		const afterStart = content.indexOf("\n## ", sectionStart + 1);
		const section = content.slice(sectionStart, afterStart === -1 ? undefined : afterStart);

		const cleanerStep = section.indexOf("2. Run the internal cleanup skill fragment");
		const verifyStep = section.indexOf("3. Rerun verification after the cleaner pass");
		const architectStep = section.indexOf("4. Delegate an `architect` review");
		const redTeamStep = section.indexOf("5. Delegate an `executor` QA/red-team lane");

		expect(cleanerStep).toBeGreaterThanOrEqual(0);
		expect(verifyStep).toBeGreaterThan(cleanerStep);
		expect(architectStep).toBeGreaterThan(verifyStep);
		expect(redTeamStep).toBeGreaterThan(architectStep);

		expect(section).toContain("reruns the cleaner until blocking findings are zero");
		expect(section).toContain("Advisory findings are included in the gate report only");
	});

	it("bounds interim voyage re-review without weakening final proof", () => {
		const content = getDefaultSkcDefinitions().find(
			definition => definition.kind === "skill" && definition.name === "voyage",
		)?.content;
		expect(content).toBeDefined();
		const gateStart = content!.indexOf("## Mandatory completion cleanup and review gate");
		const gateEnd = content!.indexOf("\n## ", gateStart + 1);
		expect(gateStart).toBeGreaterThanOrEqual(0);
		expect(gateEnd).toBeGreaterThan(gateStart);
		const gate = content!.slice(gateStart, gateEnd);
		// The triage subsection closes the gate section instead of nesting the gate JSON and replay contract.
		const triageStart = gate.indexOf("### Blocker triage and delta re-review");
		const replayStart = gate.indexOf("\nFor CLI replay artifacts, the JSON at");
		const schemaStart = gate.indexOf("--quality-gate-json` must include");
		expect(schemaStart).toBeGreaterThanOrEqual(0);
		expect(replayStart).toBeGreaterThan(schemaStart);
		expect(triageStart).toBeGreaterThan(replayStart);
		const triage = gate.slice(triageStart);
		// Step 8 keeps the full-proof definition of clean; triage never softens it.
		expect(gate).toContain('iteration is `"passed"` with `fullRerun: true`');
		expect(gate).toContain(
			"`COMMENT`, `WATCH`, `REQUEST CHANGES`, `BLOCK`, missing evidence, missing or shallow matrix rows, plan/code mismatches, or non-empty blockers are non-clean",
		);
		expect(gate).toContain("with one `record-review-blockers` call as one blocker story for this pass");
		expect(gate).toContain("a lane that fails or cannot finish is itself a blocker");
		expect(gate).toContain("Advisories alone do not open a blocker story");
		expect(triage).toContain("If unsure, classify as blocking.");
		expect(triage).toContain("actual behavior/spec mismatches");
		expect(triage).toContain("changes to public symbols, CLI flags, config keys, machine-readable output");
		expect(triage).toContain("user-visible strings; prompt/skill contract wording; factually wrong docs or comments");
		expect(triage).toContain(
			"missing required evidence or regression coverage for changed behavior; maintenance traps",
		);
		expect(triage).toContain("including broken CJK wrapping");
		expect(triage).toContain("Any in-scope finding that does not meet the Advisory definition is blocking");
		expect(triage).toContain("If the impact is uncertain, treat it as blocking until checked");
		expect(triage).toContain(
			"**Advisory:** internal/private naming, factually accurate wording improvements, formatting, or style, each with a stated reason",
		);
		expect(triage).toContain("acceptance criteria, or required evidence");
		expect(triage).toContain("Keep these under `Advisories:` in review evidence");
		expect(triage).toContain("run targeted verification and the cleaner on the changed files");
		expect(triage).toContain("Reuse unchanged coverage row IDs as a checklist, not evidence");
		expect(triage).toContain("add any blocking-class finding set aside this way to the final checklist");
		expect(triage).toContain(
			"Give the reviewer the pass number, previous same-lane review or ledger reference, prior blockers, and current delta",
		);
		expect(gate).toContain("Join those two lanes, deduplicate their blocking findings");
		expect(gate).toContain("The cleaner's in-loop cleanup remains separate");
		expect(gate).toContain("then run the full completion gate on the final frozen change set");
		expect(triage).toContain(
			"The runtime never checks artifact freshness and checks existence only for some linked artifacts",
		);
		expect(triage).toContain("every artifact for the final pass is produced fresh");
		expect(triage).toContain("Recheck prior blockers, the current delta");
		expect(triage).toContain("In an intermediate pass only, a new blocking finding needs concrete evidence");
		expect(triage).toContain("pass-1 semantics over the full frozen change set");
		expect(triage).toContain("with no delta ratchet and no ratchet bundle");
		expect(triage).toContain("include the triage rules in each review assignment");
		expect(triage).toContain("omit the prior-pass ratchet bundle from the final architect assignment");
		expect(triage).toContain("Every BLOCKING-class finding blocks, regardless of novelty");
		expect(triage).toContain(
			"Re-judge every final-checklist item, including blocking-class findings set aside in intermediate passes",
		);
		expect(triage).toContain("`fullRerun: true` is never satisfied by targeted or reused results");
		expect(triage).toContain("`Final pass fingerprint start: <sha256>`");
		expect(triage).toContain("`Final pass fingerprint end: <sha256>`");
		expect(triage).toContain("If the two values differ, rerun the final pass");
	});

	it("keeps the four role agents bundled when project .skc is absent", async () => {
		await withTempHome(async home => {
			const repoRoot = await makeTempRoot();
			const agents = await discoverAgents(repoRoot, home);
			const bundledRoleAgents = agents.agents
				.filter(
					agent =>
						agent.source === "bundled" && roleAgentNames.includes(agent.name as (typeof roleAgentNames)[number]),
				)
				.map(agent => agent.name)
				.sort();

			expect(bundledRoleAgents).toEqual([...roleAgentNames].sort());
			expect(agents.projectAgentsDir).toBeNull();
		});
	});

	it("exposes default and four SKC role agents as model assignment targets", () => {
		expect(SKC_MODEL_ASSIGNMENT_TARGET_IDS).toEqual(["default", "executor", "architect", "planner", "critic"]);
		expect(SKC_MODEL_ASSIGNMENT_TARGET_IDS.map(id => SKC_MODEL_ASSIGNMENT_TARGETS[id].tag)).toEqual([
			"DEFAULT",
			"EXECUTOR",
			"ARCHITECT",
			"PLANNER",
			"CRITIC",
		]);
	});

	it("enforces role-agent tool boundaries through parsed frontmatter", () => {
		const executor = getBundledAgent("executor");
		const architect = getBundledAgent("architect");
		const planner = getBundledAgent("planner");
		const critic = getBundledAgent("critic");

		expect(executor?.tools).toBeUndefined();
		for (const agent of [architect, planner, critic]) {
			expect(agent?.tools).toBeDefined();
			expect(agent?.tools).toContain("yield");
			expect(agent?.tools).toContain("bash");
			expect(agent?.tools).not.toContain("edit");
			expect(agent?.tools).not.toContain("write");
			expect(agent?.bashAllowedPrefixes).toEqual([
				"skc blueprint --write",
				"skc state",
				"git status",
				"git log",
				"git show",
				"git diff",
				"git blame",
				"git rev-parse",
				"git ls-files",
			]);
			expect(agent?.tools).toContain("web_search");
			expect(agent?.tools).toContain("irc");
		}
		for (const agent of [executor, architect, planner, critic]) {
			expect(agent?.model).toBeUndefined();
		}
		expect(architect?.systemPrompt).toContain("Architectural Status");
		expect(architect?.systemPrompt).toContain("CRITICAL");
		expect(architect?.systemPrompt).toContain("REQUEST CHANGES");
		expect(planner?.systemPrompt).toContain("you do not implement");
		expect(critic?.systemPrompt).toContain("OKAY");
		expect(critic?.systemPrompt).toContain("REJECT");
	});
	it("allows read-only git and blocks mutating git for role agents through the real prefix check", () => {
		const allowed = [
			"git status",
			"git log --oneline -20",
			"git log -p src/a.ts",
			"git show HEAD^",
			"git diff",
			"git diff 'HEAD~1'",
			"git blame src/foo.ts",
			"git rev-parse HEAD",
			"git ls-files",
			"skc blueprint --write --stage architect --stage_n 1 --artifact 'verdict'",
		];
		const blocked = [
			"git commit -m x",
			"git push",
			"git push --force origin main",
			"git reset --hard",
			"git checkout .",
			"git branch -D main",
			"git config user.name x",
			"git status; rm -rf .skc",
			"rm -rf .skc",
			"echo verdict",
		];

		for (const name of ["architect", "planner", "critic"] as const) {
			const prefixes = getBundledAgent(name)?.bashAllowedPrefixes;
			expect(prefixes).toBeDefined();

			for (const command of allowed) {
				expect({ name, command, ...checkBashAllowedPrefixes(command, prefixes) }).toMatchObject({
					allowed: true,
				});
			}
			for (const command of blocked) {
				expect({ name, command, ...checkBashAllowedPrefixes(command, prefixes) }).toMatchObject({
					allowed: false,
				});
			}
		}
	});
	it("renders shared blueprint partials while keeping the default executor prompt unchanged", () => {
		const executor = getBundledAgent("executor");
		const planner = getBundledAgent("planner");
		const architect = getBundledAgent("architect");
		const critic = getBundledAgent("critic");

		expect(prompt.render(executor?.systemPrompt ?? "", { voyageRedTeam: false })).not.toContain("<attack_mode>");
		for (const agent of [planner, architect, critic]) {
			expect(agent?.systemPrompt).toContain("SKC_BLUEPRINT_ARTIFACT");
			expect(agent?.systemPrompt).toContain(`--stage ${agent?.name}`);
			expect(agent?.systemPrompt).toContain("restricted `bash`");
		}
	});

	it("makes installed project workflow skills discoverable without installing project agent stubs", async () => {
		await withTempHome(async home => {
			const repoRoot = await makeTempRoot();
			const projectSkcRoot = path.join(repoRoot, ".skc");
			await installDefaultSkcDefinitions({ targetRoot: projectSkcRoot });

			const skills = await loadSkills({
				cwd: repoRoot,
				enabled: true,
				enableSkcProject: true,
				enableSkcUser: false,
			});
			const agents = await discoverAgents(repoRoot, home);
			const expected = [...DEFAULT_SKC_DEFINITION_NAMES].sort();

			expect(skills.skills.map(skill => skill.name).sort()).toEqual(expected);
			expect(skills.skills.some(skill => skill.name === "auto-research-greenfield")).toBe(false);
			expect(skills.skills.some(skill => skill.name === "auto-answer-uncertain")).toBe(false);
			expect(
				agents.agents
					.filter(agent => agent.source === "project")
					.map(agent => agent.name)
					.sort(),
			).toEqual([]);
			expect(agents.projectAgentsDir).toBeNull();
		});
	});

	it("preserves project .skc agent overrides at runtime", async () => {
		await withTempHome(async home => {
			const repoRoot = await makeTempRoot();
			const agentsDir = path.join(repoRoot, ".skc", "agents");
			await fs.mkdir(agentsDir, { recursive: true });
			await Bun.write(
				path.join(agentsDir, "executor.md"),
				`---
name: executor
description: Project executor override.
---
Project executor override body.
`,
			);

			const agents = await discoverAgents(repoRoot, home);
			const executor = agents.agents.find(agent => agent.name === "executor");

			expect(executor?.source).toBe("project");
			expect(executor?.systemPrompt).toContain("Project executor override body");
			expect(agents.projectAgentsDir).toBe(agentsDir);
		});
	});

	it("keeps role-agent routing concise in the system prompt", async () => {
		const systemPrompt = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "prompts", "system", "system-prompt.md"),
		).text();
		const voyage = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "skc", "skills", "voyage", "SKILL.md"),
		).text();

		expect(systemPrompt).toContain("Delegate large implementation slices to `executor`");
		expect(systemPrompt).not.toContain("<role-agent-surface>");
		expect(voyage).toContain("Role agents return implementation/review evidence");
	});

	it("documents validation-boundary decisions at goal creation, batch contract, and intra-goal lane parallelism in the voyage prompt", async () => {
		const voyage = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "skc", "skills", "voyage", "SKILL.md"),
		).text();

		// A: create-goals granularity — merge validation-coupled stories, fan out executor slices.
		expect(voyage).toContain("validation-coupled");
		expect(voyage).toContain("Merge validation-coupled stories into one goal");
		expect(voyage).toContain("fan out executor slices");
		expect(voyage).toContain("the same feature stack");
		expect(voyage).toContain("red-team surface");
		expect(voyage).toContain("final review boundary");
		expect(voyage).toContain("Before creating goals, choose the validation boundary for this **new** run");
		expect(voyage).toContain("in the same `create-goals` command");
		expect(voyage).toContain("Per-story runs cannot use validation batches");
		expect(voyage).toContain("These choices bind the run at creation");
		expect(voyage).toContain("normal strict terminal QA/review gate");
		expect(voyage).toContain("--verification-scope-json");
		expect(voyage).toContain("verification_scope_required");
		expect(voyage).toContain("verification_scope_excluded_mode");
		expect(voyage).toContain("integrationBase.oid");
		expect(voyage.replaceAll('\\"', '"')).toContain('"goalId":"G001"');
		expect(voyage).toContain("packages/coding-agent/src/skc-runtime/voyage-runtime.ts");
		expect(voyage).toContain("skc voyage validate-boundary --json");
		expect(voyage).toContain("accepts only `--json`");

		// B: validation-batch contract summary in the SKILL; full contract in the fragment.
		expect(voyage).toContain("## Validation batches (aggregate-only)");
		expect(voyage).toContain("--batch-json");
		expect(voyage).toContain("aggregate-only");
		expect(voyage).toContain("fail-closed");
		expect(voyage).toContain("batchDeferred");
		expect(voyage).toContain("batch-deferred");
		expect(voyage).toContain("batchClose");
		expect(voyage).toContain("mutually exclusive");
		expect(voyage).toContain("no batch/pipeline mixing");
		expect(voyage).toContain("out-of-order close is rejected");
		expect(voyage).toContain("append-only proof");
		expect(voyage).toContain("cumulative-since-base");
		expect(voyage).toContain("skill-fragments/voyage/pipeline-validation-contracts.md");

		const contracts = getEmbeddedDefaultSkcSkillFragments("voyage").find(fragment =>
			fragment.relativePath.endsWith("pipeline-validation-contracts.md"),
		)!;
		expect(contracts.content).toContain("batchDeferred");
		expect(contracts.content).toContain("batch-deferred");
		expect(contracts.content).toContain("batchClose");
		expect(contracts.content).toContain("out-of-order close is rejected");
		expect(contracts.content).toContain("append-only proof");
		expect(contracts.content).toContain("Never stamp");
		expect(contracts.content).toContain("cumulative-since-base");
		expect(contracts.content).toContain("`cumulativeFromBase: true`");
		expect(contracts.content).toContain("`memberGoalId` is a label not a per-path attribution");
		expect(contracts.content).toContain("Batch invalidation is fail-closed");

		// B: receipts freshness for deferred members.
		expect(voyage).toContain(
			"Deferred per-goal receipts (validation-batch members) are incomplete until a matching fresh batch-close receipt exists",
		);

		// C: intra-goal validation-lane parallelism.
		expect(voyage).toContain("### Intra-goal validation-lane parallelism");
		expect(voyage).toContain("frozen post-cleaner change set");
		expect(voyage).toContain("architect review and the executor QA/red-team lane MAY run in parallel");
		expect(voyage).toContain("join before checkpoint");
		expect(voyage).toContain("Fall back to **sequential** lanes");
		expect(voyage).toContain("red-team lane depends on architect fixes");
	});

	it("documents same-domain subagent reuse and terminal-critic resumption for token efficiency", async () => {
		const voyage = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "skc", "skills", "voyage", "SKILL.md"),
		).text();

		// Same-domain executor/architect reuse instead of fresh spawns.
		expect(voyage).toContain("### Subagent reuse and resumption (token efficiency)");
		expect(voyage).toContain("resume the prior subagent instead of freshly spawning");
		expect(voyage).toContain("Reuse is domain-scoped");
		expect(voyage).toContain("stale cross-domain context is a liability");
		expect(voyage).toContain("Resumption never weakens gates");
		expect(voyage).toContain("not rubber-stamp its earlier verdict");

		// Fallback routing mirrors the existing subagent resume outcomes.
		expect(voyage).toContain(
			"`context_unavailable`, `not_found`, `no_runner`, or `resume_failed` → fresh spawn fallback",
		);

		// Terminal critic resumption on iteration.
		expect(voyage).toContain("resume the prior terminal-critic subagent when resumable");
		expect(voyage).toContain("a prior `ITERATE` is never carried forward as pre-judged");
		expect(voyage).toContain("fall back to a fresh `critic` spawn with the full context bundle");
	});

	it("routes simple clear implementation requests directly without contradictory workflow escalation", async () => {
		const systemPrompt = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "prompts", "system", "system-prompt.md"),
		).text();
		const routing = extractPromptSection(systemPrompt, "routing");
		const decomposition = extractPromptSection(systemPrompt, "decomposition");

		expect(routing).toContain("Clear, low-risk implementation requests use direct tools");
		expect(routing).toContain("Small verification needs do not turn a clear request into a planning workflow");
		expect(routing).toContain(
			"Ambiguous implementation asks with a missing target, scope, acceptance criteria, or safety boundary",
		);
		expect(routing).toContain("Informational questions are answer-only/read-only");
		expect(routing).toContain("Vague requirements use `/skill:sonar`");
		expect(routing).toContain("requirements-only workflow that must not mutate product code");
		expect(routing).toContain("`/skill:blueprint --deliberate`");
		expect(routing).toContain("`/skill:voyage`");
		expect(routing).toContain("`/skill:octo`");
		expect(routing).toContain("Delegate large implementation slices to `executor`");
		expect(routing).toContain("Frontend UI/UX work");
		expect(routing).toContain("emil-design-eng");
		expect(routing).toContain("These are bundled; do not ask the user to install them");
		expect(routing).toContain("Read the selected example's source before implementing");
		expect(routing).toContain("Security review work");
		expect(routing).toContain("MUST invoke the bundled `security-review` skill");
		expect(routing).toContain("Engineering craft passes");
		expect(routing).toContain("invoke the matching bundled craft skill on demand");
		expect(routing).toContain("read the full skill text and follow it exactly");
		expect(routing).toContain(
			"Before explicit execution approval, planning and interview workflows NEVER edit product source",
		);
		expect(routing).toContain("{{#if runtimeSkillDiscovery}}");
		expect(routing).toContain("call `skill_discovery` once with one or two domain words");
		expect(routing.split("\n").filter(line => line.startsWith("-"))).toHaveLength(14);
		expect(decomposition).toMatch(/skip it for one-step or obvious two-step fixes/i);
	});

	it("honors explicit voyage/octo naming as blueprint execution approval", async () => {
		const blueprint = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "skc", "skills", "blueprint", "SKILL.md"),
		).text();
		expect(blueprint).toContain("explicit-execution exception");
		expect(blueprint).toContain("counts as opting into execution for that skill");
		expect(blueprint).toContain("skip the re-ask and proceed to step 9");
	});

	it("documents leader-owned Voyage checkpoints for Octo bridge workers", async () => {
		const octo = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "skc", "skills", "octo", "SKILL.md"),
		).text();
		const voyage = await Bun.file(
			path.join(repoRoot, "packages", "coding-agent", "src", "defaults", "skc", "skills", "voyage", "SKILL.md"),
		).text();

		expect(octo).toContain("current-session active SKC goal snapshot");
		expect(voyage).toContain("current-session SKC goal snapshot");
		for (const content of [octo, voyage]) {
			expect(content).toContain("Workers must not run `skc voyage checkpoint`");
			expect(content).toContain("checkpoint authority stays with the leader");
			expect(content).toContain("Voyage does not auto-launch Octo");
			expect(content).toContain("performs no hidden goal mutation");
		}
	});

	it("keeps bundled sonar skill on SKC-native workflow vocabulary", () => {
		const sonar = getDefaultSkcDefinitions().find(
			definition => definition.kind === "skill" && definition.name === "sonar",
		);
		expect(sonar).toBeDefined();
		const content = sonar?.content ?? "";

		for (const required of ["ask", ".skc/_session-{sessionid}/state", "pending approval"]) {
			expect(content).toContain(required);
		}
		expect(content).toContain("/skill:blueprint");
		expect(content).toContain("/skill:octo");
		expect(content).toContain("`skc blueprint` is a native CLI");
		expect(content).toContain("Direct `.skc/` file edits are forbidden unless an explicit force override is active");
		expect(content).toContain("do not edit `.skc/_session-{sessionid}/state` directly without force override");
		expect(content).toContain("skc sonar clear --force");
		expect(content).toContain("skc sonar read --json");
		expect(content).toContain("skc sonar write --input");
		expect(content).toContain("`--reset` only when deliberately replacing state");
		expect(content).not.toContain("skc state read");
		expect(content).not.toContain("skc state write");
		expect(content).not.toContain("skc state clear");
		expect(content).not.toContain("skc state sonar");
		expect(content).toContain("default `0.05`");
		expect(content).toContain("language.instruction");
		expect(content).toContain(
			"default to English unless `{{ARGUMENTS}}` makes another user/session language obvious",
		);
		expect(content).toContain('"language": "<existing language object from active state, if present>"');
		expect(content).toContain("progress reports, and spec prose");
		expect(content).toContain("translated/localized according to `language.instruction`");
		expect(content).toContain("must not print `Question:`/`Options:` blocks as assistant prose");
		expect(content).toContain("call `ask` with the same question/options");
		expect(content).not.toContain("default `0.2`");
		expect(content).not.toContain("20%");

		for (const forbidden of [
			"AskUserQuestion",
			"AskUserQuestionTool",
			"state_write",
			"state_read",
			"Skill(",
			"sayknow-cli:",
			"/sayknow-cli",
		]) {
			expect(content).not.toContain(forbidden);
		}
	});

	it("keeps bundled blueprint stage artifacts on CLI write path", () => {
		const blueprint = getDefaultSkcDefinitions().find(
			definition => definition.kind === "skill" && definition.name === "blueprint",
		);
		expect(blueprint).toBeDefined();
		const content = blueprint?.content ?? "";

		expect(content).toContain("skc blueprint --write --stage <type> --stage_n <N> --artifact");
		expect(content).toContain("--stage planner");
		expect(content).toContain("--stage architect");
		expect(content).toContain("--stage critic");
		expect(content).toContain("do not directly edit `.skc/_session-{sessionid}/plans`");
		expect(content).toContain("skc state clear --force --mode blueprint");
		expect(content).toContain('workflowGate: { stage: "blueprint", kind: "approval" }');
		expect(content).toContain("RPC/headless clients receive a `blueprint`/`approval` workflow gate");
		expect(content).toContain(
			"Direct `write`, `edit`, or `ast_edit` calls against `.skc/_session-{sessionid}/specs`, `.skc/_session-{sessionid}/plans`, `.skc/_session-{sessionid}/state`, or any other `.skc/` path are forbidden",
		);
	});

	it("installs bundled workflow skill definitions without overwriting local edits unless forced", async () => {
		const targetRoot = await makeTempRoot();
		const initial = await installDefaultSkcDefinitions({ targetRoot });
		const sonarSkillPath = path.join(targetRoot, "skills", "sonar", "SKILL.md");
		const installedSonar = await Bun.file(sonarSkillPath).text();

		expect(initial.written).toBe(9);
		expect(initial.total).toBe(9);
		expect(initial.skipped).toBe(0);
		expect(initial.files.filter(file => file.kind === "skill-fragment")).toHaveLength(5);

		const installedResearchFragment = await Bun.file(
			path.join(targetRoot, "skill-fragments", "sonar", "research.md"),
		).text();
		expect(installedResearchFragment).toContain("ranked candidate answers");
		await Bun.write(sonarSkillPath, "local edit");
		const skipped = await installDefaultSkcDefinitions({ targetRoot });
		expect(skipped.written).toBe(0);
		expect(skipped.skipped).toBe(9);
		expect(await Bun.file(sonarSkillPath).text()).toBe("local edit");

		const check = await installDefaultSkcDefinitions({ targetRoot, check: true });
		expect(check.different).toBe(1);
		expect(check.matching).toBe(8);

		const forced = await installDefaultSkcDefinitions({ targetRoot, force: true });
		expect(forced.written).toBe(9);
		expect(await Bun.file(sonarSkillPath).text()).toBe(installedSonar);
		expect(forced.files.some(file => file.kind === "skill-fragment" && file.parentSkillName === "sonar")).toBe(true);
	});

	it("refreshOnly does not materialize a renamed fragment from its pre-rename file", async () => {
		const targetRoot = await makeTempRoot();
		const legacy = Bun.file(path.join(targetRoot, "skill-fragments", "voyage", "ai-slop-cleaner.md"));
		const renamed = Bun.file(path.join(targetRoot, "skill-fragments", "voyage", "cleanup.md"));
		await Bun.write(legacy, "local cleanup override");
		const refresh = await installDefaultSkcDefinitions({ targetRoot, refreshOnly: true });
		expect(refresh.written).toBe(0);
		expect(refresh.files.find(file => file.path === renamed.name)?.status).toBe("missing");
		expect(await renamed.exists()).toBe(false);
		expect(await legacy.text()).toBe("local cleanup override");
	});

	it("refreshOnly rewrites stale local copies but never materializes missing ones", async () => {
		const targetRoot = await makeTempRoot();
		const sonarSkillPath = path.join(targetRoot, "skills", "sonar", "SKILL.md");

		// No files on disk yet: refreshOnly must not create any (opt-in preserved).
		const untouched = await installDefaultSkcDefinitions({ targetRoot, refreshOnly: true });
		expect(untouched.written).toBe(0);
		expect(untouched.missing).toBe(9);
		expect(await Bun.file(sonarSkillPath).exists()).toBe(false);

		// User opted in, then a local file went stale relative to the embedded default.
		const installed = await installDefaultSkcDefinitions({ targetRoot });
		const canonicalSonar = await Bun.file(sonarSkillPath).text();
		expect(installed.written).toBe(9);
		await Bun.write(sonarSkillPath, "stale content");

		const refreshed = await installDefaultSkcDefinitions({ targetRoot, refreshOnly: true });
		expect(refreshed.written).toBe(1);
		expect(refreshed.matching).toBe(8);
		expect(refreshed.missing).toBe(0);
		expect(await Bun.file(sonarSkillPath).text()).toBe(canonicalSonar);

		// Second refresh is a no-op once everything matches.
		const stable = await installDefaultSkcDefinitions({ targetRoot, refreshOnly: true });
		expect(stable.written).toBe(0);
		expect(stable.matching).toBe(9);
	});

	it("does not make installed fragments reachable as skill-relative internal URL assets", async () => {
		await withTempHome(async () => {
			const repoRoot = await makeTempRoot();
			await installDefaultSkcDefinitions({ targetRoot: path.join(repoRoot, ".skc") });

			const skills = await loadSkills({
				cwd: repoRoot,
				enabled: true,
				enableSkcProject: true,
				enableSkcUser: false,
			});
			const sonar = skills.skills.find(skill => skill.name === "sonar" && skill.source === "native:project");
			if (!sonar) throw new Error("missing installed sonar skill");

			setActiveSkills([sonar]);
			await expect(
				new SkillProtocolHandler().resolve(parseInternalUrl("skill://sonar/auto-research-greenfield.md")),
			).rejects.toThrow("File not found");
		});
	});

	it("does not make the voyage ai-slop-cleaner fragment reachable as a skill-relative internal URL asset", async () => {
		await withTempHome(async () => {
			const repoRoot = await makeTempRoot();
			await installDefaultSkcDefinitions({ targetRoot: path.join(repoRoot, ".skc") });

			const skills = await loadSkills({
				cwd: repoRoot,
				enabled: true,
				enableSkcProject: true,
				enableSkcUser: false,
			});
			const voyage = skills.skills.find(skill => skill.name === "voyage" && skill.source === "native:project");
			if (!voyage) throw new Error("missing installed voyage skill");

			setActiveSkills([voyage]);
			await expect(
				new SkillProtocolHandler().resolve(parseInternalUrl("skill://voyage/ai-slop-cleaner.md")),
			).rejects.toThrow("File not found");
			await expect(new SkillProtocolHandler().resolve(parseInternalUrl("skill://ai-slop-cleaner"))).rejects.toThrow(
				"Unknown skill: ai-slop-cleaner",
			);
		});
	});
	it("prints skill inspection guidance for setup defaults without changing JSON output", async () => {
		const externalRoot = await makeTempRoot();
		const home = await makeTempRoot();
		const env = {
			...process.env,
			HOME: home,
			SKC_NO_TITLE: "1",
			NO_COLOR: "1",
			FORCE_COLOR: undefined,
		};

		const installProc = Bun.spawn(
			[process.execPath, path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"), "setup", "defaults"],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env,
			},
		);
		const installStdout = await new Response(installProc.stdout).text();
		const installStderr = await new Response(installProc.stderr).text();
		expect(await installProc.exited).toBe(0);
		expect(installStderr).toBe("");
		expect(installStdout).toContain("skc skills list");
		expect(installStdout).toContain("skc skills read blueprint");

		const skippedProc = Bun.spawn(
			[process.execPath, path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"), "setup", "defaults"],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env,
			},
		);
		const skippedStdout = await new Response(skippedProc.stdout).text();
		const skippedStderr = await new Response(skippedProc.stderr).text();
		expect(await skippedProc.exited).toBe(0);
		expect(skippedStderr).toBe("");
		expect(skippedStdout).toContain("skc skills list");
		expect(skippedStdout).toContain("skc setup defaults --force");

		const jsonProc = Bun.spawn(
			[
				process.execPath,
				path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"),
				"setup",
				"defaults",
				"--json",
			],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env,
			},
		);
		const jsonStdout = await new Response(jsonProc.stdout).text();
		const jsonStderr = await new Response(jsonProc.stderr).text();
		expect(await jsonProc.exited).toBe(0);
		expect(jsonStderr).toBe("");
		expect(jsonStdout).not.toContain("skc skills list");
		expect(JSON.parse(jsonStdout) as { skipped: number }).toMatchObject({ skipped: 9 });
	});
});

describe("bundled skills CLI", () => {
	it("reads embedded workflow skills from outside the repository without .skc files", async () => {
		const externalRoot = await makeTempRoot();
		const proc = Bun.spawn(
			[
				process.execPath,
				path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"),
				"skills",
				"read",
				"voyage",
				"--json",
			],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: await makeTempRoot(),
					SKC_NO_TITLE: "1",
					NO_COLOR: "1",
					FORCE_COLOR: undefined,
				},
			},
		);
		const stdout = await new Response(proc.stdout).text();
		const stderr = await new Response(proc.stderr).text();
		const exitCode = await proc.exited;

		expect(exitCode).toBe(0);
		expect(stderr).toBe("");
		const parsed = JSON.parse(stdout) as { name: string; path: string; source: string; content: string };
		expect(parsed.name).toBe("voyage");
		expect(parsed.path).toBe("embedded:skc/skills/voyage/SKILL.md");
		expect(parsed.source).toBe("bundled:default");
		expect(parsed.content).toContain("# Voyage: Durable Goal Execution");
	});

	it("lists embedded default workflow skills plus bundled UI and security skills", async () => {
		const externalRoot = await makeTempRoot();
		const proc = Bun.spawn(
			[
				process.execPath,
				path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"),
				"skills",
				"list",
				"--json",
			],
			{
				cwd: externalRoot,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					...process.env,
					HOME: await makeTempRoot(),
					SKC_NO_TITLE: "1",
					NO_COLOR: "1",
					FORCE_COLOR: undefined,
				},
			},
		);
		const stdout = await new Response(proc.stdout).text();
		const stderr = await new Response(proc.stderr).text();
		const exitCode = await proc.exited;

		expect(exitCode).toBe(0);
		expect(stderr).toBe("");
		const parsed = JSON.parse(stdout) as { skills: Array<{ name: string; path: string }> };
		const expected = [
			"sonar",
			"blueprint",
			"octo",
			"voyage",
			...BUNDLED_SKC_UI_SKILL_NAMES,
			...BUNDLED_SKC_SECURITY_SKILL_NAMES,
			...BUNDLED_SKC_CRAFT_SKILL_NAMES,
		].sort();
		expect(parsed.skills.map(skill => skill.name).sort()).toEqual(expected);
		const workflows = parsed.skills.filter(skill => skill.path.startsWith("embedded:skc/skills/"));
		expect(workflows.map(skill => skill.name).sort()).toEqual(["blueprint", "octo", "sonar", "voyage"]);
		expect(parsed.skills.some(skill => skill.name === "emil-design-eng")).toBe(true);
		expect(
			parsed.skills
				.filter(skill => skill.name === "emil-design-eng")
				.every(skill => skill.path.startsWith("embedded:skc/ui-skills/")),
		).toBe(true);
		expect(parsed.skills.find(skill => skill.name === "security-review")?.path).toBe(
			"embedded:skc/security-skills/security-review/SKILL.md",
		);
		expect(parsed.skills.find(skill => skill.name === "text-debt")?.path).toBe(
			"embedded:skc/craft-skills/text-debt/SKILL.md",
		);
		expect(parsed.skills.some(skill => skill.name === "auto-research-greenfield")).toBe(false);
		expect(parsed.skills.some(skill => skill.name === "auto-answer-uncertain")).toBe(false);
		expect(parsed.skills.some(skill => skill.name === "ai-slop-cleaner")).toBe(false);
	});

	it("does not expose embedded fragments through skills read", async () => {
		for (const fragmentName of ["auto-research-greenfield", "auto-answer-uncertain", "ai-slop-cleaner"]) {
			const externalRoot = await makeTempRoot();
			const proc = Bun.spawn(
				[
					process.execPath,
					path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts"),
					"skills",
					"read",
					fragmentName,
					"--json",
				],
				{
					cwd: externalRoot,
					stdout: "pipe",
					stderr: "pipe",
					env: {
						...process.env,
						HOME: await makeTempRoot(),
						SKC_NO_TITLE: "1",
						NO_COLOR: "1",
						FORCE_COLOR: undefined,
					},
				},
			);
			const stdout = await new Response(proc.stdout).text();
			const stderr = await new Response(proc.stderr).text();
			const exitCode = await proc.exited;

			expect(exitCode).not.toBe(0);
			expect(stdout).toBe("");
			expect(stderr).toContain("unknown embedded skill");
		}
	});
});
