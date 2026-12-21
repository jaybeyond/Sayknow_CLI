import { describe, expect, it } from "bun:test";
import type { DecisionBackend, DecisionRequest } from "../../src/decisions";
import type { ToolSession } from "../../src/tools";
import type { ComputerAxElement } from "../../src/tools/computer";
import {
	type ConditionAxElement,
	type ConditionAxSnapshot,
	type ConditionObservation,
	ConditionWaitError,
	conditionSchema,
	diffSnapshots,
	evaluateCondition,
	MAX_DIFF_ENTRIES,
	waitForCondition,
} from "../../src/tools/computer/conditions";
import { buildDeciderState, chooseBranch, MAX_DECIDER_STATE_CHARS } from "../../src/tools/computer/decider";

function el(overrides: Partial<ConditionAxElement> = {}): ConditionAxElement {
	return {
		id: 1,
		role: "AXButton",
		enabled: true,
		actionable: true,
		inDialog: false,
		x: 0,
		y: 0,
		width: 10,
		height: 10,
		...overrides,
	};
}

function snap(elements: ConditionAxElement[], extra: Partial<ConditionAxSnapshot> = {}): ConditionAxSnapshot {
	return {
		snapshotId: 1,
		appName: "Fixture",
		pid: 42,
		truncated: false,
		elementCount: elements.length,
		elements,
		...extra,
	};
}

describe("conditionSchema", () => {
	it("accepts depth-2 groups and rejects depth 3", () => {
		const leaf = { type: "element_exists", target: { role: "AXButton", name: "OK" } };
		expect(
			conditionSchema.safeParse({ type: "all", conditions: [{ type: "any", conditions: [leaf] }] }).success,
		).toBe(true);
		expect(
			conditionSchema.safeParse({
				type: "all",
				conditions: [{ type: "any", conditions: [{ type: "all", conditions: [leaf] }] }],
			}).success,
		).toBe(false);
	});

	it("is strict", () => {
		expect(conditionSchema.safeParse({ type: "ax_changed", extra: 1 }).success).toBe(false);
		expect(
			conditionSchema.safeParse({ type: "element_exists", target: { ref: "r1_x", role: "AXButton" } }).success,
		).toBe(false);
		expect(conditionSchema.safeParse({ type: "all", conditions: [] }).success).toBe(false);
		expect(conditionSchema.safeParse({ type: "screen_stable", stream_id: "s", quiet_ms: 10 }).success).toBe(false);
	});
});

describe("evaluateCondition", () => {
	const button = el({ ref: "r1_ok", title: "  OK  ", identifier: "ok" });
	const field = el({ ref: "r1_f", role: "AXTextField", label: "Search", valuePreview: "hello world" });
	const secure = el({ ref: "r1_s", role: "AXSecureTextField", valuePreview: "hunter2" });
	const obs: ConditionObservation = {
		snapshot: snap([button, field, secure], { windowTitles: ["Main Window"] }),
		runningApps: ["com.example.Fixture"],
		screens: { s1: { changeSeq: 3, msSinceChange: 700 } },
	};

	it("matches by ref, role+name (normalized) and identifier", () => {
		expect(evaluateCondition({ type: "element_exists", target: { ref: "r1_ok" } }, obs, obs)).toBe(true);
		expect(evaluateCondition({ type: "element_exists", target: { role: "AXButton", name: "ok" } }, obs, obs)).toBe(
			true,
		);
		expect(
			evaluateCondition({ type: "element_exists", target: { role: "AXButton", identifier: "nope" } }, obs, obs),
		).toBe(false);
		expect(evaluateCondition({ type: "element_gone", target: { ref: "r1_missing" } }, obs, obs)).toBe(true);
		expect(evaluateCondition({ type: "element_gone", target: { ref: "r1_missing" } }, {}, {})).toBe(false);
	});

	it("never matches secure field values", () => {
		expect(evaluateCondition({ type: "value_contains", target: { ref: "r1_f" }, text: "world" }, obs, obs)).toBe(
			true,
		);
		expect(evaluateCondition({ type: "value_contains", target: { ref: "r1_s" }, text: "hunter" }, obs, obs)).toBe(
			false,
		);
	});

	it("handles windows, apps and screens; unobserved means false", () => {
		expect(evaluateCondition({ type: "window_exists", title_contains: "main" }, obs, obs)).toBe(true);
		expect(evaluateCondition({ type: "window_exists" }, { snapshot: snap([]) }, obs)).toBe(false);
		expect(evaluateCondition({ type: "app_running", app: "COM.EXAMPLE.FIXTURE" }, obs, obs)).toBe(true);
		expect(evaluateCondition({ type: "screen_stable", stream_id: "s1", quiet_ms: 500 }, obs, obs)).toBe(true);
		expect(evaluateCondition({ type: "screen_stable", stream_id: "s2", quiet_ms: 500 }, obs, obs)).toBe(false);
		const later = { ...obs, screens: { s1: { changeSeq: 4, msSinceChange: 0 } } };
		expect(evaluateCondition({ type: "screen_changed", stream_id: "s1" }, obs, obs)).toBe(false);
		expect(evaluateCondition({ type: "screen_changed", stream_id: "s1" }, later, obs)).toBe(true);
	});

	it("combines all/any", () => {
		const yes = { type: "element_exists", target: { ref: "r1_ok" } } as const;
		const no = { type: "element_exists", target: { ref: "r1_no" } } as const;
		expect(evaluateCondition({ type: "any", conditions: [no, { type: "all", conditions: [yes] }] }, obs, obs)).toBe(
			true,
		);
		expect(evaluateCondition({ type: "all", conditions: [yes, no] }, obs, obs)).toBe(false);
	});

	it("ax_changed compares against the baseline", () => {
		const changed = { snapshot: snap([el({ ref: "r1_ok", title: "OK", enabled: false })]) };
		const base = { snapshot: snap([el({ ref: "r1_ok", title: "OK" })]) };
		expect(evaluateCondition({ type: "ax_changed" }, base, base)).toBe(false);
		expect(evaluateCondition({ type: "ax_changed" }, changed, base)).toBe(true);
	});
});

