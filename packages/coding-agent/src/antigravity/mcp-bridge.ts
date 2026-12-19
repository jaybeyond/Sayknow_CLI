import * as crypto from "node:crypto";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@sayknow-cli/agent-core";
import { flattenToolRootCombinators, toolWireSchema } from "@sayknow-cli/ai/utils/schema";
import { validateToolArguments } from "@sayknow-cli/ai/utils/validation";
import { logger, sanitizeText } from "@sayknow-cli/utils";
import { VERSION } from "@sayknow-cli/utils/dirs";
import {
	CODE_MODE_DEFAULT_EXECUTE_TIMEOUT_MS,
	CODE_MODE_DEFAULT_SEARCH_TIMEOUT_MS,
	type CodeModeCatalogSnapshot,
	type CodeModeToolCatalogEntry,
	clampCodeModeTimeoutMs,
	runCodeModeExecute,
	runCodeModeSearch,
} from "./code-mode-sandbox";

export const SKC_ANTIGRAVITY_MCP_SERVER_NAME = "skc";
export const CODE_MODE_SEARCH_TOOL_NAME = "search";
export const CODE_MODE_EXECUTE_TOOL_NAME = "execute";
export const INTERNAL_URL_SCHEMES = [
	"skill://",
	"rule://",
	"memory://",
	"artifact://",
	"skc://",
	"agent://",
	"local://",
] as const;

const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const MAX_MCP_TOOL_NAME_LENGTH = 64;

/**
 * Pure filesystem/shell tools already provided natively by Antigravity ACP, plus
 * loop-internal tools that have no meaning inside an ACP turn. All other active
 * SKC tools (skill, skill_discovery, ask, task, subagent, todo_write, monitor,
 * job, ast_grep, ast_edit, lsp, extensions, and connected user MCP tools) are
 * exposed through Code Mode MCP (`search` + `execute`).
 */
export const ANTIGRAVITY_EXCLUDED_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"write",
	"edit",
	"bash",
	"find",
	"search",
	"grep",
	"yield",
]);

export interface AntigravityBridgedToolActivity {
	readonly toolCallId: string;
	readonly title: string;
	readonly status: "in_progress" | "completed" | "failed";
}

export interface AntigravityResolvedInternalUrl {
	readonly content: string;
	readonly contentType?: string;
	readonly sourcePath?: string;
	readonly notes?: readonly string[];
}

export interface AntigravitySessionBridge {
	/** Return the currently active SKC AgentTools for this session. */
	getActiveTools(): readonly AgentTool[];
	/** Return the active AgentToolContext (UI hooks, sessionManager, settings, etc.). */
	getToolContext?(toolCall?: {
		id: string;
		name: string;
		arguments: Record<string, unknown>;
	}): AgentToolContext | undefined;
	/** Optional argument transformation hook matching AgentSession (e.g. maxTimeout, secret deobfuscation). */
	transformToolCallArguments?(args: Record<string, unknown>, toolName: string): Record<string, unknown>;
	/** Resolve SKC internal URLs (skill://, rule://, memory://, artifact://, skc://, agent://, local://). */
	resolveInternalUrl?(url: string): Promise<AntigravityResolvedInternalUrl>;
	/** Return the latest full rendered skill prompt dispatched by SkillTool for `skillName`. */
	getLatestSkillPrompt?(skillName: string): string | undefined;
	/**
	 * Optional wrapper used when executing SKC's `skill` tool so the session can capture
	 * the rendered SKILL.md without queueing a redundant steering turn on the AgentLoop.
	 */
	runWithSkillCapture?<T>(skillName: string, fn: () => Promise<T>): Promise<{ result: T; renderedPrompt?: string }>;
}

interface JsonRpcRequest {
	jsonrpc?: unknown;
	id?: string | number | null;
	method?: unknown;
	params?: unknown;
}

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: {
		code: number;
		message: string;
		data?: unknown;
	};
}

