import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { canonicalVoyageProofIntent, type VoyageProofIntentV1, VoyageProofStore } from "../task/voyage-proof-store";

const HEX = /^[a-f0-9]{64}$/;

/** Versioned, closed contract shared by host intent issuance and terminal consumption. */
export function voyageTerminalProofContractHash(): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				version: 1,
				lanes: {
					criticReview: { outcome: "reviewOutcome", verdict: "OKAY", findingKeys: [] },
					executorQa: { outcome: "qaOutcome", passed: true, failedCheckKeys: [] },
				},
			}),
		)
		.digest("hex");
}

type LaneRole = "criticReview" | "executorQa";
type LedgerEvent = Record<string, unknown>;

function digest(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function issuedIntents(event: LedgerEvent): Map<LaneRole, VoyageProofIntentV1> | undefined {
	const pins = record(event.proofIntents);
	if (!pins || Object.keys(pins).length !== 2) return undefined;
	const result = new Map<LaneRole, VoyageProofIntentV1>();
	for (const role of ["criticReview", "executorQa"] as const) {
		const pin = record(pins[role]);
		const intent = pin?.intent as VoyageProofIntentV1 | undefined;
		if (
			!pin ||
			!intent ||
			typeof pin.intentDigest !== "string" ||
			digest(canonicalVoyageProofIntent(intent)) !== pin.intentDigest
		)
			return undefined;
		if (intent.tuple.laneRole !== role) return undefined;
		result.set(role, intent);
	}
	return result;
}

function semanticDigest(role: LaneRole, output: Uint8Array): string | undefined {
	let value: Record<string, unknown>;
	try {
		value = record(JSON.parse(new TextDecoder().decode(output)))!;
	} catch {
		return undefined;
	}
	if (!value) return undefined;
	if (role === "criticReview") {
		const outcome = record(value.reviewOutcome);
		if (
			!outcome ||
			outcome.verdict !== "OKAY" ||
			!Array.isArray(outcome.findingKeys) ||
			outcome.findingKeys.length !== 0
		)
			return undefined;
		return digest(JSON.stringify({ reviewOutcome: { verdict: outcome.verdict, findingKeys: outcome.findingKeys } }));
	}
	const outcome = record(value.qaOutcome);
	if (
		!outcome ||
		outcome.passed !== true ||
		!Array.isArray(outcome.failedCheckKeys) ||
		outcome.failedCheckKeys.length !== 0
	)
		return undefined;
	return digest(JSON.stringify({ qaOutcome: { passed: outcome.passed, failedCheckKeys: outcome.failedCheckKeys } }));
}

/**
 * Resolves exactly the host-issued review and QA intents for one frozen boundary.
 * This deliberately accepts no receipt identifiers or caller-provided outcomes.
 */
export async function resolveVoyageTerminalProof(input: {
	cwd: string;
	sessionId: string;
	boundaryId: string;
	worktreeRoot: string;
	commonDir: string;
	generation: number;
	sourceHash: string;
	scopeHash: string;
	contractHash: string;
	ledger: readonly LedgerEvent[];
}): Promise<{ ok: true } | { ok: false; reason: string }> {
	if (!HEX.test(input.sourceHash) || !HEX.test(input.scopeHash) || !HEX.test(input.contractHash))
		return { ok: false, reason: "frozen verification identity is invalid" };
	const matches = input.ledger.filter(
		event =>
			event.event === "boundary_verification_intents_issued" &&
			event.boundaryId === input.boundaryId &&
			event.generation === input.generation,
	);
	if (matches.length !== 1) return { ok: false, reason: "exactly one host-issued intent record is required" };
	const intents = issuedIntents(matches[0]!);
	if (!intents) return { ok: false, reason: "host-issued intent record is invalid" };
	const laneIds = new Set<string>();
	const receiptIds = new Set<string>();
	const store = VoyageProofStore.open({ cwd: input.cwd, sessionId: input.sessionId });
	for (const role of ["criticReview", "executorQa"] as const) {
		const intent = intents.get(role)!;
		if (
			intent.tuple.boundaryId !== input.boundaryId ||
			intent.tuple.generation !== String(input.generation) ||
			intent.tuple.sessionId !== input.sessionId ||
			intent.tuple.worktreeRoot !== input.worktreeRoot ||
			intent.tuple.commonDir !== input.commonDir ||
			intent.sourceHash !== input.sourceHash ||
			intent.scopeHash !== input.scopeHash ||
			intent.contractHash !== input.contractHash ||
			laneIds.has(intent.tuple.laneId) ||
			receiptIds.has(intent.tuple.receiptId)
		)
			return { ok: false, reason: "host-issued intents do not match frozen boundary" };
		laneIds.add(intent.tuple.laneId);
		receiptIds.add(intent.tuple.receiptId);
		const resolved = await store.resolve(intent);
		if (!resolved.ok) return { ok: false, reason: `durable ${role} proof is ${resolved.code}` };
		if (resolved.receipt.process.terminal !== "success" || resolved.receipt.process.exitCode !== 0)
			return { ok: false, reason: `durable ${role} process did not succeed` };
		try {
			const [output, metadata] = await Promise.all([
				fs.readFile(path.join(store.root, resolved.receipt.outputGenerationFile)),
				fs.readFile(path.join(store.root, resolved.receipt.metadataGenerationFile), "utf8"),
			]);
			const meta = record(JSON.parse(metadata));
			if (
				!meta ||
				meta.exitCode !== 0 ||
				meta.outputSha256 !== resolved.receipt.outputSha256 ||
				semanticDigest(role, output) !== resolved.receipt.semanticDigest
			)
				return { ok: false, reason: `durable ${role} output or metadata does not match its pin` };
		} catch {
			return { ok: false, reason: `durable ${role} output or metadata is unavailable` };
		}
	}
	return { ok: true };
}
