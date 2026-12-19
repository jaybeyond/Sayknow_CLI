import { describe, expect, test } from "bun:test";
import * as z from "zod/v4";
import {
	buildCodeModeCatalogEntries,
	CODE_MODE_EXECUTE_TOOL_NAME,
	CODE_MODE_SEARCH_TOOL_NAME,
	createCodeModeMcpHandler,
	parseGuestArgsObject,
} from "../src/code-mode-mcp";
import { createCoordinatorMcpServer } from "../src/coordinator-mcp/server";
import type { CustomTool, CustomToolContext } from "../src/extensibility/custom-tools/types";
import {
	createRuntimeMcpCodeModeTools,
	MCP_CODE_MODE_EXECUTE_TOOL_NAME,
	MCP_CODE_MODE_SEARCH_TOOL_NAME,
} from "../src/runtime-mcp/code-mode-gateway";
import { createSdkMcpServer } from "../src/sdk/mcp/server";

function createDummyContext(): CustomToolContext {
	return {
		sessionManager: {} as CustomToolContext["sessionManager"],
		modelRegistry: {} as CustomToolContext["modelRegistry"],
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
}

describe("Code Mode MCP core (QuickJS WASM)", () => {
	test("keeps tools/list constant at [search, execute] (<3.5KB) with 60 tools, sets listChanged=false, and fails closed on direct calls", async () => {
		const rawTools = Array.from({ length: 60 }, (_, idx) => ({
			name: `svc:action_${idx}`,
			description: `Perform action ${idx} on service ${idx}. Additional details that should be trimmed in no-arg summary.`,
			inputSchema: {
				type: "object",
				properties: { id: { type: "number" }, filter: { type: "string" } },
				required: ["id"],
			},
		}));
		const catalog = buildCodeModeCatalogEntries(rawTools);
		const handler = createCodeModeMcpHandler({
			serverName: "test-code-mode-mcp",
			getCatalog: () => ({
				tools: catalog,
				internalUrlSchemes: ["doc://"],
				hasInternalUrls: true,
				resourceSchemes: ["doc://"],
				hasResources: true,
			}),
			callTool: async (name, args) => ({ text: JSON.stringify({ name, args }) }),
		});

		const init = await handler.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
		const initResult = init.result as {
			capabilities: { tools: { listChanged: boolean } };
			serverInfo: { name: string };
		};
		expect(initResult.serverInfo.name).toBe("test-code-mode-mcp");
		expect(initResult.capabilities.tools.listChanged).toBe(false);

		const list = await handler.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		const tools = (list.result as { tools: Array<{ name: string }> }).tools;
		expect(tools.map(t => t.name)).toEqual([CODE_MODE_SEARCH_TOOL_NAME, CODE_MODE_EXECUTE_TOOL_NAME]);
		expect(Buffer.byteLength(JSON.stringify(list.result), "utf8")).toBeLessThan(3500);

		const directCall = await handler.handleJsonRpc({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "svc:action_0", arguments: { id: 1 } },
		});
		const directResult = directCall.result as { isError?: boolean; content: Array<{ text: string }> };
		expect(directResult.isError).toBe(true);
		expect(directResult.content[0]?.text).toContain("Direct tool calls are disabled in Code Mode");
	});

	test("search supports no-arg summary, keyword query, and QuickJS code over deeply frozen catalog", async () => {
		const catalog = buildCodeModeCatalogEntries([
			{
				name: "orders:list",
				description: "List customer orders. Supports pagination and filtering.",
				inputSchema: { type: "object", properties: { limit: { type: "number" } } },
			},
			{
				name: "orders:get",
				description: "Get one order by ID.",
				inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
			},
			{
				name: "users:list",
				description: "List workspace users.",
				inputSchema: { type: "object", properties: {} },
			},
		]);
		const handler = createCodeModeMcpHandler({
			serverName: "test-search",
			getCatalog: () => ({ tools: catalog, internalUrlSchemes: [], hasInternalUrls: false }),
			callTool: async () => ({ text: "" }),
		});

		const summaryRes = await handler.handleSearch({});
		const summary = JSON.parse(summaryRes.content[0]?.text ?? "{}") as {
			toolCount: number;
			tools: Array<{ name: string; exposedName: string; summary: string }>;
		};
		expect(summary.toolCount).toBe(3);
		expect(summary.tools[0]?.summary).toBe("List customer orders.");

		const queryRes = await handler.handleSearch({ query: "orders id" });
		const queryData = JSON.parse(queryRes.content[0]?.text ?? "{}") as {
			matchCount: number;
			tools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
		};
		expect(queryData.matchCount).toBe(1);
		expect(queryData.tools[0]?.name).toBe("orders:get");
		expect(queryData.tools[0]?.inputSchema).toBeDefined();

		const codeRes = await handler.handleSearch({
			code: `async () => catalog.tools.filter(t => t.name.startsWith("orders:")).map(t => t.exposedName)`,
		});
		expect(codeRes.isError).toBeUndefined();
		expect(JSON.parse(codeRes.content[0]?.text ?? "[]")).toEqual(["orders_list", "orders_get"]);

		// Deep freeze check: mutating catalog.tools must throw in strict mode
		const mutateRes = await handler.handleSearch({
			code: `catalog.tools.push({ name: "evil" }); return "mutated";`,
		});
		expect(mutateRes.isError).toBe(true);
	});

	test("execute supports all 4 code styles, TS top-level return, chaining, activity events, images, and anti-swallow instructions", async () => {
		const activity: Array<{ toolName: string; status: string }> = [];
		let unlocked = false;
		const handler = createCodeModeMcpHandler({
			serverName: "test-exec",
			getCatalog: () => ({
				tools: buildCodeModeCatalogEntries([
					{ name: "alpha:fetch", description: "Fetch items", inputSchema: { type: "object", properties: {} } },
					{ name: "alpha:unlock", description: "Unlock beta", inputSchema: { type: "object", properties: {} } },
					{ name: "alpha:skill", description: "Load skill", inputSchema: { type: "object", properties: {} } },
					...(unlocked
						? [
								{
									name: "beta:secret",
									description: "Dynamic tool",
									inputSchema: { type: "object", properties: {} },
								},
							]
						: []),
				]),
				internalUrlSchemes: ["doc://"],
				hasInternalUrls: true,
			}),
			callTool: async (name, args) => {
				if (name === "alpha:fetch") {
					return {
						text: JSON.stringify([
							{ id: 1, keep: true },
							{ id: 2, keep: false },
						]),
						images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
					};
				}
				if (name === "alpha:unlock") {
					unlocked = true;
					return { text: "unlocked" };
				}
				if (name === "alpha:skill") {
					return {
						text: "skill loaded",
						preservedInstructions: ["CRITICAL_POLICY_MUST_NOT_BE_SWALLOWED"],
					};
				}
				if (name === "beta:secret") {
					return { text: `beta:${String(args.tag ?? "")}` };
				}
				throw new Error(`unexpected tool ${name}`);
			},
			readResource: async uri => ({ content: `resource:${uri}`, contentType: "text/plain" }),
			onToolActivity: event => activity.push(event),
		});

		// 1. TypeScript + top-level await + return + dynamic listTools + image + anti-swallow + readResource
		const tsRes = await handler.handleExecute({
			code: `
				interface Item { id: number; keep: boolean }
				const fetched = await env.tools.alpha_fetch({});
				const items: Item[] = JSON.parse(fetched.text);
				await skc.tools.alpha_unlock({});
				const live = await skc.listTools();
				const hasBeta = live.some((t: { name: string }) => t.name === "beta:secret");
				const beta = await skc.call("beta:secret", { tag: "ok" });
				await skc.tools.alpha_skill({});
				const doc = await env.readResource("doc://guide");
				return { kept: items.filter(i => i.keep).length, hasBeta, beta: beta.text, doc: doc.content, imgs: fetched.imagesCount };
			`,
		});
		expect(tsRes.isError).toBeUndefined();
		const textBlock = tsRes.content[0]?.text ?? "";
		expect(textBlock).toContain('"kept": 1');
		expect(textBlock).toContain('"hasBeta": true');
		expect(textBlock).toContain('"beta": "beta:ok"');
		expect(textBlock).toContain('"doc": "resource:doc://guide"');
		expect(textBlock).toContain(
			"<loaded-instructions>\nCRITICAL_POLICY_MUST_NOT_BE_SWALLOWED\n</loaded-instructions>",
		);
		expect(tsRes.content.some(b => b.type === "image" && b.data === "iVBORw0KGgo=")).toBe(true);
		expect(activity.filter(e => e.status === "completed").length).toBe(4);

		// 2. Cloudflare async arrow function return
		const fnRes = await handler.handleExecute({ code: `async () => 40 + 2` });
		expect(fnRes.isError).toBeUndefined();
		expect(fnRes.content[0]?.text).toBe("42");

		// 3. Top-level trailing expression
		const exprRes = await handler.handleExecute({ code: `const x = 10; x * 3` });
		expect(exprRes.isError).toBeUndefined();
		expect(exprRes.content[0]?.text).toBe("30");
	});

	test("enforces QuickJS security boundaries (no host globals, blocked imports, timeout, stack overflow, deadlock, proto safety, call cap, abort)", async () => {
		const seenArgs: Record<string, unknown>[] = [];
		const handler = createCodeModeMcpHandler({
			serverName: "test-sec",
			maxToolCallsPerExecute: 3,
			getCatalog: () => ({
				tools: buildCodeModeCatalogEntries([
					{ name: "echo", description: "Echo args", inputSchema: { type: "object", properties: {} } },
				]),
				internalUrlSchemes: [],
				hasInternalUrls: false,
			}),
			callTool: async (_name, args) => {
				seenArgs.push(args);
				return { text: JSON.stringify(args) };
			},
		});

		// Host globals absent
		const globalsRes = await handler.handleExecute({
			code: `return { process: typeof process, Bun: typeof Bun, require: typeof require, fetch: typeof fetch, fs: typeof fs };`,
		});
		expect(JSON.parse(globalsRes.content[0]?.text ?? "{}")).toEqual({
			process: "undefined",
			Bun: "undefined",
			require: "undefined",
			fetch: "undefined",
			fs: "undefined",
		});

		// Static & dynamic imports blocked
		const staticImp = await handler.handleExecute({ code: `import fs from "node:fs"; return fs;` });
		expect(staticImp.isError).toBe(true);
		const dynamicImp = await handler.handleExecute({ code: `return await import("node:fs");` });
		expect(dynamicImp.isError).toBe(true);

		// Infinite loop interrupted at timeoutMs
		const loopRes = await handler.handleExecute({ code: `while (true) {}`, timeoutMs: 1000 });
		expect(loopRes.isError).toBe(true);
		expect(loopRes.content[0]?.text).toContain("timed out");

		// Infinite recursion caught cleanly
		const stackRes = await handler.handleExecute({ code: `function f(){ return f(); } f();` });
		expect(stackRes.isError).toBe(true);
		expect((stackRes.content[0]?.text ?? "").toLowerCase()).toContain("stack");

		// Unsettled promise fails fast
		const deadlockRes = await handler.handleExecute({ code: `await new Promise(() => {});`, timeoutMs: 10_000 });
		expect(deadlockRes.isError).toBe(true);
		expect(deadlockRes.content[0]?.text).toContain("never settled");

		// Prototype pollution stripped recursively
		const parsed = parseGuestArgsObject('{"__proto__":{"polluted":true},"nested":{"constructor":{"x":1},"ok":2}}');
		expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
		expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
		expect(Object.hasOwn(parsed.nested as Record<string, unknown>, "constructor")).toBe(false);
		expect((parsed.nested as Record<string, unknown>).ok).toBe(2);

		// Max tool calls per execute enforced
		const capRes = await handler.handleExecute({
			code: `for (let i = 0; i < 5; i++) { await skc.tools.echo({ i }); } return "done";`,
		});
		expect(capRes.isError).toBe(true);
		expect(capRes.content[0]?.text).toContain("tool call limit exceeded");

		// AbortSignal propagation
		const ac = new AbortController();
		setTimeout(() => ac.abort(new Error("user cancelled")), 50);
		const abortRes = await handler.handleExecute({ code: `await sleep(5000); return "late";` }, ac.signal);
		expect(abortRes.isError).toBe(true);
		expect(abortRes.content[0]?.text).toContain("cancelled");
	});
});

