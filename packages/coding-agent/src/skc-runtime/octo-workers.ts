/** File-backed worker lifecycle, heartbeat, stale-claim recovery, and shutdown state. */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	SkcOctoConfig,
	SkcOctoLivenessRecoveryReason,
	SkcOctoLivenessRecoveryResult,
	SkcOctoPhase,
	SkcOctoRecoveredClaim,
	SkcOctoShutdownMode,
	SkcOctoSnapshot,
	SkcOctoWorker,
	SkcOctoWorkerLifecycle,
	SkcOctoWorkerLifecycleState,
	SkcWorkerStatusState,
	WorkerHeartbeatFile,
	WorkerStatusFile,
} from "./octo-runtime";
import type { SkcOctoTask, SkcOctoTaskClaim, SkcOctoTaskMutationCapability } from "./octo-store";
import {
	getSkcOctoTaskCompletionEvidenceFailure,
	isCanonicalPersistedSkcOctoTask,
	isCanonicalPersistedSkcOctoTaskClaim,
	isSkcOctoTaskCompletionVerified,
	normalizeSkcOctoTask,
} from "./octo-store";

export interface SkcOctoWorkerLifecycleContext {
	config: SkcOctoConfig;
	worker: SkcOctoWorker;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export interface SkcOctoWorkerRuntime {
	findOctoDir(octoName: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string>;
	readConfig(dir: string): Promise<SkcOctoConfig>;
	assertKnownWorker(config: SkcOctoConfig, worker: string): void;
	assertKnownParticipant(config: SkcOctoConfig, worker: string): void;
	findKnownWorker(config: SkcOctoConfig, worker: string): SkcOctoWorker;
	workerDir(dir: string, worker: string): string;
	readJson<T>(filePath: string): Promise<T | null>;
	writeJson(filePath: string, value: unknown): Promise<void>;
	appendEvent(
		dir: string,
		event: { type: string; worker?: string; task_id?: string; message: string; data?: Record<string, unknown> },
	): Promise<unknown>;
	now(): string;
	nowMs(): number;
	stableHash(value: string): string;
}

export interface SkcOctoWorkerOrchestrationRuntime extends SkcOctoWorkerRuntime {
	readTasks(dir: string): Promise<SkcOctoTask[]>;
	withTaskMutation<T>(dir: string, fn: (capability: SkcOctoTaskMutationCapability) => Promise<T>): Promise<T>;
	appendTelemetry(
		dir: string,
		event: { type: string; message: string; data?: Record<string, unknown> },
	): Promise<unknown>;
	paneBelongsToOctoTarget(config: SkcOctoConfig, paneId: string): boolean;
	parseDurationEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number;
	parseHeartbeatStaleMs(env: NodeJS.ProcessEnv): number;
	killWorkerPanes(config: SkcOctoConfig): void;
	removeCleanCreatedWorktrees(workers: SkcOctoWorker[]): Promise<void>;
	readMonitorSnapshot(dir: string): Promise<unknown>;
	hasPendingIntegration(dir: string, config: SkcOctoConfig, monitor: unknown): Promise<boolean>;
	writePhase(dir: string, phase: SkcOctoPhase): Promise<void>;
	readSnapshot(octoName: string, cwd: string, env: NodeJS.ProcessEnv): Promise<SkcOctoSnapshot>;
}

export function workerLifecycleContext(
	config: SkcOctoConfig,
	worker: SkcOctoWorker,
	cwd: string,
	env: NodeJS.ProcessEnv,
): SkcOctoWorkerLifecycleContext {
	return { config, worker, cwd, env };
}

const lifecyclePath = (runtime: SkcOctoWorkerRuntime, dir: string, worker: string) =>
	path.join(runtime.workerDir(dir, worker), "lifecycle.json");
const statusPath = (runtime: SkcOctoWorkerRuntime, dir: string, worker: string) =>
	path.join(runtime.workerDir(dir, worker), "status.json");
const heartbeatPath = (runtime: SkcOctoWorkerRuntime, dir: string, worker: string) =>
	path.join(runtime.workerDir(dir, worker), "heartbeat.json");

async function readRuntimeJson<T>(runtime: SkcOctoWorkerRuntime, filePath: string): Promise<T | null> {
	try {
		return await runtime.readJson<T>(filePath);
	} catch {
		// Mutable worker records are operator-visible state. Treat malformed records as absent
		// so continuation fails closed while liveness reconciliation can still recover claims.
		return null;
	}
}

export type SkcShutdownAuthority =
	| { state: "proven_absent" }
	| { state: "valid_present" }
	| { state: "invalid_or_unreadable" };

export function isSkcShutdownRequestRecord(value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.worker === "string" &&
		record.worker.length > 0 &&
		typeof record.requested_by === "string" &&
		record.requested_by.length > 0 &&
		typeof record.request_id === "string" &&
		record.request_id.length > 0 &&
		(record.mode === "graceful" || record.mode === "force" || record.mode === "abort") &&
		typeof record.requested_at === "string" &&
		Number.isFinite(Date.parse(record.requested_at))
	);
}

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Distinguishes a missing shutdown record from a present JSON `null` or invalid record. */
export async function readSkcShutdownAuthority(
	runtime: SkcOctoWorkerRuntime,
	filePath: string,
): Promise<SkcShutdownAuthority> {
	try {
		await fs.access(filePath);
	} catch (error) {
		if (isEnoent(error)) return { state: "proven_absent" };
		return { state: "invalid_or_unreadable" };
	}
	try {
		const value = await runtime.readJson<unknown>(filePath);
		return isSkcShutdownRequestRecord(value) ? { state: "valid_present" } : { state: "invalid_or_unreadable" };
	} catch {
		return { state: "invalid_or_unreadable" };
	}
}

export function parseSkcWorkerStatusState(value: unknown): SkcWorkerStatusState {
	return typeof value === "string" &&
		["idle", "working", "blocked", "done", "failed", "draining", "unknown"].includes(value)
		? (value as SkcWorkerStatusState)
		: "unknown";
}

export function lifecycleStateForWorkerStatus(status: SkcWorkerStatusState): SkcOctoWorkerLifecycleState {
	switch (status) {
		case "working":
			return "working";
		case "draining":
			return "draining";
		case "failed":
			return "failed";
		case "unknown":
			return "unknown";
		case "idle":
		case "blocked":
		case "done":
			return "ready";
	}
}

export async function readWorkerStatusFile(
	runtime: SkcOctoWorkerRuntime,
	dir: string,
	worker: string,
): Promise<WorkerStatusFile> {
	return (
		(await readRuntimeJson<WorkerStatusFile>(runtime, statusPath(runtime, dir, worker))) ?? {
			state: "unknown",
			updated_at: runtime.now(),
		}
	);
}

export async function readWorkerLifecycleRecord(
	runtime: SkcOctoWorkerRuntime,
	dir: string,
	worker: SkcOctoWorker,
): Promise<SkcOctoWorkerLifecycle> {
	const workerStatus = await readWorkerStatusFile(runtime, dir, worker.id);
	const heartbeat = await readRuntimeJson<WorkerHeartbeatFile>(runtime, heartbeatPath(runtime, dir, worker.id));
	const raw = await readRuntimeJson<Partial<SkcOctoWorkerLifecycle>>(runtime, lifecyclePath(runtime, dir, worker.id));
	const shutdownAck = await readRuntimeJson<Record<string, unknown>>(
		runtime,
		path.join(runtime.workerDir(dir, worker.id), "shutdown-ack.json"),
	);

	const lifecycle: SkcOctoWorkerLifecycle = {
		worker: worker.id,
		lifecycle_state: parseLifecycleState(raw?.lifecycle_state),
		worker_status_state: parseSkcWorkerStatusState(workerStatus.state),
		pane_id: worker.pane_id ?? raw?.pane_id,
		updated_at: raw?.updated_at ?? workerStatus.updated_at ?? runtime.now(),
	};
	if (typeof raw?.pid === "number") lifecycle.pid = raw.pid;
	else if (typeof heartbeat?.pid === "number") lifecycle.pid = heartbeat.pid;
	if (raw?.started_at) lifecycle.started_at = raw.started_at;
	if (raw?.stopped_at) lifecycle.stopped_at = raw.stopped_at;
	if (raw?.stop_reason) lifecycle.stop_reason = raw.stop_reason;
	if (raw?.shutdown_request_id) lifecycle.shutdown_request_id = raw.shutdown_request_id;
	if (raw?.shutdown_requested_at) lifecycle.shutdown_requested_at = raw.shutdown_requested_at;
	if (raw?.shutdown_mode === "graceful" || raw?.shutdown_mode === "force" || raw?.shutdown_mode === "abort")
		lifecycle.shutdown_mode = raw.shutdown_mode;
	if (typeof shutdownAck?.acknowledged_at === "string")
		lifecycle.shutdown_acknowledged_at = shutdownAck.acknowledged_at;
	if (typeof shutdownAck?.status === "string") lifecycle.shutdown_ack_status = shutdownAck.status;
	return lifecycle;
}

const parseLifecycleState = (value: unknown): SkcOctoWorkerLifecycleState =>
	typeof value === "string" &&
	["starting", "ready", "working", "draining", "stopped", "failed", "unknown"].includes(value)
		? (value as SkcOctoWorkerLifecycleState)
		: "unknown";

export async function readWorkerLifecycleById(
	runtime: SkcOctoWorkerRuntime,
	dir: string,
	config: SkcOctoConfig,
): Promise<Record<string, SkcOctoWorkerLifecycle>> {
	const records = await Promise.all(config.workers.map(worker => readWorkerLifecycleRecord(runtime, dir, worker)));
	return Object.fromEntries(records.map(record => [record.worker, record]));
}

export async function writeWorkerLifecycleRecord(
	runtime: SkcOctoWorkerRuntime,
	dir: string,
	worker: SkcOctoWorker,
	lifecycleState: SkcOctoWorkerLifecycleState,
	updates: Partial<SkcOctoWorkerLifecycle> = {},
): Promise<SkcOctoWorkerLifecycle> {
	const current = await readWorkerLifecycleRecord(runtime, dir, worker);
	const next: SkcOctoWorkerLifecycle = {
		...current,
		...updates,
		worker: worker.id,
		lifecycle_state: lifecycleState,
		worker_status_state: current.worker_status_state,
		pane_id: updates.pane_id ?? worker.pane_id ?? current.pane_id,
		updated_at: runtime.now(),
	};
	await runtime.writeJson(lifecyclePath(runtime, dir, worker.id), next);
	return next;
}

export async function writeWorkerLifecycleForConfig(
	runtime: SkcOctoWorkerRuntime,
	dir: string,
	config: SkcOctoConfig,
	lifecycleState: SkcOctoWorkerLifecycleState,
	updatesFor: (worker: SkcOctoWorker) => Partial<SkcOctoWorkerLifecycle> = () => ({}),
): Promise<Record<string, SkcOctoWorkerLifecycle>> {
	const records = await Promise.all(
		config.workers.map(worker =>
			writeWorkerLifecycleRecord(runtime, dir, worker, lifecycleState, updatesFor(worker)),
		),
	);
	return Object.fromEntries(records.map(record => [record.worker, record]));
}

export async function readSkcWorkerStatus(
	runtime: SkcOctoWorkerRuntime,
	octoName: string,
	worker: string,
	cwd = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<WorkerStatusFile> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	runtime.assertKnownWorker(await runtime.readConfig(dir), worker);
	return readWorkerStatusFile(runtime, dir, worker);
}

export async function updateSkcWorkerStatus(
	runtime: SkcOctoWorkerRuntime,
	octoName: string,
	worker: string,
	status: SkcWorkerStatusState,
	cwd = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
	currentTaskId?: string,
	reason?: string,
): Promise<WorkerStatusFile> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	const config = await runtime.readConfig(dir);
	const octoWorker = runtime.findKnownWorker(config, worker);
	const value: WorkerStatusFile = {
		state: status,
		...(currentTaskId ? { current_task_id: currentTaskId } : {}),
		...(reason?.trim() ? { reason: reason.trim() } : {}),
		updated_at: runtime.now(),
	};
	await runtime.writeJson(statusPath(runtime, dir, worker), value);
	const current = await readWorkerLifecycleRecord(runtime, dir, octoWorker);
	await writeWorkerLifecycleRecord(
		runtime,
		dir,
		octoWorker,
		current.lifecycle_state === "stopped" ? "stopped" : lifecycleStateForWorkerStatus(status),
	);
	await runtime.appendEvent(dir, {
		type: "worker_status_updated",
		worker,
		message: `Worker ${worker} reported ${status}`,
		data: { status, current_task_id: currentTaskId },
	});
	return value;
}

