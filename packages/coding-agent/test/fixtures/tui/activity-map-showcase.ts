import type { AssistantMessage } from "@sayknow-cli/ai";
import { type Component, Container, getSegmenter, Text, TUI, visibleWidth } from "@sayknow-cli/tui";
import chalk from "chalk";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";
import { getLanguage, type Lang, setLanguage } from "../../../src/i18n";
import { ActivityLedger } from "../../../src/modes/activity/activity-ledger";
import {
	type ActivityContextUsage,
	ActivityMapPane,
	type ActivityMapTheme,
	renderActivityPane,
} from "../../../src/modes/components/activity-map-pane";
import { CustomEditor } from "../../../src/modes/components/custom-editor";
import { IrcSidebarPane } from "../../../src/modes/components/irc-sidebar";
import {
	computeSidePaneSplitWidths,
	SIXEL_FALLBACK_PLACEHOLDER,
	type SidePaneHostTheme,
	SidePaneSplitViewComponent,
} from "../../../src/modes/components/side-pane-split";
import { WelcomeComponent } from "../../../src/modes/components/welcome";
import { IrcObservationLedger } from "../../../src/modes/irc-observation-ledger";
import { getEditorTheme, initTheme, theme } from "../../../src/modes/theme/theme";
import type { AgentSessionEvent } from "../../../src/session/agent-session";
import { renderOutputBlock } from "../../../src/tui/output-block";

export type ActivityMapShowcaseMode = "rows" | "map" | "irc" | "none";
export type ActivityMapShowcaseRenderMode = "unicode-color" | "ascii-no-color";
export type ActivityMapShowcaseLocale = Extract<Lang, "en" | "ko" | "ja" | "zh">;
export type ActivityMapShowcaseStateId =
	| "empty-idle"
	| "working-mixed"
	| "concurrent-x3"
	| "error-marked"
	| "error-cleared"
	| "model-change"
	| "context-warning"
	| "context-error"
	| "feed-folded"
	| "feed-running-pinned"
	| "budget-tight"
	| "fresh-session"
	| "irc-exclusive"
	| "narrow-yield"
	| "manual-history"
	| "sixel-hidden";

/** Immutable 39-key visual-QA matrix matching the approved blueprint plan (L651-670) and DESIGN.md. */
export const ACTIVITY_MAP_SHOWCASE_KEYS = [
	// 27 unicode-color/en keys
	"empty-idle/80x24/unicode-color/en",
	"empty-idle/120x36/unicode-color/en",
	"empty-idle/160x48/unicode-color/en",
	"working-mixed/80x24/unicode-color/en",
	"working-mixed/120x36/unicode-color/en",
	"working-mixed/160x48/unicode-color/en",
	"concurrent-x3/80x24/unicode-color/en",
	"concurrent-x3/120x36/unicode-color/en",
	"error-marked/80x24/unicode-color/en",
	"error-marked/120x36/unicode-color/en",
	"error-cleared/120x36/unicode-color/en",
	"model-change/80x24/unicode-color/en",
	"model-change/120x36/unicode-color/en",
	"context-warning/120x36/unicode-color/en",
	"context-error/120x36/unicode-color/en",
	"feed-folded/80x24/unicode-color/en",
	"feed-folded/160x48/unicode-color/en",
	"feed-running-pinned/80x24/unicode-color/en",
	"feed-running-pinned/120x36/unicode-color/en",
	"budget-tight/80x24/unicode-color/en",
	"budget-tight/120x36/unicode-color/en",
	"fresh-session/80x24/unicode-color/en",
	"fresh-session/120x36/unicode-color/en",
	"irc-exclusive/120x36/unicode-color/en",
	"narrow-yield/64x24/unicode-color/en",
	"manual-history/120x36/unicode-color/en",
	"sixel-hidden/120x36/unicode-color/en",
	// 9 locale keys
	"working-mixed/80x24/unicode-color/ko",
	"working-mixed/120x36/unicode-color/ko",
	"working-mixed/80x24/unicode-color/ja",
	"working-mixed/120x36/unicode-color/ja",
	"working-mixed/80x24/unicode-color/zh",
	"working-mixed/120x36/unicode-color/zh",
	"empty-idle/120x36/unicode-color/ko",
	"empty-idle/120x36/unicode-color/ja",
	"empty-idle/120x36/unicode-color/zh",
	// 3 ascii-no-color keys
	"working-mixed/80x24/ascii-no-color/en",
	"working-mixed/120x36/ascii-no-color/en",
	"error-marked/120x36/ascii-no-color/en",
] as const;

export type ActivityMapShowcaseKey = (typeof ACTIVITY_MAP_SHOWCASE_KEYS)[number];

export const ACTIVITY_MAP_SHOWCASE_EXPECTED_MODES: Readonly<Record<ActivityMapShowcaseKey, ActivityMapShowcaseMode>> = {
	"empty-idle/80x24/unicode-color/en": "rows",
	"empty-idle/120x36/unicode-color/en": "map",
	"empty-idle/160x48/unicode-color/en": "map",
	"working-mixed/80x24/unicode-color/en": "rows",
	"working-mixed/120x36/unicode-color/en": "map",
	"working-mixed/160x48/unicode-color/en": "map",
	"concurrent-x3/80x24/unicode-color/en": "rows",
	"concurrent-x3/120x36/unicode-color/en": "map",
	"error-marked/80x24/unicode-color/en": "rows",
	"error-marked/120x36/unicode-color/en": "map",
	"error-cleared/120x36/unicode-color/en": "map",
	"model-change/80x24/unicode-color/en": "rows",
	"model-change/120x36/unicode-color/en": "map",
	"context-warning/120x36/unicode-color/en": "map",
	"context-error/120x36/unicode-color/en": "map",
	"feed-folded/80x24/unicode-color/en": "rows",
	"feed-folded/160x48/unicode-color/en": "map",
	"feed-running-pinned/80x24/unicode-color/en": "rows",
	"feed-running-pinned/120x36/unicode-color/en": "map",
	"budget-tight/80x24/unicode-color/en": "rows",
	"budget-tight/120x36/unicode-color/en": "rows",
	"fresh-session/80x24/unicode-color/en": "rows",
	"fresh-session/120x36/unicode-color/en": "rows",
	"irc-exclusive/120x36/unicode-color/en": "irc",
	"narrow-yield/64x24/unicode-color/en": "none",
	"manual-history/120x36/unicode-color/en": "map",
	"sixel-hidden/120x36/unicode-color/en": "map",
	"working-mixed/80x24/unicode-color/ko": "rows",
	"working-mixed/120x36/unicode-color/ko": "map",
	"working-mixed/80x24/unicode-color/ja": "rows",
	"working-mixed/120x36/unicode-color/ja": "map",
	"working-mixed/80x24/unicode-color/zh": "rows",
	"working-mixed/120x36/unicode-color/zh": "map",
	"empty-idle/120x36/unicode-color/ko": "map",
	"empty-idle/120x36/unicode-color/ja": "map",
	"empty-idle/120x36/unicode-color/zh": "map",
	"working-mixed/80x24/ascii-no-color/en": "rows",
	"working-mixed/120x36/ascii-no-color/en": "map",
	"error-marked/120x36/ascii-no-color/en": "map",
};