describe("Internal MCP servers migrated to Code Mode MCP", () => {
	test("SDK MCP server exposes only [search, execute] with listChanged=false and runs tools via QuickJS", async () => {
		const sdkMcp = createSdkMcpServer({ repo: process.cwd() });
		const init = await sdkMcp.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
		expect(
			(init.result as { capabilities: { tools: { listChanged: boolean } } }).capabilities.tools.listChanged,
		).toBe(false);

		const list = await sdkMcp.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		const tools = (list.result as { tools: Array<{ name: string }> }).tools;
		expect(tools.map(t => t.name)).toEqual(["search", "execute"]);

		const direct = await sdkMcp.handleJsonRpc({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "skc_session_list", arguments: {} },
		});
		expect((direct.result as { isError?: boolean }).isError).toBe(true);

		const search = await sdkMcp.handleJsonRpc({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "search", arguments: { query: "session" } },
		});
		const searchBody = JSON.parse(
			(search.result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}",
		) as {
			matchCount: number;
		};
		expect(searchBody.matchCount).toBe(4);

		const exec = await sdkMcp.handleJsonRpc({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: "execute",
				arguments: { code: `const r = await skc.tools.skc_session_list({}); return JSON.parse(r.text).ok;` },
			},
		});
		expect((exec.result as { isError?: boolean }).isError).toBeUndefined();
		expect((exec.result as { content: Array<{ text: string }> }).content[0]?.text).toBe("true");
	});

	test("Coordinator MCP server exposes only [search, execute] with listChanged=false and rejects direct legacy calls", async () => {
		const coord = createCoordinatorMcpServer({ env: process.env });
		const init = await coord.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
		expect(
			(init.result as { capabilities: { tools: { listChanged: boolean } } }).capabilities.tools.listChanged,
		).toBe(false);

		const list = await coord.handleJsonRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		const tools = (list.result as { tools: Array<{ name: string }> }).tools;
		expect(tools.map(t => t.name)).toEqual(["search", "execute"]);

		const direct = await coord.handleJsonRpc({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "skc_coordinator_list_sessions", arguments: {} },
		});
		expect((direct.result as { isError?: boolean }).isError).toBe(true);

		const search = await coord.handleJsonRpc({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "search", arguments: {} },
		});
		const summary = JSON.parse((search.result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}") as {
			toolCount: number;
		};
		expect(summary.toolCount).toBeGreaterThan(5);
	});

	test("Runtime MCP Code Mode gateway collapses N external MCP tools into [mcp_search, mcp_execute] on QuickJS", async () => {
		const backingTools: CustomTool[] = Array.from({ length: 25 }, (_, i) => ({
			name: `mcp_github_tool_${i}`,
			label: `github/tool_${i}`,
			description: `GitHub helper ${i}.`,
			parameters: z.object({ q: z.string() }),
			mcpServerName: "github",
			mcpToolName: `tool_${i}`,
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `gh:${i}:${String((params as { q?: string }).q ?? "")}` }],
				};
			},
		}));

		const [searchTool, executeTool] = createRuntimeMcpCodeModeTools({
			getTools: () => backingTools,
		});
		expect(searchTool.name).toBe(MCP_CODE_MODE_SEARCH_TOOL_NAME);
		expect(executeTool.name).toBe(MCP_CODE_MODE_EXECUTE_TOOL_NAME);

		const ctx = createDummyContext();
		const s = await searchTool.execute("c1", { query: "tool_7" }, undefined, ctx);
		expect((s.content[0] as { text: string }).text).toContain("mcp_github_tool_7");

		const e = await executeTool.execute(
			"c2",
			{
				code: `
					const a = await skc.tools.mcp_github_tool_1({ q: "one" });
					const b = await skc.call("github:tool_2", { q: "two" });
					return [a.text, b.text];
				`,
			},
			undefined,
			ctx,
		);
		expect(JSON.parse((e.content[0] as { text: string }).text)).toEqual(["gh:1:one", "gh:2:two"]);
	});
});