export async function readSkcWorkerHeartbeat(
	runtime: SkcOctoWorkerRuntime,
	octoName: string,
	worker: string,
	cwd = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<WorkerHeartbeatFile | null> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	runtime.assertKnownWorker(await runtime.readConfig(dir), worker);
	return readRuntimeJson<WorkerHeartbeatFile>(runtime, heartbeatPath(runtime, dir, worker));
}

export async function updateSkcWorkerHeartbeat(
	runtime: SkcOctoWorkerRuntime,
	octoName: string,
	worker: string,
	heartbeat: WorkerHeartbeatFile,
	cwd = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<WorkerHeartbeatFile> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	runtime.assertKnownWorker(await runtime.readConfig(dir), worker);
	const value = { ...heartbeat, last_turn_at: heartbeat.last_turn_at || runtime.now() };
	await runtime.writeJson(heartbeatPath(runtime, dir, worker), value);
	return value;
}

export async function writeSkcWorkerStartupAck(
	runtime: SkcOctoWorkerRuntime,
	octoName: string,
	worker: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	const octoWorker = runtime.findKnownWorker(await runtime.readConfig(dir), worker);
	const ack = {
		worker,
		pid: typeof input.pid === "number" ? input.pid : undefined,
		session: typeof input.session === "string" ? input.session : undefined,
		protocol_version: String(input.protocol_version ?? "1"),
		replacement_token: typeof input.replacement_token === "string" ? input.replacement_token : undefined,
		ack_at: runtime.now(),
	};
	await runtime.writeJson(path.join(runtime.workerDir(dir, worker), "startup-ack.json"), ack);
	await writeWorkerLifecycleRecord(runtime, dir, octoWorker, "ready", {
		pane_id: octoWorker.pane_id,
		pid: typeof input.pid === "number" ? input.pid : undefined,
		started_at: ack.ack_at,
	});
	await runtime.appendEvent(dir, {
		type: "worker_startup_ack",
		worker,
		message: `Worker ${worker} acknowledged startup`,
	});
	return ack;
}

