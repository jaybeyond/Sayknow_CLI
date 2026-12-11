import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type VoyageProofIntentV1, VoyageProofStore } from "../../src/task/voyage-proof-store";

const dirs: string[] = [];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function fixture() {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "voyage-proof-lifecycle-"));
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
	await store.persistIntent(intent);
	return { cwd, intent, store };
}

afterEach(async () => {
	await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("Voyage proof reservation lifecycle", () => {
	it("releases repeated pre-start attempts and fences stale attempts", async () => {
		const { intent, store } = await fixture();
		const first = await store.reserveIntent(intent);
		expect(first).toBeDefined();
		expect(await store.releasePreStart(first!)).toBe(true);
		const second = await store.reserveIntent(intent);
		expect(second).toBeDefined();
		expect(second!.attemptId).not.toBe(first!.attemptId);
		expect(await store.bindStart(first!, "old-job")).toBe(false);
		expect(await store.bindStart(second!, "job-2")).toBe(true);
		expect(await store.markRunning(second!, "wrong-job")).toBe(false);
		expect(await store.markRunning(second!, "job-2")).toBe(true);
		expect(await store.reconcile(intent)).toBe(false);
		expect(await store.reserveIntent(intent)).toBeUndefined();
	});

	it("reconciles only an unbound reservation after restart", async () => {
		const { cwd, intent, store } = await fixture();
		expect(await store.reserveIntent(intent)).toBeDefined();
		const reopened = VoyageProofStore.open({ cwd, sessionId: intent.tuple.sessionId });
		expect(await reopened.reconcile(intent)).toBe(true);
		expect(await reopened.reserveIntent(intent)).toBeDefined();
	});

	it("reconciles dead-owner unbound reservations without releasing live-owner or failed slots", async () => {
		const { cwd, intent, store } = await fixture();
		const reserved = await store.reserveIntent(intent);
		expect(reserved).toBeDefined();
		expect(await store.reconcileDeadOwner(intent)).toBe(false);
		const reservationFile = path.join(store.root, "reservations", `${reserved!.tupleDigest}.json`);
		const raw = JSON.parse(await fs.readFile(reservationFile, "utf8")) as Record<string, unknown>;
		raw.ownerPid = 999_999_999;
		await fs.writeFile(reservationFile, JSON.stringify(raw), "utf8");
		const reopened = VoyageProofStore.open({ cwd, sessionId: intent.tuple.sessionId });
		expect(await reopened.reconcileDeadOwner(intent)).toBe(true);
		const retry = await reopened.reserveIntent(intent);
		expect(retry).toBeDefined();
		expect(await reopened.bindStart(retry!, "job-retry")).toBe(true);
		expect(await reopened.markRunning(retry!, "job-retry")).toBe(true);
		expect(await reopened.markFailed(retry!)).toBe(true);
		expect(await reopened.getReservationState(intent)).toBe("failed");
		expect(await reopened.reserveIntent(intent)).toBeUndefined();
	});
});
