import { describe, expect, it } from "bun:test";
import type { KeybindingsManager } from "../src/config/keybindings";
import { createPromptActionAutocompleteProvider } from "../src/modes/prompt-action-autocomplete";

function createProvider() {
	return createPromptActionAutocompleteProvider({
		commands: [
			{ name: "fast", description: "Built-in fast mode" },
			{ name: "model", description: "Select model" },
			{ name: "skill:sonar", description: "Requirements interview" },
			{ name: "skill:blueprint", description: "Consensus planning" },
			{ name: "skill:voyage", description: "Durable goal execution" },
			{ name: "skill:fast", description: "Colliding skill" },
			{ name: "skill:mode", description: "Mode skill" },
			{ name: "skill:octo", description: "Multi-worker octo orchestration" },
			{ name: "init", description: "Generate octo AGENTS.md for current codebase" },
			{ name: "goal", description: "Toggle octo mission mode for this session" },
		],
		basePath: "/tmp",
		keybindings: { getKeys: () => [], getDisplayString: () => "" } as unknown as KeybindingsManager,
		copyCurrentLine: () => {},
		copyPrompt: () => {},
		pasteImage: () => {},
		newSession: () => {},
		showHelp: () => {},
		scrollTmuxToPreviousUserInput: () => {},
		undo: () => {},
		moveCursorToMessageEnd: () => {},
		moveCursorToMessageStart: () => {},
		moveCursorToLineStart: () => {},
		moveCursorToLineEnd: () => {},
	});
}

describe("prompt action skill autocomplete", () => {
	it("normalizes direct skill-name typing to the canonical skill command", async () => {
		const provider = createProvider();
		const suggestions = await provider.getSuggestions(["/sona"], 0, 5);
		expect(suggestions?.prefix).toBe("/sona");
		expect(suggestions?.items[0]?.value).toBe("skill:sonar");
		const applied = provider.applyCompletion(["/sona"], 0, 5, suggestions!.items[0]!, suggestions!.prefix);
		expect(applied.lines[0]).toBe("/skill:sonar ");
	});

	it("normalizes inline direct skill-name typing to the canonical skill command", async () => {
		const provider = createProvider();
		const line = "please use /bl";
		const suggestions = await provider.getSuggestions([line], 0, line.length);
		expect(suggestions?.prefix).toBe("/bl");
		expect(suggestions?.items[0]?.value).toBe("skill:blueprint");
		const applied = provider.applyCompletion([line], 0, line.length, suggestions!.items[0]!, suggestions!.prefix);
		expect(applied.lines[0]).toBe("please use /skill:blueprint ");
	});

	it("normalizes slash-skill-name typing at intermediate positions", async () => {
		const provider = createProvider();
		const line = "/skill:sonar first /skill-son";
		const suggestions = await provider.getSuggestions([line], 0, line.length);
		expect(suggestions?.prefix).toBe("/skill-son");
		expect(suggestions?.items[0]?.value).toBe("skill:sonar");
		const applied = provider.applyCompletion([line], 0, line.length, suggestions!.items[0]!, suggestions!.prefix);
		expect(applied.lines[0]).toBe("/skill:sonar first /skill:sonar ");
	});

	it("does not offer skill completions from a bare top-level slash token", async () => {
		const provider = createProvider();
		const suggestions = await provider.getSuggestions(["/"], 0, 1);
		const values = suggestions?.items.map(item => item.value) ?? [];
		expect(suggestions?.prefix).toBe("/");
		expect(values).toEqual(expect.arrayContaining(["fast", "model"]));
		expect(values.some(value => value.startsWith("skill:"))).toBe(false);
	});

	it("does not offer skill completions from an adjacent bare slash token after prompt text", async () => {
		const provider = createProvider();
		const line = "please use/";
		const suggestions = await provider.getSuggestions([line], 0, line.length);
		const values = suggestions?.items.map(item => item.value) ?? [];
		expect(suggestions?.prefix).toBe("/");
		expect(values).toEqual(expect.arrayContaining(["model"]));
		expect(values.some(value => value.startsWith("skill:"))).toBe(false);
	});

	it("offers skill completions from an inline /skill token after prompt text", async () => {
		const provider = createProvider();
		const line = "please use /skill";
		const suggestions = await provider.getSuggestions([line], 0, line.length);
		expect(suggestions?.prefix).toBe("/skill");
		expect(suggestions?.items.map(item => item.value)).toContain("skill:octo");
		expect(suggestions?.items.map(item => item.value)).not.toContain("model");
	});

	it("does not let direct-name normalization shadow an exact non-skill command", async () => {
		const provider = createProvider();
		const suggestions = await provider.getSuggestions(["/fast"], 0, 5);
		expect(suggestions?.items.some(item => item.value === "fast")).toBe(true);
		expect(suggestions?.items.some(item => item.value === "skill:fast")).toBe(false);
	});

	it("keeps fuzzy builtin slash candidates when a skill command also matches", async () => {
		const provider = createProvider();
		const suggestions = await provider.getSuggestions(["/mode"], 0, 5);
		expect(suggestions?.prefix).toBe("/mode");
		expect(suggestions?.items.some(item => item.value === "model")).toBe(true);
		expect(suggestions?.items.some(item => item.value === "skill:mode")).toBe(true);
	});
	it("ranks skill word matches before weaker merged slash candidates", async () => {
		const provider = createProvider();
		const suggestions = await provider.getSuggestions(["/octo"], 0, 5);
		expect(suggestions?.prefix).toBe("/octo");
		expect(suggestions?.items[0]?.value).toBe("skill:octo");
		expect(suggestions?.items.map(item => item.value)).toEqual(
			expect.arrayContaining(["init", "goal", "skill:octo"]),
		);
	});

	it("ranks normalized skill prefixes before weaker merged slash candidates", async () => {
		const provider = createProvider();
		const suggestions = await provider.trySyncSlashCompletion("/skill-oc");
		expect(suggestions?.prefix).toBe("/skill-oc");
		expect(suggestions?.items[0]?.value).toBe("skill:octo");
	});
});