export async function writeSkcShutdownRequest(
	runtime: SkcOctoWorkerRuntime,
	octoName: string,
	worker: string,
	requestedBy: string,
	cwd = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
	requestId: string,
	mode: SkcOctoShutdownMode = "graceful",
	requestedAt = runtime.now(),
): Promise<Record<string, unknown>> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	const config = await runtime.readConfig(dir);
	const octoWorker = runtime.findKnownWorker(config, worker);
	runtime.assertKnownParticipant(config, requestedBy);
	const value = { worker, requested_by: requestedBy, request_id: requestId, mode, requested_at: requestedAt };
	await runtime.writeJson(path.join(runtime.workerDir(dir, worker), "shutdown-request.json"), value);
	await writeWorkerLifecycleRecord(runtime, dir, octoWorker, "draining", {
		shutdown_request_id: requestId,
		shutdown_requested_at: requestedAt,
		shutdown_mode: mode,
	});
	await runtime.appendEvent(dir, {
		type: "worker_shutdown_requested",
		worker,
		message: `Worker ${worker} shutdown requested`,
		data: { requested_by: requestedBy, request_id: requestId, mode },
	});
	return value;
}

export async function readSkcShutdownAck(
	runtime: SkcOctoWorkerRuntime,
	octoName: string,
	worker: string,
	cwd = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown> | null> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	runtime.assertKnownWorker(await runtime.readConfig(dir), worker);
	return runtime.readJson<Record<string, unknown>>(path.join(runtime.workerDir(dir, worker), "shutdown-ack.json"));
}

