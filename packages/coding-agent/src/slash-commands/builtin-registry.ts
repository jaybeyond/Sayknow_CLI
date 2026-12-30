import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ThinkingLevel } from "@sayknow-cli/agent-core";
import { type Model, modelsAreEqual } from "@sayknow-cli/ai";
import { getOAuthProviders } from "@sayknow-cli/ai/utils/oauth";
import { PET_SKIN_IDS, PET_SKINS, type PetMode, Spacer, Text } from "@sayknow-cli/tui";
import { setProjectDir } from "@sayknow-cli/utils";
import { jobElapsedMs } from "../async";
import { materializeActiveModelProfileAssignments } from "../config/model-profile-activation";
import {
	SKC_MODEL_ASSIGNMENT_TARGET_IDS,
	SKC_MODEL_ASSIGNMENT_TARGETS,
	type SkcModelAssignmentTargetId,
} from "../config/model-registry";

import {
	extractExplicitThinkingSelector,
	formatModelSelectorValue,
	parseModelPattern,
	parseModelString,
	splitSelectorThinkingSuffix,
} from "../config/model-resolver";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../discovery/helpers.js";
import { td } from "../i18n";
import { resolveMemoryBackend } from "../memory-backend";
import { DynamicBorder } from "../modes/components/dynamic-border";
import {
	ANTIGRAVITY_LOGIN_ALIASES,
	ANTIGRAVITY_LOGIN_ID,
	RETIRED_GOOGLE_LOGIN_PROVIDER_IDS,
	RETIRED_GOOGLE_LOGIN_WARNING,
} from "../modes/components/oauth-selector";
import { theme } from "../modes/theme/theme";
import {
	type ComposerSubmissionOptions,
	canApplyComposerSubmission,
	type InteractiveModeContext,
} from "../modes/types";
import { NightBudgetTracker } from "../night/budget";
import { appendPinnedIdea, getDefaultNightHome, mineNightIdeas, readPinnedQueue } from "../night/miner";
import { findLatestNightDir } from "../night/report";
import {
	buildNotificationStatusReport,
	checkNotificationHealth,
	formatNotificationHealthReport,
	formatNotificationRecoveryReport,
	formatNotificationStatusReport,
	formatNotificationTestResult,
	recoverNotifications,
	sendNotificationTest,
} from "../sdk/bus/notification-service";
import { computeCacheMissCostSummary, formatCacheMissSummaryLines } from "../session/cache-economics";
import { formatSessionImportSummary, runSessionImportCommand } from "../session-import";
import { formatModelOnboardingGuidance } from "../setup/model-onboarding-guidance";
import {
	addApiCompatibleProvider,
	formatProviderPresetChoices,
	formatProviderPresetList,
	formatProviderSetupResult,
	parseProviderCompatibility,
} from "../setup/provider-onboarding";
import { carryThinkingLevelToModel, parseThinkingLevel } from "../thinking";
import {
	getComputerControllerIfAvailable,
	getComputerSupervisorStatusForUser,
	isComputerCallable,
	isComputerSupportedPlatform,
	resetComputerSupervisorForUser,
} from "../tools/computer";
import {
	deleteUserAppNote,
	listEffectiveAppNotes,
	resolveAppNotesPath,
	setUserAppNote,
} from "../tools/computer/app-notes";
import {
	getComputerRecordingForOwner,
	startComputerRecording,
	stopComputerRecordingForOwner,
} from "../tools/computer/recording";
import { resolveDisplaySelector, syncComputerIndicatorConfig } from "../tools/computer/runtime";
import {
	deleteComputerTrace,
	getActiveComputerTraceRecorder,
	getComputerTracePath,
	listComputerTraces,
} from "../tools/computer/trace";
import { getDisplayChangelogEntries } from "../utils/changelog";
import {
	beginSessionTitleGeneration,
	invalidateSessionTitleGeneration,
	isSessionTitleGenerationCurrent,
} from "../utils/session-title-generation";
import { buildConversationTitleInput, generateSessionTitle, titleInputObfuscator } from "../utils/title-generator";
import { buildContextReportText } from "./helpers/context-report";
import { buildFastStatusReport } from "./helpers/fast-status-report";
import { formatDuration } from "./helpers/format";
import { commandConsumed, errorMessage, parseSlashCommand, parseSubcommand, usage } from "./helpers/parse";
import { handleSshAcp } from "./helpers/ssh";
import { buildUsageReportText } from "./helpers/usage-report";
import type {
	BuiltinSlashCommand,
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

export type { BuiltinSlashCommand, SubcommandDef } from "./types";

/** TUI-specific runtime accepted by `executeBuiltinSlashCommand`. */
export type BuiltinSlashCommandRuntime = TuiSlashCommandRuntime & {
	composer?: ComposerSubmissionOptions;
};

function canClearComposer(runtime: BuiltinSlashCommandRuntime): boolean {
	return canApplyComposerSubmission(runtime.composer, runtime.ctx.editor);
}

const COMPUTER_RECORD_USAGE =
	"Usage: /computer record start <name> [--include-text] | record stop | record list | record delete <name>";

/** `/computer record …`: recording is owned by this session's settings object. */
async function handleComputerRecordCommand(args: string[], runtime: BuiltinSlashCommandRuntime): Promise<void> {
	const [action = "", ...rest] = args;
	const settings = runtime.ctx.settings;
	switch (action.toLowerCase()) {
		case "start": {
			const names = rest.filter(arg => !arg.startsWith("--"));
			const flags = rest.filter(arg => arg.startsWith("--"));
			if (names.length !== 1 || flags.some(flag => flag !== "--include-text")) {
				runtime.ctx.showError(COMPUTER_RECORD_USAGE);
				return;
			}
			const recorder = await startComputerRecording(settings, {
				name: names[0],
				includeText: flags.includes("--include-text"),
				onLimit: reason =>
					runtime.ctx.showWarning(
						`Computer recording stopped capturing steps (${reason === "max_steps" ? "5,000 step" : "5MB"} limit). Run /computer record stop to save it.`,
					),
			});
			runtime.ctx.showStatus(
				`Recording computer actions to ${recorder.path}${recorder.includeText ? " (typed text included except secure fields)" : " (typed text replaced by parameters)"}.`,
			);
			return;
		}
		case "stop": {
			const result = await stopComputerRecordingForOwner(settings);
			if (!result) {
				runtime.ctx.showStatus("No computer recording is active in this session.");
				return;
			}
			runtime.ctx.showStatus(
				`Saved computer trace ${result.path} (${result.steps} steps${result.truncated ? ", truncated at limit" : ""}).`,
			);
			return;
		}
		case "list": {
			const traces = await listComputerTraces();
			runtime.ctx.showStatus(
				traces.length === 0
					? "No computer traces recorded."
					: ["Computer traces:", ...traces.map(entry => `  ${entry.name}  ${entry.path}`)].join("\n"),
			);
			return;
		}
		case "delete": {
			if (rest.length !== 1) {
				runtime.ctx.showError(COMPUTER_RECORD_USAGE);
				return;
			}
			if (getActiveComputerTraceRecorder()?.path === getComputerTracePath(rest[0])) {
				runtime.ctx.showError("Stop the active recording before deleting it.");
				return;
			}
			runtime.ctx.showStatus(
				(await deleteComputerTrace(rest[0]))
					? `Deleted computer trace ${rest[0]}.`
					: `No computer trace named ${rest[0]}.`,
			);
			return;
		}
		default:
			runtime.ctx.showError(COMPUTER_RECORD_USAGE);
	}
}

const PET_COMMAND_OPTIONS: ReadonlyArray<{ name: string; mode: PetMode; description: string }> = [
	{ name: "off", mode: "off", description: "Hide the pet" },
	// Names come from the skin registry so `/pet`, both selectors and the
	// confirmation status line always speak the same skin name.
	...PET_SKIN_IDS.map(id => ({ name: PET_SKINS[id].label, mode: id, description: PET_SKINS[id].description })),
];
const PET_COMMAND_HINT = `[${PET_COMMAND_OPTIONS.map(option => option.name).join("|")}]`;
/**
 * Deprecated inputs kept accepted for compatibility (`/pet on|red|blue`, plus the
 * `RedSayknow`/`BlueSayknow` spellings this command accepted before the skin
 * registry became its only name source).
 * Display, completion, and inline hints stay canonical (`PET_COMMAND_OPTIONS`).
 */
const PET_COMMAND_DEPRECATED_INPUTS: Readonly<Record<string, PetMode>> = {
	on: "red",
	red: "red",
	blue: "blue",
	redsayknow: "red",
	bluesayknow: "blue",
};

type SkcModelBatchAssignmentTargetId = "all-role-agents" | "all-targets";
type ParsedModelCommandArgs =
	| { kind: "summary" }
	| { kind: "assign"; targetId: SkcModelAssignmentTargetId | SkcModelBatchAssignmentTargetId; selector: string };

const SKC_MODEL_ROLE_AGENT_TARGET_IDS: SkcModelAssignmentTargetId[] = ["executor", "architect", "planner", "critic"];

function fastStatusRoleTargets(): Array<{ id: SkcModelAssignmentTargetId; label: string; isSubagentRole: boolean }> {
	return SKC_MODEL_ASSIGNMENT_TARGET_IDS.map(id => ({
		id,
		label: SKC_MODEL_ASSIGNMENT_TARGETS[id].tag ?? id.toUpperCase(),
		isSubagentRole: SKC_MODEL_ASSIGNMENT_TARGETS[id].settingsPath === "task.agentModelOverrides",
	}));
}

async function regenerateSessionTitle(runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	try {
		const generation = beginSessionTitleGeneration(runtime.sessionManager);
		const activeCwd = runtime.sessionManager.getCwd();
		const obfuscateText = await titleInputObfuscator(runtime.settings, activeCwd);
		const input = buildConversationTitleInput(runtime.session.messages, obfuscateText);
		if (!input) {
			return usage("Nothing to summarize yet. Pass a title: /rename <title>", runtime);
		}

		const generated = await generateSessionTitle(
			input,
			runtime.session.modelRegistry,
			runtime.settings,
			runtime.session.sessionId,
			runtime.session.model,
			provider => runtime.session.agent.metadataForProvider(provider),
			activeCwd,
		);
		// A newer prompt, message, or explicit rename landed while the model ran: drop this result.
		if (
			!isSessionTitleGenerationCurrent(runtime.sessionManager, generation) ||
			buildConversationTitleInput(runtime.session.messages, obfuscateText) !== input
		)
			return commandConsumed();
		if (!generated) {
			return usage("Could not generate a session title. Pass one: /rename <title>", runtime);
		}

		const stored = await runtime.sessionManager.setSessionName(generated, "user");
		if (!stored) {
			await runtime.output("Session name not changed (a user-set name takes precedence).");
			return commandConsumed();
		}
		await runtime.notifyTitleChanged?.();
		await runtime.output(`Session renamed to ${generated}.`);
		return commandConsumed();
	} catch (err) {
		return usage(`Rename failed: ${errorMessage(err)}`, runtime);
	}
}

function toSlashCommandRuntime(runtime: TuiSlashCommandRuntime): SlashCommandRuntime {
	const ctx = runtime.ctx;
	return {
		session: ctx.session,
		sessionManager: ctx.sessionManager,
		settings: ctx.settings,
		cwd: ctx.sessionManager.getCwd(),
		output: (text: string) => {
			ctx.showStatus(text);
		},
		refreshCommands: () => ctx.refreshSlashCommandState(),
		reloadPlugins: async () => {
			const projectPath = await resolveActiveProjectRegistryPath(ctx.sessionManager.getCwd());
			clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
			await ctx.refreshSlashCommandState();
			await ctx.session.refreshSshTool({ activateIfAvailable: true });
		},
		notifyTitleChanged: () => {
			ctx.statusLine.invalidate();
			ctx.updateEditorBorderColor();
			ctx.ui.requestRender();
		},
		notifyConfigChanged: () => ctx.notifyConfigChanged?.(),
	};
}

async function updateSessionStar(
	starred: boolean,
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	if (command.args) return usage(`Usage: /${starred ? "star" : "unstar"}`, runtime);
	if (!runtime.sessionManager.isPersisted()) {
		await runtime.output("Session stars require a persisted session.");
		return commandConsumed();
	}
	const changed = await runtime.sessionManager.setSessionStarred(starred);
	await runtime.output(
		changed
			? starred
				? "Session starred."
				: "Session unstarred."
			: starred
				? "Session is already starred."
				: "Session is not starred.",
	);
	return commandConsumed();
}

const FALLBACK_USAGE =
	"Usage: /fallback [add <model> | remove <number|model> | clear | auto on|off]\n" +
	"Models listed here run, in order, after the default model when it is blocked (no login, quota, auth or server errors).";

/** Show or edit what runs when the default model is blocked. */
async function handleFallbackCommand(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const { verb, rest } = parseSubcommand(command.args);
	const added = runtime.settings.get("fallback.models");
	const save = async (models: string[], message: string): Promise<SlashCommandResult> => {
		runtime.settings.set("fallback.models", models);
		await runtime.notifyConfigChanged?.();
		await runtime.output(`${message}\n\n${formatFallbackChain(runtime)}`);
		return commandConsumed();
	};
	switch (verb) {
		case "":
		case "show":
		case "list":
			await runtime.output(formatFallbackChain(runtime));
			return commandConsumed();
		case "add": {
			if (!rest) return usage(FALLBACK_USAGE, runtime);
			const resolution = await resolveModelCommandSelection(runtime, rest);
			if (!resolution.ok) return usage(resolution.failure.message, runtime);
			const { model, thinkingLevel } = resolution.selection;
			const selector = formatModelSelectorValue(`${model.provider}/${model.id}`, thinkingLevel);
			if (added.includes(selector)) {
				await runtime.output(`${selector} is already a fallback.\n\n${formatFallbackChain(runtime)}`);
				return commandConsumed();
			}
			return save([...added, selector], `Added fallback: ${selector}`);
		}
		case "remove":
		case "rm": {
			const index = /^\d+$/.test(rest) ? Number(rest) - 1 : added.indexOf(rest);
			const target = added[index];
			if (!rest || target === undefined) {
				return usage(
					added.length === 0
						? "No fallback models are set. Add one with /fallback add <model>."
						: `Remove by number (1-${added.length}) or exact selector: ${added.join(", ")}`,
					runtime,
				);
			}
			return save(
				added.filter((_, position) => position !== index),
				`Removed fallback: ${target}`,
			);
		}
		case "clear":
			return save([], "Cleared fallback models.");
		case "auto": {
			const value = rest.toLowerCase();
			if (value !== "on" && value !== "off") return usage("Usage: /fallback auto on|off", runtime);
			runtime.settings.set("fallback.auto", value === "on");
			await runtime.notifyConfigChanged?.();
			await runtime.output(`Automatic fallback ${value}.\n\n${formatFallbackChain(runtime)}`);
			return commandConsumed();
		}
		default:
			return usage(FALLBACK_USAGE, runtime);
	}
}

function formatFallbackChain(runtime: SlashCommandRuntime): string {
	const auto = runtime.settings.get("fallback.auto");
	const added = new Set(runtime.settings.get("fallback.models"));
	const { entries, activeIndex, appendedFrom } = runtime.session.getDefaultFallbackChain();
	const width = Math.max(0, ...entries.map(entry => entry.length));
	const lines = [`Model fallback (automatic: ${auto ? "on" : "off"})`];
	if (entries.length === 0) lines.push("  (no default model)");
	entries.forEach((entry, index) => {
		const source = index < appendedFrom ? (index === 0 ? "default" : "chain") : added.has(entry) ? "added" : "auto";
		const inUse = index === activeIndex ? "  ← in use" : "";
		lines.push(`  ${index + 1}. ${entry.padEnd(width)}  ${source}${inUse}`);
	});
	if (entries.length === 1) {
		lines.push(
			auto
				? "  Nothing to fall back to yet: log in to another provider (/login) or add one with /fallback add <model>."
				: "  Nothing to fall back to: add a model with /fallback add <model> or turn on /fallback auto on.",
		);
	}
	if (auto && runtime.settings.get("enabledModels").length > 0) {
		lines.push("  enabledModels restricts this session, so automatic picks are off; added models still apply.");
	}
	lines.push(
		`Each model gets ${runtime.settings.get("fallback.maxAttempts")} tries; a blocked or exhausted account first hands over to the provider's next logged-in account (order: ${runtime.session.modelRegistry.authStorage.getCredentialRankingMode()}).`,
		"/fallback add <model> · remove <n> · clear · auto on|off",
	);
	return lines.join("\n");
}

function parseProviderSetupSlashArgs(args: string): {
	preset?: string;
	compat?: string;
	provider?: string;
	baseUrl?: string;
	apiKeyEnv?: string;
	rejectedRawApiKey: boolean;
	force: boolean;
	models: string[];
} {
	const tokens = args.split(/\s+/).filter(Boolean);
	const result: {
		preset?: string;
		compat?: string;
		provider?: string;
		baseUrl?: string;
		apiKeyEnv?: string;
		rejectedRawApiKey: boolean;
		force: boolean;
		models: string[];
	} = {
		force: false,
		models: [],
		rejectedRawApiKey: false,
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--force" || token === "-f") {
			result.force = true;
			continue;
		}
		if (!token.startsWith("-") && !result.preset) {
			result.preset = token;
			continue;
		}
		const value = tokens[i + 1];
		if (!value) continue;
		if (token === "--preset") {
			result.preset = value;
			i += 1;
		} else if (token === "--compat") {
			result.compat = value;
			i += 1;
		} else if (token === "--provider") {
			result.provider = value;
			i += 1;
		} else if (token === "--base-url") {
			result.baseUrl = value;
			i += 1;
		} else if (token === "--api-key") {
			result.rejectedRawApiKey = true;
			i += 1;
		} else if (token === "--api-key-env") {
			result.apiKeyEnv = value;
			i += 1;
		} else if (token === "--model" || token === "--models") {
			result.models.push(value);
			i += 1;
		}
	}
	return result;
}

