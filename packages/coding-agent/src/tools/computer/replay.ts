/**
 * Deterministic trace replay (plan stage 9). No LLM, no decider: for each step it observes
 * with a fresh `inspect_elements`, matches the recorded K4 selector exactly once, requires
 * the live K3 token to equal the recorded token, and then calls the same tool entry point
 * with `{action, ref}` only. Mode ceiling, safety gate, approvals, leases and the
 * kill-switch all stay inside the tool; replay never answers an approval itself.
 */
import type { AgentToolContext } from "@sayknow-cli/agent-core";
import type { Settings } from "../../config/settings";
import { exclusions, isAppExcluded } from "./runtime";
import {
	COMPUTER_TRACE_INVALID,
	type ComputerTrace,
	type ComputerTraceCondition,
	ComputerTraceError,
	type ComputerTraceStep,
	type ComputerTraceTargetStep,
	parseComputerTrace,
} from "./trace";

export const COMPUTER_REPLAY_MISMATCH = "COMPUTER_REPLAY_MISMATCH";
export const COMPUTER_REPLAY_UNSUPPORTED_STEP = "COMPUTER_REPLAY_UNSUPPORTED_STEP";
export const COMPUTER_CONFIRMATION_REQUIRED = "COMPUTER_CONFIRMATION_REQUIRED";
export const COMPUTER_APP_EXCLUDED = "COMPUTER_APP_EXCLUDED";
export const COMPUTER_REPLAY_PARAM_ENV_PREFIX = "SKC_COMPUTER_PARAM_";
const INSPECT_LIMIT = 200;
const DEFAULT_STEP_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_MS = 250;

/** Codes that mean "the live UI differs from the recording" (exit 1). Everything else fails with exit 2. */
const MISMATCH_CODES = new Set([
	COMPUTER_REPLAY_MISMATCH,
	"COMPUTER_TARGET_MISMATCH",
	"COMPUTER_ELEMENT_STALE",
	"COMPUTER_ELEMENT_AMBIGUOUS",
	"COMPUTER_ELEMENT_DISABLED",
	"COMPUTER_WAIT_TIMEOUT",
]);

export type ComputerReplayToolParams =
	| { action: "inspect_elements"; app: string; limit: number; mode?: "dry_run" }
	| { action: "ax_press" | "ax_focus" | "click"; ref: string; mode?: "dry_run" }
	| { action: "ax_type"; ref: string; text: string; mode?: "dry_run" }
	| { action: "wait"; ms: number; mode?: "dry_run" };

/** Minimal result surface replay reads from `ComputerTool.execute`. */
export interface ComputerReplayToolResult {
	isError?: boolean;
	details?: unknown;
}

/** `ComputerTool` satisfies this once its schema accepts `{action, ref}` (method syntax keeps params bivariant). */
export interface ComputerReplayExecutor {
	execute(
		toolCallId: string,
		params: ComputerReplayToolParams,
		signal?: AbortSignal,
		onUpdate?: undefined,
		ctx?: AgentToolContext,
	): Promise<ComputerReplayToolResult>;
}

export interface ComputerReplayStepReport {
	index: number;
	action?: string;
	status: "success" | "dry_run" | "skipped" | "failed";
	code?: string;
	durationMs: number;
}

export interface ComputerReplayReport {
	format: string;
	ok: boolean;
	exitCode: 0 | 1 | 2;
	code?: string;
	/** Content-free: never contains typed text, names or selectors. */
	message?: string;
	dryRun: boolean;
	apps: string[];
	stepCount: number;
	actionsExecuted: number;
	steps: ComputerReplayStepReport[];
}

export interface ComputerReplayConsent {
	/** `--allow-app` values. */
	allowApps: readonly string[];
	/** Interactive consent prompt; absent when stdin/stdout is not a TTY. */
	confirm?: (summary: { apps: string[]; stepCount: number; dryRun: boolean }) => Promise<boolean>;
}

