import { createHash } from "node:crypto";
import type { VoyageBoundarySnapshot, VoyageBoundarySnapshotRecord } from "./voyage-change-set";

export const VOYAGE_VERIFICATION_SCOPE_SCHEMA_VERSION = 1 as const;
/**
 * Terminal boundary completion can only consume immutable receipts produced by
 * the task executor. Voyage deliberately has no adapter for those receipts:
 * `TaskResultReceipt` is an in-memory presentation value and its `agent://`
 * output reference is not a durable, repository-bound provenance interface.
 *
 * A future adapter must resolve an executor-owned immutable receipt by ID and
 * verify, before returning it, the repository binding, frozen identity, lane
 * role, ordinary defensive review/test kind, output hash, and completion
 * status. Caller-supplied artifacts or lane results are not such provenance.
 */
export const VOYAGE_TASK_PROVENANCE_INTERFACE =
	"durable executor receipt resolver bound to repository, frozen identity, lane role, output hash, and completion status";

export function unavailableTerminalProvenanceMessage(): string {
	return `Voyage verification boundary cannot complete: ${VOYAGE_TASK_PROVENANCE_INTERFACE} is unavailable`;
}

export type VerificationScopeRole = "goal_owned" | "shared_runtime_test_config_dependency";
export type VerificationDependencyKind = "runtime" | "test" | "config";

export interface GoalOwnedVerificationScopeEntry {
	role: "goal_owned";
	goalId: string;
	paths: string[];
	surfaces: string[];
}

export interface SharedVerificationScopeEntry {
	role: "shared_runtime_test_config_dependency";
	dependentGoalIds: string[];
	dependencyKind: VerificationDependencyKind;
	paths: string[];
	surfaces: string[];
}

export type VerificationScopeEntry = GoalOwnedVerificationScopeEntry | SharedVerificationScopeEntry;

export interface VerificationScope {
	schemaVersion: typeof VOYAGE_VERIFICATION_SCOPE_SCHEMA_VERSION;
	objectFormat: "sha1" | "sha256";
	integrationBase: { ref: string; oid: string };
	entries: VerificationScopeEntry[];
}

export class VerificationScopeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerificationScopeError";
	}
}

function object(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new VerificationScopeError(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: string[], label: string): void {
	const actual = Object.keys(value).sort();
	const expected = [...keys].sort();
	if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
		throw new VerificationScopeError(`${label} has unsupported or missing fields`);
	}
}

function nonEmptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim() === "")
		throw new VerificationScopeError(`${label} must be a non-empty string`);
	return value;
}

function normalizedPath(value: unknown, label: string): string {
	const pathValue = nonEmptyString(value, label);
	if (
		pathValue !== pathValue.trim() ||
		pathValue.includes("\\") ||
		pathValue.includes("\0") ||
		pathValue.split("/").some(part => !part || part === "." || part === "..")
	) {
		throw new VerificationScopeError(`${label} must be a normalized repository-relative path`);
	}
	return pathValue;
}

function sortedUniqueStrings(
	value: unknown,
	label: string,
	parse: (value: unknown, label: string) => string,
): string[] {
	if (!Array.isArray(value) || value.length === 0)
		throw new VerificationScopeError(`${label} must be a non-empty array`);
	const values = value.map((item, index) => parse(item, `${label}[${index}]`));
	const unique = new Set(values);
	if (unique.size !== values.length) {
		throw new VerificationScopeError(`${label} must not contain duplicates`);
	}
	return [...unique].sort();
}

function fullOid(value: unknown, objectFormat: "sha1" | "sha256", label: string): string {
	const oid = nonEmptyString(value, label);
	const length = objectFormat === "sha1" ? 40 : 64;
	if (!new RegExp(`^[0-9a-f]{${length}}$`, "i").test(oid))
		throw new VerificationScopeError(`${label} must be a full ${objectFormat} object id`);
	return oid.toLowerCase();
}

