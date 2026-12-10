import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	canonicalExecutorVoyageReceipt,
	executorVoyageReceiptDigest,
	type VoyageProofAttempt,
	type VoyageProofIntentV1,
	VoyageProofStore,
	voyageProofOutputGenerationFile,
} from "../../src/task/voyage-proof-store";

const dirs: string[] = [];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function fixture(issue = true) {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "voyage-proof-store-"));
	dirs.push(cwd);
	const intent: VoyageProofIntentV1 = {
		schemaVersion: 1,
		tuple: {
			worktreeRoot: "/repo",
			commonDir: "/repo/.git",
			sessionId: "session-1",
			boundaryId: "boundary-1",
			generation: "1",
			laneRole: "executorQa",
			laneId: "lane-1",
			receiptId: "receipt-1",
		},
		sourceHash: digest("source"),
		scopeHash: digest("scope"),
		contractHash: digest("contract"),
		semanticContractDigest: digest("semantic"),
	};
	const store = VoyageProofStore.open({ cwd, sessionId: intent.tuple.sessionId });
	if (issue) await store.persistIntent(intent);
	return { cwd, intent, store };
}

function attempt(intent: VoyageProofIntentV1, output = "output"): VoyageProofAttempt {
	return {
		intent,
		output: { output: Buffer.from(output), metadata: Buffer.from("metadata") },
		process: { exitCode: 0, terminal: "success" },
		semantic: { passed: true, failedCheckKeys: [] },
	};
}

afterEach(async () => {
	await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("VoyageProofStore", () => {
	it("reserves a lane once across concurrent claimants and process reopen", async () => {
		const { cwd, store, intent } = await fixture();
		const reopen = () => VoyageProofStore.open({ cwd, sessionId: intent.tuple.sessionId });
		expect((await Promise.all([store.claimIntent(intent), reopen().claimIntent(intent)])).sort()).toEqual([
			false,
			true,
		]);
		expect(await reopen().claimIntent(intent)).toBe(false);
	});
	it("does not mint an intent while publishing an executor result", async () => {
		const { intent, store } = await fixture(false);
		await expect(store.publishAttempt(attempt(intent))).rejects.toThrow("pre-issued intent");
		expect(await store.resolve(intent)).toEqual({ ok: false, code: "missing_intent" });
	});
	it("derives a canonical deterministic output filename and excludes temporary names from receipt bytes", async () => {
		const { intent, store } = await fixture();
		const published = await store.publishAttempt(attempt(intent));
		expect(published.status).toBe("published");
		if (published.status === "conflicted") throw new Error("unexpected conflict");
		const file = voyageProofOutputGenerationFile(published.tupleDigest, digest("output"));
		expect(published.receipt.outputGenerationFile).toBe(file);
		expect(canonicalExecutorVoyageReceipt(published.receipt).split(file)).toHaveLength(2);
		expect(executorVoyageReceiptDigest(published.receipt)).toBe(
			executorVoyageReceiptDigest({ ...published.receipt }),
		);
	});

	it("writes a candidate before selecting a winner and keeps identical retries idempotent", async () => {
		const { intent, store } = await fixture();
		const first = await store.publishAttempt(attempt(intent));
		const second = await store.publishAttempt(attempt(intent));
		expect(first.status).toBe("published");
		expect(second.status).toBe("idempotent");
		if (first.status === "conflicted" || second.status === "conflicted") throw new Error("unexpected conflict");
		expect(second.attemptDigest).toBe(first.attemptDigest);
		const candidates = await fs.readdir(path.join(store.root, "candidates", first.tupleDigest));
		expect(candidates).toEqual([`${first.attemptDigest}.candidate.json`]);
	});

	it("poisons a tuple from divergent durable candidates even without a conflict marker after restart", async () => {
		const { cwd, intent, store } = await fixture();
		const first = await store.publishAttempt(attempt(intent, "first"));
		expect(first.status).toBe("published");
		const divergent = await store.publishAttempt(attempt(intent, "second"));
		expect(divergent.status).toBe("conflicted");
		if (first.status === "conflicted") throw new Error("unexpected conflict");
		const conflictDir = path.join(store.root, "conflicts", first.tupleDigest);
		await fs.rm(conflictDir, { recursive: true, force: true });
		const reopened = VoyageProofStore.open({ cwd, sessionId: intent.tuple.sessionId });
		expect(await reopened.resolve(intent)).toEqual({ ok: false, code: "conflicted" });
	});

	it("fails closed when a pinned output generation is missing or tampered", async () => {
		const { intent, store } = await fixture();
		const result = await store.publishAttempt(attempt(intent));
		if (result.status === "conflicted") throw new Error("unexpected conflict");
		await fs.writeFile(path.join(store.root, result.receipt.outputGenerationFile), "tampered");
		expect(await store.resolve(intent)).toEqual({ ok: false, code: "generation_mismatch" });
		await fs.rm(path.join(store.root, result.receipt.metadataGenerationFile));
		expect(await store.resolve(intent)).toEqual({ ok: false, code: "generation_mismatch" });
	});

	it("never accepts a caller-selected root or a cross-session tuple", async () => {
		const { cwd, intent, store } = await fixture();
		await store.publishAttempt(attempt(intent));
		const wrongSession = { ...intent, tuple: { ...intent.tuple, sessionId: "session-2" } };
		expect(await VoyageProofStore.open({ cwd, sessionId: "session-2" }).resolve(wrongSession)).toEqual({
			ok: false,
			code: "missing_intent",
		});
		expect(store.root).toContain(path.join(".skc", "_session-session-1", "voyage", "executor-receipts", "v1"));
	});
});
