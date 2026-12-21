import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import type { InteractiveModeContext } from "@sayknow-cli/coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@sayknow-cli/coding-agent/slash-commands/builtin-registry";
import {
	ComputerTool,
	setComputerArchForTests,
	setComputerControllerFactoryForTests,
	setComputerPlatformForTests,
} from "@sayknow-cli/coding-agent/tools";
import type { NativeController } from "@sayknow-cli/coding-agent/tools/computer";
import {
	getComputerRecordingForOwner,
	recordComputerStep,
	startComputerRecording,
	stopComputerRecordingForOwner,
} from "@sayknow-cli/coding-agent/tools/computer/recording";
import {
	getActiveComputerTraceRecorder,
	parseComputerTrace,
	stopComputerTraceRecording,
} from "@sayknow-cli/coding-agent/tools/computer/trace";
import { getAgentDir, setAgentDir } from "@sayknow-cli/utils";

const APP = "com.example.Fixture";
const SECRET_APP = "com.example.Vault";
const selector = (app: string) =>
	JSON.stringify({
		v: 1,
		app,
		window: { role: "AXWindow", subrole: "AXStandardWindow" },
		path: [],
		key: { role: "AXTextField", identifier: "field" },
	});
const typeStep = (app: string, text: string) => ({
	action: "ax_type",
	status: "success" as const,
	durationMs: 3,
	app,
	target: { selector: selector(app), token: "r1_abcdefghijklmnop" },
	text,
});

let originalAgentDir: string;
let agentDir: string;

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-computer-recording-"));
	setAgentDir(agentDir);
});

afterEach(async () => {
	await stopComputerTraceRecording();
	setAgentDir(originalAgentDir);
	await fs.rm(agentDir, { recursive: true, force: true });
});

async function readTrace(file: string) {
	return parseComputerTrace(await fs.readFile(file, "utf8"));
}

