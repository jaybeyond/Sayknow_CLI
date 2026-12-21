import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getLanguage, type Lang, setLanguage } from "@sayknow-cli/coding-agent/i18n/index";
import {
	ActivityLedger,
	type ActivitySnapshot,
	type FeedRow,
	type StationSnapshot,
} from "@sayknow-cli/coding-agent/modes/activity/activity-ledger";
import {
	type ActivityName,
	STATION_LABELS,
	type StationId,
} from "@sayknow-cli/coding-agent/modes/activity/station-classifier";
import {
	__activityMapPerfCounters,
	ACTIVITY_MAP_HEIGHT,
	ACTIVITY_MAP_WIDTH,
	ACTIVITY_PANE_MAX_ROWS_MAP,
	ACTIVITY_PANE_MAX_ROWS_ROWS,
	type ActivityContextUsage,
	ActivityMapPane,
	type ActivityMapTheme,
	isActivityMapCapable,
	nextMapVisible,
	renderActivityPane,
	resolveActivityPaneLayout,
} from "@sayknow-cli/coding-agent/modes/components/activity-map-pane";
import {
	__sidePanePerfCounters,
	SidePaneSplitViewComponent,
} from "@sayknow-cli/coding-agent/modes/components/side-pane-split";
import {
	getContextUsageLevel,
	getContextUsageThemeColor,
} from "@sayknow-cli/coding-agent/modes/components/status-line/context-thresholds";
import {
	theme as globalTheme,
	initTheme,
	type SymbolPreset,
	type ThemeColor,
} from "@sayknow-cli/coding-agent/modes/theme/theme";
import { type Component, visibleWidth } from "@sayknow-cli/tui";

const NON_ASCII_RE = /[^\x00-\x7F]/;
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/;

/** Theme that emits deterministic SGR codes (for verifying ANSI stripping / presence). */
function createAnsiTheme(preset: SymbolPreset = "unicode"): ActivityMapTheme {
	const codes: Partial<Record<ThemeColor, string>> = {
		text: "37",
		accent: "36",
		muted: "38;5;245",
		dim: "90",
		error: "31",
		warning: "33",
		border: "38;5;240",
		statusLineContext: "32",
		thinkingHigh: "35",
	};
	return {
		fg: (color, text) => `\x1b[${codes[color] ?? "39"}m${text}\x1b[39m`,
		bold: text => `\x1b[1m${text}\x1b[22m`,
		getSymbolPreset: () => preset,
	};
}

/** Theme that emits zero SGR sequences (verifies no-color output and textual state). */
function createNoColorTheme(preset: SymbolPreset = "unicode"): ActivityMapTheme {
	return {
		fg: (_color, text) => text,
		bold: text => text,
		getSymbolPreset: () => preset,
	};
}

/** Theme that tags semantic color roles as visible markers for role assertions. */
function createRoleSpyTheme(preset: SymbolPreset = "unicode"): {
	theme: ActivityMapTheme;
	calls: Array<{ color: ThemeColor; text: string }>;
} {
	const calls: Array<{ color: ThemeColor; text: string }> = [];
	const theme: ActivityMapTheme = {
		fg: (color, text) => {
			calls.push({ color, text });
			return text;
		},
		bold: text => text,
		getSymbolPreset: () => preset,
	};
	return { theme, calls };
}

function emptyStation(): StationSnapshot {
	return { running: 0, total: 0, errors: 0, concurrency: 0 };
}

function makeSnapshot(overrides?: {
	stations?: Partial<Record<StationId, Partial<StationSnapshot>>>;
	model?: Partial<ActivitySnapshot["model"]>;
	runningCount?: number;
	feed?: readonly FeedRow[];
	now?: ActivitySnapshot["now"];
}): ActivitySnapshot {
	const baseStations = Object.fromEntries(
		(Object.keys(STATION_LABELS) as StationId[]).map(id => [id, { ...emptyStation(), ...overrides?.stations?.[id] }]),
	) as Record<StationId, StationSnapshot>;
	return {
		stations: baseStations,
		model: { streaming: false, compacting: false, ...overrides?.model },
		runningCount: overrides?.runningCount ?? 0,
		feed: overrides?.feed ?? [],
		now: overrides?.now,
	};
}

function makeRichSnapshot(): ActivitySnapshot {
	const feed: FeedRow[] = [
		{ kind: "done", station: "you", name: "message" as ActivityName, folded: 2 },
		{ kind: "done", station: "files", name: "read" as ActivityName, folded: 40 },
		{ kind: "failed", station: "network", name: "curl" as ActivityName, folded: 0 },
		{
			kind: "model-change",
			station: "model",
			name: "claude-opus-4-6" as ActivityName,
			previousName: "claude-sonnet-4-5" as ActivityName,
			folded: 0,
		},
		{ kind: "done", station: "memory", name: "checkpoint" as ActivityName, folded: 1 },
		{ kind: "done", station: "skills", name: "skill" as ActivityName, folded: 2 },
		{ kind: "done", station: "browser", name: "browser" as ActivityName, folded: 0 },
		{ kind: "done", station: "hooks", name: "lint-rule" as ActivityName, folded: 0 },
		{ kind: "done", station: "files", name: "edit" as ActivityName, folded: 3 },
		{ kind: "done", station: "shell", name: "bun" as ActivityName, folded: 4 },
		{ kind: "done", station: "network", name: "mcp-server/long_tool_name_extra" as ActivityName, folded: 0 },
		{ kind: "done", station: "agents", name: "task" as ActivityName, folded: 5 },
		{ kind: "done", station: "files", name: "search" as ActivityName, folded: 1 },
		{ kind: "done", station: "shell", name: "git" as ActivityName, folded: 0 },
		{ kind: "running", station: "shell", name: "bun" as ActivityName, folded: 0 },
		{ kind: "running", station: "agents", name: "task" as ActivityName, folded: 1 },
	];
	return makeSnapshot({
		stations: {
			you: { total: 3 },
			files: { running: 1, total: 41, concurrency: 1 },
			shell: { running: 2, total: 7, concurrency: 2 },
			network: { total: 2, errors: 1 },
			browser: { total: 0 },
			memory: { total: 2 },
			agents: { running: 1, total: 7, concurrency: 3 },
			skills: { total: 3 },
			hooks: { total: 0 },
			model: { running: 1, total: 4, concurrency: 1 },
		},
		model: { streaming: true, compacting: false },
		runningCount: 3,
		feed,
		now: { station: "shell", name: "bun" as ActivityName, more: 2 },
	});
}

