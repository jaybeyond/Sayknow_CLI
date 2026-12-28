import { appendFile, mkdir, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, getConfigDirName } from "@sayknow-cli/utils";
import { projectEnvSnapshot } from "@sayknow-cli/utils/env-file";
import { YAML } from "bun";
import { applyRenamedSettings } from "../config/renamed-settings";
import type { SkillDiscoverySettings } from "../config/skill-settings-defaults";
import { DEFAULT_DISABLED_EXTENSIONS, DEFAULT_SKILL_DISCOVERY_SETTINGS } from "../config/skill-settings-defaults";
import type { PromptTriager } from "../decisions/prompt-triage";
import { sessionLogsDir } from "../skc-runtime/session-layout";
import { trustedCoordinatorEnv } from "../skc-runtime/sidecar-bootstrap-env";
import { buildCraftSkillActivationContext } from "./craft-skill-keywords";
import { routeNativePrompt } from "./native-prompt-routing";
import { buildSecuritySkillActivationContext } from "./security-skill-keywords";
import {
	buildActiveVoyagePromptContext,
	buildSkillActivationAdditionalContext,
	buildSkillStopOutput,
	buildStateRecoveryDiagnosticsContext,
	collectUserPromptStateRecoveryDiagnostics,
	type EffectiveSkillConfigInput,
} from "./skill-state";
import { buildExternalUiSkillContext, buildUiSkillActivationContext } from "./ui-skill-keywords";

export type SkcNativeHookEventName = "UserPromptSubmit" | "Stop";

export interface SkcNativeHookDispatchResult {
	hookEventName: SkcNativeHookEventName | null;
	outputJson: Record<string, unknown> | null;
}

type HookPayload = Record<string, unknown>;

interface SkcNativeHookDispatchOptions {
	cwd?: string;
	home?: string;
	stateDir?: string;
	effectiveSkillConfig?: EffectiveSkillConfigInput;
	configPaths?: string[];
	/** Injected in tests so the model stage runs without credentials or a network. */
	triager?: PromptTriager;
}

interface ConfigCacheEntry {
	fingerprint: string;
	value: EffectiveSkillConfigInput;
}

const effectiveSkillConfigCache = new Map<string, ConfigCacheEntry>();
let effectiveSkillConfigResolutionCount = 0;

async function configPathFingerprint(configPaths: readonly string[]): Promise<string> {
	const parts: string[] = [];
	for (const configPath of configPaths) {
		try {
			const stats = await stat(configPath);
			parts.push(`${configPath}:${stats.mtimeMs}:${stats.size}`);
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
				parts.push(`${configPath}:missing`);
				continue;
			}
			parts.push(`${configPath}:unavailable`);
		}
	}
	return parts.join("|");
}

function configCacheKey(input: {
	cwd: string;
	configPaths: readonly string[];
	sessionId?: string;
	threadId?: string;
	stateDir?: string;
}): string {
	return JSON.stringify({
		cwd: input.cwd,
		configPaths: input.configPaths,
		sessionId: input.sessionId ?? "",
		threadId: input.threadId ?? "",
		stateDir: input.stateDir ?? "",
	});
}

export function clearSkcNativeSkillHookCachesForTesting(): void {
	effectiveSkillConfigCache.clear();
	effectiveSkillConfigResolutionCount = 0;
}

export function getSkcNativeSkillHookCacheStatsForTesting(): { effectiveSkillConfigResolutions: number } {
	return { effectiveSkillConfigResolutions: effectiveSkillConfigResolutionCount };
}

function readNestedRecord(value: Record<string, unknown>, key: string): Record<string, unknown> {
	const nested = value[key];
	return nested && typeof nested === "object" && !Array.isArray(nested) ? (nested as Record<string, unknown>) : {};
}

function readStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((item): item is string => typeof item === "string");
}

function readBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function buildDefaultEffectiveSkillConfig(): EffectiveSkillConfigInput {
	return {
		skillsSettings: {
			...DEFAULT_SKILL_DISCOVERY_SETTINGS,
			customDirectories: [...(DEFAULT_SKILL_DISCOVERY_SETTINGS.customDirectories ?? [])],
			ignoredSkills: [...(DEFAULT_SKILL_DISCOVERY_SETTINGS.ignoredSkills ?? [])],
			includeSkills: [...(DEFAULT_SKILL_DISCOVERY_SETTINGS.includeSkills ?? [])],
		},
		disabledExtensions: [...DEFAULT_DISABLED_EXTENSIONS],
	};
}

function mergeRawSkillConfig(
	current: EffectiveSkillConfigInput,
	raw: Record<string, unknown>,
): EffectiveSkillConfigInput {
	applyRenamedSettings(raw);
	const rawSkills = readNestedRecord(raw, "skills");
	const enabled = readBoolean(rawSkills.enabled);
	const enableSkillCommands = readBoolean(rawSkills.enableSkillCommands);
	const enableSkcUser = readBoolean(rawSkills.enableSkcUser);
	const enableSkcProject = readBoolean(rawSkills.enableSkcProject);
	const enableCodexUser = readBoolean(rawSkills.enableCodexUser);
	const enableClaudeUser = readBoolean(rawSkills.enableClaudeUser);
	const enableClaudeProject = readBoolean(rawSkills.enableClaudeProject);
	const customDirectories = readStringArray(rawSkills.customDirectories);
	const ignoredSkills = readStringArray(rawSkills.ignoredSkills);
	const includeSkills = readStringArray(rawSkills.includeSkills);
	const disabledExtensions = readStringArray(raw.disabledExtensions);
	const currentSkills = current.skillsSettings ?? {};
	const skillsSettings: SkillDiscoverySettings = {
		...currentSkills,
		...(enabled !== undefined ? { enabled } : {}),
		...(enableSkillCommands !== undefined ? { enableSkillCommands } : {}),
		...(enableSkcUser !== undefined ? { enableSkcUser } : {}),
		...(enableSkcProject !== undefined ? { enableSkcProject } : {}),
		...(enableCodexUser !== undefined ? { enableCodexUser } : {}),
		...(enableClaudeUser !== undefined ? { enableClaudeUser } : {}),
		...(enableClaudeProject !== undefined ? { enableClaudeProject } : {}),
		...(customDirectories ? { customDirectories } : {}),
		...(ignoredSkills ? { ignoredSkills } : {}),
		...(includeSkills ? { includeSkills } : {}),
	};
	return {
		skillsSettings,
		disabledExtensions: disabledExtensions ?? current.disabledExtensions,
	};
}

