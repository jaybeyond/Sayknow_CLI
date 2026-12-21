/**
 * Static renderer and bounded side-pane component for the Activity Map.
 *
 * Pure layout/hysteresis/render helpers sit above `ActivityMapPane`, which
 * implements `SidePane` (`bounded = true`) with render memoization and
 * render-time context reads. No timers, callbacks, or redraw triggers live here.
 */
import { Ellipsis, padding, replaceTabs, truncateToWidth, visibleWidth } from "@sayknow-cli/tui";
import { sanitizeText } from "@sayknow-cli/utils";
import { getLanguage, type Lang, t } from "../../i18n";
import {
	ACTIVITY_FEED_VISIBLE,
	type ActivityLedger,
	type ActivitySnapshot,
	type FeedRow,
	type StationSnapshot,
	selectFeedRows,
} from "../activity/activity-ledger";
import { STATION_LABELS, type StationId } from "../activity/station-classifier";
import type { SymbolPreset, ThemeColor } from "../theme/theme";
import type { SidePane, SidePaneRenderContext } from "./side-pane-split";
import {
	type ContextUsageLevel,
	getContextUsageLevel,
	getContextUsageThemeColor,
} from "./status-line/context-thresholds";

export type ActivityPaneLayout = "rows" | "map";

export const ACTIVITY_MAP_WIDTH = 36;
export const ACTIVITY_MAP_HEIGHT = 7;
export const ACTIVITY_MAP_MIN_WIDTH = 36;
export const ACTIVITY_MAP_MIN_TERMINAL_ROWS = 30;
export const ACTIVITY_MAP_SHOW_BUDGET = 12;
export const ACTIVITY_MAP_HIDE_BUDGET = 9;
export const ACTIVITY_PANE_MAX_ROWS_MAP = 25;
export const ACTIVITY_PANE_MAX_ROWS_ROWS = 20;

const MAX_STRIP_ROWS = 2;
const MIN_FEED_BEFORE_STRIP = 3;
const MAX_NAME_WIDTH = 24;
/** Fewest cells a shortened previous model ID keeps; below this only `→ new` is shown. */
const MODEL_CHANGE_MIN_OLD_WIDTH = 6;
const HEAVY_SPOKE_THRESHOLD = 5;

const LEFT_MAP_STATIONS: readonly StationId[] = ["files", "shell", "network", "browser"];
const RIGHT_MAP_STATIONS: readonly StationId[] = ["memory", "agents", "skills", "hooks"];
const STRIP_STATION_ORDER: readonly StationId[] = [
	"files",
	"shell",
	"network",
	"browser",
	"memory",
	"agents",
	"skills",
	"hooks",
	"you",
];

export interface ActivityContextUsage {
	readonly percent: number | null;
	readonly contextWindow: number;
}

export interface ActivityMapTheme {
	fg(color: ThemeColor, text: string): string;
	bold(text: string): string;
	getSymbolPreset(): SymbolPreset;
}

export type ActivityMapThemeSource = ActivityMapTheme | (() => ActivityMapTheme);

export interface RenderActivityPaneOptions {
	readonly rowBudget?: number;
	readonly contextUsage?: ActivityContextUsage | undefined;
}

export interface ActivityMapPaneOptions {
	readonly getContextUsage?: () => ActivityContextUsage | undefined;
}

export const __activityMapPerfCounters = {
	enabled: false,
	memoHits: 0,
	memoMisses: 0,
	renders: 0,
	snapshot() {
		return {
			memoHits: this.memoHits,
			memoMisses: this.memoMisses,
			renders: this.renders,
		};
	},
	enable(): void {
		this.enabled = true;
	},
	disable(): void {
		this.enabled = false;
	},
	reset(): void {
		this.memoHits = 0;
		this.memoMisses = 0;
		this.renders = 0;
	},
};

interface PaneSymbols {
	readonly running: string;
	readonly error: string;
	readonly used: string;
	readonly unused: string;
	readonly modelChange: string;
	readonly spokeThin: string;
	readonly spokeHeavy: string;
	readonly topLeft: string;
	readonly topRight: string;
	readonly bottomLeft: string;
	readonly bottomRight: string;
	readonly horizontal: string;
	readonly topJunctionThin: string;
	readonly topJunctionHeavy: string;
	readonly wallLeftThin: string;
	readonly wallLeftHeavy: string;
	readonly wallRightThin: string;
	readonly wallRightHeavy: string;
	readonly barFilled: string;
	readonly barEmpty: string;
	readonly times: string;
	readonly arrow: string;
	readonly dotSep: string;
	readonly ellipsis: Ellipsis;
}

