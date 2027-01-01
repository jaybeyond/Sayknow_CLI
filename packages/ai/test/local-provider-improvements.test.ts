import { afterEach, describe, expect, it, vi } from "bun:test";
import { hookFetch } from "@sayknow-cli/utils";
import { getBundledModel } from "../src/models";
import { PROVIDER_DESCRIPTORS } from "../src/provider-models/descriptors";
import {
	lmStudioModelManagerOptions,
	ollamaModelManagerOptions,
	omlxModelManagerOptions,
	vllmModelManagerOptions,
} from "../src/provider-models/openai-compat";
import { createChatBody, streamOllama } from "../src/providers/ollama";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { detectOpenAICompat, resolveOpenAICompat } from "../src/providers/openai-completions-compat";
import { resolveLazyStreamFirstEventFallbackMs } from "../src/providers/register-builtins";
import type { Context, Model } from "../src/types";
import {
	getProviderFirstEventTimeoutFallbackMs,
	getProviderStreamIdleTimeoutFallbackMs,
} from "../src/utils/idle-iterator";
import {
	extractOllamaContextWindowFromShow,
	getLocalDiscoveryTimeoutMs,
	isLocalBaseUrl,
	isLocalModelEndpoint,
	isLoopbackBaseUrl,
} from "../src/utils/local-endpoint";

const originalFetch = global.fetch;

afterEach(() => {
	global.fetch = originalFetch;
	delete process.env.SKC_LOCAL_DISCOVERY_TIMEOUT_MS;
	delete process.env.SKC_OLLAMA_NUM_CTX;
	delete process.env.SKC_OLLAMA_KEEP_ALIVE;
	vi.restoreAllMocks();
});