function providerSetupUsage(): string {
	return [
		"Provider onboarding",
		`Presets: /provider add --preset <${formatProviderPresetChoices()}> [--force]`,
		"API providers: /provider add --compat <openai|anthropic> --provider <id> --base-url <url> --api-key-env <ENV> --model <model> [--force]",
		`Available presets:\n${formatProviderPresetList()}`,
		"OAuth/subscription providers: /provider login [provider-id] or /login [provider-id]",
		"Headless OAuth callbacks can be pasted with /login <redirect URL or code>.",
	].join("\n");
}

function formatModelAssignmentSummary(runtime: SlashCommandRuntime): string {
	const agentModelOverrides = runtime.settings.get("task.agentModelOverrides");
	const lines = ["Model assignments:"];
	for (const targetId of SKC_MODEL_ASSIGNMENT_TARGET_IDS) {
		const target = SKC_MODEL_ASSIGNMENT_TARGETS[targetId];
		const modelSelector =
			target.settingsPath === "modelRoles" ? runtime.settings.getModelRole(targetId) : agentModelOverrides[targetId];
		lines.push(`  ${target.tag ?? target.id.toUpperCase()} (${target.name}): ${modelSelector ?? "(unset)"}`);
	}
	return lines.join("\n");
}

function parseModelCommandArgs(args: string): ParsedModelCommandArgs {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const first = tokens[0]?.toLowerCase();
	if (first === "roles" || first === "assignments") return { kind: "summary" };

	const parseTarget = (
		token: string | undefined,
	): SkcModelAssignmentTargetId | SkcModelBatchAssignmentTargetId | undefined => {
		const normalized = token?.toLowerCase();
		if (SKC_MODEL_ASSIGNMENT_TARGET_IDS.includes(normalized as SkcModelAssignmentTargetId)) {
			return normalized as SkcModelAssignmentTargetId;
		}
		if (normalized === "all-role-agents" || normalized === "all-targets") return normalized;
		return undefined;
	};

	if (first === "assign") {
		const targetId = parseTarget(tokens[1]);
		if (targetId) return { kind: "assign", targetId, selector: tokens.slice(2).join(" ") };
		return { kind: "assign", targetId: "default", selector: tokens.slice(1).join(" ") };
	}

	const explicitTarget = parseTarget(first);
	if (explicitTarget) {
		return { kind: "assign", targetId: explicitTarget, selector: tokens.slice(1).join(" ") };
	}
	if (first === "set") {
		const targetId = parseTarget(tokens[1]);
		if (targetId) return { kind: "assign", targetId, selector: tokens.slice(2).join(" ") };
	}
	return { kind: "assign", targetId: "default", selector: args.trim() };
}

function splitExplicitThinkingSelector(selector: string): { baseSelector: string; thinkingLevel?: ThinkingLevel } {
	const trimmed = selector.trim();
	const { selector: baseSelector, thinkingLevel } = splitSelectorThinkingSuffix(trimmed);
	// Preserve the whole selector when the trailing suffix is not a valid thinking level.
	return thinkingLevel ? { baseSelector, thinkingLevel } : { baseSelector: trimmed };
}

interface ModelCommandSelection {
	model: Model;
	selector: string;
	thinkingLevel?: ThinkingLevel;
}

interface ModelCommandResolutionFailure {
	message: string;
}

type ModelCommandResolution =
	| { ok: true; selection: ModelCommandSelection }
	| { ok: false; failure: ModelCommandResolutionFailure };

function parseProviderQualifiedSelector(selector: string): { provider: string; modelId: string } | undefined {
	const splitSelector = splitExplicitThinkingSelector(selector);
	const parsed = parseModelString(splitSelector.baseSelector);
	if (!parsed) return undefined;
	return { provider: parsed.provider, modelId: parsed.id };
}

function resolveModelCommandSelectionFromAvailable(
	runtime: SlashCommandRuntime,
	selector: string,
	availableModels: Model[],
): ModelCommandSelection | undefined {
	const matchPreferences = { usageOrder: runtime.settings.getStorage()?.getModelUsageOrder() };
	const resolved = parseModelPattern(selector, availableModels, matchPreferences, {
		modelRegistry: runtime.session.modelRegistry,
	});
	if (!resolved.model) {
		return undefined;
	}

	const splitSelector = splitExplicitThinkingSelector(selector);
	const canonicalModel = runtime.session.modelRegistry.resolveCanonicalModel?.(splitSelector.baseSelector, {
		availableOnly: false,
		candidates: availableModels,
	});
	const persistedSelector =
		canonicalModel && modelsAreEqual(canonicalModel, resolved.model)
			? splitSelector.baseSelector
			: `${resolved.model.provider}/${resolved.model.id}`;
	return {
		model: resolved.model,
		selector: persistedSelector,
		thinkingLevel: resolved.explicitThinkingLevel ? resolved.thinkingLevel : undefined,
	};
}

