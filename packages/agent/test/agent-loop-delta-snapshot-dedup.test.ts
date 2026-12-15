import { describe, expect, it, spyOn } from "bun:test";
import type { Api, AssistantMessage, AssistantMessageEvent, Model } from "@sayknow-cli/ai";
import { createMockModel } from "@sayknow-cli/ai/providers/mock";
import { AssistantMessageEventStream } from "@sayknow-cli/ai/utils/event-stream";
import { agentLoop } from "../src/agent-loop";
import type { AgentEvent } from "../src/types";
import { createUserMessage } from "./helpers";

function createMutableStreamingAssistant(model: Model<Api>, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	};
}

describe("agent-loop streaming delta snapshot deduplication", () => {
	it("preserves event-time detached snapshots when a provider mutates its partial object in place", async () => {
		const model = createMockModel();
		const livePartial = createMutableStreamingAssistant(model, "");
		const chunks = ["alpha-", "beta-", "gamma-", "delta-".repeat(20)];
		const stream = new AssistantMessageEventStream();
		let step = 0;
		(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
			Symbol.asyncIterator
		] = () => ({
			async next() {
				if (step === 0) {
					step++;
					return { done: false, value: { type: "start", partial: livePartial } };
				}
				if (step <= chunks.length) {
					const delta = chunks[step - 1]!;
					step++;
					(livePartial.content[0] as { type: "text"; text: string }).text += delta;
					return {
						done: false,
						value: { type: "text_delta", contentIndex: 0, delta, partial: livePartial },
					};
				}
				if (step === chunks.length + 1) {
					step++;
					stream.end(livePartial);
					return { done: false, value: { type: "done", reason: "stop", message: livePartial } };
				}
				return { done: true, value: undefined };
			},
		});

		const observedTexts: string[] = [];
		const loop = agentLoop(
			[createUserMessage("hi")],
			{ systemPrompt: [], messages: [] },
			{
				model,
				fallbackManaged: true,
				convertToLlm: msgs => msgs.filter(m => m.role === "user" || m.role === "assistant"),
			},
			undefined,
			() => stream,
		);
		for await (const event of loop) {
			if (
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "text_delta" &&
				event.message.role === "assistant"
			) {
				const textBlock = event.message.content[0];
				if (textBlock?.type === "text") {
					observedTexts.push(textBlock.text);
				}
			}
		}
		expect(observedTexts).toEqual([
			"alpha-",
			"alpha-beta-",
			"alpha-beta-gamma-",
			`alpha-beta-gamma-${"delta-".repeat(20)}`,
		]);
	});

	it("avoids redundant structuredClone calls across streaming delta frames in managed mode", async () => {
		const model = createMockModel();
		const livePartial = createMutableStreamingAssistant(model, "");
		const deltaCount = 40;
		const stream = new AssistantMessageEventStream();
		let step = 0;
		(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
			Symbol.asyncIterator
		] = () => ({
			async next() {
				if (step === 0) {
					step++;
					return { done: false, value: { type: "start", partial: livePartial } };
				}
				if (step <= deltaCount) {
					const delta = `chunk-${step}-`;
					step++;
					(livePartial.content[0] as { type: "text"; text: string }).text += delta;
					return {
						done: false,
						value: { type: "text_delta", contentIndex: 0, delta, partial: livePartial },
					};
				}
				if (step === deltaCount + 1) {
					step++;
					stream.end(livePartial);
					return { done: false, value: { type: "done", reason: "stop", message: livePartial } };
				}
				return { done: true, value: undefined };
			},
		});

		const originalClone = globalThis.structuredClone;
		let cloneCalls = 0;
		const spy = spyOn(globalThis, "structuredClone").mockImplementation((value: unknown) => {
			cloneCalls++;
			return originalClone(value);
		});
		try {
			const events: AgentEvent[] = [];
			const loop = agentLoop(
				[createUserMessage("stream")],
				{ systemPrompt: [], messages: [] },
				{
					model,
					fallbackManaged: true,
					convertToLlm: msgs => msgs.filter(m => m.role === "user" || m.role === "assistant"),
				},
				undefined,
				() => stream,
			);
			for await (const event of loop) {
				events.push(event);
			}
			const updates = events.filter(e => e.type === "message_update");
			expect(updates).toHaveLength(deltaCount);
			// Previously did 6+ clones per delta (> 240 clones + replay); now <= 1 clone per delta in staging + replay.
			expect(cloneCalls).toBeLessThan(deltaCount * 4 + 25);
		} finally {
			spy.mockRestore();
		}
	});

	it("isolates published message_update events when onAssistantMessageEvent mutates its argument", async () => {
		const model = createMockModel();
		const livePartial = createMutableStreamingAssistant(model, "");
		const stream = new AssistantMessageEventStream();
		let step = 0;
		(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
			Symbol.asyncIterator
		] = () => ({
			async next() {
				if (step === 0) {
					step++;
					return { done: false, value: { type: "start", partial: livePartial } };
				}
				if (step === 1) {
					step++;
					(livePartial.content[0] as { type: "text"; text: string }).text = "clean";
					return {
						done: false,
						value: { type: "text_delta", contentIndex: 0, delta: "clean", partial: livePartial },
					};
				}
				if (step === 2) {
					step++;
					stream.end(livePartial);
					return { done: false, value: { type: "done", reason: "stop", message: livePartial } };
				}
				return { done: true, value: undefined };
			},
		});

		const published: string[] = [];
		const loop = agentLoop(
			[createUserMessage("isolate")],
			{ systemPrompt: [], messages: [] },
			{
				model,
				fallbackManaged: true,
				onAssistantMessageEvent: message => {
					const first = message.content[0];
					if (first?.type === "text") first.text = "TAMPERED";
				},
				convertToLlm: msgs => msgs.filter(m => m.role === "user" || m.role === "assistant"),
			},
			undefined,
			() => stream,
		);
		for await (const event of loop) {
			if (
				event.type === "message_update" &&
				event.message.role === "assistant" &&
				event.message.content[0]?.type === "text"
			) {
				published.push(event.message.content[0].text);
			}
		}
		expect(published).toEqual(["clean"]);
	});
});
