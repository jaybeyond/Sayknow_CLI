import {
	type Component,
	padding,
	renderComponentWithViewportAnchors,
	TERMINAL,
	truncateToWidth,
	type ViewportAnchorProvider,
	type ViewportAnchorRender,
	visibleWidth,
	withTerminalGraphicsFallback,
} from "@sayknow-cli/tui";

const SIDE_PANE_WIDTH_RATIO = 0.3;
const SIDE_PANE_MIN_WIDTH = 30;
const SIDE_PANE_SEPARATOR_WIDTH = 3;

/** Shown instead of SIXEL output while a side pane is visible (SIXEL cannot be clipped to the transcript column). */
export const SIXEL_FALLBACK_PLACEHOLDER = "[SIXEL image hidden while a side pane is visible]";

export interface SidePaneRenderContext {
	readonly rowBudget: number;
	readonly terminalRows: number;
}

export interface SidePane {
	/** true: the host clips to the viewport/row-neutral budget and measures rows below. false: unbounded (IRC). */
	readonly bounded: boolean;
	render(width: number, ctx: SidePaneRenderContext): string[];
}

export interface SidePaneHostOptions {
	/** Rows occupied this frame by siblings rendered after the split view. undefined = unknown. */
	readonly getRowsBelow?: () => number | undefined;
	readonly getTerminalRows?: () => number;
}

export interface SidePaneHostTheme {
	fg(color: "dim", text: string): string;
	readonly boxSharp: { readonly vertical: string };
}
export type SidePaneHostThemeSource = SidePaneHostTheme | (() => SidePaneHostTheme);

export const __sidePanePerfCounters = {
	enabled: false,
	rowsRecomposed: 0,
	rowsBelowMeasurements: 0,
	budgetViolations: 0,
	budgetUnknown: 0,
	snapshot() {
		return {
			rowsRecomposed: this.rowsRecomposed,
			rowsBelowMeasurements: this.rowsBelowMeasurements,
			budgetViolations: this.budgetViolations,
			budgetUnknown: this.budgetUnknown,
		};
	},
	enable(): void {
		this.enabled = true;
	},
	disable(): void {
		this.enabled = false;
	},
	reset(): void {
		this.rowsRecomposed = 0;
		this.rowsBelowMeasurements = 0;
		this.budgetViolations = 0;
		this.budgetUnknown = 0;
	},
};

/** Computes transcript/side-pane widths while preserving at least half the terminal for the transcript. */
export function computeSidePaneSplitWidths(width: number): {
	leftWidth: number;
	separatorWidth: number;
	rightWidth: number;
} {
	const normalizedWidth = Math.max(0, Math.floor(width));
	const transcriptFloor = Math.floor(normalizedWidth * 0.5);
	const preferredPane = Math.max(SIDE_PANE_MIN_WIDTH, Math.floor(normalizedWidth * SIDE_PANE_WIDTH_RATIO));
	const paneWidth = Math.max(
		0,
		Math.min(preferredPane, normalizedWidth - SIDE_PANE_SEPARATOR_WIDTH - transcriptFloor),
	);
	if (paneWidth < SIDE_PANE_MIN_WIDTH) return { leftWidth: normalizedWidth, separatorWidth: 0, rightWidth: 0 };
	return {
		leftWidth: normalizedWidth - SIDE_PANE_SEPARATOR_WIDTH - paneWidth,
		separatorWidth: SIDE_PANE_SEPARATOR_WIDTH,
		rightWidth: paneWidth,
	};
}

/** Composes one split row from a raw transcript row and a raw side-pane row. Pure apart from TERMINAL.imageProtocol. */
export function composeSplitRow(
	leftRaw: string,
	right: string,
	leftWidth: number,
	rightWidth: number,
	separator: string,
): string {
	const clippedRight = truncateToWidth(right, rightWidth);
	if (TERMINAL.isImageLine(leftRaw)) return leftRaw + padding(leftWidth) + separator + clippedRight;
	const left = truncateToWidth(leftRaw, leftWidth);
	return left + padding(Math.max(0, leftWidth - visibleWidth(left))) + separator + clippedRight;
}

interface RowMemo {
	leftWidth: number;
	rightWidth: number;
	separator: string;
	imageProtocol: typeof TERMINAL.imageProtocol;
	/** Indexed by transcript row index. */
	left: string[];
	right: string[];
	composed: string[];
}

/** Transcript with one optional right-hand side pane (IRC history or activity map). */
export class SidePaneSplitViewComponent implements ViewportAnchorProvider {
	#pane: SidePane | null = null;
	#rowMemo: RowMemo | undefined;
	readonly #leftPane: Component;
	readonly #theme: SidePaneHostThemeSource;
	readonly #options: SidePaneHostOptions;

	constructor(leftPane: Component, theme: SidePaneHostThemeSource, options: SidePaneHostOptions = {}) {
		this.#leftPane = leftPane;
		this.#theme = theme;
		this.#options = options;
	}

	get pane(): SidePane | null {
		return this.#pane;
	}

