import { $env, extractHttpStatusFromError, fetchWithRetry } from "@sayknow-cli/utils";
import { getEnvApiKey } from "../stream";
import type {
	Api,
	AssistantMessage,
	Context,
	DeveloperMessage,
	Message,
	Model,
	StreamFunction,
	StreamOptions,
	Tool,
	ToolChoice,
	ToolResultMessage,
	UserMessage,
} from "../types";
import { normalizeSystemPrompts } from "../utils";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { transportFailureFacts } from "../utils/fallback-transport";
import { finalizeErrorMessage, type RawHttpRequestDump } from "../utils/http-inspector";
import {
	getProviderFirstEventTimeoutFallbackMs,
	getProviderStreamIdleTimeoutFallbackMs,
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import { parseStreamingJson } from "../utils/json-parse";
import { isLocalBaseUrl, sanitizeLocalApiKey } from "../utils/local-endpoint";
import { resolveRetryBudget } from "../utils/retry-budget";
import { flattenToolRootCombinators, toolWireSchema } from "../utils/schema";
import {
	isForcedToolChoiceUnsupportedError,
	markToolChoiceIncapability,
	resolveToolChoice,
} from "../utils/tool-choice-capability";
import { transformMessages } from "./transform-messages";
import { degradeInvalidImageDataToText, isValidBase64ImageData, joinTextWithImagePlaceholder } from "./vision-guard";

export interface OllamaChatOptions extends StreamOptions {
	reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	toolChoice?: ToolChoice;
	/** Explicit Ollama `options.num_ctx` override for `/api/chat`. */
	numCtx?: number;
	/** Explicit Ollama `keep_alive` duration (e.g. `"10m"`, `0`, `-1`). */
	keepAlive?: string | number;
}

type OllamaFunctionTool = {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
};

type OllamaMessage = {
	role: "system" | "user" | "assistant" | "tool";
	content: string;
	images?: string[];
	thinking?: string;
	tool_calls?: Array<{
		type: "function";
		function: {
			index?: number;
			name: string;
			arguments: Record<string, unknown>;
		};
	}>;
	tool_name?: string;
};

type OllamaChatChunk = {
	message?: {
		role?: string;
		content?: string;
		thinking?: string;
		tool_calls?: Array<{
			type?: string;
			function?: {
				index?: number;
				name?: string;
				arguments?: Record<string, unknown> | string;
			};
		}>;
	};
	done?: boolean;
	done_reason?: string;
	prompt_eval_count?: number;
	eval_count?: number;
};

type InternalToolCallBlock = AssistantMessage["content"][number] & {
	type: "toolCall";
	partialJson?: string;
};

function normalizeBaseUrl(baseUrl?: string, provider?: string): string {
	const value = baseUrl?.trim();
	if (!value) {
		return provider === "ollama" ? "http://127.0.0.1:11434" : "https://ollama.com";
	}
	const trimmed = value.replace(/\/+$/g, "");
	if (trimmed.endsWith("/api")) return trimmed.slice(0, -4);
	if (trimmed.endsWith("/v1")) return trimmed.slice(0, -3);
	return trimmed;
}

function mapReasoning(reasoning: OllamaChatOptions["reasoning"]): boolean | "low" | "medium" | "high" | undefined {
	switch (reasoning) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
		case "xhigh":
		case "max":
			return "high";
		default:
			return undefined;
	}
}

function mapToolChoice(toolChoice: ToolChoice | undefined): "auto" | "none" | "required" | undefined {
	if (!toolChoice || toolChoice === "auto") {
		return undefined;
	}
	if (toolChoice === "none") {
		return "none";
	}
	if (toolChoice === "required" || toolChoice === "any") {
		return "required";
	}
	if (typeof toolChoice === "object") {
		return "required";
	}
	return undefined;
}

function getNamedToolChoiceName(toolChoice: ToolChoice | undefined): string | undefined {
	if (!toolChoice || typeof toolChoice === "string") {
		return undefined;
	}
	if ("function" in toolChoice) {
		return toolChoice.function.name;
	}
	return toolChoice.name;
}

