import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@sayknow-cli/agent-core";
import { resetSettingsForTest, Settings } from "@sayknow-cli/coding-agent/config/settings";
import { initTheme } from "@sayknow-cli/coding-agent/modes/theme/theme";
import { logger, TempDir } from "@sayknow-cli/utils";
import { type AntigravityRuntimeHooks, getAntigravityAcpRuntime } from "../src/antigravity/acp-runtime";
import { KeybindingsManager } from "../src/config/keybindings";
import { ModelRegistry } from "../src/config/model-registry";
import { t } from "../src/i18n";
import { ActivityMapPane } from "../src/modes/components/activity-map-pane";
import { AntigravityToolGroupComponent } from "../src/modes/components/antigravity-tool-group";
import { IrcSidebarPane } from "../src/modes/components/irc-sidebar";
import { SidePaneSplitViewComponent } from "../src/modes/components/side-pane-split";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { AgentSession, type AgentSessionEvent, type AgentSessionEventListener } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";

function forceTerminalSize(mode: InteractiveMode, columns: number, rows: number): void {
	Object.defineProperty(mode.ui.terminal, "columns", { configurable: true, get: () => columns });
	Object.defineProperty(mode.ui.terminal, "rows", { configurable: true, get: () => rows });
}

function getSplitView(mode: InteractiveMode): SidePaneSplitViewComponent {
	const split = mode.ui.children.find(
		(child): child is SidePaneSplitViewComponent => child instanceof SidePaneSplitViewComponent,
	);
	if (!split) throw new Error("side pane split view is not registered on the TUI");
	return split;
}

function renderActivityPane(mode: InteractiveMode): string {
	const pane = getSplitView(mode).pane;
	if (!(pane instanceof ActivityMapPane)) throw new Error("activity map pane is not attached");
	return Bun.stripANSI(pane.render(36, { rowBudget: 12, terminalRows: 24 }).join("\n"));
}

const bashStart = (toolCallId: string): AgentSessionEvent => ({
	type: "tool_execution_start",
	toolCallId,
	toolName: "bash",
	args: { command: "bun test" },
});

const bashEnd = (toolCallId: string, isError = false): AgentSessionEvent => ({
	type: "tool_execution_end",
	toolCallId,
	toolName: "bash",
	result: { content: [{ type: "text", text: "done" }] },
	isError,
});