describe("waitForCondition", () => {
	const cond = { type: "element_exists", target: { ref: "r1_late" } } as const;

	it("resolves once the condition holds, with backoff", async () => {
		const times: number[] = [];
		let calls = 0;
		const result = await waitForCondition(
			cond,
			async () => {
				times.push(Date.now());
				calls++;
				return { snapshot: snap(calls >= 3 ? [el({ ref: "r1_late" })] : []) };
			},
			5_000,
		);
		expect(calls).toBe(3);
		expect(result.snapshot?.elements?.[0]?.ref).toBe("r1_late");
		expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(90);
		expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(190);
	});

	it("times out with status and last observation", async () => {
		const error = await waitForCondition(cond, async () => ({ snapshot: snap([]) }), 250).catch(e => e);
		expect(error).toBeInstanceOf(ConditionWaitError);
		expect(error.code).toBe("COMPUTER_WAIT_TIMEOUT");
		expect(error.status).toBe("timeout");
		expect(error.polls).toBeGreaterThanOrEqual(2);
		expect(error.lastObservation).toBeDefined();
	});

	it("does not outlive a hung observe", async () => {
		const start = Date.now();
		const error = await waitForCondition(cond, () => new Promise<ConditionObservation>(() => {}), 150).catch(e => e);
		expect(error.code).toBe("COMPUTER_WAIT_TIMEOUT");
		expect(Date.now() - start).toBeLessThan(1_000);
	});

	it("cancels on abort", async () => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 120);
		const error = await waitForCondition(cond, async () => ({ snapshot: snap([]) }), 5_000, controller.signal).catch(
			e => e,
		);
		expect(error.code).toBe("COMPUTER_CANCELLED");
		expect(error.status).toBe("cancelled");
	});

	it("rejects invalid timeouts and conditions", async () => {
		await expect(waitForCondition(cond, async () => ({}), 0)).rejects.toThrow(RangeError);
		await expect(waitForCondition({ type: "nope" } as never, async () => ({}), 100)).rejects.toThrow();
	});
});

