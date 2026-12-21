import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type Component, Container, TUI } from "@sayknow-cli/tui";
import { VirtualTerminal } from "./virtual-terminal";

class CountingLines implements Component {
	renders = 0;
	#lines: string[];

	constructor(lines: string[]) {
		this.#lines = [...lines];
	}

	invalidate(): void {}

	render(width: number): string[] {
		this.renders++;
		return this.#lines.map(line => line.slice(0, width));
	}
}

class ThrowingComponent implements Component {
	renders = 0;

	invalidate(): void {}

	render(): string[] {
		this.renders++;
		throw new Error("sibling exploded");
	}
}

/** Measures rows below `target` (itself by default) while rendering, like the side-pane host does. */
class Probe implements Component {
	measurements: Array<number | undefined> = [];
	target: Component = this;
	readonly #tui: TUI;
	readonly #measureTwice: boolean;

	constructor(tui: TUI, measureTwice = false) {
		this.#tui = tui;
		this.#measureTwice = measureTwice;
	}

	invalidate(): void {}

	render(): string[] {
		this.measurements.push(this.#tui.measureFrameRowsAfter(this.target));
		if (this.#measureTwice) this.measurements.push(this.#tui.measureFrameRowsAfter(this.target));
		return ["probe"];
	}
}

async function settle(term: VirtualTerminal): Promise<void> {
	await new Promise<void>(resolve => process.nextTick(resolve));
	await Bun.sleep(1);
	await term.flush();
}

describe("TUI.measureFrameRowsAfter", () => {
	let monotonicNow = 0;

	beforeEach(() => {
		monotonicNow = 0;
		vi.spyOn(performance, "now").mockImplementation(() => {
			monotonicNow += 20;
			return monotonicNow;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns undefined outside a frame and for non-direct children", async () => {
		const term = new VirtualTerminal(40, 10);
		const tui = new TUI(term);
		const nested = new CountingLines(["nested"]);
		const wrapper = new Container();
		wrapper.addChild(nested);
		const probe = new Probe(tui);
		probe.target = nested;
		tui.addChild(wrapper);
		tui.addChild(probe);
		tui.addChild(new CountingLines(["below"]));
		try {
			expect(tui.measureFrameRowsAfter(wrapper)).toBeUndefined();
			tui.start();
			await settle(term);
			expect(probe.measurements.length).toBeGreaterThan(0);
			expect(probe.measurements.every(value => value === undefined)).toBe(true);
			expect(tui.measureFrameRowsAfter(probe)).toBeUndefined();
		} finally {
			tui.stop();
		}
	});

	it("renders each later sibling exactly once per frame and reuses it in the child loop", async () => {
		const term = new VirtualTerminal(40, 12);
		const tui = new TUI(term);
		const before = new CountingLines(["before"]);
		const probe = new Probe(tui, true);
		const first = new CountingLines(["first-a", "first-b"]);
		const second = new CountingLines(["second-a", "second-b", "second-c"]);
		tui.addChild(before);
		tui.addChild(probe);
		tui.addChild(first);
		tui.addChild(second);
		try {
			tui.start();
			await settle(term);
			for (let frame = 0; frame < 3; frame++) {
				tui.requestRender();
				await settle(term);
			}
			const frames = probe.measurements.length / 2;
			expect(frames).toBeGreaterThanOrEqual(4);
			expect(probe.measurements.every(value => value === 5)).toBe(true);
			expect(before.renders).toBe(frames);
			expect(first.renders).toBe(frames);
			expect(second.renders).toBe(frames);
			expect(term.getViewport().slice(0, 7)).toEqual([
				"before",
				"probe",
				"first-a",
				"first-b",
				"second-a",
				"second-b",
				"second-c",
			]);
		} finally {
			tui.stop();
		}
	});

	it("isolates a throwing sibling as one fallback row, rendered once per frame", async () => {
		const term = new VirtualTerminal(40, 10);
		const tui = new TUI(term);
		const probe = new Probe(tui);
		const throwing = new ThrowingComponent();
		const after = new CountingLines(["after"]);
		tui.addChild(probe);
		tui.addChild(throwing);
		tui.addChild(after);
		try {
			tui.start();
			await settle(term);
			const frames = probe.measurements.length;
			expect(frames).toBeGreaterThan(0);
			expect(probe.measurements.every(value => value === 2)).toBe(true);
			expect(throwing.renders).toBe(frames);
			expect(after.renders).toBe(frames);
			const viewport = term.getViewport().map(line => line.trimEnd());
			expect(viewport.slice(0, 3)).toEqual(["probe", "[render error: ThrowingComponent]", "after"]);
		} finally {
			tui.stop();
		}
	});

	it("over-estimates (never under-estimates) rows below when the pinned suffix is constrained", async () => {
		const height = 6;
		const term = new VirtualTerminal(40, height);
		const tui = new TUI(term);
		const probe = new Probe(tui);
		const suffixLines = Array.from({ length: 10 }, (_value, index) => `suffix-${index}`);
		const suffix = new CountingLines(suffixLines);
		tui.addChild(new CountingLines(["transcript"]));
		tui.addChild(probe);
		tui.addChild(suffix);
		tui.setBottomPinnedComponent(suffix);
		try {
			tui.start();
			await settle(term);
			const visibleSuffixRows = term.getViewport().filter(line => line.startsWith("suffix-")).length;
			expect(visibleSuffixRows).toBeGreaterThan(0);
			expect(visibleSuffixRows).toBeLessThan(suffixLines.length);
			expect(probe.measurements.at(-1)).toBe(suffixLines.length);
			expect(suffix.renders).toBe(probe.measurements.length);
		} finally {
			tui.stop();
		}
	});
});
