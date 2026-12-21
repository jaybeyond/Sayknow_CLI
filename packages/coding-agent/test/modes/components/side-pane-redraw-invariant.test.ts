import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	__sidePanePerfCounters,
	composeSplitRow,
	computeSidePaneSplitWidths,
	type SidePane,
	type SidePaneHostOptions,
	type SidePaneRenderContext,
	SidePaneSplitViewComponent,
} from "@sayknow-cli/coding-agent/modes/components/side-pane-split";
import { type Component, TUI } from "@sayknow-cli/tui";
import { renderMetrics } from "@sayknow-cli/tui/metrics";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";

/**
 * Row-budget invariant (DESIGN.md "Activity map side pane", AC12/20/21/22): a bounded
 * side pane must never make the TUI fall back to a full redraw that the same split
 * without pane rows would not also take. Deterministic: fixed clock, nextTick-coalesced
 * renders, assertions on structural counters only.
 */

const hostTheme = { fg: (_color: "dim", text: string) => text, boxSharp: { vertical: "|" } };

class Lines implements Component {
	renders = 0;
	lines: string[];

	constructor(lines: string[]) {
		this.lines = [...lines];
	}

	invalidate(): void {}

	render(width: number): string[] {
		this.renders++;
		return this.lines.map(line => line.slice(0, width));
	}
}

class ThrowingLines implements Component {
	renders = 0;

	invalidate(): void {}

	render(): string[] {
		this.renders++;
		throw new Error("suffix sibling exploded");
	}
}

type PaneKind = "respecting" | "zero" | "ignoring" | "unbounded";

/** Fake pane whose every row changes on each tick, so any pane row above the viewport forces a redraw. */
class FakePane implements SidePane {
	readonly bounded: boolean;
	readonly kind: PaneKind;
	tick = 0;
	budgets: number[] = [];
	readonly #naturalRows: number;

	constructor(kind: PaneKind, naturalRows: number) {
		this.kind = kind;
		this.bounded = kind !== "unbounded";
		this.#naturalRows = naturalRows;
	}