function selectToolsForToolChoice(tools: Tool[] | undefined, toolChoice: ToolChoice | undefined): Tool[] | undefined {
	const toolName = getNamedToolChoiceName(toolChoice);
	if (!toolName || !tools) {
		return tools;
	}
	for (const tool of tools) {
		if (tool.name === toolName) {
			return [tool];
		}
	}
	return [];
}

function toPlainContent(
	content: string | Array<{ type: "text" | "image"; text?: string; data?: string }>,
	supportsImages: boolean,
): {
	content: string;
	images?: string[];
} {
	if (typeof content === "string") {
		return { content };
	}
	const textParts: string[] = [];
	const images: string[] = [];
	let omittedImages = false;
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") {
			textParts.push(block.text);
		}
		if (block.type === "image") {
			if (typeof block.data === "string" && isValidBase64ImageData(block.data)) {
				if (supportsImages) {
					images.push(block.data);
				} else {
					omittedImages = true;
				}
			} else if (typeof block.data === "string") {
				const degraded = degradeInvalidImageDataToText(block.data);
				if (degraded.length > 0) {
					textParts.push(degraded);
				}
			}
		}
	}
	return {
		content: joinTextWithImagePlaceholder(textParts.join("\n"), omittedImages),
		...(images.length > 0 ? { images } : {}),
	};
}

function convertMessage(message: Message, supportsImages: boolean): OllamaMessage {
	if (message.role === "user") {
		const converted = toPlainContent(message.content as UserMessage["content"], supportsImages);
		return { role: "user", ...converted };
	}
	if (message.role === "developer") {
		const converted = toPlainContent(message.content as DeveloperMessage["content"], supportsImages);
		return { role: "system", ...converted };
	}
	if (message.role === "toolResult") {
		const converted = toPlainContent(message.content as ToolResultMessage["content"], supportsImages);
		return {
			role: "tool",
			tool_name: message.toolName,
			...converted,
		};
	}
	const text: string[] = [];
	const thinking: string[] = [];
	const toolCalls: NonNullable<OllamaMessage["tool_calls"]> = [];
	for (const block of message.content) {
		if (block.type === "text") {
			text.push(block.text);
			continue;
		}
		if (block.type === "thinking") {
			thinking.push(block.thinking);
			continue;
		}
		if (block.type === "toolCall") {
			toolCalls.push({
				type: "function",
				function: {
					name: block.name,
					arguments: block.arguments,
				},
			});
		}
	}
	return {
		role: "assistant",
		content: text.join("\n"),
		...(thinking.length > 0 ? { thinking: thinking.join("\n") } : {}),
		...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
	};
}

function convertMessages(model: Model<"ollama-chat">, context: Context): OllamaMessage[] {
	const messages: Message[] = [];
	// Emit one developer message per ordered system prompt. The wire role is mapped to "system"
	// by `convertMessage`, but keeping the prompts separate preserves prefix-cache stability:
	// if only the trailing prompt changes between calls, the leading system messages keep
	// their identical token prefix so KV-cache reuse covers them.
	for (const systemPrompt of normalizeSystemPrompts(context.systemPrompt)) {
		messages.push({
			role: "developer",
			content: systemPrompt,
			timestamp: Date.now(),
		});
	}
	messages.push(...context.messages);
	const isCloud = model.provider === "ollama-cloud";
	const supportsImages = model.input.includes("image");
	return transformMessages(messages, model).map(msg => {
		const converted = convertMessage(msg, supportsImages);
		// Ollama cloud rejects requests when assistant history messages contain the `thinking`
		// field — it's valid in model responses but not accepted as a history input. Strip it
		// to prevent HTTP 400 errors. Local Ollama instances are unaffected.
		if (isCloud && converted.role === "assistant" && converted.thinking) {
			const { thinking: _t, ...rest } = converted;
			return rest;
		}
		return converted;
	});
}

