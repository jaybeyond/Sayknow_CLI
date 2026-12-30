import { afterEach, describe, expect, it } from "bun:test";
import type { AgentToolContext } from "@sayknow-cli/agent-core";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import {
	ComputerTool,
	type NativeController,
	setComputerArchForTests,
	setComputerControllerFactoryForTests,
	setComputerPlatformForTests,
} from "../../src/tools/computer";
import {
	type DisplayDescriptor,
	exclusions,
	observe,
	resolveDisplaySelector,
	resolveIndicatorHelperCommand,
} from "../../src/tools/computer/runtime";
import { evaluateComputerSafetyGate } from "../../src/tools/computer/safety-gate";

function createSession(overrides: Record<string, unknown> = {}): ToolSession {
	const settings = Settings.isolated({
		"computer.enabled": true,
		"computer.mode": "drive",
		"computer.safetyConfirmations": true,
		...overrides,
	});
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
}

const SAMPLE_DISPLAYS: DisplayDescriptor[] = [
	{
		index: 1,
		uuid: "uuid-left",
		displayId: 10,
		originX: -1920,
		originY: 0,
		widthPt: 1920,
		heightPt: 1080,
		widthPx: 1920,
		heightPx: 1080,
		scaleX: 1,
		scaleY: 1,
		main: false,
		builtin: false,
		mirrored: false,
		position: "left",
		name: "Studio Display",
	},
	{
		index: 2,
		uuid: "uuid-main",
		displayId: 20,
		originX: 0,
		originY: 0,
		widthPt: 1728,
		heightPt: 1117,
		widthPx: 3456,
		heightPx: 2234,
		scaleX: 2,
		scaleY: 2,
		main: true,
		builtin: true,
		mirrored: false,
		position: "main",
		name: "Built-in Retina Display",
	},
];

