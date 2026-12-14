/**
 * Resolved Recall runtime configuration.
 *
 * Source of truth precedence (last wins):
 *   1. Built-in defaults
 *   2. Settings (`recall.*` schema entries via `Settings.get(...)`)
 *   3. `SKC_RECALL_*` environment variables
 *
 * Env wins because operators frequently override per-shell (CI, prod) without
 * touching the persisted settings file.
 */

import { logger } from "@sayknow-cli/utils";
import type { Settings } from "../config/settings";

export type RecallScoping = "global" | "per-project" | "per-project-tagged";

export interface RecallConfig {
	recallApiUrl: string | null;
	recallApiToken: string | null;

	bankId: string | null;
	bankIdPrefix: string;
	scoping: RecallScoping;
	bankMission: string;
	retainMission: string | null;

	autoRecall: boolean;
	autoRetain: boolean;

	retainMode: "full-session" | "last-turn";
	retainEveryNTurns: number;
	retainOverlapTurns: number;
	retainContext: string;

	recallBudget: "low" | "mid" | "high";
	recallMaxTokens: number;
	recallTypes: string[];
	recallContextTurns: number;
	recallMaxQueryChars: number;
	recallPromptPreamble: string;

	debug: boolean;

	mentalModelsEnabled: boolean;
	mentalModelAutoSeed: boolean;
	mentalModelRefreshIntervalMs: number;
	mentalModelMaxRenderChars: number;
}

const VALID_RETAIN_MODES: RecallConfig["retainMode"][] = ["full-session", "last-turn"];
const VALID_BUDGETS: RecallConfig["recallBudget"][] = ["low", "mid", "high"];
const VALID_SCOPINGS: RecallScoping[] = ["global", "per-project", "per-project-tagged"];

const DEFAULT_PREAMBLE =
	"Relevant memories from past conversations (prioritize recent when conflicting). " +
	"Only use memories that are directly useful to continue this conversation; ignore the rest:";

/** Coerce an env var value into a boolean using the OpenCode plugin's semantics. */
function envBool(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	return ["true", "1", "yes"].includes(value.toLowerCase());
}

/**
 * Coerce an env var value into a non-negative int, returning undefined (so the
 * settings value applies) for anything that is not plain digits. `parseInt`
 * alone would read "5turns" as 5, "1e3" as 1 and "-3" as -3.
 */
function envInt(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	if (!/^\d+$/.test(trimmed)) return undefined;
	const n = Number(trimmed);
	return Number.isSafeInteger(n) ? n : undefined;
}

function envString(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	return trimmed.length === 0 ? undefined : trimmed;
}

function pickBudget(value: unknown): RecallConfig["recallBudget"] | undefined {
	return typeof value === "string" && (VALID_BUDGETS as string[]).includes(value)
		? (value as RecallConfig["recallBudget"])
		: undefined;
}

function pickRetainMode(value: unknown): RecallConfig["retainMode"] | undefined {
	return typeof value === "string" && (VALID_RETAIN_MODES as string[]).includes(value)
		? (value as RecallConfig["retainMode"])
		: undefined;
}

function pickScoping(value: unknown): RecallScoping | undefined {
	return typeof value === "string" && (VALID_SCOPINGS as string[]).includes(value)
		? (value as RecallScoping)
		: undefined;
}

/**
 * Load the resolved Recall config.
 *
 * Pure (no I/O) aside from reading from `process.env` and the supplied
 * Settings instance. Tests can pass `Settings.isolated({...})` and stub
 * `process.env` per case.
 */
