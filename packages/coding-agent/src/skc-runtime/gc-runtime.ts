/**
 * `skc gc` runtime — a global, liveness-only, dry-run-by-default garbage
 * collector for stale SKC session/PID records.
 *
 * Design (see .skc/plans/blueprint/2026-06-13-1347-954f/pending-approval.md):
 * - This module is an ORCHESTRATOR only. It owns the shared PID probe, the
 *   report/exit-code policy, and text/JSON rendering. It must NOT parse private
 *   store layouts directly; every store is reached through an injectable
 *   `GcStoreAdapter` that lives next to its store owner.
 * - Liveness-only and fail-closed: only `ESRCH` (no such process) is `dead`
 *   (removable). `process.kill(pid, 0)` success, `EPERM`, and any unknown probe
 *   error all mean KEEP — a live process is never signalled or killed.
 * - Dry-run by default: nothing is deleted unless `--prune`/`--force`.
 */

import { getAgentDir, loadedProjectEnvSnapshot } from "@sayknow-cli/utils";
import { type ProjectEnvSnapshot, projectEnvSnapshot } from "@sayknow-cli/utils/env-file";
import { SessionIndex } from "../sdk/broker/session-index";
import { UnsupportedStateVersionError } from "../sdk/broker/state-version";

import { buildGcReportText } from "./gc-render";
import { trustedCoordinatorEnv } from "./sidecar-bootstrap-env";

export type GcStore =
	| "harness_leases"
	| "octo_workers"
	| "file_locks"
	| "tmux_sessions"
	| "registry_entries"
	| "local_roots"
	| "sessions";

export const GC_STORES: readonly GcStore[] = [
	"harness_leases",
	"octo_workers",
	"file_locks",
	"tmux_sessions",
	"registry_entries",
	"local_roots",
	"sessions",
] as const;

/** Why a probed pid is kept instead of treated as dead. */
export type GcPidKeepReason = "alive" | "eperm" | "unknown";

export interface GcPidProbeResult {
	/** `dead` only on ESRCH; `keep` for alive/eperm/unknown (fail-closed). */
	status: "dead" | "keep";
	reason?: GcPidKeepReason;
	error?: string;
}

/** Single shared liveness contract threaded through every classifier + prune path. */
export type GcPidProbe = (pid: number) => GcPidProbeResult;

export type GcPidStatus = "dead" | "alive" | "eperm" | "unknown" | "none";

export type GcAction = "none" | "would_remove" | "removed" | "remove_failed" | "skipped";

export interface GcRecord {
	store: GcStore;
	/** Stable identifier: session id, lock dir path, worker id, tmux name, registry session id. */
	id: string;
	path?: string;
	root?: string;
	/** Disk space removal would free, for stores that measure it. */
	bytes?: number;
	pid?: number;
	pid_status?: GcPidStatus;
	/** Store-specific classification label (e.g. "dead", "live", "unclassified", "terminal_lifecycle"). */
	status: string;
	stale: boolean;
	removable: boolean;
	action: GcAction;
	reason: string;
	detail?: string;
	error?: string;
	removed?: boolean;
}

export interface GcError {
	store: GcStore;
	scope: string;
	message: string;
}

export interface GcCollectResult {
	records: GcRecord[];
	errors: GcError[];
}

export interface GcPruneOutcome {
	removed: boolean;
	error?: string;
	/** Set when a removable record was skipped at prune time (e.g. TOCTOU became live). */
	skipped?: string;
}

export interface GcContext {
	probe: GcPidProbe;
	force: boolean;
	env: NodeJS.ProcessEnv;
	cwd: string;
}

/**
 * A store-owned GC adapter. `collect` discovers + classifies (using the shared
 * probe) without mutating anything. `prune` removes a single record, and MUST
 * re-validate / re-probe immediately before any destructive action.
 */
export interface GcStoreAdapter {
	store: GcStore;
	collect(ctx: GcContext): Promise<GcCollectResult>;
	prune(record: GcRecord, ctx: GcContext): Promise<GcPruneOutcome>;
}

export interface GcCounts {
	discovered: number;
	stale: number;
	alive: number;
	eperm: number;
	unknown: number;
	terminal_lifecycle: number;
	unclassified: number;
	would_remove: number;
	removed: number;
	failed: number;
	errors: number;
	by_store: Record<
		GcStore,
		{ discovered: number; stale: number; would_remove: number; removed: number; failed: number }
	>;
}

export interface GcSessionIndexHealth {
	status: "healthy" | "corrupt" | "repaired" | "unsupported" | "repair_failed";
	valid_prefix_seq: number;
	snapshot_seq?: number;
	reason?: string;
	quarantine_path?: string;
}

