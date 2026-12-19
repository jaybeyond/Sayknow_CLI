/**
 * Code Mode MCP Gateway for external/runtime MCP servers connected by SKC.
 *
 * Collapses arbitrarily many connected MCP tools (from `.mcp.json`, Claude/Cursor/Codex configs,
 * or SKC plugin MCP bundles) into a fixed 2-tool Code Mode surface (`mcp_search` + `mcp_execute`)
 * backed by the shared QuickJS WASM sandbox.
 */
import type { AgentToolUpdateCallback } from "@sayknow-cli/agent-core";
import type { ImageContent, TextContent } from "@sayknow-cli/ai";
import { toolWireSchema } from "@sayknow-cli/ai/utils/schema";
import * as z from "zod/v4";
import { buildCodeModeCatalogEntries, createCodeModeMcpHandler } from "../code-mode-mcp";
import type { CustomTool, CustomToolContext, CustomToolResult } from "../extensibility/custom-tools/types";
import type { MCPResourceReadResult } from "./types";

export const MCP_CODE_MODE_SEARCH_TOOL_NAME = "mcp_search";
export const MCP_CODE_MODE_EXECUTE_TOOL_NAME = "mcp_execute";

const mcpSearchParamsSchema = z.object({
	code: z
		.string()
		.optional()
		.describe("JavaScript/TypeScript code evaluated against the frozen read-only `catalog` object."),
	query: z
		.string()
		.optional()
		.describe("Optional space-separated keyword filter across MCP tool names, exposed names, and descriptions."),
});

const mcpExecuteParamsSchema = z.object({
	code: z
		.string()
		.describe(
			"JavaScript/TypeScript code executed in an isolated QuickJS sandbox. Call connected MCP tools via `await skc.tools.<exposedName>(args)` or `await skc.call(name, args)` (alias `env`).",
		),
	timeoutMs: z
		.number()
		.optional()
		.describe("Optional execution timeout in milliseconds (clamped to 1000..600000, default 120000)."),
});

export interface RuntimeMcpCodeModeDetails {
	readonly mode: "search" | "execute";
	readonly toolCount: number;
	readonly isError?: boolean;
}

export interface RuntimeMcpCodeModeGatewayOptions {
	readonly getTools: () => readonly CustomTool[];
	readonly readResource?: (serverName: string, uri: string) => Promise<MCPResourceReadResult | undefined>;
	readonly maxToolCallsPerExecute?: number;
}

function extractTextAndImages(result: CustomToolResult<unknown>): {
	text: string;
	images: { data: string; mimeType: string }[];
} {
	const textParts: string[] = [];
	const images: { data: string; mimeType: string }[] = [];
	for (const block of result.content) {
		if (block.type === "text" && typeof (block as TextContent).text === "string") {
			textParts.push((block as TextContent).text);
		} else if (block.type === "image") {
			const img = block as ImageContent;
			if (typeof img.data === "string" && typeof img.mimeType === "string") {
				images.push({ data: img.data, mimeType: img.mimeType });
			}
		}
	}
	return { text: textParts.join("\n"), images };
}

function parseMcpResourceUri(rawUri: string): { serverName: string; uri: string } | undefined {
	if (!rawUri.startsWith("mcp://")) return undefined;
	const rest = rawUri.slice("mcp://".length);
	const slashIndex = rest.indexOf("/");
	if (slashIndex <= 0) return undefined;
	const serverName = rest.slice(0, slashIndex).trim();
	const uri = rest.slice(slashIndex + 1).trim();
	if (!serverName || !uri) return undefined;
	return { serverName, uri };
}

function resolveRuntimeTool(tools: readonly CustomTool[], requestedName: string): CustomTool | undefined {
	const trimmed = requestedName.trim();
	const exact = tools.find(tool => tool.name === trimmed);
	if (exact) return exact;
	const catalog = buildCodeModeCatalogEntries(
		tools.map(tool => ({
			name: tool.name,
			description: tool.description,
			inputSchema: toolWireSchema({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
			}) as Record<string, unknown>,
		})),
	);
	const byExposed = catalog.find(entry => entry.exposedName === trimmed);
	if (byExposed) {
		return tools.find(tool => tool.name === byExposed.name);
	}
	// Also support `<server>:<mcpToolName>` or `<server>/<mcpToolName>` shorthand.
	const sepMatch = /^([^:/]+)[:/](.+)$/.exec(trimmed);
	if (sepMatch) {
		const [, serverName, rawToolName] = sepMatch;
		return tools.find(tool => tool.mcpServerName === serverName && tool.mcpToolName === rawToolName);
	}
	return undefined;
}

/**
 * Create the fixed 2-tool Code Mode MCP gateway (`mcp_search` + `mcp_execute`) for connected external MCP tools.
 */