describe("owner-scoped computer recording", () => {
	it("records only the owner's steps and parameterizes text without explicit opt-in", async () => {
		const owner = Settings.isolated();
		const other = Settings.isolated();
		await startComputerRecording(owner, { name: "flow", agentDir });

		recordComputerStep(other, typeStep(APP, "other-session-secret"));
		recordComputerStep(owner, typeStep(APP, "hunter2"));
		expect(getComputerRecordingForOwner(other)).toBeUndefined();
		expect(await stopComputerRecordingForOwner(other)).toBeUndefined();
		expect(getActiveComputerTraceRecorder()).toBeDefined();

		const result = await stopComputerRecordingForOwner(owner);
		expect(result?.steps).toBe(1);
		const raw = await fs.readFile(result!.path, "utf8");
		expect(raw).not.toContain("hunter2");
		expect(raw).not.toContain("other-session-secret");
		const trace = await readTrace(result!.path);
		expect(trace.steps[0]).toMatchObject({ action: "ax_type", text: { param: 1, length: 7 } });
		expect(getActiveComputerTraceRecorder()).toBeUndefined();
	});

	it("keeps typed text only with --include-text and drops apps excluded by the owner's settings", async () => {
		const owner = Settings.isolated({ "computer.capture.excludeApps": [SECRET_APP] });
		await startComputerRecording(owner, { name: "with-text", includeText: true, agentDir });
		recordComputerStep(owner, typeStep(APP, "alice"));
		recordComputerStep(owner, typeStep(SECRET_APP, "vault-password"));
		recordComputerStep(owner, { ...typeStep(APP, "secure-pin"), secure: true });
		const result = await stopComputerRecordingForOwner(owner);

		const raw = await fs.readFile(result!.path, "utf8");
		expect(raw).not.toContain("vault-password");
		expect(raw).not.toContain(SECRET_APP);
		expect(raw).not.toContain("secure-pin");
		const trace = await readTrace(result!.path);
		expect(trace.header.includeText).toBe(true);
		expect(trace.steps[0]).toMatchObject({ text: { value: "alice" } });
		expect(trace.steps[1]).toEqual({ kind: "step", index: 2, marker: "excluded" });
		expect(trace.steps[2]).toMatchObject({ text: { length: 10 } });
	});

	it("matches exclusions case-insensitively and reads the policy live", async () => {
		const owner = Settings.isolated({ "computer.capture.excludeApps": [` ${SECRET_APP.toUpperCase()} `] });
		await startComputerRecording(owner, { name: "mixed-case", includeText: true, agentDir });
		recordComputerStep(owner, typeStep(SECRET_APP, "vault-password"));
		owner.set("computer.capture.excludeApps", [APP.toLowerCase()]);
		recordComputerStep(owner, typeStep(APP, "now-excluded"));
		const result = await stopComputerRecordingForOwner(owner);

		const raw = await fs.readFile(result!.path, "utf8");
		expect(raw).not.toContain("vault-password");
		expect(raw).not.toContain("now-excluded");
		expect(raw).not.toContain(SECRET_APP);
		expect(raw).not.toContain(APP);
		const trace = await readTrace(result!.path);
		expect(trace.steps).toEqual([
			{ kind: "step", index: 1, marker: "excluded" },
			{ kind: "step", index: 2, marker: "excluded" },
		]);
	});

	it("reduces a mixed-case dot-separated helper bundle to a marker but keeps a non-descendant app2", async () => {
		const helper = "COM.example.Vault.Helper";
		const app2 = `${SECRET_APP}2`;
		const owner = Settings.isolated({ "computer.capture.excludeApps": [SECRET_APP] });
		await startComputerRecording(owner, { name: "helper", includeText: true, agentDir });
		recordComputerStep(owner, typeStep(helper, "helper-password"));
		recordComputerStep(owner, typeStep(app2, "app2-text"));
		const result = await stopComputerRecordingForOwner(owner);

		const raw = await fs.readFile(result!.path, "utf8");
		expect(raw).not.toContain("helper-password");
		expect(raw).not.toContain(helper);
		const trace = await readTrace(result!.path);
		expect(trace.steps[0]).toEqual({ kind: "step", index: 1, marker: "excluded" });
		expect(trace.steps[1]).toMatchObject({ action: "ax_type", text: { value: "app2-text" } });
		expect(raw).toContain(app2);
	});

	it("allows one recording per process", async () => {
		const owner = Settings.isolated();
		await startComputerRecording(owner, { name: "first", agentDir });
		await expect(startComputerRecording(Settings.isolated(), { name: "second", agentDir })).rejects.toThrow(
			/already active/,
		);
		await expect(startComputerRecording(owner, { name: "third", agentDir })).rejects.toThrow(/already active/);
	});

	it("forgets ownership when the trace module stops the recording (kill-switch path)", async () => {
		const owner = Settings.isolated();
		await startComputerRecording(owner, { name: "killed", agentDir });
		await stopComputerTraceRecording();
		expect(getComputerRecordingForOwner(owner)).toBeUndefined();
		expect(await stopComputerRecordingForOwner(owner)).toBeUndefined();
		await startComputerRecording(Settings.isolated(), { name: "next", agentDir });
		expect(getComputerRecordingForOwner(owner)).toBeUndefined();
	});
});

