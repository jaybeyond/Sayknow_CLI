import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sessionVoyageDir } from "../skc-runtime/session-layout";

const SCHEMA = "ExecutorVoyageReceiptV1" as const;
const HEX = /^[a-f0-9]{64}$/;

export interface VoyageProofTuple {
	worktreeRoot: string;
	commonDir: string;
	sessionId: string;
	boundaryId: string;
	generation: string;
	laneRole: "criticReview" | "executorQa";
	laneId: string;
	receiptId: string;
}

export interface VoyageProofIntentV1 {
	schemaVersion: 1;
	tuple: VoyageProofTuple;
	sourceHash: string;
	scopeHash: string;
	contractHash: string;
	semanticContractDigest: string;
}

export interface VoyageProofOutput {
	output: Uint8Array;
	metadata: Uint8Array;
}

export interface VoyageProofAttempt {
	intent: VoyageProofIntentV1;
	output: VoyageProofOutput;
	process: { exitCode: number; terminal: "success" | "failure" };
	semantic: unknown;
}
export interface VoyageProofReservation {
	tupleDigest: string;
	intentDigest: string;
	attemptId: string;
	state: "reserved" | "start-bound" | "running" | "released" | "failed";
	jobId?: string;
	executionId?: string;
	ownerPid?: number;
}

interface VoyageProofReservationRecord extends VoyageProofReservation {
	schemaVersion: 1;
}

export interface ExecutorVoyageReceiptV1 {
	schemaVersion: typeof SCHEMA;
	tuple: VoyageProofTuple;
	intentDigest: string;
	outputGenerationFile: string;
	outputSizeBytes: number;
	outputSha256: string;
	metadataGenerationFile: string;
	metadataSizeBytes: number;
	metadataSha256: string;
	process: VoyageProofAttempt["process"];
	semanticDigest: string;
}

export type VoyageProofPublication =
	| {
			status: "published" | "idempotent";
			tupleDigest: string;
			attemptDigest: string;
			receipt: ExecutorVoyageReceiptV1;
	  }
	| { status: "conflicted"; tupleDigest: string; attemptDigest: string; reason: "divergent_attempt" };

export type VoyageProofResolution =
	| { ok: true; receipt: ExecutorVoyageReceiptV1; tupleDigest: string; attemptDigest: string }
	| {
			ok: false;
			code:
				| "missing_intent"
				| "intent_mismatch"
				| "missing_receipt"
				| "invalid_receipt"
				| "conflicted"
				| "invalid_candidate"
				| "missing_generation"
				| "generation_mismatch"
				| "busy";
	  };

interface CandidateRecord {
	schemaVersion: 1;
	tupleDigest: string;
	attemptDigest: string;
	canonicalPayload: string;
	receipt: ExecutorVoyageReceiptV1;
}

