import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import {
	type ComputerReplayExecutor,
	type ComputerReplayToolParams,
	type ComputerReplayToolResult,
	runComputerReplay,
} from "@sayknow-cli/coding-agent/tools/computer/replay";
import {
	COMPUTER_TRACE_FORMAT,
	COMPUTER_TRACE_MAX_BYTES,
	COMPUTER_TRACE_MAX_STEPS,
	ComputerTraceRecorder,
	deleteComputerTrace,
	listComputerTraces,
	parseComputerTrace,
	resolveComputerTraceArgument,
} from "@sayknow-cli/coding-agent/tools/computer/trace";

const APP = "com.example.Fixture";
const selector = (key: string, app = APP) =>
	JSON.stringify({
		v: 1,
		app,
		window: { role: "AXWindow", subrole: "AXStandardWindow" },
		path: [],
		key: { role: "AXButton", identifier: key },
	});
const OK = selector("ok");
const FIELD = selector("field");
const DONE = selector("done");
const REF_OK = "r1_abcdefghijklmnop";
const REF_FIELD = "r1_qrstuvwxyz234567";

let agentDir: string;

beforeEach(async () => {
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-computer-trace-"));
});
afterEach(async () => {
	await fs.rm(agentDir, { recursive: true, force: true });
});

async function recordSample(includeText = false): Promise<string> {
	const recorder = await ComputerTraceRecorder.start({ name: "sample", includeText, agentDir });
	recorder.record({ action: "inspect_elements", status: "success", durationMs: 3 });
	recorder.record({
		action: "ax_type",
		status: "success",
		durationMs: 5,
		target: { selector: FIELD, token: "tok-field" },
		text: "hunter2-secret",
	});
	recorder.record({
		action: "ax_press",
		status: "success",
		durationMs: 7,
		target: { selector: OK, token: "tok-ok", nameHash: "nh1" },
		post: [{ type: "element_exists", selector: DONE }],
	});
	const result = await recorder.stop();
	return result.path;
}