describe("computer tool recording (fake native)", () => {
	beforeEach(() => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
	});
	afterEach(() => {
		setComputerControllerFactoryForTests(undefined);
		setComputerPlatformForTests(undefined);
		setComputerArchForTests(undefined);
	});

	it("records an excluded ax_type and a failed batch ax_type as content-free markers without writes", async () => {
		const REF_VAULT = "r1_aaaaaaaaaaaaaaaa";
		const REF_GONE = "r1_bbbbbbbbbbbbbbbb";
		const settings = Settings.isolated({ "computer.enabled": true, "computer.capture.excludeApps": [SECRET_APP] });
		const writes: unknown[][] = [];
		const controller: NativeController = {
			claim: (...args) => {
				writes.push(["claim", ...args]);
				return "lease-1";
			},
			release: () => true,
			commitAx: async (...args) => {
				writes.push(["commitAx", ...args]);
				throw new Error("commitAx must not run.");
			},
			click: () => {
				writes.push(["click"]);
			},
			drag: () => {
				writes.push(["drag"]);
			},
			resolveTarget: async (_snapshotId, _elementId, ref) => {
				if (ref === REF_GONE) throw new Error("COMPUTER_ELEMENT_STALE: Ref is no longer present.");
				return {
					snapshotId: 55,
					appName: "Vault",
					bundleId: SECRET_APP,
					pid: 55,
					truncated: false,
					elements: [
						{
							id: 1,
							role: "AXTextField",
							title: "Vault Ledger",
							token: "tok-1",
							enabled: true,
							actionable: true,
							inDialog: false,
							x: 0,
							y: 0,
							width: 10,
							height: 10,
						},
					],
				};
			},
		};
		setComputerControllerFactoryForTests(() => controller);
		const tool = new ComputerTool({
			cwd: "/tmp/test",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
		});

		await startComputerRecording(settings, { name: "tool-flow", includeText: true, agentDir });
		const excluded = await tool.execute("excluded", { action: "ax_type", ref: REF_VAULT, text: "vault-password" });
		expect(excluded.details?.code).toBe("COMPUTER_APP_EXCLUDED");
		const batch = await tool.execute("batch", {
			action: "batch",
			actions: [{ action: "ax_type", ref: REF_GONE, text: "batch-secret" }],
		});
		expect(batch.details?.code).toBe("COMPUTER_ELEMENT_STALE");
		const result = await stopComputerRecordingForOwner(settings);

		expect(result?.steps).toBe(2);
		const raw = await fs.readFile(result!.path, "utf8");
		for (const secret of [SECRET_APP, "Vault", "vault-password", "batch-secret"]) expect(raw).not.toContain(secret);
		const trace = await readTrace(result!.path);
		expect(trace.header.apps).toEqual([]);
		expect(trace.steps).toEqual([
			{ kind: "step", index: 1, marker: "excluded" },
			{
				kind: "step",
				index: 2,
				marker: "unsupported",
				action: "ax_type",
				result: { status: "error", code: "COMPUTER_ELEMENT_STALE" },
				durationMs: expect.any(Number),
			},
		]);
		expect(writes).toEqual([]);
	});
});

describe("/computer record", () => {
	function createRuntime(settings: Settings) {
		const statuses: string[] = [];
		const errors: string[] = [];
		const ctx = {
			settings,
			showStatus: (msg: string) => statuses.push(msg),
			showError: (msg: string) => errors.push(msg),
			showWarning: (msg: string) => statuses.push(msg),
			editor: { setText: () => {} },
		} as unknown as InteractiveModeContext;
		return { runtime: { ctx, handleBackgroundCommand: () => undefined }, statuses, errors };
	}

	it("starts, reports, stops, lists and deletes a session-owned trace", async () => {
		const settings = Settings.isolated();
		const { runtime, statuses, errors } = createRuntime(settings);

		expect(await executeBuiltinSlashCommand("/computer record start demo", runtime)).toBe(true);
		const recorder = getComputerRecordingForOwner(settings);
		expect(recorder?.includeText).toBe(false);
		expect(recorder?.path.startsWith(path.join(agentDir, "computer", "traces"))).toBe(true);

		// Another session cannot stop it; deleting the active trace is refused.
		const foreign = createRuntime(Settings.isolated());
		await executeBuiltinSlashCommand("/computer record stop", foreign.runtime);
		expect(foreign.statuses.at(-1)).toContain("No computer recording is active");
		await executeBuiltinSlashCommand("/computer record delete demo", foreign.runtime);
		expect(foreign.errors.at(-1)).toContain("Stop the active recording");

		recordComputerStep(settings, typeStep(APP, "x"));
		await executeBuiltinSlashCommand("/computer record stop", runtime);
		expect(statuses.at(-1)).toContain("1 steps");
		expect(getComputerRecordingForOwner(settings)).toBeUndefined();

		await executeBuiltinSlashCommand("/computer record list", runtime);
		expect(statuses.at(-1)).toContain("demo");
		await executeBuiltinSlashCommand("/computer record delete demo", runtime);
		expect(statuses.at(-1)).toContain("Deleted computer trace demo");
		expect(errors).toEqual([]);
	});

	it("requires the exact --include-text opt-in and a single name", async () => {
		const settings = Settings.isolated();
		const { runtime, errors } = createRuntime(settings);

		await executeBuiltinSlashCommand("/computer record start demo --text", runtime);
		await executeBuiltinSlashCommand("/computer record start", runtime);
		await executeBuiltinSlashCommand("/computer record start a b", runtime);
		expect(errors).toHaveLength(3);
		expect(getActiveComputerTraceRecorder()).toBeUndefined();

		await executeBuiltinSlashCommand("/computer record start demo --include-text", runtime);
		expect(getComputerRecordingForOwner(settings)?.includeText).toBe(true);
	});
});
