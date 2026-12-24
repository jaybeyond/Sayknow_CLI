import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@sayknow-cli/agent-core";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { writeVoyageCompletionAdmission } from "@sayknow-cli/coding-agent/skc-runtime/voyage-completion-admission";
import { isVoyageAskBlocked } from "@sayknow-cli/coding-agent/skc-runtime/voyage-guard";
import {
	computeVoyagePlanGeneration,
	createVoyagePlan as createVoyagePlanForNewRun,
	getVoyagePaths,
	getVoyageStatus,
	hashStructuredValue,
	readVoyagePlan,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-runtime";
import type { ToolSession } from "@sayknow-cli/coding-agent/tools";
import { AskTool } from "@sayknow-cli/coding-agent/tools/ask";
import { ToolError } from "@sayknow-cli/coding-agent/tools/tool-errors";
import { guardToolForVoyageAsk } from "@sayknow-cli/coding-agent/tools/voyage-ask-guard";

const TEST_SESSION_ID = "voyage-ask-guard-test-session";
const ORIGINAL_SKC_SESSION_ID = process.env.SKC_SESSION_ID;
const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".tmp-voyage-ask-guard-"));
	await git(dir, ["init", "--initial-branch=main"]);
	await fs.writeFile(path.join(dir, "fixture.txt"), "fixture\n");
	await git(dir, ["add", "fixture.txt"]);
	await git(dir, ["-c", "user.name=Voyage Test", "-c", "user.email=voyage@example.test", "commit", "-m", "fixture"]);
	tempRoots.push(dir);
	return dir;
}

async function git(cwd: string, args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, status] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (status !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
	return stdout.trim();
}

async function createVoyagePlan(input: Parameters<typeof createVoyagePlanForNewRun>[0]) {
	const oid = await git(input.cwd, ["rev-parse", "HEAD"]);
	const objectFormat = await git(input.cwd, ["rev-parse", "--show-object-format"]);
	return await createVoyagePlanForNewRun({
		...input,
		verificationScopeJson: JSON.stringify({
			schemaVersion: 1,
			objectFormat,
			integrationBase: { ref: "main", oid },
			entries: [{ role: "goal_owned", goalId: "G001", paths: ["fixture.txt"], surfaces: ["runtime"] }],
		}),
	});
}

afterEach(async () => {
	if (ORIGINAL_SKC_SESSION_ID === undefined) delete process.env.SKC_SESSION_ID;
	else process.env.SKC_SESSION_ID = ORIGINAL_SKC_SESSION_ID;
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

function createSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	};
}

function createContext(select: () => Promise<string | undefined>): AgentToolContext {
	return {
		hasUI: true,
		ui: {
			select: async () => select(),
			editor: async () => undefined,
		},
		abort: () => {},
	} as unknown as AgentToolContext;
}

function stubAskTool(execute: () => Promise<void>): AgentTool {
	return {
		name: "ask",
		label: "Ask",
		summary: "Ask",
		description: "Ask",
		parameters: {} as never,
		strict: true,
		execute: async () => {
			await execute();
			return { content: [{ type: "text", text: "asked" }], details: {} };
		},
	};
}

// Mirrors ExtensionToolWrapper: a prototype `execute` that reads instance state via
// `this`. A detached call (`const exec = tool.execute; exec()`) loses `this` and throws
// "undefined is not an object (evaluating 'this.runner')".
class StubExtensionWrappedAskTool {
	name = "ask";
	label = "Ask";
	summary = "Ask";
	description = "Ask";
	parameters = {} as never;
	strict = true;
	runner = { hasHandlers: () => false };
	executeArgs: unknown[] | null = null;
	async execute(...args: unknown[]): Promise<{ content: { type: "text"; text: string }[]; details: object }> {
		this.runner.hasHandlers();
		this.executeArgs = args;
		return { content: [{ type: "text", text: "asked" }], details: {} };
	}
}

