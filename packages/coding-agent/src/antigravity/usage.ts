import * as fs from "node:fs/promises";
import type { Provider, UsageLimit, UsageReport, UsageStatus } from "@sayknow-cli/ai";
import { logger } from "@sayknow-cli/utils";
import { getAgentDir } from "@sayknow-cli/utils/dirs";
import {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	buildAntigravitySpawnEnv,
	getAntigravityPersonalDir,
	readAntigravityCachedState,
} from "./acp-runtime";

const DEFAULT_USAGE_TIMEOUT_MS = 8_000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

interface RawAntigravityBucket {
	id?: unknown;
	name?: unknown;
	description?: unknown;
	window?: unknown;
	disabled?: unknown;
	remaining_fraction?: unknown;
	reset_time?: unknown;
}

interface RawAntigravityGroup {
	name?: unknown;
	description?: unknown;
	buckets?: unknown;
}

function clampFraction(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(1, value));
}

function computeStatus(remainingFraction: number): UsageStatus {
	if (remainingFraction <= 0) return "exhausted";
	if (remainingFraction <= 0.15) return "warning";
	return "ok";
}

function formatWindowLabel(windowId: string, fallbackName: string): string {
	if (windowId === "5h") return "5 Hour";
	if (windowId === "weekly") return "7 Day";
	return fallbackName || windowId;
}

function durationForWindow(windowId: string): number | undefined {
	if (windowId === "5h") return FIVE_HOURS_MS;
	if (windowId === "weekly") return SEVEN_DAYS_MS;
	return undefined;
}

/**
 * Parse stdout from `agy usage --json` into SKC's normalized `UsageReport`.
 * Returns `null` when the payload is missing or has no active quota buckets.
 */
export function parseAntigravityUsageJson(rawStdout: string, fetchedAt: number = Date.now()): UsageReport | null {
	const trimmed = rawStdout.trim();
	if (!trimmed) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object") return null;
	const root = parsed as { command?: { data?: { groups?: unknown } } };
	const groups = root.command?.data?.groups;
	if (!Array.isArray(groups)) return null;

	const limits: UsageLimit[] = [];
	for (const rawGroup of groups) {
		if (!rawGroup || typeof rawGroup !== "object") continue;
		const group = rawGroup as RawAntigravityGroup;
		const groupName = typeof group.name === "string" && group.name.trim() ? group.name.trim() : "Antigravity";
		if (!Array.isArray(group.buckets)) continue;

		for (const rawBucket of group.buckets) {
			if (!rawBucket || typeof rawBucket !== "object") continue;
			const bucket = rawBucket as RawAntigravityBucket;
			if (bucket.disabled === true) continue;
			if (typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) continue;

			const remainingFraction = clampFraction(bucket.remaining_fraction);
			const usedFraction = clampFraction(1 - remainingFraction);
			const windowId = typeof bucket.window === "string" && bucket.window.trim() ? bucket.window.trim() : "unknown";
			const bucketId =
				typeof bucket.id === "string" && bucket.id.trim()
					? bucket.id.trim()
					: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${windowId}`;
			const bucketName = typeof bucket.name === "string" ? bucket.name.trim() : windowId;
			const resetsAt =
				typeof bucket.reset_time === "string" && bucket.reset_time.trim()
					? Date.parse(bucket.reset_time.trim())
					: Number.NaN;

			limits.push({
				id: bucketId,
				label: `${groupName} (${formatWindowLabel(windowId, bucketName)})`,
				scope: {
					provider: ANTIGRAVITY_ACP_PROVIDER_ID as Provider,
					tier: groupName,
					windowId,
					shared: true,
				},
				window: {
					id: windowId,
					label: formatWindowLabel(windowId, bucketName),
					durationMs: durationForWindow(windowId),
					...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
				},
				amount: {
					used: Math.round(usedFraction * 100),
					remaining: Math.round(remainingFraction * 100),
					limit: 100,
					usedFraction,
					remainingFraction,
					unit: "percent",
				},
				status: computeStatus(remainingFraction),
				...(typeof bucket.description === "string" && bucket.description.trim()
					? { notes: [bucket.description.trim()] }
					: {}),
			});
		}
	}

	if (limits.length === 0) return null;
	return {
		provider: ANTIGRAVITY_ACP_PROVIDER_ID as Provider,
		fetchedAt,
		limits,
	};
}

/**
 * Summarize the tightest Gemini bucket remaining % and earliest reset timestamp
 * from an Antigravity `UsageReport` (preferring `gemini-*` buckets when present).
 */
export function summarizeAntigravityGeminiBudget(report: UsageReport): {
	remainingPercent: number;
	earliestResetAt?: number;
	exhausted: boolean;
} {
	const geminiLimits = report.limits.filter(
		limit => limit.id.startsWith("gemini-") || /gemini/i.test(limit.scope.tier ?? limit.label),
	);
	const pool = geminiLimits.length > 0 ? geminiLimits : report.limits;
	let minRemaining = 1;
	let earliestResetAt: number | undefined;
	for (const limit of pool) {
		const frac = limit.amount.remainingFraction;
		if (typeof frac === "number" && Number.isFinite(frac) && frac < minRemaining) {
			minRemaining = frac;
		}
		const resetsAt = limit.window?.resetsAt;
		if (typeof resetsAt === "number" && Number.isFinite(resetsAt)) {
			if (earliestResetAt === undefined || resetsAt < earliestResetAt) {
				earliestResetAt = resetsAt;
			}
		}
	}
	return {
		remainingPercent: Math.round(clampFraction(minRemaining) * 100),
		earliestResetAt,
		exhausted: minRemaining <= 0,
	};
}

async function resolveAntigravityUsageBinary(): Promise<string | undefined> {
	const candidates = ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"];
	for (const candidate of candidates) {
		try {
			await fs.access(candidate, fs.constants.X_OK);
			return candidate;
		} catch {
			// Try next candidate.
		}
	}
	return Bun.which("agy") ?? undefined;
}

export interface FetchAntigravityUsageOptions {
	agentDir?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	binaryOverride?: string;
}

/**
 * Fetch live quota usage from the installed official Antigravity CLI (`agy usage --json`).
 * Returns `null` when Antigravity is not logged in, CLI is absent, or the probe times out.
 */
export async function fetchAntigravityUsageReport(options?: FetchAntigravityUsageOptions): Promise<UsageReport | null> {
	if (options?.signal?.aborted) return null;
	const agentDir = options?.agentDir ?? getAgentDir();
	const cached = await readAntigravityCachedState(agentDir);
	if (!cached) return null;

	const binary = options?.binaryOverride ?? (await resolveAntigravityUsageBinary());
	if (!binary) return null;

	const geminiHome = getAntigravityPersonalDir(agentDir);
	const env = buildAntigravitySpawnEnv(geminiHome, { includeShellEnv: true });
	const timeoutMs = options?.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;

	let child: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
	try {
		child = Bun.spawn([binary, "usage", "--json"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			env,
		});
		const abortChild = () => {
			try {
				child?.kill();
			} catch {
				// Ignore already exited process.
			}
		};
		options?.signal?.addEventListener("abort", abortChild, { once: true });
		const timer = setTimeout(abortChild, timeoutMs);
		timer.unref();
		try {
			const [stdout, exitCode] = await Promise.all([
				new Response(child.stdout as ReadableStream<Uint8Array>).text(),
				child.exited,
			]);
			if (exitCode !== 0) return null;
			return parseAntigravityUsageJson(stdout);
		} finally {
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", abortChild);
		}
	} catch (error) {
		logger.debug("Antigravity usage probe failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}
