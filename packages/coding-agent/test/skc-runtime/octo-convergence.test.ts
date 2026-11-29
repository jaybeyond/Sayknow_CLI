import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { monitorSkcOcto, persistSkcOctoModeStateSummary, startSkcOcto } from "../../src/skc-runtime/octo-runtime";
import { runNativeStateCommand } from "../../src/skc-runtime/state-runtime";

const TEST_SESSION_ID = "test-session";
let cleanupRoot: string | undefined;
let previousSkcSessionId: string | undefined;

beforeAll(() => {
	previousSkcSessionId = process.env.SKC_SESSION_ID;
	process.env.SKC_SESSION_ID = TEST_SESSION_ID;
});

afterAll(() => {
	if (previousSkcSessionId === undefined) {
		delete process.env.SKC_SESSION_ID;
	} else {
		process.env.SKC_SESSION_ID = previousSkcSessionId;
	}
});

afterEach(async () => {
	if (!cleanupRoot) return;
	await fs.rm(cleanupRoot, { recursive: true, force: true });
	cleanupRoot = undefined;
});

describe("native skc octo mode-state convergence", () => {
	it("keeps skc state octo read aligned with dry-run octo start and status snapshots", async () => {
		cleanupRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skc-octo-convergence-"));
		const started = await startSkcOcto({
			workerCount: 1,
			agentType: "executor",
			task: "Converge octo state",
			octoName: "converge-octo",
			cwd: cleanupRoot,
			dryRun: true,
			env: { PATH: "", SKC_SESSION_ID: TEST_SESSION_ID },
		});
		await persistSkcOctoModeStateSummary(started, cleanupRoot);

		const startRead = await runNativeStateCommand(
			["read", "--mode", "octo", "--session-id", TEST_SESSION_ID, "--json"],
			cleanupRoot,
		);
		expect(startRead.status).toBe(0);
		const startState = JSON.parse(startRead.stdout ?? "{}");
		expect(startState.state.current_phase).toBe(started.phase);
		expect(startState.state.octo_name).toBe(started.octo_name);
		expect(startState.state.task_counts).toEqual(started.task_counts);

		const status = await monitorSkcOcto(started.octo_name, cleanupRoot, {
			PATH: "",
			SKC_SESSION_ID: TEST_SESSION_ID,
		});
		await persistSkcOctoModeStateSummary(status, cleanupRoot);

		const statusRead = await runNativeStateCommand(
			["read", "--mode", "octo", "--session-id", TEST_SESSION_ID, "--json"],
			cleanupRoot,
		);
		expect(statusRead.status).toBe(0);
		const statusState = JSON.parse(statusRead.stdout ?? "{}");
		expect(statusState.state.current_phase).toBe(status.phase);
		expect(statusState.state.octo_name).toBe(status.octo_name);
		expect(statusState.state.task_counts).toEqual(status.task_counts);
		expect(statusState.state.active).toBe(true);
		expect(statusState.state.receipt.owner).toBe("skc-runtime");
	});
});