export interface RunComputerReplayOptions {
	traceText: string;
	executor: ComputerReplayExecutor;
	consent: ComputerReplayConsent;
	/** Parsed `--param-file` JSON (object `{"1": "..."}` or array), if given. */
	paramFile?: unknown;
	env?: Readonly<Record<string, string | undefined>>;
	dryRun?: boolean;
	/** Exclusion policy source; read live on every check (before preview, around consent and every call). */
	settings: Settings;
	/** Called once after the trace parses and passes the exclusion check, before consent. */
	onPreview?: (summary: { apps: string[]; stepCount: number; dryRun: boolean }) => void;
	/** Passed to `execute`; carries the per-action approval UI. Replay never bypasses it. */
	ctx?: AgentToolContext;
	signal?: AbortSignal;
	stepTimeoutMs?: number;
	pollIntervalMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

class ReplayStop extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

export function exitCodeForComputerReplayCode(code: string | undefined): 0 | 1 | 2 {
	if (code === undefined) return 0;
	return MISMATCH_CODES.has(code) ? 1 : 2;
}

/**
 * Text parameters come from the param file first, then `SKC_COMPUTER_PARAM_<N>`; never argv.
 * Every placeholder must resolve before any action runs.
 */
export function resolveComputerReplayParams(
	trace: ComputerTrace,
	paramFile: unknown,
	env: Readonly<Record<string, string | undefined>> = {},
): Map<number, string> {
	const fromFile = new Map<number, string>();
	if (paramFile !== undefined) {
		if (Array.isArray(paramFile)) {
			paramFile.forEach((value, i) => {
				if (typeof value !== "string") throw new ComputerTraceError(`param file entry ${i + 1} is not a string`);
				fromFile.set(i + 1, value);
			});
		} else if (typeof paramFile === "object" && paramFile !== null) {
			for (const [key, value] of Object.entries(paramFile)) {
				if (!/^[1-9]\d{0,5}$/.test(key)) throw new ComputerTraceError("param file keys must be positive integers");
				if (typeof value !== "string") throw new ComputerTraceError(`param file entry ${key} is not a string`);
				fromFile.set(Number(key), value);
			}
		} else {
			throw new ComputerTraceError("param file must be a JSON object or array of strings");
		}
	}
	const resolved = new Map<number, string>();
	for (const step of trace.steps) {
		if (!("text" in step) || !step.text || !("param" in step.text)) continue;
		const n = step.text.param;
		const value = fromFile.get(n) ?? env[`${COMPUTER_REPLAY_PARAM_ENV_PREFIX}${n}`];
		if (value === undefined) {
			throw new ComputerTraceError(
				`parameter ${n} is missing (use --param-file or ${COMPUTER_REPLAY_PARAM_ENV_PREFIX}${n})`,
			);
		}
		resolved.set(n, value);
	}
	return resolved;
}

interface LiveElement {
	ref: string;
	selector: string;
	token: string;
	enabled: boolean;
}

function liveElements(result: ComputerReplayToolResult): LiveElement[] {
	const details = result.details as { axSnapshot?: { elements?: unknown } } | undefined;
	const elements = details?.axSnapshot?.elements;
	if (!Array.isArray(elements)) return [];
	const live: LiveElement[] = [];
	for (const element of elements) {
		if (typeof element !== "object" || element === null) continue;
		const { ref, selector, token, enabled } = element as Record<string, unknown>;
		if (typeof selector !== "string" || typeof token !== "string") continue;
		live.push({ ref: typeof ref === "string" ? ref : "", selector, token, enabled: enabled !== false });
	}
	return live;
}

function resultCode(result: ComputerReplayToolResult): string {
	const code = (result.details as { code?: unknown } | undefined)?.code;
	return typeof code === "string" && code.length > 0 ? code : "COMPUTER_ERROR";
}

function errorCode(error: unknown): string {
	const code = (error as { code?: unknown } | undefined)?.code;
	if (typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)) return code;
	if ((error as { name?: string } | undefined)?.name === "AbortError") return "COMPUTER_CANCELLED";
	return "COMPUTER_ERROR";
}

function conditionHolds(condition: ComputerTraceCondition, elements: readonly LiveElement[]): boolean {
	const matches = elements.filter(element => element.selector === condition.selector);
	switch (condition.type) {
		case "element_exists":
			return matches.length > 0;
		case "element_gone":
			return matches.length === 0;
		case "element_enabled":
			return matches.some(element => element.enabled);
	}
}