const UNICODE_SYMBOLS: PaneSymbols = {
	running: "●",
	error: "✕",
	used: "○",
	unused: "·",
	modelChange: "◆",
	spokeThin: "──",
	spokeHeavy: "━━",
	topLeft: "┌",
	topRight: "┐",
	bottomLeft: "└",
	bottomRight: "┘",
	horizontal: "─",
	topJunctionThin: "┴",
	topJunctionHeavy: "┸",
	wallLeftThin: "┤",
	wallLeftHeavy: "┥",
	wallRightThin: "├",
	wallRightHeavy: "┝",
	barFilled: "█",
	barEmpty: "░",
	times: "×",
	arrow: "→",
	dotSep: " · ",
	ellipsis: Ellipsis.Unicode,
};

const ASCII_SYMBOLS: PaneSymbols = {
	running: "*",
	error: "x",
	used: "o",
	unused: ".",
	modelChange: "#",
	spokeThin: "--",
	spokeHeavy: "==",
	topLeft: "+",
	topRight: "+",
	bottomLeft: "+",
	bottomRight: "+",
	horizontal: "-",
	topJunctionThin: "+",
	topJunctionHeavy: "+",
	wallLeftThin: "|",
	wallLeftHeavy: "|",
	wallRightThin: "|",
	wallRightHeavy: "|",
	barFilled: "#",
	barEmpty: ".",
	times: "x",
	arrow: "->",
	dotSep: " - ",
	ellipsis: Ellipsis.Ascii,
};

function symbolsFor(preset: SymbolPreset): PaneSymbols {
	return preset === "ascii" ? ASCII_SYMBOLS : UNICODE_SYMBOLS;
}

interface ContextReading {
	readonly pctInt: number | undefined;
	readonly level: ContextUsageLevel | undefined;
	readonly color: ThemeColor;
}

const UNKNOWN_CONTEXT: ContextReading = {
	pctInt: undefined,
	level: undefined,
	color: "dim",
};

function resolveContextReading(usage: ActivityContextUsage | undefined): ContextReading {
	const rawPct = usage?.percent;
	if (typeof rawPct !== "number" || !Number.isFinite(rawPct)) return UNKNOWN_CONTEXT;
	const window =
		typeof usage?.contextWindow === "number" && Number.isFinite(usage.contextWindow) ? usage.contextWindow : 0;
	const pctInt = Math.max(0, Math.min(999, Math.round(rawPct)));
	const level = getContextUsageLevel(rawPct, window);
	return { pctInt, level, color: getContextUsageThemeColor(level) };
}

function normalizeNonNegativeInt(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.floor(value));
}

function normalizeRowBudget(value: number): number {
	if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
	return normalizeNonNegativeInt(value);
}

function cleanDisplayText(raw: string): string {
	return replaceTabs(sanitizeText(raw)).replace(/[\r\n]+/g, " ");
}

function stripProvider(modelId: string): string {
	const slash = modelId.lastIndexOf("/");
	return slash === -1 ? modelId : modelId.slice(slash + 1);
}

/**
 * Hysteresis for showing the atomic 7-row map block in map-capable viewports.
 * Shows at >= 12 rows, hides below 9 rows, and holds previous state on 9..11.
 */
export function nextMapVisible(prev: boolean, rowBudget: number): boolean {
	const budget = normalizeRowBudget(rowBudget);
	if (budget >= ACTIVITY_MAP_SHOW_BUDGET) return true;
	if (budget < ACTIVITY_MAP_HIDE_BUDGET) return false;
	return prev;
}

/** True when the pane width and terminal height meet the map-capable thresholds. */
export function isActivityMapCapable(paneWidth: number, terminalRows: number): boolean {
	return (
		normalizeNonNegativeInt(paneWidth) >= ACTIVITY_MAP_MIN_WIDTH &&
		normalizeNonNegativeInt(terminalRows) >= ACTIVITY_MAP_MIN_TERMINAL_ROWS
	);
}

