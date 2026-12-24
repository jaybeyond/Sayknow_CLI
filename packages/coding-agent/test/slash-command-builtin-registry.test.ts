import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { BUILTIN_SLASH_COMMANDS } from "@sayknow-cli/coding-agent/extensibility/slash-commands";
import { getLanguage, setLanguage } from "@sayknow-cli/coding-agent/i18n/index";
import { initTheme } from "@sayknow-cli/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@sayknow-cli/coding-agent/modes/types";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	BUILTIN_SLASH_COMMANDS_INTERNAL,
	executeBuiltinSlashCommand,
	lookupBuiltinSlashCommand,
} from "@sayknow-cli/coding-agent/slash-commands/builtin-registry";
import { ImageProtocol, TERMINAL } from "@sayknow-cli/tui";

// These assertions are English UI text. Settings.init elsewhere in the process
// can resolve language "auto" to the host locale (e.g. macOS AppleLocale).
const originalLanguage = getLanguage();
beforeAll(() => {
	setLanguage("en");
});
afterAll(() => {
	setLanguage(originalLanguage);
});

const mutableTerminal = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };
const originalImageProtocol = mutableTerminal.imageProtocol;

beforeAll(async () => {
	await initTheme(false, undefined, undefined, "red-octopus", "blue-octopus");
});

afterEach(() => {
	mutableTerminal.imageProtocol = originalImageProtocol;
});

it("consumes /cancel locally without clearing chat or calling the provider", async () => {
	const { runtime } = createTuiRuntime();
	const transitionPlanningWorkflow = vi.fn(async () => "blueprint");
	Object.assign(runtime.ctx, {
		session: { transitionPlanningWorkflow },
		statusLine: { invalidate: vi.fn() },
		showStatus: vi.fn(),
	});
	expect(await executeBuiltinSlashCommand("/cancel", runtime)).toBe(true);
	expect(transitionPlanningWorkflow).toHaveBeenCalledWith("cancel");
	expect(runtime.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("Cancelled blueprint"));
});
function createTuiRuntime() {
	const handleCopyCommand = vi.fn();
	const showError = vi.fn();
	const setText = vi.fn();
	const ctx = {
		handleCopyCommand,
		showError,
		editor: { setText },
	} as unknown as InteractiveModeContext;

	return {
		runtime: { ctx, handleBackgroundCommand: () => undefined },
		handleCopyCommand,
		showError,
		setText,
	};
}

function createClearTuiRuntime() {
	const handleContextClearCommand = vi.fn(async () => {});
	const setText = vi.fn();
	const ctx = {
		handleContextClearCommand,
		editor: { setText },
	} as unknown as InteractiveModeContext;

	return {
		runtime: { ctx, handleBackgroundCommand: () => undefined },
		handleContextClearCommand,
		setText,
	};
}

