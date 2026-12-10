import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isVoyagePauseBlocked } from "@sayknow-cli/coding-agent/skc-runtime/voyage-guard";
import {
	CRITIC_GATE_HARD_STOP_EVENT,
	CRITIC_GATE_OVERRIDE_EVENT,
	computeCriticVerdictPlanGeneration,
	countNonOkayTerminalCriticVerdicts,
	findCleanPauseCriticVerdict,
	TERMINAL_CRITIC_CEILING,
	terminalCriticCeilingReached,
	terminalCriticGateOverridden,
	terminalCriticHardStopReached,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-receipt-freshness";
import {
	appendLedger,
	createVoyagePlan as createVoyagePlanForNewRun,
	readVoyageLedger,
	readVoyagePlan,
	recordVoyageBlockerClassification,
	recordVoyageCriticVerdict,
	runNativeVoyageCommand,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-runtime";

const TEST_SESSION_ID = "voyage-critic-pause-ceiling-test-session";
const ORIGINAL_SKC_SESSION_ID = process.env.SKC_SESSION_ID;
const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".tmp-voyage-critic-pause-ceiling-"));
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

async function createActiveRun(brief = "Ship the story"): Promise<string> {
	const cwd = await tempDir();
	process.env.SKC_SESSION_ID = TEST_SESSION_ID;
	await createVoyagePlan({ cwd, brief });
	return cwd;
}