function addRecoveryReason(reasons: SkcOctoLivenessRecoveryReason[], reason: SkcOctoLivenessRecoveryReason): void {
	if (!reasons.includes(reason)) reasons.push(reason);
}

function claimFromUnknown(value: unknown): SkcOctoTaskClaim | undefined {
	if (typeof value !== "object" || value == null) return undefined;
	const record = value as Record<string, unknown>;
	const owner = typeof record.owner === "string" ? record.owner : "";
	const token = typeof record.token === "string" ? record.token : "";
	const leasedUntil = typeof record.leased_until === "string" ? record.leased_until : "";
	return owner && token && leasedUntil ? { owner, token, leased_until: leasedUntil } : undefined;
}

async function hasCurrentContinuationClaimAuthority(
	runtime: SkcOctoWorkerOrchestrationRuntime,
	dir: string,
	worker: string,
	task: SkcOctoTask,
	claim: SkcOctoTaskClaim,
): Promise<boolean> {
	let canonicalClaim: unknown;
	let canonicalTask: unknown;
	try {
		canonicalClaim = await runtime.readJson<unknown>(path.join(dir, "claims", `${task.id}.json`));
		canonicalTask = await runtime.readJson<unknown>(path.join(dir, "tasks", `${task.id}.json`));
	} catch {
		return false;
	}
	if (!isCanonicalPersistedSkcOctoTaskClaim(canonicalClaim)) return false;
	if (
		canonicalClaim.owner !== claim.owner ||
		canonicalClaim.token !== claim.token ||
		canonicalClaim.leased_until !== claim.leased_until
	)
		return false;
	if (!isCanonicalPersistedSkcOctoTask(canonicalTask, task.id)) return false;
	return (
		canonicalTask.version === task.version &&
		canonicalTask.status === "in_progress" &&
		canonicalTask.owner === worker &&
		canonicalTask.assignee === worker &&
		canonicalTask.claim?.owner === canonicalClaim.owner &&
		canonicalTask.claim?.token === canonicalClaim.token &&
		canonicalTask.claim?.leased_until === canonicalClaim.leased_until
	);
}

function claimIsExpired(value: string | undefined, nowMs: number): boolean {
	if (!value) return false;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && timestamp <= nowMs;
}