export interface GcReport {
	dry_run: boolean;
	operation?: "dry_run" | "prune" | "repair_session_index";
	stores: Record<GcStore, GcRecord[]>;
	counts: GcCounts;
	errors: GcError[];
	session_index?: GcSessionIndexHealth;
}

export interface GcRunResult {
	stdout: string;
	stderr: string;
	status: number;
}

/**
 * The shared, fail-closed PID probe. ESRCH => dead/removable; success => alive;
 * EPERM => kept (owned by another user); any other error => kept as unknown.
 */
export const gcPidProbe: GcPidProbe = (pid: number): GcPidProbeResult => {
	if (!Number.isInteger(pid) || pid <= 0) {
		return { status: "keep", reason: "unknown", error: `invalid_pid:${pid}` };
	}
	try {
		process.kill(pid, 0);
		return { status: "keep", reason: "alive" };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return { status: "dead" };
		if (code === "EPERM") return { status: "keep", reason: "eperm" };
		return { status: "keep", reason: "unknown", error: code ?? String(error) };
	}
};

/** Map a `GcPidProbe` onto the harness lease probe shape (`"alive"|"dead"|"eperm"`). */
export function gcProbeToLeasePidStatus(probe: GcPidProbe): (pid: number) => "alive" | "dead" | "eperm" {
	return (pid: number) => {
		const result = probe(pid);
		if (result.status === "dead") return "dead";
		// EPERM stays eperm; unknown maps to alive so classifyLeaseStatus keeps it.
		return result.reason === "eperm" ? "eperm" : "alive";
	};
}

/** Translate a probe result into a record-friendly pid status label. */
export function gcPidStatusLabel(result: GcPidProbeResult): Exclude<GcPidStatus, "none"> {
	if (result.status === "dead") return "dead";
	return result.reason ?? "alive";
}

function emptyByStore(): GcCounts["by_store"] {
	const by = {} as GcCounts["by_store"];
	for (const store of GC_STORES) {
		by[store] = { discovered: 0, stale: 0, would_remove: 0, removed: 0, failed: 0 };
	}
	return by;
}

function emptyStores(): Record<GcStore, GcRecord[]> {
	const stores = {} as Record<GcStore, GcRecord[]>;
	for (const store of GC_STORES) stores[store] = [];
	return stores;
}

function computeCounts(stores: Record<GcStore, GcRecord[]>, errors: GcError[]): GcCounts {
	const counts: GcCounts = {
		discovered: 0,
		stale: 0,
		alive: 0,
		eperm: 0,
		unknown: 0,
		terminal_lifecycle: 0,
		unclassified: 0,
		would_remove: 0,
		removed: 0,
		failed: 0,
		errors: errors.length,
		by_store: emptyByStore(),
	};
	for (const store of GC_STORES) {
		for (const record of stores[store]) {
			counts.discovered++;
			counts.by_store[store].discovered++;
			if (record.stale) {
				counts.stale++;
				counts.by_store[store].stale++;
			}
			if (record.pid_status === "alive") counts.alive++;
			else if (record.pid_status === "eperm") counts.eperm++;
			else if (record.pid_status === "unknown") counts.unknown++;
			if (record.status === "terminal_lifecycle") counts.terminal_lifecycle++;
			if (record.status === "unclassified") counts.unclassified++;
			if (record.action === "would_remove") {
				counts.would_remove++;
				counts.by_store[store].would_remove++;
			}
			if (record.action === "removed") {
				counts.removed++;
				counts.by_store[store].removed++;
			}
			if (record.action === "remove_failed") {
				counts.failed++;
				counts.by_store[store].failed++;
			}
		}
	}
	return counts;
}

interface ParsedGcArgs {
	json: boolean;
	prune: boolean;
	repairSessionIndex: boolean;
	sessionsOlderThanDays?: number;
	help: boolean;
}

class GcUsageError extends Error {}

/** A session left open in a terminal for a few days must not look abandoned. */
const MIN_SESSION_AGE_DAYS = 7;

