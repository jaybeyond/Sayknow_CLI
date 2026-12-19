/**
 * Reusable Code Mode MCP protocol handler (`search` + `execute`).
 *
 * Implements the unified Code Mode MCP contract across all SKC internal MCP servers
 * (SDK MCP, Coordinator MCP, Antigravity MCP bridge, and Runtime MCP gateway):
 * - `initialize`: sets `capabilities.tools.listChanged = false`.
 * - `tools/list`: always returns only `[search, execute]` (or `[]` when unavailable).
 * - `tools/call`: dispatches `search` / `execute` via QuickJS WASM sandbox, and fails closed
 *   on direct calls to underlying tool names with explicit Code Mode guidance.
 */
import { VERSION } from "@sayknow-cli/utils/dirs";
import {
	CODE_MODE_DEFAULT_EXECUTE_TIMEOUT_MS,
	CODE_MODE_DEFAULT_MAX_TOOL_CALLS,
	CODE_MODE_DEFAULT_SEARCH_TIMEOUT_MS,
	type CodeModeCatalogSnapshot,
	type CodeModeToolCatalogEntry,
	clampCodeModeTimeoutMs,
	runCodeModeExecute,
	runCodeModeSearch,
} from "./sandbox";

export const CODE_MODE_SEARCH_TOOL_NAME = "search";
export const CODE_MODE_EXECUTE_TOOL_NAME = "execute";
export const CODE_MODE_TOOL_NAMES = [CODE_MODE_SEARCH_TOOL_NAME, CODE_MODE_EXECUTE_TOOL_NAME] as const;

export interface CodeModeMcpToolDescriptor {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
}

export interface CodeModeMcpContentBlock {
	readonly type: "text" | "image";
	readonly text?: string;
	readonly data?: string;
	readonly mimeType?: string;
}

export interface CodeModeMcpCallResult {
	readonly content: CodeModeMcpContentBlock[];
	readonly isError?: boolean;
}

export interface CodeModeToolInvokeResult {
	readonly text: string;
	readonly images?: readonly { data: string; mimeType: string }[];
	readonly details?: unknown;
	readonly isError?: boolean;
	readonly preservedInstructions?: readonly string[];
}

export interface CodeModeResourceReadResult {
	readonly content: string;
	readonly sourcePath?: string;
	readonly contentType?: string;
	readonly notes?: readonly string[];
}

export interface CodeModeToolActivityEvent {
	readonly toolName: string;
	readonly status: "in_progress" | "completed" | "failed";
}

export interface CodeModeJsonRpcRequest {
	readonly jsonrpc?: unknown;
	readonly id?: string | number | null;
	readonly method?: unknown;
	readonly params?: unknown;
}

export interface CodeModeJsonRpcResponse {
	readonly jsonrpc: "2.0";
	readonly id: string | number | null;
	readonly result?: unknown;
	readonly error?: {
		readonly code: number;
		readonly message: string;
		readonly data?: unknown;
	};
}

export interface CodeModeToolAdapter {
	readonly serverName: string;
	readonly serverVersion?: string;
	readonly protocolVersion?: string;
	readonly supportedProtocolVersions?: readonly string[];
	readonly globalName?: string;
	readonly maxToolCallsPerExecute?: number;
	readonly includePromptsAndResourcesCapabilities?: boolean;
	isReady?(): boolean;
	getCatalog(): CodeModeCatalogSnapshot | Promise<CodeModeCatalogSnapshot>;
	callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CodeModeToolInvokeResult>;
	readResource?(uri: string, signal: AbortSignal): Promise<CodeModeResourceReadResult>;
	onToolActivity?(event: CodeModeToolActivityEvent): void;
}

const DEFAULT_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18"] as const;
const MAX_SUMMARY_CHARS = 120;

