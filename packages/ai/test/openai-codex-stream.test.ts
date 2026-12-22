import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { enrichModelThinking } from "@sayknow-cli/ai/model-thinking";
import {
	getOpenAICodexTransportDetails,
	getOpenAICodexWebSocketDebugStats,
	prewarmOpenAICodexResponses,
	streamOpenAICodexResponses,
} from "@sayknow-cli/ai/providers/openai-codex-responses";
import type { Context, Model, ProviderSessionState } from "@sayknow-cli/ai/types";
import { getAgentDir, setAgentDir, TempDir } from "@sayknow-cli/utils";
import { stream as streamModel } from "../src/stream";
import { classifyFallbackTrigger } from "../src/utils/fallback-transport";

const RAW_SENTINEL = "RAW_SENTINEL_DO_NOT_SURFACE";
const SUMMARY_SENTINEL = "SUMMARY_SENTINEL_SAFE_TO_SURFACE";

const originalFetch = global.fetch;
const originalAgentDir = getAgentDir();
const originalWebSocket = global.WebSocket;
const originalCodexWebSocketRetryBudget = Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET;
const originalCodexWebSocketRetryDelayMs = Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS;
const originalCodexWebSocketIdleTimeoutMs = Bun.env.SKC_OPENAI_CODE_WEBSOCKET_IDLE_TIMEOUT_MS;
const originalCodexWebSocketFirstEventTimeoutMs = Bun.env.SKC_OPENAI_CODE_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS;
const originalCodexWebSocketV2 = Bun.env.SKC_CODEX_WEBSOCKET_V2;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete Bun.env[name];
		return;
	}
	Bun.env[name] = value;
}

afterEach(() => {
	global.fetch = originalFetch;
	global.WebSocket = originalWebSocket;
	setAgentDir(originalAgentDir);
	restoreEnv("SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET", originalCodexWebSocketRetryBudget);
	restoreEnv("SKC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS", originalCodexWebSocketRetryDelayMs);
	restoreEnv("SKC_OPENAI_CODE_WEBSOCKET_IDLE_TIMEOUT_MS", originalCodexWebSocketIdleTimeoutMs);
	restoreEnv("SKC_OPENAI_CODE_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS", originalCodexWebSocketFirstEventTimeoutMs);
	restoreEnv("SKC_CODEX_WEBSOCKET_V2", originalCodexWebSocketV2);
	vi.restoreAllMocks();
});

function createCodexTestToken(accountId = "acc_test"): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toBase64();
	return `aaa.${payload}.bbb`;
}

function createCodexTestModel(baseUrl?: string): Model<"openai-codex-responses"> {
	return {
		id: "gpt-5.3-codex-spark",
		name: "GPT-5.3 Codex Spark",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: baseUrl ?? "",
		reasoning: true,
		preferWebsockets: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 128000,
	};
}

function createCodexTestContext(): Context {
	return {
		systemPrompt: ["You are a helpful assistant."],
		messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
	};
}

function createCompletedCodexSse(text: string): string {
	return `${[
		`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
		`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}`,
		`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } })}`,
		`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
	].join("\n\n")}\n\n`;
}