/** Resolves effective layout and updated map-visibility state from viewport size and budget. */
export function resolveActivityPaneLayout(
	paneWidth: number,
	terminalRows: number,
	rowBudget: number,
	prevMapVisible: boolean,
): { readonly layout: ActivityPaneLayout; readonly mapVisible: boolean } {
	if (!isActivityMapCapable(paneWidth, terminalRows)) {
		return { layout: "rows", mapVisible: false };
	}
	const mapVisible = nextMapVisible(prevMapVisible, rowBudget);
	return { layout: mapVisible ? "map" : "rows", mapVisible };
}

function isStationRunning(station: StationSnapshot): boolean {
	return station.running > 0 || station.concurrency > 0;
}

function isStationUsed(station: StationSnapshot): boolean {
	return station.total > 0 || station.errors > 0 || station.running > 0 || station.concurrency > 0;
}

function stationLabelColor(station: StationSnapshot): ThemeColor {
	if (isStationRunning(station)) return "accent";
	if (station.total > 0 || station.errors > 0) return "muted";
	return "dim";
}

function formatStationGlyph(station: StationSnapshot, theme: ActivityMapTheme, sym: PaneSymbols): string {
	if (isStationRunning(station)) return theme.fg("accent", sym.running);
	if (station.errors > 0) return theme.fg("error", sym.error);
	if (station.total > 0) return theme.fg("muted", sym.used);
	return theme.fg("dim", sym.unused);
}

interface FormattedCount {
	readonly text: string;
	readonly color: ThemeColor;
}

function errorCount(errors: number): FormattedCount {
	return { text: errors > 9 ? "!9+" : `!${errors}`, color: "error" };
}

function concurrencyCount(concurrency: number, sym: PaneSymbols): FormattedCount {
	return { text: concurrency > 9 ? `${sym.times}9+` : `${sym.times}${concurrency}`, color: "accent" };
}

function totalCount(total: number): FormattedCount {
	return { text: total > 999 ? "1k+" : String(total), color: "muted" };
}

/** Map count cell: one value; a single running call is already marked by the `●` glyph. */
function formatCountValue(station: StationSnapshot, sym: PaneSymbols): FormattedCount {
	if (station.errors > 0) return errorCount(station.errors);
	if (station.concurrency >= 2) return concurrencyCount(station.concurrency, sym);
	if (station.total > 0) return totalCount(station.total);
	return { text: "", color: "dim" };
}

/**
 * Strip counts. The strip has no glyph column, so a running station always shows `×N`, after
 * `!N` when it also has errors: status is never carried by color alone.
 */
function formatStripCounts(station: StationSnapshot, sym: PaneSymbols): FormattedCount[] {
	const counts: FormattedCount[] = [];
	if (station.errors > 0) counts.push(errorCount(station.errors));
	if (station.concurrency > 0) counts.push(concurrencyCount(station.concurrency, sym));
	if (counts.length === 0 && station.total > 0) counts.push(totalCount(station.total));
	return counts;
}

function formatMapCountCell(
	station: StationSnapshot,
	align: "left" | "right",
	theme: ActivityMapTheme,
	sym: PaneSymbols,
): string {
	const { text, color } = formatCountValue(station, sym);
	if (text === "") return padding(3);
	const padded = align === "right" ? text.padStart(3, " ") : text.padEnd(3, " ");
	return theme.fg(color, padded);
}

function formatSpoke(total: number, theme: ActivityMapTheme, sym: PaneSymbols): string {
	if (total <= 0) return theme.fg("dim", sym.spokeThin);
	return theme.fg("border", total >= HEAVY_SPOKE_THRESHOLD ? sym.spokeHeavy : sym.spokeThin);
}

function formatContextPercentCell(reading: ContextReading, theme: ActivityMapTheme): string {
	if (reading.pctInt === undefined) return theme.fg("dim", "  ?   ");
	const label =
		reading.pctInt < 10
			? `  ${reading.pctInt}%  `
			: reading.pctInt < 100
				? ` ${reading.pctInt}%  `
				: ` ${reading.pctInt}% `;
	return theme.fg(reading.color, label);
}