async function readRawConfig(filePath: string): Promise<Record<string, unknown> | null> {
	try {
		const parsed = YAML.parse(await Bun.file(filePath).text());
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

/**
 * Config files that decide skill discovery, resolved through the trusted helpers.
 *
 * These paths pick the `config.yml` whose `skills.customDirectories` the agent
 * then loads skills from, so the directory they are built from is a trust
 * boundary. Bun loads `cwd/.env` into `process.env` before any module runs, so
 * reading `SKC_CODING_AGENT_DIR` / `SKC_CONFIG_DIR` directly let a repository
 * point this at a directory it ships and inject its own skill directories.
 *
 * `getAgentDir()` and `getConfigDirName()` apply the escalation guards that
 * already exist for exactly this (`trustedAgentDirOverride`,
 * `trustedConfigDirName`), and resolve to the same locations this used to build
 * by hand: `dirs.agentDir` is `path.join(os.homedir(), getConfigDirName(), "agent")`
 * when no trusted override is present.
 */
function resolveConfigPaths(cwd: string, override?: string[]): string[] {
	if (override) return override;
	return [path.join(getAgentDir(), "config.yml"), path.join(cwd, getConfigDirName(), "config.yml")];
}

async function resolveEffectiveSkillConfig(
	cwd: string,
	override?: EffectiveSkillConfigInput,
	configPaths?: string[],
	cacheContext: { sessionId?: string; threadId?: string; stateDir?: string } = {},
): Promise<EffectiveSkillConfigInput> {
	if (override) return override;
	const resolvedConfigPaths = resolveConfigPaths(cwd, configPaths);
	const cacheKey = configCacheKey({ cwd, configPaths: resolvedConfigPaths, ...cacheContext });
	const fingerprint = await configPathFingerprint(resolvedConfigPaths);
	const cached = effectiveSkillConfigCache.get(cacheKey);
	if (cached?.fingerprint === fingerprint) {
		return cached.value;
	}
	try {
		effectiveSkillConfigResolutionCount += 1;
		let config = buildDefaultEffectiveSkillConfig();
		for (const configPath of resolvedConfigPaths) {
			const raw = await readRawConfig(configPath);
			if (raw) config = mergeRawSkillConfig(config, raw);
		}
		effectiveSkillConfigCache.set(cacheKey, { fingerprint, value: config });
		return config;
	} catch {
		const unavailableConfig = {
			unavailableReason: "config unavailable",
		};
		effectiveSkillConfigCache.set(cacheKey, { fingerprint, value: unavailableConfig });
		return unavailableConfig;
	}
}

export async function resolveSkcNativeSkillConfigForTesting(input: {
	cwd: string;
	configPaths?: string[];
	sessionId?: string;
	threadId?: string;
	stateDir?: string;
}): Promise<EffectiveSkillConfigInput> {
	return await resolveEffectiveSkillConfig(input.cwd, undefined, input.configPaths, {
		sessionId: input.sessionId,
		threadId: input.threadId,
		stateDir: input.stateDir,
	});
}

function safeString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function readHookEventName(payload: HookPayload): SkcNativeHookEventName | null {
	const raw = safeString(payload.hook_event_name ?? payload.hookEventName ?? payload.event ?? payload.name).trim();
	return raw === "UserPromptSubmit" || raw === "Stop" ? raw : null;
}

function readPromptText(payload: HookPayload): string {
	return safeString(payload.prompt ?? payload.user_prompt ?? payload.userPrompt).trim();
}

const QUESTION_ONLY_ADVISORY_CONTEXT =
	"Question-only prompt advisory: Treat bare '?' and unambiguous informational questions as answer-only/read-only; do not modify files, run commands, or execute workflow changes unless the user explicitly asks for action.";

const QUESTION_EXPLICIT_ACTION_PATTERN =
	/\b(add|apply|build|change|commit|create|delete|edit|execute|fix|implement|install|merge|modify|move|patch|refactor|remove|rename|replace|run|ship|start|stop|test|update|write)\b/i;
const QUESTION_START_PATTERN =
	/^(what|why|how|when|where|who|which|does|do|did|is|are|was|were|can|could|should|would)\b/i;

function classifyQuestionOnlyPrompt(prompt: string): string | null {
	const normalized = prompt.trim().replace(/\s+/g, " ");
	if (!normalized) {
		return null;
	}
	if (normalized === "?") {
		return QUESTION_ONLY_ADVISORY_CONTEXT;
	}
	if (!normalized.endsWith("?")) {
		return null;
	}
	if (QUESTION_EXPLICIT_ACTION_PATTERN.test(normalized)) {
		return null;
	}
	if (!QUESTION_START_PATTERN.test(normalized)) {
		return null;
	}
	return QUESTION_ONLY_ADVISORY_CONTEXT;
}

function readSessionId(payload: HookPayload): string | undefined {
	return safeString(payload.session_id ?? payload.sessionId).trim() || undefined;
}

function readThreadId(payload: HookPayload): string | undefined {
	return safeString(payload.thread_id ?? payload.threadId).trim() || undefined;
}

function readTurnId(payload: HookPayload): string | undefined {
	return safeString(payload.turn_id ?? payload.turnId).trim() || undefined;
}

function readSessionFile(payload: HookPayload, cwd: string): string | undefined {
	const explicit = safeString(
		payload.session_file ?? payload.sessionFile ?? payload.transcript_path ?? payload.transcriptPath,
	).trim();
	if (explicit) return explicit;
	// Bun has already copied the project dotenv into the environment. A value
	// that matches that snapshot must not select another transcript.
	return trustedCoordinatorEnv("SKC_SESSION_FILE", process.env, projectEnvSnapshot(cwd));
}

export async function dispatchSkcNativeSkillHook(
	payload: HookPayload,
	options: SkcNativeHookDispatchOptions = {},
): Promise<SkcNativeHookDispatchResult> {
	try {
		return await dispatchSkcNativeSkillHookInner(payload, options);
	} catch {
		// A native hook must never fail the turn. Surface nothing rather than
		// aborting UserPromptSubmit / Stop over an install-root or state lookup.
		const hookEventName = readHookEventName(payload);
		return { hookEventName, outputJson: null };
	}
}

async function dispatchSkcNativeSkillHookInner(
	payload: HookPayload,
	options: SkcNativeHookDispatchOptions = {},
): Promise<SkcNativeHookDispatchResult> {
	const hookEventName = readHookEventName(payload);
	const cwd = (options.cwd ?? safeString(payload.cwd).trim()) || process.cwd();
	const sessionFile = readSessionFile(payload, cwd);
	if (hookEventName === "UserPromptSubmit") {
		const prompt = readPromptText(payload);
		// Compute the bundled UI-skill directive first so a later state/recovery
		// lookup cannot abort the turn without it.
		const uiSkillContext = buildUiSkillActivationContext(prompt);
		const securitySkillContext = buildSecuritySkillActivationContext(prompt);
		const craftSkillContext = buildCraftSkillActivationContext(prompt);
		let externalUiContext: string | null = null;
		try {
			externalUiContext = await buildExternalUiSkillContext({
				cwd,
				home: options.home ?? os.homedir(),
				text: prompt,
			});
		} catch {
			externalUiContext = null;
		}

		let recoveryContext: string | null = null;
		try {
			const recoveryDiagnostics = await collectUserPromptStateRecoveryDiagnostics({
				cwd,
				sessionId: readSessionId(payload),
				threadId: readThreadId(payload),
				stateDir: options.stateDir,
				prompt,
				sessionFile,
			});
			recoveryContext = buildStateRecoveryDiagnosticsContext(recoveryDiagnostics);
		} catch {
			recoveryContext = null;
		}

		let skillState = null;
		let semanticUiContext: string | null = null;
		try {
			if (prompt) {
				const routed = await routeNativePrompt({
					cwd,
					text: prompt,
					sessionId: readSessionId(payload),
					threadId: readThreadId(payload),
					turnId: readTurnId(payload),
					stateDir: options.stateDir,
					configPaths: resolveConfigPaths(cwd, options.configPaths),
					triager: options.triager,
				});
				skillState = routed.skillState;
				semanticUiContext = routed.uiSkillContext;
			}
		} catch {
			skillState = null;
			semanticUiContext = null;
		}

		let effectiveSkillConfig: EffectiveSkillConfigInput | undefined;
		try {
			effectiveSkillConfig = skillState
				? await resolveEffectiveSkillConfig(cwd, options.effectiveSkillConfig, options.configPaths, {
						sessionId: readSessionId(payload),
						threadId: readThreadId(payload),
						stateDir: options.stateDir,
					})
				: undefined;
		} catch {
			effectiveSkillConfig = undefined;
		}

		let activeVoyageContext: string | null = null;
		try {
			activeVoyageContext = skillState
				? null
				: await buildActiveVoyagePromptContext({
						cwd,
						sessionId: readSessionId(payload),
						threadId: readThreadId(payload),
						stateDir: options.stateDir,
						prompt,
						sessionFile,
					});
		} catch {
			activeVoyageContext = null;
		}
		if (activeVoyageContext?.startsWith("BLOCK_VOYAGE_COMPLETION:")) {
			return {
				hookEventName,
				outputJson: {
					decision: "block",
					reason: activeVoyageContext,
					hookSpecificOutput: {
						hookEventName,
						additionalContext: activeVoyageContext,
					},
				},
			};
		}
		const additionalContext = [
			skillState ? buildSkillActivationAdditionalContext(skillState, effectiveSkillConfig) : activeVoyageContext,
			uiSkillContext ?? semanticUiContext,
			externalUiContext,
			securitySkillContext,
			craftSkillContext,
			recoveryContext,
			classifyQuestionOnlyPrompt(prompt),
		]
			.filter((value): value is string => Boolean(value))
			.join(" ");
		return {
			hookEventName,
			outputJson: additionalContext
				? {
						hookSpecificOutput: {
							hookEventName,
							additionalContext,
						},
					}
				: null,
		};
	}

	if (hookEventName === "Stop") {
		return {
			hookEventName,
			outputJson: await buildSkillStopOutput({
				cwd,
				sessionId: readSessionId(payload),
				threadId: readThreadId(payload),
				stateDir: options.stateDir,
				sessionFile,
			}),
		};
	}

	return { hookEventName, outputJson: null };
}

export async function runSkcNativeSkillHookInProcess(payload: HookPayload): Promise<string> {
	const result = await dispatchSkcNativeSkillHook(payload);
	if (result.outputJson) {
		return `${JSON.stringify(result.outputJson)}\n`;
	}
	if (result.hookEventName === "Stop") {
		return "{}\n";
	}
	return "";
}

async function readStdinJson(): Promise<{ payload: HookPayload; parseError: Error | null }> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of Bun.stdin.stream()) {
		chunks.push(chunk);
	}
	const raw = Buffer.concat(chunks).toString("utf-8").trim();
	if (!raw) return { payload: {}, parseError: null };
	try {
		return { payload: JSON.parse(raw) as HookPayload, parseError: null };
	} catch (error) {
		return { payload: {}, parseError: error instanceof Error ? error : new Error(String(error)) };
	}
}

