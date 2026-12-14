import { describe, expect, it, vi } from "bun:test";
import type { InteractiveModeContext } from "@sayknow-cli/coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@sayknow-cli/coding-agent/slash-commands/builtin-registry";

function createRuntime() {
	const handleAsideCommand = vi.fn(async () => {});
	const setText = vi.fn();
	return {
		handleAsideCommand,
		setText,
		runtime: {
			ctx: {
				editor: { setText } as unknown as InteractiveModeContext["editor"],
				handleAsideCommand,
			} as unknown as InteractiveModeContext,
			handleBackgroundCommand: () => {},
		},
	};
}

describe("/aside slash command", () => {
	it("routes the full question through the interactive aside handler", async () => {
		const harness = createRuntime();

		const handled = await executeBuiltinSlashCommand("/aside why is it doing that?", harness.runtime);

		expect(handled).toBe(true);
		expect(harness.setText).toHaveBeenCalledWith("");
		expect(harness.handleAsideCommand).toHaveBeenCalledWith("why is it doing that?");
	});

	it("preserves the raw multi-word suffix after /aside", async () => {
		const harness = createRuntime();

		const handled = await executeBuiltinSlashCommand(
			"/aside    explain why the cache reuse matters here",
			harness.runtime,
		);

		expect(handled).toBe(true);
		expect(harness.handleAsideCommand).toHaveBeenCalledWith("explain why the cache reuse matters here");
	});
});