function formatDiscoverableProviderFailure(
	selector: string,
	provider: string,
	modelId: string,
	runtime: SlashCommandRuntime,
): string {
	const state = runtime.session.modelRegistry.getProviderDiscoveryState?.(provider);
	const discovered = state?.models ?? [];
	const base = `Unknown model: ${selector}.`;
	if (!modelId.trim()) {
		return `${base} Local provider model selectors must use provider/model-id syntax with a non-empty model id.`;
	}
	if (!state) {
		return `${base} Provider ${provider} is configured for discovery but has not reported models yet.`;
	}
	if (state.status === "unavailable") {
		const details = state.error ? ` (${state.error})` : "";
		return `${base} Provider ${provider} discovery is unavailable${details}. Check the local endpoint and run /model again.`;
	}
	if (state.status === "unauthenticated") {
		return `${base} Provider ${provider} requires authentication before model discovery.`;
	}
	if (state.status === "empty") {
		return `${base} Provider ${provider} discovery succeeded but returned no models.`;
	}
	if (discovered.length > 0) {
		const preview = discovered.slice(0, 8).join(", ");
		const suffix = discovered.length > 8 ? ", …" : "";
		return `${base} Provider ${provider} did not report model ${modelId}. Available local models: ${preview}${suffix}.`;
	}
	return `${base} Provider ${provider} did not report model ${modelId}.`;
}

async function resolveModelCommandSelection(
	runtime: SlashCommandRuntime,
	selector: string,
): Promise<ModelCommandResolution> {
	let availableModels = runtime.session.getAvailableModels?.() ?? [];
	const initialSelection = resolveModelCommandSelectionFromAvailable(runtime, selector, availableModels as Model[]);
	if (initialSelection) {
		return { ok: true, selection: initialSelection };
	}

	const providerRef = parseProviderQualifiedSelector(selector);
	if (providerRef && runtime.session.modelRegistry?.refreshProvider) {
		await runtime.session.modelRegistry.refreshProvider(providerRef.provider, "online");
		availableModels = runtime.session.getAvailableModels?.() ?? [];
		const refreshedSelection = resolveModelCommandSelectionFromAvailable(
			runtime,
			selector,
			availableModels as Model[],
		);
		if (refreshedSelection) {
			return { ok: true, selection: refreshedSelection };
		}
		const discoverableProviders = runtime.session.modelRegistry.getDiscoverableProviders?.() ?? [];
		if (discoverableProviders.includes(providerRef.provider)) {
			return {
				ok: false,
				failure: {
					message: formatDiscoverableProviderFailure(selector, providerRef.provider, providerRef.modelId, runtime),
				},
			};
		}
	}

	return {
		ok: false,
		failure: {
			message: `Unknown model: ${selector}. Configure or login to a provider first, then list/select models with /model.`,
		},
	};
}

function getModelAssignmentTargetIds(
	targetId: SkcModelAssignmentTargetId | SkcModelBatchAssignmentTargetId,
): SkcModelAssignmentTargetId[] {
	if (targetId === "all-role-agents") return [...SKC_MODEL_ROLE_AGENT_TARGET_IDS];
	if (targetId === "all-targets") return [...SKC_MODEL_ASSIGNMENT_TARGET_IDS];
	return [targetId];
}

function formatModelAssignmentSuccess(
	targetId: SkcModelAssignmentTargetId | SkcModelBatchAssignmentTargetId,
	selector: string,
): string {
	if (targetId === "all-role-agents") {
		return `Role-agent models set to ${selector} for EXECUTOR, ARCHITECT, PLANNER, CRITIC.`;
	}
	if (targetId === "all-targets") {
		return `All model targets set to ${selector} for DEFAULT, EXECUTOR, ARCHITECT, PLANNER, CRITIC.`;
	}
	if (targetId === "default") return `Default model set to ${selector}.`;
	return `${targetId} agent model set to ${selector}.`;
}

function modelSelectionUsage(runtime: SlashCommandRuntime, currentModelLine?: string): string {
	return [
		currentModelLine,
		formatModelAssignmentSummary(runtime),
		"Use /model <model> for DEFAULT, or /model <target> <model[:effort]> for EXECUTOR, ARCHITECT, PLANNER, or CRITIC.",
		formatModelOnboardingGuidance(),
	]
		.filter((line): line is string => Boolean(line))
		.join("\n\n");
}

const EFFORT_COMMAND_INPUT_HINT = "[inherit|off|minimal|low|medium|high|xhigh|max]";
const EFFORT_COMMAND_ACCEPTED_VALUES = ["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function effortCommandUsage(prefix?: string): string {
	return [prefix, `Usage: /effort ${EFFORT_COMMAND_INPUT_HINT}`]
		.filter((line): line is string => Boolean(line))
		.join("\n");
}

function formatEffortStatus(runtime: SlashCommandRuntime): string {
	const current = runtime.session.thinkingLevel ?? ThinkingLevel.Off;
	const configuredDefault = runtime.settings.get("defaultThinkingLevel");
	const supported = runtime.session.getAvailableThinkingLevels();
	return [
		`Current effective effort: ${current}`,
		`Configured default effort: ${configuredDefault}`,
		`Accepted values: ${EFFORT_COMMAND_ACCEPTED_VALUES.join(", ")}`,
		`Current-model supported levels: ${supported.length > 0 ? supported.join(", ") : "(none reported)"}`,
	].join("\n");
}

async function handleEffortCommand(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const tokens = command.args.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) {
		await runtime.output(formatEffortStatus(runtime));
		return commandConsumed();
	}
	if (tokens.length !== 1) {
		return usage(effortCommandUsage("Invalid effort input."), runtime);
	}

	const requestedToken = tokens[0];
	const requestedLevel = parseThinkingLevel(requestedToken);
	if (!requestedToken || !requestedLevel) {
		return usage(effortCommandUsage(`Invalid effort: ${tokens[0] ?? ""}.`), runtime);
	}

	const levelToApply =
		requestedLevel === ThinkingLevel.Inherit ? runtime.settings.get("defaultThinkingLevel") : requestedLevel;
	runtime.session.setThinkingLevel(levelToApply, false);
	const effectiveLevel = runtime.session.thinkingLevel ?? ThinkingLevel.Off;
	const requestedLabel =
		requestedLevel === ThinkingLevel.Inherit ? `${requestedLevel} (${levelToApply})` : requestedLevel;
	const clampedSuffix =
		effectiveLevel === levelToApply ? "" : ` Requested ${levelToApply}; effective ${effectiveLevel}.`;
	await runtime.output(
		`Reasoning effort set to ${requestedLabel}. Effective effort: ${effectiveLevel}.${clampedSuffix}`,
	);
	return commandConsumed();
}

function refreshStatusLine(ctx: InteractiveModeContext): void {
	ctx.statusLine.invalidate();
	ctx.updateEditorTopBorder();
	ctx.ui.requestRender();
}

type ChangelogCommandArgs = { showFull: boolean } | { error: string };

function parseChangelogCommandArgs(args: string): ChangelogCommandArgs {
	const normalized = args.trim().toLowerCase();
	if (!normalized) return { showFull: false };
	if (normalized === "full" || normalized === "--full") return { showFull: true };
	return { error: "Usage: /changelog [full|--full]" };
}

function buildChangelogCommandOutput(showFull: boolean): string {
	const allEntries = getDisplayChangelogEntries();
	const entriesToShow = showFull ? allEntries : allEntries.slice(0, 3);
	const changelogMarkdown =
		entriesToShow.length > 0
			? [...entriesToShow]
					.reverse()
					.map(entry => entry.content)
					.join("\n\n")
			: "No changelog entries found.";
	const title = showFull ? "Full Changelog" : "Recent Changes";
	const hint = showFull ? "" : "\n\nUse `/changelog --full` to view the complete changelog.";
	return `${title}\n\n${changelogMarkdown}${hint}`;
}

const shutdownHandlerTui = (_command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): SlashCommandResult => {
	runtime.ctx.editor.setText("");
	void runtime.ctx.shutdown();
	return commandConsumed();
};

type SessionImportRunner = typeof runSessionImportCommand;

function isBusySessionImportActivation(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "busy";
}

export async function handleImportSessionCommand(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
	importer: SessionImportRunner = runSessionImportCommand,
): Promise<SlashCommandResult> {
	if (runtime.session.isStreaming)
		return usage("Cannot import a session while a response is streaming; wait for it to finish.", runtime);
	const outcome = await importer(command.args, runtime.cwd);
	if (outcome.kind === "error") return usage(outcome.message, runtime);
	const importTargetLabel = outcome.result.reused ? "reused imported session" : "newly published imported session";
	if (runtime.session.isStreaming)
		return usage(
			`Import completed, but the ${importTargetLabel} was not activated because a response started streaming. Resume it later from the session picker.`,
			runtime,
		);
	let switched: boolean;
	try {
		switched = await runtime.session.switchSession(outcome.result.targetPath, { requireIdle: true });
	} catch (error) {
		return usage(
			isBusySessionImportActivation(error)
				? `Import completed, but the ${importTargetLabel} was not activated because a response or turn started. Resume it later from the session picker.`
				: `Import completed, but the ${importTargetLabel} could not be activated. Resume it later from the session picker.`,
			runtime,
		);
	}
	if (!switched)
		return usage(
			`${outcome.result.reused ? "Import found an existing imported session" : "Import created a new session"}, but switching to it was cancelled. Resume it later from the session picker.`,
			runtime,
		);
	await runtime.notifyTitleChanged?.();
	await runtime.output(formatSessionImportSummary(outcome.result));
	return commandConsumed();
}

