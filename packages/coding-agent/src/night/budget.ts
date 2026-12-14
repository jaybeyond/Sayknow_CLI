import type { Model, UsageReport } from "@sayknow-cli/ai";
import { ANTIGRAVITY_ACP_PROVIDER_ID } from "../antigravity/acp-runtime";
import { fetchAntigravityUsageReport, summarizeAntigravityGeminiBudget } from "../antigravity/usage";
import type { ModelRegistry } from "../config/model-registry";
import type { NightProviderBudget } from "./types";

const DEFAULT_COOLDOWN_MS = 45 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 3;

const QUOTA_ERROR_PATTERN =
	/\b(429|rate[_ -]?limit|quota|usage[_ -]?limit|too many requests|limit reached|overloaded|capacity|credit balance|weekly limit|5[- ]hour limit|resets?\s+(?:at|in))\b/i;

/**
 * Detect whether a provider error message represents a quota/rate-limit condition
 * that should trigger checkpoint + failover to another provider rather than a hard failure.
 */
export function isNightQuotaError(message: string): boolean {
	return QUOTA_ERROR_PATTERN.test(message);
}

function summarizeReportRemaining(report: UsageReport): { remainingPercent?: number; resetsAt?: number } {
	if (report.provider === ANTIGRAVITY_ACP_PROVIDER_ID) {
		const summary = summarizeAntigravityGeminiBudget(report);
		return { remainingPercent: summary.remainingPercent, resetsAt: summary.earliestResetAt };
	}
	let minRemaining: number | undefined;
	let earliestResetAt: number | undefined;
	for (const limit of report.limits) {
		const frac =
			limit.amount.remainingFraction ??
			(typeof limit.amount.usedFraction === "number" ? 1 - limit.amount.usedFraction : undefined);
		if (typeof frac === "number" && Number.isFinite(frac)) {
			const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
			if (minRemaining === undefined || pct < minRemaining) {
				minRemaining = pct;
			}
		}
		if (typeof limit.window?.resetsAt === "number" && Number.isFinite(limit.window.resetsAt)) {
			if (earliestResetAt === undefined || limit.window.resetsAt < earliestResetAt) {
				earliestResetAt = limit.window.resetsAt;
			}
		}
	}
	return { remainingPercent: minRemaining, resetsAt: earliestResetAt };
}

function pickPreferredModelForProvider(models: readonly Model[]): Model | undefined {
	if (models.length === 0) return undefined;
	// Prefer flagship coding models per provider when the user did not specify --models.
	const preferredPatterns = [
		/gemini-4-neon/i,
		/claude-opus/i,
		/claude-sonnet/i,
		/gpt-5/i,
		/o3|codex/i,
		/gemini-2\.5-pro|gemini-3/i,
	];
	for (const pattern of preferredPatterns) {
		const hit = models.find(model => pattern.test(model.id));
		if (hit) return hit;
	}
	return models[0];
}

export interface NightProviderEntry {
	readonly model: Model;
	remainingPercent?: number;
	resetsAt?: number;
	cooldownUntil?: number;
	consecutiveFailures: number;
	disabledForNight: boolean;
	reason?: string;
}

/**
 * Tracks live quotas, cooldown windows, and circuit-breaker state across all
 * authenticated SKC providers for an overnight run.
 */
export class NightBudgetTracker {
	readonly #entries: NightProviderEntry[];
	readonly #reservePercent: number;

	constructor(entries: NightProviderEntry[], reservePercent: number) {
		this.#entries = entries;
		this.#reservePercent = Math.max(0, Math.min(95, reservePercent));
	}