function convertTools(tools: Tool[] | undefined): OllamaFunctionTool[] | undefined {
	if (!tools || tools.length === 0) {
		return undefined;
	}
	return tools.map(tool => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: flattenToolRootCombinators(toolWireSchema(tool)),
		},
	}));
}

function parseEnvNumCtx(): number | undefined {
	const raw = $env.SKC_OLLAMA_NUM_CTX;
	if (!raw) return undefined;
	const parsed = Number(raw.trim());
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseEnvKeepAlive(): string | number | undefined {
	const raw = $env.SKC_OLLAMA_KEEP_ALIVE?.trim();
	if (!raw) return undefined;
	if (/^-?\d+$/.test(raw)) {
		const parsed = Number(raw);
		if (Number.isSafeInteger(parsed)) return parsed;
	}
	return raw;
}

function resolveOllamaRequestOptions(
	model: Model<"ollama-chat">,
	options: OllamaChatOptions | undefined,
): { num_predict?: number; num_ctx?: number } | undefined {
	const rawNumCtx =
		options?.numCtx ?? model.compat?.numCtx ?? (model.provider !== "ollama-cloud" ? parseEnvNumCtx() : undefined);
	const numCtx =
		typeof rawNumCtx === "number" && Number.isSafeInteger(rawNumCtx) && rawNumCtx > 0 ? rawNumCtx : undefined;
	const requestOptions: { num_predict?: number; num_ctx?: number } = {};
	if (options?.maxTokens !== undefined) requestOptions.num_predict = options.maxTokens;
	if (numCtx !== undefined) requestOptions.num_ctx = numCtx;
	return Object.keys(requestOptions).length > 0 ? requestOptions : undefined;
}

function resolveOllamaKeepAlive(
	model: Model<"ollama-chat">,
	options: OllamaChatOptions | undefined,
): string | number | undefined {
	const configured =
		options?.keepAlive ??
		model.compat?.keepAlive ??
		(model.provider !== "ollama-cloud" ? parseEnvKeepAlive() : undefined);
	if (typeof configured === "string") {
		const trimmed = configured.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (typeof configured === "number" && Number.isFinite(configured)) {
		return configured;
	}
	return undefined;
}

export function createChatBody(model: Model<"ollama-chat">, context: Context, options: OllamaChatOptions | undefined) {
	const think = mapReasoning(options?.reasoning);
	const resolved = resolveToolChoice(model, options?.toolChoice);
	const toolChoice = mapToolChoice(resolved.resolvedChoice);

	// Ollama's wire protocol has no named forcing — a named request rides
	// `tool_choice: "required"` with the tool list narrowed to the target
	// (issue #1236). Narrow whenever the resolved choice still forces a tool.
	const shouldNarrowToNamedTool =
		resolved.requestedLevel === "named" &&
		(resolved.resolvedLevel === "named" || resolved.resolvedLevel === "required") &&
		resolved.targetToolName !== undefined;
	const selectedTools =
		shouldNarrowToNamedTool && resolved.targetToolName
			? selectToolsForToolChoice(context.tools, { type: "tool", name: resolved.targetToolName })
			: context.tools;
	const tools = convertTools(selectedTools);
	const ollamaOptions = resolveOllamaRequestOptions(model, options);
	const keepAlive = resolveOllamaKeepAlive(model, options);
	return {
		model: model.id,
		messages: convertMessages(model, context),
		...(tools ? { tools } : {}),
		...(think !== undefined ? { think } : {}),
		...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
		...(ollamaOptions ? { options: ollamaOptions } : {}),
		...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}),
		stream: true,
	};
}

async function* iterateNdjson(stream: ReadableStream<Uint8Array>): AsyncGenerator<OllamaChatChunk> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	while (true) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		buffer += decoder.decode(value, { stream: true });
		while (true) {
			const newlineIndex = buffer.indexOf("\n");
			if (newlineIndex < 0) {
				break;
			}
			const line = buffer.slice(0, newlineIndex).trim();
			buffer = buffer.slice(newlineIndex + 1);
			if (!line) {
				continue;
			}
			yield JSON.parse(line) as OllamaChatChunk;
		}
	}
	buffer += decoder.decode();
	const tail = buffer.trim();
	if (tail) {
		yield JSON.parse(tail) as OllamaChatChunk;
	}
}