describe("builtin /pet slash command", () => {
	it("exposes the named skin choices", () => {
		const petCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "pet");

		expect(petCommand?.subcommands?.map(command => command.name)).toEqual([
			"off",
			"Sayo",
			"RedOctopus",
			"BlueOctopus",
		]);
		expect(petCommand?.inlineHint).toBe("[off|Sayo|RedOctopus|BlueOctopus]");
	});

	it("maps named skin commands to their internal modes", async () => {
		mutableTerminal.imageProtocol = ImageProtocol.Kitty;
		const setPetMode = vi.fn((_mode: string) => true);
		const setText = vi.fn();
		const showStatus = vi.fn();
		const ctx = { setPetMode, showStatus, editor: { setText } } as unknown as InteractiveModeContext;
		const runtime = { ctx, handleBackgroundCommand: () => undefined };

		expect(await executeBuiltinSlashCommand("/pet sayo", runtime)).toBe(true);
		expect(await executeBuiltinSlashCommand("/pet redoctopus", runtime)).toBe(true);
		expect(await executeBuiltinSlashCommand("/pet BlueOctopus", runtime)).toBe(true);

		expect(setPetMode.mock.calls.map(call => call[0])).toEqual(["orange", "red", "blue"]);
	});

	it("keeps deprecated on/red/blue and legacy Sayknow names accepted while display stays canonical", async () => {
		mutableTerminal.imageProtocol = ImageProtocol.Kitty;
		const setPetMode = vi.fn((_mode: string) => true);
		const showStatus = vi.fn();
		const ctx = { setPetMode, showStatus, editor: { setText: vi.fn() } } as unknown as InteractiveModeContext;

		for (const token of ["red", "blue", "on", "RedSayknow", "bluesayknow"]) {
			expect(
				await executeBuiltinSlashCommand(`/pet ${token}`, { ctx, handleBackgroundCommand: () => undefined }),
			).toBe(true);
		}

		// Deprecated inputs still commit, mapped to their canonical modes.
		expect(setPetMode.mock.calls.map(call => call[0])).toEqual(["red", "blue", "red", "red", "blue"]);
		// The public surface stays canonical: no deprecated names in subcommands.
		const petCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "pet");
		expect(petCommand?.subcommands?.map(command => command.name)).toEqual([
			"off",
			"Sayo",
			"RedOctopus",
			"BlueOctopus",
		]);

		// Unknown tokens still fall through to usage guidance.
		expect(await executeBuiltinSlashCommand("/pet purple", { ctx, handleBackgroundCommand: () => undefined })).toBe(
			true,
		);
		expect(showStatus).toHaveBeenLastCalledWith("Usage: /pet [off|Sayo|RedOctopus|BlueOctopus]", { dim: true });
		expect(setPetMode).toHaveBeenCalledTimes(5);
	});

	it("suppresses the success status when the shared commit policy rejects", async () => {
		mutableTerminal.imageProtocol = null;
		const setPetMode = vi.fn((_mode: string) => false);
		const showStatus = vi.fn();
		const ctx = { setPetMode, showStatus, editor: { setText: vi.fn() } } as unknown as InteractiveModeContext;

		expect(
			await executeBuiltinSlashCommand("/pet RedOctopus", { ctx, handleBackgroundCommand: () => undefined }),
		).toBe(true);
		// The commit policy owns the rejection warning; the handler must not
		// claim success or bypass the policy with its own capability check.
		expect(setPetMode).toHaveBeenCalledWith("red");
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("completes named pets case-insensitively", async () => {
		const petCommand = BUILTIN_SLASH_COMMANDS.find(command => command.name === "pet");

		for (const prefix of ["r", "R", "ReD"]) {
			const completions = await petCommand?.getArgumentCompletions?.(prefix);
			expect(completions?.map(item => item.label)).toEqual(["RedOctopus"]);
		}

		expect(petCommand?.getInlineHint?.("ReD")).toBe("Octopus");
	});
});
describe("builtin session star commands", () => {
	it("exposes star and unstar commands and persists through the session manager", async () => {
		let starred = false;
		const setSessionStarred = vi.fn(async (next: boolean) => {
			if (starred === next) return false;
			starred = next;
			return true;
		});
		const showStatus = vi.fn();
		const setText = vi.fn();
		const ctx = {
			session: {},
			sessionManager: { getCwd: () => "/tmp/project", isPersisted: () => true, setSessionStarred },
			settings: {},
			editor: { setText },
			showStatus,
		} as unknown as InteractiveModeContext;
		const runtime = { ctx, handleBackgroundCommand: () => undefined };

		expect(BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "star")?.description).toContain(
			"easier discovery",
		);
		expect(BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "unstar")).toBeDefined();

		expect(await executeBuiltinSlashCommand("/star", runtime)).toBe(true);
		expect(await executeBuiltinSlashCommand("/star", runtime)).toBe(true);
		expect(await executeBuiltinSlashCommand("/unstar", runtime)).toBe(true);
		expect(await executeBuiltinSlashCommand("/star later", runtime)).toBe(true);

		expect(setSessionStarred.mock.calls.map(call => call[0])).toEqual([true, true, false]);
		expect(showStatus.mock.calls.map(call => call[0])).toEqual([
			"Session starred.",
			"Session is already starred.",
			"Session unstarred.",
			"Usage: /star",
		]);
		expect(setText).toHaveBeenCalledTimes(4);
	});
});
describe("builtin /copy slash command", () => {
	it("is discoverable as a TUI builtin without public subcommands", () => {
		const copyCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "copy");
		const clearCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "clear");

		expect(copyCommand).toBeDefined();
		expect(copyCommand?.description).toBe("Copy the last response for review or sharing");
		expect(copyCommand?.subcommands).toBeUndefined();
		expect(copyCommand?.inlineHint).toBeUndefined();
		expect(clearCommand?.description).toBe("Clear context while preserving this session ID");
		expect(BUILTIN_SLASH_COMMANDS_INTERNAL.some(command => command.name === "clear")).toBe(true);
	});

	it("surfaces beginner session commands with clear labels", () => {
		const helpCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "help");
		const newCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "new");
		const sessionCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "session");

		expect(helpCommand?.description).toContain("beginner workflows");
		expect(helpCommand?.priority).toBeGreaterThan(newCommand?.priority ?? 0);
		expect(newCommand?.description).toBe("Start a new session");
		expect(sessionCommand?.description).toBe("Show session info or delete the current session transcript/artifacts");
		expect(sessionCommand?.subcommands?.map(command => command.name)).toEqual(["info", "delete"]);
	});

	it("dispatches zero-argument /copy to the existing copy controller path", async () => {
		const { runtime, handleCopyCommand, showError, setText } = createTuiRuntime();

		const result = await executeBuiltinSlashCommand("/copy", runtime);

		expect(result).toBe(true);
		expect(handleCopyCommand).toHaveBeenCalledWith(undefined);
		expect(showError).not.toHaveBeenCalled();
		expect(setText).toHaveBeenCalledWith("");
	});

	it("rejects /copy arguments locally instead of falling through", async () => {
		const { runtime, handleCopyCommand, showError, setText } = createTuiRuntime();

		const result = await executeBuiltinSlashCommand("/copy last", runtime);

		expect(result).toBe(true);
		expect(handleCopyCommand).not.toHaveBeenCalled();
		expect(showError).toHaveBeenCalledWith("Usage: /copy");
		expect(setText).toHaveBeenCalledWith("");
	});

	it("rejects colon-form /copy arguments locally", async () => {
		const { runtime, handleCopyCommand, showError, setText } = createTuiRuntime();

		const result = await executeBuiltinSlashCommand("/copy:last", runtime);

		expect(result).toBe(true);
		expect(handleCopyCommand).not.toHaveBeenCalled();
		expect(showError).toHaveBeenCalledWith("Usage: /copy");
		expect(setText).toHaveBeenCalledWith("");
	});
});

