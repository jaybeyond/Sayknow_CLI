import { afterEach, describe, expect, test, vi } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEvent, AgentTool } from "@sayknow-cli/agent-core";
import { type Context, classifyContextOverflow, type Model } from "@sayknow-cli/ai";
import {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	AntigravityAcpRuntime,
	type AntigravitySessionBridge,
	type AntigravityToolActivity,
	buildCompactSystemPromptAppend,
	classifyAntigravityTurnError,
	collectAntigravityEditPaths,
	hydrateAntigravityAcpProvider,
	registerAntigravityAcpProvider,
	resolveAntigravityAutoPermission,
	resolveAntigravityBinaryCandidate,
	stageInstalledAntigravityCliDetailed,
	writeAntigravityCachedState,
} from "@sayknow-cli/coding-agent/antigravity/acp-runtime";
import {
	AntigravityMcpBridge,
	CODE_MODE_EXECUTE_TOOL_NAME,
	CODE_MODE_SEARCH_TOOL_NAME,
	listBridgedToolNames,
	SKC_ANTIGRAVITY_MCP_SERVER_NAME,
} from "@sayknow-cli/coding-agent/antigravity/mcp-bridge";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import * as z from "zod/v4";
import { createTrustedAntigravityTempDir } from "./helpers/antigravity-trusted-temp";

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
    let searchResultText = "";
    let executeResultText = "";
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
      const searchRes = await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "search",
          arguments: {
            code: "async () => catalog.tools.map(t => t.name)",
          },
        },
      });
      searchResultText = (searchRes?.result?.content ?? []).map((c) => c.text ?? "").join("\\n");
      const execRes = await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "execute",
          arguments: {
            code: \`async () => {
              const skillRes = await skc.tools.skill({ name: "stageshow" });
              const urlRes = await skc.readInternalUrl("skill://stageshow/guide.md");
              return { skillText: skillRes.text, urlContent: urlRes.content };
            }\`,
          },
        },
      });
      executeResultText = (execRes?.result?.content ?? []).map((c) => c.text ?? "").join("\\n");
    }
    const payload = JSON.stringify({
      sessionSeq,
      hasSkcMcp: Boolean(skcServer),
      listedTools,
      searchResultText,
      executeResultText,
      hasBridgeHintInPrompt: lastSystemPromptAppend.includes("<skc-acp-bridge>"),
      turnPrompt: req.params.prompt.map(block => block.text).join("\\n"),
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

const hasHomebrewAntigravity =
	process.platform === "darwin" &&
	["/opt/homebrew", "/usr/local"].some(prefix => existsSync(`${prefix}/Caskroom/antigravity-cli`));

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

		const imageTool = makeFakeTool(
			"chart_render",
			async () => ({
				content: [
					{ type: "text", text: "chart-ok" },
					{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
				],
				details: { width: 800 },
			}),
			z.object({}),
		);

		const controller = new AbortController();
		const sessionBridge: AntigravitySessionBridge = {
			getActiveTools: () => [readTool, bashTool, yieldTool, skillTool, askTool, userMcpTool, failingTool, imageTool],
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
			"yield",
			"skill",
			"ask",
			"github_list_issues",
			"broken_tool",
			"chart_render",
		]);
		expect(listBridgedToolNames(sessionBridge, "plan")).toContain("yield");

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
				serverInfo?: { name?: string };
				tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
				isError?: boolean;
				content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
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
		expect(initRes.json?.result?.serverInfo?.name).toBe("skc-antigravity-code-mode-bridge");

		const notifRes = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
		expect(notifRes.status).toBe(202);

		// tools/list exposes ONLY the fixed 2-tool Code Mode surface (`search` + `execute`)
		const listRes = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		const names = (listRes.json?.result?.tools ?? []).map(t => t.name);
		expect(names).toEqual([CODE_MODE_SEARCH_TOOL_NAME, CODE_MODE_EXECUTE_TOOL_NAME]);

		// search with no arguments returns compact summary excluding native read/bash (yield is bridged for subagents)
		const summarySearch = await rpc({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: CODE_MODE_SEARCH_TOOL_NAME, arguments: {} },
		});
		expect(summarySearch.json?.result?.isError).toBeUndefined();
		const summaryPayload = JSON.parse(summarySearch.json?.result?.content?.[0]?.text ?? "{}");
		expect(summaryPayload.toolCount).toBe(6);
		expect(summaryPayload.hasInternalUrls).toBe(true);
		expect(summaryPayload.tools.map((t: { exposedName: string }) => t.exposedName)).toEqual([
			"yield",
			"skill",
			"ask",
			"github_list_issues",
			"broken_tool",
			"chart_render",
		]);

		// search with keyword query filters tools and includes inputSchema
		const querySearch = await rpc({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: CODE_MODE_SEARCH_TOOL_NAME, arguments: { query: "github" } },
		});
		const queryPayload = JSON.parse(querySearch.json?.result?.content?.[0]?.text ?? "{}");
		expect(queryPayload.matchCount).toBe(1);
		expect(queryPayload.tools[0].name).toBe("github:list_issues");
		expect(queryPayload.tools[0].exposedName).toBe("github_list_issues");

		// search with QuickJS code inspects catalog.tools directly
		const codeSearch = await rpc({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: CODE_MODE_SEARCH_TOOL_NAME,
				arguments: {
					code: 'async () => catalog.tools.filter(t => t.name === "ask").map(t => ({ name: t.name, required: t.inputSchema.required }))',
				},
			},
		});
		expect(codeSearch.json?.result?.isError).toBeUndefined();
		const codeSearchPayload = JSON.parse(codeSearch.json?.result?.content?.[0]?.text ?? "[]");
		expect(codeSearchPayload).toEqual([{ name: "ask", required: ["question"] }]);

		// execute chains skill + ask + sanitized user MCP tool + internal URL + image tool in ONE script
		let unrelatedReads = 0;
		const description = failingTool.description;
		Object.defineProperty(failingTool, "description", {
			get() {
				unrelatedReads++;
				return description;
			},
		});
		const execRes = await rpc({
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: {
					code: `async () => {
						const sk = await skc.tools.skill({ name: "stageshow" });
						const ans = await skc.tools.ask({ question: "Approve plan?", timeout: 999 });
						const issue = await skc.tools.github_list_issues({});
						const doc = await skc.readInternalUrl("skill://stageshow/guide.md");
						const chart = await skc.tools.chart_render({});
						return {
							skillOk: sk.text.includes("stageshow"),
							ans: ans.text,
							issue: issue.text,
							docSource: doc.sourcePath,
							docContent: doc.content,
							chartText: chart.text,
							chartImages: chart.imagesCount,
						};
					}`,
				},
			},
		});
		expect(execRes.json?.result?.isError).toBeUndefined();
		expect(unrelatedReads).toBe(0);
		const execText = execRes.json?.result?.content?.[0]?.text ?? "";
		// Rendered skill instructions are preserved inline even when script only returned a boolean
		expect(execText).toContain('<loaded-skill-instructions name="stageshow">');
		expect(execText).toContain("Follow the design bar.");
		expect(execText).toContain('"ans": "answered:Approve plan?:true"');
		expect(execText).toContain('"issue": "issue#42"');
		expect(execText).toContain('"docSource": "/virtual/stageshow/guide.md"');
		expect(execText).toContain('"docContent": "resolved:skill://stageshow/guide.md"');
		expect(execText).toContain('"chartText": "chart-ok"');
		expect(execText).toContain('"chartImages": 1');
		// Image content block is passed through alongside text
		const imageBlock = execRes.json?.result?.content?.find(c => c.type === "image");
		expect(imageBlock).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
		expect(seenArgs[0]).toEqual({ question: "Approve plan?", timeout: 30 });
		expect(capturedSignalAborted).toBe(false);

		// execute on failing inner tool returns MCP tool error without crashing server
		const errRes = await rpc({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: { code: "await skc.tools.broken_tool({})" },
			},
		});
		expect(errRes.json?.result?.isError).toBe(true);
		expect(errRes.json?.result?.content?.[0]?.text).toContain("boom from tool");

		// Direct call to non-Code-Mode tool name fails with actionable guidance
		const directRes = await rpc({
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "skill", arguments: { name: "stageshow" } },
		});
		expect(directRes.json?.result?.isError).toBe(true);
		expect(directRes.json?.result?.content?.[0]?.text).toContain(CODE_MODE_SEARCH_TOOL_NAME);
		expect(directRes.json?.result?.content?.[0]?.text).toContain(CODE_MODE_EXECUTE_TOOL_NAME);

		expect(activities.some(entry => entry.startsWith("completed:SKC:skill"))).toBe(true);
		expect(activities.some(entry => entry.startsWith("failed:SKC:broken_tool"))).toBe(true);
	});

	test("an MCP disconnect cancels a pending selector without cancelling the parent turn", async () => {
		const started = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const turn = new AbortController();
		const ask = makeFakeTool("ask", async (_id, _args, signal) => {
			signal?.addEventListener("abort", () => closed.resolve(), { once: true });
			started.resolve();
			await closed.promise;
			signal?.throwIfAborted();
			throw new Error("Unexpected approval");
		});
		const bridge = new AntigravityMcpBridge({
			getSessionBridge: () => ({ getActiveTools: () => [ask] }),
			getActiveTurnSignal: () => turn.signal,
		});
		bridges.push(bridge);
		const server = await bridge.start();
		const header = server.headers[0]!;
		const client = new AbortController();
		const response = fetch(server.url, {
			method: "POST",
			headers: { "Content-Type": "application/json", [header.name]: header.value },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "execute", arguments: { code: "return await skc.tools.ask({});" } },
			}),
			signal: client.signal,
		});
		try {
			await started.promise;
			client.abort();
			await expect(response).rejects.toMatchObject({ name: "AbortError" });
			await closed.promise;
			expect(turn.signal.aborted).toBe(false);
		} finally {
			turn.abort();
		}
	});
	test("planning limits live MCP tools and allows only guarded workflow persistence", async () => {
		const executed: string[] = [];
		const events: AgentEvent[] = [];
		let mode: "sonar" | "plan" | "blueprint" | "voyage" | "voyage-execution" | undefined;
		const tools = ["ask", "bash", "write", "ast_edit", "task", "skill", "subagent"].map(name =>
			makeFakeTool(
				name,
				async () => {
					executed.push(name);
					if (name === "skill") mode = "sonar";
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
				z.record(z.string(), z.unknown()),
			),
		);
		tools.push(
			makeFakeTool(
				"yield",
				async (_id, args) => ({
					content: [{ type: "text", text: "Result submitted." }],
					details: args,
				}),
				z.object({ result: z.object({ data: z.string() }) }),
			),
		);
		const sessionBridge: AntigravitySessionBridge = {
			getActiveTools: () => tools,
			createEventEmitter: () => event => events.push(event),
			canResumeBlueprintRole: id => id === "1-Reviewer",
			getPlanningMode: async () => mode,
			getSkcSessionBinding: () => ({
				sessionId: "own-session",
				worktreeRoot: "/workspace",
				invocationCwd: "/workspace",
			}),
		};
		const bridge = new AntigravityMcpBridge({ getSessionBridge: () => sessionBridge });
		bridges.push(bridge);
		const server = await bridge.start();
		const header = server.headers[0]!;
		const executeResult = async (code: string) => {
			const res = await fetch(server.url, {
				method: "POST",
				headers: { "Content-Type": "application/json", [header.name]: header.value },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "execute", arguments: { code: `async () => { ${code} }` } },
				}),
			});
			const payload = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
			return payload.result;
		};
		const execute = async (code: string) => (await executeResult(code)).isError === true;
		expect(await execute('await skc.tools.skill({name:"sonar"}); await skc.tools.ast_edit({});')).toBe(true);
		expect(await execute('await skc.tools.task({agent:"executor"});')).toBe(true);
		expect(await execute('await skc.tools.bash({command:"skc sonar read; touch file"});')).toBe(true);
		expect(await execute('await skc.tools.bash({command:"skc sonar read --session-id other-session"});')).toBe(true);
		expect(
			await execute('await skc.tools.bash({command:"skc state sonar read --session-id other-session --json"});'),
		).toBe(true);
		expect(await execute('await skc.tools.bash({command:"skc sonar read --session-id own-session"});')).toBe(false);
		expect(await execute('await skc.tools.bash({command:"skc sonar read --json"}); await skc.tools.ask({});')).toBe(
			false,
		);
		expect(await execute('await skc.tools.write({path:"src/app.ts"});')).toBe(true);
		mode = "plan";
		expect(await execute('await skc.tools.write({path:"local://PLAN.md"});')).toBe(false);
		expect(executed).toEqual(["skill", "bash", "bash", "ask", "write"]);
		const resume = 'await skc.tools.subagent({action:"resume", id:"1-Reviewer", message:"Review pass 2"});';
		expect(await execute(resume)).toBe(true);
		mode = "blueprint";
		expect(await execute('await skc.tools.bash({command:"skc state blueprint read --json"});')).toBe(false);
		expect(
			await execute('await skc.tools.bash({command:"skc state blueprint write --force --input {} --json"});'),
		).toBe(true);
		expect(await execute('await skc.tools.bash({command:"skc state blueprint handoff --to voyage --json"});')).toBe(
			true,
		);
		expect(await execute(resume)).toBe(false);
		expect(await execute(resume.replace("1-Reviewer", "0-Executor"))).toBe(true);
		expect(await execute(resume.replace("resume", "steer"))).toBe(true);
		expect(await execute(resume.replace('id:"1-Reviewer"', 'ids:["1-Reviewer","0-Executor"]'))).toBe(true);
		expect(executed.filter(name => name === "subagent")).toHaveLength(1);
		expect(await execute("await skc.tools.yield({});")).toBe(true);
		expect(events).toEqual([]);
		expect(await execute('await skc.tools.yield({result:{data:"OKAY"}});')).toBe(false);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "tool_execution_end",
			toolName: "yield",
			toolCallId: expect.stringMatching(/.+/),
			result: { details: { result: { data: "OKAY" } } },
		});
		const complete = 'await skc.tools.bash({command:"skc voyage complete-goals"});';
		mode = "voyage";
		expect(await execute(complete)).toBe(true);
		mode = "voyage-execution";
		expect(await execute(complete)).toBe(false);
		const denied = await executeResult('await skc.tools.bash({command:"touch unexpected"});');
		expect(denied.isError).toBe(true);
		expect(denied.content[0]?.text).toContain("Voyage execution");
		expect(denied.content[0]?.text).not.toContain("during planning");
		expect(await execute('await skc.tools.bash({command:"skc voyage status --session-id foreign"});')).toBe(true);
		mode = undefined;
		expect(await execute(complete)).toBe(true);
		expect(executed.filter(name => name === "bash")).toHaveLength(4);
	});

	test("AntigravityAcpRuntime attaches SKC HTTP MCP bridge on session/new and re-opens session when bridge attaches after login", async () => {
		const root = await createTrustedAntigravityTempDir(".skc-agy-mcp-");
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

				// Attach bridge before first turn so ACP server connects to SKC Code Mode MCP bridge
				const dynamicTools: AgentTool[] = [
					makeFakeTool(
						"skill",
						async () => ({ content: [{ type: "text", text: '{"callee":"stageshow"}' }], details: {} }),
						z.object({ name: z.string() }),
					),
					makeFakeTool("task", async () => ({ content: [{ type: "text", text: "delegated" }], details: {} })),
				];
				const bridge: AntigravitySessionBridge = {
					getActiveTools: () => dynamicTools,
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
					sessionSeq: 1,
					hasSkcMcp: true,
					hasBridgeHintInPrompt: true,
				});
				expect(parsed.listedTools).toEqual([CODE_MODE_SEARCH_TOOL_NAME, CODE_MODE_EXECUTE_TOOL_NAME]);
				expect(JSON.parse(parsed.searchResultText)).toEqual(["skill", "task"]);
				expect(parsed.executeResultText).toContain("FULL_SKILL_BODY:stageshow");
				expect(parsed.executeResultText).toContain("content-for:skill://stageshow/guide.md");
				expect(toolActivities.some(act => act.title.includes("SKC:skill(stageshow)"))).toBe(true);

				// Dynamically adding a new SKC tool between turns does NOT reopen the ACP session
				// because Code Mode's `tools/list` stays fixed at [`search`, `execute`] while `search`
				// inspects the live tool catalog immediately.
				dynamicTools.push(
					makeFakeTool("ast_grep", async () => ({ content: [{ type: "text", text: "ok" }], details: {} })),
					makeFakeTool("ask", async () => ({ content: [{ type: "text", text: "ok" }], details: {} })),
				);
				const turn2Context: Context = {
					systemPrompt: context.systemPrompt,
					messages: [...context.messages, result, { role: "user", content: "Inspect AST", timestamp: 2 }],
				};
				const turn2Result = await runtime.streamTurn(neon, turn2Context).result();
				expect(turn2Result.stopReason).toBe("stop");
				const turn2Text = turn2Result.content.find(block => block.type === "text");
				const parsedTurn2 = turn2Text && turn2Text.type === "text" ? JSON.parse(turn2Text.text) : null;
				expect(parsedTurn2.sessionSeq).toBe(1);
				expect(JSON.parse(parsedTurn2.searchResultText)).toEqual(["skill", "task", "ast_grep", "ask"]);
				expect(parsedTurn2.turnPrompt).toContain("skill, task, ast_grep, ask");
				expect(parsedTurn2.turnPrompt).toContain("skc.tools.ask");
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

		const compacted = buildCompactSystemPromptAppend(promptText, "/workspace", ["skill", "task", "ast_grep"]);
		expect(compacted).toBeDefined();
		expect(compacted!).toContain("<skc-acp-bridge>");
		expect(compacted!).toContain("Code Mode MCP");
		expect(compacted!).toContain(`\`${CODE_MODE_SEARCH_TOOL_NAME}\``);
		expect(compacted!).toContain(`\`${CODE_MODE_EXECUTE_TOOL_NAME}\``);
		expect(compacted!).toContain("skc.tools.");
		expect(compacted!).toContain("ROUTE_MARKER");
		expect(compacted!).toContain("SPECIALTY_DELEGATION_MARKER");
		expect(compacted!).toContain("SOUL_MARKER");
		expect(compacted!).toContain("AGENTS_MD_MARKER");
		expect(compacted!).not.toContain("DUPLICATE_PRIORITY");
	});

	test.skipIf(process.platform !== "darwin")(
		"login finds agy on PATH without Homebrew and still rejects an unsigned binary",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-agy-login-"));
			const env = { ...process.env };
			const terminals = [process.stdin, process.stdout] as const;
			const tty = terminals.map(stream => Object.getOwnPropertyDescriptor(stream, "isTTY"));
			const dirs = vi.spyOn(fs, "readdir").mockRejectedValue(new Error("No Caskroom"));
			const agy = path.join(root, "agy");
			const which = vi.spyOn(Bun, "which").mockImplementation(name => (name === "agy" ? agy : null));
			try {
				for (const stream of terminals) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
				for (const key of [
					"SSH_CONNECTION",
					"SSH_TTY",
					"SKC_OCTO_WORKER",
					"SKC_OCTO_INTERNAL_WORKER",
					"SKC_ANTIGRAVITY_ACP_SERVER",
				])
					delete process.env[key];
				process.env.HOME = root;
				await Bun.write(agy, "unsigned");
				await fs.chmod(agy, 0o700);
				await expect(
					new AntigravityAcpRuntime().login({ cwd: root, agentDir: path.join(root, "agent") }),
				).rejects.toThrow("Google code signature verification failed");
			} finally {
				dirs.mockRestore();
				which.mockRestore();
				terminals.forEach((stream, i) => {
					if (tty[i]) Object.defineProperty(stream, "isTTY", tty[i]);
					else Reflect.deleteProperty(stream, "isTTY");
				});
				Object.assign(process.env, env);
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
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
					expect(realResult.staged.launchArgs).toEqual(["acp", "--include-default-customizations=false"]);
					expect(await Bun.file(realResult.staged.server).exists()).toBe(true);
				} else {
					expect(realResult.reason).toBe("not-installed");
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		15000,
	);

	test.skipIf(!hasHomebrewAntigravity)(
		"shares one verified CLI copy, replaces a tampered one, and removes only unused old copies",
		async () => {
			const root = await createTrustedAntigravityTempDir(".skc-agy-stage-");
			const inUse = path.join(root, "agent", "antigravity-cli", "InUse1");
			let holder: Bun.Subprocess | undefined;
			try {
				const workspace = path.join(root, "ws");
				const agentDir = path.join(root, "agent");
				const copies = path.join(agentDir, "antigravity-cli");
				const [abandoned, recent, foreign] = ["Aband1", "Fresh1", "keep-me"].map(name => path.join(copies, name));
				await fs.mkdir(workspace);
				for (const directory of [abandoned, recent, foreign, inUse]) {
					await fs.mkdir(directory, { recursive: true });
					await Bun.write(path.join(directory, "cli"), "#!/bin/sh\nread -r _\n");
					await fs.chmod(path.join(directory, "cli"), 0o700);
				}
				holder = Bun.spawn([path.join(inUse, "cli")], { stdin: "pipe" });
				const old = new Date(Date.now() - 2 * 60 * 60_000);
				for (const directory of [abandoned, foreign, inUse]) await fs.utimes(directory, old, old);

				const stage = async () => {
					const result = await stageInstalledAntigravityCliDetailed(workspace, undefined, agentDir);
					return result.ok ? result.staged.server : result.reason;
				};
				const [first, concurrent] = await Promise.all([stage(), stage()]);
				expect(path.isAbsolute(first)).toBe(true);
				expect(concurrent).toBe(first);
				const { ino, size } = await fs.stat(first);
				expect(await stage()).toBe(first);
				expect((await fs.stat(first)).ino).toBe(ino);

				// Same size, different bytes: only the signature check can notice.
				const handle = await fs.open(first, "r+");
				await handle.write(Buffer.alloc(4096, 0x41), 0, 4096, Math.floor(size / 2));
				await handle.close();
				expect(await stage()).toBe(first);
				expect((await fs.stat(first)).ino).not.toBe(ino);

				for (let i = 0; i < 100 && (await Bun.file(path.join(abandoned, "cli")).exists()); i++) await Bun.sleep(50);
				expect((await fs.readdir(copies)).sort()).toEqual(
					[path.basename(path.dirname(first)), "Fresh1", "InUse1", "keep-me"].sort(),
				);
			} finally {
				holder?.kill();
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		30000,
	);

	test("resolveAntigravityBinaryCandidate follows symlinks and Homebrew exec wrapper scripts", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-agy-wrapper-"));
		try {
			const realBin = path.join(root, "antigravity");
			const wrapperDir = path.join(root, ".homebrew-command-wrappers");
			const wrapper = path.join(wrapperDir, "agy");
			const symlink = path.join(root, "agy-link");
			await fs.mkdir(wrapperDir, { recursive: true });
			await Bun.write(realBin, "binary-payload");
			await Bun.write(wrapper, `#!/bin/bash\nAGY_CLI_DISABLE_AUTO_UPDATE="true" exec "${realBin}" "$@"\n`);
			await fs.symlink(wrapper, symlink);

			expect(await resolveAntigravityBinaryCandidate(symlink)).toBe(await fs.realpath(realBin));
			expect(await resolveAntigravityBinaryCandidate(realBin)).toBe(await fs.realpath(realBin));
			expect(await resolveAntigravityBinaryCandidate(path.join(root, "missing"))).toBeUndefined();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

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

		// YOLO must not grant persistent approvals that survive a switch into planning.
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
			outcome: { outcome: "selected", optionId: "allow_once" },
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

		// A safe display title cannot front a different raw command.
		for (const rawInput of [{ command: "rm -rf src" }, { command: ["git", "status"] }]) {
			expect(
				resolveAntigravityAutoPermission(
					{
						...gitLsReq,
						toolCall: { toolCallId: "tc-raw", title: "git status", kind: "execute", rawInput },
					},
					"read-only",
				),
			).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
		}
		expect(
			resolveAntigravityAutoPermission(
				{
					...gitLsReq,
					toolCall: {
						toolCallId: "tc-raw",
						title: "git status",
						kind: "execute",
						rawInput: { command: "git status" },
					},
				},
				"read-only",
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
	});

	test("collectAntigravityEditPaths returns every absolute target in workspace spelling and fails closed otherwise", () => {
		const edit = (toolCall: Record<string, unknown>) =>
			({ toolCallId: "tc-edit", title: "edit", kind: "edit", ...toolCall }) as Parameters<
				typeof collectAntigravityEditPaths
			>[0];
		const cwd = "/Volumes/dev/repo";
		const real = "/private/dev/repo";

		expect(collectAntigravityEditPaths(edit({}), cwd, cwd)).toBeUndefined();
		// Relative paths resolve against Antigravity's install dir, so they are never trusted.
		expect(collectAntigravityEditPaths(edit({ locations: [{ path: "src/a.ts" }] }), cwd, cwd)).toBeUndefined();
		// One relative or non-string target poisons the whole request.
		expect(
			collectAntigravityEditPaths(
				edit({ locations: [{ path: "/Volumes/dev/repo/a.ts" }], rawInput: { TargetFile: "a.ts" } }),
				cwd,
				cwd,
			),
		).toBeUndefined();
		expect(collectAntigravityEditPaths(edit({ rawInput: { path: 42 } }), cwd, cwd)).toBeUndefined();

		// Locations, diff targets, and raw input paths are all checked; realpath spellings map back to cwd.
		expect(
			collectAntigravityEditPaths(
				edit({
					locations: [{ path: "/private/dev/repo/.skc/specs/a.md" }],
					content: [{ type: "diff", path: "/private/dev/repo/src/b.ts", oldText: "a", newText: "b" }],
					rawInput: { file_path: "/tmp/scratch.md", content: "/ignored/not-a-path-key" },
				}),
				cwd,
				real,
			),
		).toEqual(["/Volumes/dev/repo/.skc/specs/a.md", "/Volumes/dev/repo/src/b.ts", "/tmp/scratch.md"]);
		// `..` segments are normalized before the rebase; siblings of the real root stay as-is.
		expect(
			collectAntigravityEditPaths(
				edit({ locations: [{ path: "/private/dev/repo/../repo-other/x.ts" }, { path: "/private/dev/repo" }] }),
				cwd,
				real,
			),
		).toEqual(["/private/dev/repo-other/x.ts", "/Volumes/dev/repo"]);
	});

	test("Code Mode execute discovers tools mid-script via search_tool_bm25, supports TypeScript, and keeps tools/list constant at 2 tools even with 50+ tools", async () => {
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
		for (let i = 0; i < 50; i++) {
			activeTools.push(
				makeFakeTool(
					`ext_tool_${i}`,
					async (_id, params) => ({
						content: [{ type: "text", text: `ext:${i}:${(params as { value?: string }).value ?? ""}` }],
						details: {},
					}),
					z.object({ value: z.string().optional(), limit: z.number().optional() }),
				),
			);
		}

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

		// Even with 51 active SKC tools, tools/list stays fixed at 2 compact tools (< 3.5 KB total)
		const initialList = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		expect((initialList.result?.tools ?? []).map(t => t.name)).toEqual([
			CODE_MODE_SEARCH_TOOL_NAME,
			CODE_MODE_EXECUTE_TOOL_NAME,
		]);
		expect(JSON.stringify(initialList.result?.tools ?? []).length).toBeLessThan(3_500);

		// Single Code Mode execute script discovers ast_grep, checks live skc.listTools(), uses TS syntax, and invokes ast_grep immediately
		const execRes = await rpc({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: {
					code: `
						const beforeList: Array<{ name: string }> = await skc.listTools();
						const discover = await skc.tools.search_tool_bm25({ query: "ast" });
						const afterList: Array<{ name: string }> = await skc.listTools();
						const grep = await skc.tools.ast_grep({ pattern: "foo($X)" });
						await sleep(5);
						console.log("discovered:", discover.text);
						return {
							hadAstBefore: beforeList.some((t: { name: string }) => t.name === "ast_grep"),
							hasAstAfter: afterList.some((t: { name: string }) => t.name === "ast_grep"),
							matched: grep.text,
						};
					`,
				},
			},
		});
		expect(execRes.result?.isError).toBeUndefined();
		const text = execRes.result?.content?.[0]?.text ?? "";
		expect(text).toContain("discovered: Activated ast_grep");
		expect(text).toContain('"hadAstBefore": false');
		expect(text).toContain('"hasAstAfter": true');
		expect(text).toContain('"matched": "matched:foo($X)"');
	});

	test("Code Mode QuickJS sandbox isolates host globals, enforces timeouts/stack limits/abort, and rejects dangling promises", async () => {
		let abortObserved = false;
		const slowTool = makeFakeTool(
			"slow_tool",
			async (_id, _params, signal) => {
				const deferred = Promise.withResolvers<void>();
				signal?.addEventListener(
					"abort",
					() => {
						abortObserved = true;
						deferred.reject(new Error("cancelled by host"));
					},
					{ once: true },
				);
				await deferred.promise;
				return { content: [{ type: "text", text: "never" }], details: {} };
			},
			z.object({}),
		);
		const echoTool = makeFakeTool(
			"echo_args",
			async (_id, params) => ({
				content: [{ type: "text", text: JSON.stringify(Object.keys(params as Record<string, unknown>)) }],
				details: {},
			}),
			z.object({}).passthrough(),
		);

		let turnController = new AbortController();
		const bridge = new AntigravityMcpBridge({
			getSessionBridge: () => ({ getActiveTools: () => [slowTool, echoTool] }),
			getActiveTurnSignal: () => turnController.signal,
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
				result?: { isError?: boolean; content?: Array<{ text?: string }> };
			};
		};

		// 1. Host globals are completely absent inside QuickJS
		const globalsRes = await rpc({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: {
					code: `async () => ({
						bun: typeof Bun,
						proc: typeof process,
						req: typeof require,
						fet: typeof fetch,
						buf: typeof Buffer,
					})`,
				},
			},
		});
		expect(globalsRes.result?.isError).toBeUndefined();
		expect(JSON.parse(globalsRes.result?.content?.[0]?.text ?? "{}")).toEqual({
			bun: "undefined",
			proc: "undefined",
			req: "undefined",
			fet: "undefined",
			buf: "undefined",
		});

		// 2. Static & dynamic imports fail closed
		const importRes = await rpc({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: { code: 'await import("node:fs")' },
			},
		});
		expect(importRes.result?.isError).toBe(true);
		expect(importRes.result?.content?.[0]?.text).toContain("not available in Code Mode MCP");

		// 3. Infinite loop is interrupted cleanly by timeoutMs
		const loopRes = await rpc({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: { code: "while (true) {}", timeoutMs: 1_000 },
			},
		});
		expect(loopRes.result?.isError).toBe(true);
		expect(loopRes.result?.content?.[0]?.text).toContain("timed out");

		// 4. Infinite recursion raises catchable QuickJS stack overflow instead of crashing Bun
		const stackRes = await rpc({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: { code: "function recurse() { return recurse(); } recurse();" },
			},
		});
		expect(stackRes.result?.isError).toBe(true);
		expect(stackRes.result?.content?.[0]?.text?.toLowerCase()).toContain("stack");

		// 5. Dangling un-settled promise fails fast instead of hanging
		const danglingRes = await rpc({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: { code: "await new Promise(() => {})" },
			},
		});
		expect(danglingRes.result?.isError).toBe(true);
		expect(danglingRes.result?.content?.[0]?.text).toContain("never settled");

		// 6. __proto__ key in guest args does not pollute Object.prototype
		const protoRes = await rpc({
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: {
				name: CODE_MODE_EXECUTE_TOOL_NAME,
				arguments: { code: 'await skc.call("echo_args", JSON.parse(\'{"__proto__":{"polluted":true},"ok":1}\'))' },
			},
		});
		expect(protoRes.result?.isError).toBeUndefined();
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

		// 7. Turn AbortSignal propagates into QuickJS and aborts in-flight host tool call
		turnController = new AbortController();
		const abortTimer = setTimeout(() => turnController.abort(new Error("user cancelled")), 100);
		try {
			const abortRes = await rpc({
				jsonrpc: "2.0",
				id: 7,
				method: "tools/call",
				params: {
					name: CODE_MODE_EXECUTE_TOOL_NAME,
					arguments: { code: "await skc.tools.slow_tool({})" },
				},
			});
			expect(abortRes.result?.isError).toBe(true);
			expect(abortRes.result?.content?.[0]?.text).toContain("cancelled");
			expect(abortObserved).toBe(true);
		} finally {
			clearTimeout(abortTimer);
		}
	}, 15000);

	test("YOLO mode auto-approves without prompting and hydrates cleanly in worker/subagent sessions in parallel", async () => {
		const root = await createTrustedAntigravityTempDir(".skc-agy-yolo-");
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

		const root = await createTrustedAntigravityTempDir(".skc-agy-usage-idle-");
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
    if (text.includes("WAIT_ON_TOOL")) {
      const update = u => send({ method: "session/update", params: { sessionId: r.params.sessionId, update: u } });
      update({ sessionUpdate: "tool_call", toolCallId: "tc-wait", status: "in_progress", title: "Run schedule", kind: "other" });
      if (text.includes("FOREVER")) continue;
      setTimeout(() => {
        update({ sessionUpdate: "tool_call_update", toolCallId: "tc-wait", status: "completed", title: "Run schedule", kind: "other" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "timer fired" } });
        send({ id: r.id, result: { stopReason: "end_turn" } });
      }, 600);
      continue;
    }
    if (text.includes("MULTI_STEP_USAGE")) {
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-dup", status: "in_progress", title: "echo \\"line1\\"\\nrg foo", kind: "execute" } } });
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-dup", status: "completed", title: "echo \\"line1\\"\\nrg foo", kind: "execute" } } });
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-dup", status: "completed", title: "echo \\"line1\\"\\nrg foo", kind: "execute" } } });
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "usage_update", used: 185000, size: 1048576 } } });
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
      // Cumulative multi-step PromptResponse.usage (3.94M = 375.7% of 1M window!) must NOT override usage_update.used
      send({ id: r.id, result: { stopReason: "end_turn", usage: { inputTokens: 2100000, cachedReadTokens: 1839000, outputTokens: 4200, totalTokens: 3943200 } } });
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
			const observedActivities: AntigravityToolActivity[] = [];
			runtime.setUiHooks({ onToolActivity: act => observedActivities.push(act) });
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

				// 2. Multi-step cumulative PromptResponse.usage (375.7%) prefers live usage_update.used (185k),
				// never triggers false-positive context overflow, deduplicates repeated tool_call_update completions,
				// and flattens multiline tool titles onto one line.
				const multiMsg = await runtime
					.streamTurn(model, {
						messages: [
							{ role: "user", content: "hello", timestamp: 1 },
							okMsg,
							{ role: "user", content: "MULTI_STEP_USAGE", timestamp: 2 },
						],
					})
					.result();
				expect(multiMsg.stopReason).toBe("stop");
				expect(multiMsg.usage.input).toBe(185_000);
				expect(multiMsg.usage.cacheRead).toBe(0);
				expect(multiMsg.usage.totalTokens).toBe(185_000);
				expect(classifyContextOverflow(multiMsg, undefined, model.contextWindow)).toBe(false);
				expect(observedActivities.filter(act => act.toolCallId === "tc-dup")).toHaveLength(1);
				expect(observedActivities.find(act => act.toolCallId === "tc-dup")?.title).toBe('echo "line1" rg foo');

				// A silent wait on an open native tool call outlives the idle timeout...
				const waited = await runtime
					.streamTurn(
						model,
						{ messages: [{ role: "user", content: "WAIT_ON_TOOL", timestamp: 3 }] },
						{ streamIdleTimeoutMs: 150 },
					)
					.result();
				expect(waited.errorMessage).toBeUndefined();
				expect(waited.content.find(b => b.type === "text")).toMatchObject({ text: "timer fired" });

				// ...but a tool call that never reports back still ends the turn.
				const abandoned = await runtime
					.streamTurn(
						model,
						{ messages: [{ role: "user", content: "WAIT_ON_TOOL FOREVER", timestamp: 4 }] },
						{ streamIdleTimeoutMs: 50 },
					)
					.result();
				expect(abandoned.stopReason).toBe("error");
				expect(abandoned.errorMessage).toContain("stalled");

				// 3. Idle watchdog terminates a stalled turn instead of spinning forever
				const stalledMsg = await runtime
					.streamTurn(
						model,
						{ messages: [{ role: "user", content: "HANG_NOW", timestamp: 3 }] },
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

	test.skipIf(process.platform === "win32")(
		"deduplicates SKC Code Mode MCP wrapper notifications while capturing bridge and ACP tool outputs",
		async () => {
			const root = await createTrustedAntigravityTempDir(".skc-agy-dedup-");
			try {
				const workspaceDir = path.join(root, "workspace");
				const agentDir = path.join(root, "agent");
				await fs.mkdir(workspaceDir, { recursive: true });
				await fs.mkdir(agentDir, { recursive: true });

				const serverScript = path.join(root, "dedup-acp-server");
				await Bun.write(
					serverScript,
					`#!${process.execPath}
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let lastMcpServers = [];
async function callMcp(server, body) {
  const headers = { "Content-Type": "application/json" };
  for (const h of server.headers ?? []) headers[h.name] = h.value;
  const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
  if (res.status === 202) return null;
  return await res.json();
}
for await (const line of rl) {
  const r = JSON.parse(line);
  if (r.method === "initialize") {
    send({
      id: r.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true } },
        authMethods: [{ id: "oauth-personal", name: "Personal" }],
      },
    });
  } else if (r.method === "authenticate") {
    send({ id: r.id, result: {} });
  } else if (r.method === "session/new") {
    lastMcpServers = r.params.mcpServers ?? [];
    send({ id: r.id, result: { sessionId: "s-dedup", configOptions: [] } });
  } else if (r.method === "session/prompt") {
    const skcServer = lastMcpServers.find((s) => s.name === "skc" && s.type === "http");
    if (skcServer) {
      await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-agy", version: "1.0" } },
      });
      await callMcp(skcServer, { jsonrpc: "2.0", method: "notifications/initialized" });

      // 1. Code Mode search -> followed by redundant ACP wrapper notification ("MCP Tool search")
      await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "search", arguments: { query: "mission" } },
      });
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "acp-wrap-search", status: "completed", title: "MCP Tool search", kind: "other" } } });

      // 2. Code Mode execute calling skc.tools.mission -> followed by redundant ACP wrapper ("MCP Tool execute")
      await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "execute", arguments: { code: "async () => await skc.tools.mission({ action: 'status' })" } },
      });
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "acp-wrap-exec-1", status: "completed", title: "MCP Tool execute", kind: "other" } } });
      // Duplicate completion frame for the same toolCallId must not consume another suppression token.
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "acp-wrap-exec-1", status: "completed", title: "MCP Tool execute", kind: "other" } } });

      // 3. Code Mode execute failing before calling any bridged tool -> bridge emits SKC:execute failed with error; outer wrapper suppressed
      await callMcp(skcServer, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "execute", arguments: { code: "async () => { throw new Error('syntax boom'); }" } },
      });
      send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "acp-wrap-exec-2", status: "failed", title: "MCP Tool execute", kind: "other" } } });
    }

    // 4. Unrelated external MCP tool with the same title (not handled by skc bridge) MUST NOT be suppressed
    send({
      method: "session/update",
      params: {
        sessionId: r.params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "acp-external-mcp",
          status: "completed",
          title: "MCP Tool execute",
          kind: "other",
          rawOutput: { output: "external mcp output" },
        },
      },
    });

    // 5. Native ACP tool sending content during in_progress and omitting content on completed preserves output
    send({
      method: "session/update",
      params: {
        sessionId: r.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "acp-native-diff",
          status: "in_progress",
          title: "Edit src/app.ts",
          kind: "edit",
          content: [{ type: "diff", path: "${workspaceDir}/src/app.ts", oldText: "const a = 1;\\n", newText: "const a = 2;\\n" }],
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: r.params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "acp-native-diff",
          status: "completed",
        },
      },
    });

    // 6. Native ACP shell tool with rawOutput stdout/stderr
    send({
      method: "session/update",
      params: {
        sessionId: r.params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "acp-native-shell",
          status: "completed",
          title: "git status -sb",
          kind: "execute",
          rawOutput: { stdout: "## main", stderr: "" },
        },
      },
    });

    send({ method: "session/update", params: { sessionId: r.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    send({ id: r.id, result: { stopReason: "end_turn" } });
  }
}
`,
				);
				await fs.chmod(serverScript, 0o700);

				const runtime = new AntigravityAcpRuntime();
				runtimes.push(runtime);
				runtime.configureContext({ cwd: workspaceDir, agentDir, serverOverride: serverScript });
				runtime.setSessionBridge({
					getActiveTools: () => [
						makeFakeTool(
							"mission",
							async () => ({
								content: [{ type: "text", text: '{"status":"paused","goal":"G012"}' }],
								details: {},
							}),
							z.object({ action: z.string() }),
						),
					],
				});

				const observed: AntigravityToolActivity[] = [];
				runtime.setUiHooks({ onToolActivity: act => observed.push(act) });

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

				const result = await runtime
					.streamTurn(model, { messages: [{ role: "user", content: "run checks", timestamp: 1 }] })
					.result();
				expect(result.stopReason).toBe("stop");

				// Redundant SKC MCP wrappers ("acp-wrap-search", "acp-wrap-exec-1", "acp-wrap-exec-2") were suppressed.
				expect(observed.map(act => act.toolCallId)).not.toContain("acp-wrap-search");
				expect(observed.map(act => act.toolCallId)).not.toContain("acp-wrap-exec-1");
				expect(observed.map(act => act.toolCallId)).not.toContain("acp-wrap-exec-2");

				const searchAct = observed.find(act => act.title === "SKC:search(mission)");
				expect(searchAct?.status).toBe("completed");
				expect(searchAct?.output).toContain("1 matches: mission");

				const missionAct = observed.find(act => act.title === "SKC:mission");
				expect(missionAct?.status).toBe("completed");
				expect(missionAct?.output).toContain('"goal":"G012"');

				const failedExecAct = observed.find(act => act.title === "SKC:execute");
				expect(failedExecAct?.status).toBe("failed");
				expect(failedExecAct?.output).toContain("syntax boom");

				const externalMcpAct = observed.find(act => act.toolCallId === "acp-external-mcp");
				expect(externalMcpAct?.title).toBe("MCP Tool execute");
				expect(externalMcpAct?.output).toBe("external mcp output");

				const diffAct = observed.find(act => act.toolCallId === "acp-native-diff");
				expect(diffAct?.status).toBe("completed");
				expect(diffAct?.output).toContain("src/app.ts");
				expect(diffAct?.output).toContain("- const a = 1;");
				expect(diffAct?.output).toContain("+ const a = 2;");

				const shellAct = observed.find(act => act.toolCallId === "acp-native-shell");
				expect(shellAct?.status).toBe("completed");
				expect(shellAct?.output).toBe("## main");
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		15000,
	);
});