	render(width: number, ctx: SidePaneRenderContext): string[] {
		this.budgets.push(ctx.rowBudget);
		if (this.kind === "zero") return [];
		const rows = this.kind === "respecting" ? Math.min(ctx.rowBudget, this.#naturalRows) : this.#naturalRows;
		return Array.from({ length: rows }, (_value, index) => `p${this.tick}r${index}`.slice(0, width));
	}
}

interface Harness {
	term: VirtualTerminal;
	tui: TUI;
	split: SidePaneSplitViewComponent;
	pane: FakePane;
	transcript: Lines;
	loader: Lines;
	selector: Lines;
	status: Lines;
	editor: Lines;
	below: Lines;
	/** Frames whose split output length differed from the transcript row count (AC12e). */
	rowCountMismatches: number;
}

async function settle(term: VirtualTerminal): Promise<void> {
	await new Promise<void>(resolve => process.nextTick(resolve));
	await Bun.sleep(1);
	await term.flush();
}

async function createHarness(
	kind: PaneKind,
	columns: number,
	rows: number,
	transcriptRows: number,
	options?: SidePaneHostOptions,
): Promise<Harness> {
	const term = new VirtualTerminal(columns, rows, { isProcessTerminal: true });
	const tui = new TUI(term);
	const transcript = new Lines(Array.from({ length: transcriptRows }, (_value, index) => `t${index}`));
	const pane = new FakePane(kind, rows + 10);
	const split: SidePaneSplitViewComponent = new SidePaneSplitViewComponent(
		transcript,
		hostTheme,
		options ?? {
			getRowsBelow: () => tui.measureFrameRowsAfter(split),
			getTerminalRows: () => term.rows,
		},
	);
	split.setPane(pane);
	const loader = new Lines([]);
	const selector = new Lines([]);
	const status = new Lines(["status"]);
	const editor = new Lines(["> editor"]);
	const below = new Lines(["below"]);
	const harness: Harness = {
		term,
		tui,
		split,
		pane,
		transcript,
		loader,
		selector,
		status,
		editor,
		below,
		rowCountMismatches: 0,
	};
	const render = split.renderWithViewportAnchors.bind(split);
	vi.spyOn(split, "renderWithViewportAnchors").mockImplementation(width => {
		const transcriptRendersBefore = transcript.renders;
		const rendered = render(width);
		if (transcript.renders !== transcriptRendersBefore && rendered.lines.length !== transcript.lines.length)
			harness.rowCountMismatches++;
		return rendered;
	});
	tui.addChild(split);
	tui.setViewportAnchorComponent(split);
	tui.addChild(loader);
	tui.addChild(selector);
	tui.addChild(status);
	tui.addChild(editor);
	tui.addChild(below);
	tui.setBottomPinnedComponent(status);
	tui.start();
	await settle(term);
	return harness;
}

async function step(harness: Harness, mutate: () => void = () => {}): Promise<void> {
	harness.pane.tick++;
	mutate();
	harness.tui.requestRender();
	await settle(harness.term);
}

function firstChangedRedraws(): number {
	return renderMetrics.snapshot().fullRedrawCauses["firstChanged < viewportTop"] ?? 0;
}

async function appendBurst(harness: Harness, events: number): Promise<{ fullRedraws: number; causes: number }> {
	const baseRedraws = harness.tui.fullRedraws;
	const baseCauses = firstChangedRedraws();
	for (let event = 0; event < events; event++) {
		// Tool events alternate between appending a transcript row and only updating the pane.
		await step(harness, () => {
			if (event % 2 === 0) harness.transcript.lines.push(`event ${event}`);
		});
	}
	return { fullRedraws: harness.tui.fullRedraws - baseRedraws, causes: firstChangedRedraws() - baseCauses };
}

interface FrameKind {
	name: string;
	setup(harness: Harness): void;
	act(harness: Harness): void;
}

const FRAME_KINDS: FrameKind[] = [
	{
		name: "rowsBelow grows (editor 1 -> 5 rows)",
		setup: () => {},
		act: h => {
			h.editor.lines = ["> l1", "l2", "l3", "l4", "l5"];
		},
	},
	{
		name: "rowsBelow shrinks (multi-line editor -> 1 row)",
		setup: h => {
			h.editor.lines = ["> l1", "l2", "l3", "l4", "l5"];
		},
		act: h => {
			h.editor.lines = ["> l1"];
		},
	},
	{
		name: "rowsBelow shrinks (selector closes)",
		setup: h => {
			h.selector.lines = Array.from({ length: 8 }, (_value, index) => `option ${index}`);
		},
		act: h => {
			h.selector.lines = [];
		},
	},
	{
		name: "rowsBelow shrinks (loader removed)",
		setup: h => {
			h.loader.lines = ["Working..."];
		},
		act: h => {
			h.loader.lines = [];
		},
	},
	{
		name: "transcript shrinks (tool preview collapses)",
		setup: h => {
			for (let index = 0; index < 12; index++) h.transcript.lines.push(`preview ${index}`);
		},
		act: h => {
			h.transcript.lines.splice(-12, 12, "preview (collapsed)");
		},
	},
	{
		name: "total rows drop below the terminal",
		setup: () => {},
		act: h => {
			h.transcript.lines = h.transcript.lines.slice(0, 4);
		},
	},
];

async function frameKindRedraws(kind: PaneKind, frame: FrameKind, columns: number, rows: number): Promise<number> {
	const harness = await createHarness(kind, columns, rows, 60);
	try {
		await step(harness, () => frame.setup(harness));
		await step(harness);
		const base = harness.tui.fullRedraws;
		await step(harness, () => frame.act(harness));
		await step(harness);
		await step(harness);
		if (kind !== "unbounded") expect(harness.rowCountMismatches).toBe(0);
		return harness.tui.fullRedraws - base;
	} finally {
		harness.tui.stop();
	}
}

const VIEWPORTS = [
	{ columns: 80, rows: 24 },
	{ columns: 120, rows: 36 },
];
const HOSTS = [
	{ name: "TMUX/STY/ZELLIJ unset", tmux: undefined },
	{ name: "TMUX set", tmux: "/tmp/tmux-test/default,1,0" },
];

describe("side pane row-budget redraw invariant", () => {
	let prevTmux: string | undefined;
	let prevSty: string | undefined;
	let prevZellij: string | undefined;
	let monotonicNow = 0;

	beforeEach(() => {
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
	});

	afterEach(() => {
		vi.restoreAllMocks();
		renderMetrics.disable();
		renderMetrics.reset();
		__sidePanePerfCounters.disable();
		__sidePanePerfCounters.reset();
		if (prevTmux === undefined) delete Bun.env.TMUX;
		else Bun.env.TMUX = prevTmux;
		if (prevSty === undefined) delete Bun.env.STY;
		else Bun.env.STY = prevSty;
		if (prevZellij === undefined) delete Bun.env.ZELLIJ;
		else Bun.env.ZELLIJ = prevZellij;
	});

	for (const host of HOSTS) {
		for (const { columns, rows } of VIEWPORTS) {
			describe(`${host.name}, ${columns}x${rows}`, () => {
				beforeEach(() => {
					if (host.tmux !== undefined) Bun.env.TMUX = host.tmux;
				});

				it("AC12(a)(e): a 200-event append-only burst causes no pane-induced full redraw", async () => {
					const harness = await createHarness("respecting", columns, rows, 5);
					try {
						const burst = await appendBurst(harness, 200);
						expect(burst).toEqual({ fullRedraws: 0, causes: 0 });
						expect(harness.rowCountMismatches).toBe(0);
						expect(__sidePanePerfCounters.budgetViolations).toBe(0);
						expect(Math.max(...harness.pane.budgets)).toBeGreaterThan(0);
						// The pane is visible in the viewport, not just budgeted.
						expect(harness.term.getViewport().some(line => line.includes(`p${harness.pane.tick}r0`))).toBe(true);
					} finally {
						harness.tui.stop();
					}
				});

				it("AC12(c): a budget-ignoring bounded pane is clipped; an unbounded one does force redraws", async () => {
					const ignoring = await createHarness("ignoring", columns, rows, 5);
					try {
						expect(await appendBurst(ignoring, 200)).toEqual({ fullRedraws: 0, causes: 0 });
						expect(ignoring.rowCountMismatches).toBe(0);
						expect(__sidePanePerfCounters.budgetViolations).toBeGreaterThan(0);
					} finally {
						ignoring.tui.stop();
					}

					const unbounded = await createHarness("unbounded", columns, rows, 5);
					try {
						const burst = await appendBurst(unbounded, 200);
						expect(burst.fullRedraws).toBeGreaterThan(0);
						expect(burst.causes).toBeGreaterThan(0);
					} finally {
						unbounded.tui.stop();
					}
				});

				for (const frame of FRAME_KINDS) {
					it(`AC12(b): ${frame.name} redraws exactly like the 0-row control`, async () => {
						const control = await frameKindRedraws("zero", frame, columns, rows);
						expect(await frameKindRedraws("respecting", frame, columns, rows)).toBe(control);
						expect(await frameKindRedraws("ignoring", frame, columns, rows)).toBe(control);
					});
				}
			});
		}
	}

	it("AC21: each suffix sibling renders exactly once per frame; closed or unbounded panes never measure", async () => {
		const harness = await createHarness("respecting", 120, 36, 40);
		try {
			for (let index = 0; index < 5; index++)
				await step(harness, () => harness.transcript.lines.push(`row ${index}`));
			const frames = harness.transcript.renders;
			expect(frames).toBeGreaterThan(5);
			for (const sibling of [harness.loader, harness.selector, harness.status, harness.editor, harness.below]) {
				expect(sibling.renders).toBe(frames);
			}
			expect(__sidePanePerfCounters.rowsBelowMeasurements).toBe(frames);

			const measurementsBefore = __sidePanePerfCounters.rowsBelowMeasurements;
			harness.split.setPane(null);
			await step(harness);
			harness.split.setPane(new FakePane("unbounded", 5));
			await step(harness);
			expect(__sidePanePerfCounters.rowsBelowMeasurements).toBe(measurementsBefore);
		} finally {
			harness.tui.stop();
		}
	});

	it("AC22(i): a throwing suffix sibling still draws; the budget counts its fallback row", async () => {
		const harness = await createHarness("respecting", 120, 36, 40);
		const throwing = new ThrowingLines();
		try {
			harness.tui.addChild(throwing);
			await step(harness);
			// Suffix: status + editor + below + fallback row = 4 rows; budget = 36 - 4 - 1.
			expect(harness.pane.budgets.at(-1)).toBe(31);
			expect(throwing.renders).toBe(1);
			expect(harness.term.getViewport().some(line => line.includes("[render error: ThrowingLines]"))).toBe(true);
			expect(__sidePanePerfCounters.budgetUnknown).toBe(0);
		} finally {
			harness.tui.stop();
		}
	});

	it("AC22(iii): an unknown rows-below measurement gives the pane zero rows", async () => {
		const harness = await createHarness("ignoring", 120, 36, 40, {
			getRowsBelow: () => undefined,
			getTerminalRows: () => 36,
		});
		try {
			await step(harness);
			expect(harness.pane.budgets.every(budget => budget === 0)).toBe(true);
			expect(__sidePanePerfCounters.budgetUnknown).toBe(harness.pane.budgets.length);
			expect(harness.term.getViewport().some(line => /p\d+r0/.test(line))).toBe(false);
			expect(harness.rowCountMismatches).toBe(0);
		} finally {
			harness.tui.stop();
		}
	});

	describe("AC20: host composition is bounded by changed rows", () => {
		const columns = 120;
		const terminalRows = 36;
		const rowsBelow = 3;

		function measure(transcriptRows: number): { rerender: number; append: number; paneRows: number } {
			const transcript = new Lines(Array.from({ length: transcriptRows }, (_value, index) => `t${index}`));
			const pane = new FakePane("respecting", 25);
			const split = new SidePaneSplitViewComponent(transcript, hostTheme, {
				getRowsBelow: () => rowsBelow,
				getTerminalRows: () => terminalRows,
			});
			split.setPane(pane);
			const { leftWidth, rightWidth } = computeSidePaneSplitWidths(columns);
			const baseline = (): string[] => {
				const paneLines = pane.render(rightWidth, { rowBudget: terminalRows - rowsBelow - 1, terminalRows });
				const offset = transcript.lines.length - paneLines.length;
				return transcript.lines.map((line, index) =>
					composeSplitRow(line, paneLines[index - offset] ?? "", leftWidth, rightWidth, " | "),
				);
			};

			split.render(columns);
			let before = __sidePanePerfCounters.rowsRecomposed;
			expect(split.render(columns)).toEqual(baseline());
			const rerender = __sidePanePerfCounters.rowsRecomposed - before;

			transcript.lines.push("appended");
			before = __sidePanePerfCounters.rowsRecomposed;
			expect(split.render(columns)).toEqual(baseline());
			return { rerender, append: __sidePanePerfCounters.rowsRecomposed - before, paneRows: 25 };
		}

		it("re-render costs 0, a one-row append costs at most 1 + 2h, independent of transcript length", () => {
			const long = measure(5_000);
			const short = measure(200);
			expect(long.rerender).toBe(0);
			expect(long.append).toBeGreaterThan(0);
			expect(long.append).toBeLessThanOrEqual(1 + 2 * long.paneRows);
			expect(long).toEqual(short);
		});
	});
});
