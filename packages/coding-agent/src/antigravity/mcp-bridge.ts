import * as crypto from "node:crypto";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@sayknow-cli/agent-core";
import { flattenToolRootCombinators, toolWireSchema } from "@sayknow-cli/ai/utils/schema";
import { validateToolArguments } from "@sayknow-cli/ai/utils/validation";
import { logger, sanitizeText } from "@sayknow-cli/utils";
import { VERSION } from "@sayknow-cli/utils/dirs";

export const SKC_ANTIGRAVITY_MCP_SERVER_NAME = "skc";
export const READ_INTERNAL_URL_TOOL_NAME = "read_internal_url";
export const INVOKE_SKC_TOOL_NAME = "invoke_skc_tool";

const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const MAX_MCP_TOOL_NAME_LENGTH = 64;

/**
 * Pure filesystem/shell tools already provided natively by Antigravity ACP, plus
 * loop-internal tools that have no meaning inside an ACP turn. All other active
 * SKC tools (skill, skill_discovery, ask, task, subagent, todo_write, monitor,
 * job, ast_grep, ast_edit, lsp, extensions, and connected user MCP tools) are
 * bridged to Antigravity over the local authenticated HTTP MCP server.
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
	descriptor: McpToolDescriptor;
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

function convertToolResultContent(result: AgentToolResult<unknown>): McpToolContentBlock[] {
	const blocks: McpToolContentBlock[] = [];
	for (const item of result.content ?? []) {
		if (item.type === "text") {
			blocks.push({ type: "text", text: item.text });
		} else if (item.type === "image") {
			blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}
	if (blocks.length === 0) {
		blocks.push({ type: "text", text: "(completed with no output)" });
	}
	return blocks;
}

function buildReadInternalUrlDescriptor(): McpToolDescriptor {
	return {
		name: READ_INTERNAL_URL_TOOL_NAME,
		description:
			"Read an SKC internal virtual resource URL such as skill://<name>, skill://<name>/<relative-path>, rule://<name>, memory://<path>, artifact://<id>, skc://<path>, agent://<path>, or local://<path>. Always use this tool instead of filesystem read whenever instructions reference an internal URL scheme.",
		inputSchema: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description:
						"Internal SKC URL to read (e.g. skill://stageshow, skill://unslop/references/guide.md, rule://style, artifact://123).",
				},
			},
			required: ["url"],
			additionalProperties: false,
		},
	};
}

function buildInvokeSkcToolDescriptor(): McpToolDescriptor {
	return {
		name: INVOKE_SKC_TOOL_NAME,
		description:
			"Invoke any currently active SKC tool by exact name and JSON arguments object. Use this in the same turn right after `search_tool_bm25` activates a new tool whose schema is not yet listed directly in your MCP tools.",
		inputSchema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Exact name of the active SKC tool to execute (e.g. ast_grep, lsp, github).",
				},
				arguments: {
					type: "object",
					description: "JSON arguments object for the target SKC tool.",
					additionalProperties: true,
				},
			},
			required: ["name"],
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
				: typeof args.agent === "string"
					? args.agent
					: typeof args.command === "string"
						? args.command
						: undefined;
	const raw = detail ? `SKC:${toolName}(${detail})` : `SKC:${toolName}`;
	return sanitizeText(raw).replaceAll("\t", " ").slice(0, 120);
}

export function listBridgedToolNames(sessionBridge: AntigravitySessionBridge | undefined): string[] {
	if (!sessionBridge) return [];
	const usedNames = new Set<string>([READ_INTERNAL_URL_TOOL_NAME, INVOKE_SKC_TOOL_NAME]);
	const names: string[] = [];
	if (sessionBridge.resolveInternalUrl) {
		names.push(READ_INTERNAL_URL_TOOL_NAME);
	}
	let hasDiscoveryTool = false;
	for (const tool of sessionBridge.getActiveTools()) {
		if (!tool?.name || ANTIGRAVITY_EXCLUDED_BRIDGE_TOOLS.has(tool.name)) {
			continue;
		}
		if (tool.name === "search_tool_bm25") {
			hasDiscoveryTool = true;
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
	if (hasDiscoveryTool) {
		names.push(INVOKE_SKC_TOOL_NAME);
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
 * In-process authenticated Streamable HTTP MCP server exposing live SKC tools
 * (skills, internal URLs, interactive `ask` gates, `task` subagent delegation,
 * `todo_write`, `monitor`, `job`, AST/LSP, extensions, and connected user MCP
 * tools) to the local Antigravity ACP server.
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

	/** List exposed bridged tool names for prompt guidance. */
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
			// Bridged tools like `ask` (waiting on human input) and `task` (running subagents)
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
		const usedNames = new Set<string>([READ_INTERNAL_URL_TOOL_NAME, INVOKE_SKC_TOOL_NAME]);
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
					? `${tool.description}\n\nNote: When called through SKC MCP, this tool executes the skill handoff/activation and returns the full rendered SKILL.md instructions directly in the tool result.`
					: tool.description || tool.summary || tool.label || tool.name;

			entries.push({
				exposedName,
				tool,
				descriptor: {
					name: exposedName,
					description,
					inputSchema: buildInputSchema(tool),
				},
			});
		}

		return entries;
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
								name: "skc-antigravity-bridge",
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
		const descriptors: McpToolDescriptor[] = [];
		if (sessionBridge.resolveInternalUrl) {
			descriptors.push(buildReadInternalUrlDescriptor());
		}
		const bridged = this.#collectBridgedTools(sessionBridge);
		let hasDiscoveryTool = false;
		for (const entry of bridged) {
			if (entry.tool.name === "search_tool_bm25") {
				hasDiscoveryTool = true;
			}
			descriptors.push(entry.descriptor);
		}
		if (hasDiscoveryTool) {
			descriptors.push(buildInvokeSkcToolDescriptor());
		}
		return { tools: descriptors };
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

		const callId = `skc-acp-${crypto.randomUUID().slice(0, 12)}`;
		const displayTitle = formatToolDisplayTitle(toolName, argsObject);
		this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "in_progress" });

		try {
			if (toolName === READ_INTERNAL_URL_TOOL_NAME) {
				const result = await this.#executeReadInternalUrl(sessionBridge, argsObject);
				this.#options.onToolActivity?.({
					toolCallId: callId,
					title: displayTitle,
					status: result.isError ? "failed" : "completed",
				});
				return result;
			}

			let targetToolName = toolName;
			let targetArgs = argsObject;
			if (toolName === INVOKE_SKC_TOOL_NAME) {
				const delegatedName = typeof argsObject.name === "string" ? argsObject.name.trim() : "";
				if (!delegatedName || delegatedName === INVOKE_SKC_TOOL_NAME) {
					this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "failed" });
					return {
						isError: true,
						content: [{ type: "text", text: "invoke_skc_tool requires a concrete active tool `name`." }],
					};
				}
				targetToolName = delegatedName;
				targetArgs =
					argsObject.arguments && typeof argsObject.arguments === "object" && !Array.isArray(argsObject.arguments)
						? ({ ...(argsObject.arguments as Record<string, unknown>) } as Record<string, unknown>)
						: {};
			}

			const entries = this.#collectBridgedTools(sessionBridge);
			const matched = entries.find(
				entry => entry.exposedName === targetToolName || entry.tool.name === targetToolName,
			);
			if (!matched) {
				this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "failed" });
				return {
					isError: true,
					content: [{ type: "text", text: `Unknown or inactive SKC tool: ${targetToolName}` }],
				};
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
			const signal = this.#options.getActiveTurnSignal?.();

			const requestedSkillName =
				matched.tool.name === "skill" && typeof validatedArgs.name === "string" ? validatedArgs.name.trim() : "";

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
			const blocks = convertToolResultContent(result);

			// SkillTool delivers the rendered SKILL.md via `sendCustomMessage` for SKC's native
			// AgentLoop, which Antigravity does not see mid-turn. Inline the rendered skill body
			// directly into the MCP tool result so Antigravity can execute the skill immediately.
			if (matched.tool.name === "skill" && requestedSkillName) {
				let rendered = capturedSkillPrompt ?? sessionBridge.getLatestSkillPrompt?.(requestedSkillName);
				if (!rendered && sessionBridge.resolveInternalUrl) {
					try {
						const fallback = await sessionBridge.resolveInternalUrl(`skill://${requestedSkillName}`);
						rendered = fallback.content;
					} catch {
						// Best-effort fallback only.
					}
				}
				if (rendered) {
					blocks.push({
						type: "text",
						text: `\n<loaded-skill-instructions name="${requestedSkillName}">\n${rendered}\n</loaded-skill-instructions>`,
					});
				}
			}

			if (matched.tool.name === "search_tool_bm25") {
				blocks.push({
					type: "text",
					text: `\nNote: Newly activated SKC tools are immediately callable in this turn via \`${INVOKE_SKC_TOOL_NAME}\` (pass \`name\` and \`arguments\`) and will appear directly in your MCP tool list on the next turn.`,
				});
			}

			this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "completed" });
			return { content: blocks };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.debug("Antigravity MCP bridge tool call failed", { tool: toolName, error: message });
			this.#options.onToolActivity?.({ toolCallId: callId, title: displayTitle, status: "failed" });
			return {
				isError: true,
				content: [{ type: "text", text: message }],
			};
		}
	}

	async #executeReadInternalUrl(
		sessionBridge: AntigravitySessionBridge,
		args: Record<string, unknown>,
	): Promise<{ content: McpToolContentBlock[]; isError?: boolean }> {
		if (!sessionBridge.resolveInternalUrl) {
			return {
				isError: true,
				content: [{ type: "text", text: "Internal URL resolution is not available in this session." }],
			};
		}
		const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
		if (!rawUrl?.includes("://")) {
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: "A valid SKC internal URL is required (e.g. skill://<name>, rule://<name>, artifact://<id>).",
					},
				],
			};
		}
		const resolved = await sessionBridge.resolveInternalUrl(rawUrl);
		const headerParts: string[] = [];
		if (resolved.sourcePath) headerParts.push(`Source: ${resolved.sourcePath}`);
		if (resolved.notes && resolved.notes.length > 0) headerParts.push(`Notes: ${resolved.notes.join("; ")}`);
		const text = headerParts.length > 0 ? `${headerParts.join("\n")}\n\n${resolved.content}` : resolved.content;
		return { content: [{ type: "text", text }] };
	}
}
