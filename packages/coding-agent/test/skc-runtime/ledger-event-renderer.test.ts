import { describe, expect, it } from "bun:test";
import {
	type BlueprintIndexRow,
	coerceVoyageLedgerEvent,
	formatBlueprintStagePresence,
	latestVoyageLedgerEvent,
	latestVoyageLedgerEventFromText,
	parseBlueprintIndexLine,
	parseVoyageLedgerLine,
	summarizeBlueprintIndex,
} from "../../src/skc-runtime/ledger-event-renderer";

describe("ledger-event-renderer: voyage", () => {
	it("parses the event-keyed vocabulary", () => {
		expect(parseVoyageLedgerLine('{"event":"goal_checkpointed","goalId":"G003","status":"complete"}')).toEqual({
			event: "goal_checkpointed",
			goalId: "G003",
			status: "complete",
		});
	});

	it("parses the type-keyed reconcile_failed row", () => {
		expect(parseVoyageLedgerLine('{"type":"reconcile_failed","error":"boom"}')).toEqual({
			event: "reconcile_failed",
		});
	});

	it("skips blank and malformed lines", () => {
		expect(parseVoyageLedgerLine("")).toBeUndefined();
		expect(parseVoyageLedgerLine("   ")).toBeUndefined();
		expect(parseVoyageLedgerLine("{not json")).toBeUndefined();
		expect(parseVoyageLedgerLine("[1,2,3]")).toBeUndefined();
		expect(parseVoyageLedgerLine('{"goalId":"G001"}')).toBeUndefined();
	});

	it("coerces already-parsed rows", () => {
		expect(coerceVoyageLedgerEvent({ event: "goal_started", goalId: "G001" })).toEqual({
			event: "goal_started",
			goalId: "G001",
		});
		expect(coerceVoyageLedgerEvent({ nothing: true })).toBeUndefined();
	});

	it("returns the latest event, or undefined for an empty ledger", () => {
		expect(latestVoyageLedgerEvent([])).toBeUndefined();
		const events = [
			{ event: "plan_created" },
			{ event: "goal_started", goalId: "G001" },
			{ event: "goal_checkpointed", goalId: "G001", status: "complete" },
		];
		expect(latestVoyageLedgerEvent(events)).toEqual({
			event: "goal_checkpointed",
			goalId: "G001",
			status: "complete",
		});
	});

	it("reads the latest event from raw text, skipping malformed/blank lines", () => {
		const text = [
			'{"event":"plan_created"}',
			"{not json",
			"",
			'{"event":"goal_started","goalId":"G001"}',
			'{"type":"reconcile_failed","error":"boom"}',
		].join("\n");
		expect(latestVoyageLedgerEventFromText(text)).toEqual({ event: "reconcile_failed" });
		expect(latestVoyageLedgerEventFromText("")).toBeUndefined();
		expect(latestVoyageLedgerEventFromText("{bad\n  \n")).toBeUndefined();
	});
});

describe("ledger-event-renderer: blueprint", () => {
	it("parses index rows and skips malformed lines", () => {
		expect(parseBlueprintIndexLine('{"stage":"planner","stage_n":1,"path":"p","sha256":"h"}')).toEqual({
			stage: "planner",
			stageN: 1,
		});
		expect(parseBlueprintIndexLine("")).toBeUndefined();
		expect(parseBlueprintIndexLine("{bad")).toBeUndefined();
		expect(parseBlueprintIndexLine('{"stage_n":1}')).toBeUndefined();
	});

	it("treats planner=1 + architect=2 in the same run as ONE iteration", () => {
		const rows: BlueprintIndexRow[] = [
			{ stage: "planner", stageN: 1 },
			{ stage: "architect", stageN: 2 },
		];
		expect(summarizeBlueprintIndex(rows)).toEqual({ iteration: 1, currentStages: ["planner", "architect"] });
	});

	it("opens a new iteration on revision and tracks the current iteration's stages", () => {
		const rows: BlueprintIndexRow[] = [
			{ stage: "planner", stageN: 1 },
			{ stage: "architect", stageN: 1 },
			{ stage: "critic", stageN: 1 },
			{ stage: "revision", stageN: 2 },
			{ stage: "architect", stageN: 2 },
		];
		expect(summarizeBlueprintIndex(rows)).toEqual({ iteration: 2, currentStages: ["revision", "architect"] });
	});

	it("counts rows before any opener as one iteration", () => {
		expect(summarizeBlueprintIndex([{ stage: "architect" }])).toEqual({
			iteration: 1,
			currentStages: ["architect"],
		});
		expect(summarizeBlueprintIndex([])).toEqual({ iteration: 0, currentStages: [] });
	});

	it("formats a compact stage-presence string and collapses past the cap", () => {
		expect(formatBlueprintStagePresence([])).toBeUndefined();
		expect(formatBlueprintStagePresence(["planner", "architect", "critic"])).toBe("P·A·C");
		const collapsed = formatBlueprintStagePresence(["planner", "architect", "critic", "revision"], 2);
		expect(collapsed).toBe("P·A … 2 more stages");
	});
});
