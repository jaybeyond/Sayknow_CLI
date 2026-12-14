import { beforeAll, describe, expect, it, vi } from "bun:test";
import { CustomEditor } from "@sayknow-cli/coding-agent/modes/components/custom-editor";
import { AsideController } from "@sayknow-cli/coding-agent/modes/controllers/aside-controller";
import { InputController } from "@sayknow-cli/coding-agent/modes/controllers/input-controller";
import { getEditorTheme, initTheme } from "@sayknow-cli/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@sayknow-cli/coding-agent/modes/types";
import { Container, type TUI } from "@sayknow-cli/tui";
import { setKittyProtocolActive } from "@sayknow-cli/tui/keys";

beforeAll(async () => {
	await initTheme();
});

const ESC = "\x1b";

interface Harness {
	editor: CustomEditor;
	aside: AsideController;
	asideContainer: Container;
}

function makeHarness(runEphemeralTurn: () => Promise<unknown>): Harness {
	const editor = new CustomEditor(getEditorTheme());
	const asideContainer = new Container();
	const ui = { requestRender: vi.fn(), followLiveViewport: vi.fn(), onDebug: undefined } as unknown as TUI;
	const session = {
		model: { provider: "anthropic", id: "test" },
		runEphemeralTurn,
		createAsideConversationScope: vi.fn(() => ({ messages: [], systemPrompt: [] })),
		isStreaming: false,
		isBashRunning: false,
		isEvalRunning: false,
		isCompacting: false,
		isGeneratingHandoff: false,
		hasQueuedSteering: false,
	} as unknown as InteractiveModeContext["session"];

	const aside = new AsideController({
		ui,
		asideContainer,
		session,
		showStatus: vi.fn(),
		showError: vi.fn(),
	} as unknown as InteractiveModeContext);

	const keymap: Record<string, string[]> = { "app.interrupt": ["escape"] };
	const ctx = {
		ui,
		editor,
		keybindings: { getKeys: (action: string) => keymap[action] ?? [] },
		session,
		hasActiveAside: () => aside.hasActiveRequest(),
		handleAsideEscape: () => aside.handleEscape(),
		cancelPendingSubmission: vi.fn(() => false),
		restoreQueuedMessagesToEditor: vi.fn(),
	} as unknown as InteractiveModeContext;

	new InputController(ctx).setupKeyHandlers();
	return { editor, aside, asideContainer };
}

const pending = () => new Promise<never>(() => {});

async function drain(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

describe("aside panel Esc dismissal (issue #455)", () => {
	it("dismisses a running aside panel on Esc", async () => {
		const { editor, aside, asideContainer } = makeHarness(() => pending());
		await aside.start("Why?");
		expect(aside.hasActiveRequest()).toBe(true);

		editor.handleInput(ESC);

		expect(aside.hasActiveRequest()).toBe(false);
		expect(asideContainer.children).toHaveLength(0);
	});

	it("dismisses a completed aside panel on Esc", async () => {
		const { editor, aside, asideContainer } = makeHarness(async () => ({
			replyText: "Answer",
			assistantMessage: {},
		}));
		await aside.start("Why?");
		await drain();
		expect(aside.hasActiveRequest()).toBe(true);

		editor.handleInput(ESC);

		expect(aside.hasActiveRequest()).toBe(false);
		expect(asideContainer.children).toHaveLength(0);
	});

	it("dismisses an errored aside panel on Esc", async () => {
		const { editor, aside, asideContainer } = makeHarness(async () => {
			throw new Error("boom");
		});
		await aside.start("Why?");
		await drain();
		expect(aside.hasActiveRequest()).toBe(true);

		editor.handleInput(ESC);

		expect(aside.hasActiveRequest()).toBe(false);
		expect(asideContainer.children).toHaveLength(0);
	});

	it("dismisses retained completed and errored panels on Esc", async () => {
		const completed = makeHarness(async () => ({
			replyText: "Answer",
			assistantMessage: {},
		}));
		await completed.aside.start("Why?");
		await drain();
		expect(completed.aside.hasOpenPanel()).toBe(true);
		completed.editor.handleInput(ESC);
		expect(completed.aside.hasOpenPanel()).toBe(false);
		expect(completed.asideContainer.children).toHaveLength(0);

		const errored = makeHarness(async () => {
			throw new Error("boom");
		});
		await errored.aside.start("Why?");
		await drain();
		expect(errored.aside.hasOpenPanel()).toBe(true);
		errored.editor.handleInput(ESC);
		expect(errored.aside.hasOpenPanel()).toBe(false);
		expect(errored.asideContainer.children).toHaveLength(0);
	});
	it("dismisses under the kitty keyboard protocol encoding of Esc", async () => {
		setKittyProtocolActive(true);
		try {
			const { editor, aside, asideContainer } = makeHarness(() => pending());
			await aside.start("Why?");

			editor.handleInput("\x1b[27u");

			expect(aside.hasActiveRequest()).toBe(false);
			expect(asideContainer.children).toHaveLength(0);
		} finally {
			setKittyProtocolActive(false);
		}
	});

	// Regression: previously the aside dismiss was wired only through the
	// input-controller's onEscape handler. Whenever another controller
	// (auto-compaction, auto-retry, manual compaction, handoff, branch summary,
	// MCP connect, debug) temporarily replaced editor.onEscape, the aside panel
	// could no longer be dismissed with Esc.
	it("stays dismissable while a transient onEscape handler is installed", async () => {
		const { editor, aside, asideContainer } = makeHarness(() => pending());
		await aside.start("Why?");
		expect(aside.hasActiveRequest()).toBe(true);

		// Mimic event-controller/command-controller hijacking onEscape (e.g. an
		// auto-compaction or auto-retry that begins while the panel is open).
		let transientHandlerFired = false;
		editor.onEscape = () => {
			transientHandlerFired = true;
		};

		editor.handleInput(ESC);

		expect(aside.hasActiveRequest()).toBe(false);
		expect(asideContainer.children).toHaveLength(0);
		expect(transientHandlerFired).toBe(false);
	});

	it("does not consume Esc when no aside panel is active", async () => {
		const { editor, aside } = makeHarness(() => pending());
		expect(aside.hasActiveRequest()).toBe(false);

		let transientHandlerFired = false;
		editor.onEscape = () => {
			transientHandlerFired = true;
		};

		editor.handleInput(ESC);

		expect(transientHandlerFired).toBe(true);
	});
});