function createSseResponse(events: unknown[]): Response {
	const payload = `${events
		.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}`)
		.join("\n\n")}\n\n`;
	return new Response(payload, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function createMockSseFetch(events: unknown[]): typeof fetch {
	async function mockFetch(_input: string | URL | Request, _init?: RequestInit): Promise<Response> {
		return createSseResponse(events);
	}
	return Object.assign(mockFetch, { preconnect: originalFetch.preconnect });
}

function baseContext(): Context {
	return {
		messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
	};
}

function deltaChunk(
	model: Model<"openai-completions">,
	delta: Record<string, unknown>,
	finishReason?: string,
): unknown {
	return {
		id: "chatcmpl-local-test",
		object: "chat.completion.chunk",
		created: 0,
		model: model.id,
		choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
	};
}

describe("local provider descriptors and discovery", () => {
	it("marks all built-in local server descriptors as allowUnauthenticated", () => {
		for (const providerId of ["ollama", "lm-studio", "omlx", "vllm", "sglang"]) {
			const descriptor = PROVIDER_DESCRIPTORS.find(entry => entry.providerId === providerId);
			expect(descriptor?.allowUnauthenticated).toBe(true);
		}
	});

	it("discovers loopback vLLM models without an API key and requires auth for remote hosts", async () => {
		expect(vllmModelManagerOptions({ baseUrl: "https://gpu.example/v1" }).fetchDynamicModels).toBeUndefined();
		expect(
			vllmModelManagerOptions({ baseUrl: "https://gpu.example/v1", apiKey: "vllm-local" }).fetchDynamicModels,
		).toBeUndefined();
		expect(
			vllmModelManagerOptions({ baseUrl: "https://gpu.example/v1", apiKey: "N/A" }).fetchDynamicModels,
		).toBeUndefined();
		expect(
			vllmModelManagerOptions({ baseUrl: "https://gpu.example/v1", apiKey: "secret" }).fetchDynamicModels,
		).toBeFunction();

		using _hook = hookFetch((input, init) => {
			if (String(input) !== "http://127.0.0.1:8000/v1/models") return new Response(null, { status: 404 });
			expect(init?.redirect).toBe("error");
			expect(new Headers(init?.headers).get("authorization")).toBeNull();
			return new Response(
				JSON.stringify({
					data: [
						{ id: "deepseek-r1-distill-qwen-32b", max_model_len: 65536 },
						{ id: "qwen2.5-vl-7b-instruct", max_model_len: 32768 },
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const models = await vllmModelManagerOptions({ apiKey: "vllm-local" }).fetchDynamicModels?.();
		const r1 = models?.find(model => model.id === "deepseek-r1-distill-qwen-32b");
		const vl = models?.find(model => model.id === "qwen2.5-vl-7b-instruct");
		expect(r1).toMatchObject({ contextWindow: 65536, reasoning: true, input: ["text"] });
		expect(vl).toMatchObject({ contextWindow: 32768, reasoning: false, input: ["text", "image"] });
	});

	it("applies qwen-chat-template only to Qwen thinking models on oMLX and avoids forcing reasoning on non-reasoning models", async () => {
		using _hook = hookFetch(input => {
			if (String(input) !== "http://127.0.0.1:8080/v1/models") return new Response(null, { status: 404 });
			return new Response(
				JSON.stringify({
					data: [
						{ id: "Qwen3.5-122B", max_model_len: 131072 },
						{ id: "Qwen2.5-7B-Instruct-4bit", max_model_len: 32768 },
						{ id: "Llama-3.3-70B-Instruct-4bit", max_model_len: 65536 },
						{ id: "DeepSeek-R1-Distill-32B", max_model_len: 65536 },
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const models = await omlxModelManagerOptions().fetchDynamicModels?.();
		const qwen = models?.find(model => model.id === "Qwen3.5-122B");
		const qwen25 = models?.find(model => model.id === "Qwen2.5-7B-Instruct-4bit");
		const llama = models?.find(model => model.id === "Llama-3.3-70B-Instruct-4bit");
		const deepseek = models?.find(model => model.id === "DeepSeek-R1-Distill-32B");

		expect(qwen?.reasoning).toBe(true);
		expect(qwen?.compat?.thinkingFormat).toBe("qwen-chat-template");
		expect(qwen25?.reasoning).toBe(false);
		expect(qwen25?.compat?.thinkingFormat).toBeUndefined();
		expect(llama?.reasoning).toBe(false);
		expect(llama?.compat?.thinkingFormat).toBeUndefined();
		expect(llama?.compat?.supportsReasoningEffort).toBe(false);
		expect(deepseek?.reasoning).toBe(true);
		expect(deepseek?.compat?.thinkingFormat).toBeUndefined();
		expect(deepseek?.compat?.supportsReasoningEffort).toBe(true);
	});

	it("enriches LM Studio discovery from /api/v0/models and filters embedding models", async () => {
		using _hook = hookFetch(input => {
			const url = String(input);
			if (url === "http://127.0.0.1:1234/v1/models") {
				return new Response(
					JSON.stringify({
						data: [{ id: "qwen2.5-vl-7b" }, { id: "deepseek-r1-8b" }, { id: "text-embedding-nomic" }],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:1234/api/v0/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "qwen2.5-vl-7b",
								type: "vlm",
								state: "loaded",
								max_context_length: 32768,
								loaded_context_length: 16384,
							},
							{
								id: "deepseek-r1-8b",
								type: "llm",
								state: "loaded",
								max_context_length: 131072,
								loaded_context_length: 32768,
								capabilities: ["tool_use"],
							},
							{
								id: "text-embedding-nomic",
								type: "embeddings",
								state: "loaded",
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(null, { status: 404 });
		});

		const models = await lmStudioModelManagerOptions().fetchDynamicModels?.();
		expect(models?.map(model => model.id)).toEqual(["deepseek-r1-8b", "qwen2.5-vl-7b"]);
		expect(models?.find(model => model.id === "qwen2.5-vl-7b")).toMatchObject({
			contextWindow: 16384,
			input: ["text", "image"],
			reasoning: false,
		});
		expect(models?.find(model => model.id === "deepseek-r1-8b")).toMatchObject({
			contextWindow: 32768,
			input: ["text"],
			reasoning: true,
		});
	});
});

describe("Ollama context window precedence and native options", () => {
	it("prefers Modelfile parameters num_ctx over model_info context_length", () => {
		expect(
			extractOllamaContextWindowFromShow({
				model_info: { "llama.context_length": 131072 },
				parameters: "temperature 0.7\nnum_ctx 32768\nstop <|eot_id|>",
			}),
		).toBe(32768);
		expect(
			extractOllamaContextWindowFromShow({
				model_info: { "llama.context_length": 131072 },
			}),
		).toBe(131072);
	});

	it("prefers /api/ps loaded context_length over /api/show parameters and model_info", async () => {
		global.fetch = vi.fn(async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/v1/models") {
				return new Response(JSON.stringify({ data: [{ id: "qwen3:8b" }, { id: "llama3.2:3b" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:11434/api/ps") {
				return new Response(
					JSON.stringify({ models: [{ name: "qwen3:8b", model: "qwen3:8b", context_length: 24576 }] }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				return new Response(
					JSON.stringify({
						parameters: "num_ctx 32768",
						model_info: { "qwen3.context_length": 131072 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof fetch;

		const models = await ollamaModelManagerOptions().fetchDynamicModels?.();
		expect(models?.find(model => model.id === "qwen3:8b")?.contextWindow).toBe(24576);
		expect(models?.find(model => model.id === "llama3.2:3b")?.contextWindow).toBe(32768);
	});

	it("sends num_ctx and keep_alive and omits Authorization header for keyless local ollama-chat", async () => {
		let capturedUrl: string | undefined;
		let capturedHeaders: Record<string, string> | undefined;
		let capturedBody: Record<string, unknown> | undefined;
		global.fetch = vi.fn(async (input, init) => {
			capturedUrl = String(input);
			capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
			capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			return new Response(`${JSON.stringify({ done: true })}\n`, {
				status: 200,
				headers: { "content-type": "application/x-ndjson" },
			});
		}) as unknown as typeof fetch;

		const localModel: Model<"ollama-chat"> = {
			id: "qwen3:8b",
			name: "Qwen 3 8B",
			api: "ollama-chat",
			provider: "ollama",
			baseUrl: "http://127.0.0.1:11434/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 8192,
			compat: { numCtx: 32768, keepAlive: "15m" },
		};

		const body = createChatBody(localModel, baseContext(), { maxTokens: 4096 });
		expect(body.options).toEqual({ num_predict: 4096, num_ctx: 32768 });
		expect(body.keep_alive).toBe("15m");

		const result = await streamOllama(localModel, baseContext(), { apiKey: "N/A" }).result();
		expect(result.stopReason).toBe("stop");
		expect(capturedUrl).toBe("http://127.0.0.1:11434/api/chat");
		expect(capturedHeaders?.authorization).toBeUndefined();
		expect(capturedBody?.keep_alive).toBe("15m");
		expect(capturedBody?.options).toEqual({ num_ctx: 32768 });

		const cloudModel: Model<"ollama-chat"> = {
			...localModel,
			provider: "ollama-cloud",
			baseUrl: "https://ollama.com",
		};
		for (const key of [undefined, "N/A", "   "]) {
			const cloudResult = await streamOllama(cloudModel, baseContext(), { apiKey: key }).result();
			expect(cloudResult.stopReason).toBe("error");
			expect(cloudResult.errorMessage).toContain("No API key for provider: ollama-cloud");
		}
	});
});

describe("local OpenAI-compatible compat detection and inline <think> parsing", () => {
	it("auto-detects local/LAN endpoints with safe OpenAI-compatible defaults", () => {
		const localModel: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			api: "openai-completions",
			provider: "custom-local" as Model["provider"],
			baseUrl: "http://192.168.1.40:8000/v1",
		};

		const detected = detectOpenAICompat(localModel);
		expect(detected.supportsStore).toBe(false);
		expect(detected.supportsDeveloperRole).toBe(false);
		expect(detected.maxTokensField).toBe("max_tokens");
		expect(detected.supportsMultipleSystemMessages).toBe(false);

		const overridden = resolveOpenAICompat({
			...localModel,
			compat: { supportsDeveloperRole: true, maxTokensField: "max_completion_tokens" },
		});
		expect(overridden.supportsDeveloperRole).toBe(true);
		expect(overridden.maxTokensField).toBe("max_completion_tokens");
	});

	it("parses leading <think> tags on local endpoints without corrupting later code examples", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			id: "deepseek-r1-local",
			api: "openai-completions",
			provider: "lm-studio",
			baseUrl: "http://127.0.0.1:1234/v1",
			reasoning: true,
		};

		global.fetch = createMockSseFetch([
			deltaChunk(model, { content: "\n<thi" }),
			deltaChunk(model, { content: "nk>plan step 1</th" }),
			deltaChunk(model, { content: "ink>Use `<think>` literally in docs." }),
			deltaChunk(model, {}, "stop"),
			"[DONE]",
		]);

		const result = await streamOpenAICompletions(model, baseContext(), { apiKey: "N/A" }).result();
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "plan step 1", thinkingSignature: undefined },
			{ type: "text", text: "Use `<think>` literally in docs." },
		]);
	});

	it("does not parse mid-response <think> tags in normal local answers or when parseInlineThinkTags is false", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			id: "qwen3-local",
			api: "openai-completions",
			provider: "lm-studio",
			baseUrl: "http://127.0.0.1:1234/v1",
		};

		global.fetch = createMockSseFetch([
			deltaChunk(model, { content: "Example: <think>literal</think> tag" }),
			deltaChunk(model, {}, "stop"),
			"[DONE]",
		]);
		const normalResult = await streamOpenAICompletions(model, baseContext(), { apiKey: "N/A" }).result();
		expect(normalResult.content).toEqual([{ type: "text", text: "Example: <think>literal</think> tag" }]);

		global.fetch = createMockSseFetch([
			deltaChunk(model, { content: "<think>raw</think>answer" }),
			deltaChunk(model, {}, "stop"),
			"[DONE]",
		]);
		const disabledResult = await streamOpenAICompletions(
			{ ...model, compat: { parseInlineThinkTags: false } },
			baseContext(),
			{ apiKey: "N/A" },
		).result();
		expect(disabledResult.content).toEqual([{ type: "text", text: "<think>raw</think>answer" }]);
	});

	it("pairs opening/closing think tags and preserves incompleteArguments on truncated tool calls after leading whitespace", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			id: "deepseek-r1-local",
			api: "openai-completions",
			provider: "lm-studio",
			baseUrl: "http://127.0.0.1:1234/v1",
			reasoning: true,
		};

		global.fetch = createMockSseFetch([
			deltaChunk(model, { content: "<think>mention </thinking> inside think</think>final" }),
			deltaChunk(model, {}, "stop"),
			"[DONE]",
		]);
		const paired = await streamOpenAICompletions(model, baseContext(), { apiKey: "N/A" }).result();
		expect(paired.content).toEqual([
			{ type: "thinking", thinking: "mention </thinking> inside think", thinkingSignature: undefined },
			{ type: "text", text: "final" },
		]);

		global.fetch = createMockSseFetch([
			deltaChunk(model, { content: "\n" }),
			deltaChunk(model, {
				tool_calls: [
					{
						index: 0,
						id: "call-trunc",
						function: { name: "write", arguments: '{"path":"a.txt","content":"unfin' },
					},
				],
			}),
			deltaChunk(model, {}, "length"),
			"[DONE]",
		]);
		const truncated = await streamOpenAICompletions(model, baseContext(), { apiKey: "N/A" }).result();
		const toolCall = truncated.content.find(block => block.type === "toolCall");
		expect(truncated.stopReason).toBe("length");
		expect(toolCall?.type === "toolCall" && toolCall.incompleteArguments).toBe(true);
	});

	it("skips leading inline tag parsing when structured reasoning_content is already streamed", async () => {
		const model: Model<"openai-completions"> = {
			...getBundledModel("openai", "gpt-4o-mini"),
			id: "qwen3-local",
			api: "openai-completions",
			provider: "omlx",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: true,
		};

		global.fetch = createMockSseFetch([
			deltaChunk(model, { reasoning_content: "structured thought" }),
			deltaChunk(model, { content: "<think>literal example</think>" }),
			deltaChunk(model, {}, "stop"),
			"[DONE]",
		]);

		const result = await streamOpenAICompletions(model, baseContext(), { apiKey: "N/A" }).result();
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "structured thought", thinkingSignature: "reasoning_content" },
			{ type: "text", text: "<think>literal example</think>" },
		]);
	});
});

describe("local endpoint timeout and host helpers", () => {
	it("widens first-event and idle stream timeout floors for local providers and LAN endpoints", () => {
		expect(getProviderFirstEventTimeoutFallbackMs("ollama")).toBe(300_000);
		expect(getProviderStreamIdleTimeoutFallbackMs("lm-studio")).toBe(300_000);
		expect(getProviderFirstEventTimeoutFallbackMs("custom", "http://192.168.1.50:8080/v1")).toBe(300_000);
		expect(resolveLazyStreamFirstEventFallbackMs("custom", undefined, "http://127.0.0.1:11434/v1")).toBe(300_000);
		expect(getProviderFirstEventTimeoutFallbackMs("openai", "https://api.openai.com/v1")).toBeUndefined();
		expect(getProviderStreamIdleTimeoutFallbackMs("openai", "https://api.openai.com/v1")).toBeUndefined();
	});

	it("classifies loopback vs LAN hosts and scales discovery timeout", () => {
		expect(isLoopbackBaseUrl("http://127.0.0.1:11434")).toBe(true);
		expect(isLoopbackBaseUrl("http://user@127.0.0.1:11434")).toBe(false);
		expect(isLoopbackBaseUrl("http://192.168.1.20:11434")).toBe(false);
		expect(isLocalBaseUrl("http://192.168.1.20:11434")).toBe(true);
		expect(isLocalBaseUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
		expect(isLocalModelEndpoint({ provider: "omlx", baseUrl: "http://127.0.0.1:8080/v1" })).toBe(true);
		expect(getLocalDiscoveryTimeoutMs("http://127.0.0.1:11434")).toBe(1_500);
		expect(getLocalDiscoveryTimeoutMs("http://192.168.1.20:11434")).toBe(3_000);
		process.env.SKC_LOCAL_DISCOVERY_TIMEOUT_MS = "4500";
		expect(getLocalDiscoveryTimeoutMs("http://127.0.0.1:11434")).toBe(4_500);
	});
});
