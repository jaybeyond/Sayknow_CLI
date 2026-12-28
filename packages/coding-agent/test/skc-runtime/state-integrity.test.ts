import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	auditPath,
	modeStatePath,
	sessionStateDir,
	transactionJournalPath,
} from "@sayknow-cli/coding-agent/skc-runtime/session-layout";
import { runNativeStateCommand } from "../../src/skc-runtime/state-runtime";
import { writeJsonAtomic } from "../../src/skc-runtime/state-writer";
import { listActiveSkills, readVisibleSkillActiveState } from "../../src/skill-state/active-state";

const TEST_SESSION_ID = "test-session";

async function withTempCwd(fn: (cwd: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-state-integrity-"));
	const priorSessionId = process.env.SKC_SESSION_ID;
	process.env.SKC_SESSION_ID = TEST_SESSION_ID;
	try {
		await fn(dir);
	} finally {
		if (priorSessionId !== undefined) process.env.SKC_SESSION_ID = priorSessionId;
		else delete process.env.SKC_SESSION_ID;
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function readJson(filePath: string): Promise<Record<string, unknown>> {
	return JSON.parse(await fs.readFile(filePath, "utf-8")) as Record<string, unknown>;
}

async function readAuditEntries(cwd: string): Promise<Array<Record<string, unknown>>> {
	const raw = await fs.readFile(auditPath(cwd, TEST_SESSION_ID), "utf-8");
	return raw
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as Record<string, unknown>);
}

describe("skc state integrity", () => {
	it("blocks out-of-band edits on the next mode-state write unless forced", async () => {
		await withTempCwd(async cwd => {
			const first = await runNativeStateCommand(
				["write", "--mode", "blueprint", "--input", JSON.stringify({ current_phase: "planner" })],
				cwd,
			);
			expect(first.status).toBe(0);
			const statePath = modeStatePath(cwd, TEST_SESSION_ID, "blueprint");
			const stamped = await readJson(statePath);
			expect((stamped.receipt as Record<string, unknown>)?.content_sha256).toMatchObject({ algorithm: "sha256" });

			stamped.tampered = true;
			await fs.writeFile(statePath, `${JSON.stringify(stamped, null, 2)}\n`, "utf-8");

			const rejected = await runNativeStateCommand(
				["write", "--mode", "blueprint", "--input", JSON.stringify({ verdict: "continue" })],
				cwd,
			);
			expect(rejected.status).not.toBe(0);
			expect(rejected.stderr).toContain("out-of-band edit detected");
			expect((await readJson(statePath)).tampered).toBe(true);

			const forced = await runNativeStateCommand(
				["write", "--mode", "blueprint", "--force", "--input", JSON.stringify({ verdict: "continue" })],
				cwd,
			);
			expect(forced.status).toBe(0);
			expect(forced.stderr).toContain("out-of-band edit detected");
			const entries = await readAuditEntries(cwd);
			const mismatch = entries.find(entry => entry.verb === "out_of_band_detected" && entry.forced === true);
			expect(mismatch).toMatchObject({ skill: "blueprint", category: "state", owner: "skc-state-cli" });
			expect(typeof mismatch?.expected_sha256).toBe("string");
			expect(typeof mismatch?.actual_sha256).toBe("string");
		});
	});

	it("does not checksum generic non-envelope JSON written by the shared writer", async () => {
		await withTempCwd(async cwd => {
			await writeJsonAtomic(
				path.join(sessionStateDir(cwd, TEST_SESSION_ID), "octo", "tasks", "task-1.json"),
				{ id: "task-1", status: "open" },
				{ cwd },
			);
			const task = await readJson(path.join(sessionStateDir(cwd, TEST_SESSION_ID), "octo", "tasks", "task-1.json"));
			expect(task.receipt).toBeUndefined();
			expect(task.content_sha256).toBeUndefined();
		});
	});

	it("handoff writes and removes its per-mutation journal on success", async () => {
		await withTempCwd(async cwd => {
			await runNativeStateCommand(
				["write", "--mode", "sonar", "--input", JSON.stringify({ current_phase: "interviewing" })],
				cwd,
			);
			const result = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint"], cwd);
			expect(result.status).toBe(0);
			const entries = await fs
				.readdir(path.join(sessionStateDir(cwd, TEST_SESSION_ID), "transactions"))
				.catch(() => [] as string[]);
			expect(entries).toEqual([]);
		});
	});

	it("an injected mid-handoff failure leaves a same-mutation journal while unrelated writes still proceed", async () => {
		await withTempCwd(async cwd => {
			await runNativeStateCommand(
				["write", "--mode", "sonar", "--input", JSON.stringify({ current_phase: "interviewing" })],
				cwd,
			);
			process.env.SKC_STATE_HANDOFF_FAIL_AFTER_CALLER = "__never__";
			const originalNow = Date.prototype.toISOString;
			Date.prototype.toISOString = () => "2026-06-03T00:00:00.000Z";
			process.env.SKC_STATE_HANDOFF_FAIL_AFTER_CALLER = "sonar:handoff:blueprint:2026-06-03T00:00:00.000Z";
			try {
				const failed = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint"], cwd);
				expect(failed.status).toBe(1);
			} finally {
				Date.prototype.toISOString = originalNow;
				delete process.env.SKC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			}

			const journals = await fs.readdir(path.join(sessionStateDir(cwd, TEST_SESSION_ID), "transactions"));
			expect(journals).toHaveLength(1);
			const journal = await readJson(path.join(sessionStateDir(cwd, TEST_SESSION_ID), "transactions", journals[0]));
			expect(journal).toMatchObject({
				status: "pending",
				mutation_id: "sonar:handoff:blueprint:2026-06-03T00:00:00.000Z",
			});

			Date.prototype.toISOString = () => "2026-06-03T00:00:00.000Z";
			try {
				const recovered = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint"], cwd);
				expect(recovered.status).toBe(0);
			} finally {
				Date.prototype.toISOString = originalNow;
			}
			const remainingAfterRecovery = await fs.readdir(
				path.join(sessionStateDir(cwd, TEST_SESSION_ID), "transactions"),
			);
			expect(remainingAfterRecovery).toEqual([]);

			await fs.writeFile(
				transactionJournalPath(cwd, TEST_SESSION_ID, "orphan-unrelated"),
				`${JSON.stringify({ version: 1, mutation_id: "orphan", status: "pending", paths: ["/elsewhere"] })}\n`,
			);
			const write = await runNativeStateCommand(
				["write", "--mode", "voyage", "--input", JSON.stringify({ current_phase: "goal-planning" })],
				cwd,
			);
			expect(write.status).toBe(0);
			expect(await readJson(modeStatePath(cwd, TEST_SESSION_ID, "voyage"))).toMatchObject({
				skill: "voyage",
			});
		});
	});

	it.each([1, 2])("recovers a pending blueprint handoff with %i journal steps only once", async stepCount => {
		await withTempCwd(async cwd => {
			await runNativeStateCommand(
				["write", "--mode", "blueprint", "--input", JSON.stringify({ current_phase: "final", run_id: "run-1" })],
				cwd,
			);
			const handoff = ["handoff", "--mode", "blueprint", "--to", "voyage"];
			const originalNow = Date.prototype.toISOString;
			Date.prototype.toISOString = () => "2026-06-03T00:00:00.000Z";
			process.env.SKC_STATE_HANDOFF_FAIL_AFTER_CALLER = "blueprint:handoff:voyage:2026-06-03T00:00:00.000Z";
			try {
				expect((await runNativeStateCommand(handoff, cwd)).status).toBe(1);
			} finally {
				Date.prototype.toISOString = originalNow;
				delete process.env.SKC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			}
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "blueprint");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "voyage");
			const caller = await readJson(callerPath);
			const callee = await readJson(calleePath);
			const transactions = path.join(sessionStateDir(cwd, TEST_SESSION_ID), "transactions");
			if (stepCount === 1) {
				const [name] = await fs.readdir(transactions);
				const file = path.join(transactions, name);
				await Bun.write(file, JSON.stringify({ ...(await readJson(file)), steps: ["callee-mode-state"] }));
			}

			const otherTarget = await runNativeStateCommand(["handoff", "--mode", "blueprint", "--to", "octo"], cwd);
			expect(otherTarget.status).toBe(2);
			expect(await fs.readdir(transactions)).toHaveLength(1);

			const recovered = await runNativeStateCommand(handoff, cwd);
			expect(recovered.status).toBe(0);
			expect(await readJson(callerPath)).toEqual(caller);
			expect(await readJson(calleePath)).toEqual(callee);
			expect(await fs.readdir(transactions)).toEqual([]);
			const active = await readVisibleSkillActiveState(cwd, TEST_SESSION_ID);
			expect(listActiveSkills(active).map(entry => entry.skill)).toEqual(["voyage"]);

			const replay = await runNativeStateCommand(handoff, cwd);
			expect(replay.status).toBe(2);
			expect(replay.stderr).toContain("already handed off");
		});
	});
});