/** Split a stripped 1-cell-assumption map line into code-point cells. */
function cellsOf(line: string): string[] {
	return [...Bun.stripANSI(line)];
}

describe("nextMapVisible and layout resolution", () => {
	test("implements the full hysteresis transition table (show >= 12, hide < 9, hold 9..11)", () => {
		const expectedFromFalse: Record<number, boolean> = {
			0: false,
			1: false,
			8: false,
			9: false,
			10: false,
			11: false,
			12: true,
			13: true,
			25: true,
		};
		const expectedFromTrue: Record<number, boolean> = {
			0: false,
			1: false,
			8: false,
			9: true,
			10: true,
			11: true,
			12: true,
			13: true,
			25: true,
		};
		for (const [budgetStr, expected] of Object.entries(expectedFromFalse)) {
			expect(nextMapVisible(false, Number(budgetStr))).toBe(expected);
		}
		for (const [budgetStr, expected] of Object.entries(expectedFromTrue)) {
			expect(nextMapVisible(true, Number(budgetStr))).toBe(expected);
		}
	});

	test("oscillating between 9 and 11 for 50 frames causes at most 1 mode transition (AC23)", () => {
		let visible = false;
		let transitions = 0;
		const sequence = [12, ...Array.from({ length: 50 }, (_, i) => 9 + (i % 3))];
		for (const budget of sequence) {
			const next = nextMapVisible(visible, budget);
			if (next !== visible) transitions++;
			visible = next;
		}
		expect(visible).toBe(true);
		expect(transitions).toBe(1);

		// Dropping below 9 hides the map, and subsequent 9..11 oscillation stays hidden.
		visible = nextMapVisible(visible, 8);
		expect(visible).toBe(false);
		let hiddenTransitions = 0;
		for (let i = 0; i < 50; i++) {
			const next = nextMapVisible(visible, 9 + (i % 3));
			if (next !== visible) hiddenTransitions++;
			visible = next;
		}
		expect(visible).toBe(false);
		expect(hiddenTransitions).toBe(0);
	});

	test("determines map-capable mode from pane width >= 36 and terminal rows >= 30", () => {
		expect(isActivityMapCapable(35, 36)).toBe(false);
		expect(isActivityMapCapable(36, 29)).toBe(false);
		expect(isActivityMapCapable(36, 30)).toBe(true);
		expect(isActivityMapCapable(48, 36)).toBe(true);

		expect(resolveActivityPaneLayout(35, 36, 25, true)).toEqual({ layout: "rows", mapVisible: false });
		expect(resolveActivityPaneLayout(36, 29, 25, true)).toEqual({ layout: "rows", mapVisible: false });
		expect(resolveActivityPaneLayout(36, 30, 11, false)).toEqual({ layout: "rows", mapVisible: false });
		expect(resolveActivityPaneLayout(36, 30, 12, false)).toEqual({ layout: "map", mapVisible: true });
		expect(resolveActivityPaneLayout(36, 30, 9, true)).toEqual({ layout: "map", mapVisible: true });
		expect(resolveActivityPaneLayout(36, 30, 8, true)).toEqual({ layout: "rows", mapVisible: false });
	});
});

describe("renderActivityPane widths, budgets, and priorities", () => {
	const previousLang = getLanguage();
	beforeEach(() => setLanguage("en"));
	afterEach(() => setLanguage(previousLang));

	test("never exceeds panel width or row budget across width/budget matrix", () => {
		const widths = [30, 35, 36, 48, 60];
		const budgets = [0, 1, 2, 3, 8, 9, 11, 12, 25, 40];
		const snapshot = makeRichSnapshot();
		const theme = createAnsiTheme("unicode");

		for (const width of widths) {
			for (const budget of budgets) {
				for (const layout of ["rows", "map"] as const) {
					const lines = renderActivityPane(snapshot, width, layout, theme, {
						rowBudget: budget,
						contextUsage: { percent: 42, contextWindow: 200_000 },
					});
					expect(lines.length).toBeLessThanOrEqual(budget);
					expect(lines.length).toBeLessThanOrEqual(
						layout === "map" && width >= ACTIVITY_MAP_WIDTH && budget >= 9
							? ACTIVITY_PANE_MAX_ROWS_MAP
							: ACTIVITY_PANE_MAX_ROWS_ROWS,
					);
					for (const line of lines) {
						expect(visibleWidth(line)).toBeLessThanOrEqual(width);
					}
				}
			}
		}
	});

	test("does not pad short natural content to fill a larger row budget", () => {
		const empty = makeSnapshot();
		const theme = createNoColorTheme();
		expect(renderActivityPane(empty, 30, "rows", theme, { rowBudget: 40 })).toEqual(["Activity", "Idle"]);
		const mapIdle = renderActivityPane(empty, 36, "map", theme, { rowBudget: 40 });
		// title (1) + map (7) + idle now (1) = 9 rows
		expect(mapIdle.length).toBe(9);
		expect(mapIdle[0]).toBe("Activity");
		expect(mapIdle[8]).toBe("Idle");
	});

	test("follows budget priority: 0 -> empty, 1 -> now, 2 -> title+now, 3 -> title+now+1 feed, 6+ -> strip, 9+/12+ -> map", () => {
		const snapshot = makeRichSnapshot();
		const theme = createNoColorTheme();

		expect(renderActivityPane(snapshot, 36, "rows", theme, { rowBudget: 0 })).toEqual([]);

		const b1 = renderActivityPane(snapshot, 36, "rows", theme, { rowBudget: 1 });
		expect(b1.length).toBe(1);
		expect(b1[0]).toStartWith("● Shell · bun");

		const b2 = renderActivityPane(snapshot, 36, "rows", theme, { rowBudget: 2 });
		expect(b2.length).toBe(2);
		expect(b2[0]).toStartWith("Activity");
		expect(b2[0]).toEndWith("×3");
		expect(b2[1]).toStartWith("● Shell · bun");

		const b3 = renderActivityPane(snapshot, 36, "rows", theme, { rowBudget: 3 });
		expect(b3.length).toBe(3);
		expect(b3[0]).toStartWith("Activity");
		expect(b3[1]).toStartWith("● Shell · bun");
		// Running feed row stays pinned even with 1 feed slot.
		expect(b3[2]).toStartWith("● ");

		const b8 = renderActivityPane(snapshot, 36, "rows", theme, { rowBudget: 8 });
		expect(b8.length).toBe(8);
		// The strip has no glyph column: running stations show `×N` (even `×1`), sorted after failing ones.
		expect(b8[1]).toBe("Network !1 · Agents ×3 · Shell ×2");
		// Then idle stations by session total (Skills/You 3 before the strip-order tie-break).
		expect(b8[2]).toBe("Files ×1 · Skills 3 · You 3 · +1");

		const b9Map = renderActivityPane(snapshot, 36, "map", theme, {
			rowBudget: 9,
			contextUsage: { percent: 42, contextWindow: 200_000 },
		});
		expect(b9Map.length).toBe(9);
		expect(b9Map[1]).toContain("You");
		expect(b9Map[8]).toStartWith("● Shell · bun");

		const b12Map = renderActivityPane(snapshot, 36, "map", theme, {
			rowBudget: 12,
			contextUsage: { percent: 42, contextWindow: 200_000 },
		});
		expect(b12Map.length).toBe(12);
		expect(b12Map[8]).toStartWith("● Shell · bun");

		const b40Map = renderActivityPane(snapshot, 36, "map", theme, {
			rowBudget: 40,
			contextUsage: { percent: 42, contextWindow: 200_000 },
		});
		expect(b40Map.length).toBe(ACTIVITY_PANE_MAX_ROWS_MAP);

		const b40Rows = renderActivityPane(snapshot, 36, "rows", theme, { rowBudget: 40 });
		expect(b40Rows.length).toBe(ACTIVITY_PANE_MAX_ROWS_ROWS);
	});
});

