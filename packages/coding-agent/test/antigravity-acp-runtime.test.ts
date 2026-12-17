import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type Context, Effort, type Model } from "@sayknow-cli/ai";
import {
	ANTIGRAVITY_ACP_API,
	ANTIGRAVITY_ACP_PROVIDER_ID,
	AntigravityAcpRuntime,
	type AntigravityToolActivity,
	buildAntigravitySpawnEnv,
	formatAntigravityPermissionTitle,
	hydrateAntigravityAcpProvider,
	normalizeAntigravityToolTitle,
	readAntigravityCachedState,
	registerAntigravityAcpProvider,
	sanitizeAntigravityPath,
	writeAntigravityCachedState,
} from "@sayknow-cli/coding-agent/antigravity/acp-runtime";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import { createTrustedAntigravityTempDir } from "./helpers/antigravity-trusted-temp";

const fakeAcpServerScript = (bun: string) => `#!${bun}
import * as readline from "node:readline";

const lines = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");

let model = "gemini-4-neon";
let thinking = "high";
let mode = "default";
let sessionSeq = 0;
let pendingPromptId = null;
let pendingPromptText = "";
let receivedPrompts = [];

const config = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: thinking,
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: mode,
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  },
];

for await (const line of lines) {
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true },
          auth: { logout: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        authMethods: [{ id: "oauth-personal", name: "Personal" }],
      },
    });
    continue;
  }
  if (req.method === "authenticate") {
    send({
      id: req.id,
      result: {
        _meta: { antigravity: { tier: { name: "Google AI Ultra" } } },
      },
    });
    continue;
  }
  if (req.method === "session/new") {
    sessionSeq += 1;
    send({
      id: req.id,
      result: {
        sessionId: "sess-" + sessionSeq,
        configOptions: config(),
      },
    });
    continue;
  }
  if (req.method === "session/set_config_option") {
    if (req.params.configId === "model") model = req.params.value;
    if (req.params.configId === "thought_level") thinking = req.params.value;
    if (req.params.configId === "mode") mode = req.params.value;
    send({ id: req.id, result: { configOptions: config() } });
    continue;
  }
  if (req.method === "session/prompt") {
    const text = req.params.prompt.map((b) => (b.type === "text" ? b.text : "[image]")).join("\\n");
    receivedPrompts.push({ sessionId: req.params.sessionId, text, model, thinking });
    if (text.includes("TRIGGER_PERMISSION")) {
      pendingPromptId = req.id;
      pendingPromptText = text;
      send({
        id: 777,
        method: "session/request_permission",
        params: {
          sessionId: req.params.sessionId,
          toolCall: { toolCallId: "tc-1", title: "edit src/app.ts", kind: "edit" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        },
      });
      continue;
    }
    if (text.includes("TRIGGER_CANCEL")) {
      pendingPromptId = req.id;
      send({
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial..." } },
        },
      });
      continue;
    }
    send({
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: "session_info_update", title: "Carbon Refactor Session" },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "tc-r1", title: "Read package.json", kind: "read", status: "in_progress" },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc-r1", status: "completed" },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking context." } },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: JSON.stringify({ model, thinking, mode, promptCount: receivedPrompts.length, hasHandoff: text.includes("<skc_prior_conversation>") }),
          },
        },
      },
    });
    send({
      id: req.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 40, totalTokens: 150 },
      },
    });
    continue;
  }
  if (req.method === "session/cancel") {
    if (pendingPromptId !== null) {
      send({ id: pendingPromptId, result: { stopReason: "cancelled" } });
      pendingPromptId = null;
    }
    continue;
  }
  if (req.method === "logout") {
    send({ id: req.id, result: {} });
    continue;
  }
  if (req.id === 777 && pendingPromptId !== null) {
    const decision = req.result?.outcome?.outcome === "selected" ? req.result.outcome.optionId : "cancelled";
    send({
      method: "session/update",
      params: {
        sessionId: "sess-" + sessionSeq,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "decision:" + decision } },
      },
    });
    send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
    pendingPromptId = null;
  }
}
`;

const activeRuntimes: AntigravityAcpRuntime[] = [];

afterEach(async () => {
	while (activeRuntimes.length > 0) {
		await activeRuntimes.pop()?.dispose();
	}
});

