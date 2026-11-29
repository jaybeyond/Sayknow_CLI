import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, AgentBusyError } from "@sayknow-cli/agent-core";
import { getBundledModel } from "@sayknow-cli/ai";
import { createMockModel } from "@sayknow-cli/ai/providers/mock";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { AgentSession } from "@sayknow-cli/coding-agent/session/agent-session";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import { type CustomEntry, SessionManager } from "@sayknow-cli/coding-agent/session/session-manager";
import type { WorkflowIntentDiff } from "@sayknow-cli/coding-agent/workflow/workflow-intent-diff";
import { TempDir } from "@sayknow-cli/utils";

type WorkflowIntentDiffEntry = CustomEntry<WorkflowIntentDiff>;

describe("AgentSession workflow intent-diff tracking", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let executedCommands: string[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("@skc-workflow-intent-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const mock = createMockModel({
			responses: Array.from({ length: 12 }, () => ({ content: ["ack"] })),
		});
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});

		sessionManager = SessionManager.inMemory(tempDir.path());
		executedCommands = [];
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			customCommands: ["skill:sonar", "skill:sonar", "skill:sonar-extra"].map(name => ({
				path: "test-command.ts",
				resolvedPath: path.join(tempDir.path(), "test-command.ts"),
				source: "project",
				command: {
					name,
					description: name,
					execute: () => {
						executedCommands.push(name);
						return undefined;
					},
				},
			})),
			modelRegistry,
		});
	});

	afterEach(async () => {
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	function workflowIntentEntries(): WorkflowIntentDiffEntry[] {
		return sessionManager
			.getEntries()
			.filter(
				(entry): entry is WorkflowIntentDiffEntry =>
					entry.type === "custom" && entry.customType === "workflow-intent-diff",
			);
	}

	it("reserves the workflow slash command when the workflow is absent without reserving prefixes", async () => {
		expect(session.isLocallyHandledSlashCommand("/skill:sonar")).toBe(false);
		await session.prompt("/skill:sonar");
		await session.waitForIdle();
		expect(executedCommands).toEqual([]);
		expect(session.isLocallyHandledSlashCommand("/skill:sonar-extra")).toBe(true);
		await session.prompt("/skill:sonar-extra");
		expect(executedCommands).toEqual(["skill:sonar-extra"]);
	});

	it("records a CustomEntry-only intent diff for clear low-risk direct prompts", async () => {
		await session.prompt("fix packages/coding-agent/src/session/agent-session.ts null check");

		const [entry] = workflowIntentEntries();
		expect(entry?.data).toMatchObject({
			route: "direct",
			directTracking: "custom-entry-only",
			rootCausePhase: { status: "inactive", triggers: [] },
		});
		expect(entry?.data?.claimsLedger.claims).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "workflow-route",
					evidence: expect.arrayContaining(["route: direct", "trigger: low-risk direct"]),
				}),
				expect.objectContaining({
					id: "root-cause-phase",
					evidence: expect.arrayContaining(["root-cause: inactive"]),
				}),
			]),
		);
		expect(entry?.data?.consensusReport).toMatchObject({
			version: 1,
			route: "direct",
			confidence: "high",
			escalationGate: {
				status: "not-required",
				reason: "clear low-risk prompt stays on direct implementation path",
			},
		});
		expect(entry?.data?.consensusReport.observerSignals).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					observer: "intent-router",
					conclusion: "direct",
				}),
				expect.objectContaining({
					observer: "root-cause-schema",
					conclusion: "inactive",
				}),
				expect.objectContaining({
					observer: "escalation-gate",
					conclusion: "not-required",
				}),
			]),
		);
		expect(session.agent.state.messages).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ customType: "workflow-intent-diff" })]),
		);
	});

	it("records blueprint deliberate plus root-cause activation for high-risk sequence prompts", async () => {
		await session.prompt("plan the auth migration sequence and explain the regression risk before implementation");
		await session.prompt("avoid regression but migrate auth");

		const [combinedRisk, contrastiveRisk] = workflowIntentEntries();
		expect(combinedRisk?.data).toMatchObject({
			route: "blueprint",
			recommendedSkill: "blueprint",
			recommendedInvocation: "/skill:blueprint --deliberate",
			directTracking: "not-direct",
			rootCausePhase: { status: "active" },
			consensusReport: {
				route: "blueprint",
				confidence: "high",
				escalationGate: {
					status: "required",
					reason: "/skill:blueprint --deliberate",
				},
			},
		});
		expect(combinedRisk?.data?.claimsLedger.claims).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "escalation-gate",
					evidence: expect.arrayContaining(["escalation: required", "invocation: /skill:blueprint --deliberate"]),
				}),
			]),
		);
		expect(combinedRisk?.data?.rootCausePhase.triggers).toEqual(
			expect.arrayContaining(["regression", "high-risk transition"]),
		);
		expect(contrastiveRisk?.data).toMatchObject({
			route: "blueprint",
			recommendedSkill: "blueprint",
			recommendedInvocation: "/skill:blueprint --deliberate",
			directTracking: "not-direct",
			rootCausePhase: { status: "active" },
		});
		expect(contrastiveRisk?.data?.rootCausePhase.triggers).toEqual(["high-risk transition"]);
	});

	it("records ambiguous and durable prompts as explicit workflow escalations", async () => {
		// The first prompt hits the sonar keyword table, and the workflow it
		// activates re-runs the agent through its stop gate after the turn; the session
		// is still streaming when `prompt()` resolves. Wait it out between prompts.
		await session.prompt("I'm not sure what this product should be, don't assume the requirements");
		await session.waitForIdle();
		await session.prompt("create a durable goal ledger for this multi-step release");
		await session.waitForIdle();
		await session.prompt("create a durable goal ledger for this production release");
		await session.waitForIdle();
		await session.prompt("use voyage to track this release");
		await session.waitForIdle();
		await session.prompt("voyage로 이 작업 처리해줘");
		await session.waitForIdle();

		const [sonar, voyage, productionVoyage, namedVoyage, koreanVoyage] = workflowIntentEntries();
		expect(sonar?.data).toMatchObject({
			route: "sonar",
			recommendedSkill: "sonar",
			recommendedInvocation: "/skill:sonar",
			directTracking: "not-direct",
		});
		expect(voyage?.data).toMatchObject({
			route: "voyage",
			recommendedSkill: "voyage",
			recommendedInvocation: "/skill:voyage",
			directTracking: "not-direct",
		});
		expect(productionVoyage?.data).toMatchObject({
			route: "voyage",
			recommendedSkill: "voyage",
			recommendedInvocation: "/skill:voyage",
			directTracking: "not-direct",
			rootCausePhase: { status: "active", triggers: ["high-risk transition"] },
		});
		expect(namedVoyage?.data).toMatchObject({
			route: "voyage",
			recommendedSkill: "voyage",
		});
		expect(koreanVoyage?.data).toMatchObject({
			route: "voyage",
			recommendedSkill: "voyage",
		});
	});

	it("keeps questions about voyage behavior on the direct path", async () => {
		await session.prompt("How many consensus rounds does voyage run, and can I limit them?");
		await session.prompt(
			"voyage 같은거 쓰면 합의 몇번이나 하게 되어 있음? 끝도 없이 하는 경우도 있는거 같은데 제약 할수 있는 옵션 있음?",
		);

		const entries = workflowIntentEntries();
		expect(entries).toHaveLength(2);

		for (const entry of entries) {
			expect(entry.data).toMatchObject({
				route: "direct",
				directTracking: "custom-entry-only",
			});
		}
	});

	it("distinguishes slash-command invocations from questions that mention the command", async () => {
		await session.prompt("How many consensus rounds does /skill:voyage run, and can I limit them?");
		await session.prompt("/skill:voyage");

		const [question, invocation] = workflowIntentEntries();
		expect(question?.data).toMatchObject({
			route: "direct",
			directTracking: "custom-entry-only",
		});
		expect(invocation?.data).toMatchObject({
			route: "voyage",
			recommendedSkill: "voyage",
			recommendedInvocation: "/skill:voyage",
			directTracking: "not-direct",
		});
	});

	it("routes Korean object-particle voyage requests to the durable workflow", async () => {
		await session.prompt("voyage을 사용해줘");

		const [entry] = workflowIntentEntries();
		expect(entry?.data).toMatchObject({
			route: "voyage",
			recommendedSkill: "voyage",
			recommendedInvocation: "/skill:voyage",
			directTracking: "not-direct",
		});
	});

	it("lets ambiguous requirements take precedence over durable tracking words", async () => {
		await session.prompt("I'm not sure what this product should be; create a durable goal ledger after that");
		await session.prompt("ambiguous requirements; create a durable goal ledger after clarification");

		const [naturalLanguage, policyPhrase] = workflowIntentEntries();
		expect(naturalLanguage?.data).toMatchObject({
			route: "sonar",
			recommendedSkill: "sonar",
			recommendedInvocation: "/skill:sonar",
			directTracking: "not-direct",
		});
		expect(policyPhrase?.data).toMatchObject({
			route: "sonar",
			recommendedSkill: "sonar",
			recommendedInvocation: "/skill:sonar",
			directTracking: "not-direct",
		});
	});

	it("records coordinated persistent worker requests as team escalations", async () => {
		await session.prompt("use a team of coordinated persistent workers for this approved implementation");

		const [entry] = workflowIntentEntries();
		expect(entry?.data).toMatchObject({
			route: "octo",
			recommendedSkill: "octo",
			recommendedInvocation: "/skill:octo",
			directTracking: "not-direct",
		});
	});

	it("keeps ordinary product-domain workflow words on the direct path", async () => {
		await session.prompt("fix the team settings page typo");
		await session.prompt("fix the auth settings page typo");
		await session.prompt("fix the production settings page typo");
		await session.prompt("fix the ledger table typo");
		await session.prompt("fix the checkpoint page typo");
		await session.prompt("fix the sonar sensor dashboard typo");
		await session.prompt("fix the voyage booking page typo");
		await session.prompt("use Voyage AI embeddings for the search index");
		await session.prompt("run sonar scan on the backend module");

		for (const entry of workflowIntentEntries()) {
			expect(entry.data).toMatchObject({
				route: "direct",
				directTracking: "custom-entry-only",
				rootCausePhase: { status: "inactive", triggers: [] },
			});
		}
	});

	it("activates root-cause phase for contradiction without requiring workflow escalation", async () => {
		await session.prompt("resolve the contradiction between the intended contract and the observed behavior");

		const [entry] = workflowIntentEntries();
		expect(entry?.data).toMatchObject({
			route: "direct",
			directTracking: "custom-entry-only",
			rootCausePhase: { status: "active" },
		});
		expect(entry?.data?.rootCausePhase.triggers).toEqual(["contradiction"]);
	});

	it("does not activate root-cause phase for explicitly absent risks", async () => {
		await session.prompt("plan the architecture sequence without migration or regression");

		const [entry] = workflowIntentEntries();
		expect(entry?.data).toMatchObject({
			route: "blueprint",
			rootCausePhase: { status: "inactive", triggers: [] },
		});
	});

	it("keeps rejected busy prompts out of workflow intent tracking", async () => {
		try {
			session.agent.state.isStreaming = true;

			await expect(session.prompt("fix the direct null check")).rejects.toBeInstanceOf(AgentBusyError);
			expect(workflowIntentEntries()).toEqual([]);
		} finally {
			session.agent.state.isStreaming = false;
		}
	});

	it("does not record workflow intent diffs for synthetic prompts", async () => {
		await session.prompt("internal continuation", { synthetic: true });

		expect(workflowIntentEntries()).toEqual([]);
	});
});
