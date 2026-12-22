import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@sayknow-cli/ai/providers/anthropic";
import { convertMessages as convertGoogleMessages } from "@sayknow-cli/ai/providers/google-shared";
import {
	convertMessages as convertOpenAICompletionsMessages,
	detectCompat,
} from "@sayknow-cli/ai/providers/openai-completions";
import {
	appendResponsesToolResultMessages,
	convertResponsesInputContent,
} from "@sayknow-cli/ai/providers/openai-responses-shared";
import {
	degradeInvalidImageDataToText,
	isValidBase64ImageData,
	MAX_DEGRADED_IMAGE_TEXT_CHARS,
} from "@sayknow-cli/ai/providers/vision-guard";
import type { AssistantMessage, Context, Model, ToolResultMessage } from "@sayknow-cli/ai/types";
import type { ResponseInput } from "openai/resources/responses/responses.js";

/**
 * A resident image externalized to a content-addressed blob is referenced by a
 * `blob:sha256:` sentinel. When the blob goes missing, session materialization
 * bakes a human-readable placeholder into the image content block's `data`
 * (`{type:"image", data:"[Session resident imageData blob missing: …]", mimeType}`).
 *
 * The Anthropic adapter previously forwarded `data` straight into `source.data`,
 * so a non-base64 payload triggered `400 invalid base64 data` on every request —
 * the session bricks, even for a plain text turn. `convertContentBlocks` must
 * accept only standard (RFC 4648) base64 image data and degrade anything else to
 * text, without disturbing valid images (order / MIME preserved).
 */

const model: Model<"anthropic-messages"> = {
	api: "anthropic-messages",
	id: "claude-3-5-sonnet-20241022",
	name: "Claude 3.5 Sonnet",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8192,
	contextWindow: 200000,
	reasoning: false,
};

const MISSING_IMAGE_PLACEHOLDER = `[Session resident imageData blob missing: sha256:${"0".repeat(64)}; original content unavailable]`;
const UNRESOLVED_BLOB_SENTINEL = `blob:sha256:${"a".repeat(64)}`;

function assistantCall(id: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "read", arguments: {} }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-3-5-sonnet-20241022",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

function toolResult(id: string, content: ToolResultMessage["content"]): ToolResultMessage {
	return { role: "toolResult", toolCallId: id, toolName: "read", content, isError: false, timestamp: Date.now() };
}

/** Run one tool_result through the production converter and return its content. */
function convertToolResultContent(content: ToolResultMessage["content"]): string | Array<Record<string, unknown>> {
	const id = "toolu_test";
	const params = convertAnthropicMessages([assistantCall(id), toolResult(id, content)], model, false);
	const last = params.at(-1);
	expect(last?.role).toBe("user");
	const blocks = last?.content as unknown as Array<Record<string, unknown>>;
	expect(Array.isArray(blocks)).toBe(true);
	const block = blocks.find(b => b.type === "tool_result");
	expect(block).toBeDefined();
	return block!.content as string | Array<Record<string, unknown>>;
}

function imageBlockOf(content: string | Array<Record<string, unknown>>): Record<string, unknown> | undefined {
	if (typeof content === "string") return undefined;
	return content.find(b => b.type === "image");
}

// Legitimate base64 that must be forwarded unchanged as an image.
const PADDED = Buffer.from("fake image bytes").toString("base64"); // e.g. "ZmFrZSBpbWFnZSBieXRlcw=="
const UNPADDED = PADDED.replace(/=+$/, ""); // same payload, no padding
const KEEP: Record<string, string> = {
	"canonical padded": PADDED,
	"unpadded equivalent": UNPADDED,
	"single-byte padded (YQ==)": "YQ==",
	"single-byte unpadded (YQ)": "YQ",
	"oversized valid": Buffer.from("x".repeat(9000)).toString("base64"),
};

// Payloads that are NOT standard base64 and must degrade to text.
const DEGRADE: Record<string, string> = {
	"missing-blob placeholder": MISSING_IMAGE_PLACEHOLDER,
	"unresolved blob sentinel": UNRESOLVED_BLOB_SENTINEL,
	"embedded whitespace": "ZmFrZSBp bWFnZSBieXRlcw==",
	"data URL": "data:image/png;base64,ZmFrZQ==",
	"URL-safe alphabet": "abc-_def",
	"length % 4 === 1 (one char)": "a",
	"length % 4 === 1 (five chars)": "abcde",
	"misplaced padding": "ab=c",
	"overlong padding": "YQ===",
	prose: "not base64 at all!!",
	"oversized invalid": `${"prose ".repeat(2000)}!!`,
};