describe("diffSnapshots", () => {
	it("reports added/removed/changed field names without values or secure fields", () => {
		const before = snap([
			el({ ref: "a", title: "Keep", valuePreview: "old-secret-value" }),
			el({ ref: "b", title: "Gone" }),
			el({ ref: "s", role: "AXSecureTextField", valuePreview: "pw1" }),
			el({ title: "no ref" }),
		]);
		const after = snap([
			el({ ref: "a", title: "Keep", valuePreview: "new-secret-value", x: 5 }),
			el({ ref: "c", title: "New" }),
			el({ ref: "s", role: "AXSecureTextField", valuePreview: "pw2" }),
		]);
		const diff = diffSnapshots(before, after);
		expect(diff.added).toEqual([{ ref: "c", role: "AXButton", name: "New" }]);
		expect(diff.removed).toEqual([{ ref: "b", role: "AXButton", name: "Gone" }]);
		expect(diff.changed).toEqual([{ ref: "a", role: "AXButton", name: "Keep", fields: ["value", "frame"] }]);
		expect(diff.truncated).toBe(false);
		const text = JSON.stringify(diff);
		expect(text).not.toContain("secret");
		expect(text).not.toContain("pw");
	});

	it("caps at 60 entries", () => {
		const after = snap(Array.from({ length: 70 }, (_, i) => el({ ref: `r${i}` })));
		const diff = diffSnapshots(snap([]), after);
		expect(diff.added).toHaveLength(MAX_DIFF_ENTRIES);
		expect(diff.truncated).toBe(true);
	});
});

describe("chooseBranch", () => {
	const branches = [
		{ label: "retry", when: "an error dialog is shown" },
		{ label: "skip", when: "the item already exists" },
	];
	const elements: ComputerAxElement[] = [
		el({ role: "AXStaticText", title: "Item exists" }),
		el({ role: "AXSecureTextField", title: "Password", valuePreview: "hunter2" }),
		el({ role: "AXTextField", title: "Name", valuePreview: "private-value" }),
	];

	function session(enabled = true): ToolSession {
		return {
			settings: { get: (key: string) => (key === "computer.decider.enabled" ? enabled : undefined) },
			modelRegistry: {},
			getSessionId: () => "s",
		} as unknown as ToolSession;
	}

	function backend(choice: string | null, seen?: DecisionRequest[]): DecisionBackend {
		return {
			name: "fake",
			async decide(request) {
				seen?.push(request);
				if (choice === null) return null;
				return {
					answers: { branch: { type: "choice", choice } },
					backend: "fake",
					model: "m",
					calibrated: false,
					durationMs: 1,
				};
			},
		};
	}

	it("returns the chosen branch index and sends only role/name lines", async () => {
		const seen: DecisionRequest[] = [];
		expect(await chooseBranch(session(), branches, elements, undefined, { backends: [backend("b1", seen)] })).toBe(1);
		const state = JSON.stringify(seen[0]!.state);
		expect(state).toContain("AXStaticText");
		expect(state).not.toContain("hunter2");
		expect(state).not.toContain("Password");
		expect(state).not.toContain("private-value");
		const question = seen[0]!.questions.branch;
		expect(question?.type === "choice" && Object.keys(question.criteria)).toEqual(["b0", "b1", "none"]);
	});

	it("falls back to the planner (undefined) on none, null, disabled, invalid branches, or abort", async () => {
		expect(
			await chooseBranch(session(), branches, elements, undefined, { backends: [backend("none")] }),
		).toBeUndefined();
		expect(
			await chooseBranch(session(), branches, elements, undefined, { backends: [backend(null)] }),
		).toBeUndefined();
		expect(await chooseBranch(session(), branches, elements, undefined, { backends: [] })).toBeUndefined();
		expect(
			await chooseBranch(session(false), branches, elements, undefined, { backends: [backend("b0")] }),
		).toBeUndefined();
		const five = Array.from({ length: 5 }, () => branches[0]!);
		expect(await chooseBranch(session(), five, elements, undefined, { backends: [backend("b0")] })).toBeUndefined();
		const longWhen = [{ label: "x", when: "a".repeat(201) }];
		expect(
			await chooseBranch(session(), longWhen, elements, undefined, { backends: [backend("b0")] }),
		).toBeUndefined();
		const aborted = AbortSignal.abort();
		expect(await chooseBranch(session(), branches, elements, aborted, { backends: [backend("b0")] })).toBeUndefined();
	});

	it("shrinks state under the 12,000 char cap while keeping structure", () => {
		const many = Array.from({ length: 500 }, (_, i) =>
			el({ role: "AXStaticText", title: `row ${i} ${"x".repeat(40)}` }),
		);
		const state = buildDeciderState(branches, many)!;
		expect(JSON.stringify(state).length).toBeLessThanOrEqual(MAX_DECIDER_STATE_CHARS);
		expect(state.omittedElements as number).toBeGreaterThan(0);
		expect((state.branches as unknown[]).length).toBe(2);
	});
});