export async function handleImportSessionTuiCommand(
	command: ParsedSlashCommand,
	runtime: TuiSlashCommandRuntime,
	importer: SessionImportRunner = runSessionImportCommand,
): Promise<SlashCommandResult> {
	runtime.ctx.editor.setText("");
	if (runtime.ctx.session.isStreaming) {
		runtime.ctx.showError("Cannot import a session while a response is streaming; wait for it to finish.");
		return;
	}
	const outcome = await importer(command.args, runtime.ctx.sessionManager.getCwd());
	if (outcome.kind === "error") {
		runtime.ctx.showError(outcome.message);
		return;
	}
	const importTargetLabel = outcome.result.reused ? "reused imported session" : "newly published imported session";
	if (runtime.ctx.session.isStreaming) {
		runtime.ctx.showError(
			`Import completed, but the ${importTargetLabel} was not activated because a response started streaming. Resume it later from the session picker.`,
		);
		return;
	}
	let resumed: boolean;
	try {
		resumed = await runtime.ctx.handleResumeSession(outcome.result.targetPath, { requireIdle: true });
	} catch (error) {
		runtime.ctx.showError(
			isBusySessionImportActivation(error)
				? `Import completed, but the ${importTargetLabel} was not activated because a response or turn started. Resume it later from the session picker.`
				: `Import completed, but the ${importTargetLabel} could not be activated. Resume it later from the session picker.`,
		);
		return;
	}
	if (!resumed) {
		runtime.ctx.showError(
			`${outcome.result.reused ? "Import found an existing imported session" : "Import created a new session"}, but switching to it was cancelled. Resume it later from the session picker.`,
		);
		return;
	}
	const { prepared } = outcome.result;
	const providerLabel = prepared.conversation.provider === "codex" ? "Codex" : "Claude";
	runtime.ctx.showStatus(
		`${outcome.result.reused ? "Reused" : "Imported"} ${providerLabel} session "${outcome.result.title}" (${prepared.conversation.messages.length} messages reconstructed${prepared.counts.redacted > 0 ? `, ${prepared.counts.redacted} secret values redacted` : ""}).`,
	);
}
const BUILTIN_SLASH_COMMAND_REGISTRY: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "notify",
		priority: 30,
		description: "Notification status, health, test, recovery, and session on/off",
		acpDescription: "Notification status, health, test, recovery, and session on/off",
		subcommands: [
			{ name: "on", description: "Enable notifications for this session" },
			{ name: "off", description: "Disable notifications for this session" },
			{ name: "status", description: "Show notification configuration (no secrets)" },
			{ name: "health", description: "Config, daemon-ownership and endpoint health" },
			{ name: "test", description: "Send a test notification", usage: "[message]" },
			{ name: "recovery", description: "Clear dead-owner locks and stale endpoint files" },
			{ name: "setup", description: "How to pair a Telegram bot (run in a terminal)" },
		],
		inlineHint: "[on|off|status|health|test|recovery|setup]",
		acpInputHint: "[on|off|status|health|test|recovery|setup]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			const action = verb || "status";
			// `on`/`off` are session-local runtime controls owned by the
			// notifications extension command (`api.registerCommand("notify")`),
			// which holds the live per-session server/disable state. Pass them
			// through untouched — never consume them — so this builtin cannot
			// shadow that control. Everything below is config/service diagnostics
			// the extension does not implement, so the builtin owns them exclusively
			// (and the extension therefore never consumes them).
			if (action === "on" || action === "off") {
				return { prompt: command.text };
			}
			const stateRoot = path.join(runtime.cwd, ".skc", "state");
			switch (action) {
				case "status":
					await runtime.output(formatNotificationStatusReport(buildNotificationStatusReport(runtime.settings)));
					return commandConsumed();
				case "health": {
					const report = await checkNotificationHealth({ settings: runtime.settings, stateRoot });
					await runtime.output(formatNotificationHealthReport(report));
					return commandConsumed();
				}
				case "test": {
					const result = await sendNotificationTest({ settings: runtime.settings, text: rest || undefined });
					await runtime.output(formatNotificationTestResult(result));
					return commandConsumed();
				}
				case "recovery": {
					const report = await recoverNotifications({ settings: runtime.settings, stateRoot });
					await runtime.output(formatNotificationRecoveryReport(report));
					return commandConsumed();
				}
				case "setup":
					return usage(
						"Run `skc notify setup` in a terminal to pair a Telegram bot token with a private chat (interactive; requires a TTY).",
						runtime,
					);
				default:
					return usage(`Usage: /notify [on|off|status|health|test|recovery|setup] (got "${action}")`, runtime);
			}
		},
	},
	{
		name: "settings",
		priority: 40,
		description: "Open settings and preferences",
		handleTui: (_command, runtime) => {
			runtime.ctx.showSettingsSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "theme",
		description: "Open theme selector",
		handleTui: (_command, runtime) => {
			runtime.ctx.showThemeSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "pet",
		description: "Sayknow pet living beside the composer",
		subcommands: PET_COMMAND_OPTIONS.map(option => ({ name: option.name, description: option.description })),
		inlineHint: PET_COMMAND_HINT,
		allowArgs: true,
		handleTui: (command, runtime) => {
			const ctx = runtime.ctx;
			const raw = command.args?.trim().toLowerCase() ?? "";
			const arg =
				PET_COMMAND_OPTIONS.find(option => option.name.toLowerCase() === raw)?.mode ??
				PET_COMMAND_DEPRECATED_INPUTS[raw];
			if (!raw) {
				ctx.showPetSelector();
				ctx.editor.setText("");
				return;
			}
			if (arg) {
				// The shared commit policy rechecks capability, persists only on
				// acceptance, and surfaces the actionable warning on rejection.
				if (ctx.setPetMode(arg)) {
					const name = arg === "off" ? "Sayknow pet hidden" : `${PET_SKINS[arg].label} is here`;
					ctx.showStatus(name);
				}
			} else {
				ctx.showStatus(`Usage: /pet ${PET_COMMAND_HINT}`, { dim: true });
			}
			ctx.editor.setText("");
		},
	},
	{
		name: "mission",
		priority: 84,
		description: "Plan and track an autonomous mission",
		subcommands: [
			{ name: "set", description: "Set or replace the goal", usage: "<objective>" },
			{ name: "show", description: "Show current goal details" },
			{ name: "pause", description: "Pause the current goal" },
			{ name: "resume", description: "Resume a paused goal" },
			{ name: "drop", description: "Drop the current goal" },
		],
		inlineHint: "[objective]",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			// The goal command always consumes the typed input: it either submits
			// the bare objective (never the literal `/mission …` text the user typed)
			// or shows a warning, so the normal submission path never records it in
			// input history. Preserve the typed command whenever args were supplied
			// — including the first-time `/mission set <objective>` case where goal
			// mode was not yet active. A previous `wasGoalModeEnabled` guard dropped
			// that first-time case from history (up/down-arrow recall).
			await runtime.ctx.missionModeController.handleCommand(command.args || undefined);
			if (command.args) {
				runtime.ctx.editor.addToHistory(command.text);
			}
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "model",
		aliases: ["models"],
		description: "Select model (opens selector UI)",
		acpDescription: "Show current model selection",
		inlineHint: "[target] <model>",
		acpInputHint: "[target] <model>",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (command.args) {
				const parsedArgs = parseModelCommandArgs(command.args);
				if (parsedArgs.kind === "summary") {
					await runtime.output(formatModelAssignmentSummary(runtime));
					return commandConsumed();
				}

				const targetIds = getModelAssignmentTargetIds(parsedArgs.targetId);
				const modelId = parsedArgs.selector;
				if (!modelId) {
					return usage(
						modelSelectionUsage(runtime, `Missing model for ${parsedArgs.targetId.toUpperCase()}.`),
						runtime,
					);
				}
				const resolution = await resolveModelCommandSelection(runtime, modelId);
				if (!resolution.ok) {
					return usage(modelSelectionUsage(runtime, resolution.failure.message), runtime);
				}
				const { selection } = resolution;
				try {
					const includesDefault = targetIds.includes("default");
					const includesRoleAgent = targetIds.some(role => role !== "default");
					if (includesRoleAgent) {
						const apiKey = await runtime.session.modelRegistry.getApiKey(
							selection.model,
							runtime.session.sessionId,
						);
						if (!apiKey) {
							throw new Error(`No API key for ${selection.model.provider}/${selection.model.id}`);
						}
					}

					const overrides = runtime.settings.get("task.agentModelOverrides");
					const assignments = new Map<SkcModelAssignmentTargetId, string>();
					const existingDefaultThinkingLevel =
						selection.thinkingLevel !== undefined
							? selection.thinkingLevel
							: runtime.session.getActiveModelProfile?.()
								? undefined
								: carryThinkingLevelToModel(
										selection.model,
										extractExplicitThinkingSelector(
											runtime.settings.getModelRole("default"),
											runtime.settings,
										),
									);
					const persistedSelector = formatModelSelectorValue(selection.selector, existingDefaultThinkingLevel);
					for (const targetId of targetIds) {
						if (targetId === "default") {
							assignments.set(targetId, persistedSelector);
							continue;
						}
						const thinkingLevel =
							selection.thinkingLevel ??
							carryThinkingLevelToModel(
								selection.model,
								extractExplicitThinkingSelector(overrides[targetId], runtime.settings),
							);
						assignments.set(targetId, formatModelSelectorValue(selection.selector, thinkingLevel));
					}

					if (includesDefault) {
						await runtime.session.setModel(selection.model, "default", {
							selector: selection.selector,
							thinkingLevel: existingDefaultThinkingLevel,
							cause: "user-selection",
						});
						if (existingDefaultThinkingLevel) {
							runtime.session.setThinkingLevel(existingDefaultThinkingLevel);
						}
					}

					const materializedProfile = materializeActiveModelProfileAssignments({
						session: runtime.session,
						settings: runtime.settings,
						assignments,
					});
					if (!materializedProfile) {
						for (const [targetId, selector] of assignments) {
							const target = SKC_MODEL_ASSIGNMENT_TARGETS[targetId];
							if (target.settingsPath === "modelRoles") {
								runtime.settings.setModelRole(targetId, selector);
							} else {
								runtime.settings.setAgentModelOverride(targetId, selector);
							}
						}
					}
					runtime.settings.getStorage()?.recordModelUsage(`${selection.model.provider}/${selection.model.id}`);
					await runtime.output(
						formatModelAssignmentSuccess(
							parsedArgs.targetId,
							assignments.get(targetIds[0] ?? "default") ?? persistedSelector,
						),
					);
					if (includesDefault) await runtime.notifyTitleChanged?.();
					await runtime.notifyConfigChanged?.();
					return commandConsumed();
				} catch (err) {
					return usage(`Failed to set model: ${errorMessage(err)}`, runtime);
				}
			}

			const model = runtime.session.model;
			await runtime.output(
				modelSelectionUsage(
					runtime,
					model ? `Current model: ${model.provider}/${model.id}` : "No model is currently selected.",
				),
			);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			if (command.args.trim()) {
				const result = await BUILTIN_SLASH_COMMAND_LOOKUP.get(command.name)?.handle?.(
					command,
					toSlashCommandRuntime(runtime),
				);
				runtime.ctx.statusLine.invalidate();
				runtime.ctx.updateEditorBorderColor();
				runtime.ctx.editor.setText("");
				runtime.ctx.ui.requestRender();
				return result;
			}
			runtime.ctx.showModelSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "fallback",
		description: "Show or edit the models tried when the default model is blocked",
		inlineHint: "[add <model> | remove <n> | clear | auto on|off]",
		acpInputHint: "[add <model> | remove <n> | clear | auto on|off]",
		subcommands: [
			{ name: "add", description: "Add a fallback model after the default chain" },
			{ name: "remove", description: "Remove an added fallback by number or selector" },
			{ name: "clear", description: "Remove every added fallback" },
			{ name: "auto", description: "Turn automatic fallback to other logged-in providers on or off" },
		],
		allowArgs: true,
		handle: handleFallbackCommand,
	},
	{
		name: "effort",
		description: "Show or set model reasoning effort",
		acpDescription: "Show or set model reasoning effort",
		inlineHint: EFFORT_COMMAND_INPUT_HINT,
		acpInputHint: EFFORT_COMMAND_INPUT_HINT,
		allowArgs: true,
		handle: handleEffortCommand,
		handleTui: async (command, runtime) => {
			if (command.args.trim()) {
				const result = await handleEffortCommand(command, toSlashCommandRuntime(runtime));
				runtime.ctx.statusLine.invalidate();
				runtime.ctx.updateEditorBorderColor();
				runtime.ctx.updateEditorTopBorder();
				runtime.ctx.editor.setText("");
				runtime.ctx.ui.requestRender();
				return result;
			}

			runtime.ctx.showEffortSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "fast",
		description: "Toggle priority service tier (OpenAI service_tier=priority, Anthropic speed=fast)",
		acpDescription: "Toggle fast mode",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Enable fast mode" },
			{ name: "off", description: "Disable fast mode" },
			{ name: "status", description: "Show fast mode status" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const arg = command.args.toLowerCase();
			if (!arg || arg === "toggle") {
				const enabled = runtime.session.toggleFastMode();
				await runtime.output(`Fast mode ${enabled ? "enabled" : "disabled"}.`);
				return commandConsumed();
			}
			if (arg === "on") {
				runtime.session.setFastMode(true);
				await runtime.output("Fast mode enabled.");
				return commandConsumed();
			}
			if (arg === "off") {
				runtime.session.setFastMode(false);
				await runtime.output("Fast mode disabled.");
				return commandConsumed();
			}
			if (arg === "status") {
				await runtime.output(
					buildFastStatusReport({
						session: runtime.session,
						roleTargets: fastStatusRoleTargets(),
						iconFast: theme.icon.fast,
					}),
				);
				return commandConsumed();
			}
			return usage("Usage: /fast [on|off|status]", runtime);
		},
		handleTui: (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (!arg || arg === "toggle") {
				const enabled = runtime.ctx.session.toggleFastMode();
				refreshStatusLine(runtime.ctx);
				runtime.ctx.showStatus(`Fast mode ${enabled ? "enabled" : "disabled"}.`);
				runtime.ctx.editor.setText("");
				return;
			}
			if (arg === "on") {
				runtime.ctx.session.setFastMode(true);
				refreshStatusLine(runtime.ctx);
				runtime.ctx.showStatus("Fast mode enabled.");
				runtime.ctx.editor.setText("");
				return;
			}
			if (arg === "off") {
				runtime.ctx.session.setFastMode(false);
				refreshStatusLine(runtime.ctx);
				runtime.ctx.showStatus("Fast mode disabled.");
				runtime.ctx.editor.setText("");
				return;
			}
			if (arg === "status") {
				const report = buildFastStatusReport({
					session: runtime.ctx.session,
					roleTargets: fastStatusRoleTargets(),
					iconFast: theme.icon.fast,
					formatInactive: text => theme.fg("dim", text),
				});
				runtime.ctx.chatContainer.addChild(new Spacer(1));
				runtime.ctx.chatContainer.addChild(new DynamicBorder());
				runtime.ctx.chatContainer.addChild(new Text(report, 1, 0));
				runtime.ctx.chatContainer.addChild(new DynamicBorder());
				runtime.ctx.ui.requestRender();
				runtime.ctx.editor.setText("");
				return;
			}
			runtime.ctx.showStatus("Usage: /fast [on|off|status]");
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "export",
		priority: 50,
		description: "Export this session to an HTML file",
		acp: false,
		inlineHint: "[path]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const arg = command.args.trim();
			// Match the interactive `/export` behavior: clipboard aliases are not a
			// valid export target. Without this, the literal value (`copy`,
			// `--copy`, `clipboard`) is passed to `exportToHtml` and becomes the
			// output filename.
			if (arg === "--copy" || arg === "clipboard" || arg === "copy") {
				return usage("Use /dump to copy the session to clipboard.", runtime);
			}
			try {
				const filePath = await runtime.session.exportToHtml(arg || undefined);
				await runtime.output(`Session exported to: ${filePath}`);
				return commandConsumed();
			} catch (err) {
				return usage(`Failed to export session: ${errorMessage(err)}`, runtime);
			}
		},
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleExportCommand(command.text);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "import-session",
		priority: 51,
		description: "Import or reuse a Codex or Claude session transcript",
		acp: false,
		inlineHint: "<transcript-file> [--provider codex|claude]",
		allowArgs: true,
		handle: handleImportSessionCommand,
		handleTui: handleImportSessionTuiCommand,
	},
	{
		name: "copy",
		priority: 55,
		description: "Copy the last response for review or sharing",
		// Public `/copy` is strict zero-argument, but `allowArgs` lets the
		// TUI dispatcher route `/copy <arg>` here so it can be rejected locally
		// instead of falling through as a model prompt.
		allowArgs: true,
		handleTui: (command, runtime) => {
			if (command.args.trim().length > 0) {
				runtime.ctx.showError("Usage: /copy");
				runtime.ctx.editor.setText("");
				return;
			}
			runtime.ctx.handleCopyCommand(undefined);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "dump",
		priority: 54,
		description: "Dump the full transcript for review or sharing",
		acpDescription: "Return full transcript as plain text",
		handle: async (_command, runtime) => {
			const text = runtime.session.formatSessionAsText();
			await runtime.output(text || "No messages to dump yet.");
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			await runtime.ctx.handleDumpCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "session",
		priority: 88,
		description: "Show session info or delete the current session transcript/artifacts",
		acpDescription: "Show session information",
		acpInputHint: "info|delete",
		subcommands: [
			{ name: "info", description: "Show current session id, title, and workspace" },
			{ name: "delete", description: "Delete current session transcript and artifacts" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			if (!command.args || command.args === "info") {
				const stats = runtime.session.getSessionStats();
				const lines = [
					`Session: ${runtime.session.sessionId}`,
					`Title: ${runtime.session.sessionName}`,
					`CWD: ${runtime.cwd}`,
					"",
					"Tokens",
					`Input: ${stats.tokens.input.toLocaleString()}`,
					`Output: ${stats.tokens.output.toLocaleString()}`,
				];
				if (stats.tokens.cacheRead > 0) {
					lines.push(`Cache Read: ${stats.tokens.cacheRead.toLocaleString()}`);
				}
				if (stats.tokens.cacheWrite > 0) {
					lines.push(`Cache Write: ${stats.tokens.cacheWrite.toLocaleString()}`);
				}
				lines.push(`Total: ${stats.tokens.total.toLocaleString()}`);
				if (stats.cost > 0 || stats.premiumRequests > 0) {
					lines.push("", "Cost");
					if (stats.cost > 0) {
						lines.push(`Total: ${stats.cost.toFixed(4)}`);
					}
					if (stats.premiumRequests > 0) {
						lines.push(`Premium Requests: ${stats.premiumRequests.toLocaleString()}`);
					}
				}
				const cacheMissSummary = stats.costBreakdown
					? computeCacheMissCostSummary(stats.tokens, {
							kind: "persisted-aggregate",
							costBreakdown: stats.costBreakdown,
						})
					: undefined;
				if (cacheMissSummary) {
					lines.push("", "Cache Miss Cost", ...formatCacheMissSummaryLines(cacheMissSummary));
				}
				await runtime.output(lines.join("\n"));
				return commandConsumed();
			}
			if (command.args === "delete") {
				if (runtime.session.isStreaming) return usage("Cannot delete the session while streaming.", runtime);
				const sessionFile = runtime.sessionManager.getSessionFile();
				if (!sessionFile) return usage("No session file to delete (in-memory session).", runtime);
				// Route through the active SessionManager so the persist writer is
				// closed before the file is deleted. Constructing a fresh
				// FileSessionStorage and calling deleteSessionWithArtifacts leaves
				// the active writer attached to the now-deleted path, so the next
				// prompt would silently resurrect or corrupt the "deleted" file.
				try {
					await runtime.sessionManager.dropSession(sessionFile);
				} catch (err) {
					return usage(`Failed to delete session: ${errorMessage(err)}`, runtime);
				}
				await runtime.output(
					[
						`Deleted current session transcript and artifacts: ${sessionFile}`,
						"Other sessions and topic/history metadata were not deleted.",
					].join("\n"),
				);
				return commandConsumed();
			}
			return usage("Usage: /session [info|delete]", runtime);
		},
		handleTui: async (command, runtime) => {
			const sub = command.args.trim().toLowerCase() || "info";
			if (sub === "delete") {
				runtime.ctx.editor.setText("");
				await runtime.ctx.handleSessionDeleteCommand();
				return;
			}
			// Default: show session info
			await runtime.ctx.handleSessionCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "jobs",
		description: "Show async background jobs status",
		acpDescription: "Show background jobs",
		handle: async (_command, runtime) => {
			const snapshot = runtime.session.getAsyncJobSnapshot({ recentLimit: 5 });
			if (!snapshot || (snapshot.running.length === 0 && snapshot.recent.length === 0)) {
				await runtime.output(
					"No background jobs running. (Background jobs run async tools, e.g. long-running bash, debug, or task subagents that would otherwise tie up a turn. They appear here while alive and for ~5 minutes after.)",
				);
				return commandConsumed();
			}
			const now = Date.now();
			const lines: string[] = ["Background Jobs", `Running: ${snapshot.running.length}`];
			if (snapshot.running.length > 0) {
				lines.push("", "Running Jobs");
				for (const job of snapshot.running) {
					lines.push(`  [${job.id}] ${job.type} (${job.status}): ${formatDuration(jobElapsedMs(job, now))}`);
					lines.push(`    ${job.label}`);
				}
			}
			if (snapshot.recent.length > 0) {
				lines.push("", "Recent Jobs");
				for (const job of snapshot.recent) {
					lines.push(`  [${job.id}] ${job.type} (${job.status}): ${formatDuration(jobElapsedMs(job, now))}`);
					lines.push(`    ${job.label}`);
				}
			}
			await runtime.output(lines.join("\n"));
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			await runtime.ctx.handleJobsCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "transcript",
		description: "Browse the current session transcript",
		acpDescription: "Browse the current session transcript",
		handle: async (_command, runtime) => {
			await runtime.output("Transcript browsing is available in the interactive TUI.");
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			if (runtime.ctx.isTranscriptViewerOpen()) return;
			runtime.ctx.showTranscriptViewer();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "context",
		description: "Show active context token usage breakdown",
		acpDescription: "Show active context token usage breakdown",
		handle: async (_command, runtime) => {
			await runtime.output(buildContextReportText(runtime));
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			runtime.ctx.handleContextCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "usage",
		description: "Show provider usage and limits",
		acpDescription: "Show token usage",
		handle: async (_command, runtime) => {
			await runtime.output(await buildUsageReportText(runtime));
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			await runtime.ctx.handleUsageCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "changelog",
		description: "Show release notes and changelog entries",
		inlineHint: "[full|--full]",
		subcommands: [{ name: "full", description: "Show complete changelog" }],
		allowArgs: true,
		handle: async (command, runtime) => {
			const parsed = parseChangelogCommandArgs(command.args);
			if ("error" in parsed) return usage(parsed.error, runtime);
			await runtime.output(buildChangelogCommandOutput(parsed.showFull));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const parsed = parseChangelogCommandArgs(command.args);
			if ("error" in parsed) {
				runtime.ctx.showError(parsed.error);
				runtime.ctx.editor.setText("");
				return;
			}
			await runtime.ctx.handleChangelogCommand(parsed.showFull);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "help",
		priority: 100,
		description: "Learn commands and beginner workflows",
		handleTui: (_command, runtime) => {
			runtime.ctx.handleHelpCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "hotkeys",
		description: "Show all keyboard shortcuts",
		handleTui: (_command, runtime) => {
			runtime.ctx.handleHotkeysCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "activity",
		description: "Toggle the activity map side pane",
		handleTui: (_command, runtime) => {
			runtime.ctx.toggleActivityMap();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "tools",
		description: "Show tools currently visible to the agent",
		acpDescription: "Show available tools",
		handle: async (_command, runtime) => {
			const active = runtime.session.getActiveToolNames();
			const all = runtime.session.getAllToolNames();
			if (all.length === 0) {
				await runtime.output("No tools are available.");
				return commandConsumed();
			}
			await runtime.output(all.map(name => `${active.includes(name) ? "*" : "-"} ${name}`).join("\n"));
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			runtime.ctx.handleToolsCommand();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "agents",
		description: "Open Agent Control Center dashboard",
		handleTui: (_command, runtime) => {
			runtime.ctx.showAgentsDashboard();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "monitors",
		description: "Open the monitor/cron jobs overlay",
		handleTui: (_command, runtime) => {
			runtime.ctx.showJobsOverlay();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "tree",
		description: "Navigate session tree (switch branches)",
		handleTui: (_command, runtime) => {
			runtime.ctx.showTreeSelector();
			runtime.ctx.editor.setText("");
		},
	},

	{
		name: "provider",
		description: "Set up API-compatible providers or login providers",
		inlineHint: "add|login|typesafe",
		allowArgs: true,
		handle: async (command, runtime) => {
			const args = command.args.trim();
			if (!args || args === "help") {
				await runtime.output(providerSetupUsage());
				return commandConsumed();
			}
			if (args === "typesafe") {
				await runtime.output(
					"TypeSafe key entry needs an interactive terminal.\n" +
						"Run it in the TUI (/provider typesafe) or from a shell:\n" +
						"  TYPESAFE_API_KEY=<key> skc setup typesafe\n" +
						"  skc setup typesafe --remove",
				);
				return commandConsumed();
			}
			if (args === "login" || args.startsWith("login ")) {
				const providerId = args.slice("login".length).trim();
				const loginCommand = providerId ? `/login ${providerId}` : "/login [provider-id]";
				await runtime.output(
					`Open the terminal UI and run ${loginCommand} for OAuth/subscription account login. Paste callbacks with /login <redirect URL or code>.`,
				);
				return commandConsumed();
			}
			if (!args.startsWith("add ")) return usage(providerSetupUsage(), runtime);
			const parsed = parseProviderSetupSlashArgs(args.slice(4));
			const missing: string[] = [];
			if (!parsed.preset) {
				if (!parsed.compat) missing.push("--compat");
				if (!parsed.provider) missing.push("--provider");
				if (!parsed.baseUrl) missing.push("--base-url");
			}
			if (parsed.rejectedRawApiKey) {
				return usage("Provider setup rejects raw --api-key values; use --api-key-env <ENV> instead.", runtime);
			}
			if (!parsed.preset) {
				if (!parsed.apiKeyEnv) missing.push("--api-key-env");
				if (parsed.models.length === 0) missing.push("--model");
			}
			if (missing.length > 0) {
				return usage(
					`Missing required option(s): ${missing.join(", ")}. Or use /provider add --preset <preset>.`,
					runtime,
				);
			}
			try {
				const result = await addApiCompatibleProvider({
					compatibility: parsed.compat ? parseProviderCompatibility(parsed.compat) : undefined,
					preset: parsed.preset,
					providerId: parsed.provider,
					baseUrl: parsed.baseUrl,
					apiKeyEnv: parsed.apiKeyEnv,
					models: parsed.models,
					force: parsed.force,
				});
				await runtime.session.modelRegistry.refresh("offline");
				await runtime.output(formatProviderSetupResult(result));
				await runtime.notifyConfigChanged?.();
				return commandConsumed();
			} catch (err) {
				return usage(`Provider setup failed: ${errorMessage(err)}`, runtime);
			}
		},
		handleTui: async (command, runtime) => {
			const args = command.args.trim();
			if (!args) {
				runtime.ctx.showProviderOnboarding();
				runtime.ctx.editor.setText("");
				return;
			}
			if (args === "help") {
				runtime.ctx.showStatus(providerSetupUsage());
				runtime.ctx.editor.setText("");
				return;
			}
			if (args === "login" || args.startsWith("login ")) {
				const providerId = args.slice("login".length).trim() || undefined;
				await runtime.ctx.showOAuthSelector("login", providerId);
				runtime.ctx.editor.setText("");
				return;
			}
			// TypeSafe is not a chat model, so it cannot live in the model list. A direct
			// subcommand keeps it one step away from `/model`, where users actually look
			// for "add a key", instead of buried in the onboarding menu.
			if (args === "typesafe") {
				runtime.ctx.showTypeSafeKeyPrompt();
				runtime.ctx.editor.setText("");
				return;
			}
			if (args.startsWith("add ")) {
				const parsed = parseProviderSetupSlashArgs(args.slice(4));
				try {
					if (parsed.rejectedRawApiKey) {
						throw new Error("Provider setup rejects raw --api-key values; use --api-key-env <ENV> instead.");
					}
					const result = await addApiCompatibleProvider({
						compatibility: parsed.compat ? parseProviderCompatibility(parsed.compat) : undefined,
						preset: parsed.preset,
						providerId: parsed.provider,
						baseUrl: parsed.baseUrl,
						apiKeyEnv: parsed.apiKeyEnv,
						models: parsed.models,
						force: parsed.force,
					});
					await runtime.ctx.session.modelRegistry.refresh("offline");
					runtime.ctx.showStatus(formatProviderSetupResult(result));
				} catch (err) {
					runtime.ctx.showError(`Provider setup failed: ${errorMessage(err)}`);
				}
				runtime.ctx.editor.setText("");
				return;
			}
			runtime.ctx.showStatus(providerSetupUsage());
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "login",
		description: "Login with OAuth provider",
		inlineHint: "[provider|redirect URL]",
		allowArgs: true,
		handleTui: (command, runtime) => {
			const manualInput = runtime.ctx.oauthManualInput;
			const args = command.args.trim();
			if (ANTIGRAVITY_LOGIN_ALIASES.has(args)) {
				runtime.ctx.showWarning("Antigravity ACP login is available only from the local interactive editor.");
				runtime.ctx.editor.setText("");
				return;
			}
			if (RETIRED_GOOGLE_LOGIN_PROVIDER_IDS.has(args)) {
				runtime.ctx.showWarning(RETIRED_GOOGLE_LOGIN_WARNING);
				runtime.ctx.editor.setText("");
				return;
			}
			if (args.length > 0) {
				const matchedProvider = getOAuthProviders().find(provider => provider.id === args);
				if (matchedProvider) {
					if (manualInput.hasPending()) {
						const pendingProvider = manualInput.pendingProviderId;
						const message = pendingProvider
							? `OAuth login already in progress for ${pendingProvider}. Paste the redirect URL with /login <url>.`
							: "OAuth login already in progress. Paste the redirect URL with /login <url>.";
						runtime.ctx.showWarning(message);
						runtime.ctx.editor.setText("");
						return;
					}
					void runtime.ctx.showOAuthSelector("login", matchedProvider.id);
					runtime.ctx.editor.setText("");
					return;
				}
				const submitted = manualInput.submit(args);
				if (submitted) {
					runtime.ctx.showStatus("OAuth callback received; completing login…");
				} else {
					runtime.ctx.showWarning("No OAuth login is waiting for a manual callback.");
				}
				runtime.ctx.editor.setText("");
				return;
			}

			if (manualInput.hasPending()) {
				const provider = manualInput.pendingProviderId;
				const message = provider
					? `OAuth login already in progress for ${provider}. Paste the redirect URL with /login <url>.`
					: "OAuth login already in progress. Paste the redirect URL with /login <url>.";
				runtime.ctx.showWarning(message);
				runtime.ctx.editor.setText("");
				return;
			}

			runtime.ctx.showOAuthSelector("login", undefined, {
				allowExternalCredentialDiscovery: true,
				trigger: "bare-login",
			});
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "logout",
		description: "Logout from OAuth provider",
		inlineHint: "[provider]",
		allowArgs: true,
		handleTui: (command, runtime) => {
			const rawArg = command.args.trim();
			const providerId = rawArg
				? ANTIGRAVITY_LOGIN_ALIASES.has(rawArg)
					? ANTIGRAVITY_LOGIN_ID
					: rawArg
				: undefined;
			void runtime.ctx.showOAuthSelector("logout", providerId);
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "ssh",
		description: "Manage SSH hosts (add, list, remove)",
		acpDescription: "Manage SSH connections",
		inlineHint: "<subcommand>",
		subcommands: [
			{
				name: "add",
				description: "Add an SSH host",
				usage: "<name> --host <host> [--user <user>] [--port <port>] [--key <keyPath>]",
			},
			{ name: "list", description: "List all configured SSH hosts" },
			{ name: "remove", description: "Remove an SSH host", usage: "<name> [--scope project|user]" },
			{ name: "help", description: "Show help message" },
		],
		allowArgs: true,
		handle: handleSshAcp,
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.addToHistory(command.text);
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleSSHCommand(command.text);
		},
	},
	{
		name: "cancel",
		description: "Leave Sonar or Blueprint without executing. Keep chat and saved plans.",
		handleTui: async (command, { ctx }) => {
			if (command.args.trim()) {
				ctx.showError("Usage: /cancel");
				return commandConsumed();
			}
			try {
				const plan = await ctx.session.transitionPlanningWorkflow("cancel");
				ctx.editor.setText("");
				ctx.statusLine.invalidate();
				ctx.showStatus(
					plan
						? `Cancelled ${plan}. Chat and saved plans kept. No execution started.`
						: "No active Sonar or Blueprint in this session.",
				);
			} catch (error) {
				ctx.showError(error instanceof Error ? error.message : String(error));
			}
			return commandConsumed();
		},
	},
	{
		name: "clear",
		priority: 97,
		description: "Clear context while preserving this session ID",
		acpDescription: "Clear context while preserving this session ID",
		handle: async (_command, runtime) => {
			const beforeSessionId = runtime.session.sessionId;
			await runtime.session.clearContext();
			await runtime.output(`Context cleared. Session preserved: ${beforeSessionId}`);
			return commandConsumed();
		},
		handleTui: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleContextClearCommand();
		},
	},
	{
		name: "new",
		priority: 96,
		description: "Start a new session",
		handleTui: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleClearCommand();
		},
	},
	{
		name: "drop",
		description: "Delete the current session and start a new one",
		handleTui: async (_command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleDropCommand();
		},
	},
	{
		name: "compact",
		priority: 72,
		description: "Compact context and continue this session",
		acpDescription: "Compact the conversation",
		inlineHint: "[focus instructions]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const before = runtime.session.getContextUsage?.();
			const beforeTokens = before?.tokens;
			try {
				await runtime.session.compact(command.args || undefined);
			} catch (err) {
				// Compaction precondition failures (no model, already compacted, too
				// small) and provider errors propagate as plain Errors; surface them
				// via runtime.output so they don't fail the ACP prompt turn.
				return usage(`Compaction failed: ${errorMessage(err)}`, runtime);
			}
			const after = runtime.session.getContextUsage?.();
			const afterTokens = after?.tokens;
			if (beforeTokens != null && afterTokens != null) {
				const saved = beforeTokens - afterTokens;
				await runtime.output(`Compaction complete. Tokens: ${beforeTokens} -> ${afterTokens} (saved ${saved}).`);
			} else {
				await runtime.output("Compaction complete.");
			}
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const customInstructions = command.args || undefined;
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleCompactCommand(customInstructions);
		},
	},
	{
		name: "handoff",
		priority: 71,
		description: "Generate a handoff and continue in a new session",
		acpDescription: "Generate a handoff document and start a new session",
		inlineHint: "[focus instructions]",
		acpInputHint: "[focus instructions]",
		allowArgs: true,
		handle: async (command, runtime) => {
			let result: Awaited<ReturnType<typeof runtime.session.handoff>>;
			try {
				result = await runtime.session.handoff(command.args || undefined);
			} catch (err) {
				// Handoff precondition failures (nothing to hand off, streaming),
				// cancellation, and provider errors propagate as plain Errors; the
				// switch is non-destructive so the current session is unchanged.
				return usage(`Handoff failed: ${errorMessage(err)}; current session is unchanged.`, runtime);
			}
			if (!result) {
				return usage(
					"Handoff not created (cancelled or nothing to hand off); current session is unchanged.",
					runtime,
				);
			}
			await runtime.output(
				result.savedPath
					? `Handoff created; new session started. Handoff document saved to: ${result.savedPath}`
					: "Handoff created; new session started with handoff context.",
			);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleHandoffCommand(command.args || undefined);
		},
	},
	{
		name: "contribute-pr",
		aliases: ["contribution-prep"],
		description: "Dump redacted session context and write a worker prompt for a separate terminal",
		inlineHint: "[focus instructions]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const prepared = await runtime.session.prepareContributionPrep({
				customInstructions: command.args || undefined,
				// The interactive session owns the terminal; don't detach a second SKC
				// process that can later be adopted by zsh when this session exits.
				spawnWorker: false,
			});
			await runtime.output(
				[
					"Contribution prep artifacts written.",
					`Manifest: ${prepared.manifestPath}`,
					`Worker prompt: ${prepared.workerPromptPath}`,
					"Run the worker prompt from a separate terminal when ready.",
				].join("\n"),
			);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleContributionPrepCommand(command.args || undefined);
		},
	},
	{
		name: "star",
		priority: 91,
		description: "Star the current session for easier discovery",
		// Accept args at dispatch so the handler can consume them as a usage error
		// instead of silently forwarding `/star ...` to the model.
		allowArgs: true,
		handle: (command, runtime) => updateSessionStar(true, command, runtime),
	},
	{
		name: "unstar",
		priority: 91,
		description: "Remove the star from the current session",
		// Accept args at dispatch so the handler can consume them as a usage error
		// instead of silently forwarding `/unstar ...` to the model.
		allowArgs: true,
		handle: (command, runtime) => updateSessionStar(false, command, runtime),
	},
	{
		name: "resume",
		priority: 92,
		description: "Resume a previous session",
		handleTui: (_command, runtime) => {
			runtime.ctx.showSessionSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "sessions",
		priority: 91,
		description: "Show all persisted sessions (read-only)",
		handleTui: (_command, runtime) => {
			runtime.ctx.showSessionsDashboard();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "aside",
		description: "Start an ephemeral multi-turn side chat using the current session context",
		inlineHint: "<question>",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const question = command.text.slice(`/${command.name}`.length).trim();
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleAsideCommand(question);
		},
	},
	{
		name: "retry",
		priority: 70,
		description: "Retry or continue the last interrupted turn",
		handleTui: async (_command, runtime) => {
			const didRetry = await runtime.ctx.session.retry();
			if (!didRetry) {
				runtime.ctx.showStatus("Nothing to retry");
			}
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "background",
		aliases: ["bg"],
		description: "Detach UI and continue running in background",
		handleTui: (_command, runtime) => {
			runtime.ctx.editor.setText("");
			runtime.handleBackgroundCommand();
		},
	},
	{
		name: "debug",
		description: "Open debug tools selector",
		handleTui: (_command, runtime) => {
			runtime.ctx.showDebugSelector();
			runtime.ctx.editor.setText("");
		},
	},
	{
		name: "memory",
		description: "Inspect and operate memory maintenance",
		acpDescription: "Manage memory",
		acpInputHint: "<subcommand>",
		subcommands: [
			{ name: "view", description: "Show current memory injection payload" },
			{ name: "clear", description: "Clear persisted memory data and artifacts" },
			{ name: "reset", description: "Alias for clear" },
			{ name: "enqueue", description: "Enqueue memory consolidation maintenance" },
			{ name: "rebuild", description: "Alias for enqueue" },
			{ name: "models list", description: "List mental models on the active bank" },
			{ name: "models show", description: "Show one mental model (id required)" },
			{
				name: "models refresh",
				description: "Refresh auto-refresh models bank-wide, or one model by id",
			},
			{ name: "models history", description: "Diff the change history of a mental model" },
			{ name: "models seed", description: "Create any built-in mental models that are missing" },
			{ name: "models delete", description: "Delete a mental model from the bank (id required)" },
			{ name: "models reload", description: "Re-pull the cached <mental_models> block" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const verb = (command.args.trim().split(/\s+/)[0] ?? "").toLowerCase() || "view";
			const backend = resolveMemoryBackend(runtime.settings);
			switch (verb) {
				case "view": {
					const payload = await backend.buildDeveloperInstructions(
						runtime.settings.getAgentDir(),
						runtime.settings,
						runtime.session,
					);
					await runtime.output(
						payload || "Memory payload is empty; durable memory is unavailable or unconfirmed.",
					);
					return commandConsumed();
				}
				case "clear":
				case "reset": {
					await backend.clear(runtime.settings.getAgentDir(), runtime.cwd, runtime.session);
					await runtime.session.refreshBaseSystemPrompt();
					await runtime.output("Memory cleared.");
					return commandConsumed();
				}
				case "enqueue":
				case "rebuild": {
					await backend.enqueue(runtime.settings.getAgentDir(), runtime.cwd, runtime.session);
					await runtime.output("Memory consolidation enqueued.");
					return commandConsumed();
				}
				case "mm":
					return usage(
						"Mental-model maintenance via /memory models is unsupported in ACP mode; use the recall HTTP API directly.",
						runtime,
					);
				default:
					return usage("Usage: /memory <view|clear|reset|enqueue|rebuild>", runtime);
			}
		},
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleMemoryCommand(command.text);
		},
	},
	{
		name: "fork",
		description: "Choose an earlier prompt to continue in a new session",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			runtime.ctx.editor.setText("");
			if (command.args.trim()) {
				runtime.ctx.showError("Usage: /fork");
				return;
			}
			runtime.ctx.showUserMessageSelector();
		},
	},
	{
		name: "rename",
		description: "Rename the current session, or regenerate the title from the conversation",
		inlineHint: "[title]",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (!command.args) return regenerateSessionTitle(runtime);
			invalidateSessionTitleGeneration(runtime.sessionManager);
			const ok = await runtime.sessionManager.setSessionName(command.args, "user");
			if (!ok) {
				await runtime.output("Session name not changed (a user-set name takes precedence).");
				return commandConsumed();
			}
			await runtime.notifyTitleChanged?.();
			await runtime.output(`Session renamed to ${command.args}.`);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const title = command.args.trim();
			if (!title) {
				runtime.ctx.editor.setText("");
				await runtime.ctx.handleRenameCommand();
				return;
			}
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleRenameCommand(title);
		},
	},
	{
		name: "move",
		description: "Move session to a different working directory",
		acp: false,
		inlineHint: "<path>",
		allowArgs: true,
		handle: async (command, runtime) => {
			if (runtime.session.isStreaming) return usage("Cannot move while streaming.", runtime);
			if (!command.args) return usage("Usage: /move <path>", runtime);
			const resolvedPath = path.resolve(runtime.cwd, command.args);
			let isDirectory: boolean;
			try {
				isDirectory = (await fs.stat(resolvedPath)).isDirectory();
			} catch {
				return usage(`Directory does not exist or is not a directory: ${resolvedPath}`, runtime);
			}
			if (!isDirectory) return usage(`Directory does not exist or is not a directory: ${resolvedPath}`, runtime);
			try {
				await runtime.sessionManager.flush();
				await runtime.sessionManager.moveTo(resolvedPath);
			} catch (err) {
				return usage(`Move failed: ${errorMessage(err)}`, runtime);
			}
			setProjectDir(resolvedPath);
			// Reload plugin/capability caches so the next prompt sees commands and
			// capabilities scoped to the new cwd.
			await runtime.reloadPlugins();
			await runtime.notifyTitleChanged?.();
			await runtime.output(`Session moved to ${runtime.sessionManager.getCwd()}.`);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const targetPath = command.args;
			if (!targetPath) {
				runtime.ctx.showError("Usage: /move <path>");
				runtime.ctx.editor.setText("");
				return;
			}
			runtime.ctx.editor.setText("");
			await runtime.ctx.handleMoveCommand(targetPath);
		},
	},
	{
		name: "night",
		description: "Inspect overnight quota, pin tasks, mine ideas, or read the latest night report",
		acp: false,
		inlineHint: "[status|pin <task>|ideas|report]",
		allowArgs: true,
		subcommands: [
			{ name: "status", description: "Show provider quota budgets and pinned overnight task count" },
			{ name: "pin", description: "Pin a task into the overnight queue" },
			{ name: "ideas", description: "Preview candidate tasks mined from queue, sessions, and TODOs" },
			{ name: "report", description: "Show the latest morning REPORT.md summary" },
		],
		handleTui: async (command, runtime) => {
			const rawArgs = command.args.trim();
			const firstSpace = rawArgs.indexOf(" ");
			const sub = (firstSpace === -1 ? rawArgs : rawArgs.slice(0, firstSpace)).toLowerCase() || "status";
			const rest = firstSpace === -1 ? "" : rawArgs.slice(firstSpace + 1).trim();
			const nightHome = getDefaultNightHome();
			const cwd = runtime.ctx.sessionManager.getCwd();
			if (canClearComposer(runtime)) {
				runtime.ctx.editor.setText("");
			}
			try {
				if (sub === "pin") {
					if (!rest) {
						runtime.ctx.showError('Usage: /night pin "<task description>"');
						return;
					}
					const cleanTask = rest.replace(/^["']|["']$/g, "").trim();
					if (!cleanTask) {
						runtime.ctx.showError('Usage: /night pin "<task description>"');
						return;
					}
					const queuePath = await appendPinnedIdea(cleanTask, nightHome);
					runtime.ctx.showStatus(`Pinned for skc night: "${cleanTask}" (${queuePath})`);
					return;
				}
				if (sub === "ideas") {
					const ideas = await mineNightIdeas({ cwd, nightHome, limit: 8 });
					if (ideas.length === 0) {
						runtime.ctx.showStatus('No overnight ideas found. Use /night pin "<task>" to queue one.');
						return;
					}
					const lines = [
						`SKC Night candidate ideas (${ideas.length}):`,
						...ideas.map((idea, idx) => `  ${idx + 1}. [${idea.source}] ${idea.title}`),
					];
					runtime.ctx.showStatus(lines.join("\n"));
					return;
				}
				if (sub === "report") {
					const latestDir = await findLatestNightDir(path.join(nightHome, "runs"));
					if (!latestDir) {
						runtime.ctx.showStatus("No night run report found yet. Run `skc night run` from a terminal.");
						return;
					}
					const reportPath = path.join(latestDir, "REPORT.md");
					const content = await Bun.file(reportPath).text();
					const preview = content.length > 2_000 ? `${content.slice(0, 2_000)}\n…(see ${reportPath})` : content;
					runtime.ctx.showStatus(preview);
					return;
				}
				if (sub === "status") {
					const tracker = await NightBudgetTracker.create({
						modelRegistry: runtime.ctx.session.modelRegistry,
						settings: runtime.ctx.settings,
						reservePercent: 20,
					});
					const budgets = tracker.getSnapshots();
					const pinned = await readPinnedQueue(nightHome);
					const lines = [`SKC Night Status (reserve: 20%, pinned: ${pinned.length})`];
					if (budgets.length === 0) {
						lines.push("  No authenticated providers found. Run /login first.");
					} else {
						for (const b of budgets) {
							const pct = b.remainingPercent !== undefined ? `${b.remainingPercent}% left` : "quota unknown";
							const state = b.eligible ? "ready" : (b.reason ?? "ineligible");
							lines.push(`  • ${b.modelSpec} — ${pct} [${state}]`);
						}
					}
					runtime.ctx.showStatus(lines.join("\n"));
					return;
				}
				runtime.ctx.showError("Usage: /night [status | pin <task> | ideas | report]");
			} catch (err) {
				runtime.ctx.showError(`Night command failed: ${errorMessage(err)}`);
			}
		},
	},
	{
		name: "computer",
		description: "Inspect macOS computer-use status, resume after a kill-switch stop, or record traces",
		acp: false,
		inlineHint:
			"[status|resume|display [list|<selector>|off]|isolate [start|stop|status|restore]|note [list|set|delete]|record start|stop|list|delete]",
		allowArgs: true,
		subcommands: [
			{
				name: "status",
				description: "Show computer-use mode, availability, scope, indicator, and supervisor state",
			},
			{ name: "resume", description: "Clear kill-switch suspension and resume computer control" },
			{
				name: "display",
				description: "List monitors or restrict computer control to one monitor (list, <selector>, off)",
			},
			{
				name: "isolate",
				description: "Manage opt-in virtual display isolation (start, stop, status, restore)",
			},
			{
				name: "note",
				description: "Manage per-app computer-use notes (list, set <bundle-id> <note>, delete <bundle-id>)",
			},
			{
				name: "record",
				description:
					"Record computer actions to a replayable trace (start <name> [--include-text], stop, list, delete <name>)",
			},
		],
		handleTui: async (command, runtime) => {
			const words = command.args.trim().split(/\s+/).filter(Boolean);
			const sub = words[0]?.toLowerCase() || "status";
			if (canClearComposer(runtime)) {
				runtime.ctx.editor.setText("");
			}
			try {
				if (sub === "record") {
					await handleComputerRecordCommand(words.slice(1), runtime);
					return;
				}
				if (sub === "note" || sub === "notes") {
					const action = words[1]?.toLowerCase() || "list";
					if (action === "list") {
						const notes = await listEffectiveAppNotes();
						const lines = [
							`Computer app notes (${resolveAppNotesPath()}):`,
							...notes.map(item => `  [${item.source}] ${item.key}: ${item.note}`),
						];
						runtime.ctx.showStatus(lines.join("\n"));
						return;
					}
					if (action === "set") {
						const bundleId = words[2];
						const noteText = words.slice(3).join(" ").trim();
						if (!bundleId || !noteText) {
							runtime.ctx.showError("Usage: /computer note set <bundle-id> <note>");
							return;
						}
						const saved = await setUserAppNote(bundleId, noteText);
						runtime.ctx.showStatus(`Saved app note for ${saved.key}: ${saved.note}`);
						return;
					}
					if (action === "delete" || action === "remove") {
						const bundleId = words[2];
						if (!bundleId) {
							runtime.ctx.showError("Usage: /computer note delete <bundle-id>");
							return;
						}
						const removed = await deleteUserAppNote(bundleId);
						runtime.ctx.showStatus(
							removed
								? `Removed custom app note for ${bundleId.toLowerCase()}.`
								: `No custom app note for ${bundleId}.`,
						);
						return;
					}
					runtime.ctx.showError("Usage: /computer note [list | set <bundle-id> <note> | delete <bundle-id>]");
					return;
				}
				if (sub === "display") {
					if (!isComputerSupportedPlatform()) {
						runtime.ctx.showStatus("Computer control is only supported on Apple Silicon macOS.");
						return;
					}
					const ctrl = getComputerControllerIfAvailable();
					if (!ctrl?.listDisplays || !ctrl.setDisplayScope) {
						runtime.ctx.showError("Native display scoping is unavailable.");
						return;
					}
					const arg = words.slice(1).join(" ").trim();
					if (!arg || arg.toLowerCase() === "list") {
						const displays = ctrl.listDisplays();
						const scope = ctrl.displayScopeStatus?.() ?? { status: "none", generation: 0 };
						const lines = displays.map(
							d =>
								`  #${d.index} ${d.position}${d.main ? " (main)" : ""}${d.builtin ? " [builtin]" : ""} ${d.widthPt}x${d.heightPt}pt @ (${d.originX},${d.originY}) uuid=${d.uuid}`,
						);
						lines.unshift(`Display scope: ${scope.status}${scope.uuid ? ` (${scope.uuid})` : ""}`);
						runtime.ctx.showStatus(lines.join("\n"));
						return;
					}
					if (arg.toLowerCase() === "off") {
						syncComputerIndicatorConfig({ settings: runtime.ctx.settings }, ctrl);
						ctrl.setDisplayScope(null, "slash-display");
						runtime.ctx.showStatus("Display scope cleared.");
						return;
					}
					const target = resolveDisplaySelector(ctrl.listDisplays(), arg);
					syncComputerIndicatorConfig({ settings: runtime.ctx.settings }, ctrl);
					ctrl.setDisplayScope(target.uuid, "slash-display");
					runtime.ctx.showStatus(`Display scope set to #${target.index} (${target.position}, ${target.uuid}).`);
					return;
				}
				if (sub === "isolate") {
					if (!isComputerSupportedPlatform()) {
						runtime.ctx.showStatus("Computer control is only supported on Apple Silicon macOS.");
						return;
					}
					const ctrl = getComputerControllerIfAvailable();
					const action = words[1]?.toLowerCase() || "status";
					if (action === "status") {
						const st = ctrl?.isolateStatus?.();
						runtime.ctx.showStatus(
							st
								? `Virtual display: active=${st.active}, displayId=${st.displayId ?? "none"}, windows=${st.isolatedWindows}, cleanupFailed=${st.cleanupFailed}`
								: "Virtual display status unavailable.",
						);
						return;
					}
					if (action === "stop" || action === "restore") {
						const rep = action === "restore" ? ctrl?.recoverIsolatedWindows?.() : ctrl?.isolateStop?.();
						runtime.ctx.showStatus(
							rep
								? `Virtual display ${action}: restored=${rep.restored}, missing=${rep.missing}, failed=${rep.failed}`
								: "Virtual display unavailable.",
						);
						return;
					}
					if (action === "start") {
						if (!runtime.ctx.settings.get("computer.virtualDisplay.enabled")) {
							runtime.ctx.showError(
								"Virtual display is disabled (enable computer.virtualDisplay.enabled first).",
							);
							return;
						}
						const st = ctrl?.isolateStart?.("slash-isolate");
						runtime.ctx.showStatus(
							st
								? `Virtual display started (displayId=${st.displayId}, journal=${st.journalId}).`
								: "Failed to start.",
						);
						return;
					}
					runtime.ctx.showError("Usage: /computer isolate [start | stop | status | restore]");
					return;
				}
				if (sub === "resume" || sub === "reset") {
					if (!isComputerSupportedPlatform()) {
						runtime.ctx.showStatus("Computer control is only supported on Apple Silicon macOS.");
						return;
					}
					const status = resetComputerSupervisorForUser();
					runtime.ctx.showStatus(
						`Computer supervisor resumed (suspended: ${status.suspended}, userTakeover: ${status.userTakeover}, stopReason: ${status.stopReason}).`,
					);
					return;
				}
				if (sub === "status") {
					const mode = String(runtime.ctx.settings.get("computer.mode") ?? "auto");
					const tolerance = String(runtime.ctx.settings.get("computer.pointerTolerance") ?? "standard");
					if (!isComputerSupportedPlatform()) {
						runtime.ctx.showStatus(
							`Computer control: unsupported on ${process.platform}/${process.arch} (requires darwin/arm64).`,
						);
						return;
					}
					const enabled = isComputerCallable({ settings: runtime.ctx.settings });
					const lines = [
						`Computer control: ${enabled ? "enabled" : "disabled"} (mode: ${mode}, pointerTolerance: ${tolerance})`,
					];
					const status = getComputerSupervisorStatusForUser();
					if (status) {
						lines.push(
							`  Supervisor: suspended=${status.suspended}, userTakeover=${status.userTakeover}, stopReason=${status.stopReason}, hotkeyLive=${status.hotkeyLive}, heartbeatFresh=${status.heartbeatFresh}`,
						);
						if (status.suspended) {
							lines.push("  Run /computer resume to clear kill-switch suspension.");
						}
					}
					const recorder = getComputerRecordingForOwner(runtime.ctx.settings);
					if (recorder) {
						lines.push(
							`  Recording: ${recorder.path} (${recorder.stepCount} steps${recorder.truncated ? ", limit reached" : ""}${recorder.includeText ? ", includes text" : ""})`,
						);
					}
					const ctrl = getComputerControllerIfAvailable();
					const scope = ctrl?.displayScopeStatus?.();
					if (scope) {
						lines.push(
							`  Display scope: ${scope.status}${scope.index ? ` (#${scope.index})` : ""}${scope.uuid ? ` ${scope.uuid}` : ""}`,
						);
					}
					const ind = ctrl?.indicatorStatus?.();
					if (ind) {
						lines.push(
							`  Indicator: ${ind.state} (active=${ind.activeCount}, browserPids=${ind.browserPidCount})`,
						);
					}
					const iso = ctrl?.isolateStatus?.();
					if (iso && (iso.active || iso.cleanupFailed)) {
						lines.push(
							`  Virtual display: active=${iso.active}, windows=${iso.isolatedWindows}, cleanupFailed=${iso.cleanupFailed}`,
						);
					}
					runtime.ctx.showStatus(lines.join("\n"));
					return;
				}
				runtime.ctx.showError("Usage: /computer [status | resume | record start|stop|list|delete]");
			} catch (err) {
				runtime.ctx.showError(`Computer command failed: ${errorMessage(err)}`);
			}
		},
	},
	{
		name: "exit",
		aliases: ["quit"],
		description: "Exit the application",
		handleTui: shutdownHandlerTui,
	},
];

const QUARANTINED_UTILITY_SLASH_COMMANDS = new Set(["agents"]);

const ACTIVE_BUILTIN_SLASH_COMMAND_REGISTRY: ReadonlyArray<SlashCommandSpec> = BUILTIN_SLASH_COMMAND_REGISTRY.filter(
	command => !QUARANTINED_UTILITY_SLASH_COMMANDS.has(command.name),
);

const BUILTIN_SLASH_COMMAND_LOOKUP = new Map<string, SlashCommandSpec>();
for (const command of ACTIVE_BUILTIN_SLASH_COMMAND_REGISTRY) {
	BUILTIN_SLASH_COMMAND_LOOKUP.set(command.name, command);
	for (const alias of command.aliases ?? []) {
		BUILTIN_SLASH_COMMAND_LOOKUP.set(alias, command);
	}
}

export function formatUnknownBuiltinSlashCommandDiagnostic(commandName: string): string | undefined {
	if (commandName !== "provicer") return undefined;
	return [
		"Unknown slash command: /provicer.",
		"Did you mean /provider?",
		"Run: /provider add --compat <openai|anthropic> --provider <id> --base-url <url> --api-key-env <ENV> --model <model>",
	].join("\n");
}

/** Builtin command metadata used for slash-command autocomplete and help text. */
export const BUILTIN_SLASH_COMMAND_DEFS: ReadonlyArray<BuiltinSlashCommand> = ACTIVE_BUILTIN_SLASH_COMMAND_REGISTRY.map(
	command => ({
		name: command.name,
		// Translated by command name (English description is the fallback source).
		get description() {
			return td(`cmd:${command.name}:d`, command.description);
		},
		subcommands: command.subcommands,
		inlineHint: command.inlineHint,
		priority: command.priority,
	}),
);

/**
 * Unified registry exposed for cross-mode tooling. Each spec carries at least
 * one of `handle` / `handleTui`. The TUI dispatcher prefers `handleTui`; the
 * ACP dispatcher requires `handle` and skips TUI-only entries.
 */
export const BUILTIN_SLASH_COMMANDS_INTERNAL: ReadonlyArray<SlashCommandSpec> = ACTIVE_BUILTIN_SLASH_COMMAND_REGISTRY;

/**
 * Execute a builtin slash command in the interactive TUI.
 *
 * Returns `false` when no builtin matched. Returns `true` when a command
 * consumed the input entirely. Returns a `string` when the command was handled
 * but remaining text should be sent as a prompt.
 */
export async function executeBuiltinSlashCommand(
	text: string,
	runtime: BuiltinSlashCommandRuntime,
): Promise<string | boolean> {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;

	const command = BUILTIN_SLASH_COMMAND_LOOKUP.get(parsed.name);
	if (!command) {
		const diagnostic = formatUnknownBuiltinSlashCommandDiagnostic(parsed.name);
		if (!diagnostic) return false;
		runtime.ctx.showError(diagnostic);
		if (canClearComposer(runtime)) {
			runtime.ctx.editor.setText("");
		}
		return true;
	}
	if (parsed.args.length > 0 && !command.allowArgs) {
		return false;
	}
	if (command.handleTui) {
		const result = await command.handleTui(parsed, runtime);
		if (result && typeof result === "object" && "prompt" in result) return result.prompt;
		return true;
	}
	if (command.handle) {
		const ctx = runtime.ctx;
		const adapted = toSlashCommandRuntime(runtime);
		const result = await command.handle(parsed, adapted);
		if (canClearComposer(runtime)) {
			ctx.editor.setText("");
		}
		if (result && typeof result === "object" && "prompt" in result) return result.prompt;
		return true;
	}
	return false;
}

/** Look up a unified spec by name or alias. Used by the ACP dispatcher. */
export function lookupBuiltinSlashCommand(name: string): SlashCommandSpec | undefined {
	return BUILTIN_SLASH_COMMAND_LOOKUP.get(name);
}

export type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime };
