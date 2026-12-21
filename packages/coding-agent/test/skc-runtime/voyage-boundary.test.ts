import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	assertCommittedScopeCoverage,
	assertVerificationScopeGoals,
	classifyBoundarySnapshot,
	hasFreshTerminalProof,
	hashVerificationScope,
	inventoryInitialExcludedEdits,
	parseVerificationScope,
	runBoundedFrozenVerificationChecks,
	runFrozenVerificationChecks,
	VerificationScopeError,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-boundary";
import {
	admitVoyageBoundaryGitContext,
	captureVoyageBoundarySnapshot,
	type VoyageBoundarySnapshot,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-change-set";
import {
	createVoyagePlan,
	createVoyageVerificationDispatch,
	expandVoyageVerificationScope,
	getVoyagePaths,
	inspectVoyageVerificationBoundary,
	readVoyageLedger,
	readVoyagePlan,
	runNativeVoyageCommand,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-runtime";
import {
	frozenVerificationManifestDigest,
	resolveVoyageTerminalProof,
	type VoyageFrozenVerificationManifest,
} from "@sayknow-cli/coding-agent/skc-runtime/voyage-terminal-proof";
import { type VoyageProofIntentV1, VoyageProofStore } from "@sayknow-cli/coding-agent/task/voyage-proof-store";

const oid = "a".repeat(40);
const scopeInput = {
	schemaVersion: 1,
	objectFormat: "sha1",
	integrationBase: { ref: "main", oid },
	entries: [{ role: "goal_owned", goalId: "goal-a", paths: ["src/a.ts"], surfaces: ["runtime"] }],
};

function snapshot(records: VoyageBoundarySnapshot["records"], sourceHash: string): VoyageBoundarySnapshot {
	return {
		protocolVersion: 1,
		objectFormat: "sha1",
		baseOid: oid,
		runStartHeadOid: oid,
		headOid: oid,
		headTreeOid: oid,
		indexDigest: oid,
		records,
		changedPaths: records.filter(record => record.kind === "untracked").map(record => record.path),
		committedPaths: [],
		sourceHash,
	};
}
function manifestFor(boundary: {
	baseOid: string;
	headOid: string;
	scope: unknown;
	scopeHash: string;
	baseline: VoyageBoundarySnapshot;
}): VoyageFrozenVerificationManifest {
	return {
		schemaVersion: 1,
		baseOid: boundary.baseOid,
		headOid: boundary.headOid,
		scope: boundary.scope,
		scopeHash: boundary.scopeHash,
		changedPaths: boundary.baseline.changedPaths,
		committedPaths: boundary.baseline.committedPaths,
		changedFiles: boundary.baseline.records,
		sourceHash: boundary.baseline.sourceHash,
	};
}

async function publishPassingTerminalProof(
	cwd: string,
	sessionId: string,
	intent: VoyageProofIntentV1,
	manifest: VoyageFrozenVerificationManifest,
): Promise<void> {
	const semantic =
		intent.tuple.laneRole === "criticReview"
			? {
					manifestDigest: frozenVerificationManifestDigest(manifest),
					reviewOutcome: { verdict: "OKAY", findingKeys: [] },
				}
			: {
					manifestDigest: frozenVerificationManifestDigest(manifest),
					qaOutcome: { passed: true, failedCheckKeys: [] },
				};
	const output = new TextEncoder().encode(JSON.stringify(semantic));
	const metadata = new TextEncoder().encode(
		JSON.stringify({ exitCode: 0, outputSha256: createHash("sha256").update(output).digest("hex") }),
	);
	await VoyageProofStore.open({ cwd, sessionId }).publishAttempt({
		intent,
		output: { output, metadata },
		process: { exitCode: 0, terminal: "success" },
		semantic,
	});
}

describe("Voyage verification boundary foundation", () => {
	it("parses only a closed canonical scope, normalizes array order, and hashes it deterministically", () => {
		const scope = parseVerificationScope(scopeInput);
		expect(hashVerificationScope(scope)).toBe(
			hashVerificationScope(parseVerificationScope(structuredClone(scopeInput))),
		);
		const unsorted = parseVerificationScope({
			...scopeInput,
			entries: [
				{
					role: "goal_owned",
					goalId: "goal-a",
					paths: ["src/b.ts", "src/a.ts"],
					surfaces: ["ui", "runtime"],
				},
			],
		});
		expect(unsorted.entries[0]?.paths).toEqual(["src/a.ts", "src/b.ts"]);
		expect(unsorted.entries[0]?.surfaces).toEqual(["runtime", "ui"]);
		expect(() =>
			parseVerificationScope({
				...scopeInput,
				entries: [{ role: "goal_owned", goalId: "goal-a", paths: ["src/a.ts", "src/a.ts"], surfaces: ["runtime"] }],
			}),
		).toThrow(VerificationScopeError);
		expect(() => parseVerificationScope({ ...scopeInput, unexpected: true })).toThrow(VerificationScopeError);
		expect(() => parseVerificationScope({ ...scopeInput, integrationBase: { ref: "main", oid: "abc" } })).toThrow(
			VerificationScopeError,
		);
		expect(() => assertVerificationScopeGoals(scope, new Set(["goal-a", "goal-b"]))).toThrow(
			"does not cover goal: goal-b",
		);
		expect(() =>
			assertCommittedScopeCoverage(scope, { ...snapshot([], "base"), committedPaths: ["outside.ts"] }),
		).toThrow("Unowned integration-base changes");
	});

	it("keeps initial excluded edits separate from a later mutation", () => {
		const scope = parseVerificationScope(scopeInput);
		const baseline = snapshot(
			[
				{ path: "src/a.ts", kind: "tracked", indexOid: oid, worktreeDigest: oid },
				{ path: "notes.txt", kind: "untracked", worktreeDigest: "b".repeat(40) },
			],
			"baseline",
		);
		const inventory = inventoryInitialExcludedEdits(scope, baseline);
		expect(inventory.initialExcludedEdits).toEqual(["notes.txt"]);
		expect(classifyBoundarySnapshot(scope, baseline, baseline, inventory)).toEqual({
			state: "initial_out_of_scope",
			paths: ["notes.txt"],
		});
		const mutated = snapshot(
			[
				{ path: "src/a.ts", kind: "tracked", indexOid: oid, worktreeDigest: oid },
				{ path: "notes.txt", kind: "untracked", worktreeDigest: "c".repeat(40) },
			],
			"mutated",
		);
		expect(classifyBoundarySnapshot(scope, baseline, mutated, inventory)).toEqual({
			state: "modified_after_baseline",
			paths: ["notes.txt"],
		});
		const ownedEdit = snapshot(
			baseline.records.map(record =>
				record.path === "src/a.ts" ? { ...record, worktreeDigest: "changed" } : record,
			),
			"owned-change",
		);
		expect(classifyBoundarySnapshot(scope, baseline, ownedEdit, inventory)).toEqual({
			state: "source_stale",
			paths: ["src/a.ts"],
		});
	});

	it("requires same-generation complete joined terminal proof", () => {
		expect(
			hasFreshTerminalProof(
				{ generation: 2, sourceHash: "source", fullScope: true, reviewJoined: true, qaJoined: true },
				"source",
				2,
			),
		).toBe(true);
		expect(
			hasFreshTerminalProof(
				{ generation: 1, sourceHash: "source", fullScope: true, reviewJoined: true, qaJoined: true },
				"source",
				2,
			),
		).toBe(false);
		expect(
			hasFreshTerminalProof(
				{ generation: 2, sourceHash: "source", fullScope: false, reviewJoined: true, qaJoined: true },
				"source",
				2,
			),
		).toBe(false);
	});
	it("joins matching blockers once and escalates after one unsuccessful recheck", async () => {
		const identity = {
			boundaryId: "run",
			generation: 1,
			sourceHash: "source",
			scopeHash: "scope",
			contractHash: "contract",
		};
		const calls: string[] = [];
		const blocked = (lane: string) => async () => {
			calls.push(lane);
			return {
				identity,
				status: "blocked" as const,
				artifactIds: [lane],
				findings: [{ key: "missing-assertion", summary: "Missing assertion" }],
			};
		};
		const result = await runBoundedFrozenVerificationChecks({
			identity,
			readCurrentIdentity: async () => identity,
			review: blocked("review"),
			qa: blocked("qa"),
			recheck: { review: blocked("review-recheck"), qa: blocked("qa-recheck") },
		});
		expect(result.findings).toEqual([{ key: "missing-assertion", summary: "Missing assertion" }]);
		expect(result.escalated).toBe(true);
		expect(result.rechecks).toBe(1);
		expect(calls).toEqual(["review", "qa", "review-recheck", "qa-recheck"]);
	});
	it("runs both checks before either finishes and rejects changed proof identity", async () => {
		const barrier = Promise.withResolvers<void>();
		const events: string[] = [];
		const identity = {
			boundaryId: "run",
			generation: 1,
			sourceHash: "source",
			scopeHash: "scope",
			contractHash: "contract",
		};
		let current = identity;
		const lane = (name: string) => async (bound: typeof identity) => {
			events.push(`${name}:start`);
			await barrier.promise;
			events.push(`${name}:finish`);
			return { identity: bound, status: "clean" as const, artifactIds: [name] };
		};
		const run = () =>
			runFrozenVerificationChecks({
				identity,
				readCurrentIdentity: async () => current,
				review: lane("review"),
				qa: lane("qa"),
			});
		const first = run();
		await Bun.sleep(0);
		barrier.resolve();
		expect((await first).qa.artifactIds).toEqual(["qa"]);
		expect(events).toEqual(["review:start", "qa:start", "review:finish", "qa:finish"]);
		events.length = 0;
		current = { ...identity, sourceHash: "new" };
		await expect(run()).rejects.toThrow("identity changed");
		expect(events).toEqual([]);
		current = identity;
		await expect(
			runFrozenVerificationChecks({
				identity,
				readCurrentIdentity: async () => current,
				review: async bound => {
					current = { ...bound, generation: 2 };
					return lane("review")(bound);
				},
				qa: lane("qa"),
			}),
		).rejects.toThrow("identity changed");
	});
	it("captures untracked content without writing Git state", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "voyage-boundary-"));
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			return result.stdout.toString().trim();
		};
		try {
			git("init", "-q", "--object-format=sha1");
			await Bun.write(path.join(cwd, ".git/info/exclude"), "/.skc/\n");
			await Bun.write(path.join(cwd, "tracked"), "original");
			git("add", "tracked");
			git(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-qm",
				"fixture",
			);
			const head = git("rev-parse", "HEAD");
			const previousSessionId = process.env.SKC_SESSION_ID;
			const cliSessionId = "cli-boundary-fixture";
			process.env.SKC_SESSION_ID = cliSessionId;
			try {
				const missingScope = await runNativeVoyageCommand(["create-goals", "--brief", "Missing scope"], cwd);
				expect(missingScope).toMatchObject({ status: 1, stderr: "verification_scope_required\n" });
				const cliPaths = getVoyagePaths(cwd, cliSessionId);
				for (const file of [cliPaths.goalsPath, cliPaths.ledgerPath]) {
					await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
				}
				const scopeJson = JSON.stringify({
					...scopeInput,
					integrationBase: { ref: "HEAD", oid: head },
					entries: [{ role: "goal_owned", goalId: "G001", paths: ["tracked"], surfaces: ["runtime"] }],
				});
				expect(
					await runNativeVoyageCommand(
						["create-goals", "--brief", "Scoped goal", "--verification-scope-json", scopeJson, "--json"],
						cwd,
					),
				).toMatchObject({ status: 0 });
				const beforeValidation = await Promise.all(
					[cliPaths.goalsPath, cliPaths.ledgerPath].map(file => fs.readFile(file)),
				);
				const validation = await runNativeVoyageCommand(["validate-boundary", "--json"], cwd);
				expect(validation).toEqual({ status: 0, stdout: '{\n  "state": "unchanged"\n}\n' });
				expect(await Promise.all([cliPaths.goalsPath, cliPaths.ledgerPath].map(file => fs.readFile(file)))).toEqual(
					beforeValidation,
				);
				expect(await runNativeVoyageCommand(["validate-boundary", "--repair"], cwd)).toMatchObject({
					status: 1,
					stderr: "validate-boundary accepts only --json and --session-id (received --repair)\n",
				});
				const persisted = await Bun.file(cliPaths.goalsPath).json();
				persisted.verificationBoundary.scope.entries[0].paths = "tracked";
				await Bun.write(cliPaths.goalsPath, JSON.stringify(persisted));
				expect(await runNativeVoyageCommand(["validate-boundary"], cwd)).toMatchObject({
					status: 1,
					stderr: "persisted_boundary_invalid\n",
				});
				// Path shorthand flags must reach the runtime through CLI argument parsing.
				const shorthandSessionId = "cli-boundary-shorthand";
				process.env.SKC_SESSION_ID = shorthandSessionId;
				expect(
					await runNativeVoyageCommand(
						[
							"create-goals",
							"--brief",
							"Shorthand scoped goal",
							"--scope-paths-json",
							'["tracked"]',
							"--scope-surfaces-json",
							'["cli"]',
							"--integration-base-ref",
							"HEAD",
							"--json",
						],
						cwd,
					),
				).toMatchObject({ status: 0 });
				const shorthandGoals = await Bun.file(getVoyagePaths(cwd, shorthandSessionId).goalsPath).json();
				expect(shorthandGoals.verificationBoundary.scope.entries).toEqual([
					{ role: "goal_owned", goalId: "G001", paths: ["tracked"], surfaces: ["cli"] },
				]);
				expect(
					await runNativeVoyageCommand(
						[
							"expand-scope",
							"--goal-id",
							"G001",
							"--paths-json",
							'["added"]',
							"--surfaces-json",
							'["runtime"]',
							"--evidence",
							"cli flag parsing",
						],
						cwd,
					),
				).toMatchObject({ status: 0 });
				expect(await readVoyageLedger(cwd, shorthandSessionId)).toContainEqual(
					expect.objectContaining({
						event: "boundary_scope_expanded",
						addedPaths: ["added"],
						addedSurfaces: ["runtime"],
					}),
				);
			} finally {
				if (previousSessionId === undefined) delete process.env.SKC_SESSION_ID;
				else process.env.SKC_SESSION_ID = previousSessionId;
			}
			const basis = { runStartHeadOid: head, objectFormat: "sha1" as const };
			git("branch", "integration-base", head);
			expect(
				await admitVoyageBoundaryGitContext(cwd, {
					...basis,
					integrationBase: { ref: "integration-base", oid: head },
				}),
			).toEqual({ baseOid: head, runStartHeadOid: head });
			await expect(
				admitVoyageBoundaryGitContext(cwd, { ...basis, integrationBase: { ref: head, oid: head } }),
			).rejects.toThrow("unambiguous Git ref");
			await Bun.write(path.join(cwd, "tracked"), "staged");
			git("add", "tracked");
			const indexBefore = await fs.readFile(path.join(cwd, ".git/index"));
			const objectsBefore = git("count-objects");
			await Bun.write(path.join(cwd, "untracked"), "version one");
			const capture = () =>
				captureVoyageBoundarySnapshot(cwd, { baseOid: head, runStartHeadOid: head, objectFormat: "sha1" });
			const first = await capture();
			await Bun.write(path.join(cwd, "untracked"), "version two");
			const second = await capture();
			expect(first.records.map(record => record.path)).toEqual(["tracked", "untracked"]);
			expect(first.changedPaths).toEqual(["tracked", "untracked"]);
			expect(second.sourceHash).not.toBe(first.sourceHash);
			expect(await fs.readFile(path.join(cwd, ".git/index"))).toEqual(indexBefore);
			expect(git("count-objects")).toBe(objectsBefore);
			const sessionId = "boundary-fixture";
			const rejected = "unknown-goal-fixture";
			const rejectedPaths = getVoyagePaths(cwd, rejected);
			await expect(
				createVoyagePlan({
					cwd,
					sessionId: rejected,
					brief: "One goal",
					verificationScopeJson: JSON.stringify({
						...scopeInput,
						integrationBase: { ref: "HEAD", oid: head },
					}),
				}),
			).rejects.toThrow("Unknown verification scope goal");
			for (const file of [rejectedPaths.goalsPath, rejectedPaths.ledgerPath]) {
				await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
			}
			const legacySession = "paused-legacy-fixture";
			const legacyPlan = await createVoyagePlan({
				cwd,
				sessionId: legacySession,
				brief: "Existing goal",
				skcGoalMode: "per-story",
			});
			const legacyPaths = getVoyagePaths(cwd, legacySession);
			legacyPlan.goals[0]!.status = "blocked";
			await Bun.write(legacyPaths.goalsPath, JSON.stringify(legacyPlan));
			const readLegacyBytes = () =>
				Promise.all([legacyPaths.goalsPath, legacyPaths.ledgerPath].map(file => fs.readFile(file)));
			const beforeLegacy = await readLegacyBytes();
			expect(await inspectVoyageVerificationBoundary(cwd, legacySession)).toEqual({ state: "unbound" });
			await expect(
				createVoyagePlan({
					cwd,
					sessionId: legacySession,
					brief: "Do not retrofit",
					verificationScopeJson: "{}",
				}),
			).rejects.toThrow("verification_boundary_requires_new_run");
			expect(await readLegacyBytes()).toEqual(beforeLegacy);
			const plan = await createVoyagePlan({
				cwd,
				sessionId,
				brief: "Verify the tracked change",
				verificationScopeJson: JSON.stringify({
					...scopeInput,
					integrationBase: { ref: "integration-base", oid: head },
					entries: [{ role: "goal_owned", goalId: "G001", paths: ["tracked"], surfaces: ["runtime"] }],
				}),
			});
			expect((await readVoyagePlan(cwd, sessionId))?.verificationBoundary?.baseline.sourceHash).toBe(
				second.sourceHash,
			);
			expect(plan.verificationBoundary?.initialInventory.initialExcludedEdits).toEqual(["untracked"]);
			expect((await readVoyageLedger(cwd, sessionId)).at(-1)?.event).toBe("boundary_baselined");
			await expect(
				createVoyagePlan({ cwd, sessionId, brief: "Do not overwrite", verificationScopeJson: "{}" }),
			).rejects.toThrow("verification_boundary_requires_new_run");
			expect((await readVoyagePlan(cwd, sessionId))?.brief).toBe(plan.brief);
			plan.goals[0]!.status = "active";
			await Bun.write(getVoyagePaths(cwd, sessionId).goalsPath, JSON.stringify(plan));
			const dispatch = createVoyageVerificationDispatch({ getSessionId: () => sessionId });
			const binding = plan.verificationBoundary!.repositoryBinding;
			const claimInput = {
				cwd,
				repositoryBinding: { worktreeRoot: binding.worktreeRoot, commonDir: binding.commonDir! },
			};
			const authorize = (phase = "active") =>
				dispatch.authorize({
					cwd,
					workflow: { skill: "voyage", sessionId },
					phase,
				});
			expect(await authorize("goal-planning")).toBeUndefined();
			expect(await authorize("verifying")).toBeUndefined();
			expect(await authorize("paused")).toBeUndefined();
			plan.goals[0]!.status = "blocked";
			await Bun.write(getVoyagePaths(cwd, sessionId).goalsPath, JSON.stringify(plan));
			expect(await authorize()).toBeUndefined();
			plan.goals[0]!.status = "active";
			await Bun.write(getVoyagePaths(cwd, sessionId).goalsPath, JSON.stringify(plan));
			expect(
				(await readVoyageLedger(cwd, sessionId)).filter(
					row => row.event === "boundary_verification_intents_issued",
				),
			).toHaveLength(0);
			const firstAuthorization = await authorize();
			const firstClaim = firstAuthorization
				? await dispatch.claim({ ...claimInput, authorization: firstAuthorization })
				: undefined;
			const secondAuthorization = await authorize();
			const secondClaim = secondAuthorization
				? await dispatch.claim({ ...claimInput, authorization: secondAuthorization })
				: undefined;
			expect(firstClaim?.intent.tuple.laneRole).toBe("criticReview");
			expect(secondClaim?.intent.tuple.laneRole).toBe("executorQa");
			const exhaustedAuthorization = await authorize();
			expect(
				exhaustedAuthorization
					? await dispatch.claim({ ...claimInput, authorization: exhaustedAuthorization })
					: undefined,
			).toBeUndefined();
			expect(
				(await readVoyageLedger(cwd, sessionId)).filter(
					row => row.event === "boundary_verification_intents_issued",
				),
			).toHaveLength(1);
			expect(firstClaim?.assignment).toContain(plan.verificationBoundary!.baseline.sourceHash);
			expect(firstClaim?.assignment).toContain(JSON.stringify(plan.verificationBoundary!.baseline.records));
			expect(firstClaim?.outputSchema).toMatchObject({
				properties: {
					manifestDigest: { const: frozenVerificationManifestDigest(manifestFor(plan.verificationBoundary!)) },
				},
			});
			const mismatchedManifest = {
				...manifestFor(plan.verificationBoundary!),
				sourceHash: "0".repeat(64),
			};
			await publishPassingTerminalProof(cwd, sessionId, firstClaim!.intent, mismatchedManifest);
			await publishPassingTerminalProof(cwd, sessionId, secondClaim!.intent, mismatchedManifest);
			await expect(
				resolveVoyageTerminalProof({
					cwd,
					sessionId,
					boundaryId: plan.verificationBoundary!.boundaryId,
					worktreeRoot: binding.worktreeRoot,
					commonDir: binding.commonDir!,
					generation: plan.verificationBoundary!.generation,
					sourceHash: plan.verificationBoundary!.baseline.sourceHash,
					scopeHash: plan.verificationBoundary!.scopeHash,
					contractHash: plan.verificationBoundary!.contractHash,
					ledger: await readVoyageLedger(cwd, sessionId),
					manifest: manifestFor(plan.verificationBoundary!),
				}),
			).resolves.toMatchObject({ ok: false });
			const before = await readVoyageLedger(cwd, sessionId);
			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "initial_out_of_scope",
				paths: ["untracked"],
			});
			await Bun.write(path.join(cwd, "tracked"), "in scope");
			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "source_stale",
				paths: ["tracked"],
			});
			const refrozenReviewAuthorization = await authorize();
			const refrozenReview = refrozenReviewAuthorization
				? await dispatch.claim({ ...claimInput, authorization: refrozenReviewAuthorization })
				: undefined;
			const refrozenQaAuthorization = await authorize();
			const refrozenQa = refrozenQaAuthorization
				? await dispatch.claim({ ...claimInput, authorization: refrozenQaAuthorization })
				: undefined;
			expect(refrozenReview?.intent.tuple.laneRole).toBe("criticReview");
			expect(refrozenQa?.intent.tuple.laneRole).toBe("executorQa");
			expect(refrozenReview?.intent.tuple.generation).toBe("2");
			expect(refrozenQa?.intent.tuple.generation).toBe("2");
			expect(refrozenReview?.intent.sourceHash).not.toBe(firstClaim?.intent.sourceHash);
			expect(refrozenQa?.intent.sourceHash).toBe(refrozenReview?.intent.sourceHash);
			const refrozenExhaustedAuthorization = await authorize();
			expect(
				refrozenExhaustedAuthorization
					? await dispatch.claim({ ...claimInput, authorization: refrozenExhaustedAuthorization })
					: undefined,
			).toBeUndefined();
			const refrozenPlan = await readVoyagePlan(cwd, sessionId);
			expect(refrozenPlan?.verificationBoundary).toMatchObject({
				generation: 2,
				baseline: { sourceHash: refrozenReview?.intent.sourceHash },
				initialInventory: plan.verificationBoundary?.initialInventory,
			});
			expect(
				(await readVoyageLedger(cwd, sessionId)).filter(
					row => row.event === "boundary_verification_intents_issued",
				),
			).toHaveLength(2);
			expect(
				(await readVoyageLedger(cwd, sessionId)).filter(row => row.event === "boundary_revalidated"),
			).toHaveLength(1);
			await publishPassingTerminalProof(
				cwd,
				sessionId,
				refrozenReview!.intent,
				manifestFor(refrozenPlan!.verificationBoundary!),
			);
			await publishPassingTerminalProof(
				cwd,
				sessionId,
				refrozenQa!.intent,
				manifestFor(refrozenPlan!.verificationBoundary!),
			);
			await expect(
				resolveVoyageTerminalProof({
					cwd,
					sessionId,
					boundaryId: refrozenPlan!.verificationBoundary!.boundaryId,
					worktreeRoot: binding.worktreeRoot,
					commonDir: binding.commonDir!,
					generation: refrozenPlan!.verificationBoundary!.generation,
					sourceHash: refrozenPlan!.verificationBoundary!.baseline.sourceHash,
					scopeHash: refrozenPlan!.verificationBoundary!.scopeHash,
					contractHash: refrozenPlan!.verificationBoundary!.contractHash,
					ledger: await readVoyageLedger(cwd, sessionId),
					manifest: manifestFor(refrozenPlan!.verificationBoundary!),
				}),
			).resolves.toEqual({ ok: true });
			await Bun.write(path.join(cwd, "tracked"), "changed after terminal proof");
			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "source_stale",
				paths: ["tracked"],
			});
			expect((await readVoyagePlan(cwd, sessionId))?.verificationBoundary?.generation).toBe(2);
			await Bun.write(path.join(cwd, "tracked"), "in scope");
			await Bun.write(path.join(cwd, "untracked"), "outside scope");
			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "modified_after_baseline",
				paths: ["untracked"],
			});
			const conflictingAuthorization = await authorize();
			await expect(
				conflictingAuthorization
					? dispatch.claim({ ...claimInput, authorization: conflictingAuthorization })
					: Promise.resolve(undefined),
			).rejects.toThrow("verification_scope_conflict");
			expect(await readVoyageLedger(cwd, sessionId)).not.toEqual(before);
			expect(await readVoyagePlan(cwd, sessionId)).toMatchObject({
				verificationBoundary: {
					generation: 2,
					initialInventory: plan.verificationBoundary?.initialInventory,
				},
			});
			const goalsPath = getVoyagePaths(cwd, sessionId).goalsPath;
			const persisted = await Bun.file(goalsPath).json();
			persisted.verificationBoundary.baseline.changedPaths = [];
			await Bun.write(goalsPath, JSON.stringify(persisted));
			await expect(inspectVoyageVerificationBoundary(cwd, sessionId)).rejects.toThrow("persisted_boundary_invalid");
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("matches requested agent, retries failed verification lanes via new generation, and allows in-scope commits", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "voyage-boundary-retry-commit-"));
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			return result.stdout.toString().trim();
		};
		try {
			git("init", "-q", "--object-format=sha1");
			await Bun.write(path.join(cwd, ".git/info/exclude"), "/.skc/\n");
			await Bun.write(path.join(cwd, "tracked.ts"), "export const v = 1;\n");
			git("add", "tracked.ts");
			git(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-qm",
				"baseline",
			);
			const baseHead = git("rev-parse", "HEAD");
			const sessionId = "retry-commit-session";
			const plan = await createVoyagePlan({
				cwd,
				sessionId,
				brief: "Verify retry and in-scope commits",
				verificationScopeJson: JSON.stringify({
					schemaVersion: 1,
					objectFormat: "sha1",
					integrationBase: { ref: "HEAD", oid: baseHead },
					entries: [{ role: "goal_owned", goalId: "G001", paths: ["tracked.ts"], surfaces: ["runtime"] }],
				}),
			});
			plan.goals[0]!.status = "active";
			await Bun.write(getVoyagePaths(cwd, sessionId).goalsPath, JSON.stringify(plan));
			const dispatch = createVoyageVerificationDispatch({ getSessionId: () => sessionId });
			const binding = plan.verificationBoundary!.repositoryBinding;
			const claimInput = {
				cwd,
				repositoryBinding: { worktreeRoot: binding.worktreeRoot, commonDir: binding.commonDir! },
			};
			const authorize = () =>
				dispatch.authorize({
					cwd,
					workflow: { skill: "voyage", sessionId },
					phase: "active",
				});

			// Requesting executor explicitly must reserve executorQa (not hijack into criticReview).
			const qaAuth = await authorize();
			const qaClaim = await dispatch.claim({ ...claimInput, authorization: qaAuth!, agent: "executor" });
			expect(qaClaim?.agent).toBe("executor");
			expect(qaClaim?.intent.tuple.laneRole).toBe("executorQa");

			// Simulate execution failure on executorQa: next claim must advance generation and allow retry.
			const store = VoyageProofStore.open({ cwd, sessionId });
			expect(await store.bindStart(qaClaim!.reservation, "job-fail")).toBe(true);
			expect(await store.markRunning(qaClaim!.reservation, "job-fail")).toBe(true);
			expect(await store.markFailed(qaClaim!.reservation)).toBe(true);

			const retryQaAuth = await authorize();
			const retryQaClaim = await dispatch.claim({ ...claimInput, authorization: retryQaAuth!, agent: "executor" });
			expect(retryQaClaim?.agent).toBe("executor");
			expect(retryQaClaim?.intent.tuple.generation).toBe("2");

			const retryCriticAuth = await authorize();
			const retryCriticClaim = await dispatch.claim({
				...claimInput,
				authorization: retryCriticAuth!,
				agent: "critic",
			});
			expect(retryCriticClaim?.agent).toBe("critic");
			expect(retryCriticClaim?.intent.tuple.generation).toBe("2");

			// Making an in-scope git commit during Voyage must refreeze cleanly instead of throwing.
			await Bun.write(path.join(cwd, "tracked.ts"), "export const v = 2;\n");
			git("add", "tracked.ts");
			git(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-qm",
				"in-scope commit",
			);
			const newHead = git("rev-parse", "HEAD");
			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "source_stale",
				paths: ["tracked.ts"],
			});

			const postCommitCriticAuth = await authorize();
			const postCommitCritic = await dispatch.claim({
				...claimInput,
				authorization: postCommitCriticAuth!,
				agent: "critic",
			});
			const postCommitQaAuth = await authorize();
			const postCommitQa = await dispatch.claim({
				...claimInput,
				authorization: postCommitQaAuth!,
				agent: "executor",
			});
			expect(postCommitCritic?.intent.tuple.generation).toBe("3");
			expect(postCommitQa?.intent.tuple.generation).toBe("3");
			const updatedPlan = await readVoyagePlan(cwd, sessionId);
			expect(updatedPlan?.verificationBoundary?.headOid).toBe(newHead);
			expect(updatedPlan?.verificationBoundary?.baseline.committedPaths).toEqual(["tracked.ts"]);

			await publishPassingTerminalProof(
				cwd,
				sessionId,
				postCommitCritic!.intent,
				manifestFor(updatedPlan!.verificationBoundary!),
			);
			await publishPassingTerminalProof(
				cwd,
				sessionId,
				postCommitQa!.intent,
				manifestFor(updatedPlan!.verificationBoundary!),
			);
			await expect(
				resolveVoyageTerminalProof({
					cwd,
					sessionId,
					boundaryId: updatedPlan!.verificationBoundary!.boundaryId,
					worktreeRoot: binding.worktreeRoot,
					commonDir: binding.commonDir!,
					generation: updatedPlan!.verificationBoundary!.generation,
					sourceHash: updatedPlan!.verificationBoundary!.baseline.sourceHash,
					scopeHash: updatedPlan!.verificationBoundary!.scopeHash,
					contractHash: updatedPlan!.verificationBoundary!.contractHash,
					ledger: await readVoyageLedger(cwd, sessionId),
					manifest: manifestFor(updatedPlan!.verificationBoundary!),
				}),
			).resolves.toEqual({ ok: true });

			// Legitimate new file enters scope mid-run -> expand-scope adds it additively,
			// preserves the frozen baseline so fresh review/QA is still required, and audits in ledger.
			await Bun.write(path.join(cwd, "added.ts"), "export const added = true;\n");
			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "modified_after_baseline",
				paths: ["added.ts"],
			});
			const expanded = await expandVoyageVerificationScope({
				cwd,
				sessionId,
				goalId: "G001",
				pathsJson: JSON.stringify(["added.ts"]),
				surfacesJson: JSON.stringify(["cli"]),
				evidence: "New helper module added during implementation",
			});
			expect(expanded.addedPaths).toEqual(["added.ts"]);
			expect(expanded.addedSurfaces).toEqual(["cli"]);
			expect(expanded.generation).toBe(4);
			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "source_stale",
				paths: ["added.ts"],
			});
			const ledgerAfterExpand = await readVoyageLedger(cwd, sessionId);
			expect(ledgerAfterExpand.at(-1)).toMatchObject({
				event: "boundary_scope_expanded",
				goalId: "G001",
				generation: 4,
				addedPaths: ["added.ts"],
				addedSurfaces: ["cli"],
			});

			// Shorthand --scope-paths-json auto-resolves objectFormat and integrationBase from Git.
			const shorthandSingle = await createVoyagePlan({
				cwd,
				sessionId: "shorthand-single-session",
				brief: "Single goal shorthand",
				scopePathsJson: JSON.stringify(["tracked.ts"]),
			});
			expect(shorthandSingle.verificationBoundary?.scope.entries).toEqual([
				{ role: "goal_owned", goalId: "G001", paths: ["tracked.ts"], surfaces: ["runtime"] },
			]);
			const shorthandMulti = await createVoyagePlan({
				cwd,
				sessionId: "shorthand-multi-session",
				brief: "@goal: First\nDo first.\n@goal: Second\nDo second.",
				scopePathsJson: JSON.stringify({ G001: ["tracked.ts"], G002: ["added.ts"] }),
				scopeSurfacesJson: JSON.stringify(["runtime", "cli"]),
			});
			expect(shorthandMulti.verificationBoundary?.scope.entries).toEqual([
				{ role: "goal_owned", goalId: "G001", paths: ["tracked.ts"], surfaces: ["cli", "runtime"] },
				{ role: "goal_owned", goalId: "G002", paths: ["added.ts"], surfaces: ["cli", "runtime"] },
			]);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("preserves modified_after_baseline for unrelated out-of-scope edits across expand-scope", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-voyage-expand-preserve-"));
		const sessionId = "expand-preserve-session";
		const git = (...args: string[]) => {
			const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
			if (res.exitCode !== 0) throw new Error(res.stderr.toString("utf8"));
			return res.stdout.toString("utf8").trim();
		};
		try {
			git("init", "-b", "main");
			git("config", "user.name", "Test");
			git("config", "user.email", "test@example.com");
			await Bun.write(path.join(cwd, "owned.ts"), "export const owned = 1;\n");
			await Bun.write(path.join(cwd, "extra.ts"), "export const extra = 1;\n");
			await Bun.write(path.join(cwd, "unrelated.ts"), "export const unrelated = 1;\n");
			git("add", ".");
			git("commit", "-m", "initial");

			await createVoyagePlan({
				cwd,
				sessionId,
				brief: "Preserve out-of-scope classification",
				scopePathsJson: JSON.stringify(["owned.ts"]),
			});

			// Modify an unrelated out-of-scope file after baseline.
			await Bun.write(path.join(cwd, "unrelated.ts"), "export const unrelated = 2;\n");
			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "modified_after_baseline",
				paths: ["unrelated.ts"],
			});

			// Expanding scope to an unrelated path must NOT reclassify unrelated.ts as initial_out_of_scope.
			await expandVoyageVerificationScope({
				cwd,
				sessionId,
				goalId: "G001",
				pathsJson: JSON.stringify(["extra.ts"]),
				evidence: "Add extra.ts to G001",
			});

			expect(await inspectVoyageVerificationBoundary(cwd, sessionId)).toEqual({
				state: "modified_after_baseline",
				paths: ["unrelated.ts"],
			});
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("rejects expand-scope on completed goals and completed Voyage plans without bumping generation", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-voyage-expand-complete-"));
		const sessionId = "expand-complete-session";
		const git = (...args: string[]) => {
			const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
			if (res.exitCode !== 0) throw new Error(res.stderr.toString("utf8"));
			return res.stdout.toString("utf8").trim();
		};
		try {
			git("init", "-b", "main");
			git("config", "user.name", "Test");
			git("config", "user.email", "test@example.com");
			await Bun.write(path.join(cwd, "a.ts"), "export const a = 1;\n");
			await Bun.write(path.join(cwd, "b.ts"), "export const b = 1;\n");
			await Bun.write(path.join(cwd, "c.ts"), "export const c = 1;\n");
			git("add", ".");
			git("commit", "-m", "initial");

			await createVoyagePlan({
				cwd,
				sessionId,
				brief: "@goal: First\nWork on a.\n@goal: Second\nWork on b.",
				scopePathsJson: JSON.stringify({ G001: ["a.ts"], G002: ["b.ts"] }),
			});

			// Mark G001 complete while G002 stays pending.
			const goalsPath = path.join(cwd, ".skc", `_session-${sessionId}`, "voyage", "goals.json");
			const plan = JSON.parse(await Bun.file(goalsPath).text()) as {
				goals: Array<{ id: string; status: string }>;
				verificationBoundary: { generation: number };
			};
			plan.goals[0]!.status = "complete";
			await Bun.write(goalsPath, `${JSON.stringify(plan, null, 2)}\n`);

			await expect(
				expandVoyageVerificationScope({
					cwd,
					sessionId,
					goalId: "G001",
					pathsJson: JSON.stringify(["c.ts"]),
					evidence: "Attempt to expand already completed goal",
				}),
			).rejects.toThrow(/Cannot expand verification scope for complete goal: G001/);
			expect((await readVoyagePlan(cwd, sessionId))?.verificationBoundary?.generation).toBe(1);

			// Mark all goals complete -> plan-level expansion also fails closed.
			plan.goals[1]!.status = "complete";
			await Bun.write(goalsPath, `${JSON.stringify(plan, null, 2)}\n`);
			await expect(
				expandVoyageVerificationScope({
					cwd,
					sessionId,
					goalId: "G002",
					pathsJson: JSON.stringify(["c.ts"]),
					evidence: "Attempt to expand completed plan",
				}),
			).rejects.toThrow(/Cannot expand verification scope on a completed Voyage plan/);
			expect((await readVoyagePlan(cwd, sessionId))?.verificationBoundary?.generation).toBe(1);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("recognizes paths across multiple goal_owned scope entries belonging to the same goal", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-voyage-expand-multi-entry-"));
		const sessionId = "expand-multi-entry-session";
		const git = (...args: string[]) => {
			const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
			if (res.exitCode !== 0) throw new Error(res.stderr.toString("utf8"));
			return res.stdout.toString("utf8").trim();
		};
		try {
			git("init", "-b", "main");
			git("config", "user.name", "Test");
			git("config", "user.email", "test@example.com");
			await Bun.write(path.join(cwd, "a.ts"), "export const a = 1;\n");
			await Bun.write(path.join(cwd, "b.ts"), "export const b = 1;\n");
			await Bun.write(path.join(cwd, "c.ts"), "export const c = 1;\n");
			git("add", ".");
			git("commit", "-m", "initial");
			const headOid = git("rev-parse", "HEAD");

			await createVoyagePlan({
				cwd,
				sessionId,
				brief: "@goal: First\nWork on a and b.\n@goal: Second\nWork on c.",
				verificationScopeJson: JSON.stringify({
					schemaVersion: 1,
					objectFormat: "sha1",
					integrationBase: { ref: "main", oid: headOid },
					entries: [
						{ role: "goal_owned", goalId: "G001", paths: ["a.ts"], surfaces: ["runtime"] },
						{ role: "goal_owned", goalId: "G001", paths: ["b.ts"], surfaces: ["cli"] },
						{ role: "goal_owned", goalId: "G002", paths: ["c.ts"], surfaces: ["runtime"] },
					],
				}),
			});

			// b.ts is in G001's second goal_owned entry -> must be treated as already owned (no-op), not another owner.
			const noop = await expandVoyageVerificationScope({
				cwd,
				sessionId,
				goalId: "G001",
				pathsJson: JSON.stringify(["b.ts"]),
				evidence: "Duplicate path already in G001 second scope entry",
			});
			expect(noop.addedPaths).toEqual([]);
			expect(noop.generation).toBe(1);

			// c.ts is owned by G002 -> must still be rejected for G001.
			await expect(
				expandVoyageVerificationScope({
					cwd,
					sessionId,
					goalId: "G001",
					pathsJson: JSON.stringify(["c.ts"]),
					evidence: "Attempt to take G002 path",
				}),
			).rejects.toThrow(/path is already owned by another scope entry: c\.ts/);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});
});
