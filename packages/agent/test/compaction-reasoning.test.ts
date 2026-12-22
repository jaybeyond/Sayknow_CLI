import { afterEach, describe, expect, it, vi } from "bun:test";
import { compact, generateSummary } from "@sayknow-cli/agent-core/compaction";
import * as ai from "@sayknow-cli/ai";
import { Effort, type Model } from "@sayknow-cli/ai";

const testModel: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8192,
};

function stubCompleteSimple() {
	return vi.spyOn(ai, "completeSimple").mockResolvedValue({
		role: "assistant",
		content: [{ type: "text", text: "## Goal\nSummary" }],
		api: testModel.api,
		provider: testModel.provider,
		model: testModel.id,
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
}

describe("compaction summary reasoning effort", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("defaults generateSummary reasoning to Effort.Low instead of Effort.High", async () => {
		const spy = stubCompleteSimple();
		await generateSummary([{ role: "user", content: "hello", timestamp: 1 }], testModel, 16384, "test-key");
		expect(spy).toHaveBeenCalledTimes(1);
		const [, , options] = spy.mock.calls[0]!;
		expect(options?.reasoning).toBe(Effort.Low);
	});

	it("forwards explicit reasoning override when provided", async () => {
		const spy = stubCompleteSimple();
		await generateSummary(
			[{ role: "user", content: "hello", timestamp: 1 }],
			testModel,
			16384,
			"test-key",
			undefined,
			undefined,
			undefined,
			{
				reasoning: Effort.Minimal,
			},
		);
		expect(spy).toHaveBeenCalledTimes(1);
		const [, , options] = spy.mock.calls[0]!;
		expect(options?.reasoning).toBe(Effort.Minimal);
	});

	it("compact forwards reasoning and toolChoice to both split-turn summaries", async () => {
		const spy = stubCompleteSimple();
		const message = { role: "user" as const, content: "hello", timestamp: 1 };
		await compact(
			{
				firstKeptEntryId: "kept",
				messagesToSummarize: [message],
				turnPrefixMessages: [message],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 100,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 20000 },
			},
			testModel,
			"test-key",
			undefined,
			undefined,
			{ reasoning: Effort.Medium, toolChoice: "none" },
		);
		expect(spy).toHaveBeenCalledTimes(2);
		for (const [, , options] of spy.mock.calls) {
			expect(options).toMatchObject({ reasoning: Effort.Medium, toolChoice: "none" });
		}
	});

	it("rejects an empty summary instead of discarding the history", async () => {
		const spy = stubCompleteSimple();
		const response = await ai.completeSimple(testModel, { messages: [] });
		spy.mockResolvedValue({ ...response, content: [] });
		await expect(
			generateSummary([{ role: "user", content: "hello", timestamp: 1 }], testModel, 16384, "test-key"),
		).rejects.toThrow("empty summary");
	});
});