interface McpToolDescriptor {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

interface McpToolContentBlock {
	type: "text" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

interface BridgedToolEntry {
	exposedName: string;
	tool: AgentTool;
	catalogEntry: CodeModeToolCatalogEntry;
}

function sanitizeMcpToolName(rawName: string): string {
	const cleaned = rawName.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "");
	const base = cleaned.length > 0 ? cleaned : "tool";
	return base.slice(0, MAX_MCP_TOOL_NAME_LENGTH);
}

function buildInputSchema(tool: AgentTool): Record<string, unknown> {
	try {
		const raw = flattenToolRootCombinators(toolWireSchema(tool));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			const schema: Record<string, unknown> = { ...raw };
			if (schema.type !== "object") {
				schema.type = "object";
			}
			if (!schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) {
				schema.properties = {};
			}
			return schema;
		}
	} catch (error) {
		logger.debug("Antigravity MCP bridge failed to convert tool schema", {
			tool: tool.name,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return { type: "object", properties: {} };
}

function constantTimeTokenMatch(header: string | null, expectedToken: string): boolean {
	if (!header) return false;
	const prefix = "Bearer ";
	if (!header.startsWith(prefix)) return false;
	const provided = header.slice(prefix.length);
	const expectedBuf = Buffer.from(expectedToken, "utf8");
	const providedBuf = Buffer.from(provided, "utf8");
	if (expectedBuf.length !== providedBuf.length) return false;
	return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function extractTextAndImages(result: AgentToolResult<unknown>): {
	text: string;
	images: Array<{ data: string; mimeType: string }>;
} {
	const textParts: string[] = [];
	const images: Array<{ data: string; mimeType: string }> = [];
	for (const item of result.content ?? []) {
		if (item.type === "text") {
			textParts.push(item.text);
		} else if (item.type === "image") {
			images.push({ data: item.data, mimeType: item.mimeType });
		}
	}
	return {
		text: textParts.length > 0 ? textParts.join("\n") : "(completed with no output)",
		images,
	};
}

function firstLineSummary(description: string): string {
	const trimmed = description.trim();
	const nl = trimmed.indexOf("\n");
	const line = nl >= 0 ? trimmed.slice(0, nl).trim() : trimmed;
	return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

function buildCodeModeSearchDescriptor(): McpToolDescriptor {
	return {
		name: CODE_MODE_SEARCH_TOOL_NAME,
		description: [
			"Search and inspect live SKC tool schemas on demand (Code Mode MCP).",
			"Pass `code` (a JS expression or `async () => { ... }` run in a read-only QuickJS sandbox with global `catalog`) OR `query` (keyword search), or omit both to list compact tool summaries.",
			"Global `catalog` shape: `{ tools: Array<{ name, exposedName, description, inputSchema }>, internalUrlSchemes: string[], hasInternalUrls: boolean }`.",
			'Example: `async () => catalog.tools.filter(t => t.name.includes("ast")).map(t => ({ name: t.name, schema: t.inputSchema }))`',
		].join("\n"),
		inputSchema: {
			type: "object",
			properties: {
				code: {
					type: "string",
					description: "JavaScript/TypeScript code evaluated against the read-only `catalog` object.",
				},
				query: {
					type: "string",
					description: "Optional plain keyword filter across tool names and descriptions.",
				},
			},
			additionalProperties: false,
		},
	};
}

function buildCodeModeExecuteDescriptor(): McpToolDescriptor {
	return {
		name: CODE_MODE_EXECUTE_TOOL_NAME,
		description: [
			"Execute JavaScript/TypeScript inside an isolated QuickJS sandbox with live access to SKC session tools (Code Mode MCP).",
			"Chain multiple SKC calls, filter large outputs locally, and return only the concise result you need.",
			"Available sandbox globals:",
			"- `await skc.tools.<name>(args)` — invoke any active SKC tool (e.g. `skc.tools.skill({ name })`, `skc.tools.todo_write(...)`, `skc.tools.ast_grep(...)`, `skc.tools.task(...)`).",
			"- `await skc.call(name, args)` — invoke any active SKC tool by exact string name (including newly activated tools from `search_tool_bm25` in the same script).",
			"- `await skc.readInternalUrl(url)` — read `skill://`, `rule://`, `memory://`, `artifact://`, `skc://`, `agent://`, or `local://` virtual URLs.",
			"- `await skc.listTools()` — inspect live active SKC tools (reflects tools discovered mid-script).",
			"- `console.log(...)` / `print(...)` / `await sleep(ms)`.",
			"Accepts either `async () => { ... }` or top-level `await` / `return` statements. No filesystem, network, process, or import access exists inside the sandbox.",
		].join("\n"),
		inputSchema: {
			type: "object",
			properties: {
				code: {
					type: "string",
					description: "JavaScript/TypeScript code to execute in the QuickJS sandbox.",
				},
				timeoutMs: {
					type: "number",
					description: "Optional execution timeout in milliseconds (1000..600000, default 120000).",
				},
			},
			required: ["code"],
			additionalProperties: false,
		},
	};
}

function formatToolDisplayTitle(toolName: string, args: Record<string, unknown>): string {
	const detail =
		typeof args.name === "string"
			? args.name
			: typeof args.url === "string"
				? args.url
				: typeof args.query === "string"
					? args.query
					: typeof args.agent === "string"
						? args.agent
						: typeof args.command === "string"
							? args.command
							: undefined;
	const raw = detail ? `SKC:${toolName}(${detail})` : `SKC:${toolName}`;
	const clean = sanitizeText(raw)
		.replaceAll("\t", " ")
		.replace(/\r?\n+/g, " ")
		.replace(/\s{2,}/g, " ")
		.trim();
	return clean.length > 80 ? `${clean.slice(0, 79).trimEnd()}…` : clean;
}

/**
 * List the underlying active SKC tool names accessible through Code Mode MCP
 * (`skc.tools.<name>` / `skc.call`). Excludes filesystem/shell tools provided
 * natively by Antigravity ACP.
 */
export function listBridgedToolNames(sessionBridge: AntigravitySessionBridge | undefined): string[] {
	if (!sessionBridge) return [];
	const usedNames = new Set<string>([CODE_MODE_SEARCH_TOOL_NAME, CODE_MODE_EXECUTE_TOOL_NAME]);
	const names: string[] = [];
	for (const tool of sessionBridge.getActiveTools()) {
		if (!tool?.name || ANTIGRAVITY_EXCLUDED_BRIDGE_TOOLS.has(tool.name)) {
			continue;
		}
		const baseName = sanitizeMcpToolName(tool.name);
		let exposedName = baseName;
		let suffix = 2;
		while (usedNames.has(exposedName)) {
			const tag = `_${suffix}`;
			exposedName = `${baseName.slice(0, MAX_MCP_TOOL_NAME_LENGTH - tag.length)}${tag}`;
			suffix += 1;
		}
		usedNames.add(exposedName);
		names.push(exposedName);
	}
	return names;
}

export type AcpHttpMcpServer = Extract<McpServer, { type: "http" }>;

export interface AntigravityMcpBridgeOptions {
	getSessionBridge: () => AntigravitySessionBridge | undefined;
	getActiveTurnSignal?: () => AbortSignal | undefined;
	onToolActivity?: (activity: AntigravityBridgedToolActivity) => void;
}

/**
 * In-process authenticated Streamable HTTP Code Mode MCP server for Antigravity ACP.
 *
 * Exposes a fixed 2-tool surface (`search` + `execute`) backed by an isolated QuickJS
 * WASM sandbox, keeping the MCP schema footprint constant regardless of how many SKC,
 * extension, or external MCP tools are active while enabling multi-step composition.
 */
export class AntigravityMcpBridge {
	readonly #options: AntigravityMcpBridgeOptions;
	readonly #token: string;
	readonly #sessionId: string;
	#server: Bun.Server<undefined> | undefined;
	#url: string | undefined;
	#activeCallCount = 0;

	constructor(options: AntigravityMcpBridgeOptions) {
		this.#options = options;
		this.#token = crypto.randomBytes(32).toString("hex");
		this.#sessionId = crypto.randomUUID();
	}

	get isRunning(): boolean {
		return this.#server !== undefined;
	}

	get activeCallCount(): number {
		return this.#activeCallCount;
	}

	get url(): string | undefined {
		return this.#url;
	}

	/** Return the ACP `McpServer` HTTP descriptor to pass to `session/new`. */
	getAcpServerConfig(): AcpHttpMcpServer | undefined {
		if (!this.#url) return undefined;
		return {
			type: "http",
			name: SKC_ANTIGRAVITY_MCP_SERVER_NAME,
			url: this.#url,
			headers: [{ name: "Authorization", value: `Bearer ${this.#token}` }],
		};
	}

	/** List underlying active SKC tool names reachable through Code Mode MCP. */
	getExposedToolNames(): string[] {
		return listBridgedToolNames(this.#options.getSessionBridge());
	}

	async start(): Promise<AcpHttpMcpServer> {
		if (this.#server && this.#url) {
			return this.getAcpServerConfig()!;
		}
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			// Code Mode execute scripts calling `ask` (human input) or `task` (subagents)
			// routinely run longer than Bun's default 10s idle timeout.
			idleTimeout: 0,
			fetch: request => this.#handleHttpRequest(request),
		});
		this.#server = server;
		this.#url = `http://127.0.0.1:${server.port}/mcp`;
		return this.getAcpServerConfig()!;
	}

	async stop(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		this.#url = undefined;
		if (server) {
			await server.stop(true);
		}
	}

	#collectBridgedTools(sessionBridge: AntigravitySessionBridge): BridgedToolEntry[] {
		const activeTools = sessionBridge.getActiveTools();
		const usedNames = new Set<string>([CODE_MODE_SEARCH_TOOL_NAME, CODE_MODE_EXECUTE_TOOL_NAME]);
		const entries: BridgedToolEntry[] = [];

		for (const tool of activeTools) {
			if (!tool?.name || ANTIGRAVITY_EXCLUDED_BRIDGE_TOOLS.has(tool.name)) {
				continue;
			}
			const baseName = sanitizeMcpToolName(tool.name);
			let exposedName = baseName;
			let suffix = 2;
			while (usedNames.has(exposedName)) {
				const tag = `_${suffix}`;
				exposedName = `${baseName.slice(0, MAX_MCP_TOOL_NAME_LENGTH - tag.length)}${tag}`;
				suffix += 1;
			}
			usedNames.add(exposedName);

			const description =
				tool.name === "skill"
					? `${tool.description}\n\nNote: Returns the full rendered SKILL.md instructions directly inside \`result.text\`.`
					: tool.description || tool.summary || tool.label || tool.name;

			entries.push({
				exposedName,
				tool,
				catalogEntry: {
					name: tool.name,
					exposedName,
					description,
					inputSchema: buildInputSchema(tool),
				},
			});
		}

		return entries;
	}

	#buildCatalogSnapshot(sessionBridge: AntigravitySessionBridge): CodeModeCatalogSnapshot {
		const entries = this.#collectBridgedTools(sessionBridge);
		return {
			tools: entries.map(entry => entry.catalogEntry),
			internalUrlSchemes: [...INTERNAL_URL_SCHEMES],
			hasInternalUrls: typeof sessionBridge.resolveInternalUrl === "function",
		};
	}

	async #handleHttpRequest(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname !== "/mcp") {
			return new Response("Not Found", { status: 404 });
		}
		if (!constantTimeTokenMatch(request.headers.get("authorization"), this.#token)) {
			return new Response("Unauthorized", { status: 401 });
		}
		if (request.method === "GET") {
			return new Response("Method Not Allowed", {
				status: 405,
				headers: { Allow: "POST, DELETE" },
			});
		}
		if (request.method === "DELETE") {
			return new Response(null, { status: 200 });
		}
		if (request.method !== "POST") {
			return new Response("Method Not Allowed", {
				status: 405,
				headers: { Allow: "POST, DELETE" },
			});
		}

		let payload: unknown;
		try {
			payload = await request.json();
		} catch {
			return this.#jsonResponse(
				{
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error" },
				},
				400,
			);
		}

		if (Array.isArray(payload)) {
			if (payload.length === 0) {
				return this.#jsonResponse(
					{
						jsonrpc: "2.0",
						id: null,
						error: { code: -32600, message: "Invalid Request" },
					},
					400,
				);
			}
			const responses: JsonRpcResponse[] = [];
			for (const item of payload) {
				const res = await this.#handleJsonRpcMessage(item);
				if (res) responses.push(res);
			}
			if (responses.length === 0) {
				return new Response(null, { status: 202, headers: { "Mcp-Session-Id": this.#sessionId } });
			}
			return this.#jsonResponse(responses, 200);
		}

		const response = await this.#handleJsonRpcMessage(payload);
		if (!response) {
			return new Response(null, { status: 202, headers: { "Mcp-Session-Id": this.#sessionId } });
		}
		return this.#jsonResponse(response, 200);
	}

	#jsonResponse(body: unknown, status: number): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: {
				"Content-Type": "application/json",
				"Mcp-Session-Id": this.#sessionId,
			},
		});
	}

	async #handleJsonRpcMessage(raw: unknown): Promise<JsonRpcResponse | undefined> {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32600, message: "Invalid Request" },
			};
		}
		const req = raw as JsonRpcRequest;
		const hasId = req.id !== undefined;
		const id = (req.id ?? null) as string | number | null;
		const method = typeof req.method === "string" ? req.method : undefined;
		if (!method) {
			return hasId
				? {
						jsonrpc: "2.0",
						id,
						error: { code: -32600, message: "Invalid Request" },
					}
				: undefined;
		}

