/**
 * Tests for the autonomous / resumable / completion-gate Lab surface (G002-G005):
 * flag extraction, the complete_research stop+report seam, the optional
 * successful-run gate, and resume artifact helpers.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "@sayknow-cli/coding-agent/cli/args";
import { readNotebookDocument } from "@sayknow-cli/coding-agent/edit/notebook";
import type { CustomToolContext } from "@sayknow-cli/coding-agent/extensibility/custom-tools/types";
import {
	ensureLabSessionDir,
	generateLabSessionId,
	labSessionExists,
	readLabNotebookIfPresent,
	resolveLabArtifactPaths,
} from "@sayknow-cli/coding-agent/lab/artifacts";
import {
	countSuccessfulNotebookRuns,
	createLabCompleteResearchTool,
	summarizeNotebookForReplay,
} from "@sayknow-cli/coding-agent/lab/complete-research-tool";
import { extractLabFlags, isLabAutonomousRun, prepareLabLaunchMode } from "@sayknow-cli/coding-agent/lab/index";
import { LabNotebookWriter } from "@sayknow-cli/coding-agent/lab/notebook";
import type { LabCellResult } from "@sayknow-cli/coding-agent/lab/types";

let tmp: string;
let previousSkcSessionId: string | undefined;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rlm-auto-"));
	previousSkcSessionId = process.env.SKC_SESSION_ID;
	process.env.SKC_SESSION_ID = "rlm-autonomous-test-session";
});

afterEach(async () => {
	if (previousSkcSessionId === undefined) {
		delete process.env.SKC_SESSION_ID;
	} else {
		process.env.SKC_SESSION_ID = previousSkcSessionId;
	}
	await fs.rm(tmp, { recursive: true, force: true });
});

const okCell = (output: string): LabCellResult => ({
	output,
	exitCode: 0,
	cancelled: false,
	truncated: false,
	displayOutputs: [],
});

const errCell = (output: string): LabCellResult => ({
	output,
	exitCode: 1,
	cancelled: false,
	truncated: false,
	displayOutputs: [],
});

const ctx = {} as unknown as CustomToolContext;

describe("extractLabFlags", () => {
	test("pulls --data, --resume, and --min-successful-runs out of argv", () => {
		const parsed = extractLabFlags([
			"--data",
			"DATA.md",
			"--resume",
			"sess-1",
			"--min-successful-runs",
			"3",
			"investigate the spike",
		]);
		expect(parsed.dataPath).toBe("DATA.md");
		expect(parsed.resumeSessionId).toBe("sess-1");
		expect(parsed.minSuccessfulRuns).toBe(3);
		expect(parsed.rest).toEqual(["investigate the spike"]);
	});

	test("supports = syntax and the -r resume alias", () => {
		const parsed = extractLabFlags(["--data=custom.md", "-r", "sess-2", "--min-successful-runs=0"]);
		expect(parsed.dataPath).toBe("custom.md");
		expect(parsed.resumeSessionId).toBe("sess-2");
		expect(parsed.minSuccessfulRuns).toBe(0);
		expect(parsed.rest).toEqual([]);
	});

	test("defaults are empty and the min-successful-runs flag rejects non-integers", () => {
		const parsed = extractLabFlags(["just a goal"]);
		expect(parsed.dataPath).toBeUndefined();
		expect(parsed.resumeSessionId).toBeUndefined();
		expect(parsed.minSuccessfulRuns).toBe(0);
		expect(parsed.rest).toEqual(["just a goal"]);
		expect(() => extractLabFlags(["--min-successful-runs", "two"])).toThrow(/non-negative integer/);
		expect(() => extractLabFlags(["--resume"])).toThrow(/requires an Lab session id/);
	});
});

describe("Lab launch mode detection", () => {
	test("plain positional text seeds interactive Lab instead of forcing print mode", () => {
		expect(isLabAutonomousRun({ messages: ["text"] }, false)).toBe(false);
	});

	test("explicit print, explicit mode, and piped stdin remain autonomous", () => {
		expect(isLabAutonomousRun({ messages: [], print: true }, false)).toBe(true);
		expect(isLabAutonomousRun({ messages: [], mode: "json" }, false)).toBe(true);
		expect(isLabAutonomousRun({ messages: [] }, true)).toBe(true);
	});

	test("launch preparation keeps positional text interactive and preserves the seed message", () => {
		const parsed = parseArgs(["text"]);
		expect(prepareLabLaunchMode(parsed, false)).toBe(false);
		expect(parsed.print).toBeUndefined();
		expect(parsed.mode).toBeUndefined();
		expect(parsed.messages).toEqual(["text"]);
	});

	test("launch preparation coerces only autonomous text mode to print", () => {
		const printed = parseArgs(["--print", "text"]);
		expect(prepareLabLaunchMode(printed, false)).toBe(true);
		expect(printed.print).toBe(true);

		const jsonMode = parseArgs(["--mode", "json", "text"]);
		expect(prepareLabLaunchMode(jsonMode, false)).toBe(true);
		expect(jsonMode.print).toBeUndefined();
		expect(jsonMode.mode).toBe("json");

		const piped = parseArgs([]);
		expect(prepareLabLaunchMode(piped, true)).toBe(true);
		expect(piped.print).toBe(true);
	});
});

describe("notebook run accounting", () => {
	test("counts code cells without error output as successful", async () => {
		const writer = new LabNotebookWriter(path.join(tmp, "notebook.ipynb"));
		await writer.appendMarkdown("# intro");
		await writer.appendCode("x = 1", okCell("ok\n"));
		await writer.appendCode("boom()", errCell("NameError\n"));
		await writer.appendCode("y = 2", okCell(""));
		await writer.flush();
		expect(countSuccessfulNotebookRuns(writer.document)).toBe(2);
	});

	test("summarizes prior cells and outputs for replay context", async () => {
		const writer = new LabNotebookWriter(path.join(tmp, "notebook.ipynb"));
		await writer.appendCode("print('total', 800)", okCell("total 800\n"));
		await writer.flush();
		const summary = summarizeNotebookForReplay(writer.document);
		expect(summary).toContain("Cell 1");
		expect(summary).toContain("print('total', 800)");
		expect(summary).toContain("total 800");
	});
});

describe("complete_research stop+report seam", () => {
	function setup(options: { minSuccessfulRuns?: number; goalStatus?: string } = {}) {
		const paths = resolveLabArtifactPaths(tmp, "sess-complete");
		const notebook = new LabNotebookWriter(paths.notebookPath);
		const completed: string[] = [];
		const tool = createLabCompleteResearchTool({
			paths,
			notebook,
			title: "Lab session",
			dataPath: null,
			minSuccessfulRuns: options.minSuccessfulRuns,
			getMissionStatus: () => options.goalStatus,
			markCompleted: summary => completed.push(summary),
		});
		return { paths, notebook, completed, tool };
	}

	test("final completion requires goal completion first", async () => {
		const { tool } = setup({ goalStatus: "active" });
		await expect(tool.execute("c1", { summary: "done" }, undefined, ctx, undefined)).rejects.toThrow(
			/requires mission\(\{op:"complete"\}\) first/,
		);
	});

	test("final completion writes the report and marks the controller complete", async () => {
		const { paths, notebook, completed, tool } = setup({ goalStatus: "complete" });
		await notebook.appendCode("print('hi')", okCell("hi\n"));
		const result = await tool.execute("c1", { summary: "Found the answer." }, undefined, ctx, undefined);
		expect(result.content[0]?.type === "text" && result.content[0].text).toContain("Final report synthesized");
		expect(completed).toEqual(["Found the answer."]);
		const report = await Bun.file(paths.reportPath).text();
		expect(report).toContain("Found the answer.");
	});

	test("draft mode never completes and ignores goal/gate state", async () => {
		const { paths, completed, tool } = setup({ goalStatus: "active", minSuccessfulRuns: 5 });
		const result = await tool.execute("c1", { summary: "interim", final: false }, undefined, ctx, undefined);
		expect(result.content[0]?.type === "text" && result.content[0].text).toContain("Draft report synthesized");
		expect(completed).toEqual([]);
		expect(await Bun.file(paths.reportPath).text()).toContain("interim");
	});

	test("min-successful-runs gate blocks final completion until satisfied", async () => {
		const { notebook, completed, tool } = setup({ goalStatus: "complete", minSuccessfulRuns: 2 });
		await notebook.appendCode("x = 1", okCell("ok\n"));
		await expect(tool.execute("c1", { summary: "too early" }, undefined, ctx, undefined)).rejects.toThrow(
			/at least 2 successful Python run/,
		);
		await notebook.appendCode("y = 2", okCell("ok\n"));
		await tool.execute("c2", { summary: "now grounded" }, undefined, ctx, undefined);
		expect(completed).toEqual(["now grounded"]);
	});
});

describe("resume artifact helpers", () => {
	test("labSessionExists reflects on-disk session dirs", async () => {
		const sessionId = generateLabSessionId();
		expect(await labSessionExists(tmp, sessionId)).toBe(false);
		await ensureLabSessionDir(resolveLabArtifactPaths(tmp, sessionId));
		expect(await labSessionExists(tmp, sessionId)).toBe(true);
	});

	test("readLabNotebookIfPresent returns the prior notebook or undefined", async () => {
		const sessionId = generateLabSessionId();
		expect(await readLabNotebookIfPresent(tmp, sessionId)).toBeUndefined();
		const paths = resolveLabArtifactPaths(tmp, sessionId);
		const writer = new LabNotebookWriter(paths.notebookPath);
		await writer.appendCode("z = 3", okCell("z\n"));
		await writer.flush();
		const restored = await readLabNotebookIfPresent(tmp, sessionId);
		expect(restored?.cells.length).toBe(1);
		const reread = await readNotebookDocument(paths.notebookPath, paths.notebookPath);
		expect(reread.cells.length).toBe(1);
	});
});
