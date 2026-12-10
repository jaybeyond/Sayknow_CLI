import { describe, expect, test } from "bun:test";
import { requestsVoyageTerminalVerification, VOYAGE_TERMINAL_VERIFICATION_TASK_ID } from "../../src/task";
import { taskItemSchema } from "../../src/task/types";
import {
	assignmentRequestsVoyageRedTeam,
	parseExecutorExecutionMode,
	resolveVoyageRedTeamActivation,
} from "../../src/task/voyage-redteam-activation";
import { RETIRED_WORKFLOW_IDS } from "../fixtures/retired-workflow-ids";

describe("assignmentRequestsVoyageRedTeam", () => {
	test("is off for empty or ordinary implementation assignments", () => {
		expect(assignmentRequestsVoyageRedTeam(undefined)).toBe(false);
		expect(assignmentRequestsVoyageRedTeam("")).toBe(false);
		expect(assignmentRequestsVoyageRedTeam("   ")).toBe(false);
		expect(assignmentRequestsVoyageRedTeam("Implement the retry helper and add unit tests.")).toBe(false);
		expect(
			assignmentRequestsVoyageRedTeam("Fix blocking findings only, then leave verification to the parent."),
		).toBe(false);
	});

	test("does not activate on a bare executorQa token (incidental mention)", () => {
		// #2698: free-form assignment text that merely contains the field name
		// used to flip red-team mode via /executorQa/i.
		expect(assignmentRequestsVoyageRedTeam("Document the executorQa JSON field names.")).toBe(false);
		expect(assignmentRequestsVoyageRedTeam("Do not invent executorQa rows; the parent owns the quality gate.")).toBe(
			false,
		);
		expect(
			assignmentRequestsVoyageRedTeam("The quality gate schema includes architectReview and executorQa keys."),
		).toBe(false);
	});

	test("activates on explicit voyage completion QA / red-team labeling", () => {
		expect(assignmentRequestsVoyageRedTeam("You are the Voyage completion QA lane. Break the change.")).toBe(true);
		expect(assignmentRequestsVoyageRedTeam("Voyage completion red-team: produce the adversarial matrix.")).toBe(true);
		expect(assignmentRequestsVoyageRedTeam("Run voyage completion red team against HEAD.")).toBe(true);
	});

	test("activates when assignment asks for executorQa red-team evidence", () => {
		expect(assignmentRequestsVoyageRedTeam("Produce executorQa red-team evidence for the frozen change set.")).toBe(
			true,
		);
		expect(
			assignmentRequestsVoyageRedTeam("Fill the executorQa matrix with contractCoverage and adversarialCases."),
		).toBe(true);
		expect(assignmentRequestsVoyageRedTeam("Return red-team evidence under the executorQa contract exactly.")).toBe(
			true,
		);
	});

	test("activates on Voyage skill spawn phrasing for the QA/red-team lane", () => {
		expect(
			assignmentRequestsVoyageRedTeam("Delegate an executor QA/red-team lane to build and run the e2e suite."),
		).toBe(true);
		expect(
			assignmentRequestsVoyageRedTeam("You are the executor red-team lane for this story's live CLI surface."),
		).toBe(true);
		expect(assignmentRequestsVoyageRedTeam("Run the executorQa red team pass.")).toBe(true);
	});
});
describe("Voyage terminal verification task intent", () => {
	test("requires the dedicated single-task marker", () => {
		expect(
			requestsVoyageTerminalVerification({
				agent: "critic",
				tasks: [{ id: VOYAGE_TERMINAL_VERIFICATION_TASK_ID }],
			}),
		).toBe(true);
		expect(
			requestsVoyageTerminalVerification({
				agent: "critic",
				tasks: [{ id: "Review" }],
			}),
		).toBe(false);
		expect(
			requestsVoyageTerminalVerification({
				agent: "critic",
				tasks: [{ id: VOYAGE_TERMINAL_VERIFICATION_TASK_ID }, { id: "Other" }],
			}),
		).toBe(false);
		expect(
			requestsVoyageTerminalVerification({
				agent: "planner",
				tasks: [{ id: VOYAGE_TERMINAL_VERIFICATION_TASK_ID }],
			}),
		).toBe(false);
	});
});

describe("typed executionMode (#2698 / #2456)", () => {
	test("task input accepts attack", () => {
		const task = taskItemSchema.parse({
			id: "Verify",
			description: "Verify the fix",
			assignment: "Check compatibility",
			executionMode: "attack",
		});
		expect(parseExecutorExecutionMode(task.executionMode)).toBe("attack");
	});

	const retiredModes = [
		`${RETIRED_WORKFLOW_IDS.voyage}-red-team`,
		`${RETIRED_WORKFLOW_IDS.voyage}_red_team`,
		"voyage-red-team",
		"voyage_red_team",
	];

	test.each(retiredModes)("task input rejects %s", executionMode => {
		const parsed = taskItemSchema.safeParse({
			id: "Verify",
			description: "Verify the fix",
			assignment: "Check compatibility",
			executionMode,
		});
		expect(parsed.success).toBe(false);
	});

	test.each(retiredModes)("parseExecutorExecutionMode does not map %s to attack", executionMode => {
		expect(parseExecutorExecutionMode(executionMode)).toBeUndefined();
		expect(resolveVoyageRedTeamActivation({ executionMode, assignment: "Implement the helper and add tests." })).toBe(
			false,
		);
	});

	test("parseExecutorExecutionMode accepts aliases and rejects junk", () => {
		expect(parseExecutorExecutionMode("default")).toBe("default");
		expect(parseExecutorExecutionMode("implement")).toBe("default");
		expect(parseExecutorExecutionMode("attack")).toBe("attack");
		expect(parseExecutorExecutionMode("ATTACK")).toBe("attack");
		expect(parseExecutorExecutionMode("red-team")).toBe("attack");
		expect(parseExecutorExecutionMode("redteam")).toBe("attack");
		expect(parseExecutorExecutionMode("executor-qa")).toBe("attack");
		expect(parseExecutorExecutionMode("")).toBeUndefined();
		expect(parseExecutorExecutionMode("banana")).toBeUndefined();
		expect(parseExecutorExecutionMode(42)).toBeUndefined();
	});

	test("typed attack wins even when assignment is ordinary", () => {
		expect(
			resolveVoyageRedTeamActivation({
				executionMode: "attack",
				assignment: "Implement the helper and add tests.",
			}),
		).toBe(true);
	});

	test("typed default wins even when assignment would match heuristics", () => {
		expect(
			resolveVoyageRedTeamActivation({
				executionMode: "default",
				assignment: "Produce executorQa red-team evidence for the frozen change set.",
			}),
		).toBe(false);
	});

	test("missing typed mode falls back to assignment heuristics", () => {
		expect(
			resolveVoyageRedTeamActivation({
				assignment: "Document the executorQa JSON field names.",
			}),
		).toBe(false);
		expect(
			resolveVoyageRedTeamActivation({
				assignment: "You are the Voyage completion QA lane.",
			}),
		).toBe(true);
	});

	test("unknown typed mode fails closed to heuristics (never invents on)", () => {
		expect(
			resolveVoyageRedTeamActivation({
				executionMode: "banana",
				assignment: "ordinary work",
			}),
		).toBe(false);
	});
});