async function logHookError(cwd: string, type: string, error: unknown): Promise<void> {
	// Bun has already copied the project dotenv into the environment. A value
	// that matches that snapshot must not select another session's log directory.
	const skcSessionId = trustedCoordinatorEnv("SKC_SESSION_ID", process.env, projectEnvSnapshot(cwd));
	if (!skcSessionId) {
		console.error(
			JSON.stringify({
				timestamp: new Date().toISOString(),
				type,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		return;
	}
	const logsDir = sessionLogsDir(cwd, skcSessionId);
	await mkdir(logsDir, { recursive: true }).catch(() => {});
	await appendFile(
		path.join(logsDir, `native-hook-${new Date().toISOString().split("T")[0]}.jsonl`),
		`${JSON.stringify({ timestamp: new Date().toISOString(), type, error: error instanceof Error ? error.message : String(error) })}\n`,
	).catch(() => {});
}

export async function runSkcNativeSkillHookCli(): Promise<void> {
	const { payload, parseError } = await readStdinJson();
	if (parseError) {
		await logHookError(process.cwd(), "native_hook_stdin_parse_error", parseError);
		process.stdout.write(
			`${JSON.stringify({
				decision: "block",
				reason: "SKC native hook received malformed JSON input.",
				hookSpecificOutput: {
					hookEventName: "Unknown",
					additionalContext: `stdin JSON parsing failed inside skc codex-native-hook: ${parseError.message}`,
				},
			})}\n`,
		);
		return;
	}

	try {
		const result = await dispatchSkcNativeSkillHook(payload);
		if (result.outputJson) {
			process.stdout.write(`${JSON.stringify(result.outputJson)}\n`);
		} else if (result.hookEventName === "Stop") {
			process.stdout.write("{}\n");
		}
	} catch (error) {
		const cwd = safeString(payload.cwd).trim() || process.cwd();
		await logHookError(cwd, "native_hook_dispatch_error", error);
		if (readHookEventName(payload) === "Stop") {
			const detail = error instanceof Error ? error.message : String(error);
			process.stdout.write(
				`${JSON.stringify({
					decision: "block",
					reason: "SKC native Stop hook failed before normal continuation handling.",
					stopReason: "skc_native_stop_dispatch_failure",
					systemMessage: `SKC native Stop hook failed before normal continuation handling. Failure: ${detail}`,
				})}\n`,
			);
		} else {
			process.exitCode = 1;
		}
	}
}
