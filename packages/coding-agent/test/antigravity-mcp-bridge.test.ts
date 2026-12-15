import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@sayknow-cli/agent-core";
import type { Context, Model } from "@sayknow-cli/ai";
import {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	AntigravityAcpRuntime,
	type AntigravitySessionBridge,
	type AntigravityToolActivity,
	buildCompactSystemPromptAppend,
	classifyAntigravityTurnError,
	hydrateAntigravityAcpProvider,
	registerAntigravityAcpProvider,
	resolveAntigravityAutoPermission,
	stageInstalledAntigravityCliDetailed,
	writeAntigravityCachedState,
} from "@sayknow-cli/coding-agent/antigravity/acp-runtime";
import {
	AntigravityMcpBridge,
	INVOKE_SKC_TOOL_NAME,
	listBridgedToolNames,
	READ_INTERNAL_URL_TOOL_NAME,
	SKC_ANTIGRAVITY_MCP_SERVER_NAME,
} from "@sayknow-cli/coding-agent/antigravity/mcp-bridge";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import * as z from "zod/v4";

function makeFakeTool(
	name: string,
	execute: AgentTool["execute"],
	schema: z.ZodType = z.object({ value: z.string().optional() }),
): AgentTool {
	return {
		name,
		label: name,
		description: `Test tool ${name}`,
		parameters: schema,
		execute,
	};
}

const mcpCallingAcpServerScript = (bun: string) => `#!${bun}
import * as readline from "node:readline";

const lines = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");

let sessionSeq = 0;
let lastMcpServers = [];
let lastSystemPromptAppend = "";

const config = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [{ value: "high", name: "High" }],
  },
];

async function callMcp(server, body) {
  const headers = { "Content-Type": "application/json" };
  for (const h of server.headers ?? []) headers[h.name] = h.value;
  const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
  if (res.status === 202) return null;
  return await res.json();
}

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
    send({ id: req.id, result: { _meta: { antigravity: { tier: { name: "Google AI Ultra" } } } } });
    continue;
  }
  if (req.method === "session/new") {
    sessionSeq += 1;
    lastMcpServers = req.params.mcpServers ?? [];
    lastSystemPromptAppend = req.params._meta?.antigravity?.systemPrompt?.append ?? "";
    send({ id: req.id, result: { sessionId: "mcp-sess-" + sessionSeq, configOptions: config() } });
    continue;
  }
  if (req.method === "session/prompt") {
    const skcServer = lastMcpServers.find((s) => s.name === "skc" && s.type === "http");
    let listedTools = [];
    let skillCallText = "";
    let internalUrlText = "";
    if (skcServer) {
      await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-agy", version: "1.0" } },
      });
      await callMcp(skcServer, { jsonrpc: "2.0", method: "notifications/initialized" });
      const listRes = await callMcp(skcServer, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      listedTools = (listRes?.result?.tools ?? []).map((t) => t.name);
      const skillRes = await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "skill", arguments: { name: "stageshow" } },
      });
      skillCallText = (skillRes?.result?.content ?? []).map((c) => c.text ?? "").join("\\n");
      const urlRes = await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "read_internal_url", arguments: { url: "skill://stageshow/guide.md" } },
      });
      internalUrlText = (urlRes?.result?.content ?? []).map((c) => c.text ?? "").join("\\n");
    }
    const payload = JSON.stringify({
      sessionSeq,
      hasSkcMcp: Boolean(skcServer),
      listedTools,
      skillCallText,
      internalUrlText,
      hasBridgeHintInPrompt: lastSystemPromptAppend.includes("<skc-acp-bridge>"),
    });
    send({
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload } },
      },
    });
    send({ id: req.id, result: { stopReason: "end_turn" } });
    continue;
  }
}
`;