async function livenessReasons(
	runtime: SkcOctoWorkerOrchestrationRuntime,
	dir: string,
	config: SkcOctoConfig,
	worker: SkcOctoWorker,
	env: NodeJS.ProcessEnv,
): Promise<SkcOctoLivenessRecoveryReason[]> {
	const reasons: SkcOctoLivenessRecoveryReason[] = [];
	const lifecycle = await readWorkerLifecycleRecord(runtime, dir, worker);
	const heartbeat = await readRuntimeJson<WorkerHeartbeatFile>(runtime, heartbeatPath(runtime, dir, worker.id));

	if (lifecycle.lifecycle_state === "failed") addRecoveryReason(reasons, "worker_lifecycle_failed");
	if (lifecycle.lifecycle_state === "stopped") addRecoveryReason(reasons, "worker_lifecycle_stopped");
	const staleMs = runtime.parseHeartbeatStaleMs(env);
	const heartbeatAt = Date.parse(heartbeat?.last_turn_at ?? worker.last_heartbeat);
	if (staleMs > 0 && Number.isFinite(heartbeatAt) && runtime.nowMs() - heartbeatAt >= staleMs)
		addRecoveryReason(reasons, "stale_heartbeat");
	if (
		!config.dry_run &&
		(!worker.pane_id?.startsWith("%") || !runtime.paneBelongsToOctoTarget(config, worker.pane_id))
	)
		addRecoveryReason(reasons, "missing_pane");
	return reasons;
}

function isValidRecordedWorkerStatus(status: WorkerStatusFile): boolean {
	return (
		typeof status === "object" &&
		status !== null &&
		["idle", "working", "blocked", "done", "failed", "draining", "unknown"].includes(status.state) &&
		typeof status.updated_at === "string" &&
		Number.isFinite(Date.parse(status.updated_at))
	);
}

function isContinuationLifecycleEligible(lifecycle: SkcOctoWorkerLifecycle, status: WorkerStatusFile): boolean {
	return (
		isValidRecordedWorkerStatus(status) &&
		(lifecycle.lifecycle_state === "ready" || lifecycle.lifecycle_state === "working") &&
		status.state !== "draining" &&
		status.state !== "failed" &&
		status.state !== "unknown"
	);
}

export const SKC_OCTO_CONTINUATION_PROMPT =
	"Continue only your current claimed SKC Octo task. Re-read current SKC Octo state; do not replay prior output; report status.";

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

export function skcContinuationReservationDigest(reservation: Record<string, unknown>): string {
	return createHash("sha256").update(canonicalJson(reservation)).digest("hex");
}

const reservationKeys = new Set([
	"schema_version",
	"incident_hash",
	"octo_name",
	"worker",
	"task_id",
	"owner",
	"claim_token",
	"task_version",
	"leased_until",
	"heartbeat_at",
	"pane_id",
	"tmux_target",
	"attempt",
	"reserved_at",
	"hold_until",
	"prompt_version",
	"prompt_sha256",
	"dispatch_protocol",
]);

export function isValidSkcContinuationReservation(
	value: unknown,
	incident: string,
	attempt: number,
	config: SkcOctoConfig,
	worker: string,
	task: SkcOctoTask,
	claim: SkcOctoTaskClaim,
	heartbeatAt: string,
	paneId: string,
): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	if (
		Object.keys(record).length !== reservationKeys.size ||
		Object.keys(record).some(key => !reservationKeys.has(key))
	)
		return false;
	const reservedAt = typeof record.reserved_at === "string" ? Date.parse(record.reserved_at) : Number.NaN;
	const holdUntil = typeof record.hold_until === "string" ? Date.parse(record.hold_until) : Number.NaN;
	const leaseUntil = Date.parse(claim.leased_until);
	return (
		record.schema_version === 1 &&
		record.incident_hash === incident &&
		record.octo_name === config.octo_name &&
		record.worker === worker &&
		record.task_id === task.id &&
		record.owner === claim.owner &&
		record.claim_token === claim.token &&
		record.task_version === task.version &&
		record.leased_until === claim.leased_until &&
		record.heartbeat_at === heartbeatAt &&
		record.pane_id === paneId &&
		record.tmux_target === config.tmux_target &&
		record.attempt === attempt &&
		record.prompt_version === 1 &&
		record.dispatch_protocol === "tmux_command_sequence_v1" &&
		record.prompt_sha256 === createHash("sha256").update(SKC_OCTO_CONTINUATION_PROMPT).digest("hex") &&
		Number.isFinite(reservedAt) &&
		Number.isFinite(holdUntil) &&
		Number.isFinite(leaseUntil) &&
		holdUntil - reservedAt === (attempt === 1 ? 30_000 : 120_000) &&
		leaseUntil >= holdUntil
	);
}