function createEmptyOutput(model: Model<"ollama-chat">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "ollama-chat" as Api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function endThinkingBlock(stream: AssistantMessageEventStream, output: AssistantMessage, index: number): void {
	const block = output.content[index];
	if (block?.type === "thinking") {
		stream.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: output });
	}
}

function endTextBlock(stream: AssistantMessageEventStream, output: AssistantMessage, index: number): void {
	const block = output.content[index];
	if (block?.type === "text") {
		stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: output });
	}
}

function endToolCallBlock(stream: AssistantMessageEventStream, output: AssistantMessage, index: number): void {
	const block = output.content[index];
	if (block?.type !== "toolCall") {
		return;
	}
	const toolCall = block as InternalToolCallBlock;
	if (toolCall.partialJson) {
		toolCall.arguments = parseStreamingJson<Record<string, unknown>>(toolCall.partialJson);
		delete toolCall.partialJson;
	}
	stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: output });
}

function mapDoneReason(doneReason: string | undefined, output: AssistantMessage): AssistantMessage["stopReason"] {
	if (doneReason === "length") {
		return "length";
	}
	if (doneReason === "tool_calls") {
		return "toolUse";
	}
	if (doneReason === undefined && output.content.some(block => block.type === "toolCall")) {
		return "toolUse";
	}
	return "stop";
}

const OLLAMA_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

