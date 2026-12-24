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
const systemPromptBySession = {};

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
          mcpCapabilities: { http: true },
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
    systemPromptBySession["sess-" + sessionSeq] = req.params._meta?.antigravity?.systemPrompt?.append ?? null;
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
    const blockText = (b) => (b.type === "text" ? b.text : "[image]");
    const text = req.params.prompt.map(blockText).join("\\n");
    // Triggers only fire from the current request, never from a replayed handoff transcript.
    const current = req.params.prompt
      .filter((b) => !(b.type === "text" && b.text.startsWith("<skc_prior_conversation>")))
      .map(blockText)
      .join("\\n");
    receivedPrompts.push({ sessionId: req.params.sessionId, text, model, thinking });
    if (current.includes("TRIGGER_ECHO")) {
      const blocks = req.params.prompt.map((b) =>
        b.type === "text" ? { type: "text", text: b.text } : { type: b.type, mimeType: b.mimeType, data: b.data },
      );
      send({
        method: "session/update",
        params: {
          sessionId: req.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: JSON.stringify({ sessionId: req.params.sessionId, mode, systemPrompt: systemPromptBySession[req.params.sessionId], blocks }),
            },
          },
        },
      });
      send({ id: req.id, result: { stopReason: "end_turn" } });
      continue;
    }
    const permission = current.match(/TRIGGER_PERMISSION(?:_([A-Z]+))?(?: AT=(\\S+))?/);
    if (permission) {
      const variant = (permission[1] ?? "edit").toLowerCase();
      const kind = variant === "mcp" ? "other" : variant === "git" ? "execute" : variant;
      const title = variant === "mcp" ? "MCP Tool search" : variant === "git" ? "git status" : kind === "execute" ? "npm test" : "edit src/app.ts";
      pendingPromptId = req.id;
      pendingPromptText = text;
      send({
        id: 777,
        method: "session/request_permission",
        params: {
          sessionId: req.params.sessionId,
          toolCall: {
            toolCallId: "tc-1",
            title,
            kind,
            ...(permission[2] ? { locations: [{ path: permission[2] }] } : {}),
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        },
      });
      continue;
    }
    if (current.includes("TRIGGER_CANCEL")) {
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
    if (current.includes("THOUGHT_ONLY")) {
      send({ method: "session/update", params: { sessionId: req.params.sessionId,
        update: { sessionUpdate: "tool_call", toolCallId: "tc-fail", title: "MCP Tool search", kind: "other", status: "failed" } } });
      send({ id: req.id, result: { stopReason: "end_turn" } });
      continue;
    }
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
const activeRoots: string[] = [];

afterEach(async () => {
	while (activeRuntimes.length > 0) {
		await activeRuntimes.pop()?.dispose();
	}
	while (activeRoots.length > 0) {
		await fs.rm(activeRoots.pop()!, { recursive: true, force: true });
	}
});

const carbonModel = {
	id: "gemini-4-carbon",
	name: "Gemini 4 Carbon",
	api: ANTIGRAVITY_ACP_API,
	provider: ANTIGRAVITY_ACP_PROVIDER_ID,
} as Model;

async function createFakeRuntime(): Promise<AntigravityAcpRuntime> {
	const root = await createTrustedAntigravityTempDir(".skc-agy-rt-");
	activeRoots.push(root);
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
	return runtime;
}

/** Runs one turn and appends the assistant reply to `context.messages`, returning its text. */
async function runTurn(runtime: AntigravityAcpRuntime, context: Context): Promise<string> {
	const result = await runtime.streamTurn(carbonModel, context).result();
	context.messages.push(result);
	const text = result.content.find(block => block.type === "text");
	return text?.type === "text" ? text.text : "";
}

describe("AntigravityAcpRuntime SKC provider integration", () => {
	test("reports a failed tool followed by a thought-only end_turn instead of silent success", async () => {
		const runtime = await createFakeRuntime();
		const result = await runtime
			.streamTurn(carbonModel, {
				messages: [{ role: "user", content: "THOUGHT_ONLY", timestamp: 1 }],
			})
			.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("MCP Tool search");
	});
	test("one-shot summaries refuse tools and finish while a live turn is still running", async () => {
		const runtime = await createFakeRuntime();
		runtime.setPermissionPolicy("yolo");
		const abort = new AbortController();
		const liveTurn = runtime.streamTurn(
			carbonModel,
			{ messages: [{ role: "user", content: "TRIGGER_CANCEL", timestamp: 1 }] },
			{ signal: abort.signal },
		);
		const summary = await runtime
			.streamOneShot(carbonModel, {
				messages: [{ role: "user", content: "TRIGGER_PERMISSION_EXECUTE", timestamp: 2 }],
			})
			.result();
		expect(summary.content).toContainEqual(expect.objectContaining({ text: "decision:reject_once" }));
		abort.abort();
		expect((await liveTurn.result()).stopReason).toBe("aborted");
	});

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

	test.skipIf(process.platform === "win32")(
		"yolo auto-approves by default; planning allows read-only shell and guard-approved workflow edits only",
		async () => {
			const runtime = await createFakeRuntime();
			let planning: "plan" | "sonar" | "blueprint" | "voyage" | undefined;
			const guarded: string[][] = [];
			runtime.setPermissionPolicy("yolo");
			runtime.setSessionBridge({
				getActiveTools: () => [],
				getPlanningMode: async () => planning,
				assertNativeMutationAllowed: async paths => {
					guarded.push(paths);
					if (!paths.every(p => p.startsWith("/skc-guard-allowed/"))) throw new Error("blocked by guard");
				},
			});
			// The UI asks for default mode and would allow everything; planning must still win.
			runtime.setUiHooks({
				getDesiredMode: () => "default",
				onPermissionRequest: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
			});
			const context: Context = { messages: [] };
			const say = (content: string) => {
				context.messages.push({ role: "user", content, timestamp: context.messages.length });
				return runTurn(runtime, context);
			};

			expect(await say("TRIGGER_PERMISSION")).toBe("decision:allow_once");
			expect(JSON.parse(await say("status")).mode).toBe("default");

			for (const mode of ["sonar", "blueprint", "plan"] as const) {
				planning = mode;
				guarded.length = 0;
				// No path, a relative path (resolved by Antigravity against its install dir),
				// or a guard rejection all fail closed.
				expect(await say("TRIGGER_PERMISSION")).toBe("decision:reject_once");
				expect(await say("TRIGGER_PERMISSION AT=src/app.ts")).toBe("decision:reject_once");
				expect(await say("TRIGGER_PERMISSION AT=/workspace/src/app.ts")).toBe("decision:reject_once");
				expect(await say("TRIGGER_PERMISSION AT=/skc-guard-allowed/spec.md")).toBe(
					mode === "plan" ? "decision:reject_once" : "decision:allow_once",
				);
				// `/plan` edits route through SKC write/edit, so the guard is never consulted.
				expect(guarded).toEqual(mode === "plan" ? [] : [["/workspace/src/app.ts"], ["/skc-guard-allowed/spec.md"]]);
				expect(await say("TRIGGER_PERMISSION_EXECUTE")).toBe("decision:reject_once");
				expect(await say("TRIGGER_PERMISSION_GIT")).toBe("decision:allow_once");
				expect(JSON.parse(await say("status")).mode).toBe("plan");
			}

			planning = "voyage";
			expect(await say("TRIGGER_PERMISSION_MCP")).toBe("decision:allow_once");
			expect(JSON.parse(await say("status")).mode).toBe("default");
			expect(await say("TRIGGER_PERMISSION_EXECUTE")).toBe("decision:reject_once");
			expect(await say("TRIGGER_PERMISSION AT=/workspace/src/app.ts")).toBe("decision:reject_once");
			planning = undefined;
			expect(JSON.parse(await say("status")).mode).toBe("default");
			expect(await say("TRIGGER_PERMISSION")).toBe("decision:allow_once");
			expect(await say("TRIGGER_PERMISSION_EXECUTE")).toBe("decision:allow_once");
		},
		15000,
	);

	test.skipIf(process.platform === "win32")(
		"sends developer/user/image blocks, developer-only follow-ups without replay, and resyncs a changed system prompt",
		async () => {
			const runtime = await createFakeRuntime();
			const padding = "x".repeat(30_000);
			const context: Context = {
				systemPrompt: ["Rules v1.\n\n<inventory>\n- `read`\n</inventory>"],
				messages: [
					{ role: "developer", content: "Dev note A", timestamp: 1 },
					{
						role: "user",
						content: [
							{ type: "text", text: "TRIGGER_ECHO first" },
							{ type: "image", data: "aW1n", mimeType: "image/png" },
						],
						timestamp: 2,
					},
					{ role: "user", content: `second ${padding}`, timestamp: 3 },
				],
			};

			const first = JSON.parse(await runTurn(runtime, context));
			expect(first.sessionId).toBe("sess-1");
			expect(first.systemPrompt).toContain("Rules v1.");
			expect(first.systemPrompt).not.toContain("<inventory>");
			expect(first.blocks).toEqual([
				{ type: "text", text: "<skc_developer>\nDev note A\n</skc_developer>" },
				{ type: "text", text: "TRIGGER_ECHO first" },
				{ type: "image", mimeType: "image/png", data: "aW1n" },
				{ type: "text", text: `second ${padding}` },
			]);

			// Developer-only follow-up on the live session: only the new block is sent. A tool
			// activation re-renders <inventory>, <images>, <exploration>, or the lsp hint in
			// <before-editing>, none of which must reopen the session.
			context.systemPrompt = [
				[
					"Rules v1.",
					"<inventory>\n- `read`\n- `browser`\n- `lsp`\n</inventory>",
					"<images>\nUse read for images.\n</images>",
					"<exploration>\n- Use `search` for content search.\n</exploration>",
					"- Run `lsp references` before modifying exported symbols.",
				].join("\n\n"),
			];
			context.messages.push({ role: "developer", content: "TRIGGER_ECHO dev-only", timestamp: 5 });
			const second = JSON.parse(await runTurn(runtime, context));
			expect(second.sessionId).toBe("sess-1");
			expect(second.blocks).toEqual([
				{ type: "text", text: "<skc_developer>\nTRIGGER_ECHO dev-only\n</skc_developer>" },
			]);

			// Changed system prompt: fresh session with the new _meta append and a bounded handoff.
			context.systemPrompt = ["Rules v2."];
			context.messages.push({ role: "user", content: "TRIGGER_ECHO after prompt change", timestamp: 7 });
			const third = JSON.parse(await runTurn(runtime, context));
			expect(third.sessionId).toBe("sess-2");
			expect(third.systemPrompt).toContain("Rules v2.");
			expect(third.systemPrompt).not.toContain("Rules v1.");
			expect(third.blocks).toHaveLength(2);
			const handoff: string = third.blocks[0].text;
			expect(handoff.startsWith("<skc_prior_conversation>")).toBe(true);
			expect(handoff).toContain("…(earlier turns omitted)…");
			expect(handoff.length).toBeLessThan(24_200);
			expect(third.blocks[1]).toEqual({ type: "text", text: "TRIGGER_ECHO after prompt change" });
		},
		15000,
	);
});