function parseGcArgs(argv: string[]): ParsedGcArgs {
	let json = false;
	let prune = false;
	let repairSessionIndex = false;

	let dryRun = false;
	let help = false;
	let sessionsOlderThanDays: number | undefined;
	const args = [...argv];
	for (let arg = args.shift(); arg !== undefined; arg = args.shift()) {
		if (arg === "--sessions-older-than" || arg.startsWith("--sessions-older-than=")) {
			const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args.shift();
			if (!value || !/^\d+$/.test(value) || Number(value) < MIN_SESSION_AGE_DAYS)
				throw new GcUsageError(`sessions_older_than_requires_days:minimum ${MIN_SESSION_AGE_DAYS}`);
			sessionsOlderThanDays = Number(value);
			continue;
		}
		switch (arg) {
			case "--json":
			case "-j":
				json = true;
				break;
			case "--prune":
			case "--force":
				prune = true;
				break;
			case "--repair-session-index":
				repairSessionIndex = true;
				break;

			case "--dry-run":
				dryRun = true;
				break;
			case "--help":
			case "-h":
				help = true;
				break;
			default:
				throw new GcUsageError(`unknown_flag:${arg}`);
		}
	}
	if (repairSessionIndex && prune) throw new GcUsageError("repair_session_index_cannot_combine_with_prune");
	if (repairSessionIndex && dryRun) throw new GcUsageError("repair_session_index_cannot_combine_with_dry_run");
	// Explicit --dry-run always wins over --prune/--force.
	if (dryRun) prune = false;
	return { json, prune, repairSessionIndex, sessionsOlderThanDays, help };
}

/**
 * Collect every store's records (catching hard discovery errors per adapter),
 * then optionally prune removable records with per-record revalidation.
 */