		// JSON-RPC notifications (no id) require no response.
		if (!hasId) {
			return undefined;
		}

		try {
			switch (method) {
				case "initialize": {
					const requestedVersion =
						req.params && typeof req.params === "object"
							? (req.params as { protocolVersion?: unknown }).protocolVersion
							: undefined;
					const protocolVersion =
						typeof requestedVersion === "string" && SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
							? requestedVersion
							: DEFAULT_MCP_PROTOCOL_VERSION;
					return {
						jsonrpc: "2.0",
						id,
						result: {
							protocolVersion,
							capabilities: {
								tools: { listChanged: false },
							},
							serverInfo: {
								name: "skc-antigravity-code-mode-bridge",
								version: VERSION,
							},
						},
					};
				}
				case "ping":
					return { jsonrpc: "2.0", id, result: {} };
				case "tools/list":
					return { jsonrpc: "2.0", id, result: this.#handleToolsList() };
				case "tools/call": {
					this.#activeCallCount += 1;
					try {
						return { jsonrpc: "2.0", id, result: await this.#handleToolsCall(req.params) };
					} finally {
						this.#activeCallCount = Math.max(0, this.#activeCallCount - 1);
					}
				}
				default:
					return {
						jsonrpc: "2.0",
						id,
						error: { code: -32601, message: `Method not found: ${method}` },
					};
			}
		} catch (error) {
			return {
				jsonrpc: "2.0",
				id,
				error: {
					code: -32603,
					message: error instanceof Error ? error.message : String(error),
				},
			};
		}
	}

	#handleToolsList(): { tools: McpToolDescriptor[] } {
		const sessionBridge = this.#options.getSessionBridge();
		if (!sessionBridge) {
			return { tools: [] };
		}
		return {
			tools: [buildCodeModeSearchDescriptor(), buildCodeModeExecuteDescriptor()],
		};
	}

