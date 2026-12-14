/**
 * Lab (research) mode entry point.
 *
 * Composes a research session over the existing agent/session loop (python
 * kernel + read + web_search + read-only bash), optional DATA.md context, live
 * notebook.ipynb, first-class complete_research report synthesis, autonomous
 * goal-arg execution, and resumable .skc/lab/<session> artifacts.
 */
import * as fs from "node:fs/promises";
import { getProjectDir } from "@sayknow-cli/utils";
import { type Args, parseArgs } from "../cli/args";
import { disposeKernelSessionsByOwner } from "../eval/py/executor";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { type LabPreset, runRootCommand } from "../main";
import labReportCommandPrompt from "../prompts/system/lab-report-command.md" with { type: "text" };
import type { CreateAgentSessionOptions } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import { resolveSessionIdFromSources, writeSessionActivityMarker } from "../skc-runtime/session-resolution";
import {
	ensureLabSessionDir,
	generateLabSessionId,
	labSessionExists,
	readLabNotebookIfPresent,
	resolveLabArtifactPaths,
} from "./artifacts";
import {
	countSuccessfulNotebookRuns,
	createLabCompleteResearchTool,
	summarizeNotebookForReplay,
	writeLabReport,
} from "./complete-research-tool";
import { type LabDataContext, loadLabDataContext } from "./data-context";
import { LabNotebookWriter } from "./notebook";
import { assertLabToolAllowlist, buildLabSystemPrompt, isLabToolAllowed, LAB_READ_ONLY_BASH_PREFIXES } from "./preset";
import { createLabPythonTool } from "./python-tool";
import type { LabArtifactPaths, LabSessionMetadata } from "./types";

interface ExtractedLabFlags {
	dataPath: string | undefined;
	resumeSessionId: string | undefined;
	minSuccessfulRuns: number;
	rest: string[];
}

export interface LabPresetOptions {
	dataContext: LabDataContext | null;
	pythonTool: CustomTool;
	completeResearchTool?: CustomTool;
	objective?: string;
	resumeContext?: string;
	onSessionReady?: (session: AgentSession) => void;
}

interface LabRunController {
	completed: boolean;
	finalSummary: string | undefined;
	session: AgentSession | undefined;
}

function parseNonNegativeIntegerFlag(name: string, value: string | undefined): number {
	if (value === undefined || value.trim().length === 0) {
		throw new Error(`${name} requires a non-negative integer value.`);
	}
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0) {
		throw new Error(`${name} requires a non-negative integer value.`);
	}
	return parsed;
}

/** Pull Lab-owned flags out of argv; the remainder is forwarded to the root command. */
export function extractLabFlags(argv: string[]): ExtractedLabFlags {
	const rest: string[] = [];
	let dataPath: string | undefined;
	let resumeSessionId: string | undefined;
	let minSuccessfulRuns = 0;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--data") {
			dataPath = argv[i + 1];
			i += 1;
		} else if (arg.startsWith("--data=")) {
			dataPath = arg.slice("--data=".length);
		} else if (arg === "--resume" || arg === "-r") {
			const next = argv[i + 1];
			if (!next || next.startsWith("-")) throw new Error("skc lab --resume requires an Lab session id.");
			resumeSessionId = next;
			i += 1;
		} else if (arg.startsWith("--resume=")) {
			resumeSessionId = arg.slice("--resume=".length);
		} else if (arg === "--min-successful-runs") {
			minSuccessfulRuns = parseNonNegativeIntegerFlag(arg, argv[i + 1]);
			i += 1;
		} else if (arg.startsWith("--min-successful-runs=")) {
			minSuccessfulRuns = parseNonNegativeIntegerFlag(
				"--min-successful-runs",
				arg.slice("--min-successful-runs=".length),
			);
		} else {
			rest.push(arg);
		}
	}
	return { dataPath, resumeSessionId, minSuccessfulRuns, rest };
}

/** @deprecated use extractLabFlags; retained for tests and compatibility. */
export function extractDataFlag(argv: string[]): { dataPath: string | undefined; rest: string[] } {
	const { dataPath, rest } = extractLabFlags(argv);
	return { dataPath, rest };
}