describe("voyage ask guard", () => {
	it("allows ask when durable voyage state is absent without requiring ambient SKC_SESSION_ID", async () => {
		const cwd = await tempDir();
		const previousSessionId = process.env.SKC_SESSION_ID;
		delete process.env.SKC_SESSION_ID;
		try {
			const diagnostic = await isVoyageAskBlocked(cwd);
			expect(diagnostic.active).toBe(false);
			expect(diagnostic.source).toBe("absent");
			expect(diagnostic.goalsPath).toBe(path.join(cwd, ".skc", "voyage", "goals.json"));
		} finally {
			if (previousSessionId === undefined) delete process.env.SKC_SESSION_ID;
			else process.env.SKC_SESSION_ID = previousSessionId;
		}
	});

	it("blocks latest session-scoped voyage ask when SKC_SESSION_ID is absent", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		delete process.env.SKC_SESSION_ID;

		const diagnostic = await isVoyageAskBlocked(cwd);

		expect(diagnostic.active).toBe(true);
		expect(diagnostic.source).toBe("goals_json");
		expect(diagnostic.goalsPath).toBe(getVoyagePaths(cwd, TEST_SESSION_ID).goalsPath);
		expect(diagnostic.message).toContain("record-review-blockers");
	});

	it("blocks SDK-initial-path style wrapped ask while voyage is active", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		const execute = vi.fn(async () => {});
		const guarded = guardToolForVoyageAsk(stubAskTool(execute), () => cwd);

		await expect(guarded.execute("call", {}, undefined, undefined, undefined as never)).rejects.toThrow(ToolError);
		await expect(guarded.execute("call", {}, undefined, undefined, undefined as never)).rejects.toThrow(
			/try-harder nudge/,
		);
		expect(execute).not.toHaveBeenCalled();
	});

	it("preserves `this` for a prototype-method ask tool when voyage is inactive (regression)", async () => {
		const cwd = await tempDir();
		const tool = new StubExtensionWrappedAskTool();
		const guarded = guardToolForVoyageAsk(tool as unknown as AgentTool, () => cwd);

		// Must not throw "undefined is not an object (evaluating 'this.runner')".
		const result = await guarded.execute("call", { foo: 1 }, undefined, undefined, undefined as never);

		expect(result.content[0]).toMatchObject({ type: "text", text: "asked" });
		expect(tool.executeArgs).toEqual(["call", { foo: 1 }, undefined, undefined, undefined]);
	});

	it("keeps a different session's Voyage out of the Blueprint ask execution recheck", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Other work" });
		const select = vi.fn(async () => "Yes");
		const tool = new AskTool({
			...createSession(cwd),
			getSessionId: () => "current-session",
			getActiveSkillState: () => ({ skill: "blueprint", session_id: "current-session" }),
		});
		await tool.execute(
			"call",
			{ questions: [{ id: "q", question: "Ask?", options: [{ label: "Yes" }, { label: "No" }] }] },
			undefined,
			undefined,
			createContext(select),
		);
		expect(select).toHaveBeenCalled();
	});
	it("blocks an unwrapped AskTool before prompting while voyage is active", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		const select = vi.fn(async () => "Yes");
		const tool = new AskTool(createSession(cwd));

		await expect(
			tool.execute(
				"call",
				{ questions: [{ id: "q", question: "Ask?", options: [{ label: "Yes" }] }] },
				undefined,
				undefined,
				createContext(select),
			),
		).rejects.toThrow(/try-harder nudge/);
		expect(select).not.toHaveBeenCalled();
	});

	it("allows ask when the voyage run is verified complete", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		const paths = getVoyagePaths(cwd);
		const now = new Date().toISOString();
		const plan = JSON.parse(await fs.readFile(paths.goalsPath, "utf8"));
		plan.goals[0].status = "complete";
		plan.goals[0].updatedAt = now;
		plan.goals[0].completedAt = now;
		const eventId = "event-final";
		// The final-aggregate checkpoint gate must carry a clean critic OKAY.
		const qualityGateJson = {
			criticReview: { verdict: "OKAY", evidence: "critic reviewed the aggregate run", blockers: [] },
		};
		const skcGoalJson = {};
		const generation = computeVoyagePlanGeneration({
			plan,
			ledger: [],
			goal: plan.goals[0],
			receiptKind: "final-aggregate",
			beforeStatus: "active",
			excludeEventId: eventId,
		});
		plan.goals[0].completionVerification = {
			schemaVersion: 1,
			receiptId: "receipt-final",
			verifiedAt: now,
			goalId: plan.goals[0].id,
			receiptKind: "final-aggregate",
			goalStatusBeforeCheckpoint: "active",
			skcGoalMode: plan.skcGoalMode,
			skcObjective: plan.skcObjective,
			qualityGateHash: hashStructuredValue(qualityGateJson),
			skcGoalSnapshotHash: hashStructuredValue(skcGoalJson),
			planGeneration: generation.planGeneration,
			basis: generation.basis,
			checkpointLedgerEventId: eventId,
		};
		const admissionPayload = {
			eventId,
			event: "goal_checkpointed",
			goalId: plan.goals[0].id,
			status: "complete",
			completionVerification: plan.goals[0].completionVerification,
			qualityGateJson,
			skcGoalJson,
		};
		const persistedPlan = await readVoyagePlan(cwd, TEST_SESSION_ID);
		const admission = await writeVoyageCompletionAdmission({
			cwd,
			sessionId: TEST_SESSION_ID,
			goalId: plan.goals[0].id,
			stateRevision: typeof persistedPlan?.state_revision === "number" ? persistedPlan.state_revision : 0,
			sourceSnapshotHash:
				persistedPlan?.verificationBoundary?.baseline.sourceHash ?? hashStructuredValue(plan.goals),
			input: { goalId: plan.goals[0].id, status: "complete", evidence: "verified", qualityGateJson },
			payload: admissionPayload,
		});
		plan.goals[0].completionVerification.admission = {
			admissionId: admission.admissionId,
			inputDigest: admission.inputDigest,
			payloadDigest: admission.payloadDigest,
			sourceSnapshotHash: admission.sourceSnapshotHash,
		};
		await fs.writeFile(paths.goalsPath, JSON.stringify(plan, null, 2));
		await fs.writeFile(
			paths.ledgerPath,
			`${JSON.stringify({ ...admissionPayload, completionVerification: plan.goals[0].completionVerification })}\n`,
		);
		const diagnostic = await isVoyageAskBlocked(cwd);
		expect(diagnostic.active).toBe(false);
		expect(diagnostic.source).toBe("durable_state");
	});

	it("preserves legacy verification records read-only while requiring re-verification for completion", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Legacy verified story" });
		const paths = getVoyagePaths(cwd);
		const now = new Date().toISOString();
		const plan = JSON.parse(await fs.readFile(paths.goalsPath, "utf8"));
		delete plan.verificationBoundary;
		plan.goals[0].status = "complete";
		plan.goals[0].updatedAt = now;
		plan.goals[0].completedAt = now;
		const eventId = "event-legacy-final";
		const qualityGateJson = {
			criticReview: { verdict: "OKAY", evidence: "legacy critic approval", blockers: [] },
		};
		const skcGoalJson = {};
		const generation = computeVoyagePlanGeneration({
			plan,
			ledger: [],
			goal: plan.goals[0],
			receiptKind: "final-aggregate",
			beforeStatus: "active",
			excludeEventId: eventId,
		});
		plan.goals[0].completionVerification = {
			schemaVersion: 1,
			receiptId: "receipt-legacy-final",
			verifiedAt: now,
			goalId: plan.goals[0].id,
			receiptKind: "final-aggregate",
			goalStatusBeforeCheckpoint: "active",
			skcGoalMode: plan.skcGoalMode,
			skcObjective: plan.skcObjective,
			qualityGateHash: hashStructuredValue(qualityGateJson),
			skcGoalSnapshotHash: hashStructuredValue(skcGoalJson),
			planGeneration: generation.planGeneration,
			basis: generation.basis,
			checkpointLedgerEventId: eventId,
		};
		const beforeGoals = JSON.stringify(plan, null, 2);
		await fs.writeFile(paths.goalsPath, beforeGoals);
		await fs.writeFile(
			paths.ledgerPath,
			`${JSON.stringify({ eventId, event: "goal_checkpointed", goalId: plan.goals[0].id, status: "complete", completionVerification: plan.goals[0].completionVerification, qualityGateJson, skcGoalJson })}\n`,
		);
		const status = await getVoyageStatus(cwd, TEST_SESSION_ID);
		expect(status.status).toBe("complete");
		expect(status.legacyVerificationRecords).toEqual({
			preservedReadOnly: true,
			requiresReverificationForCompletion: true,
			goalIds: ["G001"],
		});
		expect(await fs.readFile(paths.goalsPath, "utf8")).toBe(beforeGoals);
		const diagnostic = await isVoyageAskBlocked(cwd);
		expect(diagnostic.active).toBe(true);
		expect(diagnostic.reason).toContain("legacy verification record");
	});

	it("allows ask when no SKC session resolves even if a stale global voyage plan exists", async () => {
		const cwd = await tempDir();
		const previousSessionId = process.env.SKC_SESSION_ID;
		delete process.env.SKC_SESSION_ID;
		try {
			// Legacy/global .skc/voyage with an incomplete plan, but no resolvable
			// session (no env, no _session-* activity marker). Must not block ask.
			const globalDir = path.join(cwd, ".skc", "voyage");
			await fs.mkdir(globalDir, { recursive: true });
			await fs.writeFile(
				path.join(globalDir, "goals.json"),
				JSON.stringify({
					version: 1,
					brief: "Stale run",
					skcGoalMode: "aggregate",
					goals: [{ id: "G001", title: "Leftover", objective: "Leftover", status: "pending" }],
				}),
			);

			const diagnostic = await isVoyageAskBlocked(cwd);

			expect(diagnostic.active).toBe(false);
			expect(diagnostic.source).toBe("absent");
		} finally {
			if (previousSessionId === undefined) delete process.env.SKC_SESSION_ID;
			else process.env.SKC_SESSION_ID = previousSessionId;
		}
	});
});