describe("computer trace recorder", () => {
	it("stores a 0600 trace under agentDir without typed text by default", async () => {
		const file = await recordSample();
		expect(file).toBe(path.join(agentDir, "computer", "traces", "sample.trace.jsonl"));
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		const text = await fs.readFile(file, "utf8");
		expect(text).not.toContain("hunter2");
		const trace = parseComputerTrace(text);
		expect(trace.header).toMatchObject({ format: COMPUTER_TRACE_FORMAT, apps: [APP], includeText: false });
		expect(trace.steps).toHaveLength(2); // inspect_elements is not a step
		expect(trace.steps[0]).toMatchObject({ action: "ax_type", text: { param: 1, length: 14 } });
		expect(trace.footer).toEqual({ kind: "footer", steps: 2, truncated: false });
		expect(await listComputerTraces(agentDir)).toHaveLength(1);
		expect(await deleteComputerTrace("sample", agentDir)).toBe(true);
		expect(await deleteComputerTrace("sample", agentDir)).toBe(false);
	});

	it("keeps literal text only with includeText and never for secure targets", async () => {
		const recorder = await ComputerTraceRecorder.start({ name: "lit", includeText: true, agentDir });
		const target = { selector: FIELD, token: "t" };
		recorder.record({ action: "ax_type", status: "success", durationMs: 1, target, text: "visible" });
		recorder.record({ action: "ax_type", status: "success", durationMs: 1, target, text: "pw", secure: true });
		const text = await fs.readFile((await recorder.stop()).path, "utf8");
		const trace = parseComputerTrace(text);
		expect(trace.steps[0]).toMatchObject({ text: { value: "visible" } });
		expect(trace.steps[1]).toMatchObject({ text: { param: 1, length: 2 } });
		expect(text).not.toContain('"pw"');
	});

	it("reduces excluded-app steps to a content-free marker", async () => {
		const recorder = await ComputerTraceRecorder.start({
			name: "excl",
			agentDir,
			isAppExcluded: app => app === "com.secret.Vault",
		});
		const vault = selector("unlock", "com.secret.Vault");
		recorder.record({
			action: "ax_type",
			status: "success",
			durationMs: 1,
			target: { selector: vault, token: "t" },
			text: "x",
		});
		recorder.record({ action: "ax_press", status: "success", durationMs: 1, excluded: true, app: "com.other.App" });
		const text = await fs.readFile((await recorder.stop()).path, "utf8");
		expect(text).not.toContain("Vault");
		expect(text).not.toContain("com.other.App");
		const trace = parseComputerTrace(text);
		expect(trace.header.apps).toEqual([]);
		expect(trace.steps).toEqual([
			{ kind: "step", index: 1, marker: "excluded" },
			{ kind: "step", index: 2, marker: "excluded" },
		]);
	});

	it("marks coordinate, keyboard and isolation actions as unreplayable", async () => {
		const recorder = await ComputerTraceRecorder.start({ name: "marks", agentDir });
		recorder.record({ action: "click", status: "success", durationMs: 1 });
		recorder.record({ action: "keypress", status: "success", durationMs: 1 });
		recorder.record({ action: "isolate_move", status: "success", durationMs: 1 });
		const trace = parseComputerTrace(await fs.readFile((await recorder.stop()).path, "utf8"));
		expect(trace.steps.map(step => ("marker" in step ? step.marker : "none"))).toEqual([
			"coordinate",
			"keyboard",
			"isolation",
		]);
	});

	it("stops at the step limit and notifies once", async () => {
		let notices = 0;
		const recorder = await ComputerTraceRecorder.start({ name: "steps", agentDir, onLimit: () => notices++ });
		for (let i = 0; i < COMPUTER_TRACE_MAX_STEPS + 3; i++) {
			recorder.record({ action: "wait", status: "success", durationMs: 0, ms: 1 });
		}
		expect(notices).toBe(1);
		const result = await recorder.stop();
		expect(result).toMatchObject({ steps: COMPUTER_TRACE_MAX_STEPS, truncated: true });
		expect(parseComputerTrace(await fs.readFile(result.path, "utf8")).footer.truncated).toBe(true);
	});

	it("stops at the byte limit and notifies once", async () => {
		const reasons: string[] = [];
		const recorder = await ComputerTraceRecorder.start({ name: "bytes", agentDir, onLimit: r => reasons.push(r) });
		const big = selector("k".repeat(3900));
		let accepted = 0;
		for (let i = 0; i < 2000; i++) {
			if (
				recorder.record({
					action: "ax_press",
					status: "success",
					durationMs: 0,
					target: { selector: big, token: "t" },
				})
			) {
				accepted++;
			}
		}
		expect(reasons).toEqual(["max_bytes"]);
		const result = await recorder.stop();
		expect(result.steps).toBe(accepted);
		expect((await fs.stat(result.path)).size).toBeLessThanOrEqual(COMPUTER_TRACE_MAX_BYTES);
	});

	it("refuses to overwrite an existing trace and rejects unsafe names", async () => {
		await recordSample();
		await expect(ComputerTraceRecorder.start({ name: "sample", agentDir })).rejects.toThrow();
		await expect(ComputerTraceRecorder.start({ name: "../escape", agentDir })).rejects.toThrow(
			"COMPUTER_TRACE_INVALID",
		);
		expect(resolveComputerTraceArgument("sample", agentDir)).toBe(
			path.join(agentDir, "computer", "traces", "sample.trace.jsonl"),
		);
	});
});