export function createLabPreset({
	dataContext,
	pythonTool,
	completeResearchTool,
	objective,
	resumeContext,
	onSessionReady,
}: LabPresetOptions): LabPreset {
	const resolvedObjective = objective ?? buildLabMissionObjective({ messages: [], dataContext });
	const customTools = completeResearchTool ? [pythonTool, completeResearchTool] : [pythonTool];
	return {
		applyOptions: (options: CreateAgentSessionOptions, settings) => {
			options.systemPrompt = buildLabSystemPrompt(dataContext, resumeContext);
			options.customTools = customTools;
			options.toolNames = ["read", "web_search", "search_tool_bm25", "bash", "mission"];
			options.requireYieldTool = false;
			options.skills = [];
			options.rules = [];
			options.disableExtensionDiscovery = true;
			options.extensions = [];
			options.additionalExtensionPaths = [];
			options.preloadedExtensions = undefined;
			options.bashAllowedPrefixes = [...LAB_READ_ONLY_BASH_PREFIXES];
			options.bashRestrictionProfile = "read-only";
			options.missionToolAllowedOps = ["get", "complete"];
			options.discoverableToolAllowedNames = [];
			options.slashCommands = [
				...(options.slashCommands ?? []),
				{
					name: "report",
					description: "Synthesize a draft Lab report from the current notebook",
					content: labReportCommandPrompt,
					source: "lab",
				},
			];
			// Lab always runs in mission mode; recipe injection stays outside the research surface.
			settings.override("mission.enabled", true);
			settings.override("tools.discoveryMode", "all");
			settings.override("recipe.enabled", false);
		},
		onSessionCreated: async (session: AgentSession) => {
			onSessionReady?.(session);
			await ensureLabGoalMode(session, resolvedObjective);
			// Hard boundary: fail launch if any non-allowlisted tool slipped into the active set.
			assertLabToolAllowlist(session.getActiveToolNames());
		},
	};
}

async function ensureLabGoalMode(session: AgentSession, objective: string): Promise<void> {
	const current = session.getMissionModeState();
	if (current?.goal && current.goal.status !== "complete" && current.goal.status !== "dropped") {
		if (!current.enabled || current.goal.status === "paused") {
			await session.missionRuntime.resumeGoal();
		}
	} else {
		await session.missionRuntime.createGoal({ objective });
	}
	await session.setActiveToolsByName([
		...new Set([...session.getActiveToolNames().filter(isLabToolAllowed), "mission"]),
	]);
}

export function buildLabMissionObjective(input: {
	messages: readonly string[];
	dataContext: LabDataContext | null;
}): string {
	const prompt = input.messages
		.map(message => message.trim())
		.filter(Boolean)
		.join("\n\n");
	if (prompt.length > 0) return prompt;
	if (input.dataContext) {
		return `Complete an Lab research session using data context ${input.dataContext.path}, grounding conclusions in notebook outputs and finishing with a report.`;
	}
	return "Complete this Lab research session, grounding conclusions in notebook outputs and finishing with a report.";
}
export function isLabAutonomousRun(parsed: Pick<Args, "print" | "mode" | "messages">, pipedStdin: boolean): boolean {
	return parsed.print === true || parsed.mode !== undefined || pipedStdin;
}

export function prepareLabLaunchMode(parsed: Args, pipedStdin: boolean): boolean {
	const autonomous = isLabAutonomousRun(parsed, pipedStdin);
	if (autonomous && parsed.mode === undefined) {
		parsed.print = true;
	}
	return autonomous;
}

async function loadExistingMetadata(paths: LabArtifactPaths): Promise<LabSessionMetadata | undefined> {
	try {
		return (await Bun.file(paths.metadataPath).json()) as LabSessionMetadata;
	} catch {
		return undefined;
	}
}

