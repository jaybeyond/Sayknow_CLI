import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	classifyWorkflowIdContent,
	classifyWorkflowIdLine,
	evaluateWorkflowIdGate,
	hasStrictViolation,
	RETIRED_WORKFLOW_IDS,
	type RenameMapEntry,
	scanWorkflowIdResidue,
	type WorkflowIdBucket,
	type WorkflowIdHit,
} from "./rebrand-inventory";

// Retired IDs are never spelled literally outside scripts/rebrand-inventory.ts.
const DI = RETIRED_WORKFLOW_IDS.sonar;
const RP = RETIRED_WORKFLOW_IDS.blueprint;
const UG = RETIRED_WORKFLOW_IDS.voyage;
const TM = RETIRED_WORKFLOW_IDS.octo;
const cap = (value: string) => value[0]!.toUpperCase() + value.slice(1);
const DI_CAMEL = DI.replace(/-(\w)/, (_, c: string) => c.toUpperCase());
const DI_SNAKE = DI.replace("-", "_");
const DI_SPACED_TITLE = DI.split("-").map(cap).join(" ");

const NON_OCTO_FILE = "packages/coding-agent/src/tools/example.ts";

function buckets(filePath: string, line: string, renameMap?: RenameMapEntry[]): WorkflowIdBucket[] {
	return classifyWorkflowIdLine(filePath, line, 1, { renameMap }).map(hit => hit.bucket);
}

function hitsFor(filePath: string, content: string): WorkflowIdHit[] {
	return classifyWorkflowIdContent(filePath, content);
}

