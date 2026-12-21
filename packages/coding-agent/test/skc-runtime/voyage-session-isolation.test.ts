import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	addVoyageSubgoal,
	checkpointVoyageGoal,
	createVoyagePlan,
	readVoyageLedger,
	readVoyagePlan,
	recordVoyageBlockerClassification,
	runNativeVoyageCommand,
	startNextVoyageGoal,
} from "../../src/skc-runtime/voyage-runtime";

const tempDirs: string[] = [];
const originalSessionId = process.env.SKC_SESSION_ID;

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-voyage-session-iso-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	if (originalSessionId === undefined) delete process.env.SKC_SESSION_ID;
	else process.env.SKC_SESSION_ID = originalSessionId;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("voyage explicit sessionId forwarding", () => {
	it("isolates checkpoint, addVoyageSubgoal, and blocker classification to the explicit sessionId", async () => {
		const cwd = await makeTempDir();
		const sessionA = "session-alpha";
		const sessionB = "session-beta";

		await createVoyagePlan({
			cwd,
			brief: "Goal A1: Alpha work",
			skcGoalMode: "per-story",
			sessionId: sessionA,
		});
		await createVoyagePlan({
			cwd,
			brief: "Goal B1: Beta work",
			skcGoalMode: "per-story",
			sessionId: sessionB,
		});

		// Point the process environment at session B while mutating session A explicitly.
		process.env.SKC_SESSION_ID = sessionB;

		await startNextVoyageGoal({ cwd, sessionId: sessionA });
		await checkpointVoyageGoal({
			cwd,
			goalId: "G001",
			status: "blocked",
			evidence: "Alpha blocked on external dependency",
			sessionId: sessionA,
		});
		// Repeat the exact same blocked checkpoint to exercise the idempotent ledgerBefore lookup.
		await checkpointVoyageGoal({
			cwd,
			goalId: "G001",
			status: "blocked",
			evidence: "Alpha blocked on external dependency",
			sessionId: sessionA,
		});
		await addVoyageSubgoal({
			cwd,
			title: "Alpha follow-up",
			objective: "Unblock alpha dependency",
			evidence: "Found missing config in session A",
			rationale: "Track alpha recovery separately",
			sessionId: sessionA,
		});
		await recordVoyageBlockerClassification({
			cwd,
			classification: "resolvable",
			goalId: "G001",
			evidence: "Alpha blocker can be resolved locally",
			sessionId: sessionA,
		});

		const planA = await readVoyagePlan(cwd, sessionA);
		const planB = await readVoyagePlan(cwd, sessionB);
		const ledgerA = await readVoyageLedger(cwd, sessionA);
		const ledgerB = await readVoyageLedger(cwd, sessionB);

		expect(planA?.goals.map(goal => goal.id)).toEqual(["G001", "G002"]);
		expect(planA?.goals[0]?.status).toBe("blocked");
		expect(planB?.goals.map(goal => goal.id)).toEqual(["G001"]);
		expect(planB?.goals[0]?.status).toBe("pending");

		expect(ledgerA.filter(event => event.event === "goal_checkpointed")).toHaveLength(1);
		expect(ledgerA.some(event => event.event === "steering_accepted")).toBe(true);
		expect(ledgerA.some(event => event.event === "blocker_classified")).toBe(true);

		expect(ledgerB.some(event => event.event === "goal_checkpointed")).toBe(false);
		expect(ledgerB.some(event => event.event === "steering_accepted")).toBe(false);
		expect(ledgerB.some(event => event.event === "blocker_classified")).toBe(false);
	});

	it("honors explicit --session-id on skc voyage status even when SKC_SESSION_ID points elsewhere", async () => {
		const cwd = await makeTempDir();
		const sessionA = "session-alpha";
		const sessionB = "session-beta";

		await createVoyagePlan({
			cwd,
			brief: "Goal A1: Alpha work",
			skcGoalMode: "per-story",
			sessionId: sessionA,
		});
		await createVoyagePlan({
			cwd,
			brief: "Goal B1: Beta work",
			skcGoalMode: "per-story",
			sessionId: sessionB,
		});

		process.env.SKC_SESSION_ID = sessionB;

		const statusA = await runNativeVoyageCommand(["status", "--session-id", sessionA, "--json"], cwd);
		expect(statusA.status).toBe(0);
		const parsedA = JSON.parse(statusA.stdout ?? "{}") as { goals?: Array<{ title: string }> };
		expect(parsedA.goals?.[0]?.title).toContain("Alpha work");

		const statusEq = await runNativeVoyageCommand([`--session-id=${sessionA}`, "status", "--json"], cwd);
		expect(statusEq.status).toBe(0);
		const parsedEq = JSON.parse(statusEq.stdout ?? "{}") as { goals?: Array<{ title: string }> };
		expect(parsedEq.goals?.[0]?.title).toContain("Alpha work");

		const blankFlag = await runNativeVoyageCommand(["status", "--session-id", ""], cwd);
		expect(blankFlag.status).toBe(1);
		expect(blankFlag.stderr).toContain("--session-id");

		const missingValue = await runNativeVoyageCommand(["status", "--session-id", "--json"], cwd);
		expect(missingValue.status).toBe(1);
		expect(missingValue.stderr).toContain("--session-id");
	});
});