export function isValidSkcContinuationOutcome(
	value: unknown,
	reservation: Record<string, unknown>,
	incident: string,
	attempt: number,
): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const outcome = value as Record<string, unknown>;
	if (
		outcome.schema_version !== 1 ||
		outcome.incident_hash !== incident ||
		outcome.attempt !== attempt ||
		outcome.reservation_sha256 !== skcContinuationReservationDigest(reservation) ||
		typeof outcome.recorded_at !== "string" ||
		!Number.isFinite(Date.parse(outcome.recorded_at)) ||
		typeof outcome.reason !== "string" ||
		outcome.reason.length === 0 ||
		outcome.reason.length > 160
	)
		return false;
	const exit = outcome.tmux_exit_code;
	const error = outcome.tmux_error;
	const validError =
		typeof error === "object" &&
		error !== null &&
		Object.keys(error).length >= 2 &&
		Object.keys(error).length <= 3 &&
		Object.keys(error).every(key => key === "name" || key === "code" || key === "message") &&
		typeof (error as Record<string, unknown>).name === "string" &&
		typeof (error as Record<string, unknown>).message === "string" &&
		String((error as Record<string, unknown>).name).length > 0 &&
		String((error as Record<string, unknown>).message).length > 0 &&
		String((error as Record<string, unknown>).name).length <= 120 &&
		String((error as Record<string, unknown>).message).length <= 400 &&
		((error as Record<string, unknown>).code === undefined ||
			(typeof (error as Record<string, unknown>).code === "string" &&
				String((error as Record<string, unknown>).code).length > 0 &&
				String((error as Record<string, unknown>).code).length <= 120));
	const baseKeys = [
		"schema_version",
		"incident_hash",
		"attempt",
		"reservation_sha256",
		"recorded_at",
		"result",
		"reason",
	];
	const hasExactKeys = (keys: readonly string[]) =>
		Object.keys(outcome).length === keys.length && Object.keys(outcome).every(key => keys.includes(key));
	if (outcome.result === "sent") {
		const dispatchedAt = Date.parse(String(outcome.dispatched_at));
		const holdUntil = Date.parse(String(outcome.hold_until));
		const leaseUntil = Date.parse(String(reservation.leased_until));
		return (
			hasExactKeys([...baseKeys, "tmux_exit_code", "dispatched_at", "hold_until"]) &&
			outcome.reason === "tmux_sent" &&
			exit === 0 &&
			Number.isFinite(dispatchedAt) &&
			Number.isFinite(holdUntil) &&
			Number.isFinite(leaseUntil) &&
			holdUntil - dispatchedAt === (attempt === 1 ? 30_000 : 120_000) &&
			leaseUntil >= holdUntil
		);
	}
	if (outcome.result === "skipped")
		return (
			hasExactKeys(baseKeys) &&
			[
				"invalid_or_absent_running_phase",
				"invalid_pane_authority",
				"shutdown_requested",
				"invalid_shutdown_authority",
				"heartbeat_changed",
				"invalid_worker_lifecycle_or_status",
				"claim_changed",
				"invalid_or_expired_lease",
				"invalid_authority_inventory",
				"lease_does_not_cover_hold",
				"unsupported_send_keys_transport",
			].includes(outcome.reason)
		);
	if (outcome.result !== "unknown") return false;
	return (
		(outcome.reason === "tmux_missing_exit_code" &&
			exit === undefined &&
			error === undefined &&
			hasExactKeys(baseKeys)) ||
		(outcome.reason === "tmux_nonzero_exit" &&
			typeof exit === "number" &&
			Number.isInteger(exit) &&
			exit !== 0 &&
			error === undefined &&
			hasExactKeys([...baseKeys, "tmux_exit_code"])) ||
		(outcome.reason === "tmux_dispatch_threw" &&
			exit === undefined &&
			validError &&
			hasExactKeys([...baseKeys, "tmux_error"]))
	);
}