describe("workflow-ID residue classifier", () => {
	it.each([
		[`skc ${RP} --write --stage planner`, "blueprint", "id"],
		[`const ${DI_CAMEL} = 1;`, "sonar", "id"],
		[`${DI_SNAKE.toUpperCase()}_X`, "sonar", "id"],
		[`${DI_SNAKE}_metadata`, "sonar", "id"],
		[`build${cap(RP)}HudSummary()`, "blueprint", "id"],
		[`${UG.toUpperCase()}_GOAL_ID`, "voyage", "id"],
		[`executionMode: "${UG}-red-${TM}"`, "voyage", "id"],
		[`${DI_SPACED_TITLE} threshold: 0.2`, "sonar", "spaced-form"],
	])("flags %p as %s/%s", (line, family, bucket) => {
		const hits = classifyWorkflowIdLine(NON_OCTO_FILE, line, 1);
		expect(hits.map(hit => `${hit.family}/${hit.bucket}`)).toContain(`${family}/${bucket}`);
	});

	it.each([
		[`skill: "${TM}"`, "team-workflow-id"],
		[`run /skill:${TM} now`, "team-workflow-id"],
		[`skc ${TM} 2:executor "x"`, "team-workflow-id"],
		[`skc_delegate_${TM}`, "team-workflow-id"],
		[`use $${TM} for parallel lanes`, "team-workflow-id"],
		[`skc state write x --mode ${TM}`, "team-workflow-id"],
		[`skc state blueprint handoff --to ${TM}`, "team-workflow-id"],
		[`skc state ${TM} read --json`, "team-workflow-id"],
		[`prompts/agents/executor/${TM} lane`, "team-workflow-id"],
		[`skc --${TM}-size 2`, "team-workflow-id"],
		[`import "./skc-runtime/${TM}-runtime";`, "team-workflow-id"],
		[`SKC_${TM.toUpperCase()}_STATE_ROOT`, "octo-noun"],
		[`{ ${TM}_name: name }`, "octo-noun"],
		[`code: "invalid_${TM}_worker_count"`, "octo-noun"],
		[`render${cap(TM)}StatusMarkdown(snapshot)`, "octo-noun"],
		[`await listSkc${cap(TM)}s(cwd)`, "octo-noun"],
		[`execute(executeSkc${cap(TM)}ApiOperation)`, "octo-noun"],
		[`/\\bSKC_${TM.toUpperCase()}_CONTINUATION_PROMPT/`, "octo-noun"],
		[`code: "${TM}_config_not_found"`, "octo-noun"],
		[`source: "skc-${TM}"`, "octo-noun"],
		[`description: "active-${TM}-task-mutation"`, "octo-noun"],
		[`.skc/state/${TM}/config.json`, "octo-noun"],
		[`reports/${TM}-commit-hygiene/x.ledger.json`, "octo-noun"],
	])("classifies %p as %s", (line, bucket) => {
		expect(buckets(NON_OCTO_FILE, line)).toContain(bucket as WorkflowIdBucket);
	});

	it("treats a bare English word inside the Octo-owned scope as an Octo noun", () => {
		expect(buckets("packages/coding-agent/src/skc-runtime/octo-runtime.ts", `start the ${TM} now`)).toEqual(["octo-noun"]);
		expect(buckets("packages/coding-agent/src/defaults/skc/skills/octo/SKILL.md", `Each ${TM}mate reports.`)).toEqual([
			"octo-noun",
		]);
	});

	it("resolves the Octo-owned scope through the rename map for pre-rename paths", () => {
		const oldPath = `packages/coding-agent/src/skc-runtime/${TM}-runtime.ts`;
		const renameMap: RenameMapEntry[] = [
			{ from: oldPath, to: "packages/coding-agent/src/skc-runtime/octo-runtime.ts", story: "G2" },
		];
		expect(buckets(oldPath, `start the ${TM} now`)).toEqual(["review"]);
		expect(buckets(oldPath, `start the ${TM} now`, renameMap)).toEqual(["octo-noun"]);
	});

	it("classifies post-rename paths identically with and without the rename map", () => {
		const renameMap: RenameMapEntry[] = [
			{
				from: `packages/coding-agent/src/skc-runtime/${TM}-runtime.ts`,
				to: "packages/coding-agent/src/skc-runtime/octo-runtime.ts",
				story: "G2",
			},
			{ from: `packages/coding-agent/src/commands/${TM}.ts`, to: "packages/coding-agent/src/commands/octo.ts", story: "G2" },
		];
		const cases: Array<[string, string]> = [
			["packages/coding-agent/src/skc-runtime/octo-runtime.ts", `the ${TM} lead`],
			["packages/coding-agent/src/commands/octo.ts", `input.${TM}_name`],
		];
		for (const [filePath, line] of cases) {
			const strip = (hits: WorkflowIdHit[]) =>
				hits.map(({ family, form, bucket, allowlist }) => ({ family, form, bucket, allowlist }));
			const withMap = strip(classifyWorkflowIdLine(filePath, line, 1, { renameMap }));
			expect(withMap.map(hit => hit.bucket)).toEqual(["octo-noun"]);
			expect(withMap).toEqual(strip(classifyWorkflowIdLine(filePath, line, 1)));
		}
	});

	it.each([
		`the red-${TM} lane`,
		`red${TM}`,
		`RED_${TM.toUpperCase()}`,
		`red${cap(TM)}`,
		`voyage-red-${TM}`,
		`voyageRed${cap(TM)}`,
		`${TM}_reviewers: ["a"]`,
		`organizationId: "org"; const ${TM}Id = slack.${TM}_id;`,
		"computeAmbiguityFloor(steam)",
		`${TM}work matters`,
	])("ignores %p", line => {
		expect(classifyWorkflowIdLine(NON_OCTO_FILE, line, 1)).toEqual([]);
	});

	it("does not let the red-team mask swallow words that merely end in red", () => {
		const octoFile = "packages/coding-agent/src/skc-runtime/octo-runtime.ts";
		expect(buckets(octoFile, `read the stored ${TM} config`)).toEqual(["octo-noun"]);
		expect(buckets(NON_OCTO_FILE, `const filtered${cap(TM)}Workers = [];`)).toEqual(["octo-noun"]);
		expect(buckets(NON_OCTO_FILE, `the Red ${cap(TM)} lane`)).toEqual([]);
	});

	it("flags the workflow-ID literal in bundled NOTICE files", () => {
		for (const dir of ["ui-skills", "security-skills", "craft-skills"]) {
			const notice = `packages/coding-agent/src/defaults/skc/${dir}/NOTICE.md`;
			expect(buckets(notice, `remain \`${UG}\`, and \`${TM}\`.`)).toEqual(["id", "team-workflow-id"]);
		}
	});

	it("treats the Octo section of docs/environment-variables.md as Octo-owned", () => {
		const content = [
			"## Tmux",
			`a ${TM} of people`,
			`### ${cap(TM)} tmux backend`,
			`Remove the generated ${TM} directory`,
			"### Other",
			`a ${TM} of people`,
		].join("\n");
		const hits = hitsFor("docs/environment-variables.md", content);
		expect(hits.map(hit => [hit.line, hit.bucket])).toEqual([
			[2, "review"],
			[3, "octo-noun"],
			[4, "octo-noun"],
			[6, "review"],
		]);
	});

	it("sends generic English outside the Octo scope to review, which the gate does not fail", () => {
		const hits = classifyWorkflowIdLine("docs/guide.md", `a ${TM} of reviewers`, 1);
		expect(hits.map(hit => hit.bucket)).toEqual(["review"]);
		expect(evaluateWorkflowIdGate(hits).ok).toBe(true);
	});

	it.each([
		["packages/coding-agent/src/defaults/skc/ui-skills/antislop/SKILL.md", "images representing people/" + TM],
		["packages/ai/test/auth-storage-anthropic-organizations.test.ts", `await login(${TM.toUpperCase()}, "${TM}");`],
		["packages/ai/test/issue-1934-bedrock-auth.test.ts", `run("profile", { AWS_PROFILE: "${TM}" })`],
		["packages/coding-agent/test/sdk-chat-daemon-worker.test.ts", `{ workspaceId: "${TM}", channelId: "C1" }`],
	])("sends third-party %s wording to review", (filePath, line) => {
		const found = buckets(filePath, line);
		expect(found.length).toBeGreaterThan(0);
		expect(new Set(found)).toEqual(new Set(["review"]));
	});

	it("treats a path segment after an SKC workflow directory as the workflow ID", () => {
		expect(buckets(NON_OCTO_FILE, `see skills/${TM}/SKILL.md`)).toEqual(["team-workflow-id"]);
		expect(buckets("docs/guide.md", `no automatic ${UG}/${TM} handoff`)).toEqual(["id", "team-workflow-id"]);
	});

	it("keeps unrelated identifiers that only contain the word out of the Octo bucket", () => {
		expect(buckets("packages/ai/test/auth.test.ts", `const ${TM}Entry = find(); const ${TM}Report = {};`)).toEqual([
			"review",
			"review",
		]);
	});
});

