import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isVoyagePauseBlocked } from "@sayknow-cli/coding-agent/skc-runtime/voyage-guard";
import {
	createVoyagePlan,
	recordVoyageBlockerClassification,
	recordVoyageCriticVerdict,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-runtime";

const TEST_SESSION_ID = "voyage-pause-guard-test-session";
const ORIGINAL_SKC_SESSION_ID = process.env.SKC_SESSION_ID;
const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".tmp-voyage-pause-guard-"));
	tempRoots.push(dir);
	return dir;
}

afterEach(async () => {
	if (ORIGINAL_SKC_SESSION_ID === undefined) delete process.env.SKC_SESSION_ID;
	else process.env.SKC_SESSION_ID = ORIGINAL_SKC_SESSION_ID;
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("voyage pause guard", () => {
	it("does not block pause when no durable voyage state exists", async () => {
		const cwd = await tempDir();
		delete process.env.SKC_SESSION_ID;
		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(false);
	});

	it("blocks pause when a voyage run is active and no blocker is classified", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("human_blocked");
	});

	it("allows pause after a human_blocked classification has a bound clean critic verdict", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production API credentials",
		});
		await recordVoyageCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "critic confirms human-only blocker",
			classificationEventId: classification.eventId,
		});
		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(false);
	});

	it("blocks pause when human_blocked has no critic verdict", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production API credentials",
		});
		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("fresh clean pause terminal critic OKAY verdict");
	});

	it("blocks pause when the bound critic verdict is REJECT", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		const classification = await recordVoyageBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production API credentials",
		});
		await recordVoyageCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "REJECT",
			evidence: "critic found unresolved risk",
			blockers: ["Resolve the risk"],
			classificationEventId: classification.eventId,
		});
		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
		expect(diagnostic.reason).toContain("fresh clean pause terminal critic OKAY verdict");
	});

	it("still blocks pause when the latest classification is resolvable", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		await recordVoyageBlockerClassification({
			cwd,
			classification: "resolvable",
			evidence: "Failing unit test the agent can fix",
		});
		const diagnostic = await isVoyagePauseBlocked(cwd);
		expect(diagnostic.blocked).toBe(true);
	});

	it("rejects an empty evidence classification", async () => {
		const cwd = await tempDir();
		process.env.SKC_SESSION_ID = TEST_SESSION_ID;
		await createVoyagePlan({ cwd, brief: "Implement the story" });
		await expect(
			recordVoyageBlockerClassification({ cwd, classification: "human_blocked", evidence: "   " }),
		).rejects.toThrow(/evidence is required/);
	});
});