describe("map block geometry, glyphs, counts, spokes, and core", () => {
	const previousLang = getLanguage();
	beforeEach(() => setLanguage("en"));
	afterEach(() => setLanguage(previousLang));

	test("renders the exact 7x36 map block and matches every normative column position (AC25)", () => {
		const snapshot = makeSnapshot({
			stations: {
				you: { total: 3 },
				files: { running: 1, total: 41, concurrency: 1 },
				shell: { running: 2, total: 2, concurrency: 2 },
				network: { total: 1, errors: 1 },
				browser: { total: 0 },
				memory: { total: 2 },
				agents: { total: 7 },
				skills: { total: 3 },
				hooks: { total: 0 },
			},
			model: { streaming: true },
			runningCount: 3,
		});

		const lines = renderActivityPane(snapshot, 48, "map", createNoColorTheme(), {
			rowBudget: 25,
			contextUsage: { percent: 42, contextWindow: 200_000 },
		});
		const mapRows = lines.slice(1, 1 + ACTIVITY_MAP_HEIGHT);
		expect(mapRows.length).toBe(7);

		// Map stays fixed at 36 cells even when pane width is 48.
		for (const row of mapRows) {
			expect(visibleWidth(row)).toBe(ACTIVITY_MAP_WIDTH);
			expect(cellsOf(row).length).toBe(ACTIVITY_MAP_WIDTH);
		}

		// Exact normative layout check against the specification example.
		expect(mapRows).toEqual([
			"              You ○ 3               ",
			"              ┌───┴──┐              ",
			"Files   ● 41━━┥Model ├──2  ○ Memory ",
			"Shell   ● ×2──┤ 42%  ┝━━7  ○ Agents ",
			"Network ✕ !1──┤███░░░├──3  ○ Skills ",
			"Browser ·   ──┤  ●   ├──   · Hooks  ",
			"              └──────┘              ",
		]);

		// The core `●` also marks compaction, and is blank when the model is idle.
		const coreRow = (model: { streaming: boolean; compacting: boolean }) =>
			renderActivityPane({ ...snapshot, model }, 48, "map", createNoColorTheme(), {
				rowBudget: 25,
				contextUsage: { percent: 42, contextWindow: 200_000 },
			})[6];
		expect(coreRow({ streaming: false, compacting: true })).toContain("──┤  ●   ├──");
		expect(coreRow({ streaming: false, compacting: false })).toContain("──┤      ├──");

		// Verify cell-level column indices on r0, r1, r2..r5, r6.
		const r0 = cellsOf(mapRows[0]!);
		expect(r0.slice(10, 17).join("")).toBe("    You");
		expect(r0[17]).toBe(" ");
		expect(r0[18]).toBe("○");
		expect(r0[19]).toBe(" ");
		expect(r0.slice(20, 23).join("")).toBe("3  ");

		const r1 = cellsOf(mapRows[1]!);
		expect(r1[14]).toBe("┌");
		expect(r1[18]).toBe("┴");
		expect(r1[21]).toBe("┐");

		const r3 = cellsOf(mapRows[3]!);
		expect(r3.slice(0, 7).join("")).toBe("Shell  ");
		expect(r3[7]).toBe(" ");
		expect(r3[8]).toBe("●");
		expect(r3.slice(9, 12).join("")).toBe(" ×2");
		expect(r3.slice(12, 14).join("")).toBe("──");
		expect(r3[14]).toBe("┤");
		expect(r3.slice(15, 21).join("")).toBe(" 42%  ");
		expect(r3[21]).toBe("┝");
		expect(r3.slice(22, 24).join("")).toBe("━━");
		expect(r3.slice(24, 27).join("")).toBe("7  ");
		expect(r3[27]).toBe("○");
		expect(r3[28]).toBe(" ");
		expect(r3.slice(29, 36).join("")).toBe("Agents ");

		const r6 = cellsOf(mapRows[6]!);
		expect(r6.slice(14, 22).join("")).toBe("└──────┘");
	});

	test("formats counts across boundaries 0, 9, 10, 99, 999, 1000 and enforces !N > ×N > total priority", () => {
		const theme = createNoColorTheme();
		const countAt = (station: Partial<StationSnapshot>, side: "left" | "right" = "left"): string => {
			const snap = makeSnapshot({
				stations: side === "left" ? { files: station } : { memory: station },
			});
			const row = cellsOf(renderActivityPane(snap, 36, "map", theme, { rowBudget: 12 })[3]!);
			return side === "left" ? row.slice(9, 12).join("") : row.slice(24, 27).join("");
		};

		// Totals: 0, 9, 10, 99, 999, 1000
		expect(countAt({ total: 0 })).toBe("   ");
		expect(countAt({ total: 9 })).toBe("  9");
		expect(countAt({ total: 10 })).toBe(" 10");
		expect(countAt({ total: 99 })).toBe(" 99");
		expect(countAt({ total: 999 })).toBe("999");
		expect(countAt({ total: 1000 })).toBe("1k+");
		expect(countAt({ total: 1000 }, "right")).toBe("1k+");

		// Concurrency: 2, 9, 10
		expect(countAt({ running: 2, total: 50, concurrency: 2 })).toBe(" ×2");
		expect(countAt({ running: 9, total: 50, concurrency: 9 })).toBe(" ×9");
		expect(countAt({ running: 10, total: 50, concurrency: 10 })).toBe("×9+");
		expect(countAt({ running: 3, total: 50, concurrency: 3 }, "right")).toBe("×3 ");

		// Errors beat concurrency and total: 1, 9, 10
		expect(countAt({ running: 3, total: 50, errors: 1, concurrency: 3 })).toBe(" !1");
		expect(countAt({ total: 50, errors: 9 })).toBe(" !9");
		expect(countAt({ total: 50, errors: 10 })).toBe("!9+");

		// Glyph priority: running ● > error ✕ > used ○ > unused ·
		const glyphAt = (station: Partial<StationSnapshot>): string => {
			const snap = makeSnapshot({ stations: { files: station } });
			return cellsOf(renderActivityPane(snap, 36, "map", theme, { rowBudget: 12 })[3]!)[8]!;
		};
		expect(glyphAt({ running: 1, errors: 2, total: 5, concurrency: 1 })).toBe("●");
		expect(glyphAt({ running: 0, errors: 2, total: 5, concurrency: 0 })).toBe("✕");
		expect(glyphAt({ running: 0, errors: 0, total: 5, concurrency: 0 })).toBe("○");
		expect(glyphAt({ running: 0, errors: 0, total: 0, concurrency: 0 })).toBe("·");
	});

	test("switches spoke weight at the 4/5 boundary including You junction ┴/┸ and dims unused spokes", () => {
		const { theme, calls } = createRoleSpyTheme();
		const snap = makeSnapshot({
			stations: {
				you: { total: 4 },
				files: { total: 4 },
				shell: { total: 5 },
				network: { total: 0 },
				memory: { total: 4 },
				agents: { total: 5 },
				skills: { total: 0 },
			},
		});
		const lines = renderActivityPane(snap, 36, "map", theme, { rowBudget: 12 });
		// r1: You total 4 -> thin junction ┴
		expect(cellsOf(lines[2]!)[18]).toBe("┴");
		// r2: Files total 4 -> thin spoke ── + wall ┤; Memory total 4 -> wall ├ + thin spoke ──
		expect(cellsOf(lines[3]!).slice(12, 15).join("")).toBe("──┤");
		expect(cellsOf(lines[3]!).slice(21, 24).join("")).toBe("├──");
		// r3: Shell total 5 -> heavy spoke ━━ + wall ┥; Agents total 5 -> wall ┝ + heavy spoke ━━
		expect(cellsOf(lines[4]!).slice(12, 15).join("")).toBe("━━┥");
		expect(cellsOf(lines[4]!).slice(21, 24).join("")).toBe("┝━━");

		// Unused spokes (total 0) use dim; used spokes (total >= 1) use border.
		expect(calls.some(c => c.color === "dim" && c.text === "──")).toBe(true);
		expect(calls.some(c => c.color === "border" && c.text === "──")).toBe(true);
		expect(calls.some(c => c.color === "border" && c.text === "━━")).toBe(true);

		// You total 5 switches r1 junction to heavy ┸.
		const heavyYou = renderActivityPane(
			makeSnapshot({ stations: { you: { total: 5 } } }),
			36,
			"map",
			createNoColorTheme(),
			{ rowBudget: 12 },
		);
		expect(cellsOf(heavyYou[2]!)[18]).toBe("┸");
	});

	test("renders core context percentage, 6-cell bar, and threshold theme color across undefined/49/50/70/90/100 (AC10)", () => {
		const cases: ReadonlyArray<{
			usage: ActivityContextUsage | undefined;
			pctCell: string;
			barCell: string;
			color: ThemeColor;
		}> = [
			{ usage: undefined, pctCell: "  ?   ", barCell: "░░░░░░", color: "dim" },
			{ usage: { percent: null, contextWindow: 200_000 }, pctCell: "  ?   ", barCell: "░░░░░░", color: "dim" },
			{
				usage: { percent: 49, contextWindow: 200_000 },
				pctCell: " 49%  ",
				barCell: "███░░░",
				color: getContextUsageThemeColor(getContextUsageLevel(49, 200_000)),
			},
			{
				usage: { percent: 50, contextWindow: 200_000 },
				pctCell: " 50%  ",
				barCell: "███░░░",
				color: getContextUsageThemeColor(getContextUsageLevel(50, 200_000)),
			},
			{
				usage: { percent: 70, contextWindow: 200_000 },
				pctCell: " 70%  ",
				barCell: "████░░",
				color: getContextUsageThemeColor(getContextUsageLevel(70, 200_000)),
			},
			{
				usage: { percent: 90, contextWindow: 200_000 },
				pctCell: " 90%  ",
				barCell: "█████░",
				color: getContextUsageThemeColor(getContextUsageLevel(90, 200_000)),
			},
			{
				usage: { percent: 100, contextWindow: 200_000 },
				pctCell: " 100% ",
				barCell: "██████",
				color: getContextUsageThemeColor(getContextUsageLevel(100, 200_000)),
			},
			// Token-threshold escalation on a 1M window (40% = 400k tokens >= 270k purple threshold)
			{
				usage: { percent: 40, contextWindow: 1_000_000 },
				pctCell: " 40%  ",
				barCell: "██░░░░",
				color: getContextUsageThemeColor(getContextUsageLevel(40, 1_000_000)),
			},
		];

		for (const item of cases) {
			const { theme, calls } = createRoleSpyTheme();
			const lines = renderActivityPane(makeSnapshot(), 36, "map", theme, {
				rowBudget: 12,
				contextUsage: item.usage,
			});
			expect(cellsOf(lines[4]!).slice(15, 21).join("")).toBe(item.pctCell);
			expect(cellsOf(lines[5]!).slice(15, 21).join("")).toBe(item.barCell);
			expect(calls.some(c => c.color === item.color && c.text === item.pctCell)).toBe(true);
		}

		// Snapshot itself carries no context fields (AC10).
		expect("context" in makeSnapshot()).toBe(false);
		expect("contextUsage" in new ActivityLedger().snapshot()).toBe(false);
	});
});