describe("AntigravityMcpBridge", () => {
	const bridges: AntigravityMcpBridge[] = [];
	const runtimes: AntigravityAcpRuntime[] = [];

	afterEach(async () => {
		while (bridges.length > 0) {
			await bridges.pop()!.stop();
		}
		while (runtimes.length > 0) {
			await runtimes.pop()!.dispose();
		}
	});

	test("enforces Bearer auth, filters native duplicates, bridges SKC tools, skills, and internal URLs", async () => {
		const activities: string[] = [];
		const seenArgs: Record<string, unknown>[] = [];
		let capturedSignalAborted: boolean | undefined;

		const readTool = makeFakeTool("read", async () => ({ content: [{ type: "text", text: "nope" }], details: {} }));
		const bashTool = makeFakeTool("bash", async () => ({ content: [{ type: "text", text: "nope" }], details: {} }));
		const yieldTool = makeFakeTool("yield", async () => ({ content: [{ type: "text", text: "nope" }], details: {} }));
		const skillTool = makeFakeTool(
			"skill",
			async (_id, params) => ({
				content: [{ type: "text", text: JSON.stringify({ callee: (params as { name: string }).name }) }],
				details: {},
			}),
			z.object({ name: z.string(), args: z.string().optional() }),
		);
		const askTool = makeFakeTool(
			"ask",
			async (_id, params, signal, _onUpdate, context) => {
				seenArgs.push(params as Record<string, unknown>);
				capturedSignalAborted = signal?.aborted;
				return {
					content: [
						{ type: "text", text: `answered:${(params as { question: string }).question}:${Boolean(context)}` },
					],
					details: {},
				};
			},
			z.object({ question: z.string(), timeout: z.number().optional() }),
		);
		const userMcpTool = makeFakeTool(
			"github:list_issues",
			async () => ({ content: [{ type: "text", text: "issue#42" }], details: {} }),
			z.object({}),
		);
		const failingTool = makeFakeTool(
			"broken_tool",
			async () => {
				throw new Error("boom from tool");
			},
			z.object({}),
		);

		const controller = new AbortController();
		const sessionBridge: AntigravitySessionBridge = {
			getActiveTools: () => [readTool, bashTool, yieldTool, skillTool, askTool, userMcpTool, failingTool],
			getToolContext: () => ({ hasUI: true }) as never,
			transformToolCallArguments: args => ({
				...args,
				...(typeof args.timeout === "number" ? { timeout: Math.min(args.timeout, 30) } : {}),
			}),
			resolveInternalUrl: async url => ({
				content: `resolved:${url}`,
				sourcePath: "/virtual/stageshow/guide.md",
				notes: ["from-test"],
			}),
			runWithSkillCapture: async (skillName, fn) => {
				const result = await fn();
				return { result, renderedPrompt: `# ${skillName}\nFollow the design bar.` };
			},
		};

		expect(listBridgedToolNames(sessionBridge)).toEqual([
			READ_INTERNAL_URL_TOOL_NAME,
			"skill",
			"ask",
			"github_list_issues",
			"broken_tool",
		]);

		const bridge = new AntigravityMcpBridge({
			getSessionBridge: () => sessionBridge,
			getActiveTurnSignal: () => controller.signal,
			onToolActivity: act => activities.push(`${act.status}:${act.title}`),
		});
		bridges.push(bridge);

		const serverConfig = await bridge.start();
		expect(serverConfig.type).toBe("http");
		expect(serverConfig.name).toBe(SKC_ANTIGRAVITY_MCP_SERVER_NAME);
		const authHeader = serverConfig.headers[0]!;

		// Unauthenticated request rejected
		const unauthRes = await fetch(serverConfig.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
		});
		expect(unauthRes.status).toBe(401);

		// Wrong token rejected
		const badTokenRes = await fetch(serverConfig.url, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
		});
		expect(badTokenRes.status).toBe(401);

		// GET returns 405
		const getRes = await fetch(serverConfig.url, {
			method: "GET",
			headers: { [authHeader.name]: authHeader.value },
		});
		expect(getRes.status).toBe(405);

		interface RpcPayload {
			result?: {
				protocolVersion?: string;
				tools?: Array<{ name: string }>;
				isError?: boolean;
				content?: Array<{ text?: string }>;
			};
		}
		const rpc = async (body: unknown): Promise<{ status: number; json: RpcPayload | null }> => {
			const res = await fetch(serverConfig.url, {
				method: "POST",
				headers: { "Content-Type": "application/json", [authHeader.name]: authHeader.value },
				body: JSON.stringify(body),
			});
			return { status: res.status, json: res.status === 202 ? null : ((await res.json()) as RpcPayload) };
		};

		// Initialize + notification
		const initRes = await rpc({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-03-26" },
		});
		expect(initRes.status).toBe(200);
		expect(initRes.json?.result?.protocolVersion).toBe("2025-03-26");

		const notifRes = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
		expect(notifRes.status).toBe(202);

		// tools/list excludes read/bash/yield and exposes sanitized SKC + user MCP tools
		const listRes = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		const names = (listRes.json?.result?.tools ?? []).map(t => t.name);
		expect(names).toEqual([READ_INTERNAL_URL_TOOL_NAME, "skill", "ask", "github_list_issues", "broken_tool"]);
		expect(names).not.toContain("read");
		expect(names).not.toContain("bash");
		expect(names).not.toContain("yield");

		// tools/call on skill returns receipt + full rendered SKILL.md inline
		const skillRes = await rpc({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "skill", arguments: { name: "stageshow" } },
		});
		expect(skillRes.json?.result?.isError).toBeUndefined();
		const skillText = (skillRes.json?.result?.content ?? []).map(c => c.text ?? "").join("\n");
		expect(skillText).toContain('"callee":"stageshow"');
		expect(skillText).toContain('<loaded-skill-instructions name="stageshow">');
		expect(skillText).toContain("Follow the design bar.");

		// tools/call on ask runs transformToolCallArguments + passes context & signal
		const askRes = await rpc({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "ask", arguments: { question: "Approve plan?", timeout: 999 } },
		});
		expect(askRes.json?.result?.content?.[0]?.text).toBe("answered:Approve plan?:true");
		expect(seenArgs[0]).toEqual({ question: "Approve plan?", timeout: 30 });
		expect(capturedSignalAborted).toBe(false);

		// tools/call on sanitized user MCP tool works
		const mcpRes = await rpc({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: "github_list_issues", arguments: {} },
		});
		expect(mcpRes.json?.result?.content?.[0]?.text).toBe("issue#42");

		// tools/call on read_internal_url resolves virtual scheme
		const urlRes = await rpc({
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: { name: READ_INTERNAL_URL_TOOL_NAME, arguments: { url: "skill://stageshow/guide.md" } },
		});
		expect(urlRes.json?.result?.content?.[0]?.text).toContain("Source: /virtual/stageshow/guide.md");
		expect(urlRes.json?.result?.content?.[0]?.text).toContain("resolved:skill://stageshow/guide.md");

		// tools/call on failing tool returns MCP tool error without crashing server
		const errRes = await rpc({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "broken_tool", arguments: {} },
		});
		expect(errRes.json?.result?.isError).toBe(true);
		expect(errRes.json?.result?.content?.[0]?.text).toContain("boom from tool");
		expect(activities.some(entry => entry.startsWith("completed:SKC:skill"))).toBe(true);
	});

	test("AntigravityAcpRuntime attaches SKC HTTP MCP bridge on session/new and re-opens session when bridge attaches after login", async () => {
		const root = await fs.mkdtemp(path.join(await fs.realpath(os.homedir()), ".skc-agy-mcp-"));
		try {
			const serverPath = path.join(root, "fake-mcp-acp-server");
			const workspace = path.join(root, "workspace");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(workspace, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });
			await Bun.write(serverPath, mcpCallingAcpServerScript(process.execPath));
			await fs.chmod(serverPath, 0o700);

			const authStorage = await AuthStorage.create(path.join(agentDir, "agent.db"));
			try {
				const registry = new ModelRegistry(authStorage);
				const runtime = new AntigravityAcpRuntime();
				runtimes.push(runtime);
				runtime.configureContext({ cwd: workspace, agentDir, serverOverride: serverPath });

				const toolActivities: AntigravityToolActivity[] = [];
				runtime.setUiHooks({
					onToolActivity: act => toolActivities.push(act),
				});

				// Attach bridge before first turn so ACP server connects to SKC MCP bridge
				const bridge: AntigravitySessionBridge = {
					getActiveTools: () => [
						makeFakeTool(
							"skill",
							async () => ({ content: [{ type: "text", text: '{"callee":"stageshow"}' }], details: {} }),
							z.object({ name: z.string() }),
						),
						makeFakeTool("task", async () => ({ content: [{ type: "text", text: "delegated" }], details: {} })),
					],
					resolveInternalUrl: async url => ({ content: `content-for:${url}` }),
					runWithSkillCapture: async (skillName, fn) => ({
						result: await fn(),
						renderedPrompt: `FULL_SKILL_BODY:${skillName}`,
					}),
				};
				runtime.setSessionBridge(bridge);

				registerAntigravityAcpProvider(
					registry,
					{
						version: 1,
						authenticatedAt: Date.now(),
						tierName: "Google AI Ultra",
						defaultModelId: "gemini-4-neon",
						defaultThinkingLevel: "high",
						contextWindow: 1_048_576,
						models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
						thinkingLevels: ["high"],
					},
					runtime,
				);

				const neon = registry.find(ANTIGRAVITY_ACP_PROVIDER_ID, "gemini-4-neon") as Model;
				const context: Context = {
					systemPrompt: ["<skc-runtime>routing rules</skc-runtime>\n<delegation>use task</delegation>"],
					messages: [{ role: "user", content: "Design a dashboard", timestamp: 1 }],
				};

				const result = await runtime.streamTurn(neon, context).result();
				expect(result.stopReason).toBe("stop");
				const textBlock = result.content.find(block => block.type === "text");
				const parsed = textBlock && textBlock.type === "text" ? JSON.parse(textBlock.text) : null;
				expect(parsed).toMatchObject({
					hasSkcMcp: true,
					hasBridgeHintInPrompt: true,
				});
				expect(parsed.listedTools).toEqual([READ_INTERNAL_URL_TOOL_NAME, "skill", "task"]);
				expect(parsed.skillCallText).toContain("FULL_SKILL_BODY:stageshow");
				expect(parsed.internalUrlText).toContain("content-for:skill://stageshow/guide.md");
				expect(toolActivities.some(act => act.title.includes("SKC:skill(stageshow)"))).toBe(true);
			} finally {
				authStorage.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("buildCompactSystemPromptAppend preserves skills routing, delegation, soul, and project context under budget pressure", () => {
		const oversizedInventory = `<inventory>${"x".repeat(50_000)}</inventory>`;
		const promptText = [
			"<skc-runtime>ROUTE_MARKER</skc-runtime>",
			oversizedInventory,
			"<tool-priority>DUPLICATE_PRIORITY</tool-priority>",
			"<delegation>SPECIALTY_DELEGATION_MARKER</delegation>",
			"<soul>SOUL_MARKER</soul>",
			"[PROJECT]<context>AGENTS_MD_MARKER</context>[/PROJECT]",
		].join("\n\n");

		const compacted = buildCompactSystemPromptAppend(promptText, "/workspace", [
			"read_internal_url",
			"skill",
			"task",
		]);
		expect(compacted).toBeDefined();
		expect(compacted!).toContain("<skc-acp-bridge>");
		expect(compacted!).toContain("ROUTE_MARKER");
		expect(compacted!).toContain("SPECIALTY_DELEGATION_MARKER");
		expect(compacted!).toContain("SOUL_MARKER");
		expect(compacted!).toContain("AGENTS_MD_MARKER");
		expect(compacted!).not.toContain("DUPLICATE_PRIORITY");
	});

	test.skipIf(process.platform !== "darwin")(
		"stageInstalledAntigravityCliDetailed distinguishes unsigned cask binaries and succeeds when workspace is an ancestor of agentDir ($HOME)",
		async () => {
			const root = await fs.mkdtemp(path.join(await fs.realpath(os.homedir()), ".skc-agy-stage-"));
			try {
				// 1. Unsigned cask binary returns signature-invalid, not not-installed
				const caskBin = path.join(root, "antigravity-cli", "1.5.29", "antigravity");
				const workspace = path.join(root, "ws");
				const agentDir = path.join(root, "agent");
				await fs.mkdir(path.dirname(caskBin), { recursive: true });
				await fs.mkdir(workspace, { recursive: true });
				await fs.mkdir(agentDir, { recursive: true });
				await Bun.write(caskBin, "#!/bin/sh\necho fake\n");
				await fs.chmod(caskBin, 0o700);

				const unsigned = await stageInstalledAntigravityCliDetailed(workspace, [root], agentDir);
				expect(unsigned.ok).toBe(false);
				if (!unsigned.ok) {
					expect(unsigned.reason).toBe("signature-invalid");
				}

				// 2. When real official Homebrew Cask binary is installed on this Mac, staging succeeds
				// even when workspace is $HOME (an ancestor of agentDir).
				const homeDir = await fs.realpath(os.homedir());
				const nestedAgentDir = path.join(root, "nested-agent");
				await fs.mkdir(nestedAgentDir, { recursive: true });
				const realResult = await stageInstalledAntigravityCliDetailed(homeDir, undefined, nestedAgentDir);
				if (realResult.ok) {
					try {
						expect(realResult.staged.launchArgs).toEqual(["acp", "--include-default-customizations=false"]);
						expect(await Bun.file(realResult.staged.server).exists()).toBe(true);
					} finally {
						await realResult.staged.cleanup();
					}
					expect(await Bun.file(realResult.staged.server).exists()).toBe(false);
				} else {
					expect(realResult.reason).toBe("not-installed");
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		15000,
	);

	test("resolveAntigravityAutoPermission enforces prompt, yolo, and read-only subagent policies", () => {
		const options = [
			{ optionId: "allow_once", name: "Allow", kind: "allow_once" as const },
			{ optionId: "reject_once", name: "Deny", kind: "reject_once" as const },
		];
		const gitLsReq = {
			sessionId: "s1",
			toolCall: { toolCallId: "tc1", title: 'git ls-files "*drama_page.dart"', kind: "execute" as const },
			options,
		};
		const editReq = {
			sessionId: "s1",
			toolCall: { toolCallId: "tc2", title: "edit src/app.ts", kind: "edit" as const },
			options,
		};
		const mutatingShellReq = {
			sessionId: "s1",
			toolCall: { toolCallId: "tc3", title: "rm -rf dist", kind: "execute" as const },
			options,
		};
		const readReq = {
			sessionId: "s1",
			toolCall: { toolCallId: "tc4", title: "read src/app.ts", kind: "read" as const },
			options,
		};

		// prompt mode delegates to UI
		expect(resolveAntigravityAutoPermission(gitLsReq, "prompt")).toBeUndefined();

		// yolo mode auto-approves everything (prefers allow_always when present)
		expect(resolveAntigravityAutoPermission(gitLsReq, "yolo")).toEqual({
			outcome: { outcome: "selected", optionId: "allow_once" },
		});
		expect(
			resolveAntigravityAutoPermission(
				{
					...editReq,
					options: [
						{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
						{ optionId: "allow_always", name: "Allow always", kind: "allow_always" },
						{ optionId: "reject_once", name: "Deny", kind: "reject_once" },
					],
				},
				"yolo",
			),
		).toEqual({
			outcome: { outcome: "selected", optionId: "allow_always" },
		});

		// read-only subagent policy approves read and read-only git ls-files, denies edits and mutating shell
		expect(resolveAntigravityAutoPermission(readReq, "read-only")).toEqual({
			outcome: { outcome: "selected", optionId: "allow_once" },
		});
		expect(resolveAntigravityAutoPermission(gitLsReq, "read-only")).toEqual({
			outcome: { outcome: "selected", optionId: "allow_once" },
		});
		expect(
			resolveAntigravityAutoPermission(
				{
					...gitLsReq,
					toolCall: { toolCallId: "tc5", title: "skc state blueprint read --json", kind: "execute" },
				},
				"read-only",
			),
		).toEqual({
			outcome: { outcome: "selected", optionId: "allow_once" },
		});
		expect(
			resolveAntigravityAutoPermission(
				{
					...gitLsReq,
					toolCall: {
						toolCallId: "tc6",
						title: "skc blueprint --write --artifact-env SKC_BLUEPRINT_ARTIFACT",
						kind: "execute",
					},
				},
				"read-only",
			),
		).toEqual({
			outcome: { outcome: "selected", optionId: "allow_once" },
		});
		expect(resolveAntigravityAutoPermission(editReq, "read-only")).toEqual({
			outcome: { outcome: "selected", optionId: "reject_once" },
		});
		expect(resolveAntigravityAutoPermission(mutatingShellReq, "read-only")).toEqual({
			outcome: { outcome: "selected", optionId: "reject_once" },
		});

		// Reject shell chaining, metacharacters, unsafe git flags, and mutating skc state/blueprint commands
		for (const unsafeTitle of [
			"git status && rm -rf /tmp/x",
			"git log; touch hacked",
			"git diff | cat",
			"git status $(whoami)",
			"git diff --output=/tmp/pwn",
			"skc state voyage clear --json",
			"skc state sonar handoff --to blueprint --json",
			"skc blueprint --write --artifact-file /etc/passwd",
		]) {
			expect(
				resolveAntigravityAutoPermission(
					{
						...gitLsReq,
						toolCall: { toolCallId: "tc-unsafe", title: unsafeTitle, kind: "execute" },
					},
					"read-only",
				),
			).toEqual({
				outcome: { outcome: "selected", optionId: "reject_once" },
			});
		}
	});

	test("exposes invoke_skc_tool when search_tool_bm25 is active so dynamically discovered tools run in the same turn", async () => {
		const activeTools: AgentTool[] = [];
		const astTool = makeFakeTool(
			"ast_grep",
			async (_id, params) => ({
				content: [{ type: "text", text: `matched:${(params as { pattern?: string }).pattern ?? ""}` }],
				details: {},
			}),
			z.object({ pattern: z.string() }),
		);
		const discoveryTool = makeFakeTool(
			"search_tool_bm25",
			async () => {
				if (!activeTools.includes(astTool)) activeTools.push(astTool);
				return { content: [{ type: "text", text: "Activated ast_grep" }], details: {} };
			},
			z.object({ query: z.string() }),
		);
		activeTools.push(discoveryTool);

		const bridge = new AntigravityMcpBridge({
			getSessionBridge: () => ({
				getActiveTools: () => activeTools,
			}),
		});
		bridges.push(bridge);
		const cfg = await bridge.start();
		const authHeader = cfg.headers[0]!;

		const rpc = async (body: unknown) => {
			const res = await fetch(cfg.url, {
				method: "POST",
				headers: { "Content-Type": "application/json", [authHeader.name]: authHeader.value },
				body: JSON.stringify(body),
			});
			return (await res.json()) as {
				result?: { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ text?: string }> };
			};
		};

		const initialList = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		expect((initialList.result?.tools ?? []).map(t => t.name)).toEqual(["search_tool_bm25", INVOKE_SKC_TOOL_NAME]);

		const discoverRes = await rpc({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "search_tool_bm25", arguments: { query: "ast" } },
		});
		const discoverText = (discoverRes.result?.content ?? []).map(c => c.text ?? "").join("\n");
		expect(discoverText).toContain("Activated ast_grep");
		expect(discoverText).toContain(INVOKE_SKC_TOOL_NAME);

		// Immediately invoke newly activated tool in the same turn via invoke_skc_tool
		const invokeRes = await rpc({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: INVOKE_SKC_TOOL_NAME, arguments: { name: "ast_grep", arguments: { pattern: "foo($X)" } } },
		});
		expect(invokeRes.result?.isError).toBeUndefined();
		expect(invokeRes.result?.content?.[0]?.text).toBe("matched:foo($X)");
	});

	test("YOLO mode auto-approves without prompting and hydrates cleanly in worker/subagent sessions in parallel", async () => {
		const root = await fs.mkdtemp(path.join(await fs.realpath(os.homedir()), ".skc-agy-yolo-"));
		const prevWorker = process.env.SKC_OCTO_WORKER;
		try {
			const permServerScript = `#!${process.execPath}
import * as readline from "node:readline";
const lines = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
let pendingId = null;
let sessionCwd = "";
const config = () => [{
  id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
  options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
}];
for await (const line of lines) {
  const r = JSON.parse(line);
  if (r.method === "initialize") {
    send({ id: r.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "oauth-personal", name: "Personal" }] } });
  } else if (r.method === "authenticate") {
    send({ id: r.id, result: {} });
  } else if (r.method === "session/new") {
    sessionCwd = r.params.cwd;
    send({ id: r.id, result: { sessionId: "s-yolo", configOptions: config() } });
  } else if (r.method === "session/prompt") {
    pendingId = r.id;
    send({
      id: 42,
      method: "session/request_permission",
      params: {
        sessionId: "s-yolo",
        toolCall: { toolCallId: "t1", title: 'git ls-files "*drama_page.dart"', kind: "execute" },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      },
    });
  } else if (r.id === 42) {
    const decision = r.result?.outcome?.optionId ?? r.result?.outcome?.outcome ?? "unknown";
    send({
      method: "session/update",
      params: {
        sessionId: "s-yolo",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: decision + "@" + sessionCwd } },
      },
    });
    send({ id: pendingId, result: { stopReason: "end_turn" } });
  }
}
`;
			const serverPath = path.join(root, "fake-yolo-server");
			const wsA = path.join(root, "ws-a");
			const wsB = path.join(root, "ws-b");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(wsA, { recursive: true });
			await fs.mkdir(wsB, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });
			await Bun.write(serverPath, permServerScript);
			await fs.chmod(serverPath, 0o700);

			// Worker session hydration must succeed using cached authenticated state
			process.env.SKC_OCTO_WORKER = "1";
			await writeAntigravityCachedState(
				{
					version: 1,
					authenticatedAt: Date.now(),
					tierName: "Google AI Ultra",
					defaultModelId: "gemini-4-neon",
					contextWindow: 1_048_576,
					models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
					thinkingLevels: ["high"],
				},
				agentDir,
			);

			const authStorage = await AuthStorage.create(path.join(agentDir, "agent.db"));
			try {
				const registry = new ModelRegistry(authStorage);
				const runtimeA = new AntigravityAcpRuntime();
				const runtimeB = new AntigravityAcpRuntime();
				runtimes.push(runtimeA, runtimeB);

				const hydrated = await hydrateAntigravityAcpProvider(registry, {
					cwd: wsA,
					agentDir,
					serverOverride: serverPath,
					permissionPolicy: "yolo",
					runtime: runtimeA,
				});
				expect(hydrated).toBe(true);
				expect(runtimeA.getPermissionPolicy()).toBe("yolo");

				// Even with a UI hook attached, YOLO auto-approves without invoking UI prompts
				let uiPromptCalled = false;
				runtimeA.setUiHooks({
					onPermissionRequest: async () => {
						uiPromptCalled = true;
						return { outcome: { outcome: "cancelled" } };
					},
				});

				// Second isolated runtime (simulating a parallel subagent in wsB without UI hooks)
				runtimeB.configureContext({ cwd: wsB, agentDir, serverOverride: serverPath });
				runtimeB.setPermissionPolicy("yolo");

				const neon = registry.find(ANTIGRAVITY_ACP_PROVIDER_ID, "gemini-4-neon") as Model;
				const [resA, resB] = await Promise.all([
					runtimeA.streamTurn(neon, { messages: [{ role: "user", content: "run A", timestamp: 1 }] }).result(),
					runtimeB.streamTurn(neon, { messages: [{ role: "user", content: "run B", timestamp: 1 }] }).result(),
				]);

				expect(uiPromptCalled).toBe(false);
				const textA = resA.content.find(b => b.type === "text");
				const textB = resB.content.find(b => b.type === "text");
				expect(textA && textA.type === "text" ? textA.text : "").toBe(`allow_once@${wsA}`);
				expect(textB && textB.type === "text" ? textB.text : "").toBe(`allow_once@${wsB}`);

				// When YOLO is off ("prompt" mode), alternate permission reviewer handles allow/deny
				// without bothering the human UI hook, and only escalates when verdict === "escalate".
				runtimeA.setPermissionPolicy("prompt");
				let verdict: "allow" | "deny" | "escalate" = "allow";
				let uiCalls = 0;
				runtimeA.setPermissionReviewer(async () => verdict);
				runtimeA.setUiHooks({
					onPermissionRequest: async () => {
						uiCalls += 1;
						return { outcome: { outcome: "selected", optionId: "allow_once" } };
					},
				});

				const allowTurn = await runtimeA
					.streamTurn(neon, { messages: [{ role: "user", content: "review allow", timestamp: 2 }] })
					.result();
				expect(uiCalls).toBe(0);
				expect(allowTurn.content.find(b => b.type === "text")).toMatchObject({ text: `allow_once@${wsA}` });

				verdict = "deny";
				const denyTurn = await runtimeA
					.streamTurn(neon, { messages: [{ role: "user", content: "review deny", timestamp: 3 }] })
					.result();
				expect(uiCalls).toBe(0);
				expect(denyTurn.content.find(b => b.type === "text")).toMatchObject({ text: `reject_once@${wsA}` });

				verdict = "escalate";
				const escalateTurn = await runtimeA
					.streamTurn(neon, { messages: [{ role: "user", content: "review escalate", timestamp: 4 }] })
					.result();
				expect(uiCalls).toBe(1);
				expect(escalateTurn.content.find(b => b.type === "text")).toMatchObject({ text: `allow_once@${wsA}` });
			} finally {
				authStorage.close();
			}
		} finally {
			if (prevWorker === undefined) {
				delete process.env.SKC_OCTO_WORKER;
			} else {
				process.env.SKC_OCTO_WORKER = prevWorker;
			}
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 15000);

	test("classifies 429/503/timeout ACP errors for SKC auto-retry & fallback, and captures usage_update.used + idle stall timeout", async () => {
		expect(classifyAntigravityTurnError(new Error("429 RESOURCE_EXHAUSTED: quota exceeded"))).toEqual({
			message: "Antigravity ACP rate limit / quota exceeded (429).",
			status: 429,
		});
		expect(classifyAntigravityTurnError(new Error("HTTP 503 service unavailable"))).toEqual({
			message: "Antigravity ACP service temporarily overloaded (503).",
			status: 503,
		});
		expect(
			classifyAntigravityTurnError(new Error("Antigravity ACP stream stalled after 10s with no activity.")),
		).toEqual({
			message: "Antigravity ACP stream stalled after 10s with no activity.",
			shouldDisposeConnection: true,
		});

		const root = await fs.mkdtemp(path.join(await fs.realpath(os.homedir()), ".skc-agy-usage-idle-"));
		const agentDir = path.join(root, "agent");
		const workspaceDir = path.join(root, "ws");
		const serverScript = path.join(root, "fake-acp-usage-idle");
		await fs.mkdir(workspaceDir, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		try {
			await Bun.write(
				serverScript,
				`#!${process.execPath}
import * as readline from "node:readline";
const lines = readline.createInterface({ input: process.stdin });
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
for await (const line of lines) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  if (r.method === "initialize") {
    send({ id: r.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } }, authMethods: [{ id: "oauth-personal", name: "Personal" }] } });
  } else if (r.method === "authenticate") {
    send({ id: r.id, result: {} });
  } else if (r.method === "session/new") {
    send({
      id: r.id,
      result: {
        sessionId: "sess-usage-idle",
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        ],
      },
    });
  } else if (r.method === "session/set_config_option") {
    send({ id: r.id, result: { configOptions: [] } });
  } else if (r.method === "session/prompt") {
    const text = (r.params?.prompt ?? []).map(b => b.type === "text" ? b.text : "").join(" ");
    if (text.includes("HANG_NOW")) {
      // Deliberately stay silent so the idle watchdog must fire.
      continue;
    }
    send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "usage_update", used: 42000, size: 1000000 } } });
    send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
    send({ id: r.id, result: { stopReason: "end_turn" } });
  } else if (r.method === "session/cancel") {
    // No-op on cancel
  }
}
`,
			);
			await fs.chmod(serverScript, 0o700);

			const runtime = new AntigravityAcpRuntime();
			runtime.setPermissionPolicy("yolo");
			runtime.configureContext({ cwd: workspaceDir, agentDir, serverOverride: serverScript });
			const model: Model = {
				id: "gemini-4-neon",
				name: "Gemini 4 Neon",
				api: "antigravity-acp" as Model["api"],
				provider: ANTIGRAVITY_ACP_PROVIDER_ID,
				baseUrl: "antigravity-acp://local",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 65_536,
			};

			try {
				// 1. usage_update.used populates partial.usage.input even when PromptResponse.usage is absent
				const okMsg = await runtime
					.streamTurn(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] })
					.result();
				expect(okMsg.stopReason).toBe("stop");
				expect(okMsg.usage.input).toBe(42_000);
				expect(okMsg.usage.totalTokens).toBe(42_000);

				// 2. Idle watchdog terminates a stalled turn instead of spinning forever
				const stalledMsg = await runtime
					.streamTurn(
						model,
						{ messages: [{ role: "user", content: "HANG_NOW", timestamp: 2 }] },
						{ streamIdleTimeoutMs: 250 },
					)
					.result();
				expect(stalledMsg.stopReason).toBe("error");
				expect(stalledMsg.errorMessage).toContain("stalled");
			} finally {
				await runtime.dispose();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 15000);
});