function createChangelogTuiRuntime() {
	const handleChangelogCommand = vi.fn(async (_showFull?: boolean) => {});
	const showError = vi.fn();
	const setText = vi.fn();
	const ctx = {
		handleChangelogCommand,
		showError,
		editor: { setText },
	} as unknown as InteractiveModeContext;

	return {
		runtime: { ctx, handleBackgroundCommand: () => undefined },
		handleChangelogCommand,
		showError,
		setText,
	};
}

describe("builtin /changelog slash command", () => {
	it("is discoverable with full-history completion metadata", () => {
		const changelogCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "changelog");

		expect(changelogCommand).toBeDefined();
		expect(changelogCommand?.description).toBe("Show release notes and changelog entries");
		expect(changelogCommand?.inlineHint).toBe("[full|--full]");
		expect(changelogCommand?.subcommands?.map(command => command.name)).toEqual(["full"]);
	});

	it("dispatches /changelog to the existing TUI changelog controller path", async () => {
		const { runtime, handleChangelogCommand, showError, setText } = createChangelogTuiRuntime();

		const result = await executeBuiltinSlashCommand("/changelog", runtime);

		expect(result).toBe(true);
		expect(handleChangelogCommand).toHaveBeenCalledWith(false);
		expect(showError).not.toHaveBeenCalled();
		expect(setText).toHaveBeenCalledWith("");
	});

	it("accepts full and --full changelog arguments", async () => {
		const shortForm = createChangelogTuiRuntime();
		const longForm = createChangelogTuiRuntime();

		expect(await executeBuiltinSlashCommand("/changelog full", shortForm.runtime)).toBe(true);
		expect(await executeBuiltinSlashCommand("/changelog --full", longForm.runtime)).toBe(true);

		expect(shortForm.handleChangelogCommand).toHaveBeenCalledWith(true);
		expect(longForm.handleChangelogCommand).toHaveBeenCalledWith(true);
	});

	it("rejects unknown changelog arguments locally instead of falling through", async () => {
		const { runtime, handleChangelogCommand, showError, setText } = createChangelogTuiRuntime();

		const result = await executeBuiltinSlashCommand("/changelog nope", runtime);

		expect(result).toBe(true);
		expect(handleChangelogCommand).not.toHaveBeenCalled();
		expect(showError).toHaveBeenCalledWith("Usage: /changelog [full|--full]");
		expect(setText).toHaveBeenCalledWith("");
	});
});