/** Parse the closed, canonical v1 scope without inferring ownership from changes. */
export function parseVerificationScope(value: unknown): VerificationScope {
	const root = object(value, "verification scope");
	exactKeys(root, ["schemaVersion", "objectFormat", "integrationBase", "entries"], "verification scope");
	if (root.schemaVersion !== VOYAGE_VERIFICATION_SCOPE_SCHEMA_VERSION)
		throw new VerificationScopeError("verification scope schemaVersion must be 1");
	if (root.objectFormat !== "sha1" && root.objectFormat !== "sha256")
		throw new VerificationScopeError("verification scope objectFormat must be sha1 or sha256");
	const objectFormat = root.objectFormat;
	const integrationBase = object(root.integrationBase, "integrationBase");
	exactKeys(integrationBase, ["ref", "oid"], "integrationBase");
	const entriesRaw = root.entries;
	if (!Array.isArray(entriesRaw) || entriesRaw.length === 0)
		throw new VerificationScopeError("entries must be a non-empty array");
	const entries = entriesRaw.map((raw, index): VerificationScopeEntry => {
		const entry = object(raw, `entries[${index}]`);
		const role = entry.role;
		if (role === "goal_owned") {
			exactKeys(entry, ["role", "goalId", "paths", "surfaces"], `entries[${index}]`);
			return {
				role,
				goalId: nonEmptyString(entry.goalId, `entries[${index}].goalId`),
				paths: sortedUniqueStrings(entry.paths, `entries[${index}].paths`, normalizedPath),
				surfaces: sortedUniqueStrings(entry.surfaces, `entries[${index}].surfaces`, nonEmptyString),
			};
		}
		if (role === "shared_runtime_test_config_dependency") {
			exactKeys(entry, ["role", "dependentGoalIds", "dependencyKind", "paths", "surfaces"], `entries[${index}]`);
			if (entry.dependencyKind !== "runtime" && entry.dependencyKind !== "test" && entry.dependencyKind !== "config")
				throw new VerificationScopeError(`entries[${index}].dependencyKind is invalid`);
			return {
				role,
				dependentGoalIds: sortedUniqueStrings(
					entry.dependentGoalIds,
					`entries[${index}].dependentGoalIds`,
					nonEmptyString,
				),
				dependencyKind: entry.dependencyKind,
				paths: sortedUniqueStrings(entry.paths, `entries[${index}].paths`, normalizedPath),
				surfaces: sortedUniqueStrings(entry.surfaces, `entries[${index}].surfaces`, nonEmptyString),
			};
		}
		throw new VerificationScopeError(`entries[${index}].role is invalid`);
	});
	const seenPaths = new Set<string>();
	for (const entry of entries)
		for (const pathValue of entry.paths) {
			if (seenPaths.has(pathValue)) throw new VerificationScopeError(`path is owned more than once: ${pathValue}`);
			seenPaths.add(pathValue);
		}
	return {
		schemaVersion: 1,
		objectFormat,
		integrationBase: {
			ref: nonEmptyString(integrationBase.ref, "integrationBase.ref"),
			oid: fullOid(integrationBase.oid, objectFormat, "integrationBase.oid"),
		},
		entries,
	};
}

