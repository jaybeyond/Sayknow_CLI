import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import type { ToolSession } from "@sayknow-cli/coding-agent/tools";
import {
	ComputerTool,
	type NativeAxSnapshot,
	type NativeController,
	setComputerControllerFactoryForTests,
} from "@sayknow-cli/coding-agent/tools/computer";
import {
	deleteUserAppNote,
	getAppNote,
	listEffectiveAppNotes,
	setUserAppNote,
} from "@sayknow-cli/coding-agent/tools/computer/app-notes";
import { setComputerArchForTests, setComputerPlatformForTests } from "@sayknow-cli/coding-agent/tools/computer/runtime";
import { ComputerSessionGuard, verifyDriveTypeResult } from "@sayknow-cli/coding-agent/tools/computer/stuck-guard";

const tempDirs: string[] = [];

afterEach(async () => {
	setComputerControllerFactoryForTests(undefined);
	setComputerPlatformForTests(undefined);
	setComputerArchForTests(undefined);
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

function createSession(settings: Settings = Settings.isolated({ "computer.enabled": true })): ToolSession {
	return {
		cwd: "/tmp/test-computer-reliability",
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
}

function makeFocused(pid: number, ref: string, role: string, valuePreview: string, title = "Input"): NativeAxSnapshot {
	return {
		snapshotId: 1,
		appName: "TestApp",
		bundleId: "com.example.test",
		appId: "com.example.test",
		pid,
		truncated: false,
		elements: [
			{
				id: 1,
				ref,
				token: `t1_${ref}`,
				role,
				title,
				valuePreview,
				enabled: true,
				actionable: true,
				inDialog: false,
				x: 10,
				y: 10,
				width: 200,
				height: 30,
			},
		],
	};
}

function makeClickableController(overrides: Partial<NativeController> = {}): NativeController {
	return {
		checkInputPermissions: () => undefined,
		claim: () => "lease-1",
		reserve: () => ({ leases: ["lease-1"], acquired: ["lease-1"] }),
		release: () => true,
		shutdown: () => undefined,
		resolveTarget: async (_sid, _eid, ref, x, y) => ({
			snapshotId: 1,
			appName: "TestApp",
			bundleId: "com.example.test",
			appId: "com.example.test",
			pid: 42,
			truncated: false,
			elements: [
				{
					id: 1,
					ref: ref ?? "r1_aaaaaaaaaaaaaaaa",
					token: "t1_tok",
					role: "AXButton",
					title: "Next",
					enabled: true,
					actionable: true,
					inDialog: false,
					x: x ?? 50,
					y: y ?? 50,
					width: 80,
					height: 30,
				},
			],
		}),
		click: () => undefined,
		type: () => undefined,
		keypress: () => undefined,
		...overrides,
	};
}

describe("verifyDriveTypeResult", () => {
	it("catches unchanged field values, focus drift, and duplicated typing", () => {
		const before = makeFocused(10, "r1_aaaaaaaaaaaaaaaa", "AXTextField", "hello");
		expect(
			verifyDriveTypeResult(before, makeFocused(10, "r1_aaaaaaaaaaaaaaaa", "AXTextField", "hello world"), " world"),
		).toEqual({ ok: true });

		const unchanged = verifyDriveTypeResult(before, before, " world");
		expect(unchanged.ok).toBe(false);
		expect(unchanged.reason).toContain("did not change");

		const driftedApp = verifyDriveTypeResult(
			before,
			makeFocused(99, "r1_aaaaaaaaaaaaaaaa", "AXTextField", "hello world"),
			" world",
		);
		expect(driftedApp.ok).toBe(false);
		expect(driftedApp.reason).toContain("different application");

		const driftedRef = verifyDriveTypeResult(
			before,
			makeFocused(10, "r1_bbbbbbbbbbbbbbbb", "AXTextField", "hello world"),
			" world",
		);
		expect(driftedRef.ok).toBe(false);
		expect(driftedRef.reason).toContain("different control");

		const duplicated = verifyDriveTypeResult(
			before,
			makeFocused(10, "r1_aaaaaaaaaaaaaaaa", "AXTextField", "helloabab"),
			"ab",
		);
		expect(duplicated.ok).toBe(false);
		expect(duplicated.reason).toContain("duplicated");

		// Control chars/newlines skip strict value comparison.
		expect(verifyDriveTypeResult(before, before, "hello\n")).toEqual({ ok: true });
	});
});

describe("ComputerSessionGuard and ComputerTool reliability integration", () => {
	it("aborts stuck identical clicks on the 3rd repeat and resets when state changes", async () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		let clickCount = 0;
		setComputerControllerFactoryForTests(() =>
			makeClickableController({
				click: () => {
					clickCount += 1;
				},
			}),
		);

		const tool = new ComputerTool(createSession());
		expect((await tool.execute("c1", { action: "click", x: 100, y: 200 })).isError).not.toBe(true);
		// Slight coordinate jitter (within 8px bucket) still counts as the same spot.
		expect((await tool.execute("c2", { action: "click", x: 101, y: 199 })).isError).not.toBe(true);
		const third = await tool.execute("c3", { action: "click", x: 100, y: 200 });
		expect(third.isError).toBe(true);
		expect(third.details?.code).toBe("COMPUTER_STUCK_RUN");
		expect(clickCount).toBe(2);
	});

	it("does not trip blind repeat on navigation keys or scrolling", () => {
		const guard = new ComputerSessionGuard();
		for (let i = 0; i < 5; i += 1) {
			const step = { action: "keypress" as const, keys: ["Down"] };
			expect(guard.checkBeforeAction(step).stuck).toBe(false);
			expect(guard.recordActionOutcome(step, undefined, undefined).stuck).toBe(false);
		}
		for (let i = 0; i < 5; i += 1) {
			const step = { action: "scroll" as const, x: 50, y: 50, scroll_x: 0, scroll_y: -5 };
			expect(guard.checkBeforeAction(step).stuck).toBe(false);
			expect(guard.recordActionOutcome(step, undefined, undefined).stuck).toBe(false);
		}
	});

	it("fails live Drive type with COMPUTER_VERIFY_FAILED when focused field remains unchanged", async () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		const staleField = makeFocused(42, "r1_aaaaaaaaaaaaaaaa", "AXTextField", "initial");
		setComputerControllerFactoryForTests(() =>
			makeClickableController({
				focusedElement: async () => staleField,
			}),
		);

		const tool = new ComputerTool(createSession());
		const res = await tool.execute("t1", { action: "type", text: "ignored" });
		expect(res.isError).toBe(true);
		expect(res.details?.code).toBe("COMPUTER_VERIFY_FAILED");
	});

	it("requires confirmation when attempting to re-send the exact same message moments later", async () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		let value = "";
		setComputerControllerFactoryForTests(() =>
			makeClickableController({
				type: (_epoch, text) => {
					value += text;
				},
				focusedElement: async () => makeFocused(42, "r1_aaaaaaaaaaaaaaaa", "AXTextField", value),
			}),
		);

		const tool = new ComputerTool(createSession());
		expect((await tool.execute("t1", { action: "type", text: "ship it" })).isError).not.toBe(true);
		expect((await tool.execute("k1", { action: "keypress", keys: ["Return"] })).isError).not.toBe(true);
		value = "";
		expect((await tool.execute("t2", { action: "type", text: "ship it" })).isError).not.toBe(true);
		const dup = await tool.execute("k2", { action: "keypress", keys: ["Return"] });
		expect(dup.isError).toBe(true);
		expect(dup.details?.code).toBe("COMPUTER_CONFIRMATION_REQUIRED");
	});

	it("aborts after 3 consecutive identical post-action screenshots", async () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
		setComputerControllerFactoryForTests(() =>
			makeClickableController({
				capture: () => ({
					png,
					widthPx: 100,
					heightPx: 50,
					scaleX: 1,
					scaleY: 1,
					originX: 0,
					originY: 0,
					displayEpoch: 1,
					captureId: "1",
				}),
			}),
		);

		const tool = new ComputerTool(
			createSession(Settings.isolated({ "computer.enabled": true, "computer.autoScreenshot": true })),
		);
		const batch = await tool.execute("b1", {
			action: "batch",
			actions: [
				{ action: "screenshot" },
				{ action: "click", x: 10, y: 10 },
				{ action: "click", x: 30, y: 10 },
				{ action: "click", x: 50, y: 10 },
			],
		});
		expect(batch.isError).toBe(true);
		expect(batch.details?.code).toBe("COMPUTER_STUCK_RUN");
	});
});