describe("rows-only layout, feed truncation, and ◆ model-change truncation", () => {
	const previousLang = getLanguage();
	beforeEach(() => setLanguage("en"));
	afterEach(() => setLanguage(previousLang));

	test("renders station strip status first, capped at 2 rows with +N overflow, and shows ×3 / !N (AC7)", () => {
		const snapshot = makeSnapshot({
			stations: {
				files: { total: 41 },
				shell: { total: 12 },
				agents: { running: 3, total: 9, concurrency: 3 },
				network: { total: 6, errors: 2 },
				skills: { total: 4 },
				memory: { total: 3 },
				you: { total: 2 },
				hooks: { total: 1 },
				browser: { total: 1 },
			},
			runningCount: 3,
			now: { station: "agents", name: "task" as ActivityName, more: 2 },
		});

		const lines = renderActivityPane(snapshot, 30, "rows", createNoColorTheme(), { rowBudget: 10 });
		expect(lines[0]).toBe("Activity                    ×3");
		// Strip occupies rows 1..2 (max 2 rows) and overflows remaining stations into +N without cutting an item.
		const stripLines = lines.slice(1, 3);
		// Status first: failing, then running, then by session total.
		expect(stripLines[0]).toBe("Network !2 · Agents ×3");
		expect(stripLines[1]).toStartWith("Files 41 · Shell 12");
		expect(stripLines.join(" · ")).toContain("Agents ×3");
		expect(stripLines.join(" · ")).toContain("Network !2");
		expect(stripLines[1]).toMatch(/\+\d+$/);
		for (const row of stripLines) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(30);
		}
		// Rows mode omits context percentage and model name outside ◆ rows.
		expect(lines.join("\n")).not.toContain("%");
	});

	test("strip marks a running station with ×N in text, also when it has errors", () => {
		const snapshot = makeSnapshot({
			stations: {
				network: { running: 1, total: 3, errors: 2, concurrency: 1 },
				shell: { running: 1, total: 5, concurrency: 1 },
				files: { total: 4 },
			},
			runningCount: 2,
			now: { station: "network", name: "curl" as ActivityName, more: 1 },
		});
		const lines = renderActivityPane(snapshot, 40, "rows", createNoColorTheme(), { rowBudget: 10 });
		expect(lines[1]).toBe("Network !2 ×1 · Shell ×1 · Files 4");
		const map = renderActivityPane(snapshot, 40, "map", createNoColorTheme(), { rowBudget: 12 });
		// The map keeps one value per cell; `●` marks a single running call there.
		expect(map.join("\n")).not.toContain("!2 ×1");
	});

	test("clears station !N on user message while preserving ✕ feed history (AC7)", () => {
		const ledger = new ActivityLedger();
		ledger.apply({
			type: "call_end",
			callId: "c1",
			station: "network",
			name: "curl" as ActivityName,
			failed: true,
			background: false,
		});
		const before = renderActivityPane(ledger.snapshot(), 36, "map", createNoColorTheme(), { rowBudget: 15 });
		expect(before[5]).toContain("Network ✕ !1");
		expect(before.some(line => line === "✕ Network · curl")).toBe(true);

		ledger.apply({ type: "user_message" });
		const after = renderActivityPane(ledger.snapshot(), 36, "map", createNoColorTheme(), { rowBudget: 15 });
		expect(after[5]).toContain("Network ○  1");
		expect(after[5]).not.toContain("!1");
		expect(after.some(line => line === "✕ Network · curl")).toBe(true);
	});

	test("truncates standard feed names at 24 cells max while keeping glyph, label, and +N", () => {
		const longName = "server-alpha/very-long-tool-name-01" as ActivityName;
		const snapshot = makeSnapshot({
			feed: [{ kind: "done", station: "network", name: longName, folded: 12 }],
		});
		const theme = createNoColorTheme();

		// Wide pane (60): name is still capped at 24 cells.
		const wide = renderActivityPane(snapshot, 60, "rows", theme, { rowBudget: 10 });
		const wideFeed = wide.at(-1)!;
		expect(wideFeed).toStartWith("· Network · ");
		expect(wideFeed).toEndWith(" +12");
		const displayedWideName = wideFeed.slice("· Network · ".length, -4);
		expect(visibleWidth(displayedWideName)).toBe(24);

		// Narrow pane (24): shrinks name first, keeping glyph, label, and +12 intact.
		const mid = renderActivityPane(snapshot, 24, "rows", theme, { rowBudget: 10 });
		const midFeed = mid.at(-1)!;
		expect(visibleWidth(midFeed)).toBeLessThanOrEqual(24);
		expect(midFeed).toStartWith("· Network · ");
		expect(midFeed).toEndWith(" +12");

		// Very narrow pane (15): < 1 cell for name -> drops ` · name` completely, keeps glyph, label, +12.
		const tight = renderActivityPane(snapshot, 15, "rows", theme, { rowBudget: 10 });
		const tightFeed = tight.at(-1)!;
		expect(tightFeed).toBe("· Network +12");
		expect(visibleWidth(tightFeed)).toBeLessThanOrEqual(15);
	});

	test("applies all 3 stages of ◆ model-change truncation and omits provider", () => {
		const row: FeedRow = {
			kind: "model-change",
			station: "model",
			previousName: "anthropic/claude-sonnet-4-5" as ActivityName,
			name: "anthropic/claude-opus-4-6" as ActivityName,
			folded: 0,
		};
		const snapshot = makeSnapshot({ feed: [row] });
		const theme = createNoColorTheme();
		const renderRow = (width: number) => renderActivityPane(snapshot, width, "rows", theme, { rowBudget: 5 }).at(-1)!;

		// Stage 1: full `old → new` (provider stripped).
		const full = renderRow(60);
		expect(full).toBe("◆ Model · claude-sonnet-4-5 → claude-opus-4-6");
		expect(full).not.toContain("anthropic");

		// Stage 2: the new ID keeps its width, the old ID gets the rest (width 36 -> nameArea 26,
		// old room 26 - 3 - 15 = 8).
		const oldShortened = renderRow(36);
		expect(oldShortened).toBe("◆ Model · claude-… → claude-opus-4-6");
		// Boundary: 6 cells left keeps the old ID (width 34), 5 cells drops it (width 33).
		expect(renderRow(34)).toBe("◆ Model · claud… → claude-opus-4-6");
		expect(renderRow(33)).toBe("◆ Model · → claude-opus-4-6");

		// Stage 3: under 6 cells left for the old ID (80x24 pane width 30 -> nameArea 20) -> `→ new`.
		const arrowOnly = renderRow(30);
		expect(arrowOnly).toBe("◆ Model · → claude-opus-4-6");
		const arrowShortNew = renderRow(18);
		expect(visibleWidth(arrowShortNew)).toBeLessThanOrEqual(18);
		expect(arrowShortNew).toStartWith("◆ Model · → ");
		expect(arrowShortNew).not.toContain("sonnet");

		// Extreme narrow (width 12 -> nameArea 2, cannot fit `→ x`) -> `◆ Model` never shrinks.
		const prefixOnly = renderRow(12);
		expect(prefixOnly).toBe("◆ Model");
	});
});

