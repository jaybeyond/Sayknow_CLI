import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@sayknow-cli/agent-core";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@sayknow-cli/coding-agent/config/settings";
import { IrcSidebarPane } from "@sayknow-cli/coding-agent/modes/components/irc-sidebar";
import {
	__sidePanePerfCounters,
	composeSplitRow,
	computeSidePaneSplitWidths,
	type SidePane,
	type SidePaneRenderContext,
	SidePaneSplitViewComponent,
} from "@sayknow-cli/coding-agent/modes/components/side-pane-split";
import { InteractiveMode } from "@sayknow-cli/coding-agent/modes/interactive-mode";
import { IrcObservationLedger } from "@sayknow-cli/coding-agent/modes/irc-observation-ledger";
import { initTheme } from "@sayknow-cli/coding-agent/modes/theme/theme";
import { AgentSession } from "@sayknow-cli/coding-agent/session/agent-session";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import { SessionManager } from "@sayknow-cli/coding-agent/session/session-manager";
import type { Component } from "@sayknow-cli/tui";
import { TempDir } from "@sayknow-cli/utils";

const hostTheme = {
	fg: (_color: "dim", text: string) => `\x1b[2m${text}\x1b[22m`,
	boxSharp: { vertical: "│" },
};
const SEPARATOR = hostTheme.fg("dim", ` ${hostTheme.boxSharp.vertical} `);

class MutableLeft implements Component {
	lines: string[] = [];
	invalidations = 0;
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {
		this.invalidations++;
	}
}

class FakePane implements SidePane {
	readonly bounded = false;
	lines: string[] = [];
	render(_width: number, _ctx: SidePaneRenderContext): string[] {
		return this.lines;
	}
}

/** Un-memoized reference: the pre-refactor composition loop (bottom-aligned, transcript-driven anchors aside). */
function referenceCompose(left: readonly string[], right: readonly string[], width: number): string[] {
	const { leftWidth, rightWidth } = computeSidePaneSplitWidths(width);
	const lineCount = Math.max(left.length, right.length);
	const leftOffset = lineCount - left.length;
	const rightOffset = lineCount - right.length;
	const out: string[] = [];
	for (let index = 0; index < lineCount; index++) {
		out.push(
			composeSplitRow(
				left[index - leftOffset] ?? "",
				right[index - rightOffset] ?? "",
				leftWidth,
				rightWidth,
				SEPARATOR,
			),
		);
	}
	return out;
}

/** Deterministic xorshift PRNG so failures reproduce. */
function prng(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}

const SAMPLES = [
	"",
	"plain transcript row",
	"\x1b[31mred\x1b[0m row with ansi",
	"한국어 넓은 글자가 섞인 행입니다 한국어 넓은 글자",
	"x".repeat(140),
	"tab\tseparated",
	"emoji 👩🏽‍💻 row",
];

describe("computeSidePaneSplitWidths", () => {
	it("hides the pane below 65 columns and keeps the transcript at least half the width", () => {
		expect(computeSidePaneSplitWidths(0)).toEqual({ leftWidth: 0, separatorWidth: 0, rightWidth: 0 });
		expect(computeSidePaneSplitWidths(64)).toEqual({ leftWidth: 64, separatorWidth: 0, rightWidth: 0 });
		expect(computeSidePaneSplitWidths(65)).toEqual({ leftWidth: 32, separatorWidth: 3, rightWidth: 30 });
		expect(computeSidePaneSplitWidths(100)).toEqual({ leftWidth: 67, separatorWidth: 3, rightWidth: 30 });
		expect(computeSidePaneSplitWidths(200)).toEqual({ leftWidth: 137, separatorWidth: 3, rightWidth: 60 });
		expect(computeSidePaneSplitWidths(120.9)).toEqual(computeSidePaneSplitWidths(120));
	});
});