export async function collectGcReport(adapters: GcStoreAdapter[], ctx: GcContext, prune: boolean): Promise<GcReport> {
	const stores = emptyStores();
	const errors: GcError[] = [];

	for (const adapter of adapters) {
		try {
			const result = await adapter.collect(ctx);
			stores[adapter.store].push(...result.records);
			errors.push(...result.errors);
		} catch (error) {
			errors.push({
				store: adapter.store,
				scope: "collect",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	// Mark dry-run intent on every removable record before pruning.
	for (const store of GC_STORES) {
		for (const record of stores[store]) {
			if (record.removable) record.action = "would_remove";
		}
	}

	if (prune) {
		const adapterByStore = new Map(adapters.map(a => [a.store, a] as const));
		for (const store of GC_STORES) {
			const adapter = adapterByStore.get(store);
			if (!adapter) continue;
			for (const record of stores[store]) {
				if (!record.removable) continue;
				try {
					const outcome = await adapter.prune(record, ctx);
					if (outcome.removed) {
						record.action = "removed";
						record.removed = true;
					} else if (outcome.skipped) {
						record.action = "skipped";
						record.reason = outcome.skipped;
						record.removed = false;
					} else {
						record.action = "remove_failed";
						record.removed = false;
						record.error = outcome.error ?? "remove_failed";
					}
				} catch (error) {
					record.action = "remove_failed";
					record.removed = false;
					record.error = error instanceof Error ? error.message : String(error);
				}
			}
		}
	}

	return { dry_run: !prune, stores, counts: computeCounts(stores, errors), errors };
}

/**
 * Exit-code policy:
 * - usage/parse error => 2
 * - hard discovery errors => 1 (both modes)
 * - prune mode with a failed intended removal => 1
 * - otherwise => 0
 */
export function computeExitCode(report: GcReport): number {
	if (report.errors.length > 0) return 1;
	if (!report.dry_run && report.counts.failed > 0) return 1;
	return 0;
}

/**
 * Operator override only. Same project-dotenv rule as `getAgentDir()`: a value
 * the checkout declares is ignored, and an operator value it does not declare
 * is kept. A repository `.env` must not choose the tree `skc gc` reclaims.
 *
 * `snapshot` is the dotenv provenance from when that environment was loaded.
 * `process.env` uses the module-load snapshot. A separate env map uses the
 * snapshot taken with it before awaited GC work. Neither path rereads files later.
 */
function resolveGcAgentDir(env: NodeJS.ProcessEnv, snapshot: ProjectEnvSnapshot): string {
	return (
		trustedCoordinatorEnv("SKC_CODING_AGENT_DIR", env, snapshot) ||
		trustedCoordinatorEnv("SKC_CODING_AGENT_DIR", env, snapshot) ||
		getAgentDir()
	);
}

async function collectSessionIndexHealth(repair: boolean, agentDir: string): Promise<GcSessionIndexHealth> {
	const index = new SessionIndex(agentDir);
	try {
		if (repair) {
			const result = await index.repair();
			return {
				status: result.status === "unsupported" ? "unsupported" : result.repaired ? "repaired" : "healthy",
				valid_prefix_seq: result.validPrefixSeq,
				snapshot_seq: result.snapshotSeq,
				...(result.reason ? { reason: result.reason } : {}),
				...(result.quarantinePath ? { quarantine_path: result.quarantinePath } : {}),
			};
		}
		const diagnosis = await index.diagnose();
		return {
			status: diagnosis.status,
			valid_prefix_seq: diagnosis.validPrefixSeq,
			snapshot_seq: diagnosis.snapshotSeq,
			...(diagnosis.reason ? { reason: diagnosis.reason } : {}),
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			status: error instanceof UnsupportedStateVersionError ? "unsupported" : "repair_failed",
			valid_prefix_seq: 0,
			reason,
		};
	}
}

export async function runSkcGcCommand(
	argv: string[],
	cwd: string = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
	adapters?: GcStoreAdapter[],
): Promise<GcRunResult> {
	// process.env was loaded before this module. Reusing that snapshot keeps a
	// project value rejected after its declaration is removed or changed.
	// A caller-supplied env is not that load: bind its cwd files once, here.
	const loadedProjectEnv = env === process.env ? loadedProjectEnvSnapshot() : projectEnvSnapshot(cwd);
	let parsed: ParsedGcArgs;
	try {
		parsed = parseGcArgs(argv);
	} catch (error) {
		const message = error instanceof GcUsageError ? error.message : String(error);
		return { stdout: "", stderr: `skc gc: ${message}\n`, status: 2 };
	}

	if (parsed.help) {
		return { stdout: gcHelpText(), stderr: "", status: 0 };
	}

	const agentDir = resolveGcAgentDir(env, loadedProjectEnv);
	const resolvedAdapters = [...(adapters ?? (await defaultGcAdapters()))];
	if (parsed.sessionsOlderThanDays !== undefined) {
		const { sessionRetentionGcAdapter } = await import("../session/session-retention-gc");
		resolvedAdapters.push(sessionRetentionGcAdapter({ agentDir, olderThanDays: parsed.sessionsOlderThanDays }));
	}
	const ctx: GcContext = { probe: gcPidProbe, force: parsed.prune, env, cwd };
	const report = await collectGcReport(resolvedAdapters, ctx, parsed.prune);
	report.operation = parsed.repairSessionIndex ? "repair_session_index" : parsed.prune ? "prune" : "dry_run";
	report.session_index = await collectSessionIndexHealth(parsed.repairSessionIndex, agentDir);
	const sessionIndexFailed =
		report.session_index?.status === "corrupt" ||
		report.session_index?.status === "unsupported" ||
		report.session_index?.status === "repair_failed";
	const status = sessionIndexFailed ? 1 : computeExitCode(report);
	const stdout = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : buildGcReportText(report);
	return { stdout, stderr: "", status };
}

export function gcHelpText(): string {
	return [
		"skc gc - garbage-collect stale SKC session/PID records",
		"",
		"USAGE",
		"  $ skc gc [--prune|--force] [--sessions-older-than <days>] [--repair-session-index] [--json]",

		"",
		"FLAGS",
		"  --prune, --force  Actually remove stale records (default: dry-run report only)",
		"  --dry-run         Force report-only mode (overrides --prune/--force)",
		"  -j, --json        Emit machine-readable JSON",
		"  --sessions-older-than <days>  Also list saved sessions unused for this many days (7 or more);",
		"                    with --prune, delete them and their artifacts for good",
		"  --repair-session-index  Explicitly quarantine a corrupt session-index suffix and retain its valid prefix",
		"",
		"Liveness-only: a record is removed only when its owning process is dead",
		"(ESRCH). Live / permission-denied / unknown processes are always kept.",
		"Saved sessions are never touched without --sessions-older-than. Starred sessions",
		"and sessions still open in a running process are kept. Exception: sessions opened",
		"with SKC_SDK_DISABLE=1 count as closed. Star one to keep it.",
		"",
	].join("\n");
}

/** Lazily assemble the real store adapters (kept lazy to avoid import cycles). */
export async function defaultGcAdapters(): Promise<GcStoreAdapter[]> {
	const [
		{ harnessLeasesGcAdapter, registryEntriesGcAdapter },
		{ fileLocksGcAdapter },
		{ octoWorkersGcAdapter },
		{ tmuxSessionsGcAdapter },
		{ localRootsGcAdapter },
	] = await Promise.all([
		import("../harness-control-plane/gc-adapter"),
		import("../config/file-lock-gc"),
		import("./octo-gc"),
		import("./tmux-gc"),
		import("../internal-urls/local-root-gc"),
	]);
	return [
		harnessLeasesGcAdapter,
		octoWorkersGcAdapter,
		fileLocksGcAdapter,
		tmuxSessionsGcAdapter,
		registryEntriesGcAdapter,
		localRootsGcAdapter,
	];
}