describe("builtin /clear slash command", () => {
	it("dispatches to context clear without starting the /new flow", async () => {
		const { runtime, handleContextClearCommand, setText } = createClearTuiRuntime();

		const result = await executeBuiltinSlashCommand("/clear", runtime);

		expect(result).toBe(true);
		expect(handleContextClearCommand).toHaveBeenCalled();
		expect(setText).toHaveBeenCalledWith("");
	});
});
function createGoalTuiRuntime(goalModeEnabled: boolean) {
	const handleGoalModeCommand = vi.fn(async () => {});
	const addToHistory = vi.fn();
	const setText = vi.fn();
	const ctx = {
		missionModeController: {
			enabled: goalModeEnabled,
			paused: false,
			handleCommand: handleGoalModeCommand,
		},
		editor: { addToHistory, setText },
	} as unknown as InteractiveModeContext;

	return {
		runtime: { ctx, handleBackgroundCommand: () => undefined },
		handleGoalModeCommand,
		addToHistory,
		setText,
	};
}

describe("builtin /mission slash command", () => {
	it("records the first-time /mission set in input history even when mission mode was inactive", async () => {
		const { runtime, handleGoalModeCommand, addToHistory } = createGoalTuiRuntime(false);

		const result = await executeBuiltinSlashCommand("/mission set Ship the release", runtime);

		expect(result).toBe(true);
		expect(handleGoalModeCommand).toHaveBeenCalledWith("set Ship the release");
		expect(addToHistory).toHaveBeenCalledWith("/mission set Ship the release");
	});

	it("records a replacement /mission set in input history when mission mode is active", async () => {
		const { runtime, addToHistory } = createGoalTuiRuntime(true);

		const result = await executeBuiltinSlashCommand("/mission set Replace the objective", runtime);

		expect(result).toBe(true);
		expect(addToHistory).toHaveBeenCalledWith("/mission set Replace the objective");
	});

	it("does not record an argument-less /mission in input history", async () => {
		const { runtime, addToHistory } = createGoalTuiRuntime(false);

		const result = await executeBuiltinSlashCommand("/mission", runtime);

		expect(result).toBe(true);
		expect(addToHistory).not.toHaveBeenCalled();
	});
});

describe("builtin /exit shutdown command", () => {
	it("resolves /quit as an alias of /exit (TUI-only shutdown)", () => {
		const exitCommand = lookupBuiltinSlashCommand("exit");
		const quitCommand = lookupBuiltinSlashCommand("quit");

		expect(exitCommand?.name).toBe("exit");
		expect(quitCommand).toBe(exitCommand);
		// Shutdown is a TUI-only action: no ACP text-mode handle.
		expect(exitCommand?.handleTui).toBeDefined();
		expect(exitCommand?.handle).toBeUndefined();
		// The alias is not advertised as its own autocomplete/help entry.
		expect(BUILTIN_SLASH_COMMAND_DEFS.some(command => command.name === "quit")).toBe(false);
	});
});

function createHandoffTuiRuntime() {
	const handleHandoffCommand = vi.fn(async (_focus?: string) => {});
	const setText = vi.fn();
	const ctx = {
		handleHandoffCommand,
		editor: { setText },
	} as unknown as InteractiveModeContext;

	return {
		runtime: { ctx, handleBackgroundCommand: () => undefined },
		handleHandoffCommand,
		setText,
	};
}

describe("builtin /handoff slash command", () => {
	it("is discoverable with focus-instruction completion metadata", () => {
		const handoffCommand = BUILTIN_SLASH_COMMAND_DEFS.find(command => command.name === "handoff");

		expect(handoffCommand).toBeDefined();
		expect(handoffCommand?.description).toBe("Generate a handoff and continue in a new session");
		expect(handoffCommand?.inlineHint).toBe("[focus instructions]");
		expect(handoffCommand?.priority).toBe(71);
	});

	it("dispatches zero-argument /handoff to the handoff controller path", async () => {
		const { runtime, handleHandoffCommand, setText } = createHandoffTuiRuntime();

		const result = await executeBuiltinSlashCommand("/handoff", runtime);

		expect(result).toBe(true);
		expect(handleHandoffCommand).toHaveBeenCalledWith(undefined);
		expect(setText).toHaveBeenCalledWith("");
	});

	it("passes focus instructions through to the handoff controller", async () => {
		const { runtime, handleHandoffCommand, setText } = createHandoffTuiRuntime();

		const result = await executeBuiltinSlashCommand("/handoff preserve failing test name", runtime);

		expect(result).toBe(true);
		expect(handleHandoffCommand).toHaveBeenCalledWith("preserve failing test name");
		expect(setText).toHaveBeenCalledWith("");
	});
});