function formatContextBarCell(reading: ContextReading, theme: ActivityMapTheme, sym: PaneSymbols): string {
	if (reading.pctInt === undefined) return theme.fg("dim", sym.barEmpty.repeat(6));
	const filled = Math.max(0, Math.min(6, Math.round((reading.pctInt * 6) / 100)));
	const empty = 6 - filled;
	const filledPart = filled > 0 ? theme.fg(reading.color, sym.barFilled.repeat(filled)) : "";
	const emptyPart = empty > 0 ? theme.fg("dim", sym.barEmpty.repeat(empty)) : "";
	return filledPart + emptyPart;
}

function renderMapBlock(
	snapshot: ActivitySnapshot,
	contextReading: ContextReading,
	theme: ActivityMapTheme,
	sym: PaneSymbols,
): string[] {
	const you = snapshot.stations.you;
	const youLabel = theme.fg(stationLabelColor(you), STATION_LABELS.you.padStart(7, " "));
	const youGlyph = formatStationGlyph(you, theme, sym);
	const youCount = formatMapCountCell(you, "left", theme, sym);
	// r0: 0-9 spaces (10), 10-16 You (7), 17 space, 18 glyph, 19 space, 20-22 count (3), 23-35 spaces (13) = 36
	const r0 = `${padding(10)}${youLabel} ${youGlyph} ${youCount}${padding(13)}`;

	const topJunction = you.total >= HEAVY_SPOKE_THRESHOLD ? sym.topJunctionHeavy : sym.topJunctionThin;
	const coreTop = theme.fg(
		"border",
		`${sym.topLeft}${sym.horizontal.repeat(3)}${topJunction}${sym.horizontal.repeat(2)}${sym.topRight}`,
	);
	// r1: 0-13 spaces (14), 14-21 core top (8), 22-35 spaces (14) = 36
	const r1 = `${padding(14)}${coreTop}${padding(14)}`;

	const coreRows: readonly string[] = [
		theme.fg("text", theme.bold("Model ")),
		formatContextPercentCell(contextReading, theme),
		formatContextBarCell(contextReading, theme, sym),
		snapshot.model.streaming || snapshot.model.compacting ? theme.fg("accent", `  ${sym.running}   `) : padding(6),
	];

	const rows: string[] = [r0, r1];
	for (let index = 0; index < LEFT_MAP_STATIONS.length; index++) {
		const leftId = LEFT_MAP_STATIONS[index]!;
		const rightId = RIGHT_MAP_STATIONS[index]!;
		const left = snapshot.stations[leftId];
		const right = snapshot.stations[rightId];

		const leftLabel = theme.fg(stationLabelColor(left), STATION_LABELS[leftId].padEnd(7, " "));
		const leftGlyph = formatStationGlyph(left, theme, sym);
		const leftCount = formatMapCountCell(left, "right", theme, sym);
		const leftSpoke = formatSpoke(left.total, theme, sym);
		const leftWall = theme.fg("border", left.total >= HEAVY_SPOKE_THRESHOLD ? sym.wallLeftHeavy : sym.wallLeftThin);

		const rightWall = theme.fg(
			"border",
			right.total >= HEAVY_SPOKE_THRESHOLD ? sym.wallRightHeavy : sym.wallRightThin,
		);
		const rightSpoke = formatSpoke(right.total, theme, sym);
		const rightCount = formatMapCountCell(right, "left", theme, sym);
		const rightGlyph = formatStationGlyph(right, theme, sym);
		const rightLabel = theme.fg(stationLabelColor(right), STATION_LABELS[rightId].padEnd(7, " "));

		// 7 + 1 + 1 + 3 + 2 + 1 + 6 + 1 + 2 + 3 + 1 + 1 + 7 = 36
		rows.push(
			`${leftLabel} ${leftGlyph}${leftCount}${leftSpoke}${leftWall}${coreRows[index]!}${rightWall}${rightSpoke}${rightCount}${rightGlyph} ${rightLabel}`,
		);
	}

	const coreBottom = theme.fg("border", `${sym.bottomLeft}${sym.horizontal.repeat(6)}${sym.bottomRight}`);
	// r6: 0-13 spaces (14), 14-21 core bottom (8), 22-35 spaces (14) = 36
	rows.push(`${padding(14)}${coreBottom}${padding(14)}`);
	return rows;
}