function sha256(value: Uint8Array | string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Stable JSON is the receipt wire format; do not add non-proof envelope fields here. */
export function canonicalVoyageProofTuple(tuple: VoyageProofTuple): string {
	return JSON.stringify({
		worktreeRoot: tuple.worktreeRoot,
		commonDir: tuple.commonDir,
		sessionId: tuple.sessionId,
		boundaryId: tuple.boundaryId,
		generation: tuple.generation,
		laneRole: tuple.laneRole,
		laneId: tuple.laneId,
		receiptId: tuple.receiptId,
	});
}

export function voyageProofTupleDigest(tuple: VoyageProofTuple): string {
	return sha256(canonicalVoyageProofTuple(tuple));
}

export function canonicalVoyageProofIntent(intent: VoyageProofIntentV1): string {
	return JSON.stringify({
		schemaVersion: intent.schemaVersion,
		tuple: JSON.parse(canonicalVoyageProofTuple(intent.tuple)),
		sourceHash: intent.sourceHash,
		scopeHash: intent.scopeHash,
		contractHash: intent.contractHash,
		semanticContractDigest: intent.semanticContractDigest,
	});
}

export function voyageProofIntentDigest(intent: VoyageProofIntentV1): string {
	return sha256(canonicalVoyageProofIntent(intent));
}

export function voyageProofOutputGenerationFile(tupleDigest: string, outputDigest: string): string {
	assertDigest(tupleDigest);
	assertDigest(outputDigest);
	return `outputs/${tupleDigest}-${outputDigest}.output`;
}

function receiptPayload(receipt: ExecutorVoyageReceiptV1): string {
	return JSON.stringify({
		schemaVersion: receipt.schemaVersion,
		tuple: JSON.parse(canonicalVoyageProofTuple(receipt.tuple)),
		intentDigest: receipt.intentDigest,
		outputGenerationFile: receipt.outputGenerationFile,
		outputSizeBytes: receipt.outputSizeBytes,
		outputSha256: receipt.outputSha256,
		metadataGenerationFile: receipt.metadataGenerationFile,
		metadataSizeBytes: receipt.metadataSizeBytes,
		metadataSha256: receipt.metadataSha256,
		process: receipt.process,
		semanticDigest: receipt.semanticDigest,
	});
}

export function canonicalExecutorVoyageReceipt(receipt: ExecutorVoyageReceiptV1): string {
	return receiptPayload(receipt);
}

export function executorVoyageReceiptDigest(receipt: ExecutorVoyageReceiptV1): string {
	return sha256(receiptPayload(receipt));
}

function assertDigest(value: string): void {
	if (!HEX.test(value)) throw new Error("invalid proof digest");
}

function assertTuple(tuple: VoyageProofTuple): void {
	if (!tuple || (tuple.laneRole !== "criticReview" && tuple.laneRole !== "executorQa"))
		throw new Error("invalid proof tuple");
	for (const value of Object.values(tuple))
		if (typeof value !== "string" || value.length === 0 || value.includes("\0"))
			throw new Error("invalid proof tuple");
}

function assertIntent(intent: VoyageProofIntentV1): void {
	if (intent.schemaVersion !== 1) throw new Error("invalid proof intent");
	assertTuple(intent.tuple);
	for (const digest of [intent.sourceHash, intent.scopeHash, intent.contractHash, intent.semanticContractDigest])
		assertDigest(digest);
}

async function writeNoClobber(file: string, content: Uint8Array | string): Promise<boolean> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(file, "wx", 0o600);
		await handle.writeFile(content);
		await handle.sync();
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		await handle?.close();
	}
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function readJson(file: string): Promise<unknown | undefined> {
	try {
		return JSON.parse(await fs.readFile(file, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * Executor-owned durable receipt storage. The root is derived only from cwd and
 * the resolved session id; no caller-supplied artifact or receipt path exists.
 */
export class VoyageProofStore {
	readonly root: string;

	private constructor(root: string) {
		this.root = root;
	}

	static open(input: { cwd: string; sessionId: string }): VoyageProofStore {
		if (!input.cwd || !input.sessionId) throw new Error("cwd and sessionId are required");
		return new VoyageProofStore(
			path.join(sessionVoyageDir(path.resolve(input.cwd), input.sessionId), "executor-receipts", "v1"),
		);
	}

	async persistIntent(intent: VoyageProofIntentV1): Promise<{ tupleDigest: string; intentDigest: string }> {
		assertIntent(intent);
		const tupleDigest = voyageProofTupleDigest(intent.tuple);
		const canonical = canonicalVoyageProofIntent(intent);
		const intentDigest = sha256(canonical);
		const file = path.join(this.root, "intents", `${tupleDigest}.intent.json`);
		const created = await writeNoClobber(
			file,
			JSON.stringify({ schemaVersion: 1, intentDigest, canonicalIntent: canonical }),
		);
		if (!created) {
			const existing = await readJson(file);
			if (!isRecord(existing) || existing.intentDigest !== intentDigest || existing.canonicalIntent !== canonical)
				throw new Error("proof intent already exists with different content");
		}
		return { tupleDigest, intentDigest };
	}
	async reserveIntent(intent: VoyageProofIntentV1): Promise<VoyageProofReservation | undefined> {
		assertIntent(intent);
		const tupleDigest = voyageProofTupleDigest(intent.tuple);
		const canonicalIntent = canonicalVoyageProofIntent(intent);
		const intentDigest = sha256(canonicalIntent);
		const issued = await readJson(path.join(this.root, "intents", `${tupleDigest}.intent.json`));
		if (!isRecord(issued) || issued.intentDigest !== intentDigest || issued.canonicalIntent !== canonicalIntent)
			throw new Error("cannot reserve an unissued verification intent");
		return await this.withTupleLock(tupleDigest, async () => {
			const file = this.reservationFile(tupleDigest);
			const current = await this.readReservation(file);
			// A bound owner is never reclaimed: liveness is not available at this layer.
			if (current && current.state !== "released") return undefined;
			const reservation: VoyageProofReservationRecord = {
				schemaVersion: 1,
				tupleDigest,
				intentDigest,
				attemptId: randomUUID(),
				state: "reserved",
				ownerPid: process.pid,
			};
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, JSON.stringify(reservation), "utf8");
			await this.auditReservation(reservation, "reserved");
			return reservation;
		});
	}

	async bindStart(reservation: VoyageProofReservation, jobId: string): Promise<boolean> {
		if (!jobId) throw new Error("job id is required");
		return await this.transitionReservation(reservation, current => {
			if (current.state === "start-bound" && current.jobId === jobId) return current;
			if (current.state !== "reserved") return undefined;
			return { ...current, state: "start-bound", jobId };
		});
	}

	async markRunning(reservation: VoyageProofReservation, executionId: string): Promise<boolean> {
		if (!executionId) throw new Error("execution id is required");
		return await this.transitionReservation(reservation, current => {
			if (current.state === "running" && current.executionId === executionId) return current;
			if (current.state !== "start-bound" || current.jobId !== executionId) return undefined;
			return { ...current, state: "running", executionId };
		});
	}

	async releasePreStart(reservation: VoyageProofReservation): Promise<boolean> {
		return await this.transitionReservation(reservation, current => {
			if (current.state === "released") return current;
			if (current.state !== "reserved" && current.state !== "start-bound") return undefined;
			return { ...current, state: "released" };
		});
	}

	async markFailed(reservation: VoyageProofReservation): Promise<boolean> {
		return await this.transitionReservation(reservation, current => {
			if (current.state === "failed") return current;
			if (current.state !== "reserved" && current.state !== "start-bound" && current.state !== "running")
				return undefined;
			return { ...current, state: "failed" };
		});
	}

	async getReservationState(intent: VoyageProofIntentV1): Promise<VoyageProofReservation["state"] | undefined> {
		const tupleDigest = voyageProofTupleDigest(intent.tuple);
		const reservation = await this.readReservation(this.reservationFile(tupleDigest));
		if (!reservation || reservation.intentDigest !== voyageProofIntentDigest(intent)) return undefined;
		return reservation.state;
	}

	/** Recovery may release only an unbound reservation; bound owners fail closed. */
	async reconcile(intent: VoyageProofIntentV1): Promise<boolean> {
		const tupleDigest = voyageProofTupleDigest(intent.tuple);
		const reservation = await this.readReservation(this.reservationFile(tupleDigest));
		if (reservation?.state !== "reserved") return false;
		return await this.releasePreStart(reservation);
	}

	/** Automatically release an unbound reservation only when its creator process is gone. */
	async reconcileDeadOwner(intent: VoyageProofIntentV1): Promise<boolean> {
		const tupleDigest = voyageProofTupleDigest(intent.tuple);
		const reservation = await this.readReservation(this.reservationFile(tupleDigest));
		if (
			reservation?.state !== "reserved" ||
			reservation.ownerPid === undefined ||
			reservation.ownerPid === process.pid ||
			isProcessAlive(reservation.ownerPid)
		)
			return false;
		return await this.releasePreStart(reservation);
	}

	private reservationFile(tupleDigest: string): string {
		return path.join(this.root, "reservations", `${tupleDigest}.json`);
	}

	private async readReservation(file: string): Promise<VoyageProofReservationRecord | undefined> {
		const value = await readJson(file);
		if (!value) return undefined;
		if (
			!isRecord(value) ||
			value.schemaVersion !== 1 ||
			typeof value.tupleDigest !== "string" ||
			typeof value.intentDigest !== "string" ||
			typeof value.attemptId !== "string" ||
			(value.state !== "reserved" &&
				value.state !== "start-bound" &&
				value.state !== "running" &&
				value.state !== "released" &&
				value.state !== "failed") ||
			(value.jobId !== undefined && typeof value.jobId !== "string") ||
			(value.executionId !== undefined && typeof value.executionId !== "string") ||
			(value.ownerPid !== undefined && typeof value.ownerPid !== "number")
		)
			throw new Error("invalid proof reservation");
		return {
			schemaVersion: 1,
			tupleDigest: value.tupleDigest,
			intentDigest: value.intentDigest,
			attemptId: value.attemptId,
			state: value.state,
			...(value.jobId === undefined ? {} : { jobId: value.jobId }),
			...(value.executionId === undefined ? {} : { executionId: value.executionId }),
			...(value.ownerPid === undefined ? {} : { ownerPid: value.ownerPid }),
		};
	}

	private async transitionReservation(
		reservation: VoyageProofReservation,
		transition: (current: VoyageProofReservationRecord) => VoyageProofReservationRecord | undefined,
	): Promise<boolean> {
		return await this.withTupleLock(reservation.tupleDigest, async () => {
			const file = this.reservationFile(reservation.tupleDigest);
			const current = await this.readReservation(file);
			if (
				!current ||
				current.intentDigest !== reservation.intentDigest ||
				current.attemptId !== reservation.attemptId
			)
				return false;
			const next = transition(current);
			if (!next) return false;
			await fs.writeFile(file, JSON.stringify(next), "utf8");
			if (next.state !== current.state) await this.auditReservation(next, next.state);
			return true;
		});
	}

	private async auditReservation(reservation: VoyageProofReservationRecord, event: string): Promise<void> {
		await writeNoClobber(
			path.join(this.root, "reservation-audit", reservation.tupleDigest, `${reservation.attemptId}-${event}.json`),
			JSON.stringify({ schemaVersion: 1, event, reservation }),
		);
	}

	/** Backward-compatible single-shot claim. New scheduling must use reserveIntent(). */
	async claimIntent(intent: VoyageProofIntentV1): Promise<boolean> {
		return (await this.reserveIntent(intent)) !== undefined;
	}
	async publishAttempt(attempt: VoyageProofAttempt): Promise<VoyageProofPublication> {
		assertIntent(attempt.intent);
		const tupleDigest = voyageProofTupleDigest(attempt.intent.tuple);
		const canonicalIntent = canonicalVoyageProofIntent(attempt.intent);
		const intentDigest = sha256(canonicalIntent);
		const issued = await readJson(path.join(this.root, "intents", `${tupleDigest}.intent.json`));
		if (!isRecord(issued) || issued.intentDigest !== intentDigest || issued.canonicalIntent !== canonicalIntent) {
			throw new Error("proof attempt does not match a pre-issued intent");
		}
		const outputSha256 = sha256(attempt.output.output);
		const metadataSha256 = sha256(attempt.output.metadata);
		const semanticJson = JSON.stringify(attempt.semantic);
		if (typeof semanticJson !== "string") throw new Error("semantic projection must be JSON");
		const outputGenerationFile = voyageProofOutputGenerationFile(tupleDigest, outputSha256);
		const metadataGenerationFile = `outputs/${tupleDigest}-${metadataSha256}.metadata`;
		const receipt: ExecutorVoyageReceiptV1 = {
			schemaVersion: SCHEMA,
			tuple: attempt.intent.tuple,
			intentDigest,
			outputGenerationFile,
			outputSizeBytes: attempt.output.output.byteLength,
			outputSha256,
			metadataGenerationFile,
			metadataSizeBytes: attempt.output.metadata.byteLength,
			metadataSha256,
			process: attempt.process,
			semanticDigest: sha256(semanticJson),
		};
		const canonicalPayload = canonicalExecutorVoyageReceipt(receipt);
		const attemptDigest = sha256(canonicalPayload);
		return await this.withTupleLock(tupleDigest, async () => {
			// Write-ahead: candidate exists before winner comparison or output publication.
			await writeNoClobber(
				path.join(this.root, "candidates", tupleDigest, `${attemptDigest}.candidate.json`),
				JSON.stringify({
					schemaVersion: 1,
					tupleDigest,
					attemptDigest,
					canonicalPayload,
					receipt,
				} satisfies CandidateRecord),
			);
			const candidates = await this.validCandidates(tupleDigest);
			if (candidates.some(candidate => candidate.attemptDigest !== attemptDigest)) {
				await this.writeConflict(
					tupleDigest,
					attemptDigest,
					candidates.map(candidate => candidate.attemptDigest),
				);
				return { status: "conflicted", tupleDigest, attemptDigest, reason: "divergent_attempt" };
			}
			await writeNoClobber(path.join(this.root, outputGenerationFile), attempt.output.output);
			await writeNoClobber(path.join(this.root, metadataGenerationFile), attempt.output.metadata);
			const winner = path.join(this.root, "receipts", `${tupleDigest}.receipt.json`);
			const created = await writeNoClobber(
				winner,
				JSON.stringify({ schemaVersion: 1, attemptDigest, canonicalPayload, receipt }),
			);
			if (!created) {
				const existing = await this.loadWinner(tupleDigest);
				if (!existing || existing.attemptDigest !== attemptDigest) {
					await this.writeConflict(
						tupleDigest,
						attemptDigest,
						existing ? [existing.attemptDigest, attemptDigest] : [attemptDigest],
					);
					return { status: "conflicted", tupleDigest, attemptDigest, reason: "divergent_attempt" };
				}
				return { status: "idempotent", tupleDigest, attemptDigest, receipt };
			}
			return { status: "published", tupleDigest, attemptDigest, receipt };
		});
	}

	async resolve(intent: VoyageProofIntentV1): Promise<VoyageProofResolution> {
		try {
			assertIntent(intent);
		} catch {
			return { ok: false, code: "intent_mismatch" };
		}
		const tupleDigest = voyageProofTupleDigest(intent.tuple);
		try {
			return await this.withTupleLock(tupleDigest, async () => {
				const persisted = await readJson(path.join(this.root, "intents", `${tupleDigest}.intent.json`));
				if (!persisted) return { ok: false, code: "missing_intent" };
				const canonicalIntent = canonicalVoyageProofIntent(intent);
				if (
					!isRecord(persisted) ||
					persisted.canonicalIntent !== canonicalIntent ||
					persisted.intentDigest !== sha256(canonicalIntent)
				)
					return { ok: false, code: "intent_mismatch" };
				const candidates = await this.validCandidates(tupleDigest);
				if (candidates.length === 0) return { ok: false, code: "missing_receipt" };
				if (
					candidates.some(candidate => candidate.attemptDigest !== candidates[0]!.attemptDigest) ||
					(await this.hasConflict(tupleDigest))
				)
					return { ok: false, code: "conflicted" };
				const winner = await this.loadWinner(tupleDigest);
				if (!winner) return { ok: false, code: "missing_receipt" };
				if (
					winner.attemptDigest !== candidates[0]!.attemptDigest ||
					!sameReceipt(winner.receipt, candidates[0]!.receipt) ||
					canonicalVoyageProofTuple(winner.receipt.tuple) !== canonicalVoyageProofTuple(intent.tuple) ||
					winner.receipt.intentDigest !== sha256(canonicalIntent)
				)
					return { ok: false, code: "invalid_receipt" };
				if (!(await this.verifyPins(winner.receipt))) return { ok: false, code: "generation_mismatch" };
				// The lock fences candidate/marker inspection through pin validation.
				const rechecked = await this.validCandidates(tupleDigest);
				if (
					rechecked.length !== 1 ||
					rechecked[0]!.attemptDigest !== winner.attemptDigest ||
					(await this.hasConflict(tupleDigest))
				)
					return { ok: false, code: "conflicted" };
				return { ok: true, receipt: winner.receipt, tupleDigest, attemptDigest: winner.attemptDigest };
			});
		} catch (error) {
			if ((error as Error).message === "proof store busy") return { ok: false, code: "busy" };
			return { ok: false, code: "invalid_candidate" };
		}
	}

	private async validCandidates(tupleDigest: string): Promise<CandidateRecord[]> {
		const dir = path.join(this.root, "candidates", tupleDigest);
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const records: CandidateRecord[] = [];
		for (const name of names.sort()) {
			if (!/^[a-f0-9]{64}\.candidate\.json$/.test(name)) continue;
			const value = await readJson(path.join(dir, name));
			if (
				!isCandidate(value, tupleDigest) ||
				voyageProofTupleDigest(value.receipt.tuple) !== tupleDigest ||
				sha256(value.canonicalPayload) !== value.attemptDigest ||
				canonicalExecutorVoyageReceipt(value.receipt) !== value.canonicalPayload
			)
				throw new Error("invalid candidate");
			records.push(value);
		}
		return records;
	}

	private async loadWinner(
		tupleDigest: string,
	): Promise<{ attemptDigest: string; receipt: ExecutorVoyageReceiptV1 } | undefined> {
		const value = await readJson(path.join(this.root, "receipts", `${tupleDigest}.receipt.json`));
		if (!value) return undefined;
		if (
			!isRecord(value) ||
			typeof value.attemptDigest !== "string" ||
			!isReceipt(value.receipt) ||
			value.canonicalPayload !== canonicalExecutorVoyageReceipt(value.receipt) ||
			value.attemptDigest !== sha256(value.canonicalPayload)
		)
			throw new Error("invalid receipt");
		return { attemptDigest: value.attemptDigest, receipt: value.receipt };
	}

	private async verifyPins(receipt: ExecutorVoyageReceiptV1): Promise<boolean> {
		for (const [file, size, digest] of [
			[receipt.outputGenerationFile, receipt.outputSizeBytes, receipt.outputSha256],
			[receipt.metadataGenerationFile, receipt.metadataSizeBytes, receipt.metadataSha256],
		] as const) {
			if (!file.startsWith("outputs/") || file.includes("..")) return false;
			try {
				const bytes = await fs.readFile(path.join(this.root, file));
				if (bytes.byteLength !== size || sha256(bytes) !== digest) return false;
			} catch {
				return false;
			}
		}
		return true;
	}

	private async hasConflict(tupleDigest: string): Promise<boolean> {
		try {
			return (await fs.readdir(path.join(this.root, "conflicts", tupleDigest))).some(name => name.endsWith(".json"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}

	private async writeConflict(tupleDigest: string, attemptDigest: string, candidateDigests: string[]): Promise<void> {
		await writeNoClobber(
			path.join(this.root, "conflicts", tupleDigest, `${attemptDigest}-${randomUUID()}.json`),
			JSON.stringify({
				schemaVersion: 1,
				tupleDigest,
				attemptDigest,
				candidateDigests: [...new Set(candidateDigests)].sort(),
			}),
		);
	}

	private async withTupleLock<T>(tupleDigest: string, action: () => Promise<T>): Promise<T> {
		const lock = path.join(this.root, "locks", tupleDigest);
		await fs.mkdir(path.dirname(lock), { recursive: true });
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				await fs.mkdir(lock);
				try {
					return await action();
				} finally {
					await fs.rmdir(lock);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				await new Promise(resolve => setTimeout(resolve, 5));
			}
		}
		throw new Error("proof store busy");
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isReceipt(value: unknown): value is ExecutorVoyageReceiptV1 {
	return (
		isRecord(value) &&
		value.schemaVersion === SCHEMA &&
		isRecord(value.tuple) &&
		typeof value.intentDigest === "string" &&
		typeof value.outputGenerationFile === "string" &&
		typeof value.outputSizeBytes === "number" &&
		typeof value.outputSha256 === "string" &&
		typeof value.metadataGenerationFile === "string" &&
		typeof value.metadataSizeBytes === "number" &&
		typeof value.metadataSha256 === "string" &&
		isRecord(value.process) &&
		typeof value.semanticDigest === "string"
	);
}
function isCandidate(value: unknown, tupleDigest: string): value is CandidateRecord {
	return (
		isRecord(value) &&
		value.schemaVersion === 1 &&
		value.tupleDigest === tupleDigest &&
		typeof value.attemptDigest === "string" &&
		typeof value.canonicalPayload === "string" &&
		isReceipt(value.receipt)
	);
}
function sameReceipt(left: ExecutorVoyageReceiptV1, right: ExecutorVoyageReceiptV1): boolean {
	return canonicalExecutorVoyageReceipt(left) === canonicalExecutorVoyageReceipt(right);
}