afterEach(async () => {
	if (ORIGINAL_SKC_SESSION_ID === undefined) delete process.env.SKC_SESSION_ID;
	else process.env.SKC_SESSION_ID = ORIGINAL_SKC_SESSION_ID;
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("voyage critic pause ceiling", () => {
	it("allows pause after a human_blocked classification receives a bound clean OKAY verdict", async () => {
		const cwd = await createActiveRun();
		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must approve the production release",
		});
		await recordVoyageCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "Critic confirms this blocker requires human approval",
			classificationEventId: classification.eventId,
		});

		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(false);
	});

	it("uses the latest pause verdict for the current classification", async () => {
		const cwd = await createActiveRun();
		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must approve the production release",
		});
		const recordPauseVerdict = async (verdict: "OKAY" | "ITERATE" | "REJECT") =>
			recordVoyageCriticVerdict({
				cwd,
				terminus: "pause",
				verdict,
				evidence: `Critic ${verdict.toLowerCase()} verdict for the human-only blocker`,
				blockers: verdict === "OKAY" ? [] : ["Await a clean current pause verdict"],
				classificationEventId: classification.eventId,
			});

		await recordPauseVerdict("OKAY");
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(false);
		await recordPauseVerdict("REJECT");
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(true);
		await recordPauseVerdict("OKAY");
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(false);
		await recordPauseVerdict("ITERATE");
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(true);
		await recordPauseVerdict("OKAY");
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(false);
	});

	it("rejects a pause approval bound to an earlier classification and accepts the latest binding", async () => {
		const cwd = await createActiveRun();
		const earlier = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "Initial approval request needs a human",
		});
		const latest = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "A newer approval request needs a human",
		});
		await expect(
			recordVoyageCriticVerdict({
				cwd,
				terminus: "pause",
				verdict: "OKAY",
				evidence: "Critic approved only the earlier classification",
				classificationEventId: earlier.eventId,
			}),
		).rejects.toThrow(/name the latest human_blocked classification/);
		await recordVoyageCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "Critic approves the current human-only blocker",
			classificationEventId: latest.eventId,
		});

		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(false);
	});

	it("requires a clean bound pause verdict to occur after its classification", async () => {
		const cwd = await createActiveRun();
		const plan = (await readVoyagePlan(cwd))!;
		const classificationEventId = "classification-after-verdict";
		await appendLedger(cwd, {
			event: "critic_verdict",
			terminus: "pause",
			verdict: "OKAY",
			evidence: "A syntactically clean verdict recorded too early",
			blockers: [],
			planGeneration: computeCriticVerdictPlanGeneration(plan),
			classificationEventId,
		});
		await appendLedger(cwd, {
			event: "blocker_classified",
			eventId: classificationEventId,
			classification: "human_blocked",
			evidence: "A human must approve the production release",
		});
		const ledger = await readVoyageLedger(cwd);

		expect(findCleanPauseCriticVerdict(plan, ledger, classificationEventId)).toBeNull();
		expect(findCleanPauseCriticVerdict(plan, ledger, "absent-classification")).toBeNull();
	});

	it("validates pause verdict blockers and classification bindings", async () => {
		const cwd = await createActiveRun();
		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "A human must approve the production release",
		});
		await expect(
			recordVoyageCriticVerdict({
				cwd,
				terminus: "pause",
				verdict: "OKAY",
				evidence: "Critic approval",
				blockers: ["This must be empty"],
				classificationEventId: classification.eventId,
			}),
		).rejects.toThrow(/OKAY critic verdict must have empty blockers/);
		await expect(
			recordVoyageCriticVerdict({
				cwd,
				terminus: "pause",
				verdict: "OKAY",
				evidence: "Critic approval",
			}),
		).rejects.toThrow(/classification-event-id is required/);
	});

	it("records a hard stop on the fifth non-OKAY verdict and keeps pause blocked", async () => {
		const cwd = await createActiveRun();
		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must decide the unresolved production risk",
		});
		for (let attempt = 1; attempt <= TERMINAL_CRITIC_CEILING; attempt++) {
			await recordVoyageCriticVerdict({
				cwd,
				terminus: attempt % 2 === 0 ? "completion" : "pause",
				verdict: "REJECT",
				evidence: `Critic rejection ${attempt} identifies a remaining risk`,
				blockers: [`Resolve risk ${attempt}`],
				...(attempt % 2 === 0 ? {} : { classificationEventId: classification.eventId }),
			});
		}
		const ledger = await readVoyageLedger(cwd);
		expect(countNonOkayTerminalCriticVerdicts(ledger)).toBe(TERMINAL_CRITIC_CEILING);
		expect(terminalCriticCeilingReached(ledger)).toBe(true);
		expect(ledger.filter(event => event.event === CRITIC_GATE_HARD_STOP_EVENT).length).toBe(1);
		expect(terminalCriticHardStopReached(ledger)).toBe(true);
		await recordVoyageCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "Critic now approves the human-only pause",
			classificationEventId: classification.eventId,
		});
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(true);
	});

	it("rejects a preemptive override and lets a post-hard-stop override recover a valid human-blocked pause", async () => {
		const cwd = await createActiveRun();
		const preemptiveOverride = await runNativeVoyageCommand(
			["record-critic-gate-override", "--evidence", "Leader approval before any hard stop", "--json"],
			cwd,
		);
		expect(preemptiveOverride.status).not.toBe(0);
		expect(preemptiveOverride.stderr).toContain("requires a durably recorded terminal critic hard stop");
		let ledger = await readVoyageLedger(cwd);
		expect(ledger.some(event => event.event === CRITIC_GATE_OVERRIDE_EVENT)).toBe(false);

		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "A leader must approve the release exception",
		});
		for (let attempt = 1; attempt <= TERMINAL_CRITIC_CEILING; attempt++) {
			await recordVoyageCriticVerdict({
				cwd,
				terminus: "completion",
				verdict: "REJECT",
				evidence: `Completion review ${attempt} found an unresolved release risk`,
				blockers: [`Resolve release risk ${attempt}`],
			});
		}
		await recordVoyageCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "Critic confirms only the leader approval remains",
			classificationEventId: classification.eventId,
		});
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(true);

		const override = await runNativeVoyageCommand(
			["record-critic-gate-override", "--evidence", "Leader approved another terminal attempt", "--json"],
			cwd,
		);
		expect(override.status).toBe(0);
		expect(JSON.parse(override.stdout ?? "{}")).toMatchObject({
			ok: true,
			event: CRITIC_GATE_OVERRIDE_EVENT,
			event_id: expect.any(String),
		});
		ledger = await readVoyageLedger(cwd);
		expect(terminalCriticGateOverridden(ledger)).toBe(true);
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(false);
	});

	it("defaults omitted completion blockers, rejects wrong shapes, and binds pause verdicts", async () => {
		const cwd = await createActiveRun();
		const completion = await runNativeVoyageCommand(
			[
				"record-critic-verdict",
				"--terminus",
				"completion",
				"--verdict",
				"OKAY",
				"--evidence",
				"Critic confirms the completion evidence is current",
				"--json",
			],
			cwd,
		);
		expect(completion.status).toBe(0);
		expect(JSON.parse(completion.stdout ?? "{}")).toMatchObject({
			ok: true,
			event: "critic_verdict",
			terminus: "completion",
			verdict: "OKAY",
		});
		let ledger = await readVoyageLedger(cwd);
		expect(ledger).toContainEqual(
			expect.objectContaining({
				event: "critic_verdict",
				terminus: "completion",
				verdict: "OKAY",
				blockers: [],
			}),
		);

		const malformed = await runNativeVoyageCommand(
			[
				"record-critic-verdict",
				"--terminus",
				"completion",
				"--verdict",
				"OKAY",
				"--evidence",
				"Critic malformed blockers must not append a verdict",
				"--blockers-json",
				"{}",
				"--json",
			],
			cwd,
		);
		expect(malformed.status).not.toBe(0);
		expect(malformed.stderr).toBe("record-critic-verdict --blockers-json must be a JSON string array\n");
		ledger = await readVoyageLedger(cwd);
		expect(ledger.filter(event => event.event === "critic_verdict")).toHaveLength(1);

		const classification = await runNativeVoyageCommand(
			[
				"classify-blocker",
				"--classification",
				"human_blocked",
				"--evidence",
				"A human must approve the production release",
				"--json",
			],
			cwd,
		);
		expect(classification.status).toBe(0);
		const receipt = JSON.parse(classification.stdout ?? "{}") as { event_id?: unknown };
		expect(receipt.event_id).toEqual(expect.any(String));

		const verdict = await runNativeVoyageCommand(
			[
				"record-critic-verdict",
				"--terminus",
				"pause",
				"--verdict",
				"OKAY",
				"--evidence",
				"Critic confirms the blocker requires human action",
				"--classification-event-id",
				receipt.event_id as string,
				"--blockers-json",
				"[]",
				"--json",
			],
			cwd,
		);
		expect(verdict.status).toBe(0);
		expect(JSON.parse(verdict.stdout ?? "{}")).toMatchObject({ ok: true, event: "critic_verdict" });
		expect((await isVoyagePauseBlocked(cwd)).blocked).toBe(false);
	});
});