describe("per-app notes", () => {
	it("merges built-in notes with user overrides, suppression, and sanitization", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-app-notes-"));
		tempDirs.push(dir);

		const slackDefault = await getAppNote("com.tinyspeck.slackmacgap", undefined, dir);
		expect(slackDefault?.note).toContain("Electron app");

		// Custom note creation + sanitization
		const saved = await setUserAppNote("com.Example.Custom", "Line1\n\tLine2  extra", dir);
		expect(saved.key).toBe("com.example.custom");
		expect(saved.note).toBe("Line1 Line2 extra");
		expect((await getAppNote("com.example.custom", undefined, dir))?.note).toBe("Line1 Line2 extra");

		// Suppressing a built-in note with empty string
		await Bun.write(
			path.join(dir, "computer", "app-notes.json"),
			JSON.stringify({ "com.tinyspeck.slackmacgap": "" }),
		);
		expect(await getAppNote("com.tinyspeck.slackmacgap", undefined, dir)).toBeUndefined();

		// Deleting user override restores built-in note
		expect(await deleteUserAppNote("com.tinyspeck.slackmacgap", dir)).toBe(true);
		expect((await getAppNote("com.tinyspeck.slackmacgap", undefined, dir))?.note).toContain("Electron app");

		const listed = await listEffectiveAppNotes(dir);
		expect(listed.some(entry => entry.key === "com.tinyspeck.slackmacgap" && entry.source === "builtin")).toBe(true);
	});

	it("attaches app notes to inspect_elements table output for matching non-excluded apps", async () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		setComputerControllerFactoryForTests(() => ({
			checkInputPermissions: () => undefined,
			claim: () => "lease-1",
			reserve: () => ({ leases: ["lease-1"], acquired: ["lease-1"] }),
			release: () => true,
			shutdown: () => undefined,
			inspectElements: async () => ({
				snapshotId: 7,
				appName: "Slack",
				bundleId: "com.tinyspeck.slackmacgap",
				appId: "com.tinyspeck.slackmacgap",
				pid: 555,
				truncated: false,
				elements: [
					{
						id: 1,
						ref: "r1_aaaaaaaaaaaaaaaa",
						token: "t1_tok",
						role: "AXTextArea",
						title: "Message",
						enabled: true,
						actionable: true,
						inDialog: false,
						x: 10,
						y: 10,
						width: 300,
						height: 40,
					},
				],
			}),
		}));

		const tool = new ComputerTool(createSession());
		const res = await tool.execute("inspect-slack", { action: "inspect_elements", app: "Slack" });
		expect(res.isError).not.toBe(true);
		const text = res.content.find(c => c.type === "text")?.text ?? "";
		expect(text).toContain("App note (com.tinyspeck.slackmacgap):");
	});
});
