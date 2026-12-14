/**
 * Shared types for Lab (research) mode.
 */
import type { KernelDisplayOutput } from "../eval/py/kernel";

export interface LabArtifactPaths {
	/** Absolute session directory: <cwd>/.skc/lab/<sessionId>/ */
	dir: string;
	/** Absolute path to the live notebook.ipynb */
	notebookPath: string;
	/** Absolute path to the synthesized report.md */
	reportPath: string;
	/** Absolute path to the session metadata.json */
	metadataPath: string;
	/** Directory for the underlying SKC conversation session files. */
	agentSessionDir: string;
}

/** Outcome of a single Lab python cell execution. */
export interface LabCellResult {
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	displayOutputs: KernelDisplayOutput[];
}

export interface LabSessionMetadata {
	sessionId: string;
	createdAt: string;
	cwd: string;
	dataPath: string | null;
	cellCount: number;
	mode?: "interactive" | "autonomous";
	resumedFrom?: string | null;
	completedAt?: string | null;
	finalSummary?: string | null;
	minSuccessfulRuns?: number;
	successfulRuns?: number;
}