	static async create(options: {
		modelRegistry: ModelRegistry;
		agentDir?: string;
		reservePercent?: number;
		explicitModels?: readonly string[];
	}): Promise<NightBudgetTracker> {
		const reservePercent = options.reservePercent ?? 20;
		const available = options.modelRegistry.getAvailable();
		const selectedModels: Model[] = [];

		if (options.explicitModels && options.explicitModels.length > 0) {
			for (const spec of options.explicitModels) {
				const trimmed = spec.trim();
				if (!trimmed) continue;
				const slash = trimmed.indexOf("/");
				let matched: Model | undefined;
				if (slash > 0) {
					const provider = trimmed.slice(0, slash);
					const modelId = trimmed.slice(slash + 1);
					matched = available.find(m => m.provider === provider && m.id === modelId);
				} else {
					matched = available.find(m => m.id === trimmed || m.provider === trimmed);
				}
				if (matched && !selectedModels.some(m => m.provider === matched.provider && m.id === matched.id)) {
					selectedModels.push(matched);
				}
			}
		} else {
			// Pick one flagship model per authenticated provider so failover rotates across real quota pools.
			const byProvider = new Map<string, Model[]>();
			for (const model of available) {
				const list = byProvider.get(model.provider) ?? [];
				list.push(model);
				byProvider.set(model.provider, list);
			}
			for (const models of byProvider.values()) {
				const chosen = pickPreferredModelForProvider(models);
				if (chosen) selectedModels.push(chosen);
			}
		}

		const [storedReports, antigravityReport] = await Promise.all([
			options.modelRegistry.authStorage.fetchUsageReports
				? options.modelRegistry.authStorage.fetchUsageReports({
						baseUrlResolver: provider => options.modelRegistry.getProviderBaseUrl?.(provider),
					})
				: Promise.resolve(null),
			options.modelRegistry.authStorage.hasAuth(ANTIGRAVITY_ACP_PROVIDER_ID)
				? fetchAntigravityUsageReport({ agentDir: options.agentDir })
				: Promise.resolve(null),
		]);

		const reportByProvider = new Map<string, UsageReport>();
		for (const report of storedReports ?? []) {
			reportByProvider.set(report.provider, report);
		}
		if (antigravityReport) {
			reportByProvider.set(ANTIGRAVITY_ACP_PROVIDER_ID, antigravityReport);
		}

		const entries: NightProviderEntry[] = selectedModels.map(model => {
			const report = reportByProvider.get(model.provider);
			const summary = report ? summarizeReportRemaining(report) : {};
			return {
				model,
				remainingPercent: summary.remainingPercent,
				resetsAt: summary.resetsAt,
				consecutiveFailures: 0,
				disabledForNight: false,
			};
		});

		// Prefer providers with higher known remaining quota first.
		entries.sort((a, b) => (b.remainingPercent ?? 50) - (a.remainingPercent ?? 50));
		return new NightBudgetTracker(entries, reservePercent);
	}

