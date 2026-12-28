import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@sayknow-cli/agent-core";
import { resetSettingsForTest, Settings, settings } from "@sayknow-cli/coding-agent/config/settings";
import { initTheme } from "@sayknow-cli/coding-agent/modes/theme/theme";
import type { Component, ViewportOutputSource } from "@sayknow-cli/tui";
import { renderMetrics } from "@sayknow-cli/tui/metrics";
import { getProjectDir, setProjectDir, TempDir } from "@sayknow-cli/utils";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";
import { getAntigravityAcpRuntime } from "../../../src/antigravity/acp-runtime";
import { KeybindingsManager } from "../../../src/config/keybindings";
import { ModelRegistry } from "../../../src/config/model-registry";
import { ActivityMapPane } from "../../../src/modes/components/activity-map-pane";
import { __sidePanePerfCounters, SidePaneSplitViewComponent } from "../../../src/modes/components/side-pane-split";
import { WelcomeComponent } from "../../../src/modes/components/welcome";
import { InteractiveMode } from "../../../src/modes/interactive-mode";
import {
	AgentSession,
	type AgentSessionEvent,
	type AgentSessionEventListener,
} from "../../../src/session/agent-session";
import { AuthStorage } from "../../../src/session/auth-storage";
import { SessionManager } from "../../../src/session/session-manager";

/**
 * G2b (AC12 a/b/d, AC13, AC21): the row-budget invariant proven with fake panes in
 * side-pane-redraw-invariant.test.ts must hold for the real `InteractiveMode`, the real
 * activity pane, the real event controller, and the production welcome card.
 * Deterministic: fixed clock, nextTick-coalesced renders, structural counters only.
 */

const NEW_OUTPUT_NOTICE = "New output";

interface Harness {
	mode: InteractiveMode;
	term: VirtualTerminal;
	split: SidePaneSplitViewComponent;
	emit(event: AgentSessionEvent): Promise<void>;
	/** Viewport output sources published to the TUI (sticky-viewport revision feed). */
	outputSources: ViewportOutputSource[];
}

async function settle(term: VirtualTerminal): Promise<void> {
	await new Promise<void>(resolve => process.nextTick(resolve));
	await Bun.sleep(1);
	await term.flush();
}

function firstChangedRedraws(): number {
	return renderMetrics.snapshot().fullRedrawCauses["firstChanged < viewportTop"] ?? 0;
}

const toolStart = (toolCallId: string, toolName: string): AgentSessionEvent => ({
	type: "tool_execution_start",
	toolCallId,
	toolName,
	args: toolName === "bash" ? { command: "bun test" } : { pattern: "x" },
});

const toolEnd = (toolCallId: string, toolName: string): AgentSessionEvent => ({
	type: "tool_execution_end",
	toolCallId,
	toolName,
	result: { content: [{ type: "text", text: "ok" }] },
	isError: false,
});

const userMessage = (text: string): AgentSessionEvent => ({
	type: "message_start",
	message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
});

/** Tools whose finished render is never shorter than the running one: bursts only grow the transcript. */
const APPEND_ONLY_TOOLS = ["bash", "find", "web_fetch"];
/** `grep` finishes one row shorter than it runs, so this mix adds transcript contractions (AC12(b) frame kind). */
const MIXED_TOOLS = ["bash", "grep", "find", "web_fetch"];

/** Two real InteractiveMode runs of 200 settled frames each; the 5s default is too tight under load. */
const BURST_TIMEOUT_MS = 60_000;

const VIEWPORTS = [
	{ columns: 80, rows: 24 },
	{ columns: 120, rows: 36 },
];
const HOSTS = [
	{ name: "TMUX/STY/ZELLIJ unset", tmux: undefined },
	{ name: "TMUX set", tmux: "/tmp/tmux-test/default,1,0" },
];

