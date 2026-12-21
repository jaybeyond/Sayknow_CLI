import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { visibleWidth } from "@sayknow-cli/tui";
import {
	captureActivityMapShowcase,
	renderActivityMapHtml,
	verifyActivityMapShowcase,
} from "../scripts/capture-activity-map-showcase";
import {
	ACTIVITY_MAP_SHOWCASE_ENTRIES,
	ACTIVITY_MAP_SHOWCASE_EXPECTED_MODES,
	ACTIVITY_MAP_SHOWCASE_KEYS,
	type ActivityMapShowcaseMode,
	inspectActivityMapFrame,
	renderActivityMapShowcase,
	validateMapBlock,
} from "./fixtures/tui/activity-map-showcase";

/** Independent plan matrix table (stage-02-revision.md L651-670): 27 en + 9 locale + 3 ascii = 39 keys. */
const EXPECTED_PLAN_MATRIX: ReadonlyArray<readonly [string, ActivityMapShowcaseMode]> = [
	// 27 unicode-color/en keys
	["empty-idle/80x24/unicode-color/en", "rows"],
	["empty-idle/120x36/unicode-color/en", "map"],
	["empty-idle/160x48/unicode-color/en", "map"],
	["working-mixed/80x24/unicode-color/en", "rows"],
	["working-mixed/120x36/unicode-color/en", "map"],
	["working-mixed/160x48/unicode-color/en", "map"],
	["concurrent-x3/80x24/unicode-color/en", "rows"],
	["concurrent-x3/120x36/unicode-color/en", "map"],
	["error-marked/80x24/unicode-color/en", "rows"],
	["error-marked/120x36/unicode-color/en", "map"],
	["error-cleared/120x36/unicode-color/en", "map"],
	["model-change/80x24/unicode-color/en", "rows"],
	["model-change/120x36/unicode-color/en", "map"],
	["context-warning/120x36/unicode-color/en", "map"],
	["context-error/120x36/unicode-color/en", "map"],
	["feed-folded/80x24/unicode-color/en", "rows"],
	["feed-folded/160x48/unicode-color/en", "map"],
	["feed-running-pinned/80x24/unicode-color/en", "rows"],
	["feed-running-pinned/120x36/unicode-color/en", "map"],
	["budget-tight/80x24/unicode-color/en", "rows"],
	["budget-tight/120x36/unicode-color/en", "rows"],
	["fresh-session/80x24/unicode-color/en", "rows"],
	["fresh-session/120x36/unicode-color/en", "rows"],
	["irc-exclusive/120x36/unicode-color/en", "irc"],
	["narrow-yield/64x24/unicode-color/en", "none"],
	["manual-history/120x36/unicode-color/en", "map"],
	["sixel-hidden/120x36/unicode-color/en", "map"],
	// 9 locale keys (ko/ja/zh)
	["working-mixed/80x24/unicode-color/ko", "rows"],
	["working-mixed/120x36/unicode-color/ko", "map"],
	["working-mixed/80x24/unicode-color/ja", "rows"],
	["working-mixed/120x36/unicode-color/ja", "map"],
	["working-mixed/80x24/unicode-color/zh", "rows"],
	["working-mixed/120x36/unicode-color/zh", "map"],
	["empty-idle/120x36/unicode-color/ko", "map"],
	["empty-idle/120x36/unicode-color/ja", "map"],
	["empty-idle/120x36/unicode-color/zh", "map"],
	// 3 ascii-no-color/en keys
	["working-mixed/80x24/ascii-no-color/en", "rows"],
	["working-mixed/120x36/ascii-no-color/en", "map"],
	["error-marked/120x36/ascii-no-color/en", "map"],
];

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