export const LOCALIZED_ACTIVITY_TITLES: Readonly<Record<ActivityMapShowcaseLocale, string>> = {
	en: "Activity",
	ko: "활동",
	ja: "アクティビティ",
	zh: "活动",
};

export const LOCALIZED_ACTIVITY_IDLE: Readonly<Record<ActivityMapShowcaseLocale, string>> = {
	en: "Idle",
	ko: "대기 중",
	ja: "待機中",
	zh: "空闲",
};

export const AMBIGUOUS_WIDTH_ASSUMPTION =
	"East Asian Ambiguous glyphs (×, ●, ○, ◆, █, ░, →, ·, box-drawing) are treated as 1 terminal cell, matching the rest of the TUI; terminals configured for 2-cell Ambiguous width should use the ascii symbol preset.";

export interface ActivityMapShowcaseEntry {
	readonly key: ActivityMapShowcaseKey;
	readonly stateId: ActivityMapShowcaseStateId;
	readonly viewport: { readonly id: string; readonly columns: number; readonly rows: number };
	readonly renderMode: ActivityMapShowcaseRenderMode;
	readonly symbols: "unicode" | "ascii";
	readonly color: "color" | "no-color";
	readonly locale: ActivityMapShowcaseLocale;
	readonly expectedMode: ActivityMapShowcaseMode;
}

export const ACTIVITY_MAP_SHOWCASE_ENTRIES: readonly ActivityMapShowcaseEntry[] = ACTIVITY_MAP_SHOWCASE_KEYS.map(
	key => {
		const [stateId, viewportId, renderMode, locale] = key.split("/") as [
			ActivityMapShowcaseStateId,
			string,
			ActivityMapShowcaseRenderMode,
			ActivityMapShowcaseLocale,
		];
		const [columns, rows] = viewportId.split("x").map(Number) as [number, number];
		return {
			key,
			stateId,
			viewport: { id: viewportId, columns, rows },
			renderMode,
			symbols: renderMode === "ascii-no-color" ? "ascii" : "unicode",
			color: renderMode === "ascii-no-color" ? "no-color" : "color",
			locale,
			expectedMode: ACTIVITY_MAP_SHOWCASE_EXPECTED_MODES[key],
		};
	},
);

export interface ActivityMapShowcaseStateMetadata {
	readonly detected_mode: ActivityMapShowcaseMode;
	readonly map_visible: boolean;
	readonly pane_offscreen: boolean;
	readonly rows_below: number;
	readonly row_budget: number;
	readonly pane_row_count: number;
	readonly transcript_rows: number;
	readonly manual_history: boolean;
	readonly manual_notice_visible: boolean;
	readonly manual_historical_rows: readonly string[];
	readonly sixel_placeholder_visible: boolean;
	readonly welcome_visible: boolean;
	readonly offscreen_pane_lines: readonly string[];
}

export interface ActivityMapShowcaseRender {
	readonly terminalText: string;
	readonly terminalAnsiText: string;
	readonly detectedMode: ActivityMapShowcaseMode;
	readonly sourceRevision: string;
	readonly state: ActivityMapShowcaseStateMetadata;
}

export interface MapBlockValidation {
	readonly valid: boolean;
	readonly startRow: number;
	readonly reason?: string;
}

export interface ActivityMapFrameInspection {
	readonly detectedMode: ActivityMapShowcaseMode;
	readonly splitRowCount: number;
	readonly nonBlankRightRowCount: number;
	readonly maxRowWidth: number;
	readonly mapBlock: MapBlockValidation;
	readonly rightSlices: readonly string[];
}

const graphemeSegmenter = getSegmenter();
const WELCOME_RESERVED_CONTAINER_CHILD_LIMIT = 8;
const COMPOSER_RIGHT_GUTTER_WIDTH = 1;
const SIXEL_SAMPLE = "\x1bPq#0;2;0;0;0#1;2;100;100;0#1~~@@vv@@~~@@~~$#2??}}GG}}??}}??-\x1b\\";
const FIXED_TIMESTAMP_MS = 1_700_000_000_000;
const FIXED_IRC_LOCAL_TIMESTAMP_MS = new Date(2026, 0, 1, 9, 15, 0).getTime();

/** Extract terminal cells `[startCell, endCell)` accounting for wide CJK graphemes. */
export function extractCellRange(line: string, startCell: number, endCell: number): string {
	let col = 0;
	let out = "";
	for (const { segment } of graphemeSegmenter.segment(line)) {
		const width = visibleWidth(segment);
		const segEnd = col + width;
		if (segEnd > startCell && col < endCell) {
			out += segment;
		}
		col = segEnd;
		if (col >= endCell) break;
	}
	return out;
}

function splitCells(line: string): string[] {
	return [...graphemeSegmenter.segment(line)].map(part => part.segment);
}