describe("InteractiveMode activity map wiring", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let listeners: AgentSessionEventListener[];
	let antigravityHooks: AntigravityRuntimeHooks | undefined;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@activity-map-wiring-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		mode = new InteractiveMode(session, "test");
		listeners = [];
		const subscribe = session.subscribe.bind(session);
		vi.spyOn(session, "subscribe").mockImplementation(listener => {
			listeners.push(listener);
			return subscribe(listener);
		});
		antigravityHooks = undefined;
		vi.spyOn(getAntigravityAcpRuntime(), "setUiHooks").mockImplementation(hooks => {
			antigravityHooks = hooks;
		});
		vi.spyOn(mode.ui, "start").mockImplementation(() => {});
		// init() reloads keybindings from the user agent dir; keep tests on defaults.
		vi.spyOn(KeybindingsManager, "create").mockImplementation(() => KeybindingsManager.inMemory());
		forceTerminalSize(mode, 120, 40);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	/** Delivers one event the way AgentSession does: every subscriber, awaited in order. */
	async function emit(event: AgentSessionEvent): Promise<void> {
		for (const listener of listeners) await listener(event);
	}

	it("collects session events into the ledger and renders them in the pane", async () => {
		await mode.init();
		mode.toggleActivityMap();
		expect(renderActivityPane(mode)).toContain(t("activityMap.idle"));

		await emit(bashStart("call-1"));
		expect(mode.activityLedger?.snapshot().stations.shell.running).toBe(1);
		const running = renderActivityPane(mode);
		expect(running).toContain("Shell");
		expect(running).not.toContain(t("activityMap.idle"));

		await emit(bashEnd("call-1", true));
		const snapshot = mode.activityLedger?.snapshot();
		expect(snapshot?.stations.shell).toMatchObject({ running: 0, total: 1, errors: 1 });
	});

	it("feeds Antigravity tool activity into the ledger and survives a throwing adapter", async () => {
		await mode.init();
		const onToolActivity = antigravityHooks?.onToolActivity;
		if (!onToolActivity) throw new Error("Antigravity hooks were not installed");

		onToolActivity({ toolCallId: "skc-acp-exec-1", title: "SKC:execute", status: "completed" });
		expect(mode.activityLedger?.snapshot().stations.shell.total).toBe(1);

		const ledger = mode.activityLedger;
		if (!ledger) throw new Error("ledger missing");
		vi.spyOn(ledger, "applyAntigravityActivity").mockImplementation(() => {
			throw new Error("adapter boom");
		});
		const warn = vi.spyOn(logger, "warn");
		const addActivity = vi.spyOn(AntigravityToolGroupComponent.prototype, "addActivity");
		onToolActivity({ toolCallId: "skc-acp-exec-2", title: "SKC:execute", status: "failed" });
		onToolActivity({ toolCallId: "skc-acp-exec-3", title: "SKC:execute", status: "failed" });
		// The transcript group still receives both activities.
		expect(addActivity).toHaveBeenCalledTimes(2);
		expect(warn.mock.calls.filter(([message]) => String(message).includes("Antigravity activity"))).toHaveLength(1);

		// A new session warns once again.
		mode.resetSidePaneSession();
		onToolActivity({ toolCallId: "skc-acp-exec-4", title: "SKC:execute", status: "failed" });
		expect(warn.mock.calls.filter(([message]) => String(message).includes("Antigravity activity"))).toHaveLength(2);
	});

	it("keeps the event handler running when the ledger adapter throws, warning once", async () => {
		await mode.init();
		const ledger = mode.activityLedger;
		if (!ledger) throw new Error("ledger missing");
		vi.spyOn(ledger, "applySessionEvent").mockImplementation(() => {
			throw new Error("adapter boom");
		});
		const warn = vi.spyOn(logger, "warn");

		await emit(bashStart("call-a"));
		await emit(bashStart("call-b"));

		expect(mode.pendingTools.has("call-a")).toBe(true);
		expect(mode.pendingTools.has("call-b")).toBe(true);
		expect(warn.mock.calls.filter(([message]) => String(message).includes("session event"))).toHaveLength(1);

		// A new session warns once again.
		mode.resetSidePaneSession();
		await emit(bashStart("call-c"));
		expect(warn.mock.calls.filter(([message]) => String(message).includes("session event"))).toHaveLength(2);
	});

	describe("render delivery", () => {
		it("requests a render for handler paths that skip rendering only while the map is effective", async () => {
			await mode.init();
			const requestRender = vi.spyOn(mode.ui, "requestRender").mockImplementation(() => {});
			const recordMutation = vi.spyOn(mode, "recordVisibleTranscriptMutation");

			// Already-pending id: the start handler itself requests nothing.
			mode.pendingTools.set("closed-1", {} as never);
			await emit(bashStart("closed-1"));
			const closedCalls = requestRender.mock.calls.length;

			mode.toggleActivityMap();
			expect(mode.isActivityMapEffective()).toBe(true);
			requestRender.mockClear();
			mode.pendingTools.set("open-1", {} as never);
			await emit(bashStart("open-1"));
			expect(requestRender.mock.calls.length).toBe(closedCalls + 1);

			// Non-read end without a component: handler requests nothing, the map still updates.
			mode.pendingTools.delete("open-1");
			requestRender.mockClear();
			await emit(bashEnd("open-1"));
			expect(requestRender).toHaveBeenCalledTimes(1);
			expect(mode.activityLedger?.snapshot().stations.shell.running).toBe(1);

			// An event that leaves the ledger unchanged adds no wiring render.
			requestRender.mockClear();
			await emit(bashEnd("open-1"));
			expect(requestRender).not.toHaveBeenCalled();

			// Pane-only updates never count as visible transcript output (manual-history notice stays off).
			expect(recordMutation).not.toHaveBeenCalled();
		});

		it("does not request wiring renders while the terminal is too narrow for the pane", async () => {
			forceTerminalSize(mode, 64, 24);
			await mode.init();
			mode.toggleActivityMap();
			expect(mode.isActivityMapEffective()).toBe(false);
			const requestRender = vi.spyOn(mode.ui, "requestRender").mockImplementation(() => {});

			mode.pendingTools.set("narrow-1", {} as never);
			await emit(bashStart("narrow-1"));
			expect(requestRender).not.toHaveBeenCalled();
			expect(mode.activityLedger?.snapshot().stations.shell.running).toBe(1);
		});
	});

	describe("toggles", () => {
		it("toggles through the default alt+m key", async () => {
			await mode.init();
			const split = getSplitView(mode);

			mode.editor.handleInput("\x1bm");
			await Bun.sleep(0);
			expect(split.pane).toBeInstanceOf(ActivityMapPane);

			mode.editor.handleInput("\x1bm");
			await Bun.sleep(0);
			expect(split.pane).toBeNull();
		});

		it("toggles through a remapped key and no longer through alt+m", async () => {
			vi.spyOn(KeybindingsManager, "create").mockImplementation(() =>
				KeybindingsManager.inMemory({ "app.activityMap.toggle": "alt+x" }),
			);
			await mode.init();
			const split = getSplitView(mode);

			mode.editor.handleInput("\x1bm");
			await Bun.sleep(0);
			expect(split.pane).toBeNull();

			mode.editor.handleInput("\x1bx");
			await Bun.sleep(0);
			expect(split.pane).toBeInstanceOf(ActivityMapPane);
		});

		it("toggles through /activity", async () => {
			await mode.init();
			const split = getSplitView(mode);
			const runtime = { ctx: mode as never, handleBackgroundCommand: () => {} };

			expect(await executeBuiltinSlashCommand("/activity", runtime)).toBe(true);
			expect(split.pane).toBeInstanceOf(ActivityMapPane);
			expect(await executeBuiltinSlashCommand("/activity", runtime)).toBe(true);
			expect(split.pane).toBeNull();
		});

		it("shows the narrow-terminal notice when opening below the split threshold", async () => {
			forceTerminalSize(mode, 64, 24);
			await mode.init();
			const showStatus = vi.spyOn(mode, "showStatus");

			mode.toggleActivityMap();
			expect(showStatus).toHaveBeenCalledTimes(1);
			expect(showStatus).toHaveBeenCalledWith(t("activityMap.narrow"));

			mode.toggleActivityMap(); // closing: no notice
			forceTerminalSize(mode, 65, 24);
			mode.toggleActivityMap(); // wide enough: no notice
			expect(showStatus).toHaveBeenCalledTimes(1);
			expect(mode.isActivityMapEffective()).toBe(true);
		});
	});

	describe("activityMap.mode", () => {
		it("off creates no ledger, ignores the toggle with a reason, and collects nothing", async () => {
			mode.settings.set("activityMap.mode", "off");
			await mode.init();

			expect(mode.activityLedger).toBeUndefined();
			const showStatus = vi.spyOn(mode, "showStatus");
			mode.toggleActivityMap();
			expect(getSplitView(mode).pane).toBeNull();
			expect(showStatus).toHaveBeenCalledWith(t("activityMap.off"));
			await emit(bashStart("off-1"));
			expect(mode.activityLedger).toBeUndefined();
		});

		it("on starts closed and open starts open", async () => {
			await mode.init();
			expect(mode.activityLedger).toBeDefined();
			expect(getSplitView(mode).pane).toBeNull();

			mode.stop();
			mode = new InteractiveMode(session, "test");
			vi.spyOn(mode.ui, "start").mockImplementation(() => {});
			forceTerminalSize(mode, 120, 40);
			mode.settings.set("activityMap.mode", "open");
			await mode.init();
			expect(getSplitView(mode).pane).toBeInstanceOf(ActivityMapPane);
			expect(mode.isActivityMapEffective()).toBe(true);
		});

		it("applies runtime changes without a restart", async () => {
			mode.settings.set("activityMap.mode", "off");
			await mode.init();
			const split = getSplitView(mode);

			mode.settings.set("activityMap.mode", "on");
			mode.applyActivityMapMode();
			expect(mode.activityLedger).toBeDefined();
			expect(split.pane).toBeNull();
			await emit(bashStart("live-1"));
			expect(mode.activityLedger?.snapshot().stations.shell.running).toBe(1);

			mode.settings.set("activityMap.mode", "open");
			mode.applyActivityMapMode();
			expect(split.pane).toBeInstanceOf(ActivityMapPane);
			// Re-applying keeps the same ledger (no data loss on on -> open).
			expect(mode.activityLedger?.snapshot().stations.shell.running).toBe(1);

			mode.settings.set("activityMap.mode", "off");
			mode.applyActivityMapMode();
			expect(mode.activityLedger).toBeUndefined();
			expect(split.pane).toBeNull();
		});
	});

	describe("IRC mutual exclusion and reset", () => {
		beforeEach(() => {
			mode.settings.set("irc.enabled", true);
			mode.settings.set("irc.sidebar.enabled", true);
		});

		it("opening one side pane closes the other; panelVisible tracks IRC only", async () => {
			await mode.init();
			const split = getSplitView(mode);

			mode.toggleIrcSidebar();
			expect(split.pane).toBeInstanceOf(IrcSidebarPane);
			expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(true);

			mode.toggleActivityMap();
			expect(split.pane).toBeInstanceOf(ActivityMapPane);
			expect(mode.captureIrcArrivalSnapshot()).toMatchObject({ panelVisible: false, panelRequestedVisible: false });

			mode.toggleIrcSidebar();
			expect(split.pane).toBeInstanceOf(IrcSidebarPane);
			expect(mode.isActivityMapEffective()).toBe(false);
			expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(true);
		});

		it("reset clears the ledger and keeps the activity map open", async () => {
			await mode.init();
			mode.toggleActivityMap();
			await emit(bashStart("reset-1"));
			expect(mode.activityLedger?.snapshot().runningCount).toBe(1);
			const requestRender = vi.spyOn(mode.ui, "requestRender").mockImplementation(() => {});

			mode.resetSidePaneSession();

			expect(mode.activityLedger?.snapshot().runningCount).toBe(0);
			expect(mode.activityLedger?.snapshot().stations.shell.total).toBe(0);
			expect(getSplitView(mode).pane).toBeInstanceOf(ActivityMapPane);
			expect(requestRender).toHaveBeenCalled();
		});

		it("reset closes an open IRC sidebar", async () => {
			await mode.init();
			mode.toggleIrcSidebar();
			mode.resetSidePaneSession();
			expect(getSplitView(mode).pane).toBeNull();
		});
	});
});