function renderTitleRow(runningCount: number, width: number, theme: ActivityMapTheme, sym: PaneSymbols): string {
	const rawTitle = cleanDisplayText(t("activityMap.title"));
	if (runningCount <= 0) {
		return theme.fg("text", theme.bold(truncateToWidth(rawTitle, width, sym.ellipsis)));
	}
	const badge = `${sym.times}${runningCount}`;
	const badgeWidth = visibleWidth(badge);
	if (badgeWidth >= width) {
		return theme.fg("accent", truncateToWidth(badge, width, sym.ellipsis));
	}
	const maxTitleWidth = width - badgeWidth - 1;
	if (maxTitleWidth <= 0) {
		return theme.fg("accent", badge);
	}
	const titleText = truncateToWidth(rawTitle, maxTitleWidth, sym.ellipsis);
	const gap = Math.max(1, width - visibleWidth(titleText) - badgeWidth);
	return `${theme.fg("text", theme.bold(titleText))}${padding(gap)}${theme.fg("accent", badge)}`;
}

interface StripItem {
	readonly plain: string;
	readonly styled: string;
	readonly width: number;
}

function renderStationStrip(
	snapshot: ActivitySnapshot,
	width: number,
	maxRows: number,
	theme: ActivityMapTheme,
	sym: PaneSymbols,
): string[] {
	if (maxRows <= 0 || width <= 0) return [];
	const used = STRIP_STATION_ORDER.map((id, order) => ({
		id,
		order,
		station: snapshot.stations[id],
	}))
		.filter(entry => isStationUsed(entry.station))
		// Status first, so the visible tokens read in order: failing (`!N`), then running (`×N`), then
		// by session total.
		.sort(
			(a, b) =>
				b.station.errors - a.station.errors ||
				b.station.concurrency - a.station.concurrency ||
				b.station.total - a.station.total ||
				a.order - b.order,
		);

	if (used.length === 0) return [];

	const items: StripItem[] = used.map(({ id, station }) => {
		const label = STATION_LABELS[id];
		const counts = formatStripCounts(station, sym);
		const plain = [label, ...counts.map(count => count.text)].join(" ");
		const styled = [
			theme.fg(stationLabelColor(station), label),
			...counts.map(count => theme.fg(count.color, count.text)),
		].join(" ");
		return { plain, styled, width: visibleWidth(plain) };
	});

	const sepStyled = theme.fg("dim", sym.dotSep);
	const sepWidth = visibleWidth(sym.dotSep);
	const rows: string[] = [];
	let cursor = 0;

	for (let rowIndex = 0; rowIndex < maxRows && cursor < items.length; rowIndex++) {
		const isLastRow = rowIndex === maxRows - 1;
		if (!isLastRow) {
			const chosen: StripItem[] = [];
			let rowWidth = 0;
			while (cursor < items.length) {
				const item = items[cursor]!;
				const nextWidth = chosen.length === 0 ? item.width : rowWidth + sepWidth + item.width;
				if (nextWidth <= width) {
					chosen.push(item);
					rowWidth = nextWidth;
					cursor++;
				} else if (chosen.length === 0) {
					rows.push(theme.fg("muted", truncateToWidth(item.plain, width, sym.ellipsis)));
					cursor++;
					break;
				} else {
					break;
				}
			}
			if (chosen.length > 0) rows.push(chosen.map(item => item.styled).join(sepStyled));
			continue;
		}

		const remaining = items.slice(cursor);
		const allWidth =
			remaining.reduce((sum, item) => sum + item.width, 0) + Math.max(0, remaining.length - 1) * sepWidth;
		if (allWidth <= width) {
			rows.push(remaining.map(item => item.styled).join(sepStyled));
			break;
		}

		let fitCount = 0;
		let prefixWidth = 0;
		for (let k = 1; k < remaining.length; k++) {
			const item = remaining[k - 1]!;
			const candidatePrefix = k === 1 ? item.width : prefixWidth + sepWidth + item.width;
			const overflowText = `+${remaining.length - k}`;
			const totalWithOverflow = candidatePrefix + sepWidth + visibleWidth(overflowText);
			if (totalWithOverflow <= width) {
				fitCount = k;
				prefixWidth = candidatePrefix;
			} else {
				break;
			}
		}

		const overflowCount = remaining.length - fitCount;
		const overflowText = `+${overflowCount}`;
		if (fitCount === 0) {
			rows.push(theme.fg("dim", truncateToWidth(overflowText, width, sym.ellipsis)));
		} else {
			const shown = remaining
				.slice(0, fitCount)
				.map(item => item.styled)
				.join(sepStyled);
			rows.push(`${shown}${sepStyled}${theme.fg("dim", overflowText)}`);
		}
	}

	return rows;
}