export function loadRecallConfig(settings: Settings, env: NodeJS.ProcessEnv = process.env): RecallConfig {
	const apiUrlEnv = envString(env.SKC_RECALL_API_URL);
	const apiTokenEnv = envString(env.SKC_RECALL_API_TOKEN);
	const bankIdEnv = envString(env.SKC_RECALL_BANK_ID);
	const bankMissionEnv = envString(env.SKC_RECALL_BANK_MISSION);
	const retainModeEnv = pickRetainMode(env.SKC_RECALL_RETAIN_MODE);
	const recallBudgetEnv = pickBudget(env.SKC_RECALL_RECALL_BUDGET);
	const autoRecallEnv = envBool(env.SKC_RECALL_AUTO_RECALL);
	const autoRetainEnv = envBool(env.SKC_RECALL_AUTO_RETAIN);
	const scopingEnv = pickScoping(env.SKC_RECALL_SCOPING);
	const debugEnv = envBool(env.SKC_RECALL_DEBUG);
	const recallMaxTokensEnv = envInt(env.SKC_RECALL_RECALL_MAX_TOKENS);
	const recallContextTurnsEnv = envInt(env.SKC_RECALL_RECALL_CONTEXT_TURNS);
	const recallMaxQueryCharsEnv = envInt(env.SKC_RECALL_RECALL_MAX_QUERY_CHARS);
	const retainEveryNTurnsEnv = envInt(env.SKC_RECALL_RETAIN_EVERY_N_TURNS);

	// Read from settings (each falls back to its schema default).
	const settingsRetainMode = pickRetainMode(settings.get("recall.retainMode"));
	if (settings.get("recall.retainMode") && !settingsRetainMode) {
		logger.warn("Recall: invalid retainMode setting, falling back to full-session", {
			value: settings.get("recall.retainMode"),
		});
	}
	const settingsRecallBudget = pickBudget(settings.get("recall.budget"));
	const settingsScoping = pickScoping(settings.get("recall.scoping"));
	if (settings.get("recall.scoping") && !settingsScoping) {
		logger.warn("Recall: invalid scoping setting, falling back to per-project-tagged", {
			value: settings.get("recall.scoping"),
		});
	}

	const config: RecallConfig = {
		recallApiUrl: apiUrlEnv ?? settings.get("recall.apiUrl") ?? null,
		recallApiToken: apiTokenEnv ?? settings.get("recall.apiToken") ?? null,

		bankId: bankIdEnv ?? settings.get("recall.bankId") ?? null,
		bankIdPrefix: settings.get("recall.bankIdPrefix") ?? "",
		scoping: scopingEnv ?? settingsScoping ?? "per-project-tagged",
		bankMission: bankMissionEnv ?? settings.get("recall.bankMission") ?? "",
		retainMission: settings.get("recall.retainMission") ?? null,

		autoRecall: autoRecallEnv ?? settings.get("recall.auto"),
		autoRetain: autoRetainEnv ?? settings.get("recall.autoRetain"),

		retainMode: retainModeEnv ?? settingsRetainMode ?? "full-session",
		retainEveryNTurns: retainEveryNTurnsEnv ?? settings.get("recall.retainEveryNTurns"),
		retainOverlapTurns: settings.get("recall.retainOverlapTurns"),
		retainContext: settings.get("recall.retainContext") ?? "skc",

		recallBudget: recallBudgetEnv ?? settingsRecallBudget ?? "mid",
		recallMaxTokens: recallMaxTokensEnv ?? settings.get("recall.maxTokens"),
		recallTypes: settings.get("recall.types") as string[],
		recallContextTurns: recallContextTurnsEnv ?? settings.get("recall.contextTurns"),
		recallMaxQueryChars: recallMaxQueryCharsEnv ?? settings.get("recall.maxQueryChars"),
		recallPromptPreamble: DEFAULT_PREAMBLE,

		debug: debugEnv ?? settings.get("recall.debug"),

		mentalModelsEnabled: settings.get("recall.mentalModelsEnabled"),
		mentalModelAutoSeed: settings.get("recall.mentalModelAutoSeed"),
		mentalModelRefreshIntervalMs: settings.get("recall.mentalModelRefreshIntervalMs"),
		mentalModelMaxRenderChars: settings.get("recall.mentalModelMaxRenderChars"),
	};

	return config;
}

/** Whether the caller has enough config to talk to a Recall server. */
export function isRecallConfigured(config: RecallConfig): config is RecallConfig & { recallApiUrl: string } {
	return typeof config.recallApiUrl === "string" && config.recallApiUrl.length > 0;
}
