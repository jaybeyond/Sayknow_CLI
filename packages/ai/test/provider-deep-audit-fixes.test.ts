import { describe, expect, test } from "bun:test";
import { convertMessages } from "../src/providers/google-shared";
import {
	convertMessages as convertOpenAIMessages,
	detectCompat,
	streamOpenAICompletions,
} from "../src/providers/openai-completions";
import { processResponsesStream } from "../src/providers/openai-responses-shared";
import { transformMessages } from "../src/providers/transform-messages";
import type { AssistantMessage, AssistantMessageEvent, Context, Model } from "../src/types";
import { AssistantMessageEventStream } from "../src/utils/event-stream";

function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

describe("deep audit provider fixes", () => {
	test("transformMessages does not preserve foreign anthropic-messages thinking blocks across providers", () => {
		const targetModel: Model<"anthropic-messages"> = {
			id: "glm-5",
			name: "GLM 5",
			api: "anthropic-messages",
			provider: "zai",
			baseUrl: "https://api.z.ai/api/anthropic",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		};
		const foreignAssistant: AssistantMessage = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-4-6",
			stopReason: "stop",
			usage: emptyUsage(),
			timestamp: 1,
			content: [
				{ type: "thinking", thinking: "foreign secret thought", thinkingSignature: "sig-opus" },
				{ type: "text", text: "hello" },
			],
		};

		const transformed = transformMessages([foreignAssistant], targetModel);
		const assistant = transformed[0] as AssistantMessage;
		expect(assistant.content).toEqual([{ type: "text", text: "hello" }]);
	});

	test("openai-completions requiresThinkingAsText does not throw when thinking and text are both present", () => {
		const model: Model<"openai-completions"> = {
			id: "mistral-large-latest",
			name: "Mistral Large",
			api: "openai-completions",
			provider: "mistral",
			baseUrl: "https://api.mistral.ai/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8192,
		};
		const context: Context = {
			messages: [
				{
					role: "assistant",
					api: "openai-completions",
					provider: "mistral",
					model: "mistral-large-latest",
					stopReason: "stop",
					usage: emptyUsage(),
					timestamp: 1,
					content: [
						{ type: "thinking", thinking: "step one" },
						{ type: "text", text: "final answer" },
					],
				},
			],
		};

		const messages = convertOpenAIMessages(model, context, {
			...detectCompat(model),
			requiresThinkingAsText: true,
		});
		expect(messages).toHaveLength(1);
		expect(messages[0]?.content).toBe("step one\n\nfinal answer");
	});

	test("openai-completions routes interleaved streaming tool_calls by index", async () => {
		const chunks = [
			{
				id: "chatcmpl-1",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{ index: 0, id: "call_a", type: "function", function: { name: "read", arguments: '{"pa' } },
								{ index: 1, id: "call_b", type: "function", function: { name: "find", arguments: '{"gl' } },
							],
						},
					},
				],
			},
			{
				id: "chatcmpl-1",
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{ index: 0, function: { arguments: 'th":"a.ts"}' } },
								{ index: 1, function: { arguments: 'ob":"*.ts"}' } },
							],
						},
						finish_reason: "tool_calls",
					},
				],
			},
		];
		const sseBody = `${chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
		const model: Model<"openai-completions"> = {
			id: "test-model",
			name: "Test Model",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const result = await streamOpenAICompletions(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{
				apiKey: "test-key",
				fetch: async () => new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
			},
		).result();
		expect(result.content).toHaveLength(2);
		expect(result.content[0]).toMatchObject({
			type: "toolCall",
			id: "call_a",
			name: "read",
			arguments: { path: "a.ts" },
		});
		expect(result.content[1]).toMatchObject({
			type: "toolCall",
			id: "call_b",
			name: "find",
			arguments: { glob: "*.ts" },
		});
	});

	test("openai-completions keeps explicit disableReasoning over compat.extraBody", async () => {
		let capturedBody: Record<string, unknown> | undefined;
		const model: Model<"openai-completions"> = {
			id: "deepseek-reasoner",
			name: "DeepSeek Reasoner",
			api: "openai-completions",
			provider: "deepseek",
			baseUrl: "https://api.deepseek.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
			compat: {
				thinkingFormat: "zai",
				extraBody: { thinking: { type: "enabled" } },
			},
		};
		await streamOpenAICompletions(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{
				apiKey: "test-key",
				disableReasoning: true,
				onPayload: body => {
					capturedBody = body as Record<string, unknown>;
					return body;
				},
				fetch: async () =>
					new Response(
						`data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
						{ status: 200, headers: { "content-type": "text/event-stream" } },
					),
			},
		).result();
		expect(capturedBody?.thinking).toEqual({ type: "disabled" });
	});

	test("processResponsesStream handles response.incomplete with length stopReason and usage", async () => {
		const model: Model<"openai-responses"> = {
			id: "gpt-5",
			name: "GPT-5",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const output: AssistantMessage = {
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			content: [],
			stopReason: "stop",
			usage: emptyUsage(),
			timestamp: 1,
		};
		const events: AssistantMessageEvent[] = [];
		const stream = new AssistantMessageEventStream();
		(async () => {
			for await (const ev of stream) events.push(ev);
		})();

		async function* source() {
			yield {
				type: "response.incomplete",
				response: {
					id: "resp_1",
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
					usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
				},
			};
		}

		await processResponsesStream(source() as never, output, stream, model);
		stream.end(output);
		expect(output.stopReason).toBe("length");
		expect(output.responseId).toBe("resp_1");
		expect(output.usage.input).toBe(100);
		expect(output.usage.output).toBe(50);
	});

	test("google-shared applies SKIP_THOUGHT_SIGNATURE to gemini-4 tool calls without signatures", () => {
		const model: Model<"google-generative-ai"> = {
			id: "gemini-4-neon",
			name: "Gemini 4 Neon",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		};
		const contents = convertMessages(model, {
			messages: [
				{
					role: "assistant",
					api: "google-generative-ai",
					provider: "google",
					model: "gemini-4-neon",
					stopReason: "toolUse",
					usage: emptyUsage(),
					timestamp: 1,
					content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }],
				},
			],
		});
		const part = contents[0]?.parts?.[0] as { functionCall?: unknown; thoughtSignature?: string } | undefined;
		expect(part?.functionCall).toBeDefined();
		expect(part?.thoughtSignature).toBe("skip_thought_signature_validator");
	});
});