describe("Anthropic image data must be standard base64 (invalid payloads degrade to text)", () => {
	for (const [name, data] of Object.entries(KEEP)) {
		it(`preserves a valid image payload: ${name}`, () => {
			const content = convertToolResultContent([{ type: "image", data, mimeType: "image/png" }]);
			const image = imageBlockOf(content);
			expect(image).toBeDefined();
			const source = image!.source as Record<string, unknown>;
			expect(source.type).toBe("base64");
			expect(source.media_type).toBe("image/png");
			expect(source.data).toBe(data);
		});
	}

	for (const [name, data] of Object.entries(DEGRADE)) {
		it(`degrades a non-base64 image payload to text: ${name}`, () => {
			const content = convertToolResultContent([
				{ type: "text", text: "context" },
				{ type: "image", data, mimeType: "image/webp" },
			]);
			const serialized = JSON.stringify(content);
			expect(imageBlockOf(content)).toBeUndefined();
			expect(serialized).not.toContain('"type":"image"');
			expect(serialized).not.toContain('"source"');
			expect(serialized).toContain("context");
			// Non-empty placeholder text is preserved so the model keeps the context.
			if (data.trim().length > 0) expect(serialized).toContain(data.slice(0, 12).replace(/"/g, ""));
		});
	}

	it("drops an empty image payload without emitting an image block", () => {
		const content = convertToolResultContent([
			{ type: "text", text: "only text" },
			{ type: "image", data: "", mimeType: "image/png" },
		]);
		expect(imageBlockOf(content)).toBeUndefined();
		expect(JSON.stringify(content)).toContain("only text");
	});

	it("preserves block order and MIME for a valid image alongside text", () => {
		const data = PADDED;
		const content = convertToolResultContent([
			{ type: "text", text: "before" },
			{ type: "image", data, mimeType: "image/gif" },
		]);
		expect(Array.isArray(content)).toBe(true);
		const blocks = content as Array<Record<string, unknown>>;
		const textIdx = blocks.findIndex(b => b.type === "text" && String(b.text).includes("before"));
		const imageIdx = blocks.findIndex(b => b.type === "image");
		expect(textIdx).toBeGreaterThanOrEqual(0);
		expect(imageIdx).toBeGreaterThan(textIdx); // text precedes image (existing behavior)
		expect((blocks[imageIdx].source as Record<string, unknown>).media_type).toBe("image/gif");
	});
});

describe("Cross-provider image data guard (OpenAI Responses/Codex, OpenAI Completions, Google)", () => {
	const responsesModel: Model<"openai-codex-responses"> = {
		api: "openai-codex-responses",
		id: "gpt-5.3-codex",
		name: "Codex",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8192,
		contextWindow: 200000,
		reasoning: true,
	};

	const completionsModel: Model<"openai-completions"> = {
		api: "openai-completions",
		id: "gpt-4o",
		name: "GPT-4o",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8192,
		contextWindow: 128000,
		reasoning: false,
	};

	const googleModel: Model<"google-generative-ai"> = {
		api: "google-generative-ai",
		id: "gemini-2.5-pro",
		name: "Gemini 2.5 Pro",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com",
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8192,
		contextWindow: 1000000,
		reasoning: true,
	};

	it("validates base64 image payloads via shared isValidBase64ImageData and caps oversized degraded text", () => {
		for (const data of Object.values(KEEP)) {
			expect(isValidBase64ImageData(data)).toBe(true);
		}
		for (const data of Object.values(DEGRADE)) {
			expect(isValidBase64ImageData(data)).toBe(false);
		}
		expect(isValidBase64ImageData("")).toBe(false);
		expect(degradeInvalidImageDataToText(MISSING_IMAGE_PLACEHOLDER)).toBe(MISSING_IMAGE_PLACEHOLDER);
		const huge = `${"A".repeat(10_000)}\n${"B".repeat(10_000)}`;
		const degraded = degradeInvalidImageDataToText(huge);
		expect(degraded.length).toBeLessThan(MAX_DEGRADED_IMAGE_TEXT_CHARS + 64);
		expect(degraded).toContain("[truncated ");
	});

	it("OpenAI Responses / Codex degrades missing-blob and sentinel images in user messages and tool results", () => {
		const userParts = convertResponsesInputContent(
			[
				{ type: "text", text: "inspect screenshot" },
				{ type: "image", data: MISSING_IMAGE_PLACEHOLDER, mimeType: "image/png" },
				{ type: "image", data: UNRESOLVED_BLOB_SENTINEL, mimeType: "image/png" },
				{ type: "image", data: PADDED, mimeType: "image/png" },
			],
			true,
		);
		expect(userParts).toBeDefined();
		const imageParts = userParts!.filter(p => p.type === "input_image");
		const textParts = userParts!.filter(p => p.type === "input_text");
		expect(imageParts).toHaveLength(1);
		expect((imageParts[0] as { image_url: string }).image_url).toBe(`data:image/png;base64,${PADDED}`);
		expect(textParts.map(p => (p as { text: string }).text).join("\n")).toContain(
			"Session resident imageData blob missing",
		);
		expect(textParts.map(p => (p as { text: string }).text).join("\n")).toContain(UNRESOLVED_BLOB_SENTINEL);

		// Tool result containing ONLY a missing-blob image must not emit an input_image user turn
		const messages: ResponseInput = [];
		appendResponsesToolResultMessages(
			messages,
			toolResult("call_1", [{ type: "image", data: MISSING_IMAGE_PLACEHOLDER, mimeType: "image/png" }]),
			responsesModel,
			false,
			new Set(["call_1"]),
		);
		expect(messages).toHaveLength(1);
		expect(JSON.stringify(messages)).not.toContain("input_image");
		expect(JSON.stringify(messages)).toContain("Session resident imageData blob missing");
	});

	it("OpenAI Completions degrades missing-blob images in user messages and tool results", () => {
		const ctx: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "hello" },
						{ type: "image", data: MISSING_IMAGE_PLACEHOLDER, mimeType: "image/png" },
						{ type: "image", data: PADDED, mimeType: "image/webp" },
					],
					timestamp: Date.now(),
				},
				assistantCall("call_2"),
				toolResult("call_2", [{ type: "image", data: UNRESOLVED_BLOB_SENTINEL, mimeType: "image/png" }]),
			],
		};
		const converted = convertOpenAICompletionsMessages(completionsModel, ctx, detectCompat(completionsModel));
		const serialized = JSON.stringify(converted);
		expect(serialized).toContain(`data:image/webp;base64,${PADDED}`);
		expect(serialized).not.toContain(`base64,${MISSING_IMAGE_PLACEHOLDER}`);
		expect(serialized).not.toContain(`base64,${UNRESOLVED_BLOB_SENTINEL}`);
		expect(serialized).toContain("Session resident imageData blob missing");
		expect(serialized).toContain(UNRESOLVED_BLOB_SENTINEL);
	});

	it("Google / Gemini / Antigravity degrades missing-blob images in user messages and tool results", () => {
		const ctx: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "check this" },
						{ type: "image", data: MISSING_IMAGE_PLACEHOLDER, mimeType: "image/png" },
						{ type: "image", data: PADDED, mimeType: "image/png" },
					],
					timestamp: Date.now(),
				},
				assistantCall("call_3"),
				toolResult("call_3", [{ type: "image", data: UNRESOLVED_BLOB_SENTINEL, mimeType: "image/png" }]),
			],
		};
		const converted = convertGoogleMessages(googleModel, ctx);
		const serialized = JSON.stringify(converted);
		expect(serialized).toContain(`"data":"${PADDED}"`);
		expect(serialized).not.toContain(`"data":"${MISSING_IMAGE_PLACEHOLDER}"`);
		expect(serialized).not.toContain(`"data":"${UNRESOLVED_BLOB_SENTINEL}"`);
		expect(serialized).toContain("Session resident imageData blob missing");
		expect(serialized).toContain(UNRESOLVED_BLOB_SENTINEL);
	});
});