describe("activity map redraw metrics on the real InteractiveMode (G2b)", () => {
	let tempDir: TempDir;
	let previousProjectDir: string;
	let authStorage: AuthStorage;
	const sessions: AgentSession[] = [];
	const modes: InteractiveMode[] = [];
	let prevTmux: string | undefined;
	let prevSty: string | undefined;
	let prevZellij: string | undefined;
	let monotonicNow = 0;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		previousProjectDir = getProjectDir();
		monotonicNow = 0;
		vi.spyOn(performance, "now").mockImplementation(() => {
			monotonicNow += 20;
			return monotonicNow;
		});
		prevTmux = Bun.env.TMUX;
		prevSty = Bun.env.STY;
		prevZellij = Bun.env.ZELLIJ;
		delete Bun.env.TMUX;
		delete Bun.env.STY;
		delete Bun.env.ZELLIJ;
		renderMetrics.enable();
		renderMetrics.reset();
		__sidePanePerfCounters.enable();
		__sidePanePerfCounters.reset();

		resetSettingsForTest();
		tempDir = TempDir.createSync("@activity-map-redraw-");
		// Keep the checkout's asynchronous PR lookup out of the measured ledger frames.
		setProjectDir(tempDir.path());
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		vi.spyOn(getAntigravityAcpRuntime(), "setUiHooks").mockImplementation(() => {});
		vi.spyOn(KeybindingsManager, "create").mockImplementation(() => KeybindingsManager.inMemory());
	});

	afterEach(async () => {
		setProjectDir(previousProjectDir);
		for (const mode of modes.splice(0)) mode.stop();
		vi.restoreAllMocks();
		renderMetrics.disable();
		renderMetrics.reset();
		__sidePanePerfCounters.disable();
		__sidePanePerfCounters.reset();
		for (const session of sessions.splice(0)) await session.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
		if (prevTmux === undefined) delete Bun.env.TMUX;
		else Bun.env.TMUX = prevTmux;
		if (prevSty === undefined) delete Bun.env.STY;
		else Bun.env.STY = prevSty;
		if (prevZellij === undefined) delete Bun.env.ZELLIJ;
		else Bun.env.ZELLIJ = prevZellij;
	});

	/** Real InteractiveMode rendering into a VirtualTerminal; `welcome` keeps the production launch card. */
	async function createHarness(
		columns: number,
		rows: number,
		options: { welcome: boolean; activity: "open" | "closed" },
	): Promise<Harness> {
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		// One session per mode: two modes on one session would both receive every event.
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		sessions.push(session);
		const mode = new InteractiveMode(session, "test");
		modes.push(mode);
		const term = new VirtualTerminal(columns, rows, { isProcessTerminal: true });
		mode.ui.terminal = term;
		// init() reads startup.* from the global settings, not the session settings.
		settings.set("startup.quiet", !options.welcome);
		mode.settings.set("activityMap.mode", options.activity === "open" ? "open" : "on");
		const listeners: AgentSessionEventListener[] = [];
		const subscribe = session.subscribe.bind(session);
		vi.spyOn(session, "subscribe").mockImplementation(listener => {
			listeners.push(listener);
			return subscribe(listener);
		});
		const outputSources: ViewportOutputSource[] = [];
		const setSource = mode.ui.setViewportOutputSource.bind(mode.ui);
		vi.spyOn(mode.ui, "setViewportOutputSource").mockImplementation(source => {
			if (source) outputSources.push(source);
			setSource(source);
		});
		await mode.init();
		const split = mode.ui.children.find(
			(child): child is SidePaneSplitViewComponent => child instanceof SidePaneSplitViewComponent,
		);
		if (!split) throw new Error("side pane split view is not registered on the TUI");
		expect(split.pane instanceof ActivityMapPane).toBe(options.activity === "open");
		expect(mode.isActivityMapEffective()).toBe(options.activity === "open");
		await settle(term);
		return {
			mode,
			term,
			split,
			outputSources,
			async emit(event) {
				for (const listener of listeners) await listener(event);
				await settle(term);
			},
		};
	}

	/** Lets the welcome intro interval run out: waits until a full tick passes without a frame. */
	async function finishIntro(harness: Harness): Promise<void> {
		let renders = -1;
		for (let tick = 0; tick < 50 && renders !== renderMetrics.snapshot().renderCount; tick++) {
			renders = renderMetrics.snapshot().renderCount;
			await Bun.sleep(80);
			await settle(harness.term);
		}
		expect(renders).toBe(renderMetrics.snapshot().renderCount);
	}

	async function toolBurst(
		harness: Harness,
		events: number,
		prefix: string,
		tools: readonly string[],
	): Promise<{ fullRedraws: number; causes: number }> {
		const baseRedraws = harness.mode.ui.fullRedraws;
		const baseCauses = firstChangedRedraws();
		for (let index = 0; index < events / 2; index++) {
			const name = tools[index % tools.length];
			await harness.emit(toolStart(`${prefix}-${index}`, name));
			await harness.emit(toolEnd(`${prefix}-${index}`, name));
		}
		return { fullRedraws: harness.mode.ui.fullRedraws - baseRedraws, causes: firstChangedRedraws() - baseCauses };
	}

	/** Same burst with the activity pane closed and open; the open run must match the closed control. */
	async function burstAgainstControl(
		columns: number,
		rows: number,
		tools: readonly string[],
	): Promise<{ control: { fullRedraws: number; causes: number }; open: { fullRedraws: number; causes: number } }> {
		const closed = await createHarness(columns, rows, { welcome: false, activity: "closed" });
		const control = await toolBurst(closed, 200, "control", tools);
		closed.mode.stop();
		const harness = await createHarness(columns, rows, { welcome: false, activity: "open" });
		const open = await toolBurst(harness, 200, "open", tools);
		// The real pane reached the viewport (not only budgeted): its last rows sit beside the live tail.
		expect(harness.term.getViewport().some(line => line.includes(" │ "))).toBe(true);
		harness.mode.stop();
		return { control, open };
	}

	for (const host of HOSTS) {
		for (const { columns, rows } of VIEWPORTS) {
			describe(`${host.name}, ${columns}x${rows}`, () => {
				beforeEach(() => {
					if (host.tmux !== undefined) Bun.env.TMUX = host.tmux;
				});

				it(
					"AC12(a): a 200-event append-only tool burst causes no pane-induced full redraw",
					async () => {
						const { control, open } = await burstAgainstControl(columns, rows, APPEND_ONLY_TOOLS);
						expect(open).toEqual({ fullRedraws: 0, causes: 0 });
						expect(open).toEqual(control);
						expect(__sidePanePerfCounters.budgetViolations).toBe(0);
						expect(__sidePanePerfCounters.budgetUnknown).toBe(0);
						expect(__sidePanePerfCounters.rowsBelowMeasurements).toBeGreaterThan(0);
					},
					BURST_TIMEOUT_MS,
				);

				it(
					"AC12(b): a burst with transcript contractions redraws exactly like the closed pane",
					async () => {
						const { control, open } = await burstAgainstControl(columns, rows, MIXED_TOOLS);
						// The contractions are real (grep shrinks on completion) and cost the same with or without the pane.
						expect(control.fullRedraws).toBeGreaterThan(0);
						expect(open).toEqual(control);
						expect(open.causes).toBe(0);
						expect(__sidePanePerfCounters.budgetViolations).toBe(0);
					},
					BURST_TIMEOUT_MS,
				);

				it(
					"AC12(d): the welcome card stays at row 0 and redraws exactly like the closed pane",
					async () => {
						const run = async (activity: "open" | "closed") => {
							const harness = await createHarness(columns, rows, { welcome: true, activity });
							const welcome = harness.mode.ui.children[0];
							if (!(welcome instanceof WelcomeComponent))
								throw new Error("production welcome card is not mounted");
							await finishIntro(harness);
							const base = harness.mode.ui.fullRedraws;
							/** Per checkpoint: the whole card is on screen from viewport row 0, and the committed frame's row total. */
							const checkpoints: Array<{ cardAtTop: boolean; total: number | undefined }> = [];
							const record = () => {
								const card = welcome.render(columns).map(line => Bun.stripANSI(line).trimEnd());
								const viewport = harness.term.getViewport().map(line => line.trimEnd());
								checkpoints.push({
									cardAtTop: card.length > 0 && card.every((line, index) => viewport[index] === line),
									// Short frames are padded up to the terminal rows, so this equals rows iff nothing was pushed off.
									total:
										harness.mode.chatContainer.children.length <= 8
											? renderMetrics.snapshot().lineCounts.rendered?.last
											: undefined,
								});
							};
							record();
							await harness.emit(userMessage("hello"));
							record();
							for (let index = 0; index < 5; index++) {
								const name = APPEND_ONLY_TOOLS[index % APPEND_ONLY_TOOLS.length];
								await harness.emit(
									index % 2 === 0 ? toolStart(`w-${index}`, name) : toolEnd(`w-${index - 1}`, name),
								);
								record();
							}
							const fullRedraws = harness.mode.ui.fullRedraws - base;
							const paneOnScreen = harness.term.getViewport().some(line => line.includes(" │ "));
							harness.mode.stop();
							return { checkpoints, fullRedraws, paneOnScreen };
						};

						const control = await run("closed");
						const open = await run("open");
						expect(open.fullRedraws).toBe(control.fullRedraws);
						expect(control.paneOnScreen).toBe(false);
						expect(open.paneOnScreen).toBe(true);
						expect(open.checkpoints.length).toBe(7);
						expect(open.checkpoints.every(point => point.cardAtTop)).toBe(true);
						const totals = open.checkpoints.flatMap(point => (point.total === undefined ? [] : [point.total]));
						expect(totals.length).toBeGreaterThan(0);
						expect(totals.every(total => total === rows)).toBe(true);
						expect(__sidePanePerfCounters.budgetViolations).toBe(0);
						expect(__sidePanePerfCounters.budgetUnknown).toBe(0);
					},
					BURST_TIMEOUT_MS,
				);
			});
		}
	}

	describe("AC13: render delivery and manual history", () => {
		it(
			"each ledger change commits at most one coalesced frame; pane-only changes render only while the pane is effective",
			async () => {
				const measure = async (activity: "open" | "closed") => {
					const harness = await createHarness(120, 36, { welcome: false, activity });
					const perEvent: number[] = [];
					const paneOnly: number[] = [];
					for (let index = 0; index < 12; index++) {
						const name = MIXED_TOOLS[index % MIXED_TOOLS.length];
						const events =
							index % 3 === 0
								? // End without a start: the handler requests no render, only the ledger changes.
									[toolEnd(`solo-${index}`, name)]
								: [toolStart(`pair-${index}`, name), toolEnd(`pair-${index}`, name)];
						for (const event of events) {
							const before = renderMetrics.snapshot().renderCount;
							await harness.emit(event);
							const delta = renderMetrics.snapshot().renderCount - before;
							perEvent.push(delta);
							if (events.length === 1) paneOnly.push(delta);
						}
					}
					const screen = harness.term.getViewport().join("\n");
					harness.mode.stop();
					return { perEvent, paneOnly, screen };
				};

				const closed = await measure("closed");
				expect(closed.paneOnly.every(delta => delta === 0)).toBe(true);
				const open = await measure("open");
				expect(open.perEvent.every(delta => delta <= 1)).toBe(true);
				expect(open.paneOnly.every(delta => delta === 1)).toBe(true);
				// Completed calls from both paths reached the screen without a loader.
				expect(open.screen).toContain("Shell");
				expect(__sidePanePerfCounters.budgetViolations).toBe(0);
			},
			BURST_TIMEOUT_MS,
		);

		it(
			"manual history: pane-only updates never light New output nor bump the output revision",
			async () => {
				const harness = await createHarness(120, 36, { welcome: false, activity: "open" });
				await toolBurst(harness, 60, "fill", APPEND_ONLY_TOOLS);
				const liveViewport = harness.term.getViewport();
				harness.mode.ui.scrollViewportPages(-1);
				await settle(harness.term);
				const viewportBefore = harness.term.getViewport();
				// Manual history is really engaged: the window moved off the live tail.
				expect(viewportBefore).not.toEqual(liveViewport);
				expect(viewportBefore.some(line => line.includes(NEW_OUTPUT_NOTICE))).toBe(false);

				const sourcesBefore = harness.outputSources.length;
				const revisionBefore = harness.outputSources.at(-1)?.revision;
				const redrawsBefore = harness.mode.ui.fullRedraws;
				const rendersBefore = renderMetrics.snapshot().renderCount;
				const ledger = harness.mode.activityLedger;
				if (!ledger) throw new Error("ledger missing");
				const epochBefore = ledger.mutationEpoch;

				for (let index = 0; index < 6; index++) {
					await harness.emit(toolEnd(`manual-${index}`, MIXED_TOOLS[index % MIXED_TOOLS.length]));
				}

				const ledgerChanges = ledger.mutationEpoch - epochBefore;
				expect(ledgerChanges).toBe(6);
				expect(harness.outputSources.length).toBe(sourcesBefore);
				expect(harness.outputSources.at(-1)?.revision).toBe(revisionBefore);
				expect(harness.term.getViewport().some(line => line.includes(NEW_OUTPUT_NOTICE))).toBe(false);
				expect(harness.mode.ui.fullRedraws).toBe(redrawsBefore);
				expect(renderMetrics.snapshot().renderCount - rendersBefore).toBeLessThanOrEqual(ledgerChanges);
				// Still in manual history: the scrolled-back window did not jump to the live tail.
				expect(harness.term.getViewport()).toEqual(viewportBefore);
				// Positive control: real transcript output in the same manual window does light the notice.
				await harness.emit(toolStart("manual-real", "bash"));
				expect(harness.outputSources.at(-1)?.revision).not.toBe(revisionBefore);
				expect(harness.term.getViewport().some(line => line.includes(NEW_OUTPUT_NOTICE))).toBe(true);
			},
			BURST_TIMEOUT_MS,
		);
	});

	it(
		"AC21: every suffix sibling of the split renders exactly once per frame with the real pane",
		async () => {
			const harness = await createHarness(120, 36, { welcome: false, activity: "open" });
			const splitIndex = harness.mode.ui.children.indexOf(harness.split);
			const suffix: Array<{ child: Component; renders: number }> = harness.mode.ui.children
				.slice(splitIndex + 1)
				.map(child => ({ child, renders: 0 }));
			for (const entry of suffix) {
				const render = entry.child.render.bind(entry.child);
				vi.spyOn(entry.child, "render").mockImplementation(width => {
					entry.renders++;
					return render(width);
				});
			}
			let frames = 0;
			const renderSplit = harness.split.renderWithViewportAnchors.bind(harness.split);
			vi.spyOn(harness.split, "renderWithViewportAnchors").mockImplementation(width => {
				frames++;
				return renderSplit(width);
			});
			await toolBurst(harness, 10, "suffix", APPEND_ONLY_TOOLS);
			expect(frames).toBeGreaterThan(5);
			expect(suffix.length).toBeGreaterThan(0);
			for (const entry of suffix)
				expect({ child: entry.child.constructor.name, renders: entry.renders }).toEqual({
					child: entry.child.constructor.name,
					renders: frames,
				});
		},
		BURST_TIMEOUT_MS,
	);
});
