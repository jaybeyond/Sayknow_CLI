import { describe, expect, it } from "bun:test";
import { acpPromptPayload } from "../src/modes/acp/acp-agent";

describe("ACP prompt notes", () => {
	it("tells apart what the user wrote from blocks meant for the assistant alone", () => {
		expect(
			acpPromptPayload([
				{ type: "text", text: "note about security review", annotations: { audience: ["assistant"] } },
				{ type: "text", text: "hello" },
			]),
		).toEqual({ text: "note about security review\nhello", userText: "hello", images: [] });
	});

	it("leaves an unmarked prompt whole", () => {
		const blocks = [
			{ type: "text" as const, text: "a", annotations: { audience: ["user" as const, "assistant" as const] } },
			{ type: "text" as const, text: "b", annotations: { audience: [] } },
		];
		expect(acpPromptPayload(blocks)).toEqual({ text: "a\nb", images: [] });
	});
});