async function hasActiveContinuationHold(
	runtime: SkcOctoWorkerOrchestrationRuntime,
	dir: string,
	worker: string,
	config: SkcOctoConfig,
	task: SkcOctoTask,
	claim: SkcOctoTaskClaim,
): Promise<boolean> {
	if (!(await hasCurrentContinuationClaimAuthority(runtime, dir, worker, task, claim))) return false;
	const heartbeat = await readRuntimeJson<WorkerHeartbeatFile>(runtime, heartbeatPath(runtime, dir, worker));

	const octoWorker = config.workers.find(candidate => candidate.id === worker);
	const paneId = octoWorker?.pane_id;
	const lifecycle = octoWorker ? await readWorkerLifecycleRecord(runtime, dir, octoWorker) : undefined;
	const status = await readWorkerStatusFile(runtime, dir, worker);
	const phase = await readRuntimeJson<Record<string, unknown>>(runtime, path.join(dir, "phase.json"));
	const shutdownAuthority = await readSkcShutdownAuthority(
		runtime,
		path.join(runtime.workerDir(dir, worker), "shutdown-request.json"),
	);

	if (
		!heartbeat?.last_turn_at ||
		!paneId ||
		!lifecycle ||
		!isContinuationLifecycleEligible(lifecycle, status) ||
		phase?.current_phase !== "running" ||
		shutdownAuthority.state !== "proven_absent"
	)
		return false;
	const incident = runtime.stableHash(
		[
			config.octo_name,
			worker,
			task.id,
			claim.owner,
			claim.token,
			task.version,
			heartbeat.last_turn_at,
			paneId,
			config.tmux_target,
		].join(":"),
	);
	const continuations = path.join(runtime.workerDir(dir, worker), "continuations", incident);
	for (const attempt of [1, 2]) {
		const reservation = await readRuntimeJson<Record<string, unknown>>(
			runtime,
			path.join(continuations, `attempt-0${attempt}.reservation.json`),
		);

		if (
			!isValidSkcContinuationReservation(
				reservation,
				incident,
				attempt,
				config,
				worker,
				task,
				claim,
				heartbeat.last_turn_at,
				paneId,
			)
		)
			return false;
		const reservationHoldUntil = Date.parse(String(reservation.hold_until));
		if (!Number.isFinite(reservationHoldUntil)) return false;
		const outcomePath = path.join(continuations, `attempt-0${attempt}.outcome.json`);
		let outcome: Record<string, unknown> | null;
		try {
			outcome = await runtime.readJson<Record<string, unknown>>(outcomePath);
		} catch (error) {
			if (!isEnoent(error)) return false;
			outcome = null;
		}
		const nowMs = runtime.nowMs();
		// Only proven ENOENT is crash-ambiguous. Present JSON null, malformed, or unreadable
		// outcomes are invalid authority and must not retain a recovery hold.
		if (outcome === null) {
			try {
				await fs.access(outcomePath);
			} catch (error) {
				if (!isEnoent(error)) return false;
				if (reservationHoldUntil <= nowMs) continue;
				if (claimIsExpired(claim.leased_until, nowMs)) return false;
				return true;
			}
			return false;
		}
		if (!isValidSkcContinuationOutcome(outcome, reservation, incident, attempt)) return false;
		if (outcome.result === "skipped") continue;
		const holdUntil = outcome.result === "sent" ? Date.parse(String(outcome.hold_until)) : reservationHoldUntil;
		if (!Number.isFinite(holdUntil) || holdUntil <= nowMs) continue;
		if (claimIsExpired(claim.leased_until, nowMs)) return false;
		return true;
	}
	return false;
}

export async function reconcileSkcOctoStaleClaims(
	runtime: SkcOctoWorkerOrchestrationRuntime,
	octoName: string,
	dir: string,
	config: SkcOctoConfig,
	env: NodeJS.ProcessEnv,
): Promise<SkcOctoLivenessRecoveryResult> {
	return runtime.withTaskMutation(dir, capability =>
		reconcileSkcOctoStaleClaimsUnlocked(runtime, octoName, dir, config, env, capability),
	);
}

