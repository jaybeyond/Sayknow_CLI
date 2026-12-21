import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import {
	ComputerTool,
	setComputerArchForTests,
	setComputerControllerFactoryForTests,
	setComputerPlatformForTests,
	shutdownComputerForSession,
	type ToolSession,
} from "@sayknow-cli/coding-agent/tools";
import type {
	ComputerAxElement,
	ComputerParams,
	NativeAxSnapshot,
	NativeController,
	SingleComputerParams,
} from "@sayknow-cli/coding-agent/tools/computer";
import * as decider from "@sayknow-cli/coding-agent/tools/computer/decider";
import { isAppExcluded } from "@sayknow-cli/coding-agent/tools/computer/runtime";
import { postmortem } from "@sayknow-cli/utils";

const REF_A = "r1_aaaaaaaaaaaaaaaa";
const REF_B = "r1_bbbbbbbbbbbbbbbb";
const REF_C = "r1_cccccccccccccccc";

function createSession(settings: Settings): ToolSession {
	return { cwd: "/tmp/test", hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*", settings };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(c => c.text ?? "").join("\n");
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function element(id: number, role: string, title: string, extra: Partial<ComputerAxElement> = {}): ComputerAxElement {
	return {
		id,
		role,
		title,
		token: `tok-${id}`,
		enabled: true,
		actionable: true,
		inDialog: false,
		x: 0,
		y: 0,
		width: 10,
		height: 10,
		...extra,
	};
}

function snapshot(pid: number, bundleId: string | undefined, elements: ComputerAxElement[]): NativeAxSnapshot {
	return { snapshotId: pid, appName: `App${pid}`, bundleId, pid, truncated: false, elements };
}

interface Recorder {
	/** Posted pointer/keyboard input; must stay empty whenever a guard rejects. */
	events: string[];
	/** Explicit (`claim` action) and parallel-lane locks only. */
	claims: unknown[][];
	/** Pre-prompt reservations for confirmed live actions. */
	reserves: unknown[][];
	releases: unknown[][];
	/** Guarded AX writes. */
	commits: unknown[][];
}

function recorder(): Recorder {
	return { events: [], claims: [], reserves: [], releases: [], commits: [] };
}

/** Fake native controller shaped like the guarded ABI; every lease and write is recorded. */
function useFake(rec: Recorder, overrides: Partial<NativeController>): void {
	let leaseSeq = 0;
	const controller: NativeController = {
		claim: (...args) => {
			rec.claims.push(args);
			return `lease-${++leaseSeq}`;
		},
		reserve: (...args) => {
			rec.reserves.push(args);
			const leases = args[1].map(() => `lease-${++leaseSeq}`);
			return { leases, acquired: [...leases] };
		},
		release: (...args) => {
			rec.releases.push(args);
			return true;
		},
		commitAx: async (...args) => {
			rec.commits.push(args);
			return { snapshotId: args[1], elementId: args[2], role: "AXButton", label: "fake", appName: "Fake", pid: 1 };
		},
		click: () => {
			rec.events.push("click");
		},
		drag: () => {
			rec.events.push("drag");
		},
		...overrides,
	};
	setComputerControllerFactoryForTests(() => controller);
}

function confirmCtx(answer: (message: string) => boolean) {
	return { hasUI: true, ui: { confirm: async (_title: string, message: string) => answer(message) } } as never;
}

describe("computer live target guards (fake native)", () => {
	beforeEach(() => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
	});
	afterEach(() => {
		setComputerControllerFactoryForTests(undefined);
		setComputerPlatformForTests(undefined);
		setComputerArchForTests(undefined);
	});

	it("never calls an unfiltered screenshot method for direct, automatic or batch capture with exclusions", async () => {
		const settings = Settings.isolated({
			"computer.enabled": true,
			"computer.capture.excludeApps": ["com.example.vault"],
		});
		const rec = recorder();
		useFake(rec, {
			screenshot: () => {
				rec.events.push("capture");
				throw new Error("Unfiltered capture must not run.");
			},
		});
		const tool = new ComputerTool(createSession(settings));
		const direct = await tool.execute("direct", { action: "screenshot" });
		const batch = await tool.execute("batch", { action: "batch", actions: [{ action: "screenshot" }] });
		settings.override("computer.autoScreenshot", true);
		const automatic = await tool.execute("auto", { action: "ax_press", ref: REF_A });
		for (const result of [direct, batch, automatic]) expect(result.details?.code).toBe("COMPUTER_APP_EXCLUDED");
		expect(rec.events).toEqual([]);
		expect(rec.commits).toEqual([]);
	});
	it.each([
		["the excluded bundle", "com.secret.vault"],
		["a mixed-case dot-separated helper bundle", "com.Secret.Vault.Helper"],
	])("rejects %s or unidentifiable apps before element output, leases, or commits", async (_label, bundleId) => {
		const settings = Settings.isolated({
			"computer.enabled": true,
			"computer.capture.excludeApps": ["com.Secret.Vault"],
		});
		const vault = snapshot(55, bundleId, [element(1, "AXButton", "Top Secret Ledger")]);
		const rec = recorder();
		useFake(rec, { inspectElements: () => vault, resolveTarget: async () => vault });
		const tool = new ComputerTool(createSession(settings));

		const inspected = await tool.execute("inspect", { action: "inspect_elements", app: "Vault" });
		expect(inspected.isError).toBe(true);
		expect(inspected.details?.code).toBe("COMPUTER_APP_EXCLUDED");
		expect(inspected.details?.axSnapshot).toBeUndefined();
		expect(textOf(inspected)).not.toContain("Top Secret");

		const pressed = await tool.execute("press", { action: "ax_press", ref: REF_A });
		expect(pressed.details?.code).toBe("COMPUTER_APP_EXCLUDED");
		const clicked = await tool.execute("click", { action: "click", x: 5, y: 5 });
		expect(clicked.details?.code).toBe("COMPUTER_APP_EXCLUDED");

		// An app the policy cannot identify fails closed while exclusions are configured.
		useFake(rec, { resolveTarget: async () => snapshot(56, undefined, [element(2, "AXButton", "OK")]) });
		const anonymous = await tool.execute("anonymous", { action: "ax_press", ref: REF_A });
		expect(anonymous.details?.code).toBe("COMPUTER_APP_EXCLUDED");

		expect(rec.claims).toEqual([]);
		expect(rec.reserves).toEqual([]);
		expect(rec.commits).toEqual([]);
		expect(rec.events).toEqual([]);
	});

	it("passes native a normalized exclusion list that keeps exe: path case", async () => {
		const settings = Settings.isolated({
			"computer.enabled": true,
			"computer.capture.excludeApps": ["  EXE:/Opt/Secret Tool ", "com.Secret.Vault"],
		});
		const seen: unknown[] = [];
		const rec = recorder();
		useFake(rec, {
			inspectElements: (_app, _limit, excluded) => {
				seen.push(excluded);
				return snapshot(57, "com.example.notes", [element(1, "AXButton", "OK")]);
			},
		});
		const tool = new ComputerTool(createSession(settings));
		const inspected = await tool.execute("inspect", { action: "inspect_elements", app: "Notes" });
		expect(inspected.isError).toBeFalsy();
		expect(seen).toEqual([["com.secret.vault", "exe:/Opt/Secret Tool"]]);
	});

	it("aborts with zero writes and a generic message when the policy changes during confirmation", async () => {
		const settings = Settings.isolated({
			"computer.enabled": true,
			"computer.capture.excludeApps": ["com.example.vault"],
		});
		const rec = recorder();
		useFake(rec, {
			resolveTarget: async (_snapshotId, _elementId, ref) =>
				ref
					? snapshot(321, "com.example.mail", [element(9, "AXButton", "Delete", { windowId: 5 })])
					: snapshot(322, "com.example.chat", [element(10, "AXButton", "Send")]),
		});
		const tool = new ComputerTool(createSession(settings));
		const prompts: string[] = [];

		// Excluding the target itself while the prompt is open.
		const pressed = await tool.execute(
			"press",
			{ action: "ax_press", ref: REF_A },
			undefined,
			undefined,
			confirmCtx(message => {
				prompts.push(message);
				settings.override("computer.capture.excludeApps", ["com.example.vault", "com.example.mail"]);
				return true;
			}),
		);
		// Any policy change (even an unrelated app) invalidates an approved drive click.
		const clicked = await tool.execute(
			"click",
			{ action: "click", x: 5, y: 5 },
			undefined,
			undefined,
			confirmCtx(message => {
				prompts.push(message);
				settings.override("computer.capture.excludeApps", ["com.example.vault", "com.unrelated.app"]);
				return true;
			}),
		);

		expect(prompts).toHaveLength(2);
		for (const result of [pressed, clicked]) {
			expect(result.isError).toBe(true);
			expect(result.details?.code).toBe("COMPUTER_APP_EXCLUDED");
			expect(textOf(result)).toContain("Exclusion policy changed");
			for (const leak of ["com.example.mail", "com.example.chat", "com.unrelated.app", "Delete", "Send"]) {
				expect(textOf(result)).not.toContain(leak);
			}
		}
		expect(rec.commits).toEqual([]);
		expect(rec.events).toEqual([]);
		expect(rec.claims).toEqual([]);
		expect(rec.reserves).toHaveLength(2);
		expect(rec.releases.map(args => args[1])).toEqual(["lease-1", "lease-2"]);
	});

	it("times out a slow live hit-test without claiming or posting input", async () => {
		const rec = recorder();
		useFake(rec, {
			resolveTarget: async () => {
				rec.events.push("resolve-start");
				await sleep(1_500);
				rec.events.push("resolve-end");
				return snapshot(400, "com.example.files", [element(1, "AXGroup", "Canvas")]);
			},
		});
		const tool = new ComputerTool(createSession(Settings.isolated({ "computer.enabled": true })));

		const started = performance.now();
		const result = await tool.execute("slow-hit", { action: "click", x: 5, y: 5, timeout: 1 });
		expect(performance.now() - started).toBeLessThan(1_400);
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("COMPUTER_CANCELLED");

		// The abandoned hit-test settles later and must still not lead to input.
		await sleep(700);
		expect(rec.events).toEqual(["resolve-start", "resolve-end"]);
		expect(rec.claims).toEqual([]);
		expect(rec.reserves).toEqual([]);
	});

	it.each([
		"timeout",
		"no_response",
	])("returns the native %s hit-test failure for a plain click once, with zero clicks", async reason => {
		const rec = recorder();
		let resolves = 0;
		useFake(rec, {
			resolveTarget: async () => {
				resolves += 1;
				// Mirror the real NAPI error: stable code in the message, generic .code.
				const error = new Error(
					`COMPUTER_TARGET_UNVERIFIABLE: click target could not be verified (${reason}); no input was sent`,
				) as Error & { code: string };
				error.code = "GenericFailure";
				throw error;
			},
		});
		const tool = new ComputerTool(createSession(Settings.isolated({ "computer.enabled": true })));
		const result = await tool.execute(`hit-${reason}`, { action: "click", x: 5, y: 5 });
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("COMPUTER_TARGET_UNVERIFIABLE");
		expect(resolves).toBe(1);
		expect(rec.events).toEqual([]);
		expect(rec.claims).toEqual([]);
		expect(rec.reserves).toEqual([]);
	});

	it("clicks a surface-only hit when_provided and refuses it when required", async () => {
		const settings = Settings.isolated({ "computer.enabled": true });
		const rec = recorder();
		useFake(rec, {
			resolveTarget: async () =>
				snapshot(400, "com.example.canvas", [element(1, "AXWindow", "Canvas", { surfaceOnly: true })]),
		});
		const tool = new ComputerTool(createSession(settings));

		const provided = await tool.execute("surface-provided", { action: "click", x: 5, y: 5 });
		expect(provided.isError).not.toBe(true);
		expect(rec.events).toEqual(["click"]);

		settings.override("computer.clickVerification", "required");
		const required = await tool.execute("surface-required", { action: "click", x: 5, y: 5 });
		expect(required.isError).toBe(true);
		expect(required.details?.code).toBe("COMPUTER_TARGET_UNVERIFIABLE");
		expect(rec.events).toEqual(["click"]);
	});

	it("clicks a non-actionable AXStaticText hit with no actionable ancestor when_provided", async () => {
		const rec = recorder();
		useFake(rec, {
			resolveTarget: async () =>
				snapshot(400, "com.example.notes", [element(2, "AXStaticText", "Status", { actionable: false })]),
		});
		const tool = new ComputerTool(createSession(Settings.isolated({ "computer.enabled": true })));
		const result = await tool.execute("static-text", { action: "click", x: 5, y: 5 });
		expect(result.isError).not.toBe(true);
		expect(rec.events).toEqual(["click"]);
	});

	it("verifies both drag endpoints: risky end prompts, unverifiable end and start mismatch reject", async () => {
		const settings = Settings.isolated({ "computer.enabled": true });
		const rec = recorder();
		const canvas = snapshot(400, "com.example.files", [element(1, "AXGroup", "Canvas")]);
		let end = snapshot(400, "com.example.files", [element(2, "AXButton", "Delete")]);
		useFake(rec, { resolveTarget: async (_snapshotId, _elementId, _ref, x) => (x === 10 ? canvas : end) });
		const tool = new ComputerTool(createSession(settings));
		const drag = { action: "drag", x: 10, y: 10, to_x: 30, to_y: 30 } as const;

		const headless = await tool.execute("drag-headless", drag);
		expect(headless.details?.code).toBe("COMPUTER_CONFIRMATION_REQUIRED");

		const prompts: string[] = [];
		const declined = await tool.execute(
			"drag-declined",
			drag,
			undefined,
			undefined,
			confirmCtx(message => {
				prompts.push(message);
				return false;
			}),
		);
		expect(declined.details?.code).toBe("COMPUTER_CONFIRMATION_DENIED");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("drag (10, 10) -> (30, 30)");
		expect(prompts[0]).toContain('"Delete"');
		expect(rec.releases.map(args => args[1])).toEqual(["lease-1", "lease-2"]);

		end = snapshot(400, "com.example.files", [element(3, "AXGroup", "Folder", { token: undefined })]);
		const unverifiable = await tool.execute("drag-unverifiable", drag);
		expect(unverifiable.details?.code).toBe("COMPUTER_TARGET_UNVERIFIABLE");

		const mismatch = await tool.execute("drag-mismatch", { ...drag, expect: { role: "AXButton" } });
		expect(mismatch.details?.code).toBe("COMPUTER_TARGET_MISMATCH");

		expect(rec.claims).toEqual([]);
		// One reservation covers both endpoints of the declined drag; headless and rejected drags reserve nothing.
		expect(rec.reserves).toHaveLength(1);
		expect(rec.reserves[0][1]).toEqual([{ pid: 400 }, { pid: 400 }]);
		expect(rec.reserves[0][2]).toBe(true);
		expect(rec.events).toEqual([]);
	});

	it("resolves expect.ref live before the hit and posts only when token and identity still match", async () => {
		const rec = recorder();
		const calls: string[] = [];
		const hitEl = element(4, "AXButton", "OK", { ref: REF_A, token: "tok-live" });
		let byRef: ComputerAxElement[] = [hitEl];
		let refPid = 500;
		useFake(rec, {
			resolveTarget: async (_snapshotId, _elementId, ref) => {
				calls.push(ref ? `ref:${ref}` : "point");
				return ref ? snapshot(refPid, "com.example.notes", byRef) : snapshot(500, "com.example.notes", [hitEl]);
			},
		});
		const tool = new ComputerTool(createSession(Settings.isolated({ "computer.enabled": true })));
		const click = { action: "click", x: 5, y: 5, expect: { ref: REF_A } } as const;

		byRef = [hitEl, element(5, "AXButton", "OK", { ref: REF_A, token: "tok-other" })];
		const ambiguous = await tool.execute("expect-ambiguous", click);
		expect(ambiguous.details?.code).toBe("COMPUTER_ELEMENT_AMBIGUOUS");

		byRef = [];
		const stale = await tool.execute("expect-stale", click);
		expect(stale.details?.code).toBe("COMPUTER_ELEMENT_STALE");
		// Rejected before any hit test.
		expect(calls).toEqual([`ref:${REF_A}`, `ref:${REF_A}`]);

		// Same structural ref, different verification token: the element changed since inspection.
		byRef = [element(4, "AXButton", "OK", { ref: REF_A, token: "tok-recorded" })];
		const changed = await tool.execute("expect-changed", click);
		expect(changed.details?.code).toBe("COMPUTER_TARGET_MISMATCH");
		const changedDrag = await tool.execute("expect-changed-drag", {
			action: "drag",
			x: 5,
			y: 5,
			to_x: 9,
			to_y: 9,
			expect: { ref: REF_A },
		});
		expect(changedDrag.details?.code).toBe("COMPUTER_TARGET_MISMATCH");

		// Same token but a different owning process is not the same identity.
		byRef = [hitEl];
		refPid = 501;
		const otherApp = await tool.execute("expect-other-app", click);
		expect(otherApp.details?.code).toBe("COMPUTER_TARGET_MISMATCH");
		expect(rec.events).toEqual([]);

		refPid = 500;
		calls.length = 0;
		const matched = await tool.execute("expect-match", click);
		expect(matched.isError).not.toBe(true);
		expect(calls.slice(0, 2)).toEqual([`ref:${REF_A}`, "point"]);
		expect(rec.events).toEqual(["click"]);
	});

	it("does not prompt solely because a benign live ref has no prior session snapshot", async () => {
		const rec = recorder();
		useFake(rec, {
			resolveTarget: async () => snapshot(321, "com.example.mail", [element(9, "AXButton", "Next")]),
		});
		const tool = new ComputerTool(createSession(Settings.isolated({ "computer.enabled": true })));
		const result = await tool.execute("benign", { action: "ax_press", ref: REF_A });
		expect(result.isError).not.toBe(true);
		expect(rec.commits).toHaveLength(1);
		// Allow verdict: no TS-side claim or reservation; native acquires inside the commit.
		expect(rec.claims).toEqual([]);
		expect(rec.reserves).toEqual([]);
		expect(rec.releases).toEqual([]);
		expect(rec.commits[0][5]).not.toHaveProperty("leases");
	});
	it("requires approval for a ref press resolved live without a prior inspect cache", async () => {
		const settings = Settings.isolated({
			"computer.enabled": true,
			"computer.capture.excludeApps": ["com.example.vault"],
		});
		const rec = recorder();
		const resolves: unknown[][] = [];
		useFake(rec, {
			resolveTarget: async (...args) => {
				resolves.push(args);
				return snapshot(321, "com.example.mail", [element(9, "AXButton", "Delete", { windowId: 5 })]);
			},
		});
		const tool = new ComputerTool(createSession(settings));

		const headless = await tool.execute("press-headless", { action: "ax_press", ref: REF_A });
		expect(headless.isError).toBe(true);
		expect(headless.details?.code).toBe("COMPUTER_CONFIRMATION_REQUIRED");
		expect(rec.commits).toEqual([]);
		expect(rec.reserves).toEqual([]);

		const approved = await tool.execute(
			"press-approved",
			{ action: "ax_press", ref: REF_A },
			undefined,
			undefined,
			confirmCtx(() => true),
		);
		expect(approved.isError).not.toBe(true);

		expect(resolves).toEqual([
			[undefined, undefined, REF_A, undefined, undefined, ["com.example.vault"]],
			[undefined, undefined, REF_A, undefined, undefined, ["com.example.vault"]],
		]);
		const owner = rec.reserves[0]?.[0];
		expect(typeof owner).toBe("string");
		expect(rec.claims).toEqual([]);
		expect(rec.reserves).toEqual([[owner, [{ pid: 321, windowId: 5 }], false, ["com.example.vault"]]]);
		expect(rec.releases).toEqual([]);
		expect(rec.commits).toEqual([
			[
				"ax_press",
				321,
				9,
				undefined,
				true,
				{ owner, leases: ["lease-1"], tokens: ["tok-9"], excluded: ["com.example.vault"] },
			],
		]);
	});

	it("interrupts an outstanding wait observation when the supervisor suspends", async () => {
		const rec = recorder();
		const pending = Promise.withResolvers<NativeAxSnapshot>();
		let suspendedAt = 0;
		useFake(rec, {
			supervisorStatus: () => ({
				suspended: !!suspendedAt,
				hotkeyLive: true,
				heartbeatFresh: true,
				userTakeover: false,
				stopReason: suspendedAt ? "kill_switch" : "",
			}),
			inspectElements: () => {
				suspendedAt = performance.now();
				return pending.promise;
			},
		});
		const tool = new ComputerTool(createSession(Settings.isolated({ "computer.enabled": true })));
		try {
			const result = await tool.execute("suspended", {
				action: "wait_for",
				condition: { type: "app_running", app: "Mail" },
				timeout: 2,
			});
			expect(result.details?.code).toBe("COMPUTER_SUSPENDED");
			expect(performance.now() - suspendedAt).toBeLessThan(500);
			expect(rec.commits).toEqual([]);
		} finally {
			pending.resolve(snapshot(77, "com.example.mail", []));
		}
	});
	describe("batch decide branches", () => {
		const MISSING_APP = "Mail";
		const VAULT_ID = "com.secret.vault";
		let chooser: Mock<typeof decider.chooseBranch>;

		beforeEach(() => {
			// No model calls: the Decider is replaced; individual tests pick the branch.
			chooser = spyOn(decider, "chooseBranch").mockResolvedValue(0);
		});
		afterEach(() => {
			chooser.mockRestore();
		});

		function batchSettings(deciderEnabled = true): Settings {
			return Settings.isolated({
				"computer.enabled": true,
				"computer.decider.enabled": deciderEnabled,
				"computer.capture.excludeApps": ["com.example.vault"],
			});
		}

		/** `MISSING_APP` is never running, so `app_running` never holds; an app-less inspect sees `frontmost`. */
		function useDesktop(rec: Recorder, frontmost: NativeAxSnapshot, resolved: NativeAxSnapshot): string[] {
			const calls: string[] = [];
			useFake(rec, {
				inspectElements: app => {
					calls.push(`inspect:${app ?? "frontmost"}`);
					if (app === MISSING_APP) throw new Error(`COMPUTER_APP_NOT_FOUND: ${app}`);
					return app ? snapshot(77, `com.example.${app.toLowerCase()}`, [element(1, "AXWindow", app)]) : frontmost;
				},
				resolveTarget: async (_snapshotId, _elementId, ref) => {
					calls.push(`resolve:${ref}`);
					return resolved;
				},
			});
			return calls;
		}

		function decideBatch(actions: SingleComputerParams[]): ComputerParams {
			return {
				action: "batch",
				timeout: 5,
				actions: [
					{
						action: "wait_for",
						condition: { type: "app_running", app: MISSING_APP },
						on_mismatch: "decide",
						timeout: 1,
						branches: [{ label: "cleanup", when: "A Delete button is visible", actions }],
					},
				],
			};
		}

		const mail = snapshot(321, "com.example.mail", [element(9, "AXButton", "Delete", { windowId: 5 })]);
		const next = snapshot(321, "com.example.mail", [element(9, "AXButton", "Next", { windowId: 5 })]);

		it("stops a decided Delete branch for confirmation when headless, with zero commits", async () => {
			const rec = recorder();
			const calls = useDesktop(rec, mail, mail);
			const tool = new ComputerTool(createSession(batchSettings()));
			const result = await tool.execute("decide-delete", decideBatch([{ action: "ax_press", ref: REF_A }]));
			expect(result.isError).toBe(true);
			expect(result.details?.code).toBe("COMPUTER_CONFIRMATION_REQUIRED");
			expect(chooser).toHaveBeenCalledTimes(1);
			expect(calls).toContain(`resolve:${REF_A}`);
			expect(rec.commits).toEqual([]);
			expect(rec.reserves).toEqual([]);
			expect(rec.events).toEqual([]);
		}, 10_000);

		it("fails closed on an excluded AX observation without consulting the Decider or leaking content", async () => {
			const rec = recorder();
			const vault = snapshot(55, VAULT_ID, [element(1, "AXButton", "Top Secret Ledger")]);
			const calls = useDesktop(rec, vault, mail);
			const settings = batchSettings();
			settings.override("computer.capture.excludeApps", [VAULT_ID]);
			const tool = new ComputerTool(createSession(settings));
			const result = await tool.execute("decide-excluded", decideBatch([{ action: "ax_press", ref: REF_A }]));
			expect(result.isError).toBe(true);
			expect(result.details?.code).toBe("COMPUTER_APP_EXCLUDED");
			expect(chooser).not.toHaveBeenCalled();
			expect(calls.some(call => call.startsWith("resolve:"))).toBe(false);
			expect(rec.claims).toEqual([]);
			expect(rec.commits).toEqual([]);
			expect(rec.events).toEqual([]);
			const output = `${textOf(result)}\n${JSON.stringify(result.details ?? {})}`;
			for (const leaked of ["Top Secret", "Ledger", "App55", VAULT_ID]) expect(output).not.toContain(leaked);
		}, 10_000);

		it("returns COMPUTER_NEEDS_PLANNER without invoking the chooser when the Decider is disabled", async () => {
			const rec = recorder();
			const calls = useDesktop(rec, mail, mail);
			const tool = new ComputerTool(createSession(batchSettings(false)));
			const result = await tool.execute("decide-disabled", decideBatch([{ action: "ax_press", ref: REF_A }]));
			expect(result.isError).toBe(true);
			expect(result.details?.code).toBe("COMPUTER_NEEDS_PLANNER");
			expect(chooser).not.toHaveBeenCalled();
			expect(calls.some(call => call.startsWith("resolve:"))).toBe(false);
			expect(rec.claims).toEqual([]);
			expect(rec.commits).toEqual([]);
			expect(rec.events).toEqual([]);
		}, 10_000);

		it("returns COMPUTER_NEEDS_PLANNER for an ambiguous ref in a decided branch, with no writes", async () => {
			const rec = recorder();
			const ambiguous = snapshot(321, "com.example.mail", [
				element(9, "AXButton", "Archive", { windowId: 5 }),
				element(10, "AXButton", "Archive", { windowId: 5 }),
			]);
			useDesktop(rec, mail, ambiguous);
			const tool = new ComputerTool(createSession(batchSettings()));
			const result = await tool.execute("decide-ambiguous", decideBatch([{ action: "ax_press", ref: REF_B }]));
			expect(result.isError).toBe(true);
			expect(result.details?.code).toBe("COMPUTER_NEEDS_PLANNER");
			expect(chooser).toHaveBeenCalledTimes(1);
			expect(rec.claims).toEqual([]);
			expect(rec.commits).toEqual([]);
			expect(rec.events).toEqual([]);
		}, 10_000);

		it("evaluates a step app_running expectation before ax_press", async () => {
			const rec = recorder();
			const calls = useDesktop(rec, mail, next);
			const tool = new ComputerTool(createSession(batchSettings()));
			const result = await tool.execute("expect-ok", {
				action: "batch",
				timeout: 5,
				actions: [{ action: "ax_press", ref: REF_A, expect_condition: { type: "app_running", app: "Notes" } }],
			});
			expect(result.isError).not.toBe(true);
			const checked = calls.indexOf("inspect:Notes");
			expect(checked).toBeGreaterThanOrEqual(0);
			expect(checked).toBeLessThan(calls.indexOf(`resolve:${REF_A}`));
			expect(rec.commits).toHaveLength(1);
			expect(chooser).not.toHaveBeenCalled();
		});

		it.each(["stop", "decide"] as const)("stops before resolving on app_running mismatch (%s)", async policy => {
			const rec = recorder();
			const calls = useDesktop(rec, mail, next);
			const tool = new ComputerTool(createSession(batchSettings(policy === "stop")));
			const result = await tool.execute("expect-mismatch", {
				action: "batch",
				timeout: 5,
				actions: [
					{
						action: "ax_press",
						ref: REF_A,
						expect_condition: { type: "app_running", app: MISSING_APP },
						...(policy === "decide"
							? {
									on_mismatch: policy,
									branches: [
										{
											label: "switch",
											when: "Mail is closed",
											actions: [{ action: "ax_press" as const, ref: REF_B }],
										},
									],
								}
							: {}),
					},
					{ action: "ax_press", ref: REF_B },
				],
			});
			expect(result.isError).toBe(true);
			expect(result.details?.code).toBe("COMPUTER_NEEDS_PLANNER");
			expect(calls).toContain(`inspect:${MISSING_APP}`);
			expect(calls.some(call => call.startsWith("resolve:"))).toBe(false);
			expect(rec.claims).toEqual([]);
			expect(rec.commits).toEqual([]);
			expect(rec.events).toEqual([]);
			expect(chooser).not.toHaveBeenCalled();
		});

		it("checks a click's expect_condition and its pointer expect independently, writing nothing on failure", async () => {
			const hit = snapshot(500, "com.example.notes", [
				element(4, "AXButton", "OK", { ref: REF_A, token: "tok-live" }),
			]);
			const click = (expect: { ref: string } | { role: string }, app: string) =>
				({
					action: "batch",
					timeout: 5,
					actions: [
						{
							action: "click",
							x: 5,
							y: 5,
							expect,
							expect_condition: { type: "app_running", app },
						},
					],
				}) as ComputerParams;

			// Precondition false: stops before any hit test or input.
			let rec = recorder();
			let calls = useDesktop(rec, mail, hit);
			let tool = new ComputerTool(createSession(batchSettings(false)));
			const unmet = await tool.execute("expect-condition-unmet", click({ ref: REF_A }, MISSING_APP));
			expect(unmet.details?.code).toBe("COMPUTER_NEEDS_PLANNER");
			expect(calls.some(call => call.startsWith("resolve:"))).toBe(false);
			expect(rec.commits).toEqual([]);
			expect(rec.events).toEqual([]);

			// Precondition holds but the pointer expect does not match the hit target.
			rec = recorder();
			calls = useDesktop(rec, mail, hit);
			tool = new ComputerTool(createSession(batchSettings(false)));
			const mismatch = await tool.execute("expect-pointer-mismatch", click({ role: "AXTextField" }, "Notes"));
			expect(mismatch.details?.code).toBe("COMPUTER_TARGET_MISMATCH");
			expect(calls).toContain("inspect:Notes");
			expect(rec.commits).toEqual([]);
			expect(rec.events).toEqual([]);

			// Both hold: condition first, then the live ref check, then exactly one click.
			rec = recorder();
			calls = useDesktop(rec, mail, hit);
			tool = new ComputerTool(createSession(batchSettings(false)));
			const ok = await tool.execute("expect-both", click({ ref: REF_A }, "Notes"));
			expect(ok.isError).not.toBe(true);
			expect(calls.indexOf("inspect:Notes")).toBeLessThan(calls.indexOf(`resolve:${REF_A}`));
			expect(rec.events).toEqual(["click"]);
			expect(chooser).not.toHaveBeenCalled();
		});

		it("rejects a condition passed as a batch step expect", () => {
			const parameters = new ComputerTool(createSession(batchSettings())).parameters;
			const step = (extra: object) => ({ action: "batch", actions: [{ action: "ax_press", ref: REF_A, ...extra }] });
			expect(parameters.safeParse(step({ expect_condition: { type: "app_running", app: "Notes" } })).success).toBe(
				true,
			);
			expect(parameters.safeParse(step({ expect: { type: "app_running", app: "Notes" } })).success).toBe(false);
			expect(
				parameters.safeParse({
					action: "batch",
					actions: [{ action: "click", x: 1, y: 1, expect: { type: "app_running", app: "Notes" } }],
				}).success,
			).toBe(false);
		});
	});

	describe("parallel lanes", () => {
		function useLanes(pidByApp: Record<string, number>, pidByRef: Record<string, number>) {
			const rec = recorder();
			const load = { inflight: 0, max: 0 };
			useFake(rec, {
				inspectElements: app =>
					snapshot(pidByApp[app ?? ""]!, `com.example.${app}`, [element(1, "AXWindow", "Main")]),
				resolveTarget: async (_snapshotId, _elementId, ref) =>
					snapshot(pidByRef[ref ?? ""]!, "com.example.lane", [
						element(2, "AXButton", "OK", { token: `tok-${ref}` }),
					]),
				commitAx: async (action, snapshotId, elementId, _text, _replace, guard) => {
					rec.commits.push([action, snapshotId, elementId, guard.tokens]);
					load.inflight += 1;
					load.max = Math.max(load.max, load.inflight);
					rec.events.push(`start:${guard.tokens[0]}`);
					await sleep(40);
					rec.events.push(`end:${guard.tokens[0]}`);
					load.inflight -= 1;
					return { snapshotId, elementId, role: "AXButton", label: "OK", appName: "Lane", pid: snapshotId };
				},
			});
			return { rec, load };
		}

		const tool = () => new ComputerTool(createSession(Settings.isolated({ "computer.enabled": true })));

		it("serializes lanes that resolve to the same PID", async () => {
			const { rec, load } = useLanes({ A: 101, B: 101 }, { [REF_A]: 101, [REF_B]: 101 });
			const result = await tool().execute("same-pid", {
				action: "parallel",
				lanes: [
					{ app: "A", actions: [{ action: "ax_press", ref: REF_A }] },
					{ app: "B", actions: [{ action: "ax_press", ref: REF_B }] },
				],
			});
			expect(result.isError).toBe(false);
			expect(rec.commits).toHaveLength(2);
			expect(load.max).toBe(1);
			expect(rec.events).toEqual([
				`start:tok-${REF_A}`,
				`end:tok-${REF_A}`,
				`start:tok-${REF_B}`,
				`end:tok-${REF_B}`,
			]);
		});

		it("runs lanes for different PIDs concurrently", async () => {
			const { rec, load } = useLanes({ A: 101, C: 202 }, { [REF_A]: 101, [REF_C]: 202 });
			const result = await tool().execute("other-pid", {
				action: "parallel",
				lanes: [
					{ app: "A", actions: [{ action: "ax_press", ref: REF_A }] },
					{ app: "C", actions: [{ action: "ax_press", ref: REF_C }] },
				],
			});
			expect(result.isError).toBe(false);
			expect(rec.commits).toHaveLength(2);
			expect(load.max).toBe(2);
			expect(rec.events.slice(0, 2).every(event => event.startsWith("start:"))).toBe(true);
		});

		it("rejects a lane ref that resolves outside the lane PID before claiming", async () => {
			const { rec } = useLanes({ A: 101 }, { [REF_C]: 202 });
			const result = await tool().execute("escape-lane", {
				action: "parallel",
				lanes: [{ app: "A", actions: [{ action: "ax_press", ref: REF_C }] }],
			});
			expect(result.isError).toBe(true);
			expect(result.details?.code).toBe("COMPUTER_TARGET_MISMATCH");
			expect(rec.claims).toHaveLength(1);
			expect(rec.releases).toEqual([[rec.claims[0][0], "lease-1"]]);
			expect(rec.commits).toEqual([]);
		});

		it("serializes Delete approvals across lanes so each lane presses exactly once", async () => {
			const pidByApp: Record<string, number> = { A: 101, C: 202 };
			const pidByRef: Record<string, number> = { [REF_A]: 101, [REF_C]: 202 };
			const rec = recorder();
			useFake(rec, {
				inspectElements: app =>
					snapshot(pidByApp[app ?? ""]!, `com.example.${app}`, [element(1, "AXWindow", "Main")]),
				resolveTarget: async (_snapshotId, _elementId, ref) =>
					snapshot(pidByRef[ref ?? ""]!, "com.example.lane", [
						element(2, "AXButton", "Delete", { token: `tok-${ref}`, windowId: 5 }),
					]),
			});
			const prompts = { count: 0, inflight: 0, max: 0 };
			const ctx = {
				hasUI: true,
				ui: {
					confirm: async () => {
						prompts.count += 1;
						prompts.inflight += 1;
						prompts.max = Math.max(prompts.max, prompts.inflight);
						await sleep(40);
						prompts.inflight -= 1;
						return true;
					},
				},
			} as never;
			const result = await tool().execute(
				"lane-delete",
				{
					action: "parallel",
					lanes: [
						{ app: "A", actions: [{ action: "ax_press", ref: REF_A }] },
						{ app: "C", actions: [{ action: "ax_press", ref: REF_C }] },
					],
				},
				undefined,
				undefined,
				ctx,
			);
			expect(result.isError).toBe(false);
			expect(prompts.count).toBe(2);
			expect(prompts.max).toBe(1);
			const pressed = rec.commits.map(args => (args[5] as { tokens: string[] }).tokens).sort();
			expect(pressed).toEqual([[`tok-${REF_A}`], [`tok-${REF_C}`]]);
			// Lanes hold their lane lock, so the prompt path reserves nothing extra.
			expect(rec.claims).toHaveLength(2);
			expect(rec.reserves).toEqual([]);
			const laneLeases = rec.commits.map(args => (args[5] as { leases?: string[] }).leases);
			expect(laneLeases.map(leases => leases?.length)).toEqual([1, 1]);
			expect(laneLeases.flat().sort()).toEqual(["lease-1", "lease-2"]);
			expect(rec.releases.map(args => args[1]).sort()).toEqual(["lease-1", "lease-2"]);
			expect(rec.events).toEqual([]);
		});

		it("rejects more than four lanes at the schema boundary", () => {
			const lanes = (n: number) =>
				Array.from({ length: n }, (_, i) => ({ app: `App${i}`, actions: [{ action: "ax_press", ref: REF_A }] }));
			const parameters = tool().parameters;
			expect(parameters.safeParse({ action: "parallel", lanes: lanes(4) }).success).toBe(true);
			expect(parameters.safeParse({ action: "parallel", lanes: lanes(5) }).success).toBe(false);
		});
	});

	it("releases the automatic lease with zero input when the target swaps after confirmation", async () => {
		const rec = recorder();
		let attempts = 0;
		useFake(rec, {
			resolveTarget: async () =>
				snapshot(321, "com.example.mail", [element(9, "AXButton", "Delete", { windowId: 5 })]),
			commitAx: async () => {
				attempts += 1;
				throw new Error("COMPUTER_TARGET_MISMATCH: Target changed after confirmation.");
			},
		});
		const tool = new ComputerTool(createSession(Settings.isolated({ "computer.enabled": true })));
		const prompts: string[] = [];
		const result = await tool.execute(
			"swap",
			{ action: "ax_press", ref: REF_A },
			undefined,
			undefined,
			confirmCtx(message => {
				prompts.push(message);
				return true;
			}),
		);
		expect(result.isError).toBe(true);
		expect(result.details?.code).toBe("COMPUTER_TARGET_MISMATCH");
		expect(prompts).toHaveLength(1);
		expect(attempts).toBe(1);
		expect(rec.commits).toEqual([]);
		expect(rec.events).toEqual([]);
		expect(rec.claims).toEqual([]);
		expect(rec.reserves).toHaveLength(1);
		expect(rec.releases).toEqual([[rec.reserves[0][0], "lease-1"]]);
	});

	describe("criterion 25: reservation protocol", () => {
		const deleteTarget = () => snapshot(321, "com.example.mail", [element(9, "AXButton", "Delete", { windowId: 5 })]);
		const newTool = () =>
			new ComputerTool(
				createSession(
					Settings.isolated({
						"computer.enabled": true,
						"computer.capture.excludeApps": ["com.example.vault"],
					}),
				),
			);

		it("reserves nothing headless; with UI it resolves, reserves, prompts, then commits with the reserved leases", async () => {
			const rec = recorder();
			const order: string[] = [];
			useFake(rec, {
				resolveTarget: async () => {
					order.push("resolve");
					return deleteTarget();
				},
				reserve: (...args) => {
					order.push("reserve");
					rec.reserves.push(args);
					return { leases: ["lease-r"], acquired: ["lease-r"] };
				},
				commitAx: async (...args) => {
					order.push("commit");
					rec.commits.push(args);
					return {
						snapshotId: args[1],
						elementId: args[2],
						role: "AXButton",
						label: "Delete",
						appName: "Mail",
						pid: 321,
					};
				},
			});
			const tool = newTool();

			const headless = await tool.execute("headless", { action: "ax_press", ref: REF_A });
			expect(headless.details?.code).toBe("COMPUTER_CONFIRMATION_REQUIRED");
			expect(order).toEqual(["resolve"]);
			expect(rec.reserves).toEqual([]);

			order.length = 0;
			const approved = await tool.execute(
				"approved",
				{ action: "ax_press", ref: REF_A },
				undefined,
				undefined,
				confirmCtx(() => {
					order.push("prompt");
					return true;
				}),
			);
			expect(approved.isError).not.toBe(true);
			expect(order).toEqual(["resolve", "reserve", "prompt", "commit"]);
			expect(rec.reserves).toEqual([
				[expect.any(String), [{ pid: 321, windowId: 5 }], false, ["com.example.vault"]],
			]);
			expect((rec.commits[0][5] as { leases?: string[] }).leases).toEqual(["lease-r"]);
			expect(rec.claims).toEqual([]);
			expect(rec.releases).toEqual([]);
		});

		it("surfaces a busy reservation without prompting or writing", async () => {
			const rec = recorder();
			useFake(rec, {
				resolveTarget: async () => deleteTarget(),
				reserve: (...args) => {
					rec.reserves.push(args);
					throw new Error("COMPUTER_APP_BUSY: Another session holds this app.");
				},
			});
			const prompts: string[] = [];
			const result = await newTool().execute(
				"busy",
				{ action: "ax_press", ref: REF_A },
				undefined,
				undefined,
				confirmCtx(message => {
					prompts.push(message);
					return true;
				}),
			);
			expect(result.isError).toBe(true);
			expect(result.details?.code).toBe("COMPUTER_APP_BUSY");
			expect(rec.reserves).toHaveLength(1);
			expect(prompts).toEqual([]);
			expect(rec.commits).toEqual([]);
			expect(rec.releases).toEqual([]);
			expect(rec.events).toEqual([]);
		});

		it("releases only newly acquired leases when the commit fails after approval, keeping an explicit lease", async () => {
			const rec = recorder();
			const guards: unknown[] = [];
			useFake(rec, {
				resolveTarget: async () => deleteTarget(),
				reserve: (...args) => {
					rec.reserves.push(args);
					return { leases: ["lease-1", "lease-new"], acquired: ["lease-new"] };
				},
				commitAx: async (...args) => {
					guards.push(args[5]);
					throw new Error("COMPUTER_TARGET_MISMATCH: Target changed after confirmation.");
				},
			});
			const tool = newTool();
			const claimed = await tool.execute("explicit", { action: "claim", app: "Mail" });
			expect(textOf(claimed)).toContain("lease-1");
			expect(rec.claims).toHaveLength(1);

			const result = await tool.execute(
				"approved-fail",
				{ action: "ax_press", ref: REF_A },
				undefined,
				undefined,
				confirmCtx(() => true),
			);
			expect(result.details?.code).toBe("COMPUTER_TARGET_MISMATCH");
			const owner = rec.claims[0][0];
			expect(rec.reserves[0][0]).toBe(owner);
			expect(guards).toHaveLength(1);
			expect((guards[0] as { leases?: string[] }).leases).toEqual(["lease-1", "lease-new"]);
			expect(rec.claims).toHaveLength(1);
			expect(rec.releases).toEqual([[owner, "lease-new"]]);
			expect(rec.events).toEqual([]);
		});
	});

	describe("native lifecycle", () => {
		it("registers one computer-native hook per settings; disposal runs once", async () => {
			const hooks: Array<() => Promise<void> | void> = [];
			const unregister = vi.fn();
			const register = vi.spyOn(postmortem, "register").mockImplementation((id, callback) => {
				if (id === "computer-native") hooks.push(() => callback(postmortem.Reason.MANUAL));
				return unregister;
			});
			try {
				const shutdowns: Array<[string, boolean]> = [];
				const rec = recorder();
				useFake(rec, {
					inspectElements: () => snapshot(77, "com.example.notes", [element(1, "AXWindow", "Notes")]),
					shutdown: (owner, dispose) => {
						shutdowns.push([owner, dispose]);
					},
				});
				const settings = Settings.isolated({ "computer.enabled": true });
				const tool = new ComputerTool(createSession(settings));
				const nativeHooks = () => register.mock.calls.filter(([id]) => id === "computer-native");
				expect(nativeHooks()).toHaveLength(0);

				await tool.execute("first", { action: "inspect_elements" });
				expect(nativeHooks()).toHaveLength(1);
				await tool.execute("second", { action: "inspect_elements" });
				expect(nativeHooks()).toHaveLength(1);
				expect(hooks).toHaveLength(1);

				shutdownComputerForSession(settings, false);
				expect(shutdowns).toHaveLength(1);
				const owner = shutdowns[0][0];
				expect(typeof owner).toBe("string");
				expect(shutdowns).toEqual([[owner, false]]);
				expect(unregister).not.toHaveBeenCalled();

				await hooks[0]();
				expect(shutdowns).toEqual([
					[owner, false],
					[owner, true],
				]);
				expect(unregister).toHaveBeenCalledTimes(1);

				shutdownComputerForSession(settings, true);
				expect(shutdowns).toHaveLength(2);
				expect(unregister).toHaveBeenCalledTimes(1);
			} finally {
				register.mockRestore();
			}
		});
	});
});

describe("isAppExcluded matches native check_app_exclusion", () => {
	const policy = ["com.example.secret", "exe:/opt/Secret/bin/tool"];
	const cases: Array<[string, readonly string[], boolean]> = [
		["com.example.secret", policy, true],
		["COM.Example.SECRET", policy, true],
		["com.example.secret.helper", policy, true],
		["com.example.secrethelper", policy, false],
		["com.example.other", policy, false],
		["exe:/opt/Secret/bin/tool", policy, true],
		["exe:/opt/secret/bin/tool", policy, false],
		["exe:/opt/Secret/bin/tool/sub", policy, false],
		["pid:42", policy, true],
		["", policy, true],
		["exe:/Applications/X.app/Contents/MacOS/X", policy, true],
		["pid:42", [], false],
		["", [], false],
		["exe:/Applications/X.app/Contents/MacOS/X", [], false],
		["com.example.secret", [], false],
	];
	it.each(cases)("%p with %p -> %p", (app, list, expected) => {
		expect(isAppExcluded(app, list)).toBe(expected);
	});
});