/** Sanitize a raw tool name into a JS-identifier-safe `exposedName`. */
export function sanitizeExposedToolName(rawName: string): string {
	const cleaned = rawName
		.replace(/[^A-Za-z0-9_]/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");
	if (!cleaned) return "tool";
	return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

/**
 * Assign deterministic, collision-free `exposedName` identifiers across a catalog of raw tool definitions.
 */
export function buildCodeModeCatalogEntries(
	rawTools: readonly {
		name: string;
		description: string;
		inputSchema: Record<string, unknown>;
		tags?: readonly string[];
	}[],
): CodeModeToolCatalogEntry[] {
	const usedExposed = new Set<string>();
	const entries: CodeModeToolCatalogEntry[] = [];
	for (const tool of rawTools) {
		const base = sanitizeExposedToolName(tool.name);
		let exposedName = base;
		let suffix = 2;
		while (usedExposed.has(exposedName)) {
			exposedName = `${base}_${suffix}`;
			suffix += 1;
		}
		usedExposed.add(exposedName);
		entries.push({
			name: tool.name,
			exposedName,
			description: tool.description,
			inputSchema: tool.inputSchema,
			...(tool.tags ? { tags: tool.tags } : {}),
		});
	}
	return entries;
}

export function summarizeToolDescription(description: string): string {
	const normalized = description.replace(/\s+/g, " ").trim();
	if (!normalized) return "";
	const firstSentenceEnd = normalized.search(/[.!?](?:\s|$)/);
	const candidate = firstSentenceEnd >= 0 ? normalized.slice(0, firstSentenceEnd + 1) : normalized;
	return candidate.length <= MAX_SUMMARY_CHARS ? candidate : `${candidate.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

export function buildCodeModeSearchDescriptor(globalName = "skc"): CodeModeMcpToolDescriptor {
	return {
		name: CODE_MODE_SEARCH_TOOL_NAME,
		description: `Search available ${globalName} tools and inspect their input schemas without executing side effects.`,
		inputSchema: {
			type: "object",
			properties: {
				code: {
					type: "string",
					description: "JavaScript/TypeScript code evaluated against the frozen read-only `catalog` object.",
				},
				query: {
					type: "string",
					description:
						"Optional space-separated keyword filter across tool names, exposed names, and descriptions.",
				},
			},
			additionalProperties: false,
		},
	};
}

export function buildCodeModeExecuteDescriptor(globalName = "skc"): CodeModeMcpToolDescriptor {
	return {
		name: CODE_MODE_EXECUTE_TOOL_NAME,
		description: `Execute JavaScript/TypeScript code inside an isolated QuickJS sandbox to call tools via ${globalName}.tools.<name>(args) / ${globalName}.call(name, args) and process results.`,
		inputSchema: {
			type: "object",
			properties: {
				code: {
					type: "string",
					description:
						"JavaScript/TypeScript code to run in the sandbox. Supports top-level await/return or returning an async function.",
				},
				timeoutMs: {
					type: "number",
					description: "Optional execution timeout in milliseconds (clamped to 1000..600000, default 120000).",
				},
			},
			required: ["code"],
			additionalProperties: false,
		},
	};
}

export function buildCodeModeToolDescriptors(globalName = "skc"): CodeModeMcpToolDescriptor[] {
	return [buildCodeModeSearchDescriptor(globalName), buildCodeModeExecuteDescriptor(globalName)];
}

export function filterCatalogByQuery(
	catalog: CodeModeCatalogSnapshot,
	query: string,
): readonly CodeModeToolCatalogEntry[] {
	const tokens = query
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter(token => token.length > 0);
	if (tokens.length === 0) return catalog.tools;
	return catalog.tools.filter(entry => {
		const haystack = `${entry.name}\n${entry.exposedName}\n${entry.description}`.toLowerCase();
		return tokens.every(token => haystack.includes(token));
	});
}

function resolveCatalogToolName(catalog: CodeModeCatalogSnapshot, requestedName: string): string {
	const trimmed = requestedName.trim();
	const exact = catalog.tools.find(tool => tool.name === trimmed || tool.exposedName === trimmed);
	return exact ? exact.name : trimmed;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textIncludesInstruction(output: string, instruction: string): boolean {
	const trimmed = instruction.trim();
	if (!trimmed) return true;
	if (output.includes(trimmed)) return true;
	const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
	return output.includes(jsonEscaped);
}

export interface CodeModeMcpHandler {
	readonly descriptors: readonly CodeModeMcpToolDescriptor[];
	readonly activeCallCount: number;
	handleJsonRpc(request: CodeModeJsonRpcRequest, signal?: AbortSignal): Promise<CodeModeJsonRpcResponse>;
	handleSearch(args: Record<string, unknown>, signal?: AbortSignal): Promise<CodeModeMcpCallResult>;
	handleExecute(args: Record<string, unknown>, signal?: AbortSignal): Promise<CodeModeMcpCallResult>;
}

export function createCodeModeMcpHandler(adapter: CodeModeToolAdapter): CodeModeMcpHandler {
	const globalName = adapter.globalName ?? "skc";
	const supportedVersions = adapter.supportedProtocolVersions ?? DEFAULT_PROTOCOL_VERSIONS;
	const defaultVersion = adapter.protocolVersion ?? supportedVersions[supportedVersions.length - 1] ?? "2025-06-18";
	const descriptors = buildCodeModeToolDescriptors(globalName);
	let activeCallCount = 0;

	function negotiateProtocolVersion(params: unknown): string {
		const requested = isObjectRecord(params) ? params.protocolVersion : undefined;
		if (typeof requested === "string" && supportedVersions.includes(requested)) {
			return requested;
		}
		return defaultVersion;
	}

	async function handleSearch(args: Record<string, unknown>, signal?: AbortSignal): Promise<CodeModeMcpCallResult> {
		if (adapter.isReady && !adapter.isReady()) {
			return { isError: true, content: [{ type: "text", text: `${adapter.serverName} is not ready.` }] };
		}
		const catalog = await adapter.getCatalog();
		const code = typeof args.code === "string" ? args.code.trim() : "";
		if (code.length > 0) {
			const sandboxResult = await runCodeModeSearch({
				code,
				catalog,
				timeoutMs: CODE_MODE_DEFAULT_SEARCH_TIMEOUT_MS,
				signal,
			});
			return {
				isError: sandboxResult.isError || undefined,
				content: [{ type: "text", text: sandboxResult.text }],
			};
		}

		const query = typeof args.query === "string" ? args.query.trim() : "";
		if (query.length > 0) {
			const matched = filterCatalogByQuery(catalog, query);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								query,
								matchCount: matched.length,
								tools: matched,
								resourceSchemes: catalog.resourceSchemes ?? catalog.internalUrlSchemes,
								hasResources: catalog.hasResources ?? catalog.hasInternalUrls,
							},
							null,
							2,
						),
					},
				],
			};
		}

		return {
			content: [
				{
					type: "text",
					text: JSON.stringify(
						{
							toolCount: catalog.tools.length,
							tools: catalog.tools.map(tool => ({
								name: tool.name,
								exposedName: tool.exposedName,
								summary: summarizeToolDescription(tool.description),
							})),
							resourceSchemes: catalog.resourceSchemes ?? catalog.internalUrlSchemes,
							hasResources: catalog.hasResources ?? catalog.hasInternalUrls,
						},
						null,
						2,
					),
				},
			],
		};
	}

	async function handleExecute(args: Record<string, unknown>, signal?: AbortSignal): Promise<CodeModeMcpCallResult> {
		if (adapter.isReady && !adapter.isReady()) {
			return { isError: true, content: [{ type: "text", text: `${adapter.serverName} is not ready.` }] };
		}
		const code = typeof args.code === "string" ? args.code : "";
		if (code.trim().length === 0) {
			return {
				isError: true,
				content: [{ type: "text", text: "Code Mode execute requires a non-empty 'code' string." }],
			};
		}
		const timeoutMs = clampCodeModeTimeoutMs(args.timeoutMs, CODE_MODE_DEFAULT_EXECUTE_TIMEOUT_MS);
		const collectedImages: { data: string; mimeType: string }[] = [];
		const preservedInstructions: string[] = [];

		const sandboxResult = await runCodeModeExecute({
			code,
			globalName,
			maxToolCalls: adapter.maxToolCallsPerExecute ?? CODE_MODE_DEFAULT_MAX_TOOL_CALLS,
			timeoutMs,
			signal,
			bridge: {
				callTool: async (requestedName, toolArgs, callSignal) => {
					const catalog = await adapter.getCatalog();
					const resolvedName = resolveCatalogToolName(catalog, requestedName);
					adapter.onToolActivity?.({ toolName: resolvedName, status: "in_progress" });
					try {
						const result = await adapter.callTool(resolvedName, toolArgs, callSignal);
						if (result.images && result.images.length > 0) {
							for (const image of result.images) {
								collectedImages.push({ data: image.data, mimeType: image.mimeType });
							}
						}
						if (result.preservedInstructions) {
							for (const instruction of result.preservedInstructions) {
								if (instruction.trim().length > 0) preservedInstructions.push(instruction);
							}
						}
						adapter.onToolActivity?.({
							toolName: resolvedName,
							status: result.isError ? "failed" : "completed",
						});
						return {
							text: result.text,
							imagesCount: result.images?.length ?? 0,
							...(result.details !== undefined ? { details: result.details } : {}),
							...(result.isError ? { isError: true } : {}),
						};
					} catch (error) {
						adapter.onToolActivity?.({ toolName: resolvedName, status: "failed" });
						throw error;
					}
				},
				readInternalUrl: adapter.readResource
					? async (uri, callSignal) => await adapter.readResource!(uri, callSignal)
					: undefined,
				listTools: async () => (await adapter.getCatalog()).tools,
			},
		});

		let finalText = sandboxResult.text;
		for (const instruction of preservedInstructions) {
			if (!textIncludesInstruction(finalText, instruction)) {
				finalText = `${finalText}\n\n<loaded-instructions>\n${instruction}\n</loaded-instructions>`;
			}
		}

		const content: CodeModeMcpContentBlock[] = [{ type: "text", text: finalText }];
		for (const image of collectedImages) {
			content.push({ type: "image", data: image.data, mimeType: image.mimeType });
		}
		return {
			content,
			isError: sandboxResult.isError || undefined,
		};
	}

	async function handleJsonRpc(
		request: CodeModeJsonRpcRequest,
		signal?: AbortSignal,
	): Promise<CodeModeJsonRpcResponse> {
		const id = (request.id ?? null) as string | number | null;
		const method = typeof request.method === "string" ? request.method : "";
		if (method === "initialize") {
			const capabilities: Record<string, unknown> = {
				tools: { listChanged: false },
			};
			if (adapter.includePromptsAndResourcesCapabilities) {
				capabilities.prompts = {};
				capabilities.resources = {};
			}
			return {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: negotiateProtocolVersion(request.params),
					capabilities,
					serverInfo: {
						name: adapter.serverName,
						version: adapter.serverVersion ?? VERSION,
					},
				},
			};
		}
		if (method === "ping") {
			return { jsonrpc: "2.0", id, result: {} };
		}
		if (method === "prompts/list" && adapter.includePromptsAndResourcesCapabilities) {
			return { jsonrpc: "2.0", id, result: { prompts: [] } };
		}
		if (method === "resources/list" && adapter.includePromptsAndResourcesCapabilities) {
			return { jsonrpc: "2.0", id, result: { resources: [] } };
		}
		if (method === "tools/list") {
			if (adapter.isReady && !adapter.isReady()) {
				return { jsonrpc: "2.0", id, result: { tools: [] } };
			}
			return { jsonrpc: "2.0", id, result: { tools: [...descriptors] } };
		}
		if (method === "tools/call") {
			const params = isObjectRecord(request.params) ? request.params : {};
			const toolName = typeof params.name === "string" ? params.name.trim() : "";
			const toolArgs = isObjectRecord(params.arguments) ? params.arguments : {};
			activeCallCount += 1;
			try {
				if (toolName === CODE_MODE_SEARCH_TOOL_NAME) {
					return { jsonrpc: "2.0", id, result: await handleSearch(toolArgs, signal) };
				}
				if (toolName === CODE_MODE_EXECUTE_TOOL_NAME) {
					return { jsonrpc: "2.0", id, result: await handleExecute(toolArgs, signal) };
				}
				return {
					jsonrpc: "2.0",
					id,
					result: {
						isError: true,
						content: [
							{
								type: "text",
								text: `Direct tool calls are disabled in Code Mode (got "${toolName || "(empty)"}"). Use "${CODE_MODE_SEARCH_TOOL_NAME}" to inspect schemas and "${CODE_MODE_EXECUTE_TOOL_NAME}" to call tools via ${globalName}.tools.<name>(args) or ${globalName}.call(name, args).`,
							},
						],
					},
				};
			} finally {
				activeCallCount = Math.max(0, activeCallCount - 1);
			}
		}
		return {
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `unknown_method:${method}` },
		};
	}

	return {
		descriptors,
		get activeCallCount() {
			return activeCallCount;
		},
		handleJsonRpc,
		handleSearch,
		handleExecute,
	};
}