	async #handleToolsCall(params: unknown): Promise<{ content: McpToolContentBlock[]; isError?: boolean }> {
		const sessionBridge = this.#options.getSessionBridge();
		if (!sessionBridge) {
			return {
				isError: true,
				content: [{ type: "text", text: "SKC session bridge is not attached." }],
			};
		}
		if (!params || typeof params !== "object" || Array.isArray(params)) {
			return {
				isError: true,
				content: [{ type: "text", text: "Invalid tools/call parameters." }],
			};
		}
		const rawName = (params as { name?: unknown }).name;
		const rawArgs = (params as { arguments?: unknown }).arguments;
		if (typeof rawName !== "string" || rawName.trim().length === 0) {
			return {
				isError: true,
				content: [{ type: "text", text: "Tool name is required." }],
			};
		}
		const toolName = rawName.trim();
		const argsObject: Record<string, unknown> =
			rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
				? ({ ...(rawArgs as Record<string, unknown>) } as Record<string, unknown>)
				: {};

		if (toolName === CODE_MODE_SEARCH_TOOL_NAME) {
			return await this.#handleCodeModeSearch(sessionBridge, argsObject);
		}
		if (toolName === CODE_MODE_EXECUTE_TOOL_NAME) {
			return await this.#handleCodeModeExecute(sessionBridge, argsObject);
		}