describe("SidePaneSplitViewComponent", () => {
	beforeEach(() => {
		__sidePanePerfCounters.reset();
		__sidePanePerfCounters.enable();
	});
	afterEach(() => {
		__sidePanePerfCounters.disable();
		__sidePanePerfCounters.reset();
	});

	it("tracks the attached pane and only reports it effective when the width allows a pane", () => {
		const split = new SidePaneSplitViewComponent(new MutableLeft(), hostTheme);
		const pane = new FakePane();
		expect(split.pane).toBeNull();
		expect(split.visible).toBe(false);
		expect(split.effectivePaneVisible(120)).toBe(false);
		expect(split.transcriptWidth(120)).toBe(120);

		split.setPane(pane);
		expect(split.pane).toBe(pane);
		expect(split.visible).toBe(true);
		expect(split.effectivePaneVisible(64)).toBe(false);
		expect(split.transcriptWidth(64)).toBe(64);
		expect(split.effectivePaneVisible(65)).toBe(true);
		expect(split.transcriptWidth(120)).toBe(computeSidePaneSplitWidths(120).leftWidth);

		split.setPane(null);
		expect(split.pane).toBeNull();
		expect(split.visible).toBe(false);
	});

	it("matches the un-memoized composition byte-for-byte across randomized frames", () => {
		const random = prng(0x5eed);
		const pick = () => SAMPLES[Math.floor(random() * SAMPLES.length)];
		const left = new MutableLeft();
		const pane = new FakePane();
		const split = new SidePaneSplitViewComponent(left, hostTheme);
		split.setPane(pane);
		left.lines = Array.from({ length: 12 }, pick);
		pane.lines = Array.from({ length: 4 }, pick);
		for (let frame = 0; frame < 300; frame++) {
			const roll = random();
			if (roll < 0.25) left.lines = [...left.lines, pick()];
			else if (roll < 0.35)
				left.lines = left.lines.slice(0, Math.max(0, left.lines.length - 1 - Math.floor(random() * 3)));
			else if (roll < 0.55) {
				const next = [...left.lines];
				if (next.length > 0) next[Math.floor(random() * next.length)] = pick();
				left.lines = next;
			} else if (roll < 0.7) pane.lines = Array.from({ length: Math.floor(random() * 20) }, pick);
			else if (roll < 0.75) split.invalidate();
			const width = [65, 80, 80, 80, 120, 64][Math.floor(random() * 6)];
			const rendered = split.render(width);
			const expected = width < 65 ? left.lines : referenceCompose(left.lines, pane.lines, width);
			expect(rendered).toEqual(expected);
		}
	});

	it("recomposes nothing for an identical frame and only changed rows for an appended row", () => {
		const left = new MutableLeft();
		const pane = new FakePane();
		const split = new SidePaneSplitViewComponent(left, hostTheme);
		split.setPane(pane);
		left.lines = Array.from({ length: 500 }, (_, index) => `row ${index}`);
		pane.lines = ["title", "a", "b", "c"];

		split.render(100);
		expect(__sidePanePerfCounters.rowsRecomposed).toBe(500);
		__sidePanePerfCounters.reset();
		split.render(100);
		expect(__sidePanePerfCounters.rowsRecomposed).toBe(0);

		left.lines = [...left.lines, "row 500"];
		split.render(100);
		expect(__sidePanePerfCounters.rowsRecomposed).toBeLessThanOrEqual(1 + 2 * pane.lines.length);
		expect(__sidePanePerfCounters.rowsRecomposed).toBeGreaterThan(0);
	});

	it("drops the row memo on width change, pane change, and invalidate()", () => {
		const left = new MutableLeft();
		left.lines = Array.from({ length: 20 }, (_, index) => `row ${index}`);
		const split = new SidePaneSplitViewComponent(left, hostTheme);
		const first = new FakePane();
		first.lines = ["same"];
		const second = new FakePane();
		second.lines = ["same"];
		split.setPane(first);
		split.render(100);

		const recomposedAfter = (action: () => void): number => {
			__sidePanePerfCounters.reset();
			action();
			split.render(100);
			return __sidePanePerfCounters.rowsRecomposed;
		};
		expect(recomposedAfter(() => {})).toBe(0);
		expect(recomposedAfter(() => split.render(120))).toBe(40);
		expect(recomposedAfter(() => split.setPane(second))).toBe(20);
		const invalidationsBefore = left.invalidations;
		expect(recomposedAfter(() => split.invalidate())).toBe(20);
		expect(left.invalidations).toBe(invalidationsBefore + 1);
	});

	it("renders the IRC pane unbounded with no rows-below measurement", () => {
		const ledger = new IrcObservationLedger();
		let measured = 0;
		const split = new SidePaneSplitViewComponent(new MutableLeft(), hostTheme, {
			getRowsBelow: () => {
				measured++;
				return 0;
			},
			getTerminalRows: () => 24,
		});
		const ircPane = new IrcSidebarPane(ledger, { ...hostTheme, fg: (_color, text) => text, bold: text => text });
		expect(ircPane.bounded).toBe(false);
		split.setPane(ircPane);
		split.render(100);
		expect(measured).toBe(0);
		expect(__sidePanePerfCounters.rowsBelowMeasurements).toBe(0);
	});
});

describe("InteractiveMode IRC arrival snapshot", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@side-pane-split-");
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
	});

	afterEach(async () => {
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("reports panelVisible only while the IRC pane is the active side pane", async () => {
		mode.settings.set("irc.enabled", true);
		mode.settings.set("irc.sidebar.enabled", true);
		await mode.init();
		Object.defineProperty(mode.ui.terminal, "columns", { configurable: true, get: () => 120 });
		const split = mode.ui.children.find(
			(child): child is SidePaneSplitViewComponent => child instanceof SidePaneSplitViewComponent,
		);
		if (!split) throw new Error("side pane split view is not registered on the TUI");

		expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(false);
		mode.toggleIrcSidebar();
		expect(split.pane).toBeInstanceOf(IrcSidebarPane);
		expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(true);

		split.setPane(new FakePane());
		expect(split.effectivePaneVisible(120)).toBe(true);
		expect(mode.captureIrcArrivalSnapshot().panelVisible).toBe(false);
	});
});
