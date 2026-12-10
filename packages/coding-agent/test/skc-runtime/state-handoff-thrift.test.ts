import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import type { Skill } from "@sayknow-cli/coding-agent/extensibility/skills";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@sayknow-cli/coding-agent/session/messages";
import { runNativeBlueprintCommand } from "@sayknow-cli/coding-agent/skc-runtime/blueprint-runtime";
import { modeStatePath, sessionVoyageDir } from "@sayknow-cli/coding-agent/skc-runtime/session-layout";
import { appendOrMergeSonarRound } from "@sayknow-cli/coding-agent/skc-runtime/sonar-recorder";
import { runNativeSonarCommand } from "@sayknow-cli/coding-agent/skc-runtime/sonar-runtime";
import { runNativeStateCommand } from "@sayknow-cli/coding-agent/skc-runtime/state-runtime";
import {
	createVoyagePlan as createVoyagePlanForLegacyFixture,
	runNativeVoyageCommand,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-runtime";
import type { ToolSession } from "@sayknow-cli/coding-agent/tools";
import { SkillTool } from "@sayknow-cli/coding-agent/tools/skill";

const TEST_SESSION_ID = "test-session";
const INITIAL_SESSION_ID = process.env.SKC_SESSION_ID;

function restoreSessionId(sessionId: string | undefined): void {
	if (sessionId === undefined) delete process.env.SKC_SESSION_ID;
	else process.env.SKC_SESSION_ID = sessionId;
}

function parseRequiredJson(text: string | undefined, source: string): Record<string, unknown> {
	if (typeof text !== "string" || text.trim().length === 0) {
		throw new Error(`${source} must contain non-empty JSON output`);
	}
	const parsed: unknown = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${source} must contain a JSON object`);
	}
	return parsed as Record<string, unknown>;
}

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..", "..");
const roots: string[] = [];

async function tempDir(prefix = "skc-handoff-thrift-"): Promise<string> {
	// Canonical path: the runtime binds the real worktree root, and macOS tmpdir is a
	// /var -> /private/var symlink.
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	roots.push(dir);
	return dir;
}
/**
 * The compact handoff golden intentionally consumes the legacy aggregate plan
 * format rather than creating a new plan without a verification scope.
 */
async function createVoyagePlan(input: Parameters<typeof createVoyagePlanForLegacyFixture>[0]) {
	const sessionId = input.sessionId?.trim() || process.env.SKC_SESSION_ID || "default";
	const plan = await createVoyagePlanForLegacyFixture({ ...input, sessionId, skcGoalMode: "per-story" });
	plan.skcGoalMode = input.skcGoalMode ?? "aggregate";
	await fs.writeFile(
		path.join(sessionVoyageDir(input.cwd, sessionId), "goals.json"),
		`${JSON.stringify(plan, null, 2)}\n`,
	);
	return plan;
}

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
	restoreSessionId(INITIAL_SESSION_ID);
});

const escapedTempRoot = os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const activeTempArtifact = new RegExp(`${escapedTempRoot}/(?:skill-tool|skc)-[^\\n"]+`, "g");

function scrub(text: string): string {
	return text
		.replaceAll(/\/private\/var\/[^\n"]+/g, "/tmp/SCRUBBED")
		.replaceAll(activeTempArtifact, "/tmp/SCRUBBED")
		.replaceAll(/\/var\/folders\/[^\n"]+/g, "/tmp/SCRUBBED")
		.replaceAll(/[0-9a-f]{64}/g, "<sha256>")
		.replaceAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<iso>");
}

function assertKeys(value: Record<string, unknown>, keys: readonly string[]): void {
	for (const key of keys) expect(value, `missing ${key}`).toHaveProperty(key);
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, JSON.stringify(value, null, 2));
}

function passingQualityGate(): string {
	return JSON.stringify({
		architectReview: {
			architectureStatus: "CLEAR",
			productStatus: "CLEAR",
			codeStatus: "CLEAR",
			recommendation: "APPROVE",
			evidence: "reviewed",
			commands: ["architect-review"],
			blockers: [],
		},
		executorQa: {
			status: "passed",
			e2eStatus: "passed",
			redTeamStatus: "passed",
			evidence: "qa passed",
			e2eCommands: ["bun test:e2e"],
			redTeamCommands: ["bun test:red-team"],
			blockers: [],
		},
		iteration: {
			status: "passed",
			evidence: "complete",
			fullRerun: true,
			rerunCommands: ["bun test:e2e"],
			blockers: [],
		},
	});
}

async function makeSkill(name: string, content: string): Promise<Skill> {
	const dir = await tempDir(`skill-tool-${name}-`);
	const filePath = path.join(dir, "SKILL.md");
	await fs.writeFile(filePath, content);
	return { name, description: `${name} skill`, filePath, baseDir: dir, source: "test", content };
}

describe("CONSUMER/KEY-FIELD MATRIX for compact handoff payloads", () => {
	it("goldens and asserts every preserved consumer key field", async () => {
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		const root = await tempDir();

		const blueprintReceipt = await runNativeBlueprintCommand(
			["--write", "--stage", "final", "--stage_n", "2", "--artifact", "# Final", "--run-id", "run-b", "--json"],
			root,
		);
		expect(blueprintReceipt.status).toBe(0);
		const blueprintReceiptPayload = parseRequiredJson(blueprintReceipt.stdout, "blueprint receipt stdout");
		const blueprintReceiptBinding = blueprintReceiptPayload.repository_binding;
		expect(blueprintReceiptBinding).toEqual({
			schema: "skc.repository_binding.v1",
			worktreeRoot: root,
			commonDir: null,
			displayPath: root,
		});
		assertKeys(blueprintReceiptPayload, [
			"run_id",
			"path",
			"stage",
			"stage_n",
			"sha256",
			"repository_binding",
			"created_at",
			"pending_approval_path",
		]);
		expect(scrub(blueprintReceipt.stdout ?? "")).toMatchInlineSnapshot(`
			"{
			  "run_id": "run-b",
			  "path": "/tmp/SCRUBBED",
			  "stage": "final",
			  "stage_n": 2,
			  "sha256": "<sha256>",
			  "repository_binding": {
			    "schema": "skc.repository_binding.v1",
			    "worktreeRoot": "/tmp/SCRUBBED",
			    "commonDir": null,
			    "displayPath": "/tmp/SCRUBBED"
			  },
			  "created_at": "<iso>",
			  "pending_approval_path": "/tmp/SCRUBBED"
			}
			"
			`);
		const deduplicatedBlueprintReceipt = await runNativeBlueprintCommand(
			["--write", "--stage", "final", "--stage_n", "2", "--artifact", "# Final", "--run-id", "run-b", "--json"],
			root,
		);
		expect(deduplicatedBlueprintReceipt.status).toBe(0);
		const deduplicatedPayload = parseRequiredJson(
			deduplicatedBlueprintReceipt.stdout,
			"deduplicated blueprint receipt stdout",
		);
		expect(deduplicatedPayload.deduplicated).toBe(true);
		expect(deduplicatedPayload.repository_binding).toEqual(blueprintReceiptBinding);
		assertKeys(deduplicatedPayload, [
			"run_id",
			"path",
			"stage",
			"stage_n",
			"sha256",
			"repository_binding",
			"created_at",
			"pending_approval_path",
		]);

		const blueprintSeed = await runNativeBlueprintCommand(["--json", "scope the work"], root);
		expect(blueprintSeed.status).toBe(0);
		const blueprintSeedPayload = parseRequiredJson(blueprintSeed.stdout, "blueprint seed stdout");
		expect(blueprintSeedPayload.repository_binding).toEqual(blueprintReceiptBinding);
		expect(scrub(blueprintSeed.stdout ?? "")).toMatchInlineSnapshot(`
			"{"ok":true,"skill":"blueprint","mode":"short","state_path":"/tmp/SCRUBBED","run_id":"run-b","handoff":"/skill:blueprint","repository_binding":{"schema":"skc.repository_binding.v1","worktreeRoot":"/tmp/SCRUBBED","commonDir":null,"displayPath":"/tmp/SCRUBBED"}}
			"
			`);

		const deepSeed = await runNativeSonarCommand(
			["--standard", "--threshold", "0.05", "--threshold-source", "flag:explicit", "--json", "clarify this idea"],
			root,
		);
		expect(deepSeed.status).toBe(0);
		const deepSeedPayload = parseRequiredJson(deepSeed.stdout, "sonar seed stdout");
		assertKeys(deepSeedPayload, ["state_path", "handoff"]);
		expect(deepSeedPayload.handoff).toBe("/skill:sonar");
		expect(scrub(deepSeed.stdout ?? "")).toMatchInlineSnapshot(`
			"{"skill":"sonar","resolution":"standard","threshold":0.05,"threshold_source":"flag:explicit","idea":"clarify this idea","state_path":"/tmp/SCRUBBED","handoff":"/skill:sonar"}
			"
			`);
		const blockedDeepWrite = await runNativeSonarCommand(
			["--write", "--stage", "final", "--slug", "matrix", "--spec", "# Spec", "--deliberate", "--json"],
			root,
		);
		expect(blockedDeepWrite.status).toBe(2);
		expect(blockedDeepWrite.stderr).toContain("missing Round 0 intent contract");
		await appendOrMergeSonarRound(
			root,
			modeStatePath(root, TEST_SESSION_ID, "sonar"),
			{
				round: 0,
				questionId: "intent-confirmation",
				questionText: "Confirm locked intent",
				component: "review-topology",
				dimension: "topology",
				selectedOptions: ["Confirm"],
				intent_contract: {
					items: [{ id: "artifact:matrix", category: "artifact", statement: "Preserve the handoff matrix" }],
					confirmation_options: ["Confirm"],
				},
			},
			{ sessionId: TEST_SESSION_ID },
		);

		const deepWrite = await runNativeSonarCommand(
			[
				"--write",
				"--stage",
				"final",
				"--slug",
				"matrix",
				"--spec",
				"# Spec\n\nartifact:matrix",
				"--deliberate",
				"--json",
			],
			root,
		);
		expect(deepWrite.status).toBe(0);
		const deepWritePayload = parseRequiredJson(deepWrite.stdout, "sonar write stdout");
		assertKeys(deepWritePayload, ["path", "sha256", "spec_path", "sha", "state_path", "handoff"]);
		expect(deepWritePayload.spec_path).toBe(deepWritePayload.path);
		expect(deepWritePayload.sha).toBe(deepWritePayload.sha256);
		expect(deepWritePayload.spec_path).toBeTruthy();
		expect(deepWritePayload.sha).toBeTruthy();
		const handoff = deepWritePayload.handoff as Record<string, unknown>;
		assertKeys(handoff, ["to", "run_id", "state_path"]);
		expect(scrub(deepWrite.stdout ?? "")).toMatchInlineSnapshot(`
			"{"skill":"sonar","stage":"final","slug":"matrix","path":"/tmp/SCRUBBED","sha256":"<sha256>","spec_path":"/tmp/SCRUBBED","sha":"<sha256>","created_at":"<iso>","state_path":"/tmp/SCRUBBED","handoff":{"to":"blueprint","mode":"deliberate","state_path":"/tmp/SCRUBBED","run_id":"run-b"}}
			"
			`);

		await writeJson(modeStatePath(root, TEST_SESSION_ID, "sonar"), {
			skill: "sonar",
			version: 1,
			active: true,
			current_phase: "interviewing",
			owner_generation: "sonar-generation",
		});
		const stateHandoff = await runNativeStateCommand(
			["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
			root,
		);
		expect(stateHandoff.status).toBe(0);
		const statePayload = parseRequiredJson(stateHandoff.stdout, "state handoff stdout");
		assertKeys(statePayload, ["ok", "from", "to", "handoff_at", "phases", "receipts", "paths"]);
		expect(statePayload.state).toBeUndefined();
		const preservedCaller = parseRequiredJson(
			await fs.readFile(modeStatePath(root, TEST_SESSION_ID, "sonar"), "utf-8"),
			"sonar mode state",
		);
		const successor = parseRequiredJson(
			await fs.readFile(modeStatePath(root, TEST_SESSION_ID, "blueprint"), "utf-8"),
			"blueprint mode state",
		);
		expect(preservedCaller.owner_generation).toBe("sonar-generation");
		expect(successor.owner_generation).toBeUndefined();
		expect(scrub(stateHandoff.stdout ?? "")).toMatchInlineSnapshot(`
			"{"ok":true,"from":"sonar","to":"blueprint","handoff_at":"<iso>","phases":{"from":"handoff","to":"planner"},"receipts":{"from":{"mutation_id":"sonar:handoff:blueprint:<iso>","status":"fresh","content_sha256":{"algorithm":"sha256","value":"<sha256>","covered_path":"/tmp/SCRUBBED","computed_at":"<iso>"}},"to":{"mutation_id":"sonar:handoff:blueprint:<iso>","status":"fresh","content_sha256":{"algorithm":"sha256","value":"<sha256>","covered_path":"/tmp/SCRUBBED","computed_at":"<iso>"}}},"paths":{"from":"/tmp/SCRUBBED","to":"/tmp/SCRUBBED","active_state":"/tmp/SCRUBBED"}}
			"
			`);

		await createVoyagePlan({ cwd: root, brief: "Ship the compact output" });
		const voyageHandoff = await runNativeVoyageCommand(["complete-goals"], root);
		expect(voyageHandoff.status).toBe(0);
		expect(voyageHandoff.stdout).toContain("objective=");
		expect(voyageHandoff.stdout).toContain("next-action=execute-goal");
		expect(scrub(voyageHandoff.stdout ?? "")).toMatchInlineSnapshot(`
			"voyage next-action=execute-goal goal-id=G001
			objective=Ship the compact output
			skc-objective=Complete the durable voyage plan in .skc/voyage/goals.json, including later accepted/appended stories, under the original brief constraints; use .skc/voyage/ledger.jsonl as the audit trail.
			checkpoint requires=review:CLEAR+APPROVE,verify:passed
			"
			`);
		const checkpoint = await runNativeVoyageCommand(
			[
				"checkpoint",
				"--goal-id",
				"G001",
				"--status",
				"blocked",
				"--evidence",
				"waiting",
				"--quality-gate-json",
				passingQualityGate(),
			],
			root,
		);
		expect(checkpoint.status).toBe(0);
		expect(checkpoint.stdout).toContain("Checkpointed G001 as blocked");
		expect(checkpoint.stdout).toContain(
			"Blocked Voyage work must be resolved with explicit blocker work or steering before final completion.",
		);
		expect(checkpoint.stdout).toMatchInlineSnapshot(`
		  "Checkpointed G001 as blocked.
		  Blocked Voyage work must be resolved with explicit blocker work or steering before final completion.
		  "
		`);

		const skill = await makeSkill("blueprint", "---\nname: blueprint\n---\n# Blueprint\nBody");
		const captured: Array<{ message: { customType: string; content: unknown }; options?: unknown }> = [];
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			skills: [skill],
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			sendCustomMessage: async (message, options) => {
				captured.push({ message, options });
			},
		};
		const tool = SkillTool.createIf(session)!;
		const skillResult = await tool.execute("call", { name: "blueprint", args: "review" });
		const skillText = skillResult.content[0]?.type === "text" ? skillResult.content[0].text : undefined;
		const skillPayload = parseRequiredJson(skillText, "skill tool stdout");
		assertKeys(skillPayload, ["callee", "path", "args", "lineCount"]);
		expect(captured[0]?.message.customType).toBe(SKILL_PROMPT_MESSAGE_TYPE);
		expect(captured[0]?.message.content).toContain("# Blueprint");
		expect(scrub(skillResult.content[0]?.type === "text" ? skillResult.content[0].text : "")).toMatchInlineSnapshot(
			`"{"callee":"blueprint","path":"/tmp/SCRUBBED","args":"review","lineCount":2}"`,
		);
	});

	it("documents the blueprint receipt-only guideline for role agents", async () => {
		const skillDoc = await fs.readFile(
			path.join(repoRoot, "packages/coding-agent/src/defaults/skc/skills/blueprint/SKILL.md"),
			"utf-8",
		);
		expect(skillDoc).toContain("RECEIPT-ONLY guideline");
		expect(skillDoc).toContain("planner");
		expect(skillDoc).toContain("architect");
		expect(skillDoc).toContain("critic");
		expect(skillDoc).toContain("skc blueprint --write");
		expect(skillDoc).toContain("run_id");
		expect(skillDoc).toContain("path");
		expect(skillDoc).toContain("sha256");
		expect(skillDoc).toContain("verdict/status");
	});
});