describe("ASCII preset, no-color mode, and localization", () => {
	const previousLang = getLanguage();
	afterEach(() => setLanguage(previousLang));

	test("ASCII preset contains zero non-ASCII characters across map, rows, counts, and truncated feed", () => {
		setLanguage("en");
		const snapshot = makeRichSnapshot();
		const asciiTheme = createNoColorTheme("ascii");

		for (const [width, layout] of [
			[30, "rows"],
			[36, "map"],
			[18, "rows"],
		] as const) {
			const lines = renderActivityPane(snapshot, width, layout, asciiTheme, {
				rowBudget: 25,
				contextUsage: { percent: 72, contextWindow: 200_000 },
			});
			for (const line of lines) {
				expect(NON_ASCII_RE.test(line)).toBe(false);
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}

		// Verify concrete ASCII symbol mappings on the map and feed.
		const mapLines = renderActivityPane(snapshot, 36, "map", asciiTheme, {
			rowBudget: 25,
			contextUsage: { percent: 72, contextWindow: 200_000 },
		});
		expect(mapLines[0]).toContain("x3");
		expect(mapLines[2]).toContain("+---+--+");
		expect(mapLines[3]).toContain("==|Model |--");
		expect(mapLines[4]).toContain("x2==| 72%  |==x3");
		expect(mapLines[5]).toContain("x !1--|####..|--");
		expect(mapLines[6]).toContain(".   --|  *   |--");
		expect(mapLines.some(line => line.includes("# Model - ") && line.includes("->"))).toBe(true);
	});

	test("sanitizes tabs, control chars, and embedded newlines in displayed strings", () => {
		setLanguage("en");
		const dirtySnapshot = makeSnapshot({
			now: { station: "shell", name: "bun\t\x1b[31mred\x1b[0m\nline2" as ActivityName, more: 0 },
			feed: [
				{
					kind: "done",
					station: "files",
					name: "read\tfile\r\nnext" as ActivityName,
					folded: 0,
				},
			],
		});
		const lines = renderActivityPane(dirtySnapshot, 36, "rows", createNoColorTheme(), { rowBudget: 10 });
		for (const line of lines) {
			expect(line).not.toContain("\t");
			expect(line).not.toContain("\n");
			expect(line).not.toContain("\r");
			expect(ANSI_SGR_RE.test(line)).toBe(false);
			expect(visibleWidth(line)).toBeLessThanOrEqual(36);
		}
	});

	test("no-color theme emits zero SGR escape sequences while keeping textual state", () => {
		setLanguage("en");
		const lines = renderActivityPane(makeRichSnapshot(), 36, "map", createNoColorTheme("unicode"), {
			rowBudget: 25,
			contextUsage: { percent: 90, contextWindow: 200_000 },
		});
		for (const line of lines) {
			expect(ANSI_SGR_RE.test(line)).toBe(false);
		}
		expect(lines.join("\n")).toContain("●");
		expect(lines.join("\n")).toContain("✕");
		expect(lines.join("\n")).toContain("!1");
		expect(lines.join("\n")).toContain("×2");
		expect(lines.join("\n")).toContain("◆ Model");
	});

	test("STATION_LABELS are ASCII <= 7 cells and ko/ja/zh locales preserve 7x36 map geometry and width bounds (AC25)", () => {
		for (const label of Object.values(STATION_LABELS)) {
			expect(NON_ASCII_RE.test(label)).toBe(false);
			expect(visibleWidth(label)).toBeLessThanOrEqual(7);
		}

		const locales: readonly Lang[] = ["en", "ko", "ja", "zh", "de", "es", "fr"];
		const idle = makeSnapshot();
		const rich = makeRichSnapshot();
		const theme = createNoColorTheme();

		for (const lang of locales) {
			setLanguage(lang);
			// Idle title + idle message fit narrow 30-cell rows mode and 36-cell map mode.
			const idleRows = renderActivityPane(idle, 30, "rows", theme, { rowBudget: 10 });
			expect(idleRows.length).toBe(2);
			for (const line of idleRows) expect(visibleWidth(line)).toBeLessThanOrEqual(30);

			// Map block in every locale is still 7x36 with exact glyph (8, 27) and core wall (14, 21) columns.
			const richMap = renderActivityPane(rich, 36, "map", theme, {
				rowBudget: 25,
				contextUsage: { percent: 50, contextWindow: 200_000 },
			});
			expect(visibleWidth(richMap[0]!)).toBeLessThanOrEqual(36);
			const mapBlock = richMap.slice(1, 8);
			expect(mapBlock.length).toBe(7);
			for (const row of mapBlock) {
				expect(visibleWidth(row)).toBe(36);
			}
			for (let r = 2; r <= 5; r++) {
				const rowCells = cellsOf(mapBlock[r]!);
				expect(["●", "✕", "○", "·"]).toContain(rowCells[8]!);
				expect(["┤", "┥"]).toContain(rowCells[14]!);
				expect(["├", "┝"]).toContain(rowCells[21]!);
				expect(["●", "✕", "○", "·"]).toContain(rowCells[27]!);
			}
		}
	});
});

describe("ActivityMapPane memoization, hysteresis, and SidePaneSplitViewComponent host", () => {
	const previousLang = getLanguage();
	beforeEach(() => {
		setLanguage("en");
		__activityMapPerfCounters.reset();
		__activityMapPerfCounters.enable();
		__sidePanePerfCounters.reset();
		__sidePanePerfCounters.enable();
	});
	afterEach(() => {
		setLanguage(previousLang);
		__activityMapPerfCounters.disable();
		__activityMapPerfCounters.reset();
		__sidePanePerfCounters.disable();
		__sidePanePerfCounters.reset();
	});

	test("returns the identical array reference on memo hit and invalidates on every key component", () => {
		const ledger = new ActivityLedger();
		let preset: SymbolPreset = "unicode";
		const theme: ActivityMapTheme = {
			fg: (_color, text) => text,
			bold: text => text,
			getSymbolPreset: () => preset,
		};
		let usage: ActivityContextUsage | undefined = { percent: 49.1, contextWindow: 200_000 };
		const pane = new ActivityMapPane(ledger, theme, { getContextUsage: () => usage });
		expect(pane.bounded).toBe(true);

		// First render at budget 12 enters map mode.
		const r1 = pane.render(36, { rowBudget: 12, terminalRows: 36 });
		expect(pane.mapVisible).toBe(true);
		expect(__activityMapPerfCounters.memoMisses).toBe(1);
		expect(__activityMapPerfCounters.memoHits).toBe(0);

		// Identical inputs (including fractional context pct that rounds to the same integer & level) -> memo hit.
		usage = { percent: 49.4, contextWindow: 200_000 };
		const r2 = pane.render(36, { rowBudget: 12, terminalRows: 36 });
		expect(r2).toBe(r1);
		expect(__activityMapPerfCounters.memoHits).toBe(1);

		// Context percentage int change -> miss.
		usage = { percent: 50, contextWindow: 200_000 };
		const r3 = pane.render(36, { rowBudget: 12, terminalRows: 36 });
		expect(r3).not.toBe(r1);

		// Context level change at same integer pct (token threshold) -> miss.
		usage = { percent: 40, contextWindow: 200_000 };
		const r4a = pane.render(36, { rowBudget: 12, terminalRows: 36 });
		usage = { percent: 40, contextWindow: 1_000_000 };
		const r4b = pane.render(36, { rowBudget: 12, terminalRows: 36 });
		expect(r4b).not.toBe(r4a);

		// Ledger mutationEpoch change -> miss; no-op ledger event -> hit.
		ledger.apply({ type: "user_message" });
		const r5 = pane.render(36, { rowBudget: 12, terminalRows: 36 });
		expect(r5).not.toBe(r4b);
		ledger.apply({ type: "subagents", count: 0 }); // no-op
		expect(pane.render(36, { rowBudget: 12, terminalRows: 36 })).toBe(r5);

		// Width change -> miss.
		const r6 = pane.render(48, { rowBudget: 12, terminalRows: 36 });
		expect(r6).not.toBe(r5);

		// rowBudget change -> miss (still mapVisible = true at 10).
		const r7 = pane.render(48, { rowBudget: 10, terminalRows: 36 });
		expect(r7).not.toBe(r6);
		expect(pane.mapVisible).toBe(true);

		// Dropping below 9 flips mapVisible to false -> miss.
		const r8 = pane.render(48, { rowBudget: 8, terminalRows: 36 });
		expect(r8).not.toBe(r7);
		expect(pane.mapVisible).toBe(false);

		// Theme invalidation -> miss.
		pane.invalidateTheme();
		const r9 = pane.render(48, { rowBudget: 8, terminalRows: 36 });
		expect(r9).not.toBe(r8);

		// Symbol preset change -> miss.
		preset = "ascii";
		const r10 = pane.render(48, { rowBudget: 8, terminalRows: 36 });
		expect(r10).not.toBe(r9);

		// Locale change -> miss.
		setLanguage("ko");
		const r11 = pane.render(48, { rowBudget: 8, terminalRows: 36 });
		expect(r11).not.toBe(r10);
		expect(r11[0]).toContain("활동");
	});

	test("composes inside SidePaneSplitViewComponent with zero budget violations and width <= terminal cols (AC4, AC5)", () => {
		const ledger = new ActivityLedger();
		ledger.apply({ type: "call_start", callId: "1", station: "files", name: "read" as ActivityName });
		const left: Component = {
			render: () => Array.from({ length: 30 }, (_, i) => `transcript line ${i}`),
			invalidate: () => {},
		};
		const hostTheme = { fg: (_c: "dim", text: string) => text, boxSharp: { vertical: "│" } };
		let terminalRows = 36;
		const split = new SidePaneSplitViewComponent(left, hostTheme, {
			getRowsBelow: () => 5,
			getTerminalRows: () => terminalRows,
		});
		const pane = new ActivityMapPane(ledger, createNoColorTheme(), {
			getContextUsage: () => ({ percent: 42, contextWindow: 200_000 }),
		});
		split.setPane(pane);

		// 64 cols: pane hidden, transcript full width.
		expect(split.effectivePaneVisible(64)).toBe(false);
		expect(split.render(64).length).toBe(30);

		// 80x24: 30-cell rows-only.
		terminalRows = 24;
		const at80 = split.render(80);
		expect(at80.length).toBe(30);
		expect(pane.mapVisible).toBe(false);
		for (const line of at80) expect(visibleWidth(line)).toBeLessThanOrEqual(80);

		// 120x36: 36-cell map mode.
		terminalRows = 36;
		const at120 = split.render(120);
		expect(at120.length).toBe(30);
		expect(pane.mapVisible).toBe(true);
		for (const line of at120) expect(visibleWidth(line)).toBeLessThanOrEqual(120);
		expect(at120.some(line => line.includes("Model "))).toBe(true);
		expect(__sidePanePerfCounters.budgetViolations).toBe(0);
	});

	test("accepts the real Theme instance via getter without casts", async () => {
		await initTheme();
		const ledger = new ActivityLedger();
		ledger.apply({ type: "call_start", callId: "t1", station: "shell", name: "bun" as ActivityName });
		const pane = new ActivityMapPane(ledger, () => globalTheme, {
			getContextUsage: () => ({ percent: 65, contextWindow: 200_000 }),
		});
		const lines = pane.render(36, { rowBudget: 15, terminalRows: 36 });
		expect(lines.length).toBeGreaterThanOrEqual(9);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(36);
	});
});
