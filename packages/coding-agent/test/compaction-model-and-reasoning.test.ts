import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@sayknow-cli/agent-core";
import * as compactionModule from "@sayknow-cli/agent-core/compaction";
import { type Api, Effort, getBundledModel } from "@sayknow-cli/ai";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { AgentSession } from "@sayknow-cli/coding-agent/session/agent-session";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import { SessionManager } from "@sayknow-cli/coding-agent/session/session-manager";
import { TempDir } from "@sayknow-cli/utils";
import { assistantMsg, userMsg } from "./utilities";

describe("compaction.model and compaction.reasoning settings", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let modelRegistry: ModelRegistry;

	beforeEach(() => {
		tempDir = TempDir.createSync("@skc-compact-settings-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (session) {
			await session.dispose();
		}
		authStorage?.close();
		tempDir.removeSync();
	});

	it("routes compaction to compaction.model first and passes configured compaction.reasoning", async () => {
		const currentModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fastModel = getBundledModel("anthropic", "claude-haiku-4-5");
		if (!currentModel || !fastModel) {
			throw new Error("Expected bundled test models to exist");
		}

		const settings = Settings.isolated({
			"compaction.strategy": "context-full",
			"compaction.keepRecentTokens": 1,
			"compaction.model": `${fastModel.provider}/${fastModel.id}`,
			"compaction.reasoning": "minimal",
		});

		const agent = new Agent({
			initialState: {
				model: currentModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});

		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey(currentModel.provider, "anthropic-token");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
		});
		session.subscribe(() => {});

		for (const [userText, assistantText] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(userText);
			const assistant = assistantMsg(assistantText);
			session.agent.appendMessage(user);
			session.sessionManager.appendMessage(user);
			session.agent.appendMessage(assistant);
			session.sessionManager.appendMessage(assistant);
		}

		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => ({
			summary: "ok",
			shortSummary: "ok short",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 1,
			details: { provider: model.provider },
		}));

		await session.compact();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const [, firstCandidate, , , , summaryOptions] = compactSpy.mock.calls[0]!;
		expect(`${firstCandidate.provider}/${firstCandidate.id}`).toBe(`${fastModel.provider}/${fastModel.id}`);
		expect(summaryOptions?.reasoning).toBe(Effort.Minimal);
	});

	it("defaults compaction.reasoning to Effort.Low", async () => {
		const currentModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!currentModel) {
			throw new Error("Expected bundled test model to exist");
		}

		const settings = Settings.isolated({ "compaction.strategy": "context-full", "compaction.keepRecentTokens": 1 });
		const agent = new Agent({
			initialState: {
				model: currentModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});

		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey(currentModel.provider, "anthropic-token");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
		});
		session.subscribe(() => {});

		for (const [userText, assistantText] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(userText);
			const assistant = assistantMsg(assistantText);
			session.agent.appendMessage(user);
			session.sessionManager.appendMessage(user);
			session.agent.appendMessage(assistant);
			session.sessionManager.appendMessage(assistant);
		}

		const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => ({
			summary: "ok",
			shortSummary: "ok short",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 1,
			details: { provider: model.provider },
		}));

		await session.compact();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const [, , , , , summaryOptions] = compactSpy.mock.calls[0]!;
		expect(summaryOptions?.reasoning).toBe(Effort.Low);
	});

	describe("without a configured compaction model", () => {
		async function setup(
			neonProvider: string | undefined,
			compactionModel?: string,
			strategy: "context-mode" | "context-full" = "context-full",
			executor?: string,
		) {
			const currentModel = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!currentModel) throw new Error("Expected bundled test model to exist");
			authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
			authStorage.setRuntimeApiKey(currentModel.provider, "anthropic-token");
			modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
			if (neonProvider) {
				modelRegistry.registerProvider(neonProvider, {
					api: neonProvider as Api,
					baseUrl: "test://local",
					apiKey: "neon-key",
					streamSimple: () => {
						throw new Error("compact is stubbed");
					},
					models: [
						{
							id: "gemini-4-neon",
							name: "Gemini 4 Neon",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 1_000_000,
							maxTokens: 65_536,
						},
					],
				});
			}
			session = new AgentSession({
				agent: new Agent({
					initialState: { model: currentModel, systemPrompt: ["Test"], tools: [], messages: [] },
				}),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				settings: Settings.isolated({
					"compaction.strategy": strategy,
					"compaction.keepRecentTokens": 1,
					...(compactionModel ? { "compaction.model": compactionModel } : {}),
					...(executor ? { "task.agentModelOverrides": { executor } } : {}),
				}),
				modelRegistry,
			});
			for (const text of ["first", "second"]) {
				for (const message of [userMsg(`${text} question`), assistantMsg(`${text} answer`)]) {
					session.agent.appendMessage(message);
					session.sessionManager.appendMessage(message);
				}
			}
		}

		function stubCompact(failing?: string) {
			return vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
				if (model.provider === failing) throw new Error("503 service overloaded");
				return {
					summary: "ok",
					shortSummary: "ok",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: 1,
					details: {},
				};
			});
		}

		const calls = (spy: ReturnType<typeof stubCompact>) =>
			spy.mock.calls.map(([, model, , , , options]) => [model.provider, options?.reasoning, options?.toolChoice]);

		const neon = "antigravity-acp/gemini-4-neon:medium";

		it("uses the executor role's model and thinking level", async () => {
			await setup("antigravity-acp", undefined, "context-full", neon);
			const spy = stubCompact();
			await session.compact();
			expect(calls(spy)).toEqual([["antigravity-acp", Effort.Medium, "none"]]);
		});

		it("falls back to the active model when the executor model fails", async () => {
			await setup("antigravity-acp", undefined, "context-full", neon);
			const spy = stubCompact("antigravity-acp");
			await session.compact();
			expect(calls(spy)).toEqual([
				["antigravity-acp", Effort.Medium, "none"],
				["anthropic", Effort.Low, undefined],
			]);
		});

		it("uses the active model when the executor model is not available", async () => {
			await setup(undefined, undefined, "context-full", neon);
			const spy = stubCompact();
			await session.compact();
			expect(calls(spy)).toEqual([["anthropic", Effort.Low, undefined]]);
		});

		it("uses the active model when no executor model is set, even with Gemini connected", async () => {
			await setup("antigravity-acp");
			const spy = stubCompact();
			await session.compact();
			expect(calls(spy)).toEqual([["anthropic", Effort.Low, undefined]]);
		});

		it("lets an explicit model and thinking suffix override the default", async () => {
			await setup("antigravity-acp", "anthropic/claude-haiku-4-5:high", "context-full", neon);
			const spy = stubCompact();
			await session.compact();
			expect(spy.mock.calls[0]![1].id).toBe("claude-haiku-4-5");
			expect(calls(spy)).toEqual([["anthropic", Effort.High, undefined]]);
		});

		it("context mode compacts without a model and archives what it removed", async () => {
			await setup(undefined, undefined, "context-mode");
			const spy = stubCompact();
			const save = vi.spyOn(session.sessionManager, "saveArtifact");
			const result = await session.compact();
			expect(spy).not.toHaveBeenCalled();
			expect(result.summary).toContain("[User] first question");
			expect(result.summary).toContain("artifact://");
			expect(save.mock.calls[0]![0]).toContain("first answer");
			expect(JSON.stringify(session.agent.state.messages)).toContain("[User] first question");
		});

		it("context mode writes a summary when asked for a focus or when archiving fails", async () => {
			await setup(undefined, undefined, "context-mode");
			const spy = stubCompact();
			await session.compact("focus on the API");
			expect(spy).toHaveBeenCalledTimes(1);
			await session.dispose();
			authStorage.close();

			await setup(undefined, undefined, "context-mode");
			vi.spyOn(session.sessionManager, "saveArtifact").mockRejectedValue(new Error("disk full"));
			await session.compact();
			expect(spy).toHaveBeenCalledTimes(2);
		});
	});
});
