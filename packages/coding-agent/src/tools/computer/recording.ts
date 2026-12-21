/**
 * Owner-scoped computer trace recording (plan stage 9). One recording per process; the
 * owner is the session's `Settings` object (`ToolSession.settings` === `AgentSession.settings`),
 * so steps executed by other sessions or subagents never land in someone else's trace.
 */
import type { Settings } from "../../config/settings";
import { exclusions, isAppExcluded } from "./runtime";
import {
	type ComputerRecordEvent,
	type ComputerTraceRecorder,
	type ComputerTraceStopReason,
	type ComputerTraceStopResult,
	getActiveComputerTraceRecorder,
	startComputerTraceRecording,
	stopComputerTraceRecording,
} from "./trace";

export interface StartComputerRecordingOptions {
	name: string;
	/** Explicit opt-in to persist typed text (never for secure fields or excluded apps). */
	includeText?: boolean;
	agentDir?: string;
	onLimit?: (reason: ComputerTraceStopReason) => void;
}

let owner: { settings: Settings; recorder: ComputerTraceRecorder } | undefined;
let starting = false;

/** The owner's live recorder; drops stale ownership if the trace module stopped it. */
function ownedRecorder(settings: Settings): ComputerTraceRecorder | undefined {
	if (!owner) return undefined;
	if (getActiveComputerTraceRecorder() !== owner.recorder) {
		owner = undefined;
		return undefined;
	}
	return owner.settings === settings ? owner.recorder : undefined;
}

function isExcludedBySettings(settings: Settings, app: string): boolean {
	try {
		return isAppExcluded(app, exclusions({ settings }));
	} catch {
		// An unreadable policy fails closed: the step is reduced to a content-free marker.
		return true;
	}
}

export async function startComputerRecording(
	settings: Settings,
	options: StartComputerRecordingOptions,
): Promise<ComputerTraceRecorder> {
	if (starting || getActiveComputerTraceRecorder()) {
		throw new Error("A computer trace recording is already active; stop it first.");
	}
	starting = true;
	try {
		const recorder = await startComputerTraceRecording({
			name: options.name,
			includeText: options.includeText === true,
			agentDir: options.agentDir,
			// Read live so a policy change mid-recording applies to later steps.
			isAppExcluded: app => isExcludedBySettings(settings, app),
			onLimit: options.onLimit,
		});
		owner = { settings, recorder };
		return recorder;
	} finally {
		starting = false;
	}
}

/** Sink for executed computer actions; a no-op unless `settings` owns the active recording. */
export function recordComputerStep(settings: Settings, step: ComputerRecordEvent): void {
	ownedRecorder(settings)?.record(step);
}

export function getComputerRecordingForOwner(settings: Settings): ComputerTraceRecorder | undefined {
	return ownedRecorder(settings);
}

/** Flush and close the recording owned by `settings`; undefined when it owns none. */
export async function stopComputerRecordingForOwner(settings: Settings): Promise<ComputerTraceStopResult | undefined> {
	if (!ownedRecorder(settings)) return undefined;
	owner = undefined;
	return stopComputerTraceRecording();
}