	getSnapshots(now: number = Date.now()): NightProviderBudget[] {
		return this.#entries.map(entry => {
			const eligible = this.#isEntryEligible(entry, now);
			let reason = entry.reason;
			if (!eligible && !reason) {
				if (entry.disabledForNight) {
					reason = "circuit-breaker (3 consecutive failures)";
				} else if (entry.cooldownUntil && entry.cooldownUntil > now) {
					reason = `cooling down until ${new Date(entry.cooldownUntil).toISOString()}`;
				} else if (entry.remainingPercent !== undefined && entry.remainingPercent <= this.#reservePercent) {
					reason = `below ${this.#reservePercent}% reserve (${entry.remainingPercent}% left)`;
				}
			}
			return {
				provider: entry.model.provider,
				modelId: entry.model.id,
				modelSpec: `${entry.model.provider}/${entry.model.id}`,
				remainingPercent: entry.remainingPercent,
				resetsAt: entry.resetsAt,
				eligible,
				cooldownUntil: entry.cooldownUntil,
				consecutiveFailures: entry.consecutiveFailures,
				reason,
			};
		});
	}

	#isEntryEligible(entry: NightProviderEntry, now: number): boolean {
		if (entry.disabledForNight) return false;
		if (entry.cooldownUntil !== undefined && entry.cooldownUntil > now) return false;
		if (entry.remainingPercent !== undefined && entry.remainingPercent <= this.#reservePercent) {
			// If a reset timestamp has already passed, the window refreshed; restore full eligibility.
			if (entry.resetsAt !== undefined && entry.resetsAt <= now) {
				entry.remainingPercent = 100;
				entry.resetsAt = undefined;
				entry.cooldownUntil = undefined;
				entry.reason = undefined;
				return true;
			}
			return false;
		}
		return true;
	}

	/** Pick the best eligible provider, preferring highest remaining quota and excluding `excludeSpec` when possible. */
	pickNext(now: number = Date.now(), excludeSpec?: string): NightProviderEntry | undefined {
		const eligible = this.#entries.filter(entry => this.#isEntryEligible(entry, now));
		if (eligible.length === 0) return undefined;
		eligible.sort((a, b) => (b.remainingPercent ?? 50) - (a.remainingPercent ?? 50));
		if (excludeSpec && eligible.length > 1) {
			const other = eligible.find(entry => `${entry.model.provider}/${entry.model.id}` !== excludeSpec);
			if (other) return other;
		}
		return eligible[0];
	}

	recordSuccess(modelSpec: string): void {
		const entry = this.#entries.find(item => `${item.model.provider}/${item.model.id}` === modelSpec);
		if (!entry) return;
		entry.consecutiveFailures = 0;
		entry.reason = undefined;
	}

	recordLimitHit(modelSpec: string, now: number = Date.now(), explicitResetAt?: number): number {
		const entry = this.#entries.find(item => `${item.model.provider}/${item.model.id}` === modelSpec);
		const resetAt =
			explicitResetAt && explicitResetAt > now
				? explicitResetAt
				: entry?.resetsAt && entry.resetsAt > now
					? entry.resetsAt
					: now + DEFAULT_COOLDOWN_MS;
		if (entry) {
			entry.cooldownUntil = resetAt;
			entry.resetsAt = resetAt;
			entry.remainingPercent = 0;
			entry.reason = `quota limit hit; resumes at ${new Date(resetAt).toISOString()}`;
		}
		return resetAt;
	}

	recordFailure(modelSpec: string, errorMessage: string): boolean {
		const entry = this.#entries.find(item => `${item.model.provider}/${item.model.id}` === modelSpec);
		if (!entry) return false;
		entry.consecutiveFailures += 1;
		entry.reason = errorMessage.slice(0, 160);
		if (entry.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
			entry.disabledForNight = true;
			return true;
		}
		return false;
	}

	/** Refresh Antigravity live quota during long runs so 1% reserve triggers early checkpoint + handoff. */
	async refreshAntigravityQuota(agentDir?: string): Promise<NightProviderEntry | undefined> {
		const entry = this.#entries.find(item => item.model.provider === ANTIGRAVITY_ACP_PROVIDER_ID);
		if (!entry) return undefined;
		const report = await fetchAntigravityUsageReport({ agentDir });
		if (!report) return entry;
		const summary = summarizeAntigravityGeminiBudget(report);
		entry.remainingPercent = summary.remainingPercent;
		entry.resetsAt = summary.earliestResetAt;
		return entry;
	}

	/** Return the earliest cooldown/reset timestamp among temporarily limited providers, if any. */
	getEarliestResetAt(now: number = Date.now()): number | undefined {
		let earliest: number | undefined;
		for (const entry of this.#entries) {
			if (entry.disabledForNight) continue;
			const wakeAt =
				entry.cooldownUntil && entry.cooldownUntil > now
					? entry.cooldownUntil
					: entry.resetsAt && entry.resetsAt > now
						? entry.resetsAt
						: undefined;
			if (wakeAt !== undefined && (earliest === undefined || wakeAt < earliest)) {
				earliest = wakeAt;
			}
		}
		return earliest;
	}
}
