import { describe, expect, it } from "bun:test";
import { selectShutdownDraft } from "@sayknow-cli/coding-agent/modes/interactive-mode";

describe("/aside draft ownership", () => {
	it("never persists a side-chat composer draft during Ctrl-D shutdown", () => {
		expect(selectShutdownDraft("PRIVATE_SIDE_DRAFT_SENTINEL", true)).toBe("");
	});

	it("preserves the main composer draft when /aside is closed", () => {
		expect(selectShutdownDraft("MAIN_DRAFT_SENTINEL", false)).toBe("MAIN_DRAFT_SENTINEL");
	});
});
