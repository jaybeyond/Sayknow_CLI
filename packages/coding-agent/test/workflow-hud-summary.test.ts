import { describe, expect, it } from "bun:test";
import {
	buildBlueprintHudSummary,
	buildOctoHudSummary,
	buildSonarHudSummary,
	buildVoyageHudSummary,
} from "../src/skill-state/workflow-hud";

describe("workflow HUD summary builders", () => {
	it("builds sonar progress chips", () => {
		const hud = buildSonarHudSummary({
			phase: "interviewing",
			ambiguity: 0.15,
			threshold: 0.2,
			roundCount: 7,
			targetComponent: "Octo HUD",
			weakestDimension: "criteria",
		});
		expect(hud.chips?.map(chip => `${chip.label}:${chip.value}`)).toEqual([
			"phase:interviewing",
			"ambiguity:15%/20%",
			"round:7",
			"target:Octo HUD",
			"weakest:criteria",
		]);
	});

	it("builds blueprint stage and verdict chips", () => {
		const hud = buildBlueprintHudSummary({
			stage: "critic",
			waiting: "critic",
			iteration: 2,
			verdict: "ITERATE",
			latestSummary: "needs revision",
			pendingApproval: true,
		});
		expect(hud.summary).toBe("needs revision");
		expect(hud.chips?.find(chip => chip.label === "verdict")?.severity).toBe("warning");
		expect(hud.chips?.[0]).toEqual({ label: "pending", value: "approval", priority: 5, severity: "warning" });
	});

	it("renders blueprint iteration-from-index and stage presence chips", () => {
		const hud = buildBlueprintHudSummary({
			stage: "architect",
			iteration: 2,
			iterationFromIndex: 1,
			stages: "P·A·C",
			pendingApproval: false,
		});
		expect(hud.chips?.find(chip => chip.label === "iter")?.value).toBe("1");
		expect(hud.chips?.find(chip => chip.label === "stages")?.value).toBe("P·A·C");
	});

	it("renders blueprint review-pass chips between stages and verdict without exceeding the final HUD shape", () => {
		const hud = buildBlueprintHudSummary({
			stage: "critic",
			iterationFromIndex: 1,
			stages: "P·A·C",
			architectPasses: 1,
			criticPasses: 2,
			reviewPassBudget: 3,
			verdict: "ITERATE",
		});
		expect(hud.chips?.map(chip => `${chip.label}:${chip.value}:${chip.priority}`)).toEqual([
			"stage:critic:10",
			"iter:1:30",
			"stages:P·A·C:35",
			"arch:1/3:36",
			"crit:2/3:38",
			"verdict:ITERATE:40",
		]);

		const finalHud = buildBlueprintHudSummary({
			stage: "final",
			iterationFromIndex: 1,
			stages: "P·A·C·F",
			architectPasses: 1,
			criticPasses: 1,
			reviewPassBudget: 1,
			verdict: "OKAY",
			pendingApproval: true,
		});
		expect(finalHud.chips?.map(chip => chip.label)).toEqual(["pending", "stage", "iter", "stages", "verdict"]);
	});

	it("keeps a zero-pass blueprint HUD byte-identical to the pre-counter shape", () => {
		const baseline = {
			stage: "planner",
			iterationFromIndex: 1,
			stages: "P",
			updatedAt: "2026-07-28T00:00:00.000Z",
		};
		expect(
			buildBlueprintHudSummary({
				...baseline,
				architectPasses: 0,
				criticPasses: 0,
				reviewPassBudget: 1,
			}),
		).toEqual(buildBlueprintHudSummary(baseline));
	});

	it("renders OKAY and REJECT with their closed-vocabulary severities", () => {
		const okay = buildBlueprintHudSummary({ stage: "critic", verdict: "OKAY" });
		const reject = buildBlueprintHudSummary({ stage: "critic", verdict: "REJECT" });
		const clear = buildBlueprintHudSummary({ stage: "architect", verdict: "CLEAR" });
		const block = buildBlueprintHudSummary({ stage: "architect", verdict: "BLOCK" });
		expect(okay.chips?.find(chip => chip.label === "verdict")?.severity).toBe("success");
		expect(reject.chips?.find(chip => chip.label === "verdict")?.severity).toBe("blocked");
		expect(clear.chips?.find(chip => chip.label === "verdict")?.severity).toBe("success");
		expect(block.chips?.find(chip => chip.label === "verdict")?.severity).toBe("blocked");
	});

	it("renders voyage latest ledger event as a main chip", () => {
		const hud = buildVoyageHudSummary({
			status: "blocked",
			currentGoal: { id: "G001", title: "Build HUD", status: "blocked" },
			counts: { complete: 1, blocked: 1, review_blocked: 0, failed: 0 },
			goals: [
				{ id: "G001", title: "Build HUD", status: "blocked" },
				{ id: "G002", title: "Verify", status: "complete" },
			],
			latestLedgerEvent: { event: "goal_checkpointed", goalId: "G001" },
		});
		expect(hud.chips?.find(chip => chip.label === "ledger")?.value).toBe("goal_checkpointed:G001");
		expect(hud.details).toBeUndefined();
		expect(hud.chips?.[0]?.severity).toBe("blocked");
	});

	it("omits the voyage ledger chip when no event is present", () => {
		const hud = buildVoyageHudSummary({
			status: "active",
			counts: { complete: 0 },
			goals: [{ id: "G001", title: "Build HUD", status: "active" }],
		});
		expect(hud.chips?.some(chip => chip.label === "ledger")).toBe(false);
	});

	it("prioritizes octo blockers before progress and latest activity", () => {
		const hud = buildOctoHudSummary({
			phase: "running",
			task_total: 3,
			task_counts: { completed: 1, failed: 1, blocked: 0 },
			workers: [
				{ id: "worker-1", status: "busy" },
				{ id: "worker-2", status: "failed" },
			],
			latestEvent: { type: "message", message: "working" },
		});
		expect(hud.chips?.[0]).toEqual({ label: "blocked", value: "2", priority: 5, severity: "blocked" });
		expect(hud.chips?.map(chip => chip.label)).toEqual(["blocked", "phase", "workers", "tasks", "latest"]);
	});
});