describe("computer trace parser", () => {
	const header = {
		kind: "header",
		format: COMPUTER_TRACE_FORMAT,
		apps: [APP],
		includeText: false,
		createdAt: "2026-01-01T00:00:00.000Z",
	};
	const step = {
		kind: "step",
		index: 1,
		action: "ax_press",
		app: APP,
		selector: OK,
		token: "t",
		result: { status: "success" },
		durationMs: 1,
	};
	const footer = { kind: "footer", steps: 1, truncated: false };
	const build = (...lines: unknown[]) => `${lines.map(line => JSON.stringify(line)).join("\n")}\n`;

	it("accepts a well-formed trace", () => {
		expect(parseComputerTrace(build(header, step, footer)).steps).toHaveLength(1);
	});

	it.each([
		["unknown step field", [header, { ...step, extra: 1 }, footer]],
		["unknown header field", [{ ...header, extra: 1 }, step, footer]],
		["unknown action", [header, { ...step, action: "ax_launch" }, footer]],
		["missing footer", [header, step]],
		["footer count mismatch", [header, step, { ...footer, steps: 2 }]],
		["out-of-order index", [header, { ...step, index: 2 }, footer]],
		["undeclared app", [{ ...header, apps: [] }, step, footer]],
		["selector app mismatch", [header, { ...step, selector: selector("ok", "com.other") }, footer]],
		["literal text without includeText", [header, { ...step, action: "ax_type", text: { value: "x" } }, footer]],
		["ax_type without text", [header, { ...step, action: "ax_type" }, footer]],
		[
			"content on excluded marker",
			[header, { kind: "step", index: 1, marker: "excluded", action: "ax_press" }, footer],
		],
	])("rejects %s with COMPUTER_TRACE_INVALID", (_label, lines) => {
		expect(() => parseComputerTrace(build(...lines))).toThrow("COMPUTER_TRACE_INVALID");
	});
});

interface FakeUi {
	elements: Array<{ ref?: string; selector: string; token: string; enabled?: boolean }>;
	calls: ComputerReplayToolParams[];
	afterAction?: (params: ComputerReplayToolParams) => void;
	failAction?: string;
}

function fakeExecutor(ui: FakeUi): ComputerReplayExecutor {
	return {
		async execute(_id, params): Promise<ComputerReplayToolResult> {
			ui.calls.push(params);
			if (params.action === "inspect_elements") {
				return {
					details: { action: "inspect_elements", status: "success", axSnapshot: { elements: [...ui.elements] } },
				};
			}
			if (ui.failAction) return { isError: true, details: { status: "error", code: ui.failAction } };
			ui.afterAction?.(params);
			return { details: { status: "success" } };
		},
	};
}

