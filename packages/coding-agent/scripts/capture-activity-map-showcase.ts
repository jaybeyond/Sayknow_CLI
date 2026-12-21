import * as fs from "node:fs/promises";
import * as path from "node:path";
import { visibleWidth } from "@sayknow-cli/tui";
import { SIXEL_FALLBACK_PLACEHOLDER } from "../src/modes/components/side-pane-split";
import {
	ACTIVITY_MAP_SHOWCASE_ENTRIES,
	ACTIVITY_MAP_SHOWCASE_EXPECTED_MODES,
	ACTIVITY_MAP_SHOWCASE_KEYS,
	type ActivityMapShowcaseEntry,
	type ActivityMapShowcaseKey,
	type ActivityMapShowcaseLocale,
	type ActivityMapShowcaseMode,
	type ActivityMapShowcaseRenderMode,
	AMBIGUOUS_WIDTH_ASSUMPTION,
	inspectActivityMapFrame,
	LOCALIZED_ACTIVITY_IDLE,
	LOCALIZED_ACTIVITY_TITLES,
	renderActivityMapShowcase,
	validateMapBlock,
} from "../test/fixtures/tui/activity-map-showcase";
import { ansiToHtml } from "./capture-sticky-viewport-showcase";

const COMMAND = "bun packages/coding-agent/scripts/capture-activity-map-showcase.ts --out .skc/qa/activity-map-<run>";
const VERIFY_COMMAND =
	"bun packages/coding-agent/scripts/capture-activity-map-showcase.ts --root .skc/qa/activity-map-<run>";
const FIXTURE_REVISION = "activity-map-showcase-v1";
const TOOL_VERSION = "activity-map-showcase-production-tui-v1";
const TIMESTAMP = "1970-01-01T00:00:00.000Z";
const FIXTURE_SOURCE = "packages/coding-agent/test/fixtures/tui/activity-map-showcase.ts";
const PAYLOADS = ["terminal.txt", "terminal-ansi.txt", "terminal.html", "metadata.json"] as const;
const FONT_RENDERING_ASSUMPTIONS = `Embedded red-octopus theme at deterministic truecolor; HTML uses a monospace terminal fallback stack. ${AMBIGUOUS_WIDTH_ASSUMPTION}`;
const WRAPPING_TRUNCATION_POLICY =
	"Activity pane lines pass sanitizeText and replaceTabs, are measured with ANSI-aware visibleWidth, and are truncated rather than wrapped so no CJK phrase can break mid-phrase; the host enforces I1 (viewport bound), I2 (row-count neutral), and I3 (same-frame rowsBelow).";