describe("AntigravityAcpRuntime SKC provider integration", () => {
	test("normalizes staged-cwd traversal paths, workspace/home paths, and truncates long commands with ellipsis", () => {
		const workspaceCwd = "/Volumes/jmin-G/Dev/SayKnowAI";
		const spawnCwd = "/Users/jay/.skc/agent/antigravity-cli/en5p22";
		const homeDir = "/Users/jay";
		const opts = { workspaceCwd, workspaceRealpath: workspaceCwd, spawnCwd, homeDir };

		expect(normalizeAntigravityToolTitle("File ../../../../../../Volumes/jmin-G/Dev/SayKnowAI/README.md", opts)).toBe(
			"File README.md",
		);
		expect(
			normalizeAntigravityToolTitle(
				"File ../../../../../../Volumes/jmin-G/Dev/SayKnowAI/sayknowai-backend/package.json",
				opts,
			),
		).toBe("File sayknowai-backend/package.json");
		expect(
			normalizeAntigravityToolTitle("File ../../../../../../Volumes/My Drive/SayKnowAI/README.md", {
				workspaceCwd: "/Volumes/My Drive/SayKnowAI",
				workspaceRealpath: "/Volumes/My Drive/SayKnowAI",
				spawnCwd,
				homeDir,
			}),
		).toBe("File README.md");
		expect(normalizeAntigravityToolTitle("File ../../config.yml", opts)).toBe("File ~/.skc/agent/config.yml");
		expect(normalizeAntigravityToolTitle("File /Users/jay/.skc/agent/config.yml", opts)).toBe(
			"File ~/.skc/agent/config.yml",
		);
		expect(normalizeAntigravityToolTitle("File ../../../../../../etc/hosts", opts)).toBe("File /etc/hosts");
		expect(normalizeAntigravityToolTitle("Read package.json", opts)).toBe("Read package.json");
		expect(normalizeAntigravityToolTitle("Fetch https://example.com/a/b", opts)).toBe(
			"Fetch https://example.com/a/b",
		);

		// Execute commands keep normal single-parent shell navigation intact while shortening staged-cwd traversals.
		expect(normalizeAntigravityToolTitle("cd ../sibling && git status", { ...opts, kind: "execute" })).toBe(
			"cd ../sibling && git status",
		);
		expect(
			normalizeAntigravityToolTitle("cat ../../../../../../Volumes/jmin-G/Dev/SayKnowAI/README.md", {
				...opts,
				kind: "execute",
			}),
		).toBe("cat README.md");

		const longCmd =
			'git status -sb && echo "---" && git log -n 5 --oneline && echo "---" && git ls-tree --name-only HEAD && echo "---" && git diff --stat';
		const normalizedCmd = normalizeAntigravityToolTitle(longCmd, { ...opts, kind: "execute" });
		expect(normalizedCmd.length).toBeLessThanOrEqual(80);
		expect(normalizedCmd.endsWith("…")).toBe(true);

		expect(
			formatAntigravityPermissionTitle(
				{
					sessionId: "sess-1",
					toolCall: {
						toolCallId: "tc-perm",
						title: "Edit ../../../../../../Volumes/jmin-G/Dev/SayKnowAI/src/index.ts",
						kind: "edit",
					},
					options: [],
				},
				opts,
			),
		).toBe("Antigravity permission: Edit src/index.ts");
	});

	test("sanitizes PATH and SHELL to external absolute entries while stripping provider API keys", () => {
		const workspace = "/tmp/skc-sample-workspace";
		const rawPath = [
			".",
			"./node_modules/.bin",
			workspace,
			`${workspace}/bin`,
			"/opt/homebrew/bin",
			"/usr/bin",
			"/opt/homebrew/bin",
			"/bin",
		].join(path.delimiter);

		const sanitized = sanitizeAntigravityPath(rawPath, [workspace]);
		expect(sanitized).toBe(["/opt/homebrew/bin", "/usr/bin", "/bin"].join(path.delimiter));

		const env = buildAntigravitySpawnEnv("/tmp/gemini-home", {
			includeShellEnv: true,
			excludedPathRoots: [workspace],
			rawPath,
			rawShell: "/bin/zsh",
		});
		expect(env.GEMINI_HOME).toBe("/tmp/gemini-home");
		expect(env.PATH).toBe(["/opt/homebrew/bin", "/usr/bin", "/bin"].join(path.delimiter));
		expect(env.SHELL).toBe("/bin/zsh");
		expect(env.GEMINI_API_KEY).toBeUndefined();
		expect(env.GOOGLE_API_KEY).toBeUndefined();
		expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();

		const workspaceShellEnv = buildAntigravitySpawnEnv("/tmp/gemini-home", {
			includeShellEnv: true,
			excludedPathRoots: [workspace],
			rawPath: "",
			rawShell: `${workspace}/fake-sh`,
		});
		expect(workspaceShellEnv.SHELL).toBeUndefined();
		if (process.platform !== "win32") {
			expect(workspaceShellEnv.PATH).toBe("/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
		}
	});

	test("hydrates cached state without spawning and unregisters cleanly", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-agy-hydrate-"));
		try {
			const agentDir = path.join(root, "agent");
			await writeAntigravityCachedState(
				{
					version: 1,
					authenticatedAt: Date.now(),
					tierName: "Google AI Ultra",
					defaultModelId: "gemini-4-neon",
					defaultThinkingLevel: "high",
					contextWindow: 1_048_576,
					models: [
						{ id: "gemini-4-neon", name: "Gemini 4 Neon" },
						{ id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
					],
					thinkingLevels: ["low", "medium", "high", "xhigh"],
				},
				agentDir,
			);

			const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
			try {
				const registry = new ModelRegistry(authStorage);
				const hydrated = await hydrateAntigravityAcpProvider(registry, { cwd: root, agentDir });
				expect(hydrated).toBe(true);
				expect(authStorage.hasAuth(ANTIGRAVITY_ACP_PROVIDER_ID)).toBe(true);

				const neon = registry.find(ANTIGRAVITY_ACP_PROVIDER_ID, "gemini-4-neon");
				expect(neon).toBeDefined();
				expect(neon?.api).toBe(ANTIGRAVITY_ACP_API);
				expect(neon?.contextWindow).toBe(1_048_576);
				expect(neon?.thinking?.levels).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
				expect(neon?.thinking?.defaultLevel).toBe(Effort.High);

				registry.unregisterRuntimeProvider(ANTIGRAVITY_ACP_PROVIDER_ID);
				expect(authStorage.hasAuth(ANTIGRAVITY_ACP_PROVIDER_ID)).toBe(false);
				expect(registry.find(ANTIGRAVITY_ACP_PROVIDER_ID, "gemini-4-neon")).toBeUndefined();
			} finally {
				authStorage.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform === "win32")(
		"streams thinking/text/usage, syncs model & thinking, handles permissions, handoff, and abort",
		async () => {
			const root = await createTrustedAntigravityTempDir(".skc-agy-rt-");
			try {
				const server = path.join(root, "fake-acp");
				const workspace = path.join(root, "workspace");
				const agentDir = path.join(root, "agent");
				await fs.mkdir(workspace, { recursive: true });
				await fs.mkdir(agentDir, { recursive: true });
				await Bun.write(server, fakeAcpServerScript(process.execPath));
				await fs.chmod(server, 0o700);

				const runtime = new AntigravityAcpRuntime();
				activeRuntimes.push(runtime);
				runtime.configureContext({ cwd: workspace, agentDir, serverOverride: server });

				const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
				try {
					const registry = new ModelRegistry(authStorage);
					registerAntigravityAcpProvider(
						registry,
						{
							version: 1,
							authenticatedAt: Date.now(),
							tierName: "Google AI Ultra",
							defaultModelId: "gemini-4-neon",
							defaultThinkingLevel: "high",
							contextWindow: 1_048_576,
							models: [
								{ id: "gemini-4-neon", name: "Gemini 4 Neon" },
								{ id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
							],
							thinkingLevels: ["low", "medium", "high", "xhigh"],
						},
						runtime,
					);

					const carbon = registry.find(ANTIGRAVITY_ACP_PROVIDER_ID, "gemini-4-carbon") as Model;
					expect(carbon).toBeDefined();

					const progressLog: (string | undefined)[] = [];
					const toolActivities: AntigravityToolActivity[] = [];
					const titles: string[] = [];
					let desiredMode: "default" | "plan" = "plan";
					runtime.setUiHooks({
						onProgress: status => progressLog.push(status),
						onToolActivity: activity => toolActivities.push(activity),
						onSessionTitle: title => titles.push(title),
						getDesiredMode: () => desiredMode,
						onPermissionRequest: async request => {
							const allow = request.options.find(opt => opt.optionId === "allow_once");
							return allow
								? { outcome: { outcome: "selected", optionId: allow.optionId } }
								: { outcome: { outcome: "cancelled" } };
						},
					});

					// Turn 1: mid-session switch with prior Anthropic conversation -> includes handoff
					const firstContext: Context = {
						systemPrompt: ["Follow repo rules."],
						messages: [
							{ role: "user", content: "Earlier question", timestamp: 1 },
							{
								role: "assistant",
								content: [{ type: "text", text: "Earlier answer" }],
								api: "anthropic-messages",
								provider: "anthropic",
								model: "claude-opus-5-5",
								usage: {
									input: 10,
									output: 10,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 20,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								},
								stopReason: "stop",
								timestamp: 2,
							},
							{ role: "user", content: "Continue on carbon", timestamp: 3 },
						],
					};
					const firstResult = await runtime.streamTurn(carbon, firstContext, { reasoning: Effort.XHigh }).result();
					expect(firstResult.stopReason).toBe("stop");
					expect(firstResult.usage.input).toBe(120);
					expect(firstResult.usage.output).toBe(30);
					expect(firstResult.usage.cacheRead).toBe(40);
					expect(
						firstResult.content.some(
							block => block.type === "thinking" && block.thinking.includes("Checking context."),
						),
					).toBe(true);
					const textBlock1 = firstResult.content.find(block => block.type === "text");
					expect(textBlock1 && textBlock1.type === "text" ? JSON.parse(textBlock1.text) : null).toEqual({
						model: "gemini-4-carbon",
						thinking: "xhigh",
						mode: "plan",
						promptCount: 1,
						hasHandoff: true,
					});
					expect(progressLog).toContain("Antigravity: Read package.json");
					expect(progressLog[progressLog.length - 1]).toBeUndefined();
					expect(toolActivities).toEqual([
						{ toolCallId: "tc-r1", title: "Read package.json", kind: "read", status: "completed" },
					]);
					expect(titles).toContain("Carbon Refactor Session");

					// Turn 2: consecutive turn on the same session -> NO duplicate handoff & mode flips back to default
					desiredMode = "default";
					const secondContext: Context = {
						systemPrompt: ["Follow repo rules."],
						messages: [
							...firstContext.messages,
							firstResult,
							{ role: "user", content: "Follow up", timestamp: 4 },
						],
					};
					const secondResult = await runtime.streamTurn(carbon, secondContext, { reasoning: Effort.Low }).result();
					const textBlock2 = secondResult.content.find(block => block.type === "text");
					expect(textBlock2 && textBlock2.type === "text" ? JSON.parse(textBlock2.text) : null).toEqual({
						model: "gemini-4-carbon",
						thinking: "low",
						mode: "default",
						promptCount: 2,
						hasHandoff: false,
					});

					// Turn 3: permission hook approves allow_once
					const permContext: Context = {
						messages: [
							...secondContext.messages,
							secondResult,
							{ role: "user", content: "TRIGGER_PERMISSION", timestamp: 5 },
						],
					};
					const permResult = await runtime.streamTurn(carbon, permContext).result();
					const permText = permResult.content.find(block => block.type === "text");
					expect(permText && permText.type === "text" ? permText.text : "").toBe("decision:allow_once");

					// Turn 4: without UI hook, permission fails closed (cancelled)
					runtime.setUiHooks(undefined);
					const closedContext: Context = {
						messages: [
							...permContext.messages,
							permResult,
							{ role: "user", content: "TRIGGER_PERMISSION", timestamp: 6 },
						],
					};
					const closedResult = await runtime.streamTurn(carbon, closedContext).result();
					const closedText = closedResult.content.find(block => block.type === "text");
					expect(closedText && closedText.type === "text" ? closedText.text : "").toBe("decision:cancelled");

					// Turn 5: abort signal cancels turn cleanly
					const controller = new AbortController();
					const cancelStream = runtime.streamTurn(
						carbon,
						{
							messages: [
								...closedContext.messages,
								closedResult,
								{ role: "user", content: "TRIGGER_CANCEL", timestamp: 7 },
							],
						},
						{ signal: controller.signal },
					);
					for await (const event of cancelStream) {
						if (event.type === "text_delta") {
							controller.abort();
							break;
						}
					}
					const cancelResult = await cancelStream.result();
					expect(cancelResult.stopReason).toBe("aborted");

					// Logout removes cached state
					await runtime.logout(agentDir);
					expect(await readAntigravityCachedState(agentDir)).toBeUndefined();
				} finally {
					authStorage.close();
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		15000,
	);
});