function createCodexErrorSse(events: Record<string, unknown>[]): string {
	return `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
}

function getRequestSignal(input: string | URL | Request, init: RequestInit | undefined): AbortSignal | undefined {
	if (init?.signal) return init.signal;
	if (input instanceof Request) return input.signal;
	return undefined;
}

function createNoProgressCodexSse(signal: AbortSignal | undefined): Response {
	const encoder = new TextEncoder();
	let interval: NodeJS.Timeout | undefined;
	let abortListener: (() => void) | undefined;
	const encode = (event: unknown): Uint8Array => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(
				encode({
					type: "response.output_item.added",
					item: {
						type: "function_call",
						id: "fc_stalled",
						call_id: "call_stalled",
						name: "todo_write",
						arguments: "",
					},
				}),
			);
			interval = setInterval(() => {
				controller.enqueue(
					encode({
						type: "response.in_progress",
						response: { id: "resp_stalled", status: "in_progress" },
					}),
				);
			}, 2);
			abortListener = () => {
				if (interval) clearInterval(interval);
				if (abortListener) signal?.removeEventListener("abort", abortListener);
				const reason = signal?.reason;
				controller.error(reason instanceof Error ? reason : new Error("request aborted"));
			};
			if (signal?.aborted) {
				queueMicrotask(() => abortListener?.());
			} else {
				signal?.addEventListener("abort", abortListener, { once: true });
			}
		},
		cancel() {
			if (interval) clearInterval(interval);
			if (abortListener) signal?.removeEventListener("abort", abortListener);
		},
	});
	return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function encodeWebSocketMessage(value: Record<string, unknown>): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(value));
}

type WsHeaders = Record<string, string>;
type WsEventType = "open" | "message" | "error" | "close";

const DEFAULT_USAGE = {
	input_tokens: 5,
	output_tokens: 3,
	total_tokens: 8,
	input_tokens_details: { cached_tokens: 0 },
};

/**
 * Drop-in mock for the global `WebSocket` used by the OpenAI code backend websocket transport.
 *
 * Production code wires lifecycle handlers via `onopen`/`onmessage`/`onerror`/`onclose`
 * properties; tests drive the connection by calling `emit()`, `scheduleOpen()`,
 * `sendJson()`, or the `emitOpenAI code backendResponse()` convenience.
 */
class MockWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	readyState: number = MockWebSocket.CONNECTING;
	binaryType: "blob" | "arraybuffer" | "nodebuffer" = "blob";

	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: Event) => void) | null = null;

	constructor(
		public readonly url: string,
		public readonly options?: { headers?: WsHeaders },
	) {}

	send(_data: string): void {}

	close(): void {
		this.readyState = MockWebSocket.CLOSED;
	}

	/** Dispatch an event to the matching `on{type}` handler. */
	emit(type: WsEventType, event: Event): void {
		const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
		if (typeof handler === "function") (handler as (e: Event) => void).call(this, event);
	}

	/** Asynchronously transition to OPEN and emit `open`. */
	scheduleOpen(): void {
		setTimeout(() => {
			this.readyState = MockWebSocket.OPEN;
			this.emit("open", new Event("open"));
		}, 0);
	}

	/** Emit a message frame with arbitrary data. */
	sendMessage(data: unknown): void {
		this.emit("message", { data } as unknown as MessageEvent);
	}

	/** Emit a message frame with stringified-JSON data. */
	sendJson(payload: Record<string, unknown>): void {
		this.sendMessage(JSON.stringify(payload));
	}

	/** Emit the standard OpenAI code backend completed-response sequence. */
	emitCodexResponse(opts: {
		messageId: string;
		responseId: string;
		text: string;
		terminalType?: "response.done" | "response.completed";
		includeCreated?: boolean;
	}): void {
		const { messageId, responseId, text, terminalType = "response.done", includeCreated = false } = opts;
		if (includeCreated) {
			this.sendJson({ type: "response.created", response: { id: responseId } });
		}
		this.sendJson({
			type: "response.output_item.added",
			item: { type: "message", id: messageId, role: "assistant", status: "in_progress", content: [] },
		});
		this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
		this.sendJson({ type: "response.output_text.delta", delta: text });
		this.sendJson({
			type: "response.output_item.done",
			item: {
				type: "message",
				id: messageId,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text }],
			},
		});
		this.sendJson({
			type: terminalType,
			response: {
				id: responseId,
				status: "completed",
				usage: DEFAULT_USAGE,
			},
		});
	}
}

describe("openai-codex streaming", () => {
	it("normalizes Codex response endpoint base URLs", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		const context = createCodexTestContext();
		const requestedUrls: string[] = [];
		const sse = createCompletedCodexSse("Hello");
		global.fetch = vi.fn(async (input: string | URL) => {
			requestedUrls.push(typeof input === "string" ? input : input.toString());
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as unknown as typeof fetch;

		for (const baseUrl of [
			undefined,
			"https://chatgpt.com/backend-api",
			"https://chatgpt.com/backend-api/codex",
			"https://chatgpt.com/backend-api/codex/responses",
		]) {
			const model = { ...createCodexTestModel(baseUrl), preferWebsockets: false };
			const result = await streamOpenAICodexResponses(model, context, { apiKey: token }).result();
			expect(result.stopReason).toBe("stop");
		}

		expect(requestedUrls).toEqual([
			"https://chatgpt.com/backend-api/codex/responses",
			"https://chatgpt.com/backend-api/codex/responses",
			"https://chatgpt.com/backend-api/codex/responses",
			"https://chatgpt.com/backend-api/codex/responses",
		]);
	});

	it("maps reserved tool wire names back to canonical tool names", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: {
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "computer_tool",
					arguments: "",
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.function_call_arguments.done",
				item_id: "fc_1",
				arguments: '{"action":"screenshot"}',
			})}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "computer_tool",
					arguments: '{"action":"screenshot"}',
				},
			})}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}`,
		].join("\n\n")}\n\n`;
		global.fetch = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		) as unknown as typeof fetch;

		const model = { ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false };
		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), { apiKey: token }).result();

		const toolCalls = result.content.filter(block => block.type === "toolCall");
		expect(toolCalls).toHaveLength(1);
		expect(toolCalls[0]).toMatchObject({ name: "computer", arguments: { action: "screenshot" } });
	});

	it("salvages finalized function calls after a transient stream close", async () => {
		const sse = createCodexErrorSse([
			{
				type: "response.output_item.added",
				item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "todo_write", arguments: "" },
			},
			{ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"ops":[]}' },
			{
				type: "response.output_item.done",
				item: {
					type: "function_call",
					id: "fc_1",
					call_id: "call_1",
					name: "todo_write",
					arguments: '{"ops":[]}',
				},
			},
			{
				type: "error",
				code: "request_timeout",
				message:
					"stream disconnected before completion: stream closed before response.completed (code=request_timeout)",
			},
		]);
		global.fetch = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		) as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken() },
		).result();

		expect(result.stopReason).toBe("toolUse");
		expect(result.errorCode).toBe("codex_stream_closed_after_finalized_tool_calls");
		// The fork keeps the streamed argument buffer on finalized tool calls (as on a normal completion).
		expect(result.content as unknown[]).toEqual([
			{
				type: "toolCall",
				id: "call_1|fc_1",
				name: "todo_write",
				arguments: { ops: [] },
				partialJson: '{"ops":[]}',
			},
		]);
	});

	it.each([
		[
			"unfinalized function call",
			[
				{
					type: "response.output_item.added",
					item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "todo_write", arguments: "" },
				},
				{ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"ops":' },
			],
		],
		[
			"non-transient failure",
			[
				{
					type: "response.output_item.added",
					item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "todo_write", arguments: "" },
				},
				{
					type: "response.output_item.done",
					item: {
						type: "function_call",
						id: "fc_1",
						call_id: "call_1",
						name: "todo_write",
						arguments: '{"ops":[]}',
					},
				},
			],
		],
		[
			"text-only partial",
			[
				{
					type: "response.output_item.added",
					item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
				},
				{ type: "response.output_text.delta", delta: "partial" },
			],
		],
	] as const)("keeps %s stream failures terminal", async (label, prefix) => {
		const error =
			label === "non-transient failure"
				? { type: "error", code: "invalid_request_error", message: "invalid request" }
				: {
						type: "error",
						code: "request_timeout",
						message:
							"stream disconnected before completion: stream closed before response.completed (code=request_timeout)",
					};
		const sse = createCodexErrorSse([...prefix, error]);
		global.fetch = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		) as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken() },
		).result();

		expect(result.stopReason).toBe("error");
	});

	it.each([
		[false, undefined],
		[true, undefined],
		[true, 0],
	])("reconnects connection-limit failures once on the same model (managed=%s, budget=%s)", async (fallbackManaged, streamMaxRetries) => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		let requests = 0;
		class ConnectionLimitWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}
			send(): void {
				requests += 1;
				if (requests === 1) {
					this.sendJson({
						type: "error",
						error: { code: "websocket_connection_limit_reached", message: "connection limit" },
					});
					return;
				}
				this.emitCodexResponse({
					messageId: "msg_reconnected",
					responseId: "resp_reconnected",
					text: "reconnected",
				});
			}
		}
		global.WebSocket = ConnectionLimitWebSocket as unknown as typeof WebSocket;
		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: `connection-limit-${fallbackManaged}`,
				preferWebsockets: true,
				fallbackManaged,
				streamMaxRetries,
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		expect(requests).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	it.each([
		{
			fallbackManaged: false,
			firstCode: "websocket_connection_limit_reached",
			nextCode: "websocket_connection_limit_reached",
		},
		{
			fallbackManaged: true,
			firstCode: "websocket_connection_limit_reached",
			nextCode: "websocket_connection_limit_reached",
		},
		{ fallbackManaged: false, firstCode: "previous_response_not_found", nextCode: "previous_response_not_found" },
		{ fallbackManaged: true, firstCode: "previous_response_not_found", nextCode: "previous_response_not_found" },
		{
			fallbackManaged: true,
			firstCode: "previous_response_not_found",
			nextCode: "websocket_connection_limit_reached",
		},
		{
			fallbackManaged: true,
			firstCode: "websocket_connection_limit_reached",
			nextCode: "previous_response_not_found",
		},
	])("bounds repeated and mixed state errors to one recovery: %j", async ({
		fallbackManaged,
		firstCode,
		nextCode,
	}) => {
		const tempDir = TempDir.createSync("@pi-codex-state-budget-");
		setAgentDir(tempDir.path());
		const requests: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected SSE")));
		global.fetch = fetchMock as unknown as typeof fetch;
		class RepeatedStateWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}
			send(data: string): void {
				requests.push(JSON.parse(data) as Record<string, unknown>);
				if (requests.length === 1) {
					this.emitCodexResponse({ messageId: "seed", responseId: "resp_1", text: "seed answer" });
					return;
				}
				if (requests.length > 3) throw new Error("Unexpected extra recovery request");
				this.sendJson({
					type: "error",
					error: { code: requests.length === 2 ? firstCode : nextCode, message: "state expired" },
				});
			}
		}
		global.WebSocket = RepeatedStateWebSocket as unknown as typeof WebSocket;
		const model = { ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true };
		const options = {
			apiKey: createCodexTestToken(),
			sessionId: "state-budget",
			fallbackManaged,
			providerSessionState: new Map<string, ProviderSessionState>(),
		};
		const context = createCodexTestContext();
		const seed = await streamOpenAICodexResponses(model, context, options).result();
		const result = await streamOpenAICodexResponses(
			model,
			{
				...context,
				messages: [...context.messages, seed, { role: "user", content: "continue", timestamp: Date.now() + 1 }],
			},
			options,
		).result();
		expect(result.stopReason).toBe("error");
		expect(requests).toHaveLength(3);
		expect(requests[1]?.previous_response_id).toBe("resp_1");
		expect(requests[2]?.previous_response_id).toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		[false, "text"],
		[true, "text"],
		[false, "thinking"],
		[true, "thinking"],
		[false, "toolCall"],
		[true, "toolCall"],
	] as const)("preserves published %s/%s output without replay on connection expiry", async (fallbackManaged, partialType) => {
		const tempDir = TempDir.createSync("@pi-codex-state-partial-");
		setAgentDir(tempDir.path());
		let requests = 0;
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected replay")));
		global.fetch = fetchMock as unknown as typeof fetch;
		class PartialStateWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}
			send(): void {
				requests += 1;
				if (partialType === "text") {
					this.sendJson({
						type: "response.output_item.added",
						item: { type: "message", id: "partial", role: "assistant", content: [] },
					});
					this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
					this.sendJson({ type: "response.output_text.delta", delta: "partial text" });
				} else if (partialType === "thinking") {
					this.sendJson({ type: "response.output_item.added", item: { type: "reasoning", id: "partial" } });
					this.sendJson({
						type: "response.reasoning_summary_part.added",
						part: { type: "summary_text", text: "" },
					});
					this.sendJson({
						type: "response.reasoning_summary_text.delta",
						item_id: "partial",
						output_index: 0,
						delta: "partial thinking",
					});
				} else {
					this.sendJson({
						type: "response.output_item.added",
						item: { type: "function_call", id: "partial", call_id: "call_1", name: "echo", arguments: "" },
					});
					this.sendJson({ type: "response.function_call_arguments.delta", delta: '{"text":"partial tool"}' });
					this.sendJson({
						type: "response.output_item.done",
						item: {
							type: "function_call",
							id: "partial",
							call_id: "call_1",
							name: "echo",
							arguments: '{"text":"partial tool"}',
						},
					});
				}
				this.sendJson({
					type: "error",
					error: { code: "websocket_connection_limit_reached", message: "connection expired" },
				});
			}
		}
		global.WebSocket = PartialStateWebSocket as unknown as typeof WebSocket;
		const stream = streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "state-partial",
				fallbackManaged,
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		);
		let starts = 0;
		for await (const event of stream) {
			if (event.type === "text_start" || event.type === "thinking_start" || event.type === "toolcall_start")
				starts += 1;
		}
		const result = await stream.result();
		expect(result.stopReason).toBe("error");
		expect(result.content).toHaveLength(1);
		expect(result.content[0]?.type).toBe(partialType);
		expect(JSON.stringify(result.content)).toContain(`partial ${partialType === "toolCall" ? "tool" : partialType}`);
		expect(starts).toBe(1);
		expect(requests).toBe(1);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("does not hide a managed state-recovery handshake failure behind SSE", async () => {
		const tempDir = TempDir.createSync("@pi-codex-state-handshake-");
		setAgentDir(tempDir.path());
		let constructors = 0;
		let requests = 0;
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected SSE")));
		global.fetch = fetchMock as unknown as typeof fetch;
		class FailedRecoveryWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructors += 1;
				if (constructors === 1) this.scheduleOpen();
				else
					setTimeout(
						() => this.emit("error", { type: "error", message: "handshake rejected" } as unknown as Event),
						0,
					);
			}
			send(): void {
				requests += 1;
				this.sendJson({ type: "error", error: { code: "websocket_connection_limit_reached", message: "expired" } });
			}
		}
		global.WebSocket = FailedRecoveryWebSocket as unknown as typeof WebSocket;
		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "state-handshake",
				fallbackManaged: true,
				streamMaxRetries: 0,
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		expect(result.stopReason).toBe("error");
		expect(constructors).toBe(2);
		expect(requests).toBe(1);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		"no-anchor",
		"explicit-opt-out",
		"caller-abort",
	])("does not recover state when %s forbids it", async scenario => {
		const tempDir = TempDir.createSync("@pi-codex-state-suppressed-");
		setAgentDir(tempDir.path());
		let requests = 0;
		const abort = new AbortController();
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected SSE")));
		global.fetch = fetchMock as unknown as typeof fetch;
		class SuppressedStateWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}
			send(data: string): void {
				requests += 1;
				expect((JSON.parse(data) as Record<string, unknown>).previous_response_id).toBeUndefined();
				this.sendJson({
					type: "error",
					error: {
						code: scenario === "no-anchor" ? "previous_response_not_found" : "websocket_connection_limit_reached",
						message: "state expired",
					},
				});
				if (scenario === "caller-abort") abort.abort();
			}
		}
		global.WebSocket = SuppressedStateWebSocket as unknown as typeof WebSocket;
		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "state-suppressed",
				fallbackManaged: scenario !== "explicit-opt-out",
				streamMaxRetries: 0,
				signal: abort.signal,
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		expect(result.stopReason).toBe(scenario === "caller-abort" ? "aborted" : "error");
		expect(requests).toBe(1);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("resets the one-shot state recovery budget for a genuinely new logical request", async () => {
		const tempDir = TempDir.createSync("@pi-codex-state-new-turn-");
		setAgentDir(tempDir.path());
		const requests: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected SSE")));
		global.fetch = fetchMock as unknown as typeof fetch;
		class NewTurnStateWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}
			send(data: string): void {
				requests.push(JSON.parse(data) as Record<string, unknown>);
				if (requests.length > 4) throw new Error("Unexpected extra recovery request");
				if (requests.length % 2 === 1) {
					this.sendJson({
						type: "error",
						error: { code: "websocket_connection_limit_reached", message: "expired" },
					});
				} else {
					this.emitCodexResponse({
						messageId: `msg_${requests.length}`,
						responseId: `resp_${requests.length}`,
						text: `answer ${requests.length}`,
					});
				}
			}
		}
		global.WebSocket = NewTurnStateWebSocket as unknown as typeof WebSocket;
		const model = { ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true };
		const options = {
			apiKey: createCodexTestToken(),
			sessionId: "state-new-turn",
			fallbackManaged: true,
			streamMaxRetries: 0,
			providerSessionState: new Map<string, ProviderSessionState>(),
		};
		const context = createCodexTestContext();
		const first = await streamOpenAICodexResponses(model, context, options).result();
		const second = await streamOpenAICodexResponses(
			model,
			{
				...context,
				messages: [...context.messages, first, { role: "user", content: "continue", timestamp: Date.now() + 1 }],
			},
			options,
		).result();
		expect(first.stopReason).toBe("stop");
		expect(second.stopReason).toBe("stop");
		expect(requests).toHaveLength(4);
		expect(requests[2]?.previous_response_id).toBe("resp_2");
		expect(requests[3]?.previous_response_id).toBeUndefined();
		expect(JSON.stringify(requests[3]?.input)).toContain("answer 2");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	describe("a kept-alive websocket that was idle between turns", () => {
		async function twoTurns(
			onSecondSend: (socket: MockWebSocket) => void,
			idleMs = 0,
			secondOptions: { apiKey?: string; signal?: AbortSignal } = {},
		) {
			const tempDir = TempDir.createSync("@pi-codex-idle-socket-");
			setAgentDir(tempDir.path());
			const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected SSE")));
			global.fetch = fetchMock as unknown as typeof fetch;
			const sent: Array<{ socket: number; request: Record<string, unknown> }> = [];
			let sockets = 0;
			class IdleWebSocket extends MockWebSocket {
				readonly #id = ++sockets;
				constructor(url: string, options?: { headers?: WsHeaders }) {
					super(url, options);
					this.scheduleOpen();
				}
				send(data: string): void {
					sent.push({ socket: this.#id, request: JSON.parse(data) as Record<string, unknown> });
					if (sent.length === 2) return onSecondSend(this);
					this.emitCodexResponse({
						messageId: `msg_${sent.length}`,
						responseId: `resp_${sent.length}`,
						text: `answer ${sent.length}`,
					});
				}
			}
			global.WebSocket = IdleWebSocket as unknown as typeof WebSocket;
			const model = { ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true };
			const options = {
				apiKey: createCodexTestToken(),
				sessionId: `idle-socket-${idleMs}`,
				fallbackManaged: true,
				streamMaxRetries: 0,
				providerSessionState: new Map<string, ProviderSessionState>(),
			};
			const context = createCodexTestContext();
			const first = await streamOpenAICodexResponses(model, context, options).result();
			const realNow = Date.now;
			if (idleMs > 0) vi.spyOn(Date, "now").mockImplementation(() => realNow() + idleMs);
			const events: string[] = [];
			const stream = streamOpenAICodexResponses(
				model,
				{
					...context,
					messages: [...context.messages, first, { role: "user", content: "continue", timestamp: realNow() + 1 }],
				},
				{ ...options, ...secondOptions },
			);
			for await (const event of stream) events.push(event.type);
			const second = await stream.result();
			vi.restoreAllMocks();
			const third = () => streamOpenAICodexResponses(model, context, options).result();
			return { sent, second, events, fetchMock, third };
		}
		const drop = (socket: MockWebSocket) => {
			socket.readyState = MockWebSocket.CLOSED;
			socket.emit("close", { code: 1006 } as unknown as Event);
		};

		it("answers on a new socket with the full context when the old one turns out to be dead", async () => {
			const { sent, second, events, fetchMock } = await twoTurns(drop);
			expect(second.stopReason).toBe("stop");
			expect(second.errorMessage).toBeUndefined();
			expect(JSON.stringify(second.content)).toContain("answer 3");
			expect(events).not.toContain("error");
			expect(events.filter(type => type === "start")).toHaveLength(1);
			expect(sent.map(({ socket }) => socket)).toEqual([1, 1, 2]);
			expect(sent[1]?.request.previous_response_id).toBe("resp_1");
			expect(sent[2]?.request.previous_response_id).toBeUndefined();
			expect(JSON.stringify(sent[2]?.request.input)).toContain("answer 1");
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("recovers when the socket reports an error before it reports the close", async () => {
			const { sent, second } = await twoTurns(socket => {
				socket.readyState = MockWebSocket.CLOSED;
				socket.emit("error", { type: "error", message: "broken pipe" } as unknown as Event);
			});
			expect(second.stopReason).toBe("stop");
			expect(sent.map(({ socket }) => socket)).toEqual([1, 1, 2]);
		});

		it("sends the full context when a refreshed token forces a new socket", async () => {
			const { sent, second } = await twoTurns(
				socket => socket.emitCodexResponse({ messageId: "msg_2", responseId: "resp_2", text: "answer 2" }),
				0,
				{ apiKey: `${createCodexTestToken()}refreshed` },
			);
			expect(second.stopReason).toBe("stop");
			expect(sent.map(({ socket }) => socket)).toEqual([1, 2]);
			expect(sent[1]?.request.previous_response_id).toBeUndefined();
		});

		it("keeps using websockets after a request that was cancelled before it was sent", async () => {
			const { second, third, fetchMock, sent } = await twoTurns(
				socket => socket.emitCodexResponse({ messageId: "msg_2", responseId: "resp_2", text: "answer 2" }),
				0,
				{ signal: AbortSignal.abort() },
			);
			expect(second.stopReason).toBe("aborted");
			expect(sent).toHaveLength(1);
			expect((await third()).stopReason).toBe("stop");
			expect(sent).toHaveLength(2);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("still reports a drop after the server started answering", async () => {
			const { sent, second } = await twoTurns(socket => {
				socket.sendJson({ type: "response.created", response: { id: "resp_2" } });
				drop(socket);
			});
			expect(second.stopReason).toBe("error");
			expect(second.errorMessage).toContain("websocket closed (1006)");
			expect(sent).toHaveLength(2);
		});

		it("does not send on a socket unused for longer than the reuse limit", async () => {
			const { sent, second } = await twoTurns(
				socket => socket.emitCodexResponse({ messageId: "msg_2", responseId: "resp_2", text: "answer 2" }),
				16 * 60 * 1000,
			);
			expect(second.stopReason).toBe("stop");
			expect(sent.map(({ socket }) => socket)).toEqual([1, 2]);
			expect(sent[1]?.request.previous_response_id).toBeUndefined();
		});
	});

	it("does not replay a managed websocket failure over SSE", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		let websocketRequests = 0;
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected replay"), { status: 200 }));
		global.fetch = fetchMock as unknown as typeof fetch;
		class BufferedCloseWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}
			send(): void {
				websocketRequests += 1;
				this.sendJson({
					type: "response.output_item.added",
					item: { type: "message", id: "partial", role: "assistant", status: "in_progress", content: [] },
				});
				this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
				this.sendJson({ type: "response.output_text.delta", delta: "partial" });
				this.readyState = MockWebSocket.CLOSED;
				this.emit("close", { code: 1006 } as unknown as Event);
			}
		}
		global.WebSocket = BufferedCloseWebSocket as unknown as typeof WebSocket;
		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "managed-sse-replay",
				preferWebsockets: true,
				fallbackManaged: true,
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		expect(websocketRequests).toBe(1);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
	});

	it("times out SSE streams that only emit no-progress status events", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		const context = createCodexTestContext();
		global.fetch = ((input: string | URL | Request, init?: RequestInit) =>
			Promise.resolve(createNoProgressCodexSse(getRequestSignal(input, init)))) as typeof fetch;

		const model = { ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false };
		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			streamIdleTimeoutMs: 20,
			// Status frames are not semantic output, so the first-output clock owns this stall.
			streamFirstEventTimeoutMs: 20,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Provider stream timed out while waiting for the first event");
		expect(result.content as unknown[]).toEqual([
			{
				type: "toolCall",
				id: "call_stalled|fc_stalled",
				name: "todo_write",
				arguments: {},
				partialJson: "",
			},
		]);
	});

	it("parses websocket JSON from non-string payloads", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		class BinaryPayloadWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(): void {
				const added = encodeWebSocketMessage({
					type: "response.output_item.added",
					item: { type: "message", id: "msg_ws", role: "assistant", status: "in_progress", content: [] },
				});
				const contentPart = encodeWebSocketMessage({
					type: "response.content_part.added",
					part: { type: "output_text", text: "" },
				});
				const delta = encodeWebSocketMessage({ type: "response.output_text.delta", delta: "Hello binary" });
				const done = encodeWebSocketMessage({
					type: "response.output_item.done",
					item: {
						type: "message",
						id: "msg_ws",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Hello binary" }],
					},
				});
				const completed = encodeWebSocketMessage({
					type: "response.done",
					response: { id: "resp_ws", status: "completed", usage: DEFAULT_USAGE },
				});
				// Exercise every payload shape the production decoder must accept.
				this.sendMessage(added.buffer.slice(added.byteOffset, added.byteOffset + added.byteLength));
				this.sendMessage(contentPart);
				this.sendMessage(Buffer.from(delta));
				this.sendMessage(Buffer.from(done));
				this.sendMessage(completed.buffer.slice(completed.byteOffset, completed.byteOffset + completed.byteLength));
			}
		}

		global.WebSocket = BinaryPayloadWebSocket as unknown as typeof WebSocket;
		const result = await streamOpenAICodexResponses(
			createCodexTestModel("https://chatgpt.com/backend-api"),
			createCodexTestContext(),
			{
				apiKey: token,
				sessionId: "ws-binary-payload-session",
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello binary");
		expect(result.stopReason).toBe("stop");
	});

	it("omits request-body headers and replaces stale beta headers for websocket handshakes", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		let capturedHeaders: Record<string, string> | undefined;
		class HeaderCaptureWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				capturedHeaders = options?.headers;
				this.scheduleOpen();
			}

			send(): void {
				this.sendJson({
					type: "response.done",
					response: {
						id: "resp_ws",
						status: "completed",
						usage: {
							input_tokens: 1,
							output_tokens: 1,
							total_tokens: 2,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				});
			}
		}

		global.WebSocket = HeaderCaptureWebSocket as unknown as typeof WebSocket;
		await streamOpenAICodexResponses(
			createCodexTestModel("https://chatgpt.com/backend-api"),
			createCodexTestContext(),
			{
				apiKey: token,
				headers: {
					accept: "application/json",
					"content-type": "application/json",
					"OpenAI-Beta": "responses=experimental",
					"openai-beta": "responses=stale",
				},
				sessionId: "ws-header-session",
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();

		expect(capturedHeaders?.accept).toBeUndefined();
		expect(capturedHeaders?.["content-type"]).toBeUndefined();
		expect(capturedHeaders?.["openai-beta"]).toBe("responses_websockets=2026-02-06");
		expect(Object.keys(capturedHeaders ?? {}).filter(key => key.toLowerCase() === "openai-beta")).toHaveLength(1);
	});

	it("passes opaque apiKey tokens through to custom Codex-compatible backends", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = "sk-custom-proxy-test";
		const sse = createCompletedCodexSse("Hello proxy");
		let capturedUrl: string | undefined;
		let capturedHeaders: Headers | undefined;
		global.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
			capturedUrl = typeof input === "string" ? input : input.toString();
			capturedHeaders = init?.headers instanceof Headers ? init.headers : new Headers(init?.headers);
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		}) as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("http://127.0.0.1:2455/backend-api/codex"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: token },
		).result();

		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(capturedUrl).toBe("http://127.0.0.1:2455/backend-api/codex/responses");
		expect(capturedHeaders?.get("Authorization")).toBe(`Bearer ${token}`);
		expect(capturedHeaders?.has("chatgpt-account-id")).toBe(false);
		expect(capturedHeaders?.get("OpenAI-Beta")).toBe("responses=experimental");
	});

	it("streams SSE responses into AssistantMessageEventStream", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				expect(headers?.get("Authorization")).toBe(`Bearer ${token}`);
				expect(headers?.get("chatgpt-account-id")).toBe("acc_test");
				expect(headers?.get("OpenAI-Beta")).toBe("responses=experimental");
				expect(headers?.get("originator")).toBe("pi");
				expect(headers?.get("accept")).toBe("text/event-stream");
				expect(headers?.has("x-api-key")).toBe(false);
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		global.fetch = fetchMock as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const streamResult = streamOpenAICodexResponses(model, context, { apiKey: token });
		let sawTextDelta = false;
		let sawDone = false;

		for await (const event of streamResult) {
			if (event.type === "text_delta") {
				sawTextDelta = true;
			}
			if (event.type === "done") {
				sawDone = true;
				expect(event.message.content.find(c => c.type === "text")?.text).toBe("Hello");
			}
		}

		expect(sawTextDelta).toBe(true);
		expect(sawDone).toBe(true);
	});

	describe("Codex reasoning summary fallback", () => {
		const token = createCodexTestToken();
		const run = async (streamedDelta: string | undefined) => {
			const events = [
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { type: "reasoning", id: "reasoning_1", summary: [] },
				},
				{
					type: "response.reasoning_summary_part.added",
					item_id: "reasoning_1",
					output_index: 0,
					part: { type: "summary_text", text: "" },
				},
				...(streamedDelta
					? [
							{
								type: "response.reasoning_summary_text.delta",
								item_id: "reasoning_1",
								output_index: 0,
								delta: streamedDelta,
							},
						]
					: []),
				{ type: "response.reasoning_summary_part.done", item_id: "reasoning_1", output_index: 0 },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "reasoning",
						id: "reasoning_1",
						summary: [{ type: "summary_text", text: "FINAL CODEX SUMMARY" }],
						content: [],
					},
				},
				{
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
							total_tokens: 0,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				},
			];
			const sse = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
			global.fetch = vi.fn(async (input: string | URL) => {
				if (String(input) === "https://chatgpt.com/backend-api/codex/responses") {
					return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
				}
				return new Response("not found", { status: 404 });
			}) as unknown as typeof fetch;

			const streamResult = streamOpenAICodexResponses(
				{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
				createCodexTestContext(),
				{ apiKey: token },
			);
			const emitted: Array<Record<string, unknown>> = [];
			for await (const event of streamResult) emitted.push(event as Record<string, unknown>);
			return emitted;
		};

		it("emits a summary start before the canonical summary end when no summary text delta streams", async () => {
			const fallbackEvents = await run(undefined);
			const summaryEvents = fallbackEvents.filter(
				event => event.type === "reasoning_summary_start" || event.type === "reasoning_summary_end",
			);
			expect(summaryEvents).toEqual([
				expect.objectContaining({ type: "reasoning_summary_start", contentIndex: 0 }),
				expect.objectContaining({ type: "reasoning_summary_end", contentIndex: 0, content: "FINAL CODEX SUMMARY" }),
			]);
			const fallbackDone = fallbackEvents.find(event => event.type === "done");
			expect(
				(fallbackDone?.message as { content: Array<{ type: string; summaryText?: string; provenance?: string }> })
					.content,
			).toContainEqual(
				expect.objectContaining({ type: "thinking", summaryText: "FINAL CODEX SUMMARY", provenance: "summary" }),
			);
		});

		it("emits one summary start and keeps streamed summary text when a summary text delta streams", async () => {
			const streamedEvents = await run("STREAMED CODEX SUMMARY");
			expect(streamedEvents.filter(event => event.type === "reasoning_summary_start")).toHaveLength(1);
			const summaryEnd = streamedEvents.find(event => event.type === "reasoning_summary_end");
			expect(summaryEnd).toEqual(
				expect.objectContaining({ contentIndex: 0, content: expect.stringContaining("STREAMED CODEX SUMMARY") }),
			);
			expect(summaryEnd?.content).not.toContain("FINAL CODEX SUMMARY");
		});
		it("keeps finalized thinking monotonic across reasoning finalization permutations", async () => {
			const run = async (events: Array<Record<string, unknown>>) => {
				const sse = `${[
					...events,
					{
						type: "response.completed",
						response: {
							status: "completed",
							usage: {
								input_tokens: 0,
								output_tokens: 0,
								total_tokens: 0,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					},
				]
					.map(event => `data: ${JSON.stringify(event)}`)
					.join("\n\n")}\n\n`;
				global.fetch = vi.fn(
					async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
				) as unknown as typeof fetch;
				return streamOpenAICodexResponses(
					{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
					createCodexTestContext(),
					{ apiKey: token },
				).result();
			};
			const added = {
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "reasoning", id: "reasoning_monotonic", summary: [] },
			};
			const summaryPart = {
				type: "response.reasoning_summary_part.added",
				item_id: "reasoning_monotonic",
				output_index: 0,
				part: { type: "summary_text", text: "" },
			};
			const summaryDelta = {
				type: "response.reasoning_summary_text.delta",
				item_id: "reasoning_monotonic",
				output_index: 0,
				delta: SUMMARY_SENTINEL,
			};
			const rawDelta = {
				type: "response.reasoning_text.delta",
				item_id: "reasoning_monotonic",
				output_index: 0,
				delta: RAW_SENTINEL,
			};
			const done = (summary: string[] = [], raw = "") => ({
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "reasoning",
					id: "reasoning_monotonic",
					summary: summary.map(text => ({ type: "summary_text", text })),
					content: raw ? [{ type: "reasoning_text", text: raw }] : [],
				},
			});
			const cases = [
				{
					name: "summary-first then raw duplicate output_item.done",
					events: [added, summaryPart, summaryDelta, done([SUMMARY_SENTINEL]), done([], RAW_SENTINEL)],
					provenance: "summary",
					summaryText: SUMMARY_SENTINEL,
					rawText: undefined,
				},
				{
					name: "raw-first then summary",
					events: [added, rawDelta, summaryPart, summaryDelta, done([SUMMARY_SENTINEL], RAW_SENTINEL)],
					provenance: "mixed",
					summaryText: SUMMARY_SENTINEL,
					rawText: RAW_SENTINEL,
				},
				{
					name: "duplicate summary finalizations",
					events: [added, summaryPart, summaryDelta, done([SUMMARY_SENTINEL]), done([SUMMARY_SENTINEL])],
					provenance: "summary",
					summaryText: SUMMARY_SENTINEL,
					rawText: undefined,
				},
				{
					name: "final-only summary",
					events: [added, done([SUMMARY_SENTINEL])],
					provenance: "summary",
					summaryText: SUMMARY_SENTINEL,
					rawText: undefined,
				},
				{
					name: "raw-only control",
					events: [added, rawDelta, done([], RAW_SENTINEL)],
					provenance: "raw",
					summaryText: undefined,
					rawText: RAW_SENTINEL,
				},
			] as const;

			for (const scenario of cases) {
				const result = await run([...scenario.events]);
				const block = result.content[0] as {
					thinking: string;
					provenance?: string;
					summaryText?: string;
					rawText?: string;
				};
				expect(block, scenario.name).toMatchObject({ provenance: scenario.provenance });
				expect(block.summaryText, scenario.name).toBe(scenario.summaryText);
				expect(block.rawText, scenario.name).toBe(scenario.rawText);
				if (scenario.provenance === "raw") {
					expect(block.thinking, scenario.name).toBe(RAW_SENTINEL);
				} else {
					expect(block.thinking, scenario.name).toBe(SUMMARY_SENTINEL);
					expect(block.thinking, scenario.name).not.toContain(RAW_SENTINEL);
				}
			}
		});
	});

	it("includes service_tier in SSE payloads when requested", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		let capturedBody: Record<string, unknown> | undefined;

		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", service_tier: "default", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
			capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(sse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			serviceTier: "priority",
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(capturedBody?.service_tier).toBe("priority");
		expect(result.usage.cost.input).toBeCloseTo(0.00001);
		expect(result.usage.cost.output).toBeCloseTo(0.000012);
		expect(result.usage.cost.total).toBeCloseTo(0.000022);
	});

	it("fails truncated SSE streams that never emit a terminal response event", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
		].join("\n\n")}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await streamOpenAICodexResponses(model, context, { apiKey: token }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("terminal completion event");
	});

	it("stops reading SSE responses after a terminal response event", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] } })}`,
			`data: ${JSON.stringify({ type: "response.done", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
			`data: ${JSON.stringify({ type: "response.failed", code: "server_error", message: "late failure after terminal event" })}`,
		].join("\n\n")}\n\n`;

		global.fetch = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		) as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await streamOpenAICodexResponses(model, context, { apiKey: token }).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello");
	});

	it("surfaces 429 errors after retry budget checks without body reuse failures", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(
					JSON.stringify({
						error: {
							code: "rate_limit_exceeded",
							message: "too many requests",
						},
					}),
					{
						status: 429,
						headers: {
							"content-type": "application/json",
							"retry-after": "600",
						},
					},
				);
			}
			return new Response("not found", { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await streamOpenAICodexResponses(model, context, { apiKey: token }).result();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect((result.errorMessage ?? "").toLowerCase()).toContain("rate limit");
		expect(result.errorMessage).not.toContain("Body already used");
		expect(result.transportFailure).toMatchObject({
			kind: "transport",
			status: 429,
			providerCode: "rate_limit_exceeded",
		});
		expect(result.transportFailure?.headers).toEqual({ "retry-after": "600" });
		expect(classifyFallbackTrigger(result.transportFailure)).toEqual({ class: "rate_limit", retryAfterMs: 600_000 });
	});

	it("honors requestMaxRetries before a Codex SSE stream is established", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const token = createCodexTestToken();
		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(JSON.stringify({ error: { code: "server_error", message: "transient failure" } }), {
					status: 500,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const model = {
			...createCodexTestModel("https://chatgpt.com/backend-api"),
			preferWebsockets: false,
		};
		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey: token,
			requestMaxRetries: 0,
		}).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("transient failure");
	});

	it("retries transient model_error SSE events before surfacing an error", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		let requestCount = 0;

		const successSse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_retry", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello after retry" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_retry", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello after retry" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const errorSse = `${[
			`data: ${JSON.stringify({
				type: "error",
				code: "model_error",
				message: "An error occurred while processing your request. You can retry your request.",
			})}`,
		].join("\n\n")}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				requestCount += 1;
				return new Response(requestCount === 1 ? errorSse : successSse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await streamOpenAICodexResponses(model, context, { apiKey: token }).result();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Hello after retry");
	});

	it.each([
		{ code: "server_is_overloaded", label: "absent prose", message: undefined },
		{ code: "server_is_overloaded", label: "generic prose", message: "Something went wrong." },
		{ code: "server_error", label: "absent prose", message: undefined },
		{ code: "internal_error", label: "absent prose", message: undefined },
	])("retries typed $code SSE events with $label", async ({ code, message }) => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		let requestCount = 0;
		const errorSse = createCodexErrorSse([{ type: "error", code, ...(message === undefined ? {} : { message }) }]);
		const successSse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_retry", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Recovered after overload" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_retry", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Recovered after overload" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(async () => {
			requestCount += 1;
			return new Response(requestCount === 1 ? errorSse : successSse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken() },
		).result();

		expect(requestCount).toBe(2);
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("Recovered after overload");
	});
	it("ends an incomplete request_timeout with a bounded error instead of partial tool arguments", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const events: Record<string, unknown>[] = [
			{
				type: "response.output_item.added",
				item: {
					type: "function_call",
					id: "fc_timeout",
					call_id: "call_timeout",
					name: "todo_write",
					arguments: "",
				},
			},
			{
				type: "response.function_call_arguments.delta",
				item_id: "fc_timeout",
				delta: `{"ops":"${"x".repeat(2_530_317)}`,
			},
			{
				type: "error",
				code: "request_timeout",
				message: "stream error: stream disconnected before completion: stream closed before response.completed",
			},
		];
		const fetchMock = vi.fn(
			async () =>
				new Response(createCodexErrorSse(events), {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken(), streamMaxRetries: 0 },
		).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorCode).toBe("request_timeout");
		expect(result.errorMessage).toContain("request_timeout");
		expect(result.content).toEqual([
			expect.objectContaining({
				type: "toolCall",
				id: "call_timeout|fc_timeout",
				name: "todo_write",
				arguments: {},
			}),
		]);
		expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(256 * 1024);
	});

	it("keeps finalized tool-call arguments when a later stream error ends the turn", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const events: Record<string, unknown>[] = [
			{
				type: "response.output_item.added",
				item: { type: "function_call", id: "fc_done", call_id: "call_done", name: "todo_write", arguments: "" },
			},
			{ type: "response.function_call_arguments.delta", item_id: "fc_done", delta: '{"ops":[]}' },
			{
				type: "response.output_item.done",
				item: {
					type: "function_call",
					id: "fc_done",
					call_id: "call_done",
					name: "todo_write",
					arguments: '{"ops":[]}',
				},
			},
			{
				type: "response.output_item.added",
				item: { type: "function_call", id: "fc_open", call_id: "call_open", name: "todo_write", arguments: "" },
			},
			{ type: "response.function_call_arguments.delta", item_id: "fc_open", delta: '{"ops":"partial' },
			{ type: "error", code: "invalid_request_error", message: "invalid request" },
		];
		global.fetch = vi.fn(
			async () =>
				new Response(createCodexErrorSse(events), {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		) as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken(), streamMaxRetries: 0 },
		).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorCode).toBeUndefined();
		expect(result.content).toEqual([
			expect.objectContaining({ id: "call_done|fc_done", arguments: { ops: [] } }),
			expect.objectContaining({ id: "call_open|fc_open", arguments: {} }),
		]);
	});

	it.each([
		["empty message item", []],
		["non-empty message item", [{ type: "output_text", text: "visible text" }]],
	])("handles a later %s after a finalized todo_write call", async (_label, content) => {
		const sse = createCodexErrorSse([
			{
				type: "response.output_item.added",
				output_index: 0,
				item: {
					type: "reasoning",
					id: "rs_0d4a2e17e5cd3232016ac0dd08c6a487d0bb045aa97bfa8b58",
					summary: [],
					encrypted_content: "encrypted",
				},
			},
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "reasoning",
					id: "rs_0d4a2e17e5cd3232016ac0dd08c6a487d0bb045aa97bfa8b58",
					summary: [],
					encrypted_content: "encrypted",
				},
			},
			{
				type: "response.output_item.added",
				output_index: 1,
				item: {
					type: "function_call",
					id: "fc_0d4a2e17e5cd3232016ac0dd08c6a487d0bb045aa97bfa8b58",
					call_id: "call_1Oy7wVQBglbUc9rgt73OWP8l",
					name: "todo_write",
					arguments: '{"ops":[]}',
				},
			},
			{
				type: "response.output_item.done",
				output_index: 1,
				item: {
					type: "function_call",
					id: "fc_0d4a2e17e5cd3232016ac0dd08c6a487d0bb045aa97bfa8b58",
					call_id: "call_1Oy7wVQBglbUc9rgt73OWP8l",
					name: "todo_write",
					arguments: '{"ops":[]}',
				},
			},
			{
				type: "response.output_item.added",
				output_index: 2,
				item: {
					type: "message",
					id: "msg_after_call",
					role: "assistant",
					content,
				},
			},
			{
				type: "error",
				error: {
					type: "request_timeout",
					code: "request_timeout",
					message:
						"stream error: stream disconnected before completion: stream closed before response.completed (code=request_timeout)",
				},
			},
		]);
		global.fetch = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		) as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken() },
		).result();

		if (content.length === 0) {
			expect(result.stopReason).toBe("toolUse");
			expect(result.content).toContainEqual(
				// The fork keeps the streamed argument buffer on finalized calls.
				expect.objectContaining({
					type: "toolCall",
					id: "call_1Oy7wVQBglbUc9rgt73OWP8l|fc_0d4a2e17e5cd3232016ac0dd08c6a487d0bb045aa97bfa8b58",
					name: "todo_write",
					arguments: { ops: [] },
				}),
			);
		} else {
			expect(result.stopReason).toBe("error");
		}
	});

	it.each([
		"finalized",
		"unfinished",
		"visible text",
	])("handles EOF without response.completed after a %s tool call", async state => {
		const item = {
			type: "function_call",
			id: "fc_eof",
			call_id: "call_eof",
			name: "todo_write",
			arguments: '{"ops":[]}',
		};
		const events: Record<string, unknown>[] = [{ type: "response.output_item.added", output_index: 0, item }];
		if (state !== "unfinished") {
			events.push({ type: "response.output_item.done", output_index: 0, item });
		}
		events.push({
			type: "response.output_item.added",
			output_index: 1,
			item: {
				type: "message",
				id: "msg_eof",
				role: "assistant",
				content: state === "visible text" ? [{ type: "output_text", text: "visible" }] : [],
			},
		});
		const fetchMock = vi.fn(
			async () =>
				new Response(createCodexErrorSse(events), {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		);
		global.fetch = fetchMock as unknown as typeof fetch;
		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken() },
		).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe(state === "finalized" ? "toolUse" : "error");
		if (state === "finalized") {
			expect(result.errorCode).toBe("codex_stream_closed_after_finalized_tool_calls");
			expect(result.providerPayload).toMatchObject({
				items: [{ ...item }],
			});
			expect(result.content).toContainEqual(
				// The fork keeps the streamed argument buffer on finalized calls.
				expect.objectContaining({
					type: "toolCall",
					id: "call_eof|fc_eof",
					name: "todo_write",
					arguments: { ops: [] },
				}),
			);
		}
	});

	it.each([
		["output item snapshot only", '{"ops":[1]}', [] as string[]],
		["terminal item overriding streamed deltas", '{"ops":[2]}', ['{"ops":[1]}']],
	])("keeps the finalized arguments from the %s", async (_label, terminalArguments, deltas) => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const item = {
			type: "function_call",
			id: "fc_snapshot",
			call_id: "call_snapshot",
			name: "todo_write",
			arguments: deltas.length === 0 ? terminalArguments : "",
		};
		global.fetch = vi.fn(
			async () =>
				new Response(
					createCodexErrorSse([
						{ type: "response.output_item.added", output_index: 0, item },
						...deltas.map(delta => ({ type: "response.function_call_arguments.delta", item_id: item.id, delta })),
						{
							type: "response.output_item.done",
							output_index: 0,
							item: { ...item, arguments: terminalArguments },
						},
						{ type: "response.completed", response: { status: "completed", usage: DEFAULT_USAGE } },
					]),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				),
		) as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken() },
		).result();

		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toEqual([
			expect.objectContaining({ id: "call_snapshot|fc_snapshot", arguments: JSON.parse(terminalArguments) }),
		]);
	});

	it("does not retry non-recoverable Codex schema validation SSE events", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const token = createCodexTestToken();
		const errorSse = `${[
			`data: ${JSON.stringify({
				type: "error",
				code: "server_error",
				message:
					"Invalid schema for function 'computer': schema must have type 'object' and not have 'oneOf' at the top level. (code=invalid_function_parameters)",
			})}`,
		].join("\n\n")}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(errorSse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const model = {
			...createCodexTestModel("https://chatgpt.com/backend-api"),
			preferWebsockets: false,
		};
		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), { apiKey: token }).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("invalid_function_parameters");
	});

	it("honors streamMaxRetries for replay-safe Codex stream failures", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const token = createCodexTestToken();
		const errorSse = `${[
			`data: ${JSON.stringify({
				type: "error",
				code: "model_error",
				message: "An error occurred while processing your request. You can retry your request.",
			})}`,
		].join("\n\n")}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(errorSse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const model = {
			...createCodexTestModel("https://chatgpt.com/backend-api"),
			preferWebsockets: false,
		};
		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey: token,
			streamMaxRetries: 0,
		}).result();

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("model_error");
	});

	it("sets conversation_id/session_id headers and prompt_cache_key when sessionId is provided", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const sessionId = "test-session-123";
		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				// Verify sessionId is set in headers
				expect(headers?.get("conversation_id")).toBe(sessionId);
				expect(headers?.get("session_id")).toBe(sessionId);
				expect(headers?.get("x-client-request-id")).toBe(sessionId);

				// Verify sessionId is set in request body as prompt_cache_key
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
				expect(body?.prompt_cache_key).toBe(sessionId);

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		global.fetch = fetchMock as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const streamResult = streamOpenAICodexResponses(model, context, { apiKey: token, sessionId });
		await streamResult.result();
	});

	it("rejects gpt-5.3-codex minimal reasoning effort instead of clamping", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(sse));
				controller.close();
			},
		});

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
				expect(body?.reasoning).toEqual({ effort: "low", summary: "auto" });

				return new Response(stream, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		global.fetch = fetchMock as unknown as typeof fetch;

		const model = enrichModelThinking({
			id: "gpt-5.3-codex",
			name: "GPT-5.3 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		});

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const streamResult = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			reasoning: "minimal",
		});
		const response = await streamResult.result();
		expect(response.stopReason).toBe("error");
		expect(response.errorMessage).toContain("Supported efforts: low, medium, high, xhigh");
	});

	it("does not set conversation_id/session_id headers when sessionId is not provided", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({
				type: "response.output_item.added",
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			})}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({
				type: "response.output_item.done",
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Hello" }],
				},
			})}`,
			`data: ${JSON.stringify({
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 5,
						output_tokens: 3,
						total_tokens: 8,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			})}`,
		].join("\n\n")}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://api.github.com/repos/openai/codex/releases/latest") {
				return new Response(JSON.stringify({ tag_name: "rust-v0.0.0" }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/openai/codex/")) {
				return new Response("PROMPT", { status: 200, headers: { etag: '"etag"' } });
			}
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				const headers = init?.headers instanceof Headers ? init.headers : undefined;
				// Verify headers are not set when sessionId is not provided
				expect(headers?.has("conversation_id")).toBe(false);
				expect(headers?.has("session_id")).toBe(false);

				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});

		global.fetch = fetchMock as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		// No sessionId provided
		const streamResult = streamOpenAICodexResponses(model, context, { apiKey: token });
		await streamResult.result();
	});

	it("falls back to SSE when websocket connect fails", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET = "0";
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS = "1";
		const sse = `${[
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;
		class FailingWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				setTimeout(() => {
					expect(this.options?.headers?.["OpenAI-Beta"] ?? this.options?.headers?.["openai-beta"]).toStartWith(
						"responses_websockets=",
					);
					this.emit("error", new Event("error"));
					this.emit("close", new Event("close"));
					this.readyState = MockWebSocket.CLOSED;
				}, 0);
			}
		}

		global.WebSocket = FailingWebSocket as unknown as typeof WebSocket;
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		const streamResult = streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-session",
			providerSessionState,
		});
		const result = await streamResult.result();
		expect(result.role).toBe("assistant");
		expect(fetchMock).toHaveBeenCalled();
		const fallbackDetails = getOpenAICodexTransportDetails(model, { sessionId: "ws-session", providerSessionState });
		expect(fallbackDetails.lastTransport).toBe("sse");
		expect(fallbackDetails.websocketDisabled).toBe(true);
		expect(fallbackDetails.fallbackCount).toBe(1);
	});

	it("immediately falls back to SSE on fatal websocket connection errors", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_sse", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello SSE" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_sse", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello SSE" }] } })}`,
			`data: ${JSON.stringify({ type: "response.done", response: { id: "resp_sse", status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(async () => {
			return new Response(sse, { headers: { "content-type": "text/event-stream" } });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		let constructorCount = 0;
		class FailingConnectWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructorCount += 1;
				setTimeout(() => {
					this.emit("error", new Event("error"));
					this.emit("close", new Event("close"));
					this.readyState = MockWebSocket.CLOSED;
				}, 0);
			}
		}

		global.WebSocket = FailingConnectWebSocket as unknown as typeof WebSocket;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-fatal-fallback-session",
			providerSessionState,
		}).result();
		expect(result.role).toBe("assistant");
		expect(constructorCount).toBe(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const transportDetails = getOpenAICodexTransportDetails(model, {
			sessionId: "ws-fatal-fallback-session",
			providerSessionState,
		});
		expect(transportDetails.lastTransport).toBe("sse");
		expect(transportDetails.websocketDisabled).toBe(true);
		expect(transportDetails.fallbackCount).toBe(1);
	});

	it("uses SSE only for an overlapping Codex request and keeps the original websocket reusable", async () => {
		const tempDir = TempDir.createSync("@pi-codex-ws-overlap-");
		setAgentDir(tempDir.path());
		const fetchMock = vi.fn(
			async () =>
				new Response(createCompletedCodexSse("Overlap via SSE"), {
					headers: { "content-type": "text/event-stream" },
				}),
		);
		global.fetch = fetchMock as unknown as typeof fetch;
		const firstSend = Promise.withResolvers<MockWebSocket>();
		let connections = 0;
		let sends = 0;
		class HeldWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				connections++;
				this.scheduleOpen();
			}

			send(): void {
				sends++;
				if (sends === 1) firstSend.resolve(this);
				else this.emitCodexResponse({ messageId: "msg_next", responseId: "resp_next", text: "Reused websocket" });
			}
		}
		global.WebSocket = HeldWebSocket as unknown as typeof WebSocket;
		const model = { ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true };
		const options = {
			apiKey: createCodexTestToken(),
			sessionId: "ws-overlap-session",
			providerSessionState: new Map<string, ProviderSessionState>(),
			fallbackManaged: true,
			streamMaxRetries: 0,
			streamFirstEventTimeoutMs: 1_000,
		};
		const first = streamOpenAICodexResponses(model, createCodexTestContext(), options).result();
		const socket = await firstSend.promise;
		const overlapping = await streamOpenAICodexResponses(model, createCodexTestContext(), options).result();
		const stateWhileBusy = socket.readyState;
		socket.emitCodexResponse({ messageId: "msg_first", responseId: "resp_first", text: "Original websocket" });
		const original = await first;
		const next = await streamOpenAICodexResponses(model, createCodexTestContext(), options).result();

		expect(overlapping.errorMessage).toBeUndefined();
		expect(overlapping.stopReason).toBe("stop");
		expect(stateWhileBusy).toBe(MockWebSocket.OPEN);
		expect(original.content[0]).toMatchObject({ type: "text", text: "Original websocket" });
		expect(next.content[0]).toMatchObject({ type: "text", text: "Reused websocket" });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(connections).toBe(1);
		expect(sends).toBe(2);
		expect(getOpenAICodexTransportDetails(model, options)).toMatchObject({
			lastTransport: "websocket",
			websocketDisabled: false,
			fallbackCount: 0,
		});
	});
	it("does not admit an upstream request when the websocket connect fails before any frame is sent", async () => {
		const tempDir = TempDir.createSync("@pi-codex-ws-admission-");
		setAgentDir(tempDir.path());
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("Hello SSE")));
		global.fetch = fetchMock as unknown as typeof fetch;
		let frameSends = 0;
		class FailingConnectWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				setTimeout(() => {
					this.emit("error", new Event("error"));
					this.emit("close", new Event("close"));
					this.readyState = MockWebSocket.CLOSED;
				}, 0);
			}
			send(): void {
				frameSends += 1;
			}
		}
		global.WebSocket = FailingConnectWebSocket as unknown as typeof WebSocket;
		const onUpstreamRequest = vi.fn();

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "ws-admission-connect-failure",
				preferWebsockets: true,
				providerSessionState: new Map<string, ProviderSessionState>(),
				onUpstreamRequest,
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(frameSends).toBe(0);
		// The websocket never reached the wire; only the SSE fallback fetch (admitted by its own fetch) ran.
		expect(onUpstreamRequest).not.toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("ends the stream with the admission error and sends no frame when admission throws", async () => {
		const tempDir = TempDir.createSync("@pi-codex-ws-admission-");
		setAgentDir(tempDir.path());
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected SSE")));
		global.fetch = fetchMock as unknown as typeof fetch;
		let frameSends = 0;
		class OpenWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}
			send(): void {
				frameSends += 1;
				this.emitCodexResponse({ messageId: "msg_unexpected", responseId: "resp_unexpected", text: "leak" });
			}
		}
		global.WebSocket = OpenWebSocket as unknown as typeof WebSocket;
		const admissionError = new Error("recovery owner is stale");
		const onUpstreamRequest = vi.fn(() => {
			throw admissionError;
		});

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "ws-admission-throws",
				preferWebsockets: true,
				providerSessionState: new Map<string, ProviderSessionState>(),
				onUpstreamRequest,
			},
		).result();

		expect(onUpstreamRequest).toHaveBeenCalledTimes(1);
		expect(onUpstreamRequest).toHaveBeenCalledWith("inference");
		expect(frameSends).toBe(0);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("recovery owner is stale");
		expect(result.content).toEqual([]);
	});

	it("admits a successful websocket request exactly once, immediately before the frame send", async () => {
		const tempDir = TempDir.createSync("@pi-codex-ws-admission-");
		setAgentDir(tempDir.path());
		const fetchMock = vi.fn(async () => new Response(createCompletedCodexSse("unexpected SSE")));
		global.fetch = fetchMock as unknown as typeof fetch;
		const order: string[] = [];
		class OpenWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				order.push("construct");
				this.scheduleOpen();
			}
			send(): void {
				order.push("send");
				this.emitCodexResponse({ messageId: "msg_ws", responseId: "resp_ws", text: "Hello WS" });
			}
		}
		global.WebSocket = OpenWebSocket as unknown as typeof WebSocket;
		const onUpstreamRequest = vi.fn(() => {
			order.push("admit");
		});

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "ws-admission-success",
				preferWebsockets: true,
				providerSessionState: new Map<string, ProviderSessionState>(),
				onUpstreamRequest,
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(onUpstreamRequest).toHaveBeenCalledTimes(1);
		expect(onUpstreamRequest).toHaveBeenCalledWith("inference");
		expect(order).toEqual(["construct", "admit", "send"]);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("retries a connection-refused Codex SSE open before completing the turn", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-connect-retry-");
		setAgentDir(tempDir.path());
		const sse = createCompletedCodexSse("Recovered");
		let attempts = 0;
		const fetchMock = vi.fn(async () => {
			attempts += 1;
			if (attempts === 1) {
				throw Object.assign(new Error("connection refused"), { code: "ConnectionRefused" });
			}
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken() },
		).result();

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.stopReason).not.toBe("error");
	});

	it("backs off connection-refused SSE opens for at least ten seconds", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-connect-backoff-");
		setAgentDir(tempDir.path());
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const fetchMock = vi.fn(async () => {
			throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false },
			createCodexTestContext(),
			{ apiKey: createCodexTestToken() },
		).result();

		expect(result.stopReason).toBe("error");
		expect(fetchMock).toHaveBeenCalledTimes(6);
		expect(waitSpy.mock.calls.reduce((total, [delay]) => total + Number(delay), 0)).toBeGreaterThanOrEqual(10_000);
	});

	it("does not time out a websocket stream right away when the idle timeout exceeds the timer limit", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected SSE replay"));
		class SlowWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(): void {
				// The reply arrives 30 ms after the request, well past a 1 ms timer.
				setTimeout(() => {
					this.emitCodexResponse({ messageId: "msg_slow", responseId: "resp_slow", text: "late reply" });
				}, 30);
			}
		}
		global.WebSocket = SlowWebSocket as unknown as typeof WebSocket;
		const result = await streamOpenAICodexResponses(
			{ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: true },
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "ws-timer-ceiling",
				preferWebsockets: true,
				// One past the 32-bit setTimeout limit (about 24.9 days); setTimeout would treat it as 1 ms.
				streamIdleTimeoutMs: 2 ** 31,
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content.find(block => block.type === "text")?.text).toBe("late reply");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("captures websocket handshake metadata and replays it on later SSE requests", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_sse", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello SSE" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_sse", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello SSE" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
			const headers = init?.headers instanceof Headers ? init.headers : new Headers(init?.headers);
			expect(headers.get("x-codex-turn-state")).toBe("ws-turn-state-1");
			expect(headers.get("x-models-etag")).toBe("models-etag-1");
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class HandshakeWebSocket extends MockWebSocket {
			handshakeHeaders = {
				"x-codex-turn-state": "ws-turn-state-1",
				"x-models-etag": "models-etag-1",
				"x-reasoning-included": "true",
			};

			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(): void {
				this.emitCodexResponse({ messageId: "msg_ws", responseId: "resp_ws", text: "Hello WS" });
			}
		}

		global.WebSocket = HandshakeWebSocket as unknown as typeof WebSocket;

		const websocketModel: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const sseModel: Model<"openai-codex-responses"> = {
			...websocketModel,
			preferWebsockets: false,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		await streamOpenAICodexResponses(websocketModel, context, {
			apiKey: token,
			sessionId: "ws-handshake-session",
			providerSessionState,
		}).result();
		await streamOpenAICodexResponses(sseModel, context, {
			apiKey: token,
			sessionId: "ws-handshake-session",
			providerSessionState,
		}).result();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("includes service_tier in websocket payloads when requested", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		const sentRequests: Array<Record<string, unknown>> = [];

		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class ServiceTierWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(data: string): void {
				sentRequests.push(JSON.parse(data) as Record<string, unknown>);
				this.sendJson({
					type: "response.output_item.added",
					item: { type: "message", id: "msg_ws", role: "assistant", status: "in_progress", content: [] },
				});
				this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
				this.sendJson({ type: "response.output_text.delta", delta: "Hello WS" });
				this.sendJson({
					type: "response.output_item.done",
					item: {
						type: "message",
						id: "msg_ws",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "Hello WS" }],
					},
				});
				this.sendJson({ type: "response.created", response: { id: "resp_ws" } });
				this.sendJson({
					type: "response.done",
					response: { id: "resp_ws", status: "completed", usage: DEFAULT_USAGE },
				});
			}
		}

		global.WebSocket = ServiceTierWebSocket as unknown as typeof WebSocket;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			serviceTier: "priority",
			sessionId: "ws-service-tier-session",
			providerSessionState: new Map<string, ProviderSessionState>(),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(sentRequests[0]?.type).toBe("response.create");
		expect(sentRequests[0]?.service_tier).toBe("priority");
		expect(result.usage.premiumRequests).toBeUndefined();
	});

	it("sends websocket continuation deltas after prior assistant response items and records stats", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		const sentRequests: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class DeltaWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(data: string): void {
				sentRequests.push(JSON.parse(data) as Record<string, unknown>);
				const responseIndex = sentRequests.length;
				this.emitCodexResponse({
					messageId: `msg_${responseIndex}`,
					responseId: `resp_${responseIndex}`,
					text: responseIndex === 1 ? "First answer" : "Second answer",
					terminalType: "response.completed",
					includeCreated: true,
				});
			}
		}

		global.WebSocket = DeltaWebSocket as unknown as typeof WebSocket;
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant.", "Use concise answers."],
			messages: [{ role: "user", content: "First question", timestamp: Date.now() }],
		};
		const firstResponse = await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId: "ws-delta-session",
			providerSessionState,
		}).result();
		const secondContext: Context = {
			systemPrompt: ["You are a helpful assistant.", "Use concise answers."],
			messages: [
				...firstContext.messages,
				firstResponse,
				{ role: "user", content: "Second question", timestamp: Date.now() },
			],
		};
		await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId: "ws-delta-session",
			providerSessionState,
		}).result();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(sentRequests).toHaveLength(2);
		expect(sentRequests[0]?.previous_response_id).toBeUndefined();
		expect(sentRequests[0]?.prompt_cache_key).toBe("ws-delta-session");
		expect(sentRequests[0]?.instructions).toBe("You are a helpful assistant.");
		const initialInput = sentRequests[0]?.input;
		expect(Array.isArray(initialInput)).toBe(true);
		const initialItems = initialInput as Array<{ role?: string; content?: unknown }>;
		expect(initialItems).toHaveLength(2);
		expect(initialItems[0]?.role).toBe("developer");
		expect(JSON.stringify(initialItems[0]?.content)).toContain("Use concise answers.");
		expect(initialItems[1]?.role).toBe("user");
		expect(sentRequests[1]?.type).toBe("response.create");
		expect(sentRequests[1]?.previous_response_id).toBe("resp_1");
		expect(sentRequests[1]?.prompt_cache_key).toBe("ws-delta-session");
		expect(sentRequests[1]?.instructions).toBe("You are a helpful assistant.");
		const deltaInput = sentRequests[1]?.input;
		expect(Array.isArray(deltaInput)).toBe(true);
		const deltaItems = deltaInput as Array<{ role?: string }>;
		expect(deltaItems).toHaveLength(1);
		expect(deltaItems[0]?.role).toBe("user");
		expect(JSON.stringify(deltaItems)).toContain("Second question");
		expect(JSON.stringify(deltaItems)).not.toContain("First answer");

		const stats = getOpenAICodexWebSocketDebugStats(model, {
			sessionId: "ws-delta-session",
			providerSessionState,
		});
		expect(stats).toEqual({
			fullContextRequests: 1,
			deltaRequests: 1,
			lastInputItems: 1,
			lastDeltaInputItems: 1,
			lastPreviousResponseId: "resp_1",
		});
	});

	it("resets websocket append state after salvaging a finalized tool call", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-salvage-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		const sentRequests: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class SalvageWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(data: string): void {
				const request = JSON.parse(data) as Record<string, unknown>;
				sentRequests.push(request);
				const requestIndex = sentRequests.length;

				if (requestIndex === 1) {
					this.emitCodexResponse({
						messageId: "msg_a",
						responseId: "resp_a",
						text: "Answer A",
						terminalType: "response.completed",
						includeCreated: true,
					});
					return;
				}

				if (requestIndex === 2) {
					this.sendJson({ type: "response.created", response: { id: "resp_b" } });
					this.sendJson({
						type: "response.output_item.added",
						item: { type: "function_call", id: "fc_b", call_id: "call_b", name: "todo_write", arguments: "" },
					});
					this.sendJson({
						type: "response.function_call_arguments.delta",
						item_id: "fc_b",
						delta: '{"ops":[]}',
					});
					this.sendJson({
						type: "response.output_item.done",
						item: {
							type: "function_call",
							id: "fc_b",
							call_id: "call_b",
							name: "todo_write",
							arguments: '{"ops":[]}',
						},
					});
					this.sendJson({
						type: "error",
						code: "request_timeout",
						message:
							"stream disconnected before completion: stream closed before response.completed (code=request_timeout)",
					});
					return;
				}

				if (requestIndex === 3) {
					expect(request.previous_response_id).toBeUndefined();
					this.emitCodexResponse({
						messageId: "msg_c",
						responseId: "resp_c",
						text: "Answer C",
						terminalType: "response.completed",
						includeCreated: true,
					});
					return;
				}

				throw new Error(`Unexpected websocket request index: ${requestIndex}`);
			}
		}

		global.WebSocket = SalvageWebSocket as unknown as typeof WebSocket;
		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const sessionId = "ws-salvage-session";
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Question A", timestamp: Date.now() }],
		};
		const firstResponse = await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId,
			providerSessionState,
		}).result();
		const secondContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				...firstContext.messages,
				firstResponse,
				{ role: "user", content: "Question B", timestamp: Date.now() + 1 },
			],
		};
		const secondResponse = await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId,
			providerSessionState,
		}).result();

		expect(secondResponse.stopReason).toBe("toolUse");
		expect(secondResponse.errorCode).toBe("codex_stream_closed_after_finalized_tool_calls");
		const thirdContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				...secondContext.messages,
				secondResponse,
				{
					role: "toolResult",
					toolCallId: "call_b|fc_b",
					toolName: "todo_write",
					content: [{ type: "text", text: "Tool completed" }],
					isError: false,
					timestamp: Date.now() + 2,
				},
			],
		};
		await streamOpenAICodexResponses(model, thirdContext, {
			apiKey: token,
			sessionId,
			providerSessionState,
		}).result();

		expect(fetchMock).not.toHaveBeenCalled();
		expect(sentRequests).toHaveLength(3);
		expect(sentRequests[2]?.previous_response_id).toBeUndefined();
		const fullInput = sentRequests[2]?.input;
		expect(Array.isArray(fullInput)).toBe(true);
		const serializedInput = JSON.stringify(fullInput);
		expect(serializedInput).toContain("Question A");
		expect(serializedInput).toContain("Question B");
		expect(serializedInput).toContain("function_call");
		expect(serializedInput).toContain("function_call_output");
		expect(serializedInput).toContain("Tool completed");
	});

	it.each([
		{
			fallbackManaged: false,
			streamMaxRetries: undefined,
			code: "previous_response_not_found",
			message: "anchor expired",
			recover: true,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: undefined,
			code: "previous_response_not_found",
			message: "anchor expired",
			recover: true,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "previous_response_not_found",
			message: "anchor expired",
			recover: true,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "invalid_request_error",
			message: "Invalid `previous_response_id`.",
			recover: true,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "invalid_request_error",
			message: "Previous response with id 'resp_1' not found.",
			recover: true,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "websocket_connection_limit_reached",
			message: "connection limit",
			recover: true,
		},
		{
			fallbackManaged: false,
			streamMaxRetries: 0,
			code: "previous_response_not_found",
			message: "anchor expired",
			recover: false,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "invalid_request_error",
			message: "Previous response.",
			recover: false,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "invalid_request_error",
			message: "Invalid previous_response_id tool call.",
			recover: false,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "invalid_request_error",
			message: "Unknown previous response tool call.",
			recover: false,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "invalid_request_error",
			message: "Previous response includes an unknown tool call.",
			recover: false,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "authentication_error",
			message: "Invalid `previous_response_id`.",
			recover: false,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "rate_limit_exceeded",
			message: "Invalid `previous_response_id`.",
			recover: false,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "previous_response_not_found",
			message: "anchor expired",
			recover: false,
			wireWithoutAnchor: true,
		},
		{
			fallbackManaged: true,
			streamMaxRetries: 0,
			code: "previous_response_not_found",
			message: "anchor expired",
			recover: true,
			bodyAnchor: true,
		},
	])("checks websocket anchor recovery against the actual sent request: %j", async ({
		fallbackManaged,
		streamMaxRetries,
		code,
		message,
		recover,
		wireWithoutAnchor = false,
		bodyAnchor = false,
	}) => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		let strippedWireAnchor = false;
		let payloadCalls = 0;
		const onPayload =
			wireWithoutAnchor || bodyAnchor
				? (payload: unknown): void => {
						const body = payload as Record<string, unknown>;
						payloadCalls += 1;
						if (bodyAnchor && payloadCalls === 2) body.previous_response_id = "resp_1";
						if (wireWithoutAnchor) {
							body.toJSON = function (this: Record<string, unknown>): Record<string, unknown> {
								const { previous_response_id: anchor, toJSON: _toJSON, ...wireBody } = this;
								if (typeof anchor === "string" && anchor.length > 0) strippedWireAnchor = true;
								return wireBody;
							};
						}
					}
				: undefined;
		const sentRequests: Array<Record<string, unknown>> = [];
		const sockets: MockWebSocket[] = [];
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class PreviousResponseMissingWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				sockets.push(this);
				this.scheduleOpen();
			}

			send(data: string): void {
				const request = JSON.parse(data) as Record<string, unknown>;
				sentRequests.push(request);
				const requestIndex = sentRequests.length;

				if (requestIndex === 1) {
					this.emitCodexResponse({
						messageId: "msg_1",
						responseId: "resp_1",
						text: "First answer",
						terminalType: "response.completed",
						includeCreated: true,
					});
					return;
				}

				if (requestIndex === 2) {
					expect(request.previous_response_id).toBe(wireWithoutAnchor ? undefined : "resp_1");
					this.sendJson({
						type: "error",
						code,
						message,
					});
					return;
				}

				if (requestIndex === 3) {
					expect(request.previous_response_id).toBeUndefined();
					this.emitCodexResponse({
						messageId: "msg_3",
						responseId: "resp_3",
						text: "Second answer",
						terminalType: "response.completed",
						includeCreated: true,
					});
					return;
				}

				throw new Error(`Unexpected websocket request index: ${requestIndex}`);
			}
		}

		global.WebSocket = PreviousResponseMissingWebSocket as unknown as typeof WebSocket;
		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "First question", timestamp: Date.now() }],
		};
		const firstResponse = await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId: "ws-expired-previous-response-session",
			providerSessionState,
			fallbackManaged,
			streamMaxRetries,
			onPayload,
		}).result();
		const secondContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				...firstContext.messages,
				firstResponse,
				{ role: "user", content: "Second question", timestamp: Date.now() + 1 },
			],
		};

		const secondResponse = await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId: "ws-expired-previous-response-session",
			providerSessionState,
			fallbackManaged,
			streamMaxRetries,
			onPayload,
		}).result();

		if (!recover) {
			expect(secondResponse.stopReason).toBe("error");
			expect(sentRequests).toHaveLength(2);
			expect(sentRequests[1]?.previous_response_id).toBe(wireWithoutAnchor ? undefined : "resp_1");
			if (wireWithoutAnchor) expect(strippedWireAnchor).toBe(true);
			expect(fetchMock).not.toHaveBeenCalled();
			return;
		}
		expect(secondResponse.stopReason).toBe("stop");
		expect(JSON.stringify(secondResponse.content)).toContain("Second answer");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(sentRequests).toHaveLength(3);
		expect(sentRequests[2]?.prompt_cache_key).toBe("ws-expired-previous-response-session");
		const retryInput = sentRequests[2]?.input;
		expect(Array.isArray(retryInput)).toBe(true);
		expect(JSON.stringify(retryInput)).toContain("First question");
		expect(JSON.stringify(retryInput)).toContain("Second question");
		expect(JSON.stringify(retryInput)).toContain("First answer");
		expect(sentRequests.map(request => request.model)).toEqual([model.id, model.id, model.id]);
		expect(sockets).toHaveLength(code === "websocket_connection_limit_reached" ? 2 : 1);
		if (code === "websocket_connection_limit_reached") expect(sockets[0]?.readyState).toBe(MockWebSocket.CLOSED);

		const stats = getOpenAICodexWebSocketDebugStats(model, {
			sessionId: "ws-expired-previous-response-session",
			providerSessionState,
		});
		expect(stats).toEqual({
			fullContextRequests: 2,
			deltaRequests: 1,
			lastInputItems: (retryInput as unknown[]).length,
			lastDeltaInputItems: undefined,
			lastPreviousResponseId: undefined,
		});
	});

	it("retries websocket continuations when codex-lb masks stale previous_response_id", async () => {
		const tempDir = TempDir.createSync("@pi-codex-lb-stale-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		const sentRequests: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class MaskedPreviousResponseMissingWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(data: string): void {
				const request = JSON.parse(data) as Record<string, unknown>;
				sentRequests.push(request);
				const requestIndex = sentRequests.length;

				if (requestIndex === 1) {
					this.emitCodexResponse({
						messageId: "msg_1",
						responseId: "resp_1",
						text: "First answer",
						terminalType: "response.completed",
						includeCreated: true,
					});
					return;
				}

				if (requestIndex === 2) {
					expect(request.previous_response_id).toBe("resp_1");
					this.sendJson({
						type: "response.failed",
						response: {
							id: "resp_masked_failure",
							status: "failed",
							error: {
								type: "server_error",
								code: "codex_previous_response_stale",
								message: "Upstream previous response anchor expired; retry without previous_response_id.",
							},
						},
					});
					return;
				}

				if (requestIndex === 3) {
					expect(request.previous_response_id).toBeUndefined();
					this.emitCodexResponse({
						messageId: "msg_3",
						responseId: "resp_3",
						text: "Second answer",
						terminalType: "response.completed",
						includeCreated: true,
					});
					return;
				}

				throw new Error(`Unexpected websocket request index: ${requestIndex}`);
			}
		}

		global.WebSocket = MaskedPreviousResponseMissingWebSocket as unknown as typeof WebSocket;
		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "First question", timestamp: Date.now() }],
		};
		const firstResponse = await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId: "ws-masked-expired-previous-response-session",
			providerSessionState,
		}).result();
		const secondContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				...firstContext.messages,
				firstResponse,
				{ role: "user", content: "Second question", timestamp: Date.now() + 1 },
			],
		};

		const secondResponse = await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId: "ws-masked-expired-previous-response-session",
			providerSessionState,
		}).result();

		expect(secondResponse.stopReason).toBe("stop");
		expect(JSON.stringify(secondResponse.content)).toContain("Second answer");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(sentRequests).toHaveLength(3);
		const retryInput = sentRequests[2]?.input;
		expect(Array.isArray(retryInput)).toBe(true);
		expect(JSON.stringify(retryInput)).toContain("First question");
		expect(JSON.stringify(retryInput)).toContain("Second question");
	});

	it("uses low Codex text verbosity by default while preserving explicit overrides", async () => {
		const tempDir = TempDir.createSync("@pi-codex-verbosity-");
		setAgentDir(tempDir.path());
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		const capturedBodies: Array<Record<string, unknown>> = [];
		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_verbosity", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_verbosity", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
			capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		global.fetch = fetchMock as unknown as typeof fetch;
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		await streamOpenAICodexResponses(model, context, { apiKey: token }).result();
		await streamOpenAICodexResponses(model, context, { apiKey: token, textVerbosity: "high" }).result();

		expect((capturedBodies[0]?.text as { verbosity?: string } | undefined)?.verbosity).toBe("low");
		expect((capturedBodies[1]?.text as { verbosity?: string } | undefined)?.verbosity).toBe("high");
	});

	it("uses websocket v2 beta header when v2 mode is enabled", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		Bun.env.SKC_CODEX_WEBSOCKET_V2 = "1";

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class WebSocketV2HeaderProbe extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				expect(options?.headers?.["OpenAI-Beta"] ?? options?.headers?.["openai-beta"]).toBe(
					"responses_websockets=2026-02-06",
				);
				this.scheduleOpen();
			}

			send(): void {
				this.emitCodexResponse({ messageId: "msg_v2", responseId: "resp_v2", text: "Hello v2" });
			}
		}

		global.WebSocket = WebSocketV2HeaderProbe as unknown as typeof WebSocket;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-v2-session",
			providerSessionState,
		}).result();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("falls back to SSE when a prewarmed websocket never produces a first event", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_FIRST_EVENT_TIMEOUT_MS = "10";
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET = "0";

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_sse_first_event", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello fallback" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_sse_first_event", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello fallback" }] } })}`,
			`data: ${JSON.stringify({ type: "response.done", response: { id: "resp_sse_first_event", status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(async () => {
			return new Response(sse, { headers: { "content-type": "text/event-stream" } });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		let sendCount = 0;
		class IdleWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(): void {
				sendCount += 1;
			}
		}

		global.WebSocket = IdleWebSocket as unknown as typeof WebSocket;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		await prewarmOpenAICodexResponses(model, {
			apiKey: token,
			sessionId: "ws-idle-timeout-session",
			providerSessionState,
		});
		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-idle-timeout-session",
			providerSessionState,
		}).result();
		expect(sendCount).toBeGreaterThanOrEqual(1);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const transportDetails = getOpenAICodexTransportDetails(model, {
			sessionId: "ws-idle-timeout-session",
			providerSessionState,
		});
		expect(transportDetails.lastTransport).toBe("sse");
		expect(transportDetails.websocketDisabled).toBe(true);
		expect(transportDetails.fallbackCount).toBe(1);
	});

	it("falls back to SSE when websocket status events do not make semantic progress", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		const sse = createCompletedCodexSse("Hello fallback");
		const fetchMock = vi.fn(async () => {
			return new Response(sse, { headers: { "content-type": "text/event-stream" } });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		let sendCount = 0;
		let interval: NodeJS.Timeout | undefined;
		class NoProgressWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(): void {
				sendCount += 1;
				this.sendJson({
					type: "response.output_item.added",
					item: {
						type: "function_call",
						id: "fc_ws_stalled",
						call_id: "call_ws_stalled",
						name: "todo_write",
						arguments: "",
					},
				});
				interval = setInterval(() => {
					this.sendJson({
						type: "response.in_progress",
						response: { id: "resp_ws_stalled", status: "in_progress" },
					});
				}, 2);
			}

			close(): void {
				if (interval) clearInterval(interval);
				super.close();
			}
		}
		global.WebSocket = NoProgressWebSocket as unknown as typeof WebSocket;

		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey: token,
			sessionId: "ws-no-progress-session",
			providerSessionState,
			streamIdleTimeoutMs: 20,
		}).result();

		expect(sendCount).toBe(1);
		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage).toBeUndefined();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const transportDetails = getOpenAICodexTransportDetails(model, {
			sessionId: "ws-no-progress-session",
			providerSessionState,
		});
		expect(transportDetails.lastTransport).toBe("sse");
		expect(transportDetails.websocketDisabled).toBe(true);
	});

	it("retries websocket stream closes before surfacing transport errors", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET = "1";
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS = "1";

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called when websocket retry succeeds");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		let constructorCount = 0;
		const requestTypes: string[] = [];

		class FlakyCloseWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructorCount += 1;
				this.scheduleOpen();
			}

			send(data: string): void {
				const request = JSON.parse(data) as { type?: string };
				requestTypes.push(typeof request.type === "string" ? request.type : "");
				if (requestTypes.length === 1) {
					this.readyState = MockWebSocket.CLOSED;
					this.emit("close", { code: 1012 } as unknown as Event);
					return;
				}
				this.emitCodexResponse({
					messageId: "msg_retry_close",
					responseId: "resp_retry_close",
					text: "Hello retry close",
				});
			}
		}

		global.WebSocket = FlakyCloseWebSocket as unknown as typeof WebSocket;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-retry-close-session",
			providerSessionState,
		}).result();

		expect(result.role).toBe("assistant");
		expect(constructorCount).toBe(2);
		expect(requestTypes).toEqual(["response.create", "response.create"]);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("falls back to SSE when websocket becomes unavailable before stream start", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET = "0";
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS = "1";

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		const sse = `${[
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello fallback" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_ws_unavailable", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello fallback" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;

		const fetchMock = vi.fn(async (input: string | URL) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://chatgpt.com/backend-api/codex/responses") {
				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class UnavailableBeforeStreamWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				setTimeout(() => {
					this.readyState = MockWebSocket.OPEN;
					this.emit("open", new Event("open"));
					this.readyState = MockWebSocket.CLOSED;
					this.emit("close", { code: 1006 } as unknown as Event);
				}, 0);
			}
		}

		global.WebSocket = UnavailableBeforeStreamWebSocket as unknown as typeof WebSocket;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();
		const result = await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "ws-unavailable-session",
			providerSessionState,
		}).result();

		expect(result.role).toBe("assistant");
		expect(result.stopReason).not.toBe("error");
		expect(result.errorMessage).toBeUndefined();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const transportDetails = getOpenAICodexTransportDetails(model, {
			sessionId: "ws-unavailable-session",
			providerSessionState,
		});
		expect(transportDetails.lastTransport).toBe("sse");
		expect(transportDetails.websocketDisabled).toBe(true);
		expect(transportDetails.fallbackCount).toBe(1);
	});

	it("resets websocket append state after an aborted request closes the connection", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const sentTypesByConnection: string[][] = [];
		let constructorCount = 0;
		let abortSecondRequest: (() => void) | undefined;

		class AbortResetWebSocket extends MockWebSocket {
			#connectionIndex: number;

			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.#connectionIndex = constructorCount;
				constructorCount += 1;
				sentTypesByConnection[this.#connectionIndex] = [];
				this.scheduleOpen();
			}

			send(data: string): void {
				const request = JSON.parse(data) as { type?: string };
				const requestType = typeof request.type === "string" ? request.type : "";
				sentTypesByConnection[this.#connectionIndex]?.push(requestType);
				const requestIndex = sentTypesByConnection[this.#connectionIndex]?.length ?? 0;

				if (this.#connectionIndex === 0 && requestIndex === 1) {
					this.emitCodexResponse({ messageId: "msg_1", responseId: "resp_1", text: "Hello one" });
					return;
				}
				if (this.#connectionIndex === 0 && requestIndex === 2) {
					this.sendJson({
						type: "response.output_item.added",
						item: { type: "message", id: "msg_2", role: "assistant", status: "in_progress", content: [] },
					});
					this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
					this.sendJson({ type: "response.output_text.delta", delta: "Still streaming" });
					setTimeout(() => {
						abortSecondRequest?.();
					}, 0);
					return;
				}
				if (this.#connectionIndex === 1 && requestIndex === 1) {
					expect(requestType).toBe("response.create");
					this.emitCodexResponse({ messageId: "msg_3", responseId: "resp_3", text: "Hello three" });
					return;
				}
				throw new Error(`Unexpected websocket send sequence: ${this.#connectionIndex}:${requestIndex}`);
			}
		}

		global.WebSocket = AbortResetWebSocket as unknown as typeof WebSocket;
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const secondContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				{ role: "user", content: "Say hello", timestamp: Date.now() },
				{ role: "user", content: "Keep going", timestamp: Date.now() + 1 },
			],
		};
		const thirdContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				{ role: "user", content: "Say hello", timestamp: Date.now() },
				{ role: "user", content: "Keep going", timestamp: Date.now() + 1 },
				{ role: "user", content: "Finish", timestamp: Date.now() + 2 },
			],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();

		const firstResult = await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId: "ws-abort-reset-session",
			providerSessionState,
		}).result();
		expect(firstResult.role).toBe("assistant");

		const secondAbortController = new AbortController();
		abortSecondRequest = () => {
			secondAbortController.abort();
		};
		const secondResult = await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId: "ws-abort-reset-session",
			signal: secondAbortController.signal,
			providerSessionState,
		}).result();
		expect(secondResult.stopReason).toBe("aborted");

		const thirdResult = await streamOpenAICodexResponses(model, thirdContext, {
			apiKey: token,
			sessionId: "ws-abort-reset-session",
			providerSessionState,
		}).result();
		expect(thirdResult.role).toBe("assistant");
		expect(constructorCount).toBe(2);
		expect(sentTypesByConnection[0]).toEqual(["response.create", "response.create"]);
		expect(sentTypesByConnection[1]).toEqual(["response.create"]);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("resets websocket append state after websocket error events", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const sentTypes: string[] = [];
		let constructorCount = 0;

		class ErrorResetWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructorCount += 1;
				this.scheduleOpen();
			}

			send(data: string): void {
				const request = JSON.parse(data) as { type?: string };
				const requestType = typeof request.type === "string" ? request.type : "";
				sentTypes.push(requestType);
				const requestIndex = sentTypes.length;

				if (requestIndex === 1) {
					this.emitCodexResponse({ messageId: "msg_1", responseId: "resp_1", text: "Hello one" });
					return;
				}
				if (requestIndex === 2) {
					this.sendJson({
						type: "error",
						code: "invalid_request_error",
						message: "simulated request error",
					});
					return;
				}
				if (requestIndex === 3) {
					expect(requestType).toBe("response.create");
					this.emitCodexResponse({ messageId: "msg_3", responseId: "resp_3", text: "Hello three" });
					return;
				}
				throw new Error(`Unexpected websocket request index: ${requestIndex}`);
			}
		}

		global.WebSocket = ErrorResetWebSocket as unknown as typeof WebSocket;
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const secondContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				{ role: "user", content: "Say hello", timestamp: Date.now() },
				{ role: "user", content: "Keep going", timestamp: Date.now() + 1 },
			],
		};
		const thirdContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				{ role: "user", content: "Say hello", timestamp: Date.now() },
				{ role: "user", content: "Keep going", timestamp: Date.now() + 1 },
				{ role: "user", content: "Finish", timestamp: Date.now() + 2 },
			],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();

		const firstResult = await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId: "ws-error-reset-session",
			providerSessionState,
		}).result();
		expect(firstResult.role).toBe("assistant");

		const secondResult = await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId: "ws-error-reset-session",
			providerSessionState,
		}).result();
		expect(secondResult.stopReason).toBe("error");
		expect(secondResult.errorMessage).toContain("simulated request error");

		const thirdResult = await streamOpenAICodexResponses(model, thirdContext, {
			apiKey: token,
			sessionId: "ws-error-reset-session",
			providerSessionState,
		}).result();
		expect(thirdResult.role).toBe("assistant");
		expect(constructorCount).toBe(1);
		expect(sentTypes).toEqual(["response.create", "response.create", "response.create"]);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("falls back to SSE when websocket receives malformed JSON before completion", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET = "0";
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS = "1";

		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_sse", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Recovered over SSE" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_sse", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Recovered over SSE" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		class MalformedMessageWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(): void {
				this.sendMessage("{");
			}
		}

		global.WebSocket = MalformedMessageWebSocket as unknown as typeof WebSocket;
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const result = await streamOpenAICodexResponses(
			model,
			{
				systemPrompt: ["You are a helpful assistant."],
				messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
			},
			{
				apiKey: token,
				sessionId: "ws-malformed-json-session",
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(result.content.find(c => c.type === "text")?.text).toBe("Recovered over SSE");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("replays over SSE when websocket closes after buffered output without a terminal event", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_BUDGET = "0";
		Bun.env.SKC_OPENAI_CODE_WEBSOCKET_RETRY_DELAY_MS = "1";

		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_sse_replay", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Replay succeeded" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_sse_replay", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Replay succeeded" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		class BufferedCloseWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(): void {
				this.sendJson({
					type: "response.output_item.added",
					item: {
						type: "message",
						id: "msg_ws_partial",
						role: "assistant",
						status: "in_progress",
						content: [],
					},
				});
				this.sendJson({ type: "response.content_part.added", part: { type: "output_text", text: "" } });
				this.sendJson({ type: "response.output_text.delta", delta: "Partial output" });
				this.readyState = MockWebSocket.CLOSED;
				this.emit("close", { code: 1006 } as unknown as Event);
			}
		}

		global.WebSocket = BufferedCloseWebSocket as unknown as typeof WebSocket;
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const result = await streamOpenAICodexResponses(
			model,
			{
				systemPrompt: ["You are a helpful assistant."],
				messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
			},
			{
				apiKey: token,
				sessionId: "ws-buffered-close-session",
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();

		expect(result.stopReason).toBe("stop");
		expect(result.content.find(c => c.type === "text")?.text).toBe("Replay succeeded");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("resets append state and stale turn headers when websocket requests diverge", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const sseTurnStates: Array<string | null> = [];
		const sseModelsEtags: Array<string | null> = [];
		const sse = `${[
			`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: "msg_sse", role: "assistant", status: "in_progress", content: [] } })}`,
			`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello SSE" })}`,
			`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: "msg_sse", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello SSE" }] } })}`,
			`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
		].join("\n\n")}\n\n`;
		const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
			const headers = init?.headers instanceof Headers ? init.headers : new Headers(init?.headers);
			sseTurnStates.push(headers.get("x-codex-turn-state"));
			sseModelsEtags.push(headers.get("x-models-etag"));
			return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const requestTypes: string[] = [];
		class DivergedAppendWebSocket extends MockWebSocket {
			handshakeHeaders = {
				"x-codex-turn-state": "ws-turn-state-1",
				"x-models-etag": "ws-models-etag-1",
			};
			#sendCount = 0;

			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(data: string): void {
				this.#sendCount += 1;
				const request = JSON.parse(data) as { type?: string };
				requestTypes.push(typeof request.type === "string" ? request.type : "");
				const idSuffix = String(this.#sendCount);
				this.emitCodexResponse({
					messageId: `msg_${idSuffix}`,
					responseId: `resp_${idSuffix}`,
					text: `Hello WS ${idSuffix}`,
				});
			}
		}

		global.WebSocket = DivergedAppendWebSocket as unknown as typeof WebSocket;

		const websocketModel: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};
		const sseModel: Model<"openai-codex-responses"> = {
			...websocketModel,
			preferWebsockets: false,
		};
		const firstContext: Context = {
			systemPrompt: ["Prompt A"],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const secondContext: Context = {
			systemPrompt: ["Prompt B"],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};
		const providerSessionState = new Map<string, ProviderSessionState>();

		await streamOpenAICodexResponses(websocketModel, firstContext, {
			apiKey: token,
			sessionId: "ws-diverged-session",
			providerSessionState,
		}).result();
		await streamOpenAICodexResponses(websocketModel, secondContext, {
			apiKey: token,
			sessionId: "ws-diverged-session",
			providerSessionState,
		}).result();
		await streamOpenAICodexResponses(sseModel, secondContext, {
			apiKey: token,
			sessionId: "ws-diverged-session",
			providerSessionState,
		}).result();

		expect(requestTypes).toEqual(["response.create", "response.create"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(sseTurnStates[0]).toBeNull();
		expect(sseModelsEtags[0]).toBeNull();
	});

	it("disables websocket after a fatal prewarm handshake failure", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		const sse = createCompletedCodexSse("Hello SSE");
		const fetchMock = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		let constructorCount = 0;
		class RejectingWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructorCount += 1;
				queueMicrotask(() => {
					this.readyState = MockWebSocket.CLOSED;
					this.emit("close", { code: 1008 } as unknown as Event);
				});
			}
		}
		global.WebSocket = RejectingWebSocket as unknown as typeof WebSocket;

		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = {
			apiKey: token,
			sessionId: "ws-fatal-prewarm",
			providerSessionState,
		};

		await expect(prewarmOpenAICodexResponses(model, options)).rejects.toThrow(
			"Codex websocket transport error: websocket closed before open (1008)",
		);
		const afterPrewarm = getOpenAICodexTransportDetails(model, options);
		expect(afterPrewarm.websocketDisabled).toBe(true);
		expect(afterPrewarm.fallbackCount).toBe(1);

		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), options).result();
		expect(result.stopReason).toBe("stop");
		expect(constructorCount).toBe(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("reuses the fatal prewarm verdict when the account-scoped key changes", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const sse = createCompletedCodexSse("Hello SSE");
		const fetchMock = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		let constructorCount = 0;
		class RejectingWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructorCount += 1;
				queueMicrotask(() => {
					this.readyState = MockWebSocket.CLOSED;
					this.emit("close", { code: 1008 } as unknown as Event);
				});
			}
		}
		global.WebSocket = RejectingWebSocket as unknown as typeof WebSocket;

		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		await expect(
			prewarmOpenAICodexResponses(model, {
				apiKey: createCodexTestToken("acc_prewarm"),
				sessionId: "ws-account-key-change",
				providerSessionState,
			}),
		).rejects.toThrow("Codex websocket transport error: websocket closed before open (1008)");

		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey: createCodexTestToken("acc_request"),
			sessionId: "ws-account-key-change",
			providerSessionState,
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(constructorCount).toBe(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("keeps websocket enabled after a non-fatal prewarm failure", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());
		const token = createCodexTestToken();
		const sse = createCompletedCodexSse("Hello SSE");
		const fetchMock = vi.fn(
			async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		global.fetch = fetchMock as unknown as typeof fetch;

		const abortController = new AbortController();
		let constructorCount = 0;
		class TransientFailureWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructorCount += 1;
			}
		}
		global.WebSocket = TransientFailureWebSocket as unknown as typeof WebSocket;
		queueMicrotask(() => abortController.abort());

		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = {
			apiKey: token,
			sessionId: "ws-transient-prewarm",
			signal: abortController.signal,
			providerSessionState,
		};

		await expect(prewarmOpenAICodexResponses(model, options)).rejects.toThrow(
			"Codex websocket transport error: request was aborted",
		);
		const afterPrewarm = getOpenAICodexTransportDetails(model, options);
		expect(afterPrewarm.websocketDisabled).toBe(false);
		expect(afterPrewarm.fallbackCount).toBe(0);
		expect(constructorCount).toBe(1);
	});

	it("ignores a fatal failure from a superseded prewarm connection", async () => {
		const firstSocketCreated = Promise.withResolvers<void>();
		const sockets: MockWebSocket[] = [];
		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		class SupersededPrewarmWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				sockets.push(this);
				if (sockets.length === 1) {
					firstSocketCreated.resolve();
				} else {
					this.scheduleOpen();
				}
			}

			close(): void {
				this.readyState = MockWebSocket.CLOSED;
				this.emit("close", { code: 1008 } as unknown as Event);
			}

			send(): void {
				this.emitCodexResponse({ messageId: "msg_successor", responseId: "resp_successor", text: "successor" });
			}
		}

		global.WebSocket = SupersededPrewarmWebSocket as unknown as typeof WebSocket;
		const model = createCodexTestModel("https://chatgpt.com/backend-api");
		const providerSessionState = new Map<string, ProviderSessionState>();
		const options = {
			apiKey: createCodexTestToken(),
			sessionId: "ws-superseded-prewarm",
			providerSessionState,
		};
		const prewarmPromise = prewarmOpenAICodexResponses(model, options);
		const prewarmFailure = prewarmPromise.catch(error => error);
		await firstSocketCreated.promise;

		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), options).result();
		const prewarmError = await prewarmFailure;
		expect(prewarmError instanceof Error ? prewarmError.message : String(prewarmError)).toContain(
			"websocket closed before open (1008)",
		);

		expect(result.stopReason).toBe("stop");
		expect(sockets).toHaveLength(2);
		expect(sockets[1]?.readyState).toBe(MockWebSocket.OPEN);
		expect(getOpenAICodexTransportDetails(model, options).websocketDisabled).toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("reuses a prewarmed websocket connection across turns", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const fetchMock = vi.fn(async () => {
			throw new Error("SSE fallback should not be called");
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		let constructorCount = 0;
		let sendCount = 0;
		class ReusableWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				constructorCount += 1;
				this.scheduleOpen();
			}

			send(data: string): void {
				sendCount += 1;
				const request = JSON.parse(data) as Record<string, unknown>;
				expect(typeof request.type).toBe("string");
				this.emitCodexResponse({
					messageId: `msg_${sendCount}`,
					responseId: `resp_${sendCount}`,
					text: `Hello ${sendCount}`,
				});
			}
		}

		global.WebSocket = ReusableWebSocket as unknown as typeof WebSocket;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			preferWebsockets: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 128000,
		};

		const providerSessionState = new Map<string, ProviderSessionState>();
		await prewarmOpenAICodexResponses(model, { apiKey: token, sessionId: "ws-reuse-session", providerSessionState });

		const firstContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "First", timestamp: Date.now() }],
		};
		const secondContext: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				{ role: "user", content: "First", timestamp: Date.now() },
				{ role: "user", content: "Second", timestamp: Date.now() },
			],
		};

		await streamOpenAICodexResponses(model, firstContext, {
			apiKey: token,
			sessionId: "ws-reuse-session",
			providerSessionState,
		}).result();
		await streamOpenAICodexResponses(model, secondContext, {
			apiKey: token,
			sessionId: "ws-reuse-session",
			providerSessionState,
		}).result();

		expect(constructorCount).toBe(1);
		expect(sendCount).toBe(2);
		expect(fetchMock).not.toHaveBeenCalled();
		const transportDetails = getOpenAICodexTransportDetails(model, {
			sessionId: "ws-reuse-session",
			providerSessionState,
		});
		expect(transportDetails.lastTransport).toBe("websocket");
		expect(transportDetails.websocketConnected).toBe(true);
		expect(transportDetails.prewarmed).toBe(true);
		expect(transportDetails.canAppend).toBe(true);
	});

	it("replays x-codex-turn-state on subsequent SSE requests", async () => {
		const tempDir = TempDir.createSync("@pi-codex-stream-");
		setAgentDir(tempDir.path());

		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
			"utf8",
		).toBase64();
		const token = `aaa.${payload}.bbb`;

		const requestTurnStates: Array<string | null> = [];
		let callCount = 0;
		const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
			const headers = init?.headers instanceof Headers ? init.headers : new Headers(init?.headers);
			requestTurnStates.push(headers.get("x-codex-turn-state"));
			const sse = `${[
				`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "message", id: `msg_${callCount}`, role: "assistant", status: "in_progress", content: [] } })}`,
				`data: ${JSON.stringify({ type: "response.content_part.added", part: { type: "output_text", text: "" } })}`,
				`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}`,
				`data: ${JSON.stringify({ type: "response.output_item.done", item: { type: "message", id: `msg_${callCount}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] } })}`,
				`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } })}`,
			].join("\n\n")}\n\n`;
			const responseHeaders = new Headers({ "content-type": "text/event-stream" });
			if (callCount === 0) {
				responseHeaders.set("x-codex-turn-state", "turn-state-1");
			}
			callCount += 1;
			return new Response(sse, { status: 200, headers: responseHeaders });
		});
		global.fetch = fetchMock as unknown as typeof fetch;

		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};

		const context: Context = {
			systemPrompt: ["You are a helpful assistant."],
			messages: [{ role: "user", content: "Say hello", timestamp: Date.now() }],
		};

		const providerSessionState = new Map<string, ProviderSessionState>();
		await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "turn-state-session",
			providerSessionState,
		}).result();
		await streamOpenAICodexResponses(model, context, {
			apiKey: token,
			sessionId: "turn-state-session",
			providerSessionState,
		}).result();

		expect(requestTurnStates[0]).toBeNull();
		expect(requestTurnStates[1]).toBe("turn-state-1");
	});
});

describe("openai-codex semantic clocks (fake timers)", () => {
	const clockEnvNames = [
		"SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS",
		"SKC_STREAM_IDLE_TIMEOUT_MS",
		"SKC_OPENAI_STREAM_IDLE_TIMEOUT_MS",
		"SKC_STREAM_FIRST_EVENT_TIMEOUT_MS",
	] as const;
	const savedClockEnv = new Map<string, string | undefined>();

	beforeEach(() => {
		for (const name of clockEnvNames) {
			savedClockEnv.set(name, Bun.env[name]);
			delete Bun.env[name];
		}
		setAgentDir(TempDir.createSync("@pi-codex-clock-").path());
	});

	afterEach(() => {
		vi.useRealTimers();
		for (const name of clockEnvNames) restoreEnv(name, savedClockEnv.get(name));
	});

	const created = { type: "response.created", response: { id: "resp_clock" } };
	const inProgress = { type: "response.in_progress", response: { id: "resp_clock", status: "in_progress" } };
	const textStart = [
		{
			type: "response.output_item.added",
			item: { type: "message", id: "msg_clock", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
	];
	const textDelta = (delta: string) => ({ type: "response.output_text.delta", delta });
	const textDone = (text: string) => [
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_clock",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text }],
			},
		},
		{ type: "response.completed", response: { id: "resp_clock", status: "completed", usage: DEFAULT_USAGE } },
	];

	interface TimedFrame {
		atMs: number;
		events: Array<Record<string, unknown>>;
		close?: boolean;
	}

	/** SSE body driven entirely by (fake) timers; heartbeats are non-semantic status frames. */
	function createTimedCodexSse(
		signal: AbortSignal | undefined,
		frames: TimedFrame[],
		heartbeatEveryMs?: number,
	): Response {
		const encoder = new TextEncoder();
		const timers: NodeJS.Timeout[] = [];
		let heartbeat: NodeJS.Timeout | undefined;
		const stop = () => {
			for (const timer of timers) clearTimeout(timer);
			if (heartbeat) clearInterval(heartbeat);
		};
		const encode = (event: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const frame of frames) {
					timers.push(
						setTimeout(() => {
							for (const event of frame.events) controller.enqueue(encode(event));
							if (frame.close) {
								stop();
								controller.close();
							}
						}, frame.atMs),
					);
				}
				if (heartbeatEveryMs !== undefined) {
					heartbeat = setInterval(() => controller.enqueue(encode(inProgress)), heartbeatEveryMs);
				}
				signal?.addEventListener(
					"abort",
					() => {
						stop();
						const reason = signal.reason;
						controller.error(reason instanceof Error ? reason : new Error("request aborted"));
					},
					{ once: true },
				);
			},
			cancel: stop,
		});
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	}

	function installTimedFetch(frames: TimedFrame[], heartbeatEveryMs?: number): { calls: () => number } {
		let calls = 0;
		global.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			calls += 1;
			return Promise.resolve(createTimedCodexSse(getRequestSignal(input, init), frames, heartbeatEveryMs));
		}) as typeof fetch;
		return { calls: () => calls };
	}

	async function flush(ticks = 200): Promise<void> {
		for (let i = 0; i < ticks; i++) await Promise.resolve();
	}

	function trackSettled(result: Promise<unknown>): () => boolean {
		let settled = false;
		void result.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		return () => settled;
	}

	const sseModel = () => ({ ...createCodexTestModel("https://chatgpt.com/backend-api"), preferWebsockets: false });
	const entrypoints = [
		{
			name: "direct",
			open: (options: { apiKey: string; signal?: AbortSignal }) =>
				streamOpenAICodexResponses(sseModel(), createCodexTestContext(), options),
		},
		{
			name: "lazy",
			open: (options: { apiKey: string; signal?: AbortSignal }) =>
				streamModel(sseModel(), createCodexTestContext(), options),
		},
	] as const;

	for (const entry of entrypoints) {
		it(`${entry.name}: metadata at 1s then content at 150s survives the old 120s window`, async () => {
			vi.useFakeTimers();
			const fetchState = installTimedFetch([
				{ atMs: 1_000, events: [created] },
				{ atMs: 150_000, events: [...textStart, textDelta("late hello"), ...textDone("late hello")], close: true },
			]);
			const response = entry.open({ apiKey: createCodexTestToken() }).result();
			const settled = trackSettled(response);
			await flush();
			expect(fetchState.calls()).toBe(1);

			vi.advanceTimersByTime(120_000);
			await flush();
			expect(settled()).toBe(false);

			vi.advanceTimersByTime(30_000);
			await flush();
			const result = await response;
			expect(result.stopReason).toBe("stop");
			expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "late hello" }));
			expect(fetchState.calls()).toBe(1);
		});

		it(`${entry.name}: status heartbeats never extend the 300s semantic-first deadline`, async () => {
			vi.useFakeTimers();
			const fetchState = installTimedFetch([{ atMs: 1_000, events: [created] }], 10_000);
			const response = entry.open({ apiKey: createCodexTestToken() }).result();
			const settled = trackSettled(response);
			await flush();

			vi.advanceTimersByTime(299_999);
			await flush();
			expect(settled()).toBe(false);

			vi.advanceTimersByTime(1);
			await flush();
			expect(settled()).toBe(true);
			const result = await response;
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe("Provider stream timed out while waiting for the first event");
			expect(fetchState.calls()).toBe(1);
		});

		it(`${entry.name}: semantic idle is 300s after the last delta and keeps the committed partial`, async () => {
			vi.useFakeTimers();
			const fetchState = installTimedFetch(
				[
					{ atMs: 1_000, events: [created] },
					{ atMs: 2_000, events: [...textStart, textDelta("partial")] },
				],
				10_000,
			);
			const response = entry.open({ apiKey: createCodexTestToken() }).result();
			const settled = trackSettled(response);
			await flush();

			// Deliver the 2s delta before measuring idle; one jump would skip its processing.
			vi.advanceTimersByTime(2_000);
			await flush();
			expect(settled()).toBe(false);

			vi.advanceTimersByTime(299_999);
			await flush();
			expect(settled()).toBe(false);

			vi.advanceTimersByTime(1);
			await flush();
			expect(settled()).toBe(true);
			const result = await response;
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe("Provider stream stalled while waiting for the next event");
			expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "partial" }));
			expect(fetchState.calls()).toBe(1);
		});

		it(`${entry.name}: an idle stall inside an unfinished tool call is terminal and never replays the request`, async () => {
			// Upstream 06395b374 guards the same invariant: a stall is not semantic progress,
			// so an unfinished tool call must surface as an error instead of a resend.
			vi.useFakeTimers();
			const fetchState = installTimedFetch(
				[
					{ atMs: 1_000, events: [created] },
					{
						atMs: 2_000,
						events: [
							{
								type: "response.output_item.added",
								item: {
									type: "function_call",
									id: "fc_clock",
									call_id: "call_clock",
									name: "echo",
									arguments: "",
								},
							},
							{ type: "response.function_call_arguments.delta", delta: '{"text":"par' },
						],
					},
				],
				10_000,
			);
			const response = entry.open({ apiKey: createCodexTestToken() }).result();
			await flush();
			vi.advanceTimersByTime(2_000);
			await flush();
			vi.advanceTimersByTime(300_000);
			await flush();
			const result = await response;
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe("Provider stream stalled while waiting for the next event");
			expect(fetchState.calls()).toBe(1);
		});

		it(`${entry.name}: caller abort ends as aborted, not as a clock failure`, async () => {
			vi.useFakeTimers();
			const fetchState = installTimedFetch([{ atMs: 1_000, events: [created] }], 10_000);
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 50_000);
			const response = entry.open({ apiKey: createCodexTestToken(), signal: controller.signal }).result();
			await flush();

			vi.advanceTimersByTime(50_000);
			await flush();
			const result = await response;
			expect(result.stopReason).toBe("aborted");
			expect(result.errorMessage).toBe("Request was aborted");
			expect(fetchState.calls()).toBe(1);
		});
	}

	it("a shorter common first-event env still wins over the Codex 300s floor", async () => {
		vi.useFakeTimers();
		Bun.env.SKC_STREAM_FIRST_EVENT_TIMEOUT_MS = "45000";
		installTimedFetch([{ atMs: 1_000, events: [created] }], 10_000);
		const response = streamModel(sseModel(), createCodexTestContext(), { apiKey: createCodexTestToken() }).result();
		const settled = trackSettled(response);
		await flush();

		vi.advanceTimersByTime(44_999);
		await flush();
		expect(settled()).toBe(false);

		vi.advanceTimersByTime(1);
		await flush();
		const result = await response;
		expect(result.errorMessage).toBe("Provider stream timed out while waiting for the first event");
	});

	it("disabled common first-event env does not fall back to the idle timer", async () => {
		vi.useFakeTimers();
		Bun.env.SKC_STREAM_FIRST_EVENT_TIMEOUT_MS = "0";
		Bun.env.SKC_STREAM_IDLE_TIMEOUT_MS = "20000";
		const controller = new AbortController();
		installTimedFetch([{ atMs: 1_000, events: [created] }], 10_000);
		const response = streamOpenAICodexResponses(sseModel(), createCodexTestContext(), {
			apiKey: createCodexTestToken(),
			signal: controller.signal,
		}).result();
		const settled = trackSettled(response);
		await flush();

		vi.advanceTimersByTime(400_000);
		await flush();
		expect(settled()).toBe(false);

		controller.abort();
		await flush();
		expect((await response).stopReason).toBe("aborted");
	});

	it("websocket: raw metadata keeps the socket alive while content at 150s still completes", async () => {
		vi.useFakeTimers();
		const fetchMock = vi.fn(async () => new Response("unexpected SSE fallback", { status: 500 }));
		global.fetch = fetchMock as unknown as typeof fetch;
		let sends = 0;
		class LateContentWebSocket extends MockWebSocket {
			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				this.scheduleOpen();
			}

			send(): void {
				sends += 1;
				setTimeout(() => this.sendJson(created), 1_000);
				setTimeout(() => {
					for (const event of [...textStart, textDelta("ws late"), ...textDone("ws late")]) this.sendJson(event);
				}, 150_000);
			}
		}
		global.WebSocket = LateContentWebSocket as unknown as typeof WebSocket;
		const response = streamOpenAICodexResponses(
			createCodexTestModel("https://chatgpt.com/backend-api"),
			createCodexTestContext(),
			{
				apiKey: createCodexTestToken(),
				sessionId: "ws-clock-session",
				providerSessionState: new Map<string, ProviderSessionState>(),
			},
		).result();
		const settled = trackSettled(response);
		await flush();
		vi.advanceTimersByTime(1);
		await flush();
		expect(sends).toBe(1);

		vi.advanceTimersByTime(120_000);
		await flush();
		expect(settled()).toBe(false);

		vi.advanceTimersByTime(30_000);
		await flush();
		const result = await response;
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "ws late" }));
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