export function hashVerificationScope(scope: VerificationScope): string {
	return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

export function assertVerificationScopeGoals(scope: VerificationScope, goalIds: ReadonlySet<string>): void {
	const covered = new Set<string>();
	for (const entry of scope.entries) {
		const ids = entry.role === "goal_owned" ? [entry.goalId] : entry.dependentGoalIds;
		for (const id of ids) {
			if (!goalIds.has(id)) throw new VerificationScopeError(`Unknown verification scope goal: ${id}`);
			covered.add(id);
		}
	}
	for (const id of goalIds) {
		if (!covered.has(id)) throw new VerificationScopeError(`Verification scope does not cover goal: ${id}`);
	}
}

export function verificationPathsForGoal(
	scope: VerificationScope,
	goalId: string,
	affectedPaths: ReadonlySet<string>,
): string[] {
	return scope.entries
		.flatMap(entry => {
			if (entry.role === "goal_owned") return entry.goalId === goalId ? entry.paths : [];
			return entry.dependentGoalIds.includes(goalId) ? entry.paths.filter(file => affectedPaths.has(file)) : [];
		})
		.sort();
}

export function assertCommittedScopeCoverage(scope: VerificationScope, snapshot: VoyageBoundarySnapshot): void {
	const owned = new Set(scope.entries.flatMap(entry => entry.paths));
	const unowned = snapshot.committedPaths.filter(file => !owned.has(file));
	if (unowned.length > 0)
		throw new VerificationScopeError(`Unowned integration-base changes: ${JSON.stringify(unowned)}`);
}

export interface BoundaryInventory {
	initialExcludedEdits: string[];
}

export function inventoryInitialExcludedEdits(
	scope: VerificationScope,
	snapshot: VoyageBoundarySnapshot,
): BoundaryInventory {
	const owned = new Set(scope.entries.flatMap(entry => entry.paths));
	return { initialExcludedEdits: snapshot.changedPaths.filter(pathValue => !owned.has(pathValue)) };
}

export type BoundarySnapshotClassification =
	| { state: "unchanged" }
	| { state: "initial_out_of_scope"; paths: string[] }
	| { state: "source_stale"; paths: string[] }
	| { state: "modified_after_baseline"; paths: string[] };

function recordFingerprint(record: VoyageBoundarySnapshotRecord): string {
	return JSON.stringify(record);
}

/** Keep initial excluded edits distinct from any later source mutation. */
export function classifyBoundarySnapshot(
	scope: VerificationScope,
	baseline: VoyageBoundarySnapshot,
	current: VoyageBoundarySnapshot,
	inventory: BoundaryInventory,
): BoundarySnapshotClassification {
	if (baseline.sourceHash === current.sourceHash) {
		return inventory.initialExcludedEdits.length === 0
			? { state: "unchanged" }
			: { state: "initial_out_of_scope", paths: inventory.initialExcludedEdits };
	}
	const baselineRecords = new Map(baseline.records.map(record => [record.path, recordFingerprint(record)]));
	const currentRecords = new Map(current.records.map(record => [record.path, recordFingerprint(record)]));
	const baselineChanged = new Set(baseline.changedPaths);
	const currentChanged = new Set(current.changedPaths);
	const baselineCommitted = new Set(baseline.committedPaths);
	const currentCommitted = new Set(current.committedPaths);
	const changed = [
		...new Set([
			...baselineRecords.keys(),
			...currentRecords.keys(),
			...baselineChanged,
			...currentChanged,
			...baselineCommitted,
			...currentCommitted,
		]),
	]
		.filter(
			pathValue =>
				baselineRecords.get(pathValue) !== currentRecords.get(pathValue) ||
				baselineChanged.has(pathValue) !== currentChanged.has(pathValue) ||
				baselineCommitted.has(pathValue) !== currentCommitted.has(pathValue),
		)
		.sort();
	const owned = new Set(scope.entries.flatMap(entry => entry.paths));
	const outside = changed.filter(pathValue => !owned.has(pathValue));
	return outside.length > 0
		? { state: "modified_after_baseline", paths: outside }
		: { state: "source_stale", paths: changed };
}

export interface TerminalProof {
	generation: number;
	sourceHash: string;
	fullScope: boolean;
	reviewJoined: boolean;
	qaJoined: boolean;
}

export function hasFreshTerminalProof(
	proof: TerminalProof | undefined,
	currentSourceHash: string,
	generation: number,
): boolean {
	return Boolean(
		proof &&
			proof.generation === generation &&
			proof.sourceHash === currentSourceHash &&
			proof.fullScope &&
			proof.reviewJoined &&
			proof.qaJoined,
	);
}

export interface FrozenVerificationIdentity {
	readonly boundaryId: string;
	readonly generation: number;
	readonly sourceHash: string;
	readonly contractHash: string;
	readonly scopeHash: string;
}

export interface FrozenVerificationResult {
	identity: FrozenVerificationIdentity;
	status: "clean" | "blocked";
	artifactIds: readonly string[];
	findings?: readonly VerificationFinding[];
}

export interface VerificationFinding {
	key: string;
	summary: string;
	severity?: string;
}

export interface BoundedVerificationResult {
	review: FrozenVerificationResult;
	qa: FrozenVerificationResult;
	findings: readonly VerificationFinding[];
	rechecks: 0 | 1;
	escalated: boolean;
}

/** Collapse duplicate lane findings before the single permitted recheck. */
export function coalesceVerificationFindings(results: readonly FrozenVerificationResult[]): VerificationFinding[] {
	const findings = new Map<string, VerificationFinding>();
	for (const result of results) {
		for (const finding of result.findings ?? []) {
			if (
				typeof finding?.key !== "string" ||
				!finding.key.trim() ||
				typeof finding.summary !== "string" ||
				!finding.summary.trim() ||
				(typeof finding.severity !== "undefined" && typeof finding.severity !== "string")
			) {
				throw new VerificationScopeError("Verification finding is invalid");
			}
			const key = finding.key.trim();
			const normalized = {
				key,
				summary: finding.summary.trim(),
				...(finding.severity?.trim() ? { severity: finding.severity.trim() } : {}),
			};
			const existing = findings.get(key);
			if (existing && (existing.summary !== normalized.summary || existing.severity !== normalized.severity)) {
				throw new VerificationScopeError(`Verification finding ${key} conflicts across lanes`);
			}
			findings.set(key, normalized);
		}
	}
	return [...findings.values()].sort((left, right) => left.key.localeCompare(right.key));
}

export async function runBoundedFrozenVerificationChecks(input: {
	identity: FrozenVerificationIdentity;
	readCurrentIdentity: () => Promise<FrozenVerificationIdentity>;
	review: VerificationLane;
	qa: VerificationLane;
	recheck?: { review: VerificationLane; qa: VerificationLane };
}): Promise<BoundedVerificationResult> {
	const first = await runFrozenVerificationChecks(input);
	const firstFindings = coalesceVerificationFindings([first.review, first.qa]);
	if ((first.review.status === "clean" && first.qa.status === "clean") || !input.recheck) {
		return {
			...first,
			findings: firstFindings,
			rechecks: 0,
			escalated: first.review.status !== "clean" || first.qa.status !== "clean",
		};
	}
	const second = await runFrozenVerificationChecks({
		identity: input.identity,
		readCurrentIdentity: input.readCurrentIdentity,
		...input.recheck,
	});
	return {
		...second,
		findings: coalesceVerificationFindings([second.review, second.qa]),
		rechecks: 1,
		escalated: second.review.status !== "clean" || second.qa.status !== "clean",
	};
}

type VerificationLane = (identity: FrozenVerificationIdentity) => Promise<FrozenVerificationResult>;

function matchesVerificationIdentity(left: FrozenVerificationIdentity, right: FrozenVerificationIdentity): boolean {
	return (
		left.boundaryId === right.boundaryId &&
		left.generation === right.generation &&
		left.sourceHash === right.sourceHash &&
		left.contractHash === right.contractHash &&
		left.scopeHash === right.scopeHash
	);
}

/** Coordinate trusted, independent checks; never treats their results as a completion receipt. */
export async function runFrozenVerificationChecks(input: {
	identity: FrozenVerificationIdentity;
	readCurrentIdentity: () => Promise<FrozenVerificationIdentity>;
	review: VerificationLane;
	qa: VerificationLane;
}): Promise<{ review: FrozenVerificationResult; qa: FrozenVerificationResult }> {
	const frozen = Object.freeze({ ...input.identity });
	const assertCurrent = async () => {
		if (!matchesVerificationIdentity(frozen, await input.readCurrentIdentity())) {
			throw new VerificationScopeError("Frozen verification identity changed");
		}
	};
	await assertCurrent();
	const run = async (lane: VerificationLane) => {
		const result = await lane(frozen);
		if (
			!matchesVerificationIdentity(frozen, result.identity) ||
			!result.artifactIds.length ||
			result.artifactIds.some(id => !id.trim()) ||
			(result.status !== "clean" && result.status !== "blocked")
		) {
			throw new VerificationScopeError("Verification check did not return bound evidence");
		}
		return {
			...result,
			identity: frozen,
			artifactIds: [...result.artifactIds],
			...(result.findings ? { findings: coalesceVerificationFindings([result]) } : {}),
		};
	};
	const [review, qa] = await Promise.allSettled([run(input.review), run(input.qa)]);
	await assertCurrent();
	if (review.status === "rejected") throw review.reason;
	if (qa.status === "rejected") throw qa.reason;
	return { review: review.value, qa: qa.value };
}