describe("workflow-ID allowlist", () => {
	const changelog = (subsection: string) =>
		[
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			subsection,
			"",
			`- removed skc ${RP}`,
			"",
			"## [0.7.28] - 2026-11-27",
			"",
			`- released skc ${RP} fix`,
		].join("\n");

	it("allowlists released sections in every package changelog", () => {
		const hits = hitsFor("packages/tui/CHANGELOG.md", changelog("### Changed"));
		expect(hits.find(hit => hit.line === 11)?.allowlist).toBe("changelog-released");
	});

	it("allowlists the [Unreleased] Breaking Changes subsection only in the four entry changelogs", () => {
		for (const pkg of ["coding-agent", "ai", "bridge-client", "telegram-remote"]) {
			const hit = hitsFor(`packages/${pkg}/CHANGELOG.md`, changelog("### Breaking Changes")).find(h => h.line === 7);
			expect(hit?.allowlist).toBe("changelog-unreleased-breaking");
		}
		expect(hitsFor("packages/tui/CHANGELOG.md", changelog("### Breaking Changes")).find(h => h.line === 7)?.allowlist).toBe(
			undefined,
		);
	});

	it("flags old names in any other [Unreleased] subsection", () => {
		const hit = hitsFor("packages/coding-agent/CHANGELOG.md", changelog("### Changed")).find(h => h.line === 7);
		expect(hit?.allowlist).toBeUndefined();
	});

	it("closes the Breaking Changes region at the next subsection heading", () => {
		const content = [
			"## [Unreleased]",
			"### Breaking Changes",
			`- removed skc ${RP}`,
			"### Fixed",
			`- fixed skc ${RP}`,
		].join("\n");
		const hits = hitsFor("packages/coding-agent/CHANGELOG.md", content);
		expect(hits.map(hit => [hit.line, hit.allowlist])).toEqual([
			[3, "changelog-unreleased-breaking"],
			[5, undefined],
		]);
	});

	it.each([
		"docs/environment-variables.md",
		"packages/coding-agent/src/defaults/skc/ui-skills/NOTICE.md",
		"docs/prompt-architect-reports/x.md",
		"artifacts/x.json",
		"docs/REBRANDING_PLAN_260525.md",
		"docs/cpu-hotspot-map.json",
		"docs/analysis/typed-decisions-2026-09-20.html",
		"scripts/other.ts",
		"scripts/rebrand-inventory-workflow-ids.test.ts",
		"packages/coding-agent/test/fixtures/retired-workflow-ids.ts",
	])("does not allowlist %s", filePath => {
		expect(hitsFor(filePath, `skc ${RP}`)[0]?.allowlist).toBeUndefined();
	});

	it("allowlists the residue-gate definition file", () => {
		expect(hitsFor("scripts/rebrand-inventory.ts", `skc ${RP}`)[0]?.allowlist).toBe("residue-gate-definition");
	});
});