/** Parse → params → exclusion → consent → steps. Returns a report; never throws for trace/tool failures. */
export async function runComputerReplay(options: RunComputerReplayOptions): Promise<ComputerReplayReport> {
	const dryRun = options.dryRun === true;
	const report: ComputerReplayReport = {
		format: "",
		ok: false,
		exitCode: 2,
		dryRun,
		apps: [],
		stepCount: 0,
		actionsExecuted: 0,
		steps: [],
	};
	const fail = (code: string, message: string): ComputerReplayReport => {
		report.ok = false;
		report.code = code;
		report.message = message;
		report.exitCode = exitCodeForComputerReplayCode(code);
		// Excluded target ids must never leave replay, even via the report.
		if (code === COMPUTER_APP_EXCLUDED) report.apps = [];
		return report;
	};

	let trace: ComputerTrace;
	let params: Map<number, string>;
	try {
		trace = parseComputerTrace(options.traceText);
	} catch (error) {
		if (error instanceof ComputerTraceError) return fail(COMPUTER_TRACE_INVALID, error.message);
		throw error;
	}
	const apps = trace.header.apps;

	/** Live policy check; any exclusion change or excluded target stops replay with content-free details. */
	let policy: string | undefined;
	const checkPolicy = (): void => {
		let excluded: string[];
		try {
			excluded = exclusions({ settings: options.settings });
		} catch {
			throw new ReplayStop(COMPUTER_APP_EXCLUDED, "Cannot establish exclusion policy.");
		}
		const current = JSON.stringify(excluded);
		if (policy !== undefined && policy !== current) {
			throw new ReplayStop(COMPUTER_APP_EXCLUDED, "Exclusion policy changed during replay.");
		}
		policy = current;
		const hits = apps.filter(app => isAppExcluded(app, excluded)).length;
		if (hits > 0)
			throw new ReplayStop(COMPUTER_APP_EXCLUDED, `${hits} target app(s) are on the computer exclusion list.`);
	};
	const policyFailure = (): ComputerReplayReport | undefined => {
		try {
			checkPolicy();
			return undefined;
		} catch (error) {
			if (error instanceof ReplayStop) return fail(error.code, error.message);
			throw error;
		}
	};

	const preflight = policyFailure();
	if (preflight) return preflight;
	try {
		report.format = trace.header.format;
		report.apps = [...apps];
		report.stepCount = trace.steps.length;
		options.onPreview?.({ apps: [...apps], stepCount: trace.steps.length, dryRun });
		params = resolveComputerReplayParams(trace, options.paramFile, options.env ?? {});
	} catch (error) {
		if (error instanceof ComputerTraceError) return fail(COMPUTER_TRACE_INVALID, error.message);
		throw error;
	}

	const allowed = new Set(options.consent.allowApps);
	const allAllowed = apps.every(app => allowed.has(app));
	if (!allAllowed) {
		const confirmed = options.consent.confirm
			? await options.consent.confirm({ apps: [...apps], stepCount: trace.steps.length, dryRun })
			: false;
		if (!confirmed) {
			return fail(
				COMPUTER_CONFIRMATION_REQUIRED,
				options.consent.confirm
					? "Replay was not approved."
					: "Non-interactive replay requires --allow-app for every target app.",
			);
		}
	}
	const postConsent = policyFailure();
	if (postConsent) return postConsent;

	const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
	const now = options.now ?? Date.now;
	const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
	const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
	const mode = dryRun ? ({ mode: "dry_run" } as const) : {};
	let callSeq = 0;

	const call = async (toolParams: ComputerReplayToolParams): Promise<ComputerReplayToolResult> => {
		if (options.signal?.aborted) throw new ReplayStop("COMPUTER_CANCELLED", "Replay was cancelled.");
		checkPolicy();
		let result: ComputerReplayToolResult;
		try {
			result = await options.executor.execute(
				`skc-computer-replay-${++callSeq}`,
				toolParams,
				options.signal,
				undefined,
				options.ctx,
			);
		} catch (error) {
			checkPolicy();
			const code = options.signal?.aborted ? "COMPUTER_CANCELLED" : errorCode(error);
			throw new ReplayStop(code, `Computer ${toolParams.action} failed.`);
		}
		checkPolicy();
		if (result.isError) throw new ReplayStop(resultCode(result), `Computer ${toolParams.action} failed.`);
		return result;
	};

	const observe = async (app: string): Promise<LiveElement[]> =>
		liveElements(await call({ action: "inspect_elements", app, limit: INSPECT_LIMIT, ...mode }));

	/** Polls until `ready(elements)` returns a value, or fails with a mismatch at the deadline. */
	const pollUntil = async <T>(
		app: string,
		ready: (elements: LiveElement[]) => T | undefined,
		what: string,
	): Promise<T> => {
		const deadline = now() + stepTimeoutMs;
		for (;;) {
			const value = ready(await observe(app));
			if (value !== undefined) return value;
			if (now() >= deadline) throw new ReplayStop(COMPUTER_REPLAY_MISMATCH, what);
			await sleep(pollMs);
		}
	};

	const runTargetStep = async (step: ComputerTraceTargetStep): Promise<void> => {
		const pre = step.pre ?? [];
		if (pre.length > 0) {
			await pollUntil(
				step.app,
				elements => (pre.every(condition => conditionHolds(condition, elements)) ? true : undefined),
				`Step ${step.index}: precondition did not hold.`,
			);
		}
		const target = await pollUntil(
			step.app,
			elements => {
				const matches = elements.filter(element => element.selector === step.selector);
				if (matches.length > 1) {
					throw new ReplayStop(COMPUTER_REPLAY_MISMATCH, `Step ${step.index}: target selector is ambiguous.`);
				}
				return matches[0];
			},
			`Step ${step.index}: target element was not found.`,
		);
		if (target.token !== step.token) {
			throw new ReplayStop(COMPUTER_REPLAY_MISMATCH, `Step ${step.index}: target identity changed since recording.`);
		}
		if (!/^r1_[a-zA-Z2-7]{16}$/.test(target.ref)) {
			throw new ReplayStop(COMPUTER_REPLAY_MISMATCH, `Step ${step.index}: target has no ref.`);
		}
		if (step.action === "ax_type") {
			const recorded = step.text;
			const text =
				recorded === undefined ? undefined : "value" in recorded ? recorded.value : params.get(recorded.param);
			if (text === undefined) throw new ReplayStop(COMPUTER_TRACE_INVALID, `Step ${step.index}: missing text.`);
			await call({ action: "ax_type", ref: target.ref, text, ...mode });
		} else {
			await call({ action: step.action, ref: target.ref, ...mode });
		}
		report.actionsExecuted++;
		const post = step.post ?? [];
		if (!dryRun && post.length > 0) {
			await pollUntil(
				step.app,
				elements => (post.every(condition => conditionHolds(condition, elements)) ? true : undefined),
				`Step ${step.index}: postcondition did not hold.`,
			);
		}
	};

	const runStep = async (step: ComputerTraceStep): Promise<ComputerReplayStepReport["status"]> => {
		if ("marker" in step) {
			throw new ReplayStop(
				COMPUTER_REPLAY_UNSUPPORTED_STEP,
				`Step ${step.index} (${step.marker}) cannot be replayed.`,
			);
		}
		// Recorded failures were not part of the successful path; replay does not reproduce them.
		if (step.result.status === "error") return "skipped";
		if (step.action === "wait") {
			await call({ action: "wait", ms: step.ms, ...mode });
			report.actionsExecuted++;
		} else {
			await runTargetStep(step);
		}
		return dryRun ? "dry_run" : "success";
	};

	for (const step of trace.steps) {
		const startedAt = now();
		const action = "action" in step ? step.action : undefined;
		try {
			const status = await runStep(step);
			report.steps.push({ index: step.index, action, status, durationMs: Math.max(0, now() - startedAt) });
		} catch (error) {
			if (!(error instanceof ReplayStop)) throw error;
			report.steps.push({
				index: step.index,
				action,
				status: "failed",
				code: error.code,
				durationMs: Math.max(0, now() - startedAt),
			});
			return fail(error.code, error.message);
		}
	}
	report.ok = true;
	report.exitCode = 0;
	return report;
}

export function formatComputerReplayPreview(summary: {
	apps: readonly string[];
	stepCount: number;
	dryRun: boolean;
}): string {
	const apps = summary.apps.length > 0 ? summary.apps.join(", ") : "(none)";
	return `Computer trace replay${summary.dryRun ? " [dry-run]" : ""}: ${summary.stepCount} step(s) on ${apps}.`;
}

export function formatComputerReplayReport(report: ComputerReplayReport): string {
	const lines = report.steps.map(
		step =>
			`  #${step.index} ${step.action ?? "excluded"}: ${step.status}${step.code ? ` (${step.code})` : ""} ${step.durationMs}ms`,
	);
	const summary = report.ok
		? `Replay ${report.dryRun ? "dry-run " : ""}succeeded: ${report.actionsExecuted} action(s).`
		: `Replay failed: ${report.code}${report.message ? ` — ${report.message}` : ""}`;
	return [...lines, summary].join("\n");
}
