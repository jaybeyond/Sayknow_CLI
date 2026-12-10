import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { assertVoyagePauseAllowed, isVoyagePauseBlocked } from "@sayknow-cli/coding-agent/skc-runtime/voyage-guard";
import {
	createVoyagePlan as createVoyagePlanForNewRun,
	recordVoyageBlockerClassification,
	recordVoyageCriticVerdict,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-runtime";

const TEST_SESSION_ID = "voyage-pause-guard-redteam-session";
const ORIGINAL_SKC_SESSION_ID = process.env.SKC_SESSION_ID;
const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".tmp-voyage-pause-guard-redteam-"));
	await git(dir, ["init", "--initial-branch=main"]);
	await fs.writeFile(path.join(dir, "fixture-001.txt"), "fixture\n");
	await git(dir, ["add", "."]);
	await git(dir, ["-c", "user.name=Voyage Test", "-c", "user.email=voyage@example.test", "commit", "-m", "fixture"]);
	tempRoots.push(dir);
	return dir;
}
async function git(cwd: string, args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, status] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (status !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
	return stdout.trim();
}

async function createVoyagePlan(input: Parameters<typeof createVoyagePlanForNewRun>[0]) {
	const oid = await git(input.cwd, ["rev-parse", "HEAD"]);
	const objectFormat = await git(input.cwd, ["rev-parse", "--show-object-format"]);
	return await createVoyagePlanForNewRun({
		...input,
		verificationScopeJson: JSON.stringify({
			schemaVersion: 1,
			objectFormat,
			integrationBase: { ref: "main", oid },
			entries: [
				{ role: "goal_owned", goalId: "G001", paths: ["fixture-001.txt"], surfaces: ["runtime"] },
			],
		}),
	});
}

async function createActiveRun(): Promise<string> {
	const cwd = await tempDir();
	process.env.SKC_SESSION_ID = TEST_SESSION_ID;
	// Disable the pre-gate try-harder nudge so these tests isolate the underlying
	// human_blocked pause gate (the nudge layer has its own dedicated coverage in
	// voyage-nudge-guard.test.ts).
	await fs.mkdir(path.join(cwd, ".skc"), { recursive: true });
	await fs.writeFile(path.join(cwd, ".skc", "settings.json"), JSON.stringify({ "skc.voyage.nudgeBudget": 0 }));
	await createVoyagePlan({ cwd, brief: "Implement the story" });
	return cwd;
}

function voyagePath(cwd: string, file: "goals.json" | "ledger.jsonl"): string {
	return path.join(cwd, ".skc", `_session-${TEST_SESSION_ID}`, "voyage", file);
}

afterEach(async () => {
	if (ORIGINAL_SKC_SESSION_ID === undefined) delete process.env.SKC_SESSION_ID;
	else process.env.SKC_SESSION_ID = ORIGINAL_SKC_SESSION_ID;
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("voyage pause guard red-team coverage", () => {
	it("treats a human_blocked classification as stale after a later classification", async () => {
		const cwd = await createActiveRun();
		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production credentials",
		});
		await recordVoyageCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "critic confirms the blocker requires human action",
			classificationEventId: classification.eventId,
		});
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(false);

		await recordVoyageBlockerClassification({
			cwd,
			classification: "resolvable",
			evidence: "Agent can add a missing focused regression test",
		});

		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("latest blocker_classified event");
	});

	it("assertVoyagePauseAllowed throws while blocked and resolves with a bound human_blocked classification", async () => {
		const cwd = await createActiveRun();
		await expect(assertVoyagePauseAllowed(cwd)).rejects.toThrow(/Pausing requires/);

		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must perform manual production approval",
		});
		await recordVoyageCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "critic confirms the blocker requires human action",
			classificationEventId: classification.eventId,
		});

		await expect(assertVoyagePauseAllowed(cwd)).resolves.toBeUndefined();
	});

	it("rejects an invalid blocker classification value", async () => {
		const cwd = await createActiveRun();
		await expect(
			recordVoyageBlockerClassification({
				cwd,
				classification: "waiting_on_human" as "human_blocked",
				evidence: "User must provide a required secret",
			}),
		).rejects.toThrow(/classification must be/);
	});

	it("fails closed when goals.json is missing even if the latest ledger row is human_blocked", async () => {
		const cwd = await createActiveRun();
		await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production credentials",
		});
		await fs.rm(voyagePath(cwd, "goals.json"));

		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("Unable to verify current durable Voyage state");
		expect(diagnostic.reason).toContain("goals.json is missing");
	});

	it("fails closed when goals.json is corrupt even if the latest ledger row is human_blocked", async () => {
		const cwd = await createActiveRun();
		await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production credentials",
		});
		await Bun.write(voyagePath(cwd, "goals.json"), "{not-json");

		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("Unable to verify current durable Voyage state");
	});

	it("fails closed when the ledger is corrupt instead of trusting stale classifications", async () => {
		const cwd = await createActiveRun();
		await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production credentials",
		});
		await fs.appendFile(voyagePath(cwd, "ledger.jsonl"), "{not-json\n");

		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("Unable to verify current durable Voyage state");
	});
	it("does not throw when no active voyage run exists", async () => {
		const cwd = await tempDir();
		delete process.env.SKC_SESSION_ID;
		await expect(assertVoyagePauseAllowed(cwd)).resolves.toBeUndefined();
	});
});
