import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	resolveVoyageTerminalProof,
	voyageTerminalProofContractHash,
} from "../../src/skc-runtime/voyage-terminal-proof";
import { type VoyageProofIntentV1, VoyageProofStore } from "../../src/task/voyage-proof-store";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
it("requires two pre-issued matching lane results, not just two successful processes", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-terminal-proof-"));
	try {
		const basis = {
			cwd,
			sessionId: "test-session",
			boundaryId: "test-boundary",
			worktreeRoot: cwd,
			commonDir: path.join(cwd, ".git"),
			generation: 1,
			sourceHash: digest("source"),
			scopeHash: digest("scope"),
			contractHash: voyageTerminalProofContractHash(),
			manifest: {
				schemaVersion: 1 as const,
				baseOid: "a".repeat(40),
				headOid: "b".repeat(40),
				scope: {},
				scopeHash: digest("scope"),
				changedPaths: [],
				committedPaths: [],
				changedFiles: [],
				sourceHash: digest("source"),
			},
		};
		const store = VoyageProofStore.open(basis);
		const issue = async (role: "criticReview" | "executorQa") => {
			const intent: VoyageProofIntentV1 = {
				schemaVersion: 1,
				tuple: {
					worktreeRoot: cwd,
					commonDir: basis.commonDir,
					boundaryId: basis.boundaryId,
					sessionId: basis.sessionId,
					generation: "1",
					laneRole: role,
					laneId: role,
					receiptId: `${role}-result`,
				},
				sourceHash: basis.sourceHash,
				scopeHash: basis.scopeHash,
				contractHash: basis.contractHash,
				semanticContractDigest: basis.contractHash,
			};
			return { intent, intentDigest: (await store.persistIntent(intent)).intentDigest };
		};
		const criticReview = await issue("criticReview");
		const executorQa = await issue("executorQa");
		const event = {
			event: "boundary_verification_intents_issued",
			boundaryId: basis.boundaryId,
			generation: 1,
			proofIntents: { criticReview, executorQa },
		};
		const check = (ledger = [event]) => resolveVoyageTerminalProof({ ...basis, ledger });
		expect((await check([])).ok).toBe(false);
		const publish = async (intent: VoyageProofIntentV1, outcome: object) => {
			const result = { verificationManifest: basis.manifest, ...outcome };
			const output = JSON.stringify(result);
			await store.publishAttempt({
				intent,
				process: { terminal: "success", exitCode: 0 },
				semantic: {
					verificationManifest: Object.fromEntries(
						Object.entries(basis.manifest).sort(([a], [b]) => a.localeCompare(b)),
					),
					...outcome,
				},
				output: {
					output: Buffer.from(output),
					metadata: Buffer.from(JSON.stringify({ exitCode: 0, outputSha256: digest(output) })),
				},
			});
		};
		await publish(criticReview.intent, { reviewOutcome: { verdict: "OKAY", findingKeys: [] } });
		expect((await check()).ok).toBe(false);
		await publish(executorQa.intent, { qaOutcome: { passed: true, failedCheckKeys: [] } });
		expect(await check()).toEqual({ ok: true });
		expect((await check([event, event])).ok).toBe(false);
		expect(
			(await resolveVoyageTerminalProof({ ...basis, sourceHash: digest("another revision"), ledger: [event] })).ok,
		).toBe(false);
		await publish(executorQa.intent, { qaOutcome: { passed: false, failedCheckKeys: ["regression"] } });
		expect((await check()).ok).toBe(false);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});