describe("workflow-ID gate and scan", () => {
	const tempDirs: string[] = [];
	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
	});

	it.each([
		[`skc ${RP}`],
		[`skill: "${TM}"`],
		[`{ ${TM}_name }`],
		[`${DI_SPACED_TITLE} threshold`],
	])("fails on %p", line => {
		expect(evaluateWorkflowIdGate(classifyWorkflowIdLine(NON_OCTO_FILE, line, 1)).ok).toBe(false);
	});

	it.each([
		[`- \`${TM} fix the null check in src/a.ts\``],
		[`- \`force: ${TM} refactor the auth module\``],
		[`| Escape | \`! ${TM} do it\` |`],
	])("classifies a code span that opens with the retired keyword as team-workflow-id: %p", line => {
		const file = "packages/coding-agent/src/defaults/skc/skills/blueprint/SKILL.md";
		expect(buckets(file, line)).toEqual(["team-workflow-id"]);
	});

	it.each([[`the \`${TM}-a\` profile`], [`a ${TM} of reviewers`]])("keeps non-keyword %p in review", line => {
		expect(buckets(NON_OCTO_FILE, line)).toEqual(["review"]);
	});

	it("fails --strict on workflow-ID residue even when the inventory is otherwise clean", () => {
		const clean = {
			missingBins: [],
			missingBundledRoleAgents: [],
			missingBundledWorkflowSkills: [],
			nonSayknowPackages: [],
			rootMetadataViolations: [],
			unexpectedBundledRoleAgents: [],
			unexpectedBundledWorkflowSkills: [],
			unexpectedDefinitions: [],
			unexpectedLegacyHitCount: 0,
		};
		expect(hasStrictViolation(clean, { ok: true })).toBe(false);
		expect(hasStrictViolation(clean, { ok: false })).toBe(true);
		expect(hasStrictViolation({ ...clean, unexpectedLegacyHitCount: 1 }, { ok: true })).toBe(true);
	});

	it("passes on allowlisted hits", () => {
		expect(evaluateWorkflowIdGate(hitsFor("scripts/rebrand-inventory.ts", `skc ${RP}`)).ok).toBe(true);
	});

	it("scans tracked and untracked files and skips git-ignored ones", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-workflow-id-scan-"));
		tempDirs.push(root);
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: root });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		git("init", "-q");
		await Bun.write(path.join(root, ".gitignore"), "ignored.md\n");
		await Bun.write(path.join(root, "tracked.md"), `skc ${UG} status\n`);
		await Bun.write(path.join(root, "untracked.md"), `skc ${RP} --write\n`);
		await Bun.write(path.join(root, "ignored.md"), `skc ${DI} write\n`);
		git("add", ".gitignore", "tracked.md");
		const paths = scanWorkflowIdResidue(root).map(hit => hit.path);
		expect(paths).toContain("tracked.md");
		expect(paths).toContain("untracked.md");
		expect(paths).not.toContain("ignored.md");
	});

	it("reports the workflow-ID residue without any opt-in flag", () => {
		const result = Bun.spawnSync(["bun", "scripts/rebrand-inventory.ts", "--json"], { cwd: path.join(import.meta.dir, "..") });
		expect(result.exitCode).toBe(0);
		const report = JSON.parse(result.stdout.toString()) as { workflowIdResidue?: { counts: Record<string, number> } };
		expect(report.workflowIdResidue?.counts).toBeDefined();
	}, 60_000);
});