		return {
			isError: true,
			content: [
				{
					type: "text",
					text: `Unknown Code Mode MCP tool: ${toolName}. Call '${CODE_MODE_SEARCH_TOOL_NAME}' to inspect available SKC tool schemas or '${CODE_MODE_EXECUTE_TOOL_NAME}' to run JS using skc.tools.<name>(args) / skc.call(name, args) / skc.readInternalUrl(url).`,
				},
			],
		};
	}

	async #handleCodeModeSearch(
		sessionBridge: AntigravitySessionBridge,
		args: Record<string, unknown>,
	): Promise<{ content: McpToolContentBlock[]; isError?: boolean }> {
		const callId = `skc-acp-search-${crypto.randomUUID().slice(0, 12)}`;
		const displayTitle = formatToolDisplayTitle(CODE_MODE_SEARCH_TOOL_NAME, args);
		this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "in_progress" });

		try {
			const catalog = this.#buildCatalogSnapshot(sessionBridge);
			const rawCode = typeof args.code === "string" ? args.code.trim() : "";
			const rawQuery = typeof args.query === "string" ? args.query.trim() : "";

			if (rawCode.length > 0) {
				const result = await runCodeModeSearch({
					code: rawCode,
					catalog,
					timeoutMs: CODE_MODE_DEFAULT_SEARCH_TIMEOUT_MS,
					signal: this.#options.getActiveTurnSignal?.(),
				});
				this.#options.onToolActivity?.({
					toolCallId: callId,
					title: displayTitle,
					status: result.isError ? "failed" : "completed",
				});
				return {
					...(result.isError ? { isError: true } : {}),
					content: [{ type: "text", text: result.text }],
				};
			}

			if (rawQuery.length > 0) {
				const tokens = rawQuery
					.toLowerCase()
					.split(/\s+/)
					.filter(token => token.length > 0);
				const matches = catalog.tools.filter(entry => {
					const haystack = `${entry.name} ${entry.exposedName} ${entry.description}`.toLowerCase();
					return tokens.every(token => haystack.includes(token));
				});
				this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "completed" });
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify(
								{
									query: rawQuery,
									matchCount: matches.length,
									tools: matches,
									internalUrlSchemes: catalog.internalUrlSchemes,
									hasInternalUrls: catalog.hasInternalUrls,
								},
								null,
								2,
							),
						},
					],
				};
			}

			this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "completed" });
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								toolCount: catalog.tools.length,
								tools: catalog.tools.map(entry => ({
									name: entry.name,
									exposedName: entry.exposedName,
									summary: firstLineSummary(entry.description),
								})),
								internalUrlSchemes: catalog.internalUrlSchemes,
								hasInternalUrls: catalog.hasInternalUrls,
							},
							null,
							2,
						),
					},
				],
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "failed" });
			return { isError: true, content: [{ type: "text", text: message }] };
		}
	}

	async #handleCodeModeExecute(
		sessionBridge: AntigravitySessionBridge,
		args: Record<string, unknown>,
	): Promise<{ content: McpToolContentBlock[]; isError?: boolean }> {
		const rawCode = typeof args.code === "string" ? args.code.trim() : "";
		if (!rawCode) {
			return {
				isError: true,
				content: [{ type: "text", text: "Code Mode execute requires a non-empty `code` string." }],
			};
		}

		const timeoutMs = clampCodeModeTimeoutMs(args.timeoutMs, CODE_MODE_DEFAULT_EXECUTE_TIMEOUT_MS);
		const collectedImages: Array<{ data: string; mimeType: string }> = [];
		const capturedSkillBlocks: Array<{ skillName: string; block: string }> = [];

		const result = await runCodeModeExecute({
			code: rawCode,
			timeoutMs,
			signal: this.#options.getActiveTurnSignal?.(),
			bridge: {
				callTool: async (targetToolName, targetArgs, callSignal) => {
					return await this.#executeBridgedTool(
						sessionBridge,
						targetToolName,
						targetArgs,
						callSignal,
						collectedImages,
						capturedSkillBlocks,
					);
				},
				readInternalUrl: async (url, _callSignal) => {
					return await this.#executeReadInternalUrl(sessionBridge, url);
				},
				listTools: () => this.#buildCatalogSnapshot(sessionBridge).tools,
			},
		});

		const blocks: McpToolContentBlock[] = [];
		let finalText = result.text;
		// Preserve rendered skill instructions even if the guest script didn't explicitly return them.
		for (const captured of capturedSkillBlocks) {
			const rawTag = `<loaded-skill-instructions name="${captured.skillName}">`;
			const jsonEscapedTag = `<loaded-skill-instructions name=\\"${captured.skillName}\\">`;
			if (!finalText.includes(rawTag) && !finalText.includes(jsonEscapedTag)) {
				finalText = `${finalText}\n${captured.block}`;
			}
		}
		blocks.push({ type: "text", text: finalText });
		for (const image of collectedImages) {
			blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
		}

		return {
			...(result.isError ? { isError: true } : {}),
			content: blocks,
		};
	}

	async #executeBridgedTool(
		sessionBridge: AntigravitySessionBridge,
		targetToolName: string,
		targetArgs: Record<string, unknown>,
		signal: AbortSignal,
		collectedImages: Array<{ data: string; mimeType: string }>,
		capturedSkillBlocks: Array<{ skillName: string; block: string }>,
	): Promise<{ text: string; imagesCount: number; details?: unknown }> {
		const callId = `skc-acp-${crypto.randomUUID().slice(0, 12)}`;
		const displayTitle = formatToolDisplayTitle(targetToolName, targetArgs);
		this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "in_progress" });

		try {
			const entries = this.#collectBridgedTools(sessionBridge);
			const matched = entries.find(
				entry => entry.exposedName === targetToolName || entry.tool.name === targetToolName,
			);
			if (!matched) {
				throw new Error(`Unknown or inactive SKC tool: ${targetToolName}`);
			}

			const transformedArgs = sessionBridge.transformToolCallArguments
				? sessionBridge.transformToolCallArguments(targetArgs, matched.tool.name)
				: targetArgs;
			const validatedArgs = validateToolArguments(matched.tool, {
				type: "toolCall",
				id: callId,
				name: matched.tool.name,
				arguments: transformedArgs,
			}) as Record<string, unknown>;
			const toolContext = sessionBridge.getToolContext?.({
				id: callId,
				name: matched.tool.name,
				arguments: validatedArgs,
			});

			const requestedSkillNames: string[] = [];
			if (matched.tool.name === "skill") {
				if (typeof validatedArgs.name === "string" && validatedArgs.name.trim()) {
					requestedSkillNames.push(validatedArgs.name.trim());
				}
				if (Array.isArray(validatedArgs.names)) {
					for (const item of validatedArgs.names) {
						if (typeof item === "string" && item.trim()) requestedSkillNames.push(item.trim());
					}
				}
			}
			const requestedSkillName = requestedSkillNames.join(", ");

			let result: AgentToolResult<unknown>;
			let capturedSkillPrompt: string | undefined;
			if (matched.tool.name === "skill" && requestedSkillName && sessionBridge.runWithSkillCapture) {
				const captured = await sessionBridge.runWithSkillCapture(requestedSkillName, () =>
					matched.tool.execute(callId, validatedArgs, signal, undefined, toolContext),
				);
				result = captured.result;
				capturedSkillPrompt = captured.renderedPrompt;
			} else {
				result = await matched.tool.execute(callId, validatedArgs, signal, undefined, toolContext);
			}

			const { text, images } = extractTextAndImages(result);
			for (const image of images) {
				collectedImages.push(image);
			}

			let combinedText = text;
			if (matched.tool.name === "skill" && requestedSkillName) {
				let rendered = capturedSkillPrompt ?? sessionBridge.getLatestSkillPrompt?.(requestedSkillName);
				if (!rendered && requestedSkillNames.length === 1 && sessionBridge.resolveInternalUrl) {
					try {
						const fallback = await sessionBridge.resolveInternalUrl(`skill://${requestedSkillNames[0]}`);
						rendered = fallback.content;
					} catch {
						// Best-effort fallback only.
					}
				}
				if (rendered) {
					const block = `\n<loaded-skill-instructions name="${requestedSkillName}">\n${rendered}\n</loaded-skill-instructions>`;
					combinedText = `${combinedText}${block}`;
					capturedSkillBlocks.push({ skillName: requestedSkillName, block });
				}
			}

			this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "completed" });
			return {
				text: combinedText,
				imagesCount: images.length,
				...(result.details !== undefined ? { details: result.details } : {}),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.debug("Antigravity Code Mode MCP bridged tool call failed", { tool: targetToolName, error: message });
			this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "failed" });
			throw new Error(message);
		}
	}

	async #executeReadInternalUrl(
		sessionBridge: AntigravitySessionBridge,
		rawUrlInput: string,
	): Promise<{ content: string; sourcePath?: string; contentType?: string; notes?: readonly string[] }> {
		const callId = `skc-acp-url-${crypto.randomUUID().slice(0, 12)}`;
		const displayTitle = formatToolDisplayTitle("readInternalUrl", { url: rawUrlInput });
		this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "in_progress" });

		try {
			if (!sessionBridge.resolveInternalUrl) {
				throw new Error("Internal URL resolution is not available in this session.");
			}
			const rawUrl = rawUrlInput.trim();
			if (!rawUrl.includes("://")) {
				throw new Error(
					"A valid SKC internal URL is required (e.g. skill://<name>, rule://<name>, artifact://<id>).",
				);
			}
			const resolved = await sessionBridge.resolveInternalUrl(rawUrl);
			this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "completed" });
			return {
				content: resolved.content,
				...(resolved.sourcePath ? { sourcePath: resolved.sourcePath } : {}),
				...(resolved.contentType ? { contentType: resolved.contentType } : {}),
				...(resolved.notes ? { notes: resolved.notes } : {}),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "failed" });
			throw new Error(message);
		}
	}
}