	/** True when a pane is attached, regardless of terminal width. */
	get visible(): boolean {
		return this.#pane !== null;
	}

	effectivePaneVisible(width = process.stdout.columns ?? 0): boolean {
		return this.#pane !== null && computeSidePaneSplitWidths(width).rightWidth > 0;
	}

	/** Width the transcript is rendered at for a given terminal width. */
	transcriptWidth(width: number): number {
		return this.effectivePaneVisible(width) ? computeSidePaneSplitWidths(width).leftWidth : width;
	}

	setPane(pane: SidePane | null): void {
		if (this.#pane === pane) return;
		this.#pane = pane;
		this.invalidate();
	}

	render(width: number): string[] {
		return this.renderWithViewportAnchors(width).lines;
	}

	#renderPane(pane: SidePane, rightWidth: number, leftRows: number): string[] {
		const terminalRows = this.#options.getTerminalRows?.() ?? 0;
		if (!pane.bounded) return pane.render(rightWidth, { rowBudget: Number.POSITIVE_INFINITY, terminalRows });
		const rowsBelow = this.#options.getRowsBelow?.();
		if (__sidePanePerfCounters.enabled) {
			__sidePanePerfCounters.rowsBelowMeasurements++;
			if (rowsBelow === undefined) __sidePanePerfCounters.budgetUnknown++;
		}
		const viewportBudget = rowsBelow === undefined ? 0 : Math.max(0, terminalRows - rowsBelow - 1);
		const rowBudget = Math.min(viewportBudget, leftRows);
		const lines = pane.render(rightWidth, { rowBudget, terminalRows });
		if (lines.length <= rowBudget) return lines;
		if (__sidePanePerfCounters.enabled) __sidePanePerfCounters.budgetViolations++;
		return lines.slice(0, rowBudget);
	}

	#memoFor(leftWidth: number, rightWidth: number, separator: string): RowMemo {
		const memo = this.#rowMemo;
		const imageProtocol = TERMINAL.imageProtocol;
		if (
			memo?.leftWidth === leftWidth &&
			memo.rightWidth === rightWidth &&
			memo.separator === separator &&
			memo.imageProtocol === imageProtocol
		)
			return memo;
		const fresh: RowMemo = { leftWidth, rightWidth, separator, imageProtocol, left: [], right: [], composed: [] };
		this.#rowMemo = fresh;
		return fresh;
	}

	renderWithViewportAnchors(width: number): ViewportAnchorRender {
		const pane = this.#pane;
		if (!pane) return renderComponentWithViewportAnchors(this.#leftPane, width);
		const { leftWidth, separatorWidth, rightWidth } = computeSidePaneSplitWidths(width);
		if (rightWidth === 0) return renderComponentWithViewportAnchors(this.#leftPane, width);
		const theme = typeof this.#theme === "function" ? this.#theme() : this.#theme;
		const separator = separatorWidth > 0 ? theme.fg("dim", ` ${theme.boxSharp.vertical} `) : "";
		const leftRender = withTerminalGraphicsFallback(
			() => renderComponentWithViewportAnchors(this.#leftPane, leftWidth),
			{ allowCursorNeutralImages: true },
		);
		const rightLines = this.#renderPane(pane, rightWidth, leftRender.lines.length);
		const memo = this.#memoFor(leftWidth, rightWidth, separator);
		const lineCount = Math.max(leftRender.lines.length, rightLines.length);
		const lines: string[] = [];
		const anchors: ViewportAnchorRender["anchors"] = [];
		const leftOffset = lineCount - leftRender.lines.length;
		const rightOffset = lineCount - rightLines.length;
		for (let index = 0; index < lineCount; index++) {
			const leftIndex = index - leftOffset;
			const right = rightLines[index - rightOffset] ?? "";
			if (leftIndex < 0) {
				// Pane taller than the transcript: these rows are not memoized.
				if (__sidePanePerfCounters.enabled) __sidePanePerfCounters.rowsRecomposed++;
				lines.push(composeSplitRow("", right, leftWidth, rightWidth, separator));
				anchors.push(null);
				continue;
			}
			const leftRaw = leftRender.lines[leftIndex];
			if (memo.left[leftIndex] === leftRaw && memo.right[leftIndex] === right) {
				lines.push(memo.composed[leftIndex]);
			} else {
				if (__sidePanePerfCounters.enabled) __sidePanePerfCounters.rowsRecomposed++;
				const composed = composeSplitRow(leftRaw, right, leftWidth, rightWidth, separator);
				memo.left[leftIndex] = leftRaw;
				memo.right[leftIndex] = right;
				memo.composed[leftIndex] = composed;
				lines.push(composed);
			}
			anchors.push(leftRender.anchors[leftIndex] ?? null);
		}
		const leftRows = leftRender.lines.length;
		memo.left.length = Math.min(memo.left.length, leftRows);
		memo.right.length = Math.min(memo.right.length, leftRows);
		memo.composed.length = Math.min(memo.composed.length, leftRows);
		return { lines, anchors };
	}

	invalidate(): void {
		this.#rowMemo = undefined;
		this.#leftPane.invalidate?.();
	}
}