const UNICODE_GLYPHS = new Set(["●", "✕", "○", "·"]);
const ASCII_GLYPHS = new Set(["*", "x", "o", "."]);
const UNICODE_SPOKES = new Set(["──", "━━"]);
const ASCII_SPOKES = new Set(["--", "=="]);
const UNICODE_LEFT_WALLS = new Set(["┤", "┥"]);
const UNICODE_RIGHT_WALLS = new Set(["├", "┝"]);
const CONTEXT_PCT_RE = /^(?: {2}\? {3}| {2}\d% {2}| \d\d% {2}| \d\d\d% )$/;
const UNICODE_BAR_RE = /^[█░]{6}$/;
const ASCII_BAR_RE = /^[#.]{6}$/;
const MAP_STATION_PAIRS: readonly (readonly [string, string])[] = [
	["Files  ", "Memory "],
	["Shell  ", "Agents "],
	["Network", "Skills "],
	["Browser", "Hooks  "],
];

function isValidCountCell(cell: string, align: "left" | "right", isAscii: boolean): boolean {
	if (cell === "   ") return true;
	const trimmed = cell.trim();
	if (trimmed.length === 0 || trimmed.length > 3) return false;
	const expected = align === "right" ? trimmed.padStart(3, " ") : trimmed.padEnd(3, " ");
	if (cell !== expected) return false;
	const times = isAscii ? "x" : "×";
	if (trimmed === "!9+" || trimmed === `${times}9+` || trimmed === "1k+") return true;
	if (/^![1-9]$/.test(trimmed)) return true;
	if (trimmed.startsWith(times) && /^[2-9]$/.test(trimmed.slice(1))) return true;
	return /^[1-9]\d{0,2}$/.test(trimmed);
}

/** Validate the normative 7-row x 36-cell map block column table from DESIGN.md. */
export function validateMapBlock(rightSlices: readonly string[], isAscii: boolean): MapBlockValidation {
	const r1Expected = isAscii ? new Set(["+---+--+"]) : new Set(["┌───┴──┐", "┌───┸──┐"]);
	const r6Expected = isAscii ? "+------+" : "└──────┘";
	const glyphs = isAscii ? ASCII_GLYPHS : UNICODE_GLYPHS;
	const spokes = isAscii ? ASCII_SPOKES : UNICODE_SPOKES;
	const leftWalls = isAscii ? new Set(["|"]) : UNICODE_LEFT_WALLS;
	const rightWalls = isAscii ? new Set(["|"]) : UNICODE_RIGHT_WALLS;
	const barRe = isAscii ? ASCII_BAR_RE : UNICODE_BAR_RE;
	const streamingCore = isAscii ? "  *   " : "  ●   ";

	for (let start = 0; start + 7 <= rightSlices.length; start += 1) {
		const block = rightSlices.slice(start, start + 7);
		const r0Prefix = extractCellRange(block[0]!, 0, 36);
		if (r0Prefix.slice(0, 17) !== "              You") continue;

		// Check fixed 36-cell width and no stretching past col 35 on wider panes.
		for (let offset = 0; offset < 7; offset += 1) {
			const row = block[offset]!;
			const head = extractCellRange(row, 0, 36);
			const tail = extractCellRange(row, 36, visibleWidth(row));
			if (visibleWidth(head) !== 36) {
				return {
					valid: false,
					startRow: start,
					reason: `r${offset}: expected 36 cells, got ${visibleWidth(head)}`,
				};
			}
			if (tail.trim().length > 0) {
				return {
					valid: false,
					startRow: start,
					reason: `r${offset}: map stretched past column 36 (${JSON.stringify(tail)})`,
				};
			}
		}

		// r0: cols 0-9 spaces, 10-16 right-aligned You, 17 space, 18 glyph, 19 space, 20-22 count, 23-35 spaces
		const r0 = splitCells(extractCellRange(block[0]!, 0, 36));
		if (r0.length !== 36) return { valid: false, startRow: start, reason: `r0: expected 36 cells, got ${r0.length}` };
		if (r0.slice(0, 10).join("") !== " ".repeat(10))
			return { valid: false, startRow: start, reason: "r0: cols 0-9 not spaces" };
		if (r0.slice(10, 17).join("") !== "    You")
			return { valid: false, startRow: start, reason: "r0: cols 10-16 not right-aligned You" };
		if (r0[17] !== " ") return { valid: false, startRow: start, reason: "r0: col 17 not space" };
		if (!glyphs.has(r0[18]!))
			return { valid: false, startRow: start, reason: `r0: col 18 invalid glyph ${JSON.stringify(r0[18])}` };
		if (r0[19] !== " ") return { valid: false, startRow: start, reason: "r0: col 19 not space" };
		if (!isValidCountCell(r0.slice(20, 23).join(""), "left", isAscii)) {
			return {
				valid: false,
				startRow: start,
				reason: `r0: cols 20-22 invalid count ${JSON.stringify(r0.slice(20, 23).join(""))}`,
			};
		}
		if (r0.slice(23, 36).join("") !== " ".repeat(13))
			return { valid: false, startRow: start, reason: "r0: cols 23-35 not spaces" };

		// r1: cols 0-13 spaces, 14-21 core top with junction at col 18, 22-35 spaces
		const r1 = splitCells(extractCellRange(block[1]!, 0, 36));
		if (r1.length !== 36) return { valid: false, startRow: start, reason: `r1: expected 36 cells, got ${r1.length}` };
		if (r1.slice(0, 14).join("") !== " ".repeat(14))
			return { valid: false, startRow: start, reason: "r1: cols 0-13 not spaces" };
		if (!r1Expected.has(r1.slice(14, 22).join(""))) {
			return {
				valid: false,
				startRow: start,
				reason: `r1: cols 14-21 invalid core top ${JSON.stringify(r1.slice(14, 22).join(""))}`,
			};
		}
		if (r1.slice(22, 36).join("") !== " ".repeat(14))
			return { valid: false, startRow: start, reason: "r1: cols 22-35 not spaces" };

		// r2-r5: station rows
		for (let i = 0; i < MAP_STATION_PAIRS.length; i += 1) {
			const rowNum = i + 2;
			const [expectedLeft, expectedRight] = MAP_STATION_PAIRS[i]!;
			const cells = splitCells(extractCellRange(block[rowNum]!, 0, 36));
			if (cells.length !== 36) {
				return { valid: false, startRow: start, reason: `r${rowNum}: expected 36 cells, got ${cells.length}` };
			}
			if (cells.slice(0, 7).join("") !== expectedLeft) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: cols 0-6 expected ${JSON.stringify(expectedLeft)}, got ${JSON.stringify(cells.slice(0, 7).join(""))}`,
				};
			}
			if (cells[7] !== " ") return { valid: false, startRow: start, reason: `r${rowNum}: col 7 not space` };
			if (!glyphs.has(cells[8]!)) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: col 8 invalid left glyph ${JSON.stringify(cells[8])}`,
				};
			}
			if (!isValidCountCell(cells.slice(9, 12).join(""), "right", isAscii)) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: cols 9-11 invalid left count ${JSON.stringify(cells.slice(9, 12).join(""))}`,
				};
			}
			if (!spokes.has(cells.slice(12, 14).join(""))) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: cols 12-13 invalid left spoke ${JSON.stringify(cells.slice(12, 14).join(""))}`,
				};
			}
			if (!leftWalls.has(cells[14]!)) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: col 14 invalid left wall ${JSON.stringify(cells[14])}`,
				};
			}
			const core = cells.slice(15, 21).join("");
			if (i === 0 && core !== "Model ") {
				return {
					valid: false,
					startRow: start,
					reason: `r2: cols 15-20 expected "Model ", got ${JSON.stringify(core)}`,
				};
			}
			if (i === 1 && !CONTEXT_PCT_RE.test(core)) {
				return {
					valid: false,
					startRow: start,
					reason: `r3: cols 15-20 invalid context pct ${JSON.stringify(core)}`,
				};
			}
			if (i === 2 && !barRe.test(core)) {
				return {
					valid: false,
					startRow: start,
					reason: `r4: cols 15-20 invalid context bar ${JSON.stringify(core)}`,
				};
			}
			if (i === 3 && core !== streamingCore && core !== "      ") {
				return {
					valid: false,
					startRow: start,
					reason: `r5: cols 15-20 invalid streaming cell ${JSON.stringify(core)}`,
				};
			}
			if (!rightWalls.has(cells[21]!)) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: col 21 invalid right wall ${JSON.stringify(cells[21])}`,
				};
			}
			if (!spokes.has(cells.slice(22, 24).join(""))) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: cols 22-23 invalid right spoke ${JSON.stringify(cells.slice(22, 24).join(""))}`,
				};
			}
			if (!isValidCountCell(cells.slice(24, 27).join(""), "left", isAscii)) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: cols 24-26 invalid right count ${JSON.stringify(cells.slice(24, 27).join(""))}`,
				};
			}
			if (!glyphs.has(cells[27]!)) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: col 27 invalid right glyph ${JSON.stringify(cells[27])}`,
				};
			}
			if (cells[28] !== " ") return { valid: false, startRow: start, reason: `r${rowNum}: col 28 not space` };
			if (cells.slice(29, 36).join("") !== expectedRight) {
				return {
					valid: false,
					startRow: start,
					reason: `r${rowNum}: cols 29-35 expected ${JSON.stringify(expectedRight)}, got ${JSON.stringify(cells.slice(29, 36).join(""))}`,
				};
			}
		}

		// r6: cols 0-13 spaces, 14-21 core bottom, 22-35 spaces
		const r6 = splitCells(extractCellRange(block[6]!, 0, 36));
		if (r6.length !== 36) return { valid: false, startRow: start, reason: `r6: expected 36 cells, got ${r6.length}` };
		if (r6.slice(0, 14).join("") !== " ".repeat(14))
			return { valid: false, startRow: start, reason: "r6: cols 0-13 not spaces" };
		if (r6.slice(14, 22).join("") !== r6Expected) {
			return {
				valid: false,
				startRow: start,
				reason: `r6: cols 14-21 expected ${JSON.stringify(r6Expected)}, got ${JSON.stringify(r6.slice(14, 22).join(""))}`,
			};
		}
		if (r6.slice(22, 36).join("") !== " ".repeat(14))
			return { valid: false, startRow: start, reason: "r6: cols 22-35 not spaces" };

		return { valid: true, startRow: start };
	}

	return { valid: false, startRow: -1, reason: "map block not found" };
}

/** Detect the active side-pane mode and check row widths & map block columns from a plain terminal frame. */
export function inspectActivityMapFrame(
	terminalText: string,
	options: {
		readonly columns: number;
		readonly renderMode: ActivityMapShowcaseRenderMode;
		readonly locale: ActivityMapShowcaseLocale;
		readonly offscreenPaneLines?: readonly string[];
	},
): ActivityMapFrameInspection {
	const rawLines = terminalText.endsWith("\n") ? terminalText.slice(0, -1).split("\n") : terminalText.split("\n");
	let maxRowWidth = 0;
	for (const line of rawLines) {
		const w = visibleWidth(line);
		if (w > maxRowWidth) maxRowWidth = w;
	}

	const isAscii = options.renderMode === "ascii-no-color";
	const { leftWidth, separatorWidth, rightWidth } = computeSidePaneSplitWidths(options.columns);
	if (rightWidth === 0 || separatorWidth === 0) {
		return {
			detectedMode: "none",
			splitRowCount: 0,
			nonBlankRightRowCount: 0,
			maxRowWidth,
			mapBlock: { valid: false, startRow: -1, reason: "narrow terminal yields full width" },
			rightSlices: [],
		};
	}

	const separator = isAscii ? " | " : " │ ";
	const rightSlices: string[] = [];
	for (const line of rawLines) {
		if (extractCellRange(line, leftWidth, leftWidth + separatorWidth) === separator) {
			rightSlices.push(extractCellRange(line, leftWidth + separatorWidth, leftWidth + separatorWidth + rightWidth));
		}
	}

	if (rightSlices.length === 0) {
		return {
			detectedMode: "none",
			splitRowCount: 0,
			nonBlankRightRowCount: 0,
			maxRowWidth,
			mapBlock: { valid: false, startRow: -1, reason: "no split separator rendered" },
			rightSlices,
		};
	}

	const nonBlank = rightSlices.filter(slice => slice.trim().length > 0);
	const visibleMapBlock = validateMapBlock(rightSlices, isAscii);
	if (visibleMapBlock.valid) {
		return {
			detectedMode: "map",
			splitRowCount: rightSlices.length,
			nonBlankRightRowCount: nonBlank.length,
			maxRowWidth,
			mapBlock: visibleMapBlock,
			rightSlices,
		};
	}

	const localizedTitle = LOCALIZED_ACTIVITY_TITLES[options.locale];
	const firstNonBlank = nonBlank[0]?.trim() ?? "";
	const hasIrcHeader = nonBlank.some(slice => /\S+\s+→\s+\S+\s+·\s+(?:\d{2}:\d{2}|--:--)/.test(slice));
	if (hasIrcHeader && !firstNonBlank.startsWith(localizedTitle)) {
		return {
			detectedMode: "irc",
			splitRowCount: rightSlices.length,
			nonBlankRightRowCount: nonBlank.length,
			maxRowWidth,
			mapBlock: visibleMapBlock,
			rightSlices,
		};
	}

	if (nonBlank.length > 0 && firstNonBlank.startsWith(localizedTitle)) {
		return {
			detectedMode: "rows",
			splitRowCount: rightSlices.length,
			nonBlankRightRowCount: nonBlank.length,
			maxRowWidth,
			mapBlock: visibleMapBlock,
			rightSlices,
		};
	}

	// Off-screen pane (e.g., manual-history scrolled above the bottom-aligned pane).
	if (nonBlank.length === 0 && options.offscreenPaneLines && options.offscreenPaneLines.length > 0) {
		const paddedOffscreen = options.offscreenPaneLines.map(line => {
			const w = visibleWidth(line);
			return w < rightWidth ? line + " ".repeat(rightWidth - w) : line;
		});
		const offscreenMap = validateMapBlock(paddedOffscreen, isAscii);
		if (offscreenMap.valid) {
			return {
				detectedMode: "map",
				splitRowCount: rightSlices.length,
				nonBlankRightRowCount: 0,
				maxRowWidth,
				mapBlock: offscreenMap,
				rightSlices,
			};
		}
		if (paddedOffscreen[0]?.trim().startsWith(localizedTitle)) {
			return {
				detectedMode: "rows",
				splitRowCount: rightSlices.length,
				nonBlankRightRowCount: 0,
				maxRowWidth,
				mapBlock: offscreenMap,
				rightSlices,
			};
		}
	}

	return {
		detectedMode: "none",
		splitRowCount: rightSlices.length,
		nonBlankRightRowCount: nonBlank.length,
		maxRowWidth,
		mapBlock: visibleMapBlock,
		rightSlices,
	};
}

// ---------------------------------------------------------------------------
// Scripted session event builders (typed AgentSessionEvent only)
// ---------------------------------------------------------------------------

function makeAssistantMessage(model: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "Completed step." }],
		api: "anthropic-messages",
		provider: "anthropic",
		model,
		stopReason: "stop",
		usage: {
			input: 1200,
			output: 400,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1600,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp,
	};
}

function userMessageEvent(content: string, timestamp: number): AgentSessionEvent {
	return {
		type: "message_start",
		message: { role: "user", content, synthetic: false, timestamp },
	};
}

function assistantStartEvent(model: string, timestamp: number): AgentSessionEvent {
	return { type: "message_start", message: makeAssistantMessage(model, timestamp) };
}

function assistantEndEvent(model: string, timestamp: number): AgentSessionEvent {
	return { type: "message_end", message: makeAssistantMessage(model, timestamp) };
}

function toolStartEvent(toolCallId: string, toolName: string, args: Record<string, unknown> = {}): AgentSessionEvent {
	return { type: "tool_execution_start", toolCallId, toolName, args };
}

function toolEndEvent(toolCallId: string, toolName: string, isError = false): AgentSessionEvent {
	return {
		type: "tool_execution_end",
		toolCallId,
		toolName,
		isError,
		result: { content: [{ type: "text", text: isError ? "error" : "ok" }] },
	};
}

function applyPair(
	ledger: ActivityLedger,
	toolCallId: string,
	toolName: string,
	args: Record<string, unknown> = {},
	isError = false,
): void {
	ledger.applySessionEvent(toolStartEvent(toolCallId, toolName, args));
	ledger.applySessionEvent(toolEndEvent(toolCallId, toolName, isError));
}

function applyWorkingMixedEvents(ledger: ActivityLedger): void {
	let ts = FIXED_TIMESTAMP_MS;
	ledger.applySessionEvent(userMessageEvent("Inspect activity map layout", ts++));
	ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
	applyPair(ledger, "wm-r1", "read", { path: "src/modes/components/activity-map-pane.ts" });
	applyPair(ledger, "wm-r2", "read", { path: "src/modes/components/side-pane-split.ts" });
	applyPair(ledger, "wm-r3", "search", { pattern: "SidePaneSplitViewComponent" });
	applyPair(ledger, "wm-r4", "find", { pattern: "*.ts" });
	applyPair(ledger, "wm-r5", "edit", { path: "src/modes/components/activity-map-pane.ts" });
	applyPair(ledger, "wm-s1", "bash", { command: "bun test ./packages/coding-agent/test/modes/activity" });
	applyPair(ledger, "wm-s2", "bash", { command: "git status" });
	applyPair(ledger, "wm-s3", "bash", { command: "bun run check:types" });
	applyPair(ledger, "wm-n1", "web_search", { query: "xterm headless cell width" });
	applyPair(ledger, "wm-n2", "mcp__docs_lookup", { topic: "tui" });
	applyPair(ledger, "wm-m1", "checkpoint", { label: "pre-edit" });
	applyPair(ledger, "wm-m2", "checkpoint", { label: "post-edit" });
	applyPair(ledger, "wm-k1", "skill", { name: "stageshow" });
	applyPair(ledger, "wm-k2", "skill", { name: "emil-design-eng" });
	applyPair(ledger, "wm-k3", "skill_discovery", { query: "tui" });
	ledger.applySessionEvent(assistantEndEvent("anthropic/claude-sonnet-4-5", ts++));

	ledger.applySessionEvent(userMessageEvent("Run verification and subagents", ts++));
	ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
	for (let i = 1; i <= 5; i += 1) {
		applyPair(ledger, `wm-a${i}`, "task", { role: `worker-${i}` });
	}
	ledger.applySessionEvent(assistantEndEvent("anthropic/claude-sonnet-4-5", ts++));

	ledger.applySessionEvent(userMessageEvent("Keep checking the active run", ts++));
	ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
	// Leave running calls open across Files, Shell (x2), and Agents so the map shows active spokes & concurrency.
	ledger.applySessionEvent(toolStartEvent("wm-live-f1", "edit", { path: "src/modes/components/side-pane-split.ts" }));
	ledger.applySessionEvent(toolStartEvent("wm-live-s1", "bash", { command: "bun test" }));
	ledger.applySessionEvent(toolStartEvent("wm-live-s2", "bash", { command: "git diff" }));
	ledger.applySessionEvent(toolStartEvent("wm-live-a1", "task", { role: "reviewer" }));
}

function applyErrorMarkedEvents(ledger: ActivityLedger): void {
	let ts = FIXED_TIMESTAMP_MS;
	ledger.applySessionEvent(userMessageEvent("Run checks and fetch release notes", ts++));
	ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
	for (let i = 1; i <= 5; i += 1) {
		applyPair(ledger, `em-f${i}`, "read", { path: `src/file-${i}.ts` });
	}
	applyPair(ledger, "em-n0", "web_search", { query: "release notes" });
	applyPair(ledger, "em-n1", "bash", { command: "curl https://api.example.com/status" }, true);
	applyPair(ledger, "em-n2", "bash", { command: "curl https://api.example.com/health" }, true);
	applyPair(ledger, "em-s1", "bash", { command: "bun test" }, true);
	ledger.applySessionEvent(assistantEndEvent("anthropic/claude-sonnet-4-5", ts++));
}

function populateLedgerForState(
	stateId: ActivityMapShowcaseStateId,
	ledger: ActivityLedger,
): ActivityContextUsage | undefined {
	let ts = FIXED_TIMESTAMP_MS;
	switch (stateId) {
		case "empty-idle":
			return undefined;
		case "working-mixed":
		case "budget-tight":
		case "narrow-yield":
		case "manual-history":
		case "sixel-hidden":
			applyWorkingMixedEvents(ledger);
			return { percent: 42, contextWindow: 200_000 };
		case "irc-exclusive":
			applyWorkingMixedEvents(ledger);
			return { percent: 42, contextWindow: 200_000 };
		case "concurrent-x3":
			ledger.applySessionEvent(userMessageEvent("Run parallel shell checks", ts++));
			ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
			applyPair(ledger, "cx-f1", "read", { path: "package.json" });
			applyPair(ledger, "cx-f2", "read", { path: "tsconfig.json" });
			ledger.applySessionEvent(toolStartEvent("cx-s1", "bash", { command: "bun test" }));
			ledger.applySessionEvent(toolStartEvent("cx-s2", "eval", { expression: "1 + 1" }));
			ledger.applySessionEvent(toolStartEvent("cx-s3", "job", { action: "list" }));
			ledger.setActiveSubagentCount(3);
			return { percent: 35, contextWindow: 200_000 };
		case "error-marked":
			applyErrorMarkedEvents(ledger);
			return { percent: 44, contextWindow: 200_000 };
		case "error-cleared":
			applyErrorMarkedEvents(ledger);
			ledger.applySessionEvent(userMessageEvent("Retry after fixing the endpoint", ts + 100));
			return { percent: 45, contextWindow: 200_000 };
		case "model-change":
			ledger.applySessionEvent(userMessageEvent("Switch to a stronger reasoning model", ts++));
			ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
			applyPair(ledger, "mc-f1", "read", { path: "src/modes/components/activity-map-pane.ts" });
			ledger.applySessionEvent(assistantEndEvent("anthropic/claude-sonnet-4-5", ts++));
			ledger.applySessionEvent(assistantStartEvent("anthropic/claude-opus-4-6", ts++));
			applyPair(ledger, "mc-f2", "edit", { path: "src/modes/components/activity-map-pane.ts" });
			ledger.applySessionEvent(assistantEndEvent("anthropic/claude-opus-4-6", ts++));
			ledger.applySessionEvent(assistantStartEvent("openrouter/google/gemini-2.5-pro-preview-06", ts++));
			applyPair(ledger, "mc-s1", "bash", { command: "bun test" });
			ledger.applySessionEvent(assistantEndEvent("openrouter/google/gemini-2.5-pro-preview-06", ts++));
			return { percent: 38, contextWindow: 200_000 };
		case "context-warning":
			ledger.applySessionEvent(userMessageEvent("Continue audit across packages", ts++));
			ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
			for (let i = 1; i <= 5; i += 1) applyPair(ledger, `cw-f${i}`, "read", { path: `src/mod-${i}.ts` });
			applyPair(ledger, "cw-s1", "bash", { command: "bun test" });
			return { percent: 62, contextWindow: 200_000 };
		case "context-error":
			ledger.applySessionEvent(userMessageEvent("Finish final verification pass", ts++));
			ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
			for (let i = 1; i <= 6; i += 1) applyPair(ledger, `ce-f${i}`, "read", { path: `src/mod-${i}.ts` });
			ledger.applySessionEvent({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
			return { percent: 94, contextWindow: 200_000 };
		case "feed-folded":
			ledger.applySessionEvent(userMessageEvent("Batch inspect files and network endpoints", ts++));
			ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
			for (let i = 1; i <= 8; i += 1) {
				applyPair(ledger, `ff-f${i}`, i === 8 ? "edit" : "read", { path: `src/file-${i}.ts` });
			}
			for (let i = 1; i <= 5; i += 1) {
				applyPair(ledger, `ff-s${i}`, "bash", { command: i === 5 ? "git diff" : "bun test" });
			}
			applyPair(ledger, "ff-err", "bash", { command: "curl https://api.example.com/fail" }, true);
			for (let i = 1; i <= 4; i += 1) {
				applyPair(ledger, `ff-n${i}`, i === 4 ? "mcp__docs_search" : "web_search", { query: `q${i}` });
			}
			for (let i = 1; i <= 6; i += 1) {
				applyPair(ledger, `ff-f2-${i}`, i === 6 ? "edit" : "ast_grep", { path: `src/next-${i}.ts` });
			}
			ledger.applySessionEvent(assistantEndEvent("anthropic/claude-sonnet-4-5", ts++));
			return { percent: 31, contextWindow: 200_000 };
		case "feed-running-pinned": {
			ledger.applySessionEvent(userMessageEvent("Keep background workers pinned while reading", ts++));
			ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
			// Start 10 running calls first so they remain pinned at the bottom even after 14 later completions.
			const runningTools: readonly [string, Record<string, unknown>][] = [
				["bash", { command: "bun test" }],
				["task", { role: "audit-1" }],
				["task", { role: "audit-2" }],
				["lsp", { symbol: "ActivityMapPane" }],
				["web_search", { query: "sixel fallback" }],
				["eval", { expression: "check()" }],
				["job", { action: "status" }],
				["browser", { action: "open" }],
				["skill", { name: "stageshow" }],
				["checkpoint", { label: "pinned" }],
			];
			runningTools.forEach(([toolName, args], idx) => {
				ledger.applySessionEvent(toolStartEvent(`frp-run-${idx}`, toolName, args));
			});
			// Interleave 14 completions across alternating stations so they do not fold into one row.
			const alternating: readonly [string, Record<string, unknown>][] = [
				["read", { path: "src/a.ts" }],
				["web_search", { query: "q" }],
				["checkpoint", { label: "c" }],
				["skill", { name: "emil-design-eng" }],
			];
			for (let i = 0; i < 14; i += 1) {
				const [toolName, args] = alternating[i % alternating.length]!;
				applyPair(ledger, `frp-done-${i}`, toolName, args);
			}
			return { percent: 48, contextWindow: 200_000 };
		}
		case "fresh-session":
			ledger.applySessionEvent(userMessageEvent("Check the activity map layout", ts++));
			ledger.applySessionEvent(assistantStartEvent("anthropic/claude-sonnet-4-5", ts++));
			applyPair(ledger, "fs-r1", "read", { path: "src/modes/components/activity-map-pane.ts" });
			ledger.applySessionEvent(assistantEndEvent("anthropic/claude-sonnet-4-5", ts++));
			return { percent: 12, contextWindow: 200_000 };
	}
}

function createNoColorPaneTheme(): ActivityMapTheme & SidePaneHostTheme {
	return {
		fg: (_color, text) => text,
		bold: text => text,
		getSymbolPreset: () => theme.getSymbolPreset(),
		get boxSharp() {
			return theme.boxSharp;
		},
	};
}

function createSixelOutputComponent(): Component {
	return {
		invalidate() {},
		render(width: number): string[] {
			return renderOutputBlock(
				{
					header: "Bash",
					headerMeta: "img2sixel preview.png",
					state: "success",
					sections: [
						{
							label: "Output",
							lines: ["Rendering chart preview:", SIXEL_SAMPLE, "Preview render complete."],
						},
					],
					width,
				},
				theme,
			);
		},
	};
}

function populateTranscript(transcript: Container, entry: ActivityMapShowcaseEntry): void {
	if (entry.stateId === "fresh-session") {
		// Exactly 3 single-line rows even at leftWidth = 47 (80x24) so I2 bounds the pane to 3 rows.
		transcript.addChild(new Text("user: Check the activity map layout", 0, 0));
		transcript.addChild(new Text("assistant: Reading pane renderer now.", 0, 0));
		transcript.addChild(new Text("assistant: Ready for review.", 0, 0));
		return;
	}

	const rowCount = entry.stateId === "manual-history" ? 80 : 40;
	for (let index = 0; index < rowCount; index += 1) {
		transcript.addChild(new Text(`assistant ${index}: transcript row stays readable`, 0, 0));
	}

	if (entry.stateId === "sixel-hidden") {
		transcript.addChild(createSixelOutputComponent());
	}
}

function populateBudgetTightSuffix(todoContainer: Container, editor: CustomEditor, rows: number): void {
	if (rows <= 24) {
		// 10 todo rows + 1 status + 6 editor (4 draft lines + closed borders) = 17 rows below -> budget = 6.
		todoContainer.addChild(new Text("Tasks (9/10)", 0, 0));
		for (let i = 1; i <= 9; i += 1) {
			todoContainer.addChild(new Text(`[x] Task ${i}: verify constrained viewport budget`, 0, 0));
		}
		editor.setText("draft line 1\ndraft line 2\ndraft line 3\ndraft line 4");
		return;
	}
	// 120x36: 17 todo rows + 1 status + 10 editor (8 draft lines + closed borders) = 28 rows below -> budget = 7 (< 9, hides map).
	todoContainer.addChild(new Text("Tasks (16/18)", 0, 0));
	for (let i = 1; i <= 16; i += 1) {
		todoContainer.addChild(new Text(`[x] Task ${i}: verify map hides when budget < 9`, 0, 0));
	}
	editor.setText(
		[
			"draft line 1: checking hysteresis budget",
			"draft line 2: rows below exceed 26",
			"draft line 3: map block stays atomic",
			"draft line 4: fallback switches to rows mode",
			"draft line 5: transcript width stays fixed",
			"draft line 6: no full redraw triggered",
			"draft line 7: editor remains focused",
			"draft line 8: ready to submit",
		].join("\n"),
	);
}

function getWelcomeTranscriptReservedRows(chatContainer: Container, width: number): number {
	return chatContainer.children.length === 0 || chatContainer.children.length > WELCOME_RESERVED_CONTAINER_CHILD_LIMIT
		? 0
		: chatContainer.render(width).length;
}

/** Fixed-clock, no-network showcase harness driving production TUI, VirtualTerminal, SidePaneSplitViewComponent, ActivityLedger, and ActivityMapPane. */
export async function renderActivityMapShowcase(entry: ActivityMapShowcaseEntry): Promise<ActivityMapShowcaseRender> {
	const oldLevel = chalk.level;
	const prevLanguage = getLanguage();
	const isAsciiNoColor = entry.renderMode === "ascii-no-color";
	chalk.level = isAsciiNoColor ? 0 : 3;
	setLanguage(entry.locale);
	await initTheme(false, isAsciiNoColor ? "ascii" : "unicode", false, "red-octopus", "red-octopus");

	const terminal = new VirtualTerminal(entry.viewport.columns, entry.viewport.rows, { isProcessTerminal: true });
	const ui = new TUI(terminal);
	const transcript = new Container();
	const todoContainer = new Container();
	const status = new Container();
	const editor = new CustomEditor(getEditorTheme());
	const ledger = new ActivityLedger();
	const contextUsage = populateLedgerForState(entry.stateId, ledger);

	const noColorTheme = createNoColorPaneTheme();
	const hostThemeSource: () => SidePaneHostTheme = () => (isAsciiNoColor ? noColorTheme : theme);
	const paneThemeSource: () => ActivityMapTheme = () => (isAsciiNoColor ? noColorTheme : theme);

	let lastMeasuredRowsBelow: number | undefined;
	const splitView = new SidePaneSplitViewComponent(transcript, hostThemeSource, {
		getRowsBelow: () => {
			const measured = ui.measureFrameRowsAfter(splitView);
			if (measured !== undefined) lastMeasuredRowsBelow = measured;
			return measured;
		},
		getTerminalRows: () => ui.terminal.rows,
	});

	let activityPane: ActivityMapPane | undefined;
	let welcomeComponent: WelcomeComponent | undefined;

	try {
		populateTranscript(transcript, entry);

		if (entry.stateId === "irc-exclusive") {
			const ircLedger = new IrcObservationLedger();
			ircLedger.observe(
				{
					observationId: "irc-obs-1",
					from: "0-Main",
					to: "1-Reviewer",
					text: "Checking split-pane exclusivity for IRC sidebar.",
					timestamp: FIXED_IRC_LOCAL_TIMESTAMP_MS,
					kind: "incoming",
				},
				true,
			);
			ircLedger.observe(
				{
					observationId: "irc-obs-2",
					from: "1-Reviewer",
					to: "0-Main",
					text: "Confirmed: IRC pane holds the shared right slot.",
					timestamp: FIXED_IRC_LOCAL_TIMESTAMP_MS + 60_000,
					kind: "autoreply",
				},
				true,
			);
			splitView.setPane(new IrcSidebarPane(ircLedger, () => theme));
		} else {
			activityPane = new ActivityMapPane(ledger, paneThemeSource, {
				getContextUsage: () => contextUsage,
			});
			splitView.setPane(activityPane);
		}

		const statusSep = isAsciiNoColor ? " - " : " · ";
		const statusLabel =
			entry.stateId === "manual-history"
				? `status: manual history${statusSep}composer pinned`
				: `status: claude-sonnet-4-5${statusSep}${contextUsage ? `${contextUsage.percent}%` : "--"}`;
		status.addChild(new Text(statusLabel, 0, 0));

		editor.setBorderVisible(true);
		editor.setClosedBorderBox(true);
		editor.setInputPrefix(isAsciiNoColor ? "> " : theme.fg("accent", "> "));
		editor.setPlaceholder("Type a message");

		if (entry.stateId === "budget-tight") {
			populateBudgetTightSuffix(todoContainer, editor, entry.viewport.rows);
		}

		if (entry.stateId === "fresh-session") {
			// Match interactive-mode.ts (~L763-789) options deterministically.
			welcomeComponent = new WelcomeComponent(
				"1.0.0",
				"claude-sonnet-4-5",
				"anthropic",
				[],
				isAsciiNoColor ? "ascii" : "unicode",
				{
					getViewportRows: () => ui.terminal.rows,
					getReservedBottomRows: (width: number) =>
						getWelcomeTranscriptReservedRows(transcript, splitView.transcriptWidth(width)) +
						todoContainer.render(width).length +
						status.render(width).length +
						editor.render(width).length,
					changelogMarkdown: undefined,
					rightGutterWidth: COMPOSER_RIGHT_GUTTER_WIDTH,
					collapseChangelog: false,
					buildLabel: "local source",
					keyDisplayContext: { platform: "linux" },
					skipLogoAnimation: true,
					resumeKey: "alt+r",
					continueKey: "ctrl+q",
					modelKey: "ctrl+l",
					onOpenSession: () => {},
					onShowAllSessions: () => {},
				},
			);
			ui.addChild(welcomeComponent);
		}

		ui.addChild(splitView);
		ui.setViewportAnchorComponent(splitView);
		ui.addChild(todoContainer);
		ui.addChild(status);
		ui.addChild(editor);
		ui.setBottomPinnedComponent(status);
		ui.setFocus(editor);
		ui.setViewportOutputSource({ identity: "activity-map-showcase", revision: 0n });
		ui.start();
		await terminal.waitForRender();

		let manualHistoricalRows: string[] = [];
		const isManualHistory = entry.stateId === "manual-history";
		if (isManualHistory) {
			// Production wheel + PageUp path (mirrors sticky-viewport-showcase.ts).
			const wheelMoved = ui.scrollViewportBy(-3, { pin: "stable" });
			const pageUpMoved = ui.scrollViewportPages(-1);
			if (!wheelMoved || !pageUpMoved) {
				throw new Error(`${entry.key}: manual wheel/PageUp did not move the viewport`);
			}
			await terminal.waitForRender();
			const preRows = Bun.stripANSI(terminal.getViewportAnsi()).split("\n");
			const historical = preRows.find(row => row.includes("assistant 15:"));
			if (!historical) {
				throw new Error(`${entry.key}: manual history viewport did not show historical transcript rows`);
			}
			manualHistoricalRows = [historical];

			// Mutate the activity ledger while manual without bumping viewportOutputSource revision:
			// DESIGN.md requires "New output — type to follow" to stay unlit.
			ledger.applySessionEvent(toolStartEvent("mh-extra", "read", { path: "src/modes/DESIGN.md" }));
			ui.requestRender();
			await terminal.waitForRender();
		}

		const frame = terminal.getViewportAnsi();
		const terminalText = Bun.stripANSI(frame);
		const terminalAnsiText = isAsciiNoColor ? terminalText : frame;

		const { leftWidth, rightWidth } = computeSidePaneSplitWidths(entry.viewport.columns);
		const transcriptRows = transcript.render(rightWidth > 0 ? leftWidth : entry.viewport.columns).length;
		const rowsBelow =
			lastMeasuredRowsBelow ??
			todoContainer.render(entry.viewport.columns).length +
				status.render(entry.viewport.columns).length +
				editor.render(entry.viewport.columns).length;
		const viewportBudget = Math.max(0, entry.viewport.rows - rowsBelow - 1);
		const rowBudget = Math.min(viewportBudget, transcriptRows);
		const mapVisible = activityPane?.mapVisible ?? false;

		let offscreenPaneLines: string[] = [];
		if (isManualHistory && activityPane && rightWidth > 0) {
			offscreenPaneLines = renderActivityPane(
				ledger.snapshot(),
				rightWidth,
				mapVisible ? "map" : "rows",
				paneThemeSource(),
				{ rowBudget, contextUsage },
			).map(line => Bun.stripANSI(line));
		}

		const inspection = inspectActivityMapFrame(terminalText, {
			columns: entry.viewport.columns,
			renderMode: entry.renderMode,
			locale: entry.locale,
			offscreenPaneLines,
		});

		const manualNoticeVisible = terminalText.includes("New output — type to follow");
		if (isManualHistory && manualNoticeVisible) {
			throw new Error(`${entry.key}: activity ledger mutation lit manual output notice`);
		}
		const sixelPlaceholderVisible = terminalText.includes(SIXEL_FALLBACK_PLACEHOLDER);
		if (entry.stateId === "sixel-hidden" && !sixelPlaceholderVisible) {
			throw new Error(`${entry.key}: SIXEL_FALLBACK_PLACEHOLDER was not rendered in transcript`);
		}
		const welcomeVisible = terminalText.includes("Sayknow-CLI");
		if (entry.stateId === "fresh-session" && !welcomeVisible) {
			throw new Error(`${entry.key}: WelcomeComponent was not visible at top of fresh-session`);
		}

		return {
			terminalText,
			terminalAnsiText,
			detectedMode: inspection.detectedMode,
			sourceRevision: "production-tui-virtual-terminal-v1",
			state: {
				detected_mode: inspection.detectedMode,
				map_visible: mapVisible,
				pane_offscreen: isManualHistory && inspection.nonBlankRightRowCount === 0,
				rows_below: rowsBelow,
				row_budget: rowBudget,
				pane_row_count: isManualHistory ? offscreenPaneLines.length : inspection.nonBlankRightRowCount,
				transcript_rows: transcriptRows,
				manual_history: isManualHistory,
				manual_notice_visible: manualNoticeVisible,
				manual_historical_rows: manualHistoricalRows,
				sixel_placeholder_visible: sixelPlaceholderVisible,
				welcome_visible: welcomeVisible,
				offscreen_pane_lines: offscreenPaneLines,
			},
		};
	} finally {
		welcomeComponent?.dispose();
		ui.stop();
		setLanguage(prevLanguage);
		chalk.level = oldLevel;
	}
}