describe("computer display scope, live capture, and virtual display", () => {
	afterEach(() => {
		setComputerControllerFactoryForTests(undefined);
		setComputerPlatformForTests(undefined);
		setComputerArchForTests(undefined);
	});

	it("resolveDisplaySelector matches index, uuid, EN/KO position, and name, rejecting unknown/ambiguous", () => {
		expect(resolveDisplaySelector(SAMPLE_DISPLAYS, 1).uuid).toBe("uuid-left");
		expect(resolveDisplaySelector(SAMPLE_DISPLAYS, "2").uuid).toBe("uuid-main");
		expect(resolveDisplaySelector(SAMPLE_DISPLAYS, "uuid-left").index).toBe(1);
		expect(resolveDisplaySelector(SAMPLE_DISPLAYS, "왼쪽").uuid).toBe("uuid-left");
		expect(resolveDisplaySelector(SAMPLE_DISPLAYS, "내장").uuid).toBe("uuid-main");
		expect(resolveDisplaySelector(SAMPLE_DISPLAYS, "studio").uuid).toBe("uuid-left");

		expect(() => resolveDisplaySelector(SAMPLE_DISPLAYS, 9)).toThrow(/COMPUTER_DISPLAY_NOT_FOUND/);
		expect(() => resolveDisplaySelector(SAMPLE_DISPLAYS, "display")).toThrow(/COMPUTER_DISPLAY_AMBIGUOUS/);
	});

	it("list_displays and set_display_scope enforce alwaysConfirm even with safetyConfirmations=false", async () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		let scopedUuid: string | null = null;
		const controller: NativeController = {
			listDisplays: () => SAMPLE_DISPLAYS,
			displayScopeStatus: () => ({
				status: scopedUuid ? "active" : "none",
				uuid: scopedUuid,
				displayId: scopedUuid ? 10 : null,
				index: scopedUuid ? 1 : null,
				generation: 1,
			}),
			setDisplayScope: uuid => {
				scopedUuid = uuid ?? null;
				return {
					status: scopedUuid ? "active" : "none",
					uuid: scopedUuid,
					displayId: scopedUuid ? 10 : null,
					index: scopedUuid ? 1 : null,
					generation: 2,
				};
			},
			supervisorStatus: () => ({
				suspended: false,
				hotkeyLive: true,
				heartbeatFresh: true,
				userTakeover: false,
				stopReason: "none",
			}),
		};
		setComputerControllerFactoryForTests(() => controller);

		const session = createSession({ "computer.safetyConfirmations": false });
		const tool = new ComputerTool(session);

		const listed = await tool.execute("t1", { action: "list_displays" });
		expect(listed.isError).not.toBe(true);
		expect(listed.content[0]?.type === "text" && listed.content[0].text).toContain("uuid-left");

		// Without interactive UI, set_display_scope refuses with COMPUTER_CONFIRMATION_REQUIRED.
		const refused = await tool.execute("t2", { action: "set_display_scope", display: "왼쪽" });
		expect(refused.isError).toBe(true);
		expect(refused.details?.code).toBe("COMPUTER_CONFIRMATION_REQUIRED");
		expect(scopedUuid).toBeNull();

		// With interactive approval, scope updates.
		let confirmed = false;
		const ctx = {
			hasUI: true,
			ui: {
				confirm: async () => {
					confirmed = true;
					return true;
				},
			},
		} as unknown as AgentToolContext;
		const accepted = await tool.execute(
			"t3",
			{ action: "set_display_scope", display: "왼쪽" },
			undefined,
			undefined,
			ctx,
		);
		expect(accepted.isError).not.toBe(true);
		expect(confirmed).toBe(true);
		expect(scopedUuid as string | null).toBe("uuid-left");
	});

	it("R5-2 (criterion 39): app_running treats COMPUTER_OUT_OF_SCOPE as false and propagates SCOPE_LOST", async () => {
		const session = createSession();
		const policy = exclusions(session);
		const ctrlOutOfScope: NativeController = {
			inspectElements: async () => {
				throw new Error("COMPUTER_OUT_OF_SCOPE: Target is outside the active display scope.");
			},
		};
		const obs = await observe(session, ctrlOutOfScope, undefined, { type: "app_running", app: "Safari" }, policy);
		expect(obs.runningApps).toEqual([]);

		const ctrlScopeLost: NativeController = {
			inspectElements: async () => {
				throw new Error("COMPUTER_DISPLAY_SCOPE_LOST: Scoped display is no longer connected.");
			},
		};
		await expect(
			observe(session, ctrlScopeLost, undefined, { type: "app_running", app: "Safari" }, policy),
		).rejects.toThrow(/COMPUTER_DISPLAY_SCOPE_LOST/);
	});

	it("M4 safety gate blocks global switch chords when displayScopeActive=true and alwaysConfirm on isolate_start", () => {
		const denied = evaluateComputerSafetyGate(
			{ action: "keypress", keys: ["cmd", "tab"] },
			{ confirmations: false, displayScopeActive: true },
		);
		expect(denied.action).toBe("deny");

		const allowedNoScope = evaluateComputerSafetyGate(
			{ action: "keypress", keys: ["cmd", "tab"] },
			{ confirmations: false, displayScopeActive: false },
		);
		expect(allowedNoScope.action).toBe("allow");

		const isoConfirm = evaluateComputerSafetyGate({ action: "isolate_start" }, { confirmations: false });
		expect(isoConfirm.action).toBe("confirm");
		expect(isoConfirm.alwaysConfirm).toBe(true);
	});

	it("live_start and isolate_start return COMPUTER_FEATURE_DISABLED with 0 native calls when disabled", async () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		let nativeCalls = 0;
		const controller: NativeController = {
			liveStart: () => {
				nativeCalls++;
				return "stream-1";
			},
			isolateStart: () => {
				nativeCalls++;
				return { active: true, displayId: 99, isolatedWindows: 0, journalId: "j1", cleanupFailed: false };
			},
		};
		setComputerControllerFactoryForTests(() => controller);
		const tool = new ComputerTool(
			createSession({
				"computer.liveCapture.enabled": false,
				"computer.virtualDisplay.enabled": false,
			}),
		);

		const liveRes = await tool.execute("l1", { action: "live_start" });
		expect(liveRes.isError).toBe(true);
		expect(liveRes.details?.code).toBe("COMPUTER_FEATURE_DISABLED");

		const isoRes = await tool.execute("i1", { action: "isolate_start" });
		expect(isoRes.isError).toBe(true);
		expect(isoRes.details?.code).toBe("COMPUTER_FEATURE_DISABLED");
		expect(nativeCalls).toBe(0);
	});

	it("observe adapts native streamStatus shape and fails closed on inactive streams", async () => {
		const session = createSession();
		const now = Date.now();
		const activeController: NativeController = {
			streamStatus: () => ({
				streamId: "stream-1",
				frameSeq: 4,
				changedAtMs: now - 500,
				active: true,
			}),
		};
		const obs = await observe(
			session,
			activeController,
			undefined,
			{ type: "screen_stable", stream_id: "stream-1", quiet_ms: 200 },
			exclusions(session),
		);
		expect(obs.screens?.["stream-1"]?.changeSeq).toBe(4);
		expect(obs.screens?.["stream-1"]?.msSinceChange).toBeGreaterThanOrEqual(450);

		const stoppedController: NativeController = {
			streamStatus: () => ({
				streamId: "stream-1",
				frameSeq: 4,
				changedAtMs: now - 500,
				active: false,
				stoppedReason: "expired",
			}),
		};
		await expect(
			observe(
				session,
				stoppedController,
				undefined,
				{ type: "screen_changed", stream_id: "stream-1" },
				exclusions(session),
			),
		).rejects.toThrow(/COMPUTER_STREAM_UNAVAILABLE/);
	});

	it("wires computer.indicator.enabled into native configureIndicator and resolves helper argv safely", async () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		const configured: Array<{ enabled: boolean; command?: string[] }> = [];
		const controller: NativeController = {
			configureIndicator: (enabled, command) => {
				configured.push({ enabled, command });
			},
			listDisplays: () => SAMPLE_DISPLAYS,
			displayScopeStatus: () => ({ status: "none", generation: 0 }),
		};
		setComputerControllerFactoryForTests(() => controller);

		const onTool = new ComputerTool(createSession({ "computer.indicator.enabled": true }));
		await onTool.execute("ind-1", { action: "list_displays" });
		const offTool = new ComputerTool(createSession({ "computer.indicator.enabled": false }));
		await offTool.execute("ind-2", { action: "list_displays" });

		expect(configured.map(c => c.enabled)).toEqual([true, false]);
		// In bun test runner, helper argv resolves to undefined so tests never spawn AppKit overlays.
		expect(configured[0]?.command).toBeUndefined();
		expect(configured[1]?.command).toBeUndefined();

		// Compiled binary and normal CLI entrypoints resolve runnable helper argv.
		expect(resolveIndicatorHelperCommand(true, undefined)).toEqual([process.execPath, "computer", "__indicator"]);
		const sourceArgv = resolveIndicatorHelperCommand(false, "/Users/jay/.bun/bin/skc");
		expect(sourceArgv?.[0]).toBe(process.execPath);
		expect(sourceArgv?.[1]?.endsWith("src/cli.ts")).toBe(true);
		expect(sourceArgv?.slice(2)).toEqual(["computer", "__indicator"]);
		expect(resolveIndicatorHelperCommand(false, "/path/to/foo.test.ts")).toBeUndefined();
	});
});
