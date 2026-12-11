import * as crypto from "node:crypto";
import * as path from "node:path";
import { sessionVoyageDir } from "./session-layout";
import { writeGuardedJsonAtomic } from "./state-writer";

export interface VoyageCompletionAdmissionReference {
	admissionId: string;
	inputDigest: string;
	payloadDigest: string;
	sourceSnapshotHash: string;
}

export interface VoyageCompletionAdmission extends VoyageCompletionAdmissionReference {
	schemaVersion: 1;
	goalId: string;
	stateRevision: number;
	payload: Record<string, unknown>;
}

interface VoyageCompletionAdmissionFile extends VoyageCompletionAdmission {
	byGoal?: Record<string, VoyageCompletionAdmission>;
}

function parseAdmissionEntry(raw: unknown): VoyageCompletionAdmission | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const value = raw as Partial<VoyageCompletionAdmission>;
	if (
		value.schemaVersion !== 1 ||
		typeof value.admissionId !== "string" ||
		typeof value.goalId !== "string" ||
		typeof value.stateRevision !== "number" ||
		typeof value.inputDigest !== "string" ||
		typeof value.payloadDigest !== "string" ||
		typeof value.sourceSnapshotHash !== "string" ||
		!value.payload ||
		typeof value.payload !== "object" ||
		Array.isArray(value.payload) ||
		voyageCompletionAdmissionDigest(value.payload) !== value.payloadDigest
	)
		return null;
	return {
		schemaVersion: 1,
		admissionId: value.admissionId,
		goalId: value.goalId,
		stateRevision: value.stateRevision,
		inputDigest: value.inputDigest,
		payloadDigest: value.payloadDigest,
		sourceSnapshotHash: value.sourceSnapshotHash,
		payload: value.payload,
	};
}

function stable(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stable);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, child]) => [key, stable(child)]),
	);
}

export function voyageCompletionAdmissionDigest(value: unknown): string {
	return crypto
		.createHash("sha256")
		.update(JSON.stringify(stable(value)))
		.digest("hex");
}

export function voyageCompletionAdmissionPath(cwd: string, sessionId: string): string {
	return path.join(sessionVoyageDir(cwd, sessionId), "completion-admission.json");
}

async function readExistingAdmissionByGoal(
	cwd: string,
	sessionId: string,
): Promise<Record<string, VoyageCompletionAdmission>> {
	try {
		const raw = (await Bun.file(
			voyageCompletionAdmissionPath(cwd, sessionId),
		).json()) as Partial<VoyageCompletionAdmissionFile>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		const byGoal: Record<string, VoyageCompletionAdmission> = {};
		const top = parseAdmissionEntry(raw);
		if (top) byGoal[top.goalId] = top;
		if (raw.byGoal && typeof raw.byGoal === "object" && !Array.isArray(raw.byGoal)) {
			for (const [key, candidate] of Object.entries(raw.byGoal)) {
				const parsed = parseAdmissionEntry(candidate);
				if (parsed && parsed.goalId === key) byGoal[key] = parsed;
			}
		}
		return byGoal;
	} catch {
		return {};
	}
}

export async function writeVoyageCompletionAdmission(input: {
	cwd: string;
	sessionId: string;
	goalId: string;
	stateRevision: number;
	sourceSnapshotHash: string;
	input: Record<string, unknown>;
	payload: Record<string, unknown>;
}): Promise<VoyageCompletionAdmission> {
	const payloadDigest = voyageCompletionAdmissionDigest(input.payload);
	const admission: VoyageCompletionAdmission = {
		schemaVersion: 1,
		admissionId: crypto.randomUUID(),
		goalId: input.goalId,
		stateRevision: input.stateRevision,
		inputDigest: voyageCompletionAdmissionDigest(input.input),
		payloadDigest,
		sourceSnapshotHash: input.sourceSnapshotHash,
		payload: input.payload,
	};
	const byGoal = await readExistingAdmissionByGoal(input.cwd, input.sessionId);
	byGoal[admission.goalId] = admission;
	const document: VoyageCompletionAdmissionFile = { ...admission, byGoal };
	await writeGuardedJsonAtomic(voyageCompletionAdmissionPath(input.cwd, input.sessionId), document, {
		cwd: input.cwd,
		policy: "source",
		audit: { category: "state", verb: "completion-admission", owner: "skc-runtime", sessionId: input.sessionId },
	});
	return admission;
}

export async function readVoyageCompletionAdmission(
	cwd: string,
	sessionId: string,
	goalId?: string,
): Promise<VoyageCompletionAdmission | null> {
	try {
		const raw = (await Bun.file(
			voyageCompletionAdmissionPath(cwd, sessionId),
		).json()) as Partial<VoyageCompletionAdmissionFile>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const top = parseAdmissionEntry(raw);
		if (!goalId) return top;
		if (top && top.goalId === goalId) return top;
		if (raw.byGoal && typeof raw.byGoal === "object" && !Array.isArray(raw.byGoal)) {
			const entry = parseAdmissionEntry(raw.byGoal[goalId]);
			if (entry && entry.goalId === goalId) return entry;
		}
		return null;
	} catch {
		return null;
	}
}

export function sameVoyageCompletionAdmission(
	admission: VoyageCompletionAdmission,
	reference: VoyageCompletionAdmissionReference | undefined,
): boolean {
	return Boolean(
		reference &&
			admission.admissionId === reference.admissionId &&
			admission.inputDigest === reference.inputDigest &&
			admission.payloadDigest === reference.payloadDigest &&
			admission.sourceSnapshotHash === reference.sourceSnapshotHash,
	);
}