export function createRuntimeMcpCodeModeTools(
	options: RuntimeMcpCodeModeGatewayOptions,
): [
	CustomTool<typeof mcpSearchParamsSchema, RuntimeMcpCodeModeDetails>,
	CustomTool<typeof mcpExecuteParamsSchema, RuntimeMcpCodeModeDetails>,
] {
	const buildHandler = (ctx: CustomToolContext) =>
		createCodeModeMcpHandler({
			serverName: "skc-runtime-mcp-code-mode",
			globalName: "skc",
			maxToolCallsPerExecute: options.maxToolCallsPerExecute,
			getCatalog: () => {
				const liveTools = options.getTools();
				const entries = buildCodeModeCatalogEntries(
					liveTools.map(tool => ({
						name: tool.name,
						description: tool.description,
						inputSchema: toolWireSchema({
							name: tool.name,
							description: tool.description,
							parameters: tool.parameters,
						}) as Record<string, unknown>,
						tags: tool.mcpServerName ? [`server:${tool.mcpServerName}`] : undefined,
					})),
				);
				return {
					tools: entries,
					internalUrlSchemes: options.readResource ? ["mcp://"] : [],
					hasInternalUrls: Boolean(options.readResource),
					resourceSchemes: options.readResource ? ["mcp://"] : [],
					hasResources: Boolean(options.readResource),
				};
			},
			callTool: async (name, args, signal) => {
				const liveTools = options.getTools();
				const target = resolveRuntimeTool(liveTools, name);
				if (!target) {
					throw new Error(
						`Unknown MCP tool "${name}". Call ${MCP_CODE_MODE_SEARCH_TOOL_NAME} to inspect available MCP tools.`,
					);
				}
				const toolCallId = `mcp_cm_${crypto.randomUUID().slice(0, 8)}`;
				const result = await target.execute(toolCallId, args, undefined, ctx, signal);
				const { text, images } = extractTextAndImages(result);
				const detailsRecord =
					result.details && typeof result.details === "object"
						? (result.details as { isError?: unknown })
						: undefined;
				return {
					text,
					images,
					details: result.details,
					isError: detailsRecord?.isError === true,
				};
			},
			readResource: options.readResource
				? async uri => {
						const parsed = parseMcpResourceUri(uri);
						if (!parsed) {
							throw new Error(
								`Invalid MCP resource URI "${uri}". Expected format: mcp://<serverName>/<resourceUri>`,
							);
						}
						const resource = await options.readResource!(parsed.serverName, parsed.uri);
						if (!resource) {
							throw new Error(`MCP resource not found: ${uri}`);
						}
						const text = resource.contents
							.map(item =>
								item.text !== undefined ? item.text : item.blob ? `[base64:${item.blob.length} chars]` : "",
							)
							.filter(Boolean)
							.join("\n");
						return {
							content: text,
							sourcePath: parsed.uri,
							contentType: resource.contents[0]?.mimeType,
						};
					}
				: undefined,
		});

	const searchTool: CustomTool<typeof mcpSearchParamsSchema, RuntimeMcpCodeModeDetails> = {
		name: MCP_CODE_MODE_SEARCH_TOOL_NAME,
		label: "MCP Search (Code Mode)",
		description:
			"Search connected external MCP tools and inspect their JSON Schemas without side effects. Supports `query`, QuickJS `code` over frozen `catalog`, or no args for a compact summary.",
		parameters: mcpSearchParamsSchema,
		async execute(
			_toolCallId: string,
			params: z.infer<typeof mcpSearchParamsSchema>,
			_onUpdate: AgentToolUpdateCallback<RuntimeMcpCodeModeDetails> | undefined,
			ctx: CustomToolContext,
			signal?: AbortSignal,
		): Promise<CustomToolResult<RuntimeMcpCodeModeDetails>> {
			const handler = buildHandler(ctx);
			const result = await handler.handleSearch(
				{
					...(params.code !== undefined ? { code: params.code } : {}),
					...(params.query !== undefined ? { query: params.query } : {}),
				},
				signal,
			);
			const content: (TextContent | ImageContent)[] = result.content.map(block =>
				block.type === "image"
					? { type: "image", data: block.data ?? "", mimeType: block.mimeType ?? "image/png" }
					: { type: "text", text: block.text ?? "" },
			);
			return {
				content,
				details: {
					mode: "search",
					toolCount: options.getTools().length,
					isError: result.isError,
				},
			};
		},
	};

	const executeTool: CustomTool<typeof mcpExecuteParamsSchema, RuntimeMcpCodeModeDetails> = {
		name: MCP_CODE_MODE_EXECUTE_TOOL_NAME,
		label: "MCP Execute (Code Mode)",
		description:
			"Execute JavaScript/TypeScript inside an isolated QuickJS sandbox to call connected external MCP tools (`await skc.tools.<name>(args)` / `await skc.call(name, args)` / `await skc.listTools()`), chain calls, and filter results.",
		parameters: mcpExecuteParamsSchema,
		async execute(
			_toolCallId: string,
			params: z.infer<typeof mcpExecuteParamsSchema>,
			_onUpdate: AgentToolUpdateCallback<RuntimeMcpCodeModeDetails> | undefined,
			ctx: CustomToolContext,
			signal?: AbortSignal,
		): Promise<CustomToolResult<RuntimeMcpCodeModeDetails>> {
			const handler = buildHandler(ctx);
			const result = await handler.handleExecute(
				{
					code: params.code,
					...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
				},
				signal,
			);
			const content: (TextContent | ImageContent)[] = result.content.map(block =>
				block.type === "image"
					? { type: "image", data: block.data ?? "", mimeType: block.mimeType ?? "image/png" }
					: { type: "text", text: block.text ?? "" },
			);
			return {
				content,
				details: {
					mode: "execute",
					toolCount: options.getTools().length,
					isError: result.isError,
				},
			};
		},
	};

	return [searchTool, executeTool];
}