const NON_ASCII_RE = /[^\x00-\x7F]/;
const ANSI_CSI_RE = /\x1b\[/;
const ANSI_COLOR_RE = /\x1b\[[0-9;]*(?:3[0-9]|38;)/;

/** Independent literal oracle for verifier checks (39 keys per plan L651-670). */
const ORACLE_KEYS: readonly ActivityMapShowcaseKey[] = [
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
	"working-mixed/80x24/unicode-color/ko",
	"working-mixed/120x36/unicode-color/ko",
	"working-mixed/80x24/unicode-color/ja",
	"working-mixed/120x36/unicode-color/ja",
	"working-mixed/80x24/unicode-color/zh",
	"working-mixed/120x36/unicode-color/zh",
	"empty-idle/120x36/unicode-color/ko",
	"empty-idle/120x36/unicode-color/ja",
	"empty-idle/120x36/unicode-color/zh",
	"working-mixed/80x24/ascii-no-color/en",
	"working-mixed/120x36/ascii-no-color/en",
	"error-marked/120x36/ascii-no-color/en",
];

/** Canonical HTML conversion reusing capture-sticky-viewport-showcase's SGR-to-HTML renderer. */
export function renderActivityMapHtml(ansi: string): string {
	return ansiToHtml(ansi).replace("<title>Sticky viewport showcase</title>", "<title>Activity map showcase</title>");
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (value: string): string => new Bun.CryptoHasher("sha256").update(value).digest("hex");

function fail(message: string): never {
	throw new Error(`Activity map showcase evidence invalid: ${message}`);
}

function asObject(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) fail(`${label} must be an array`);
	return value;
}

function expectExactStrings(value: unknown, expected: readonly string[], label: string): void {
	if (
		!Array.isArray(value) ||
		value.length !== expected.length ||
		value.some((item, index) => item !== expected[index])
	) {
		fail(`${label} differs from expected immutable list`);
	}
}

async function readJsonFile(filePath: string, label: string): Promise<Record<string, unknown>> {
	try {
		return asObject(JSON.parse(await Bun.file(filePath).text()), label);
	} catch (error) {
		return fail(`${label} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function listAllRelativeFiles(root: string): Promise<string[]> {
	const result: string[] = [];
	const walk = async (directory: string): Promise<void> => {
		for (const item of await fs.readdir(directory, { withFileTypes: true })) {
			const target = path.join(directory, item.name);
			if (item.isDirectory()) await walk(target);
			else if (item.isFile()) result.push(path.relative(root, target).split(path.sep).join("/"));
			else fail(`unsupported filesystem entry ${target}`);
		}
	};
	await walk(root);
	return result.sort();
}

interface ManifestFileRecord {
	readonly path: string;
	readonly sha256: string;
	readonly byte_length: number;
}

interface ManifestEntryRecord {
	readonly key: ActivityMapShowcaseKey;
	readonly state_id: string;
	readonly viewport: { readonly id: string; readonly columns: number; readonly rows: number };
	readonly render_mode: ActivityMapShowcaseRenderMode;
	readonly locale: ActivityMapShowcaseLocale;
	readonly expected_mode: ActivityMapShowcaseMode;
	readonly files: readonly ManifestFileRecord[];
}

async function captureEntry(entry: ActivityMapShowcaseEntry, root: string): Promise<ManifestEntryRecord> {
	const rendered = await renderActivityMapShowcase(entry);
	if (rendered.detectedMode !== entry.expectedMode) {
		throw new Error(`${entry.key}: detected mode ${rendered.detectedMode} !== expected ${entry.expectedMode}`);
	}
	const directory = path.join(root, ...entry.key.split("/"));
	await fs.mkdir(directory, { recursive: true });

	const metadata = json({
		schema_version: 1,
		entry_key: entry.key,
		state_id: entry.stateId,
		fixture_revision: FIXTURE_REVISION,
		tool_version: TOOL_VERSION,
		capture_timestamp: TIMESTAMP,
		command_or_replay_source: COMMAND,
		fixture_source: FIXTURE_SOURCE,
		terminal: {
			id: entry.viewport.id,
			columns: entry.viewport.columns,
			rows: entry.viewport.rows,
			font_rendering_assumptions: FONT_RENDERING_ASSUMPTIONS,
			ambiguous_width_assumption: AMBIGUOUS_WIDTH_ASSUMPTION,
			wrapping_truncation_policy: WRAPPING_TRUNCATION_POLICY,
		},
		render_mode: entry.renderMode,
		symbols: entry.symbols,
		color: entry.color,
		ansi_mode: entry.renderMode === "unicode-color",
		locale: entry.locale,
		expected_mode: entry.expectedMode,
		actual_mode: rendered.detectedMode,
		source_revision: rendered.sourceRevision,
		state: rendered.state,
		provenance: {
			capture_mode: "production-tui-virtual-terminal",
			live_pty: false,
			network: false,
			fixed_clock: true,
			author_identity: "capture-activity-map-showcase",
			executor_identity: "capture-activity-map-showcase",
		},
	});

	const contents: Record<(typeof PAYLOADS)[number], string> = {
		"terminal.txt": rendered.terminalText,
		"terminal-ansi.txt": rendered.terminalAnsiText,
		"terminal.html": renderActivityMapHtml(rendered.terminalAnsiText),
		"metadata.json": metadata,
	};

	const files: ManifestFileRecord[] = await Promise.all(
		PAYLOADS.map(async name => {
			const content = contents[name];
			await Bun.write(path.join(directory, name), content);
			return {
				path: `${entry.key}/${name}`,
				sha256: sha256(content),
				byte_length: Buffer.byteLength(content),
			};
		}),
	);

	return {
		key: entry.key,
		state_id: entry.stateId,
		viewport: entry.viewport,
		render_mode: entry.renderMode,
		locale: entry.locale,
		expected_mode: entry.expectedMode,
		files,
	};
}

/** Capture all 39 deterministic showcase entries and write manifest.json under `outDir`. */
export async function captureActivityMapShowcase(outDir: string): Promise<string> {
	const root = path.resolve(outDir);
	await fs.mkdir(root, { recursive: true });
	const entries: ManifestEntryRecord[] = [];
	for (const entry of ACTIVITY_MAP_SHOWCASE_ENTRIES) {
		entries.push(await captureEntry(entry, root));
	}
	const manifest = json({
		schema_version: 1,
		fixture_revision: FIXTURE_REVISION,
		tool_version: TOOL_VERSION,
		command: COMMAND,
		capture_timestamp: TIMESTAMP,
		expected_entry_count: ACTIVITY_MAP_SHOWCASE_KEYS.length,
		entry_count: entries.length,
		ordered_keys: ACTIVITY_MAP_SHOWCASE_KEYS,
		provenance: {
			capture_mode: "production-tui-virtual-terminal",
			live_pty: false,
			network: false,
			fixed_clock: true,
			author_identity: "capture-activity-map-showcase",
			executor_identity: "capture-activity-map-showcase",
		},
		entries,
	});
	await Bun.write(path.join(root, "manifest.json"), manifest);
	return root;
}

function validateStateEvidence(
	key: ActivityMapShowcaseKey,
	stateId: string,
	locale: ActivityMapShowcaseLocale,
	renderMode: ActivityMapShowcaseRenderMode,
	expectedMode: ActivityMapShowcaseMode,
	columns: number,
	text: string,
	ansi: string,
	state: Record<string, unknown>,
	rightSlices: readonly string[],
): void {
	const isAscii = renderMode === "ascii-no-color";
	const rightJoined = rightSlices.join("\n");

	if (stateId === "empty-idle") {
		const idle = LOCALIZED_ACTIVITY_IDLE[locale];
		if (!rightJoined.includes(idle)) fail(`entry ${key} missing localized idle text ${JSON.stringify(idle)}`);
	}
	if (stateId === "working-mixed") {
		const title = LOCALIZED_ACTIVITY_TITLES[locale];
		if (!rightJoined.includes(title)) fail(`entry ${key} missing localized title ${JSON.stringify(title)}`);
	}
	if (stateId === "concurrent-x3") {
		const badge = isAscii ? "x3" : "×3";
		if (!rightJoined.includes(badge)) fail(`entry ${key} missing concurrency badge ${badge}`);
	}
	if (stateId === "error-marked") {
		const errGlyph = isAscii ? "x" : "✕";
		if (!rightJoined.includes(errGlyph) || !rightJoined.includes("!")) {
			fail(`entry ${key} missing error glyph or !N indicator`);
		}
	}
	if (stateId === "error-cleared") {
		if (!rightJoined.includes("✕")) fail(`entry ${key} missing preserved ✕ feed row after error clear`);
		const mapBlock = validateMapBlock(rightSlices, isAscii);
		if (!mapBlock.valid) fail(`entry ${key} map block invalid: ${mapBlock.reason}`);
		const mapText = rightSlices.slice(mapBlock.startRow, mapBlock.startRow + 7).join("\n");
		if (mapText.includes("!")) fail(`entry ${key} still shows !N error badge on map after user message`);
	}
	if (stateId === "model-change") {
		if (!rightJoined.includes("◆ Model")) fail(`entry ${key} missing ◆ Model row`);
	}
	if (stateId === "context-warning") {
		if (!rightJoined.includes("62%")) fail(`entry ${key} missing 62% context warning reading`);
	}
	if (stateId === "context-error") {
		if (!rightJoined.includes("94%")) fail(`entry ${key} missing 94% context error reading`);
	}
	if (stateId === "feed-folded") {
		if (!/\+\d+/.test(rightJoined)) fail(`entry ${key} missing +N folded feed count`);
	}
	if (stateId === "feed-running-pinned") {
		if (!rightJoined.includes("●")) fail(`entry ${key} missing pinned running feed rows`);
	}
	if (stateId === "budget-tight") {
		const rowBudget = state.row_budget;
		const paneRowCount = state.pane_row_count;
		if (typeof rowBudget !== "number" || typeof paneRowCount !== "number" || paneRowCount > rowBudget) {
			fail(`entry ${key} budget-tight row count exceeds row budget`);
		}
		if (columns >= 120 && (rowBudget >= 9 || state.map_visible !== false)) {
			fail(`entry ${key} budget-tight at 120x36 must have row_budget < 9 and map_visible === false`);
		}
	}
	if (stateId === "fresh-session") {
		if (!text.includes("Sayknow-CLI")) fail(`entry ${key} missing WelcomeComponent header`);
		if (state.transcript_rows !== 3) fail(`entry ${key} fresh-session must have exactly 3 transcript rows`);
		const paneRowCount = state.pane_row_count;
		if (typeof paneRowCount !== "number" || paneRowCount < 0 || paneRowCount > 3) {
			fail(`entry ${key} fresh-session pane rows must stay within 0..3 (I2), got ${String(paneRowCount)}`);
		}
	}
	if (stateId === "irc-exclusive") {
		if (!rightJoined.includes("0-Main") || !rightJoined.includes("→")) {
			fail(`entry ${key} missing IRC sidebar message evidence`);
		}
		const nonBlankRight = rightSlices.filter(slice => slice.trim().length > 0);
		if (nonBlankRight.some(slice => slice.trim() === "Activity" || slice.trim().startsWith("Activity "))) {
			fail(`entry ${key} leaked Activity title alongside IRC`);
		}
		if (validateMapBlock(rightSlices, isAscii).valid) {
			fail(`entry ${key} leaked Activity map block alongside IRC`);
		}
	}
	if (stateId === "narrow-yield") {
		if (expectedMode !== "none" || rightSlices.length !== 0) {
			fail(`entry ${key} narrow-yield must hide split pane`);
		}
	}
	if (stateId === "manual-history") {
		if (text.includes("New output — type to follow")) {
			fail(`entry ${key} lit manual output notice for activity pane update`);
		}
		if (state.manual_history !== true || state.pane_offscreen !== true || state.manual_notice_visible !== false) {
			fail(`entry ${key} manual-history metadata invariants mismatch`);
		}
		if (rightSlices.some(slice => slice.trim().length > 0)) {
			fail(`entry ${key} manual-history visible right pane must be off-screen (blank)`);
		}
	}
	if (stateId === "sixel-hidden") {
		if (!text.includes(SIXEL_FALLBACK_PLACEHOLDER)) {
			fail(`entry ${key} missing SIXEL_FALLBACK_PLACEHOLDER in transcript`);
		}
		if (ansi.includes("\x1bP")) fail(`entry ${key} leaked raw SIXEL escape into ANSI output`);
	}
}

/** Verify a captured directory against the 39-key plan matrix and DESIGN.md contracts. */
export async function verifyActivityMapShowcase(rootInput: string): Promise<void> {
	const root = path.resolve(rootInput);
	const manifestPath = path.join(root, "manifest.json");
	const manifest = await readJsonFile(manifestPath, "manifest");

	if (
		manifest.schema_version !== 1 ||
		manifest.fixture_revision !== FIXTURE_REVISION ||
		manifest.tool_version !== TOOL_VERSION ||
		manifest.command !== COMMAND ||
		manifest.capture_timestamp !== TIMESTAMP ||
		manifest.expected_entry_count !== ORACLE_KEYS.length ||
		manifest.entry_count !== ORACLE_KEYS.length
	) {
		fail("manifest header or counts mismatch");
	}
	expectExactStrings(manifest.ordered_keys, ORACLE_KEYS, "manifest ordered_keys");

	const provenance = asObject(manifest.provenance, "manifest provenance");
	if (
		provenance.capture_mode !== "production-tui-virtual-terminal" ||
		provenance.live_pty !== false ||
		provenance.network !== false ||
		provenance.fixed_clock !== true
	) {
		fail("manifest provenance mismatch");
	}

	const entries = asArray(manifest.entries, "manifest entries");
	if (entries.length !== ORACLE_KEYS.length) {
		fail(`manifest entries count ${entries.length} !== ${ORACLE_KEYS.length}`);
	}

	for (let index = 0; index < ORACLE_KEYS.length; index += 1) {
		const key = ORACLE_KEYS[index]!;
		const expectedMode = ACTIVITY_MAP_SHOWCASE_EXPECTED_MODES[key];
		const [stateId, viewportId, renderMode, locale] = key.split("/") as [
			string,
			string,
			ActivityMapShowcaseRenderMode,
			ActivityMapShowcaseLocale,
		];
		const [columns, rows] = viewportId.split("x").map(Number) as [number, number];
		const isAscii = renderMode === "ascii-no-color";

		const entry = asObject(entries[index], `entry ${key}`);
		if (
			entry.key !== key ||
			entry.state_id !== stateId ||
			entry.render_mode !== renderMode ||
			entry.locale !== locale ||
			entry.expected_mode !== expectedMode
		) {
			fail(`manifest entry ${key} metadata mismatch`);
		}
		const viewport = asObject(entry.viewport, `entry ${key} viewport`);
		if (viewport.id !== viewportId || viewport.columns !== columns || viewport.rows !== rows) {
			fail(`manifest entry ${key} viewport mismatch`);
		}

		const listedFiles = asArray(entry.files, `entry ${key} files`);
		if (listedFiles.length !== PAYLOADS.length) fail(`entry ${key} file list length mismatch`);
		expectExactStrings(
			listedFiles.map(item => asObject(item, `entry ${key} file`).path),
			PAYLOADS.map(name => `${key}/${name}`),
			`entry ${key} payload paths`,
		);

		for (const item of listedFiles) {
			const record = asObject(item, `entry ${key} file`);
			if (
				typeof record.path !== "string" ||
				typeof record.sha256 !== "string" ||
				!Number.isInteger(record.byte_length)
			) {
				fail(`entry ${key} malformed manifest file record`);
			}
			const content = await Bun.file(path.join(root, record.path)).text();
			if (sha256(content) !== record.sha256 || Buffer.byteLength(content) !== record.byte_length) {
				fail(`entry ${key} digest or byte_length mismatch for ${record.path}`);
			}
		}

		const text = await Bun.file(path.join(root, key, "terminal.txt")).text();
		const ansi = await Bun.file(path.join(root, key, "terminal-ansi.txt")).text();
		const html = await Bun.file(path.join(root, key, "terminal.html")).text();
		const metadata = await readJsonFile(path.join(root, key, "metadata.json"), `metadata ${key}`);

		// 1. Stripped ANSI == text & canonical HTML
		if (Bun.stripANSI(ansi) !== text) fail(`entry ${key} stripped ANSI !== terminal.txt`);
		if (html !== renderActivityMapHtml(ansi)) fail(`entry ${key} terminal.html !== canonical ANSI HTML`);

		// 2. Dimensions & row cell widths <= terminal width
		if (!text.endsWith("\n")) fail(`entry ${key} terminal.txt missing trailing newline`);
		const lines = text.slice(0, -1).split("\n");
		if (lines.length !== rows) fail(`entry ${key} expected ${rows} terminal rows, got ${lines.length}`);
		for (let r = 0; r < lines.length; r += 1) {
			const row = lines[r]!;
			const wVis = visibleWidth(row);
			const wBun = Bun.stringWidth(row);
			if (wVis > columns || wBun > columns) {
				fail(`entry ${key} row ${r} cell width (${wVis}/${wBun}) exceeds terminal width ${columns}`);
			}
		}

		// 3. ASCII / no-color mode agreement
		if (isAscii) {
			if (ANSI_CSI_RE.test(ansi)) fail(`entry ${key} ascii-no-color contains ANSI escape sequences`);
			if (locale === "en" && NON_ASCII_RE.test(text)) {
				fail(`entry ${key} ascii-no-color/en contains non-ASCII characters`);
			}
		} else if (!ANSI_COLOR_RE.test(ansi)) {
			fail(`entry ${key} unicode-color missing ANSI SGR color sequences`);
		}

		// 4. Metadata completeness (expected mode, locale, Ambiguous-width assumption)
		const metaTerminal = asObject(metadata.terminal, `metadata ${key} terminal`);
		const metaState = asObject(metadata.state, `metadata ${key} state`);
		const metaProvenance = asObject(metadata.provenance, `metadata ${key} provenance`);
		if (
			metadata.schema_version !== 1 ||
			metadata.entry_key !== key ||
			metadata.state_id !== stateId ||
			metadata.fixture_revision !== FIXTURE_REVISION ||
			metadata.tool_version !== TOOL_VERSION ||
			metadata.capture_timestamp !== TIMESTAMP ||
			metadata.command_or_replay_source !== COMMAND ||
			metadata.fixture_source !== FIXTURE_SOURCE ||
			metadata.render_mode !== renderMode ||
			metadata.symbols !== (isAscii ? "ascii" : "unicode") ||
			metadata.color !== (isAscii ? "no-color" : "color") ||
			metadata.ansi_mode !== !isAscii ||
			metadata.locale !== locale ||
			metadata.expected_mode !== expectedMode ||
			metadata.actual_mode !== expectedMode ||
			metaTerminal.id !== viewportId ||
			metaTerminal.columns !== columns ||
			metaTerminal.rows !== rows ||
			metaTerminal.font_rendering_assumptions !== FONT_RENDERING_ASSUMPTIONS ||
			metaTerminal.ambiguous_width_assumption !== AMBIGUOUS_WIDTH_ASSUMPTION ||
			metaTerminal.wrapping_truncation_policy !== WRAPPING_TRUNCATION_POLICY ||
			metaProvenance.capture_mode !== "production-tui-virtual-terminal" ||
			metaProvenance.live_pty !== false ||
			metaProvenance.network !== false ||
			metaProvenance.fixed_clock !== true
		) {
			fail(`metadata schema mismatch for ${key}`);
		}

		// 5. Actual mode == expected mode & map block column positions
		const offscreenRaw = metaState.offscreen_pane_lines;
		const offscreenPaneLines = Array.isArray(offscreenRaw)
			? offscreenRaw.filter((item): item is string => typeof item === "string")
			: [];
		const inspection = inspectActivityMapFrame(text, {
			columns,
			renderMode,
			locale,
			offscreenPaneLines,
		});
		if (inspection.detectedMode !== expectedMode) {
			fail(`entry ${key} detected mode ${inspection.detectedMode} !== expected ${expectedMode}`);
		}
		if (expectedMode === "map") {
			if (!inspection.mapBlock.valid) {
				fail(`entry ${key} map block column check failed: ${inspection.mapBlock.reason ?? "invalid"}`);
			}
			if (stateId !== "manual-history") {
				const visibleCheck = validateMapBlock(inspection.rightSlices, isAscii);
				if (!visibleCheck.valid) {
					fail(`entry ${key} visible map block column check failed: ${visibleCheck.reason ?? "invalid"}`);
				}
			}
		}

		validateStateEvidence(
			key,
			stateId,
			locale,
			renderMode,
			expectedMode,
			columns,
			text,
			ansi,
			metaState,
			inspection.rightSlices,
		);
	}

	const expectedFileSet = new Set<string>([
		"manifest.json",
		...ORACLE_KEYS.flatMap(key => PAYLOADS.map(name => `${key}/${name}`)),
	]);
	const actualFiles = await listAllRelativeFiles(root);
	for (const file of actualFiles) {
		if (!expectedFileSet.has(file)) fail(`unexpected file ${file}`);
	}
	if (actualFiles.length !== expectedFileSet.size) {
		fail(`expected ${expectedFileSet.size} files, found ${actualFiles.length}`);
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.length === 2 && args[0] === "--out" && args[1]) {
		const root = await captureActivityMapShowcase(args[1]);
		process.stdout.write(`Captured ${ACTIVITY_MAP_SHOWCASE_KEYS.length} activity map showcase entries to ${root}\n`);
		return;
	}
	if (args.length === 2 && args[0] === "--root" && args[1]) {
		await verifyActivityMapShowcase(args[1]);
		process.stdout.write(
			`Verified ${ORACLE_KEYS.length} activity map showcase entries in ${path.resolve(args[1])}\n`,
		);
		return;
	}
	throw new Error(`Usage:\n  ${COMMAND}\n  ${VERIFY_COMMAND}`);
}

if (import.meta.main) await main();
