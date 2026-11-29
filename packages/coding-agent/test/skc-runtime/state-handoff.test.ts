import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	activeSnapshotPath,
	modeStatePath,
	sessionStateDir,
} from "@sayknow-cli/coding-agent/skc-runtime/session-layout";
import { createSonarIntentManifest, reviewSonarIntent } from "@sayknow-cli/coding-agent/skc-runtime/sonar-state";
import { runNativeStateCommand } from "../../src/skc-runtime/state-runtime";
import { WORKFLOW_STATE_VERSION } from "../../src/skill-state/workflow-state-contract";

const TEST_SESSION_ID = "test-session";

function restoreSessionId(sessionId: string | undefined): void {
	if (sessionId === undefined) delete process.env.SKC_SESSION_ID;
	else process.env.SKC_SESSION_ID = sessionId;
}

function restoreEnvironmentValue(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

function parseRequiredJson(text: string | undefined, source: string): Record<string, unknown> {
	if (typeof text !== "string" || text.trim().length === 0) {
		throw new Error(`${source} must contain non-empty JSON output`);
	}
	const parsed: unknown = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${source} must contain a JSON object`);
	}
	return parsed as Record<string, unknown>;
}

async function withTempCwd(fn: (cwd: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-state-handoff-"));
	// Most tests use an isolated session id so the runtime's env-default lookup
	// cannot select a host-shell session. Tests targeting that lookup set and
	// restore their own session id exactly.
	const priorSessionId = process.env.SKC_SESSION_ID;
	process.env.SKC_SESSION_ID = TEST_SESSION_ID;
	try {
		await fn(dir);
	} finally {
		restoreSessionId(priorSessionId);
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, JSON.stringify(value, null, 2));
}

async function readJson(filePath: string): Promise<Record<string, unknown> | null> {
	try {
		const raw = await fs.readFile(filePath, "utf-8");
		return parseRequiredJson(raw, `JSON file ${filePath}`);
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		if (e.code === "ENOENT") return null;
		throw err;
	}
}

describe("skc state handoff", () => {
	it("transitions caller -> callee atomically across mode-state and active-state", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			await writeJson(callerPath, {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
				updated_at: "2026-01-01T00:00:00.000Z",
			});

			const result = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);
			expect(result.status).toBe(0);
			const payload = parseRequiredJson(result.stdout, "handoff stdout");
			expect(payload.from).toBe("sonar");
			expect(payload.to).toBe("blueprint");
			expect(typeof payload.handoff_at).toBe("string");
			expect(payload.ok).toBe(true);
			expect(payload.state).toBeUndefined();
			const handoffAt = payload.handoff_at as string;

			const caller = await readJson(callerPath);
			expect(caller?.active).toBe(false);
			expect(caller?.current_phase).toBe("handoff");
			expect(caller?.handoff_to).toBe("blueprint");
			expect(caller?.handoff_at).toBe(handoffAt);
			expect(caller?.version).toBe(WORKFLOW_STATE_VERSION);

			const callee = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "blueprint"));
			expect(callee?.active).toBe(true);
			expect(callee?.handoff_from).toBe("sonar");
			expect(callee?.handoff_at).toBe(handoffAt);
			expect(callee?.version).toBe(WORKFLOW_STATE_VERSION);

			const activeState = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const activeSkills = (activeState?.active_skills as Array<Record<string, unknown>>) ?? [];
			// Handoff demotes the caller to active:false with handoff_to lineage so
			// downstream readers can audit the transition; HUD readers filter on
			// active!==false so the demoted entry stays out of the visible bar.
			const blueprint = activeSkills.find(e => e.skill === "blueprint");
			const di = activeSkills.find(e => e.skill === "sonar");
			expect(blueprint?.active).toBe(true);
			expect(blueprint?.handoff_from).toBe("sonar");
			expect(typeof blueprint?.handoff_at).toBe("string");
			expect(di?.active).toBe(false);
			expect(di?.handoff_to).toBe("blueprint");
			expect(di?.handoff_at).toBe(handoffAt);
		});
	});

	it("bounds referenced legacy specs before a sonar handoff mutates workflow state", async () => {
		const writeLegacyCaller = async (cwd: string, spec: string) => {
			const specPath = path.join(cwd, "legacy-spec.md");
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			await fs.writeFile(specPath, spec, "utf-8");
			await writeJson(callerPath, {
				skill: "sonar",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "handoff",
				spec_path: specPath,
				state: { rounds: [] },
			});
			return callerPath;
		};

		await withTempCwd(async cwd => {
			await writeLegacyCaller(cwd, "😀".repeat(100_000));
			const exact = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);
			expect(exact.status).toBe(0);
		});

		await withTempCwd(async cwd => {
			const callerPath = await writeLegacyCaller(cwd, "😀".repeat(100_001));
			const before = await fs.readFile(callerPath, "utf-8");
			const rejected = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
				cwd,
			);
			expect(rejected.status).toBe(1);
			expect(rejected.stderr).toContain("persisted Sonar spec exceeds max length 100000");
			expect(await fs.readFile(callerPath, "utf-8")).toBe(before);
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "blueprint"))).rejects.toThrow();
			await expect(fs.access(activeSnapshotPath(cwd, TEST_SESSION_ID))).rejects.toThrow();
			await expect(fs.access(path.join(sessionStateDir(cwd, TEST_SESSION_ID), "transactions"))).rejects.toThrow();
		});
	});

	it("serializes a handoff with a concurrent state write to the callee mode-state", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "blueprint");
			await writeJson(callerPath, {
				skill: "sonar",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "interviewing",
				updated_at: "2026-01-01T00:00:00.000Z",
			});
			await writeJson(calleePath, {
				skill: "blueprint",
				version: WORKFLOW_STATE_VERSION,
				active: false,
				current_phase: "planner",
				updated_at: "2026-01-01T00:00:00.000Z",
			});

			const [handoff, write] = await Promise.all([
				runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd),
				runNativeStateCommand(
					["write", "--mode", "blueprint", "--input", '{"current_phase":"planner","concurrent":true}', "--json"],
					cwd,
				),
			]);

			expect(handoff.status).toBe(0);
			expect(write.status).toBe(0);
			const callee = await readJson(calleePath);
			expect(callee?.state_revision).toBe(2);
			expect(callee?.skill).toBe("blueprint");
			expect(callee?.version).toBe(WORKFLOW_STATE_VERSION);
		});
	});

	it("normalizes legacy caller and callee envelopes to v2 during handoff", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "blueprint");
			await writeJson(callerPath, {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			await writeJson(calleePath, {
				skill: "blueprint",
				active: false,
				current_phase: "planner",
			});

			const result = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);

			expect(result.status).toBe(0);
			const caller = await readJson(callerPath);
			const callee = await readJson(calleePath);
			expect(caller?.version).toBe(2);
			expect(callee?.version).toBe(2);
		});
	});

	it("bootstraps an absent callee mode-state during handoff", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "blueprint");
			await writeJson(callerPath, {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});

			const result = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);

			expect(result.status).toBe(0);
			const callee = await readJson(calleePath);
			expect(callee?.active).toBe(true);
			expect(callee?.current_phase).toBe("planner");
			expect(callee?.handoff_from).toBe("sonar");
		});
	});

	it("fails closed on missing or stale locked intent at shared handoff", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			await writeJson(callerPath, {
				skill: "sonar",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "handoff",
				state: { intent_contract_required: true, rounds: [] },
			});
			const missing = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
				cwd,
			);
			expect(missing.status).toBe(2);
			expect(missing.stderr).toContain("requires a locked Round 0 intent contract");
			const runtimeMissing = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "made-up-skill", "--json"],
				cwd,
			);
			expect(runtimeMissing.status).toBe(2);
			expect(runtimeMissing.stderr).toContain("requires a locked Round 0 intent contract");
			const unchanged = await readJson(callerPath);
			expect(unchanged?.active).toBe(true);
		});

		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			const answerHash = "a".repeat(64);
			const items = [{ id: "artifact:report", category: "artifact" as const, statement: "Produce report" }];
			const contract = createSonarIntentManifest(items, { round: 0, answer_hash: answerHash });
			const review = reviewSonarIntent(contract, items, {
				status: "not_required",
				supporting_substitutions: [],
			});
			const specPath = path.join(cwd, "intent-spec.md");
			const content = "# Intent\nartifact:report\n";
			await fs.writeFile(specPath, content, "utf-8");
			await writeJson(callerPath, {
				skill: "sonar",
				version: WORKFLOW_STATE_VERSION,
				active: true,
				current_phase: "handoff",
				spec_path: specPath,
				spec_sha256: createHash("sha256").update(content).digest("hex"),
				state: {
					intent_contract_required: true,
					intent_contract: contract,
					intent_review: review,
					rounds: [{ round: 0, answer_hash: answerHash }],
				},
			});
			await fs.writeFile(specPath, `${content}tampered\n`, "utf-8");
			const stale = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);
			expect(stale.status).toBe(2);
			expect(stale.stderr).toContain("spec hash mismatch");
		});
	});

	it("rejects corrupt callee mode-state without --force and overwrites with --force", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "blueprint");
			await writeJson(callerPath, {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			await fs.mkdir(path.dirname(calleePath), { recursive: true });
			await fs.writeFile(calleePath, "{broken json", "utf-8");

			const rejected = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
				cwd,
			);
			expect(rejected.status).toBe(2);
			expect(rejected.stderr).toContain("existing state for blueprint is corrupt or tampered");
			expect(await fs.readFile(calleePath, "utf-8")).toBe("{broken json");

			const forced = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "blueprint", "--json", "--force"],
				cwd,
			);
			expect(forced.status).toBe(0);
			const callee = await readJson(calleePath);
			expect(callee?.active).toBe(true);
			expect(callee?.handoff_from).toBe("sonar");
		});
	});

	it("rejects corrupt caller mode-state without --force and proceeds with --force", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			await fs.mkdir(path.dirname(callerPath), { recursive: true });
			await fs.writeFile(callerPath, "{broken json", "utf-8");

			const rejected = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
				cwd,
			);
			expect(rejected.status).toBe(2);
			expect(rejected.stderr).toContain("existing state for sonar is corrupt or tampered");
			expect(await fs.readFile(callerPath, "utf-8")).toBe("{broken json");

			const forced = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "blueprint", "--json", "--force"],
				cwd,
			);
			expect(forced.status).toBe(0);
			const caller = await readJson(callerPath);
			expect(caller?.active).toBe(false);
			const callee = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "blueprint"));
			expect(callee?.handoff_from).toBe("sonar");
		});
	});

	it("writes callee mode-state before caller mode-state using the caller-write failpoint", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			const calleePath = modeStatePath(cwd, TEST_SESSION_ID, "blueprint");
			const handoffAt = "2026-06-03T00:00:00.000Z";
			const mutationId = `sonar:handoff:blueprint:${handoffAt}`;
			await writeJson(callerPath, {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});

			const priorFailpoint = process.env.SKC_STATE_HANDOFF_FAIL_AFTER_CALLER;
			const originalToISOString = Date.prototype.toISOString;
			Date.prototype.toISOString = () => handoffAt;
			process.env.SKC_STATE_HANDOFF_FAIL_AFTER_CALLER = mutationId;
			try {
				const result = await runNativeStateCommand(
					["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
					cwd,
				);
				expect(result.status).toBe(1);
				expect(result.stderr).toContain(`injected handoff failure after caller write for ${mutationId}`);
			} finally {
				Date.prototype.toISOString = originalToISOString;
				restoreEnvironmentValue("SKC_STATE_HANDOFF_FAIL_AFTER_CALLER", priorFailpoint);
			}

			// The failpoint executes only after the caller write. Its observable state
			// proves the callee was persisted first without relying on filesystem mtimes.
			const callee = await readJson(calleePath);
			const caller = await readJson(callerPath);
			expect(callee?.active).toBe(true);
			expect(callee?.handoff_from).toBe("sonar");
			expect(caller?.active).toBe(false);
			expect(caller?.handoff_to).toBe("blueprint");
			expect(await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID))).toBeNull();
		});
	});

	it("rejects missing --to", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "sonar"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			const result = await runNativeStateCommand(["handoff", "--mode", "sonar", "--json"], cwd);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("--to");
		});
	});

	it("demotes canonical caller without creating runtime mode-state when callee is a runtime skill", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "sonar"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "made-up-skill", "--json"],
				cwd,
			);
			expect(result.status).toBe(0);
			const payload = parseRequiredJson(result.stdout, "runtime-callee handoff stdout");
			expect(payload.from).toBe("sonar");
			expect(payload.to).toBe("made-up-skill");

			const caller = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "sonar"));
			expect(caller?.active).toBe(false);
			expect(caller?.current_phase).toBe("handoff");
			expect(caller?.handoff_to).toBe("made-up-skill");
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "made-up-skill"))).rejects.toThrow();

			const activeState = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const activeSkills = (activeState?.active_skills as Array<Record<string, unknown>>) ?? [];
			expect(activeSkills.find(e => e.skill === "made-up-skill")).toBeUndefined();
			const callerEntry = activeSkills.find(e => e.skill === "sonar");
			expect(callerEntry?.active).not.toBe(true);
			if (callerEntry) expect(callerEntry.handoff_to).toBe("made-up-skill");
		});
	});

	it("rejects unsafe runtime callee path components", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "sonar"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "../made-up-skill", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("invalid path component for --to");
		});
	});

	it("rejects --to equal to caller", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "blueprint"), {
				skill: "blueprint",
				version: 1,
				active: true,
				current_phase: "planning",
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "blueprint", "--to", "blueprint", "--json"],
				cwd,
			);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("must differ from caller");
		});
	});

	it("rejects handoff when caller mode-state file does not exist", async () => {
		await withTempCwd(async cwd => {
			const result = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);
			expect(result.status).toBe(2);
			expect(result.stderr).toContain("caller is not active");
		});
	});

	it("completes promptly when the handoff cwd equals process.cwd() (no self-locked active-state)", async () => {
		await withTempCwd(async cwd => {
			// Regression: handleHandoff must not hold the `skill-active-state.json`
			// lock across the inner rebuild, which re-locks the same file. That
			// self-contention only manifests when the handoff cwd is also the
			// process cwd (the real CLI case) — otherwise the outer lock resolves
			// against process.cwd() and lands on a different, unused path.
			const priorCwd = process.cwd();
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "sonar"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			process.chdir(cwd);
			try {
				const started = Date.now();
				const result = await runNativeStateCommand(
					["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
					cwd,
				);
				const elapsed = Date.now() - started;
				expect(result.status).toBe(0);
				// A self-locked rebuild would exhaust 50 retries (~5s) before failing.
				expect(elapsed).toBeLessThan(3000);
				const callee = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "blueprint"));
				expect(callee?.active).toBe(true);
				expect(callee?.handoff_from).toBe("sonar");
			} finally {
				process.chdir(priorCwd);
			}
		});
	});

	it("supports backward chain voyage -> blueprint", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "voyage"), {
				skill: "voyage",
				version: 1,
				active: true,
				current_phase: "goal-planning",
			});
			const result = await runNativeStateCommand(
				["handoff", "--mode", "voyage", "--to", "blueprint", "--json"],
				cwd,
			);
			expect(result.status).toBe(0);
			const voyage = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "voyage"));
			expect(voyage?.active).toBe(false);
			expect(voyage?.current_phase).toBe("handoff");
			expect(voyage?.handoff_to).toBe("blueprint");
			const blueprint = await readJson(modeStatePath(cwd, TEST_SESSION_ID, "blueprint"));
			expect(blueprint?.active).toBe(true);
			expect(blueprint?.handoff_from).toBe("voyage");
		});
	});
	it("handoffs session-scoped state when --session-id is forwarded", async () => {
		await withTempCwd(async cwd => {
			const sessionId = "session-G007";
			await writeJson(modeStatePath(cwd, sessionId, "sonar"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
				session_id: sessionId,
			});

			const result = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "blueprint", "--session-id", sessionId, "--json"],
				cwd,
			);
			expect(result.status).toBe(0);

			// Session-scoped caller mode-state demoted; root mode-state untouched.
			const caller = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, sessionId, "sonar"), "utf-8"),
				"session caller mode state",
			);
			expect(caller.active).toBe(false);
			expect(caller.current_phase).toBe("handoff");

			const callee = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, sessionId, "blueprint"), "utf-8"),
				"session callee mode state",
			);
			expect(callee.active).toBe(true);
			expect(callee.handoff_from).toBe("sonar");

			// Root state files were NOT mutated for this session-scoped handoff.
			await expect(fs.access(modeStatePath(cwd, TEST_SESSION_ID, "sonar"))).rejects.toThrow();

			// Session-scoped active-state has callee active and carries lineage.
			const sessionActive = parseRequiredJson(
				await fs.readFile(activeSnapshotPath(cwd, sessionId), "utf-8"),
				"session active state",
			) as { active_skills?: Array<Record<string, unknown>> };
			const blueprintEntry = sessionActive.active_skills?.find(e => e.skill === "blueprint");
			expect(blueprintEntry?.handoff_from).toBe("sonar");
			expect(typeof blueprintEntry?.handoff_at).toBe("string");
		});
	});
	it("propagates strict sync failure when active-state write fails after mode-state writes succeed", async () => {
		await withTempCwd(async cwd => {
			const callerPath = modeStatePath(cwd, TEST_SESSION_ID, "sonar");
			await writeJson(callerPath, {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			// Pre-create the root active-state path AS A DIRECTORY so writing it
			// fails *after* both mode-state writes have already succeeded. This
			// exercises the strict active-state path, not the pre-sync mode-state
			// path, and proves the CLI returns non-zero status when the atomic
			// transaction cannot complete.
			await fs.mkdir(activeSnapshotPath(cwd, TEST_SESSION_ID), { recursive: true });

			const result = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/director(?:y|ies)|EISDIR/i);
			// Mode-state writes precede strict active-state synchronization. Removing
			// the transient obstruction and retrying the same documented handoff command
			// must rebuild the active lineage without overwriting either mode-state.
			const caller = parseRequiredJson(await fs.readFile(callerPath, "utf-8"), "caller mode state");
			expect(caller.current_phase).toBe("handoff");
			expect(caller.active).toBe(false);
			const callee = parseRequiredJson(
				await fs.readFile(modeStatePath(cwd, TEST_SESSION_ID, "blueprint"), "utf-8"),
				"callee mode state",
			);
			expect(callee.active).toBe(true);
			expect(callee.handoff_from).toBe("sonar");

			await fs.rm(activeSnapshotPath(cwd, TEST_SESSION_ID), { recursive: true, force: true });
			const retried = await runNativeStateCommand(
				["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
				cwd,
			);
			expect(retried.status).toBe(0);
			const recoveredActive = await readJson(activeSnapshotPath(cwd, TEST_SESSION_ID));
			const recoveredSkills = (recoveredActive?.active_skills as Array<Record<string, unknown>>) ?? [];
			expect(recoveredSkills.find(entry => entry.skill === "sonar")?.handoff_to).toBe("blueprint");
			expect(recoveredSkills.find(entry => entry.skill === "blueprint")?.handoff_from).toBe("sonar");
		});
	});

	it("treats corrupt active-state JSON as a strict failure", async () => {
		await withTempCwd(async cwd => {
			await writeJson(modeStatePath(cwd, TEST_SESSION_ID, "sonar"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
			});
			await fs.mkdir(sessionStateDir(cwd, TEST_SESSION_ID), { recursive: true });
			await fs.writeFile(activeSnapshotPath(cwd, TEST_SESSION_ID), "{ not valid json");

			const result = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/json|parse|unexpected/i);
			expect(await fs.readFile(activeSnapshotPath(cwd, TEST_SESSION_ID), "utf-8")).toBe("{ not valid json");
		});
	});

	it("preserves D->R->U lineage while stripping owner_generation from successor and active-state records", async () => {
		await withTempCwd(async cwd => {
			const stateDir = sessionStateDir(cwd, TEST_SESSION_ID);
			await writeJson(path.join(stateDir, "sonar-state.json"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
				owner_generation: "sonar-generation",
			});

			// Step 1: D -> R.
			const step1 = await runNativeStateCommand(["handoff", "--mode", "sonar", "--to", "blueprint", "--json"], cwd);
			expect(step1.status).toBe(0);

			// Bridge state for step 2: blueprint must look ready-to-hand-off.
			await fs.writeFile(
				path.join(stateDir, "blueprint-state.json"),
				JSON.stringify(
					{
						...(parseRequiredJson(
							await fs.readFile(path.join(stateDir, "blueprint-state.json"), "utf-8"),
							"blueprint bridge mode state",
						) as Record<string, unknown>),
						current_phase: "handoff",
					},
					null,
					2,
				),
			);

			// Step 2: R -> U.
			const step2 = await runNativeStateCommand(
				["handoff", "--mode", "blueprint", "--to", "voyage", "--json", "--force"],
				cwd,
			);
			expect(step2.status).toBe(0);

			// Assert all three lineage records are present in active_skills.
			const activeState = (await readJson(path.join(stateDir, "skill-active-state.json"))) as {
				active_skills?: Array<Record<string, unknown>>;
			};
			const skills = activeState?.active_skills ?? [];
			const di = skills.find(e => e.skill === "sonar");
			const rp = skills.find(e => e.skill === "blueprint");
			const ug = skills.find(e => e.skill === "voyage");
			expect(di?.active).toBe(false);
			expect(di?.handoff_to).toBe("blueprint");
			expect(rp?.active).toBe(false);
			expect(rp?.handoff_to).toBe("voyage");
			expect(rp?.handoff_from).toBe("sonar");
			expect(ug?.active).toBe(true);
			expect(ug?.handoff_from).toBe("blueprint");
			for (const entry of [di, rp, ug]) expect(entry?.owner_generation).toBeUndefined();
			const demotedSonar = await readJson(path.join(stateDir, "sonar-state.json"));
			const successorBlueprint = await readJson(path.join(stateDir, "blueprint-state.json"));
			const finalVoyage = await readJson(path.join(stateDir, "voyage-state.json"));
			expect(demotedSonar?.owner_generation).toBe("sonar-generation");
			expect(successorBlueprint?.owner_generation).toBeUndefined();
			expect(finalVoyage?.owner_generation).toBeUndefined();
			expect(finalVoyage?.handoff_from).toBe("blueprint");
		});
	});
	it("defaults session-id from SKC_SESSION_ID env var when no --session-id flag is passed", async () => {
		await withTempCwd(async cwd => {
			const sessionId = "session-env-default";
			await writeJson(modeStatePath(cwd, sessionId, "sonar"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
				session_id: sessionId,
			});

			const prior = process.env.SKC_SESSION_ID;
			process.env.SKC_SESSION_ID = sessionId;
			try {
				// No --session-id flag; runtime must pick the env var.
				const result = await runNativeStateCommand(
					["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
					cwd,
				);
				expect(result.status).toBe(0);
				// Session-scoped mode-state demoted (proves env default was applied).
				const caller = parseRequiredJson(
					await fs.readFile(modeStatePath(cwd, sessionId, "sonar"), "utf-8"),
					"env-default caller mode state",
				);
				expect(caller.active).toBe(false);
				expect(caller.current_phase).toBe("handoff");
			} finally {
				restoreSessionId(prior);
			}
		});
	});

	it("supports the documented agent flow: write current_phase=handoff via env-defaulted session, then handoff CLI from skill tool", async () => {
		await withTempCwd(async cwd => {
			const sessionId = "session-docs-flow";
			// Bootstrap: an active sonar session-scoped state exists.
			await writeJson(modeStatePath(cwd, sessionId, "sonar"), {
				skill: "sonar",
				version: 1,
				active: true,
				current_phase: "interviewing",
				session_id: sessionId,
			});

			const prior = process.env.SKC_SESSION_ID;
			process.env.SKC_SESSION_ID = sessionId;
			try {
				// Step 1 (agent shell): documented prep write — no --session-id flag, env picks it up.
				const writeResult = await runNativeStateCommand(
					["write", "--mode", "sonar", "--input", JSON.stringify({ current_phase: "handoff" }), "--json"],
					cwd,
				);
				expect(writeResult.status).toBe(0);
				const di1 = parseRequiredJson(
					await fs.readFile(modeStatePath(cwd, sessionId, "sonar"), "utf-8"),
					"documented-flow preparation state",
				);
				expect(di1.current_phase).toBe("handoff");
				expect(di1.active).toBe(true); // write does NOT demote; only handoff verb does

				// Step 2 (skill tool path): handoff verb without --session-id; env defaults it.
				const handoffResult = await runNativeStateCommand(
					["handoff", "--mode", "sonar", "--to", "blueprint", "--json"],
					cwd,
				);
				expect(handoffResult.status).toBe(0);
				const di2 = parseRequiredJson(
					await fs.readFile(modeStatePath(cwd, sessionId, "sonar"), "utf-8"),
					"documented-flow caller mode state",
				);
				expect(di2.active).toBe(false);
				expect(di2.handoff_to).toBe("blueprint");
				const rp = parseRequiredJson(
					await fs.readFile(modeStatePath(cwd, sessionId, "blueprint"), "utf-8"),
					"documented-flow callee mode state",
				);
				expect(rp.active).toBe(true);
				expect(rp.handoff_from).toBe("sonar");
			} finally {
				restoreSessionId(prior);
			}
		});
	});
});