export async function reconcileSkcOctoStaleClaimsUnlocked(
	runtime: SkcOctoWorkerOrchestrationRuntime,
	octoName: string,
	dir: string,
	config: SkcOctoConfig,
	env: NodeJS.ProcessEnv,
	capability: SkcOctoTaskMutationCapability,
): Promise<SkcOctoLivenessRecoveryResult> {
	const staleWorkers: Record<string, SkcOctoLivenessRecoveryReason[]> = {};
	for (const worker of config.workers) {
		const reasons = await livenessReasons(runtime, dir, config, worker, env);
		if (reasons.length === 0) continue;
		staleWorkers[worker.id] = reasons;
		if (reasons.includes("missing_pane") && !reasons.includes("worker_lifecycle_stopped")) {
			try {
				await fs.access(runtime.workerDir(dir, worker.id));
				await writeWorkerLifecycleRecord(runtime, dir, worker, "failed", { stop_reason: "pane_missing" });
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
	}
	const recoveredClaims: SkcOctoRecoveredClaim[] = [];
	for (const task of await runtime.readTasks(dir)) {
		if (task.status === "completed" || task.status === "failed") continue;
		const claimPath = path.join(dir, "claims", `${task.id}.json`);
		const claim = task.claim ?? claimFromUnknown(await readRuntimeJson<unknown>(runtime, claimPath));
		if (!claim) continue;
		const reasons = [...(staleWorkers[claim.owner] ?? [])];
		if (claimIsExpired(claim.leased_until, runtime.nowMs())) addRecoveryReason(reasons, "claim_expired");
		if (reasons.length === 0) continue;
		if (
			reasons.length === 1 &&
			reasons[0] === "stale_heartbeat" &&
			(await hasActiveContinuationHold(runtime, dir, claim.owner, config, task, claim))
		)
			continue;
		await fs.rm(claimPath, { force: true });
		recoveredClaims.push({ task_id: task.id, worker: claim.owner, reasons });
		if (task.status === "in_progress")
			await capability.writeRecovered(
				normalizeSkcOctoTask({
					...task,
					status: "pending",
					assignee: undefined,
					claim: undefined,
					version: task.version + 1,
					updated_at: runtime.now(),
				}),
			);
		await runtime.appendEvent(dir, {
			type: "task_claim_recovered",
			task_id: task.id,
			worker: claim.owner,
			message:
				task.status === "in_progress" ? "Recovered task from stale worker claim" : "Removed stale task claim file",
			data: { reasons },
		});
	}
	if (recoveredClaims.length > 0)
		await runtime.appendTelemetry(dir, {
			type: "octo_liveness_recovery",
			message: `Recovered ${recoveredClaims.length} stale octo task claim(s)`,
			data: { octo_name: octoName, recovered_claims: recoveredClaims },
		});
	return { recovered_claims: recoveredClaims, stale_workers: staleWorkers };
}

export async function shutdownSkcOctoWorkers(
	runtime: SkcOctoWorkerOrchestrationRuntime,
	octoName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<SkcOctoSnapshot> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	const config = await runtime.readConfig(dir);
	const tasks = await runtime.readTasks(dir);
	const evidenceFailures = tasks.flatMap(task => {
		const reason = task.status === "completed" ? getSkcOctoTaskCompletionEvidenceFailure(task) : null;
		return reason ? [{ task_id: task.id, reason }] : [];
	});
	const requestId = `shutdown-${runtime.stableHash([config.octo_name, runtime.now(), crypto.randomUUID()].join(":"))}`;
	const requestedAt = runtime.now();
	await Promise.all(
		config.workers.map(worker =>
			writeSkcShutdownRequest(
				runtime,
				octoName,
				worker.id,
				"leader-fixed",
				cwd,
				env,
				requestId,
				"graceful",
				requestedAt,
			),
		),
	);
	const completionVerified = tasks.length === 0 || tasks.every(isSkcOctoTaskCompletionVerified);
	const pendingIntegration = completionVerified
		? await runtime.hasPendingIntegration(dir, config, await runtime.readMonitorSnapshot(dir))
		: false;
	runtime.killWorkerPanes(config);
	await runtime.removeCleanCreatedWorktrees(config.workers);
	const stopped: SkcOctoConfig = {
		...config,
		workers: config.workers.map(worker => ({ ...worker, status: "stopped", last_heartbeat: runtime.now() })),
		updated_at: runtime.now(),
	};
	await runtime.writeJson(path.join(dir, "config.json"), stopped);
	await writeWorkerLifecycleForConfig(runtime, dir, stopped, "stopped", worker => ({
		pane_id: worker.pane_id,
		stopped_at: stopped.updated_at,
		stop_reason: "graceful_shutdown",
		shutdown_request_id: requestId,
		shutdown_requested_at: requestedAt,
		shutdown_mode: "graceful",
	}));
	const lifecycle = await readWorkerLifecycleById(runtime, dir, stopped);
	const graceful = stopped.workers.every(
		worker =>
			lifecycle[worker.id]?.lifecycle_state === "stopped" &&
			lifecycle[worker.id]?.shutdown_request_id === requestId &&
			lifecycle[worker.id]?.shutdown_mode === "graceful",
	);
	const phase: SkcOctoPhase =
		completionVerified && graceful
			? pendingIntegration
				? "awaiting_integration"
				: "complete"
			: evidenceFailures.length > 0 || tasks.some(task => task.status === "failed" || task.status === "blocked")
				? "failed"
				: "cancelled";
	await runtime.writePhase(dir, phase);
	const data: Record<string, unknown> = {
		phase,
		shutdown_request_id: requestId,
		graceful_shutdown_complete: graceful,
	};
	if (evidenceFailures.length > 0) data.evidence_failures = evidenceFailures;
	await runtime.appendEvent(dir, {
		type: "octo_shutdown",
		message:
			phase === "complete"
				? "Shut down native skc octo runtime after completed tasks"
				: "Shut down native skc octo runtime with incomplete tasks",
		data,
	});
	await runtime.appendTelemetry(dir, {
		type: "octo_shutdown",
		message: `Native skc octo runtime stopped with phase ${phase}`,
		data: { shutdown_request_id: requestId, graceful_shutdown_complete: graceful },
	});
	return runtime.readSnapshot(config.octo_name, cwd, env);
}