describe("computer trace replay", () => {
	let traceText: string;
	let ui: FakeUi;

	beforeEach(async () => {
		traceText = await fs.readFile(await recordSample(), "utf8");
		ui = {
			elements: [
				{ ref: REF_FIELD, selector: FIELD, token: "tok-field" },
				{ ref: REF_OK, selector: OK, token: "tok-ok" },
			],
			calls: [],
			afterAction: params => {
				if (params.action === "ax_press")
					ui.elements.push({ ref: "r1_doneeeeeeeeeeeee", selector: DONE, token: "d" });
			},
		};
	});

	const run = (overrides: Partial<Parameters<typeof runComputerReplay>[0]> = {}) => {
		let clock = 0;
		return runComputerReplay({
			traceText,
			executor: fakeExecutor(ui),
			consent: { allowApps: [APP] },
			settings: Settings.isolated(),
			env: { SKC_COMPUTER_PARAM_1: "from-env" },
			stepTimeoutMs: 1_000,
			pollIntervalMs: 250,
			now: () => clock,
			sleep: async ms => {
				clock += ms;
			},
			...overrides,
		});
	};

	it("resolves fresh refs and calls actions with ref (and text) only", async () => {
		const report = await run({ paramFile: { "1": "from-file" } });
		expect(report).toMatchObject({ ok: true, exitCode: 0, actionsExecuted: 2 });
		const actions = ui.calls.filter(call => call.action !== "inspect_elements");
		expect(actions).toEqual([
			{ action: "ax_type", ref: REF_FIELD, text: "from-file" },
			{ action: "ax_press", ref: REF_OK },
		]);
		expect(ui.calls[0]).toEqual({ action: "inspect_elements", app: APP, limit: 200 });
		expect(JSON.stringify(report)).not.toContain("from-file");
	});

	it("falls back to SKC_COMPUTER_PARAM_<N> and passes dry_run through", async () => {
		const report = await run({ dryRun: true });
		expect(report.ok).toBe(true);
		expect(ui.calls.every(call => call.mode === "dry_run")).toBe(true);
		expect(ui.calls.find(call => call.action === "ax_type")).toMatchObject({ text: "from-env" });
	});

	it("fails validation before any tool call when a parameter is missing", async () => {
		const report = await run({ env: {} });
		expect(report).toMatchObject({ exitCode: 2, code: "COMPUTER_TRACE_INVALID" });
		expect(ui.calls).toHaveLength(0);
	});

	it("needs --allow-app for every app or interactive consent", async () => {
		const denied = await run({ consent: { allowApps: [] } });
		expect(denied).toMatchObject({ exitCode: 2, code: "COMPUTER_CONFIRMATION_REQUIRED", actionsExecuted: 0 });
		expect(ui.calls).toHaveLength(0);
		const declined = await run({ consent: { allowApps: [], confirm: async () => false } });
		expect(declined.code).toBe("COMPUTER_CONFIRMATION_REQUIRED");
		expect(ui.calls).toHaveLength(0);
		const approved = await run({ consent: { allowApps: [], confirm: async () => true } });
		expect(approved.exitCode).toBe(0);
	});

	it("refuses excluded target apps (case-insensitive) before preview or any tool call", async () => {
		const previews: unknown[] = [];
		const report = await run({
			settings: Settings.isolated({ "computer.capture.excludeApps": [` ${APP.toUpperCase()} `] }),
			onPreview: summary => previews.push(summary),
		});
		expect(report).toMatchObject({ exitCode: 2, code: "COMPUTER_APP_EXCLUDED", apps: [] });
		expect(previews).toEqual([]);
		expect(JSON.stringify(report)).not.toContain(APP);
		expect(ui.calls).toHaveLength(0);
	});

	it("hides a mixed-case helper of an excluded app before preview; an exact allow replays it otherwise", async () => {
		const HELPER = "COM.Example.Fixture.Helper";
		const helperOk = selector("ok", HELPER);
		const recorder = await ComputerTraceRecorder.start({ name: "helper", agentDir });
		recorder.record({
			action: "ax_press",
			status: "success",
			durationMs: 1,
			target: { selector: helperOk, token: "tok-ok" },
		});
		traceText = await fs.readFile((await recorder.stop()).path, "utf8");
		ui.elements = [{ ref: REF_OK, selector: helperOk, token: "tok-ok" }];
		ui.afterAction = undefined;

		const previews: unknown[] = [];
		const denied = await run({
			settings: Settings.isolated({ "computer.capture.excludeApps": [APP] }),
			consent: { allowApps: [HELPER] },
			onPreview: summary => previews.push(summary),
		});
		expect(denied).toMatchObject({ exitCode: 2, code: "COMPUTER_APP_EXCLUDED", apps: [], actionsExecuted: 0 });
		expect(previews).toEqual([]);
		expect(JSON.stringify(denied).toLowerCase()).not.toContain(HELPER.toLowerCase());
		expect(ui.calls).toHaveLength(0);

		const allowed = await run({ consent: { allowApps: [HELPER] } });
		expect(allowed).toMatchObject({ ok: true, exitCode: 0, actionsExecuted: 1 });
		expect(ui.calls).toEqual([
			{ action: "inspect_elements", app: HELPER, limit: 200 },
			{ action: "ax_press", ref: REF_OK },
		]);
	});

	it("denies when the target becomes excluded after interactive approval", async () => {
		const settings = Settings.isolated();
		const previews: Array<{ apps: string[]; stepCount: number; dryRun: boolean }> = [];
		const report = await run({
			settings,
			onPreview: summary => previews.push(summary),
			consent: {
				allowApps: [],
				confirm: async () => {
					settings.set("computer.capture.excludeApps", [APP.toLowerCase()]);
					return true;
				},
			},
		});
		expect(previews).toEqual([{ apps: [APP], stepCount: 2, dryRun: false }]);
		expect(report).toMatchObject({ exitCode: 2, code: "COMPUTER_APP_EXCLUDED", apps: [], actionsExecuted: 0 });
		expect(JSON.stringify(report)).not.toContain(APP);
		expect(ui.calls).toHaveLength(0);
	});

	it("stops after an executor call when the exclusion policy changes", async () => {
		const settings = Settings.isolated();
		ui.afterAction = () => settings.set("computer.capture.excludeApps", ["com.other.App"]);
		const report = await run({ settings });
		expect(report).toMatchObject({ exitCode: 2, code: "COMPUTER_APP_EXCLUDED", apps: [], actionsExecuted: 0 });
		expect(report.steps).toEqual([
			expect.objectContaining({ index: 1, status: "failed", code: "COMPUTER_APP_EXCLUDED" }),
		]);
		expect(ui.calls.filter(call => call.action !== "inspect_elements")).toEqual([
			{ action: "ax_type", ref: REF_FIELD, text: "from-env" },
		]);
	});

	it("reports a mismatch without acting when the live token differs", async () => {
		ui.elements[1]!.token = "renamed";
		const report = await run();
		expect(report).toMatchObject({ exitCode: 1, code: "COMPUTER_REPLAY_MISMATCH" });
		expect(ui.calls.some(call => call.action === "ax_press")).toBe(false);
	});

	it("reports a mismatch for ambiguous or missing targets", async () => {
		ui.elements.push({ ref: "r1_bbbbbbbbbbbbbbbb", selector: OK, token: "tok-ok" });
		expect((await run()).exitCode).toBe(1);
		ui.elements = ui.elements.filter(element => element.selector !== OK);
		ui.calls = [];
		const missing = await run();
		expect(missing).toMatchObject({ exitCode: 1, code: "COMPUTER_REPLAY_MISMATCH" });
		expect(ui.calls.some(call => call.action === "ax_press")).toBe(false);
	});

	it("fails with exit 1 when the postcondition does not hold", async () => {
		ui.afterAction = undefined;
		const report = await run();
		expect(report).toMatchObject({ exitCode: 1, code: "COMPUTER_REPLAY_MISMATCH" });
		expect(report.steps.at(-1)).toMatchObject({ index: 2, status: "failed" });
	});

	it("surfaces tool refusals instead of bypassing approval", async () => {
		ui.failAction = "COMPUTER_CONFIRMATION_REQUIRED";
		const report = await run();
		expect(report).toMatchObject({ exitCode: 2, code: "COMPUTER_CONFIRMATION_REQUIRED", actionsExecuted: 0 });
	});

	it("stops at unreplayable steps", async () => {
		const recorder = await ComputerTraceRecorder.start({ name: "coord", agentDir });
		recorder.record({ action: "wait", status: "success", durationMs: 0, ms: 5 });
		recorder.record({ action: "click", status: "success", durationMs: 0 });
		recorder.record({ action: "wait", status: "success", durationMs: 0, ms: 5 });
		traceText = await fs.readFile((await recorder.stop()).path, "utf8");
		const report = await run({ consent: { allowApps: [] } });
		expect(report).toMatchObject({ exitCode: 2, code: "COMPUTER_REPLAY_UNSUPPORTED_STEP", actionsExecuted: 1 });
		expect(ui.calls).toEqual([{ action: "wait", ms: 5 }]);
	});
});