export const streamOllama: StreamFunction<"ollama-chat"> = (
	model: Model<"ollama-chat">,
	context: Context,
	options: OllamaChatOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	void (async () => {
		const startTime = Date.now();
		let firstTokenTime: number | undefined;
		const output = createEmptyOutput(model);
		let rawRequestDump: RawHttpRequestDump | undefined;
		let activeThinkingIndex: number | undefined;
		let activeTextIndex: number | undefined;
		const activeToolIndices = new Set<number>();
		try {
			const baseUrl = normalizeBaseUrl(model.baseUrl, model.provider);
			const rawApiKey = options.apiKey || getEnvApiKey(model.provider);
			const isKeylessLocal = model.provider !== "ollama-cloud" && isLocalBaseUrl(baseUrl);
			const effectiveApiKey = sanitizeLocalApiKey(rawApiKey);
			if (!effectiveApiKey && !isKeylessLocal) {
				throw new Error(`No API key for provider: ${model.provider}`);
			}
			const requestHeaders: Record<string, string> = {
				...model.headers,
				...options.headers,
				...(effectiveApiKey ? { Authorization: `Bearer ${effectiveApiKey}` } : {}),
				"Content-Type": "application/json",
			};
			let body = createChatBody(model, context, options);
			const sentForcedToolChoice = body.tool_choice === "required";
			const replacementPayload = await options.onPayload?.(body, model);
			if (replacementPayload !== undefined) {
				body = replacementPayload as typeof body;
			}
			rawRequestDump = {
				provider: model.provider,
				api: model.api,
				model: model.id,
				method: "POST",
				url: `${baseUrl}/api/chat`,
				body,
			};
			let response = await fetchWithRetry(`${baseUrl}/api/chat`, {
				method: "POST",
				headers: requestHeaders,
				body: JSON.stringify(body),
				signal: options.signal,
				maxAttempts: options.fallbackManaged ? 1 : resolveRetryBudget(options.requestMaxRetries, 4) + 1,
				defaultDelayMs: OLLAMA_RETRY_DELAYS_MS,
				fetch: options.fetch,
			});
			if (!response.ok && sentForcedToolChoice) {
				const error = new Error(
					`HTTP ${response.status} from ${baseUrl}/api/chat: ${await response.text().catch(() => "")}`,
				);
				(error as Error & { status?: number }).status = response.status;
				if (
					firstTokenTime === undefined &&
					!options.fallbackManaged &&
					isForcedToolChoiceUnsupportedError(error, true)
				) {
					markToolChoiceIncapability(model, "auto", error.message);
					stream.push({
						type: "toolChoiceIncapability",
						api: model.api,
						provider: model.provider,
						model: model.id,
						requestedLevel: "required",
						resolvedLevel: "auto",
						reason: error.message,
						registryKey: resolveToolChoice(model, options?.toolChoice).registryKey,
					});
					body = { ...body };
					delete (body as { tool_choice?: unknown }).tool_choice;
					rawRequestDump = { ...rawRequestDump, body };
					response = await fetchWithRetry(`${baseUrl}/api/chat`, {
						method: "POST",
						headers: requestHeaders,
						body: JSON.stringify(body),
						signal: options.signal,
						maxAttempts: 1,
						defaultDelayMs: OLLAMA_RETRY_DELAYS_MS,
						fetch: options.fetch,
					});
				} else {
					throw error;
				}
			}
			if (!response.ok) {
				const errBody = await response.text().catch(() => "");
				const error = new Error(
					`HTTP ${response.status} from ${baseUrl}/api/chat${errBody ? `: ${errBody.slice(0, 1000)}` : ""}`,
				);
				(error as Error & { status?: number }).status = response.status;
				throw error;
			}
			if (!response.body) {
				throw new Error("Ollama returned an empty response body");
			}
			const idleTimeoutMs =
				options.streamIdleTimeoutMs ??
				getStreamIdleTimeoutMs(getProviderStreamIdleTimeoutFallbackMs(model.provider, baseUrl));
			const firstEventTimeoutMs =
				options.streamFirstEventTimeoutMs ??
				getStreamFirstEventTimeoutMs(
					idleTimeoutMs,
					getProviderFirstEventTimeoutFallbackMs(model.provider, baseUrl),
				);
			const activeToolIndicesByWireIndex = new Map<number, number>();
			stream.push({ type: "start", partial: output });
			for await (const chunk of iterateWithIdleTimeout(iterateNdjson(response.body), {
				idleTimeoutMs,
				firstItemTimeoutMs: firstEventTimeoutMs,
				abortSignal: options.signal,
				errorMessage: "Ollama stream stalled while waiting for the next event",
				firstItemErrorMessage: "Ollama stream timed out while waiting for the first event",
			})) {
				if (chunk.message?.thinking) {
					if (activeTextIndex !== undefined) {
						endTextBlock(stream, output, activeTextIndex);
						activeTextIndex = undefined;
					}
					if (activeThinkingIndex === undefined) {
						output.content.push({ type: "thinking", thinking: "" });
						activeThinkingIndex = output.content.length - 1;
						stream.push({ type: "thinking_start", contentIndex: activeThinkingIndex, partial: output });
					}
					const block = output.content[activeThinkingIndex];
					if (block?.type === "thinking") {
						block.thinking += chunk.message.thinking;
						stream.push({
							type: "thinking_delta",
							contentIndex: activeThinkingIndex,
							delta: chunk.message.thinking,
							partial: output,
						});
					}
					if (!firstTokenTime) {
						firstTokenTime = Date.now();
					}
				}
				if (chunk.message?.content) {
					if (activeThinkingIndex !== undefined) {
						endThinkingBlock(stream, output, activeThinkingIndex);
						activeThinkingIndex = undefined;
					}
					if (activeTextIndex === undefined) {
						output.content.push({ type: "text", text: "" });
						activeTextIndex = output.content.length - 1;
						stream.push({ type: "text_start", contentIndex: activeTextIndex, partial: output });
					}
					const block = output.content[activeTextIndex];
					if (block?.type === "text") {
						block.text += chunk.message.content;
						stream.push({
							type: "text_delta",
							contentIndex: activeTextIndex,
							delta: chunk.message.content,
							partial: output,
						});
					}
					if (!firstTokenTime) {
						firstTokenTime = Date.now();
					}
				}
				if (chunk.message?.tool_calls?.length) {
					if (activeThinkingIndex !== undefined) {
						endThinkingBlock(stream, output, activeThinkingIndex);
						activeThinkingIndex = undefined;
					}
					if (activeTextIndex !== undefined) {
						endTextBlock(stream, output, activeTextIndex);
						activeTextIndex = undefined;
					}
					for (let wirePos = 0; wirePos < chunk.message.tool_calls.length; wirePos++) {
						const call = chunk.message.tool_calls[wirePos]!;
						const wireIndex =
							typeof (call as { index?: unknown }).index === "number"
								? (call as { index: number }).index
								: undefined;
						const name = call.function?.name ?? "unknown_tool";
						const rawArgs = call.function?.arguments;
						const chunkArgs = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
						const existingContentIndex =
							wireIndex !== undefined ? activeToolIndicesByWireIndex.get(wireIndex) : undefined;
						const existingBlock =
							existingContentIndex !== undefined ? output.content[existingContentIndex] : undefined;
						if (existingContentIndex !== undefined && existingBlock?.type === "toolCall") {
							const internal = existingBlock as InternalToolCallBlock;
							internal.partialJson += chunkArgs;
							internal.arguments = parseStreamingJson<Record<string, unknown>>(internal.partialJson);
							if (name !== "unknown_tool" && internal.name === "unknown_tool") internal.name = name;
							stream.push({
								type: "toolcall_delta",
								contentIndex: existingContentIndex,
								delta: chunkArgs,
								partial: output,
							});
						} else {
							const toolCall: InternalToolCallBlock = {
								type: "toolCall",
								// Unique per call: an identity reused across steps would read as tool re-entry.
								id: `ollama:${crypto.randomUUID()}:${name}`,
								name,
								arguments: parseStreamingJson<Record<string, unknown>>(chunkArgs),
								partialJson: chunkArgs,
							};
							output.content.push(toolCall);
							const index = output.content.length - 1;
							if (wireIndex !== undefined) activeToolIndicesByWireIndex.set(wireIndex, index);
							activeToolIndices.add(index);
							stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
							stream.push({
								type: "toolcall_delta",
								contentIndex: index,
								delta: chunkArgs,
								partial: output,
							});
						}
						if (!firstTokenTime) {
							firstTokenTime = Date.now();
						}
					}
				}
				if (chunk.done) {
					if (activeThinkingIndex !== undefined) {
						endThinkingBlock(stream, output, activeThinkingIndex);
						activeThinkingIndex = undefined;
					}
					if (activeTextIndex !== undefined) {
						endTextBlock(stream, output, activeTextIndex);
						activeTextIndex = undefined;
					}
					for (const index of activeToolIndices) {
						endToolCallBlock(stream, output, index);
					}
					activeToolIndices.clear();
					output.stopReason = mapDoneReason(chunk.done_reason, output);
					output.usage.input = chunk.prompt_eval_count ?? 0;
					output.usage.output = chunk.eval_count ?? 0;
					output.usage.totalTokens = output.usage.input + output.usage.output;
				}
			}
			output.duration = Date.now() - startTime;
			if (firstTokenTime) {
				output.ttft = firstTokenTime - startTime;
			}
			const doneReason =
				output.stopReason === "length" ? "length" : output.stopReason === "toolUse" ? "toolUse" : "stop";
			stream.push({ type: "done", reason: doneReason, message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				if (block.type === "toolCall") {
					delete (block as InternalToolCallBlock).partialJson;
				}
			}
			output.stopReason = options.signal?.aborted ? "aborted" : "error";
			output.errorStatus = extractHttpStatusFromError(error);
			output.transportFailure = transportFailureFacts(error);
			output.errorMessage = await finalizeErrorMessage(error, rawRequestDump);
			output.duration = Date.now() - startTime;
			if (firstTokenTime) {
				output.ttft = firstTokenTime - startTime;
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();
	return stream;
};