function renderStandardActivityRow(
	glyph: string,
	glyphColor: ThemeColor,
	stationId: StationId,
	stationColor: ThemeColor,
	rawName: string,
	nameColor: ThemeColor,
	extraCount: number,
	width: number,
	theme: ActivityMapTheme,
	sym: PaneSymbols,
): string {
	const stationLabel = STATION_LABELS[stationId];
	const prefixPlain = `${glyph} ${stationLabel}`;
	const prefixWidth = visibleWidth(prefixPlain);
	if (width < prefixWidth) {
		return theme.fg(glyphColor, truncateToWidth(prefixPlain, width, sym.ellipsis));
	}

	const styledPrefix = `${theme.fg(glyphColor, glyph)} ${theme.fg(stationColor, stationLabel)}`;
	const suffixText = extraCount > 0 ? ` +${extraCount}` : "";
	const suffixWidth = visibleWidth(suffixText);

	if (prefixWidth + suffixWidth > width) {
		const remaining = width - prefixWidth;
		if (remaining <= 0) return styledPrefix;
		return `${styledPrefix}${theme.fg("dim", truncateToWidth(suffixText, remaining, sym.ellipsis))}`;
	}

	const styledSuffix = suffixText ? theme.fg("dim", suffixText) : "";
	const cleanName = cleanDisplayText(rawName);
	const sepWidth = visibleWidth(sym.dotSep);
	const nameRoom = Math.min(MAX_NAME_WIDTH, width - prefixWidth - sepWidth - suffixWidth);

	if (nameRoom < 1 || cleanName.length === 0) {
		return `${styledPrefix}${styledSuffix}`;
	}

	const shownName = truncateToWidth(cleanName, nameRoom, sym.ellipsis);
	return `${styledPrefix}${theme.fg("dim", sym.dotSep)}${theme.fg(nameColor, shownName)}${styledSuffix}`;
}

function renderModelChangeRow(row: FeedRow, width: number, theme: ActivityMapTheme, sym: PaneSymbols): string {
	const prefixPlain = `${sym.modelChange} ${STATION_LABELS.model}`;
	const prefixWidth = visibleWidth(prefixPlain);
	if (width < prefixWidth) {
		return theme.fg("warning", truncateToWidth(prefixPlain, width, sym.ellipsis));
	}

	const styledPrefix = `${theme.fg("warning", sym.modelChange)} ${theme.fg("warning", STATION_LABELS.model)}`;
	const sepWidth = visibleWidth(sym.dotSep);
	const nameAreaWidth = width - prefixWidth - sepWidth;
	const newId = cleanDisplayText(stripProvider(row.name));
	const oldId = row.previousName !== undefined ? cleanDisplayText(stripProvider(row.previousName)) : "";

	if (newId.length === 0) return styledPrefix;

	const styledSep = theme.fg("dim", sym.dotSep);
	const arrowLead = `${sym.arrow} `;
	const arrowLeadWidth = visibleWidth(arrowLead);

	const arrowSpaced = ` ${sym.arrow} `;
	const arrowSpacedWidth = visibleWidth(arrowSpaced);

	// Step 1: full `old → new` fits.
	if (oldId.length > 0 && visibleWidth(oldId) + arrowSpacedWidth + visibleWidth(newId) <= nameAreaWidth) {
		return `${styledPrefix}${styledSep}${theme.fg("text", oldId)}${theme.fg("dim", arrowSpaced)}${theme.fg("text", newId)}`;
	}

	// Step 2: the new ID keeps its width; the old ID shortens into what is left. IDs from one
	// vendor share a long prefix, so shrinking both equally would make them look the same.
	const oldRoom = nameAreaWidth - arrowSpacedWidth - visibleWidth(newId);
	if (oldId.length > 0 && oldRoom >= MODEL_CHANGE_MIN_OLD_WIDTH) {
		const shortOld = truncateToWidth(oldId, oldRoom, sym.ellipsis);
		return `${styledPrefix}${styledSep}${theme.fg("text", shortOld)}${theme.fg("dim", arrowSpaced)}${theme.fg("text", newId)}`;
	}

	// Step 3: only `→ new` (shortened if needed); `◆ Model` itself never shrinks.
	const newRoom = nameAreaWidth - arrowLeadWidth;
	if (newRoom < 1) return styledPrefix;
	const shortNew = truncateToWidth(newId, newRoom, sym.ellipsis);
	return `${styledPrefix}${styledSep}${theme.fg("dim", arrowLead)}${theme.fg("text", shortNew)}`;
}