async function rehashFile(root: string, key: string, filename: string): Promise<void> {
	const manifestPath = path.join(root, "manifest.json");
	const manifest = JSON.parse(await Bun.file(manifestPath).text()) as {
		entries: Array<{ key: string; files: Array<{ path: string; sha256: string; byte_length: number }> }>;
	};
	const content = await Bun.file(path.join(root, key, filename)).text();
	const entry = manifest.entries.find(item => item.key === key);
	const file = entry?.files.find(item => item.path === `${key}/${filename}`);
	if (!file) throw new Error(`manifest missing ${key}/${filename}`);
	file.sha256 = new Bun.CryptoHasher("sha256").update(content).digest("hex");
	file.byte_length = Buffer.byteLength(content);
	await Bun.write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("activity map showcase matrix and verifier", () => {
	it("owns the exact literal 39-key plan matrix and expected modes", () => {
		expect(ACTIVITY_MAP_SHOWCASE_KEYS).toHaveLength(39);
		expect(ACTIVITY_MAP_SHOWCASE_ENTRIES).toHaveLength(39);
		expect(new Set(ACTIVITY_MAP_SHOWCASE_KEYS).size).toBe(39);

		const expectedKeys = EXPECTED_PLAN_MATRIX.map(([key]) => key);
		const actualKeys: string[] = [...ACTIVITY_MAP_SHOWCASE_KEYS];
		expect(actualKeys).toEqual(expectedKeys);

		for (const [key, expectedMode] of EXPECTED_PLAN_MATRIX) {
			expect(ACTIVITY_MAP_SHOWCASE_EXPECTED_MODES[key as keyof typeof ACTIVITY_MAP_SHOWCASE_EXPECTED_MODES]).toBe(
				expectedMode,
			);
		}
	});

	it("renders all 39 keys with matching detected mode, bounded row widths, and valid map columns", async () => {
		for (const entry of ACTIVITY_MAP_SHOWCASE_ENTRIES) {
			const rendered = await renderActivityMapShowcase(entry);
			expect(rendered.detectedMode).toBe(entry.expectedMode);

			const lines = rendered.terminalText.slice(0, -1).split("\n");
			expect(lines).toHaveLength(entry.viewport.rows);
			for (const line of lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(entry.viewport.columns);
				expect(Bun.stringWidth(line)).toBeLessThanOrEqual(entry.viewport.columns);
			}

			const inspection = inspectActivityMapFrame(rendered.terminalText, {
				columns: entry.viewport.columns,
				renderMode: entry.renderMode,
				locale: entry.locale,
				offscreenPaneLines: rendered.state.offscreen_pane_lines,
			});
			expect(inspection.detectedMode).toBe(entry.expectedMode);
			expect(inspection.maxRowWidth).toBeLessThanOrEqual(entry.viewport.columns);

			if (entry.expectedMode === "map") {
				expect(inspection.mapBlock.valid).toBe(true);
				if (entry.stateId !== "manual-history") {
					expect(validateMapBlock(inspection.rightSlices, entry.symbols === "ascii").valid).toBe(true);
				}
			}

			if (entry.renderMode === "ascii-no-color") {
				expect(/\x1b\[/.test(rendered.terminalAnsiText)).toBe(false);
				expect(/[^\x00-\x7F]/.test(rendered.terminalText)).toBe(false);
			}
		}
	}, 30_000);

	it("captures and verifies all 39 keys, and fails closed on artifact corruption", async () => {
		const baseRoot = await makeTempDir("activity-map-showcase-base-");
		await captureActivityMapShowcase(baseRoot);
		await verifyActivityMapShowcase(baseRoot);

		const cloneBase = async (): Promise<string> => {
			const clone = await makeTempDir("activity-map-showcase-clone-");
			await fs.cp(baseRoot, clone, { recursive: true });
			return clone;
		};

		// 1. Stripped ANSI !== text
		const ansiMismatchRoot = await cloneBase();
		const wmKey = "working-mixed/120x36/unicode-color/en";
		const wmTextPath = path.join(ansiMismatchRoot, wmKey, "terminal.txt");
		await Bun.write(wmTextPath, (await Bun.file(wmTextPath).text()).replace("Model ", "Wrong "));
		await rehashFile(ansiMismatchRoot, wmKey, "terminal.txt");
		await expect(verifyActivityMapShowcase(ansiMismatchRoot)).rejects.toThrow("stripped ANSI !== terminal.txt");

		// 2. Row width > terminal width
		const wideRowRoot = await cloneBase();
		const wideAnsiPath = path.join(wideRowRoot, wmKey, "terminal-ansi.txt");
		const wideTextPath = path.join(wideRowRoot, wmKey, "terminal.txt");
		const wideHtmlPath = path.join(wideRowRoot, wmKey, "terminal.html");
		const origAnsi = await Bun.file(wideAnsiPath).text();
		const wideAnsi = `X${origAnsi}`;
		await Bun.write(wideAnsiPath, wideAnsi);
		await Bun.write(wideTextPath, Bun.stripANSI(wideAnsi));
		await Bun.write(wideHtmlPath, renderActivityMapHtml(wideAnsi));
		await rehashFile(wideRowRoot, wmKey, "terminal-ansi.txt");
		await rehashFile(wideRowRoot, wmKey, "terminal.txt");
		await rehashFile(wideRowRoot, wmKey, "terminal.html");
		await expect(verifyActivityMapShowcase(wideRowRoot)).rejects.toThrow("exceeds terminal width");

		// 3. ASCII no-color containing ANSI SGR
		const asciiColorRoot = await cloneBase();
		const asciiKey = "working-mixed/120x36/ascii-no-color/en";
		const asciiAnsiPath = path.join(asciiColorRoot, asciiKey, "terminal-ansi.txt");
		const asciiHtmlPath = path.join(asciiColorRoot, asciiKey, "terminal.html");
		const injectedAnsi = `\x1b[31m${await Bun.file(asciiAnsiPath).text()}\x1b[0m`;
		await Bun.write(asciiAnsiPath, injectedAnsi);
		await Bun.write(asciiHtmlPath, renderActivityMapHtml(injectedAnsi));
		await rehashFile(asciiColorRoot, asciiKey, "terminal-ansi.txt");
		await rehashFile(asciiColorRoot, asciiKey, "terminal.html");
		await expect(verifyActivityMapShowcase(asciiColorRoot)).rejects.toThrow("ascii-no-color contains ANSI");

		// 4. Map block column shift fails verification
		const shiftedMapRoot = await cloneBase();
		const shiftedAnsiPath = path.join(shiftedMapRoot, wmKey, "terminal-ansi.txt");
		const shiftedTextPath = path.join(shiftedMapRoot, wmKey, "terminal.txt");
		const shiftedHtmlPath = path.join(shiftedMapRoot, wmKey, "terminal.html");
		const shiftedAnsi = (await Bun.file(shiftedAnsiPath).text()).replace("Files  ", " Files ");
		await Bun.write(shiftedAnsiPath, shiftedAnsi);
		await Bun.write(shiftedTextPath, Bun.stripANSI(shiftedAnsi));
		await Bun.write(shiftedHtmlPath, renderActivityMapHtml(shiftedAnsi));
		await rehashFile(shiftedMapRoot, wmKey, "terminal-ansi.txt");
		await rehashFile(shiftedMapRoot, wmKey, "terminal.txt");
		await rehashFile(shiftedMapRoot, wmKey, "terminal.html");
		await expect(verifyActivityMapShowcase(shiftedMapRoot)).rejects.toThrow("detected mode");

		// 5. Digest mismatch in manifest fails verification
		const digestRoot = await cloneBase();
		const digestManifestPath = path.join(digestRoot, "manifest.json");
		const digestManifest = JSON.parse(await Bun.file(digestManifestPath).text()) as {
			entries: Array<{ files: Array<{ sha256: string }> }>;
		};
		digestManifest.entries[0]!.files[0]!.sha256 = "0".repeat(64);
		await Bun.write(digestManifestPath, `${JSON.stringify(digestManifest, null, 2)}\n`);
		await expect(verifyActivityMapShowcase(digestRoot)).rejects.toThrow("digest or byte_length mismatch");
	}, 30_000);
});