async function writeLabMetadata(input: {
	paths: LabArtifactPaths;
	sessionId: string;
	createdAt: string;
	cwd: string;
	dataPath: string | null;
	cellCount: number;
	mode: "interactive" | "autonomous";
	resumedFrom: string | null;
	completedAt: string | null;
	finalSummary: string | null;
	minSuccessfulRuns: number;
	successfulRuns: number;
}): Promise<void> {
	const metadata: LabSessionMetadata = {
		sessionId: input.sessionId,
		createdAt: input.createdAt,
		cwd: input.cwd,
		dataPath: input.dataPath,
		cellCount: input.cellCount,
		mode: input.mode,
		resumedFrom: input.resumedFrom,
		completedAt: input.completedAt,
		finalSummary: input.finalSummary,
		minSuccessfulRuns: input.minSuccessfulRuns,
		successfulRuns: input.successfulRuns,
	};
	await Bun.write(input.paths.metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
	// Best-effort: update the per-session activity marker so latest-session auto-detect
	// accounts for Lab-only generated output (AC2). Never let marker failure break Lab.
	const skcSessionId = resolveSessionIdFromSources({ envSessionId: process.env.SKC_SESSION_ID })?.skcSessionId;
	if (skcSessionId) {
		await writeSessionActivityMarker(input.cwd, skcSessionId, { writer: "lab" }).catch(() => {});
	}
}

/**
 * Lab artifacts are scoped under a SKC session directory and resolving their
 * paths is a *write* (it must pick a concrete session). When `skc lab` runs
 * standalone — no parent agent, no `SKC_SESSION_ID` in the environment — there is
 * no session to resolve and `resolveSkcSessionForWrite` throws
 * `missing_for_write`. Establish a dedicated SKC session id in that case and pin
 * it into the environment so artifact-path resolution, the per-session activity
 * marker, and the child agent's workflow state all share one writable session.
 *
 * Returns the resolved (existing or freshly generated) SKC session id.
 */
export function ensureLabSkcSessionId(): string {
	const existing = resolveSessionIdFromSources({ envSessionId: process.env.SKC_SESSION_ID })?.skcSessionId;
	if (existing) return existing;
	const generated = `lab-${generateLabSessionId()}`;
	process.env.SKC_SESSION_ID = generated;
	return generated;
}
export async function runLabCommand(argv: string[]): Promise<void> {
	const cwd = getProjectDir();
	ensureLabSkcSessionId();
	const { dataPath, resumeSessionId, minSuccessfulRuns, rest } = extractLabFlags(argv);
	const dataContext = await loadLabDataContext(cwd, dataPath);

	const sessionId = resumeSessionId ?? generateLabSessionId();
	const paths = resolveLabArtifactPaths(cwd, sessionId);
	if (resumeSessionId && !(await labSessionExists(cwd, resumeSessionId))) {
		throw new Error(`Lab session not found: ${resumeSessionId}`);
	}
	await ensureLabSessionDir(paths);
	await fs.mkdir(paths.agentSessionDir, { recursive: true });

	const existingNotebook = resumeSessionId ? await readLabNotebookIfPresent(cwd, sessionId) : undefined;
	const existingMetadata = await loadExistingMetadata(paths);
	const notebook = new LabNotebookWriter(paths.notebookPath, existingNotebook);
	const pythonTool = createLabPythonTool({
		cwd,
		sessionId,
		artifactsDir: paths.dir,
		notebook,
		managedWorkspaceVenv: true,
	});
	const controller: LabRunController = { completed: false, finalSummary: undefined, session: undefined };
	const reportTitle = `Lab research session ${sessionId}`;
	const completeResearchTool = createLabCompleteResearchTool({
		paths,
		notebook,
		title: reportTitle,
		dataPath: dataContext?.path ?? null,
		minSuccessfulRuns,
		getMissionStatus: () => controller.session?.getMissionModeState()?.goal.status,
		markCompleted: summary => {
			controller.completed = true;
			controller.finalSummary = summary;
		},
	});

	const parsed = parseArgs(rest);
	parsed.sessionDir = paths.agentSessionDir;
	if (resumeSessionId) {
		parsed.continue = true;
	}
	// Piped stdin (non-TTY), explicit --print, and explicit --mode run as autonomous
	// research. Positional argv messages seed the interactive Lab shell, so
	// `skc lab "question"` still loads the TUI instead of being coerced into
	// print mode.
	const pipedStdin = process.stdin.isTTY === false;
	const autonomous = prepareLabLaunchMode(parsed, pipedStdin);
	const resumeContext = existingNotebook ? summarizeNotebookForReplay(existingNotebook) : undefined;
	const preset = createLabPreset({
		dataContext,
		pythonTool,
		completeResearchTool,
		objective: buildLabMissionObjective({ messages: parsed.messages, dataContext }),
		resumeContext,
		onSessionReady: session => {
			controller.session = session;
		},
	});
	if (autonomous) {
		preset.applyOptions = ((applyOptions: LabPreset["applyOptions"]) => (options, settings) => {
			applyOptions(options, settings);
			options.shouldPause = () => controller.completed;
		})(preset.applyOptions);
	}

	let runError: unknown;
	try {
		await runRootCommand(parsed, rest, { labPreset: preset, suppressProcessExit: autonomous });
	} catch (error) {
		runError = error;
		throw error;
	} finally {
		// The Lab python tool owns a retained kernel keyed by `rlm:<sessionId>`; the
		// session's own dispose targets a different owner id, so release it here so
		// the persistent kernel subprocess is reaped on every exit path.
		await disposeKernelSessionsByOwner(`rlm:${sessionId}`).catch(() => {});
		await writeLabReport({
			paths,
			notebook,
			title: reportTitle,
			summary: controller.finalSummary,
			dataPath: dataContext?.path ?? null,
		});
		await writeLabMetadata({
			paths,
			sessionId,
			createdAt: existingMetadata?.createdAt ?? new Date().toISOString(),
			cwd,
			dataPath: dataContext?.path ?? null,
			cellCount: notebook.cellCount,
			mode: autonomous ? "autonomous" : "interactive",
			resumedFrom: resumeSessionId ?? null,
			completedAt: controller.completed ? new Date().toISOString() : null,
			finalSummary: controller.finalSummary ?? null,
			minSuccessfulRuns,
			successfulRuns: countSuccessfulNotebookRuns(notebook.document),
		});
	}
	if (autonomous && !controller.completed && runError === undefined) {
		throw new Error("Lab autonomous session ended before complete_research finalized the report.");
	}
}