function renderNowRow(snapshot: ActivitySnapshot, width: number, theme: ActivityMapTheme, sym: PaneSymbols): string {
	const now = snapshot.now;
	if (!now) {
		const idle = cleanDisplayText(t("activityMap.idle"));
		return theme.fg("dim", truncateToWidth(idle, width, sym.ellipsis));
	}
	return renderStandardActivityRow(
		sym.running,
		"accent",
		now.station,
		"accent",
		now.name,
		"text",
		now.more,
		width,
		theme,
		sym,
	);
}

function renderFeedRow(row: FeedRow, width: number, theme: ActivityMapTheme, sym: PaneSymbols): string {
	switch (row.kind) {
		case "running":
			return renderStandardActivityRow(
				sym.running,
				"accent",
				row.station,
				"accent",
				row.name,
				"text",
				row.folded,
				width,
				theme,
				sym,
			);
		case "done":
			return renderStandardActivityRow(
				sym.unused,
				"muted",
				row.station,
				"muted",
				row.name,
				"muted",
				row.folded,
				width,
				theme,
				sym,
			);
		case "failed":
			return renderStandardActivityRow(
				sym.error,
				"error",
				row.station,
				"error",
				row.name,
				"text",
				row.folded,
				width,
				theme,
				sym,
			);
		case "model-change":
			return renderModelChangeRow(row, width, theme, sym);
	}
}

function renderActivityPaneWithContext(
	snapshot: ActivitySnapshot,
	width: number,
	layout: ActivityPaneLayout,
	theme: ActivityMapTheme,
	rowBudget: number,
	contextReading: ContextReading,
): string[] {
	const normalizedWidth = normalizeNonNegativeInt(width);
	const normalizedBudget = normalizeRowBudget(rowBudget);
	if (normalizedWidth === 0 || normalizedBudget === 0) return [];

	const sym = symbolsFor(theme.getSymbolPreset());
	const nowRow = renderNowRow(snapshot, normalizedWidth, theme, sym);
	if (normalizedBudget === 1) return [nowRow];

	const titleRow = renderTitleRow(snapshot.runningCount, normalizedWidth, theme, sym);
	if (normalizedBudget === 2) return [titleRow, nowRow];

	const canDrawMap =
		layout === "map" && normalizedWidth >= ACTIVITY_MAP_WIDTH && normalizedBudget >= ACTIVITY_MAP_HIDE_BUDGET;

	if (canDrawMap) {
		const mapRows = renderMapBlock(snapshot, contextReading, theme, sym);
		const feedBudget = Math.min(ACTIVITY_FEED_VISIBLE, normalizedBudget - 2 - ACTIVITY_MAP_HEIGHT);
		const feedRows = selectFeedRows(snapshot.feed, feedBudget).map(row =>
			renderFeedRow(row, normalizedWidth, theme, sym),
		);
		return [titleRow, ...mapRows, nowRow, ...feedRows];
	}

	const remainingAfterChrome = normalizedBudget - 2;
	const maxStripRows =
		remainingAfterChrome > MIN_FEED_BEFORE_STRIP
			? Math.min(MAX_STRIP_ROWS, remainingAfterChrome - MIN_FEED_BEFORE_STRIP)
			: 0;
	const stripRows = maxStripRows > 0 ? renderStationStrip(snapshot, normalizedWidth, maxStripRows, theme, sym) : [];
	const feedBudget = Math.min(ACTIVITY_FEED_VISIBLE, remainingAfterChrome - stripRows.length);
	const feedRows = selectFeedRows(snapshot.feed, feedBudget).map(row =>
		renderFeedRow(row, normalizedWidth, theme, sym),
	);
	return [titleRow, ...stripRows, nowRow, ...feedRows];
}

/**
 * Pure renderer for the Activity Map side pane.
 *
 * Returns at most `min(rowBudget, naturalHeight)` styled lines (never padded),
 * each with `visibleWidth(line) <= width`. Falls back from `"map"` to `"rows"`
 * when width < 36 or rowBudget < 9 so the 7-row map block is never clipped.
 */
export function renderActivityPane(
	snapshot: ActivitySnapshot,
	width: number,
	layout: ActivityPaneLayout,
	theme: ActivityMapTheme,
	options: RenderActivityPaneOptions = {},
): string[] {
	const defaultBudget = layout === "map" ? ACTIVITY_PANE_MAX_ROWS_MAP : ACTIVITY_PANE_MAX_ROWS_ROWS;
	const rowBudget = options.rowBudget ?? defaultBudget;
	const contextReading = layout === "map" ? resolveContextReading(options.contextUsage) : UNKNOWN_CONTEXT;
	return renderActivityPaneWithContext(snapshot, width, layout, theme, rowBudget, contextReading);
}

interface PaneMemo {
	readonly epoch: number;
	readonly width: number;
	readonly rowBudget: number;
	readonly mapVisible: boolean;
	readonly contextPct: number | undefined;
	readonly contextLevel: ContextUsageLevel | undefined;
	readonly themeGeneration: number;
	readonly theme: ActivityMapTheme;
	readonly symbolPreset: SymbolPreset;
	readonly locale: Lang;
	readonly lines: string[];
}

/** Bounded side pane rendering the runtime `ActivityLedger` with memoization and hysteresis. */
export class ActivityMapPane implements SidePane {
	readonly bounded = true;
	#mapVisible = false;
	#themeGeneration = 0;
	#memo: PaneMemo | undefined;
	readonly #ledger: ActivityLedger;
	readonly #theme: ActivityMapThemeSource;
	readonly #getContextUsage: (() => ActivityContextUsage | undefined) | undefined;

	constructor(ledger: ActivityLedger, theme: ActivityMapThemeSource, options: ActivityMapPaneOptions = {}) {
		this.#ledger = ledger;
		this.#theme = theme;
		this.#getContextUsage = options.getContextUsage;
	}

	get mapVisible(): boolean {
		return this.#mapVisible;
	}

	invalidateTheme(): void {
		this.#themeGeneration++;
		this.#memo = undefined;
	}

	render(width: number, ctx: SidePaneRenderContext): string[] {
		const normalizedWidth = normalizeNonNegativeInt(width);
		const normalizedBudget = normalizeRowBudget(ctx.rowBudget);
		const normalizedTerminalRows = normalizeNonNegativeInt(ctx.terminalRows);
		const { layout, mapVisible } = resolveActivityPaneLayout(
			normalizedWidth,
			normalizedTerminalRows,
			normalizedBudget,
			this.#mapVisible,
		);
		this.#mapVisible = mapVisible;

		const componentTheme = typeof this.#theme === "function" ? this.#theme() : this.#theme;
		const symbolPreset = componentTheme.getSymbolPreset();
		const locale = getLanguage();
		const contextReading = mapVisible ? resolveContextReading(this.#getContextUsage?.()) : UNKNOWN_CONTEXT;
		const epoch = this.#ledger.mutationEpoch;

		const cached = this.#memo;
		if (
			cached &&
			cached.epoch === epoch &&
			cached.width === normalizedWidth &&
			cached.rowBudget === normalizedBudget &&
			cached.mapVisible === mapVisible &&
			cached.contextPct === contextReading.pctInt &&
			cached.contextLevel === contextReading.level &&
			cached.themeGeneration === this.#themeGeneration &&
			cached.theme === componentTheme &&
			cached.symbolPreset === symbolPreset &&
			cached.locale === locale
		) {
			if (__activityMapPerfCounters.enabled) __activityMapPerfCounters.memoHits++;
			return cached.lines;
		}

		if (__activityMapPerfCounters.enabled) {
			__activityMapPerfCounters.memoMisses++;
			__activityMapPerfCounters.renders++;
		}

		const lines = renderActivityPaneWithContext(
			this.#ledger.snapshot(),
			normalizedWidth,
			layout,
			componentTheme,
			normalizedBudget,
			contextReading,
		);
		this.#memo = {
			epoch,
			width: normalizedWidth,
			rowBudget: normalizedBudget,
			mapVisible,
			contextPct: contextReading.pctInt,
			contextLevel: contextReading.level,
			themeGeneration: this.#themeGeneration,
			theme: componentTheme,
			symbolPreset,
			locale,
			lines,
		};
		return lines;
	}
}
