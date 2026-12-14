export type NightIdeaSource = "pinned" | "session" | "markdown" | "todo-comment" | "github-issue" | "prompt";

export interface NightIdea {
	readonly id: string;
	readonly title: string;
	readonly summary: string;
	readonly source: NightIdeaSource;
	readonly sources: readonly NightIdeaSource[];
	readonly evidence: readonly string[];
	readonly score: number;
	readonly timestamp: number;
}

export type NightTaskStatus = "pending" | "grilling" | "building" | "done" | "in_progress" | "failed";

export interface NightTaskRecord {
	readonly id: string;
	readonly slug: string;
	readonly title: string;
	readonly idea: NightIdea;
	readonly workspaceDir: string;
	readonly artifactDir: string;
	readonly branchName?: string;
	status: NightTaskStatus;
	attempts: number;
	modelsUsed: string[];
	guesses: string[];
	lastDiffStat?: string;
	lastError?: string;
	startedAt?: number;
	finishedAt?: number;
}

export interface NightProviderBudget {
	readonly provider: string;
	readonly modelId: string;
	readonly modelSpec: string;
	readonly remainingPercent?: number;
	readonly resetsAt?: number;
	readonly eligible: boolean;
	readonly cooldownUntil?: number;
	readonly consecutiveFailures: number;
	readonly reason?: string;
}

export type NightEventType =
	| "start"
	| "mine"
	| "pick"
	| "grill_start"
	| "grill_done"
	| "build_start"
	| "checkpoint"
	| "limit_hit"
	| "handoff"
	| "provider_reset"
	| "task_done"
	| "task_error"
	| "finish";

export interface NightEvent {
	readonly timestamp: number;
	readonly type: NightEventType;
	readonly task?: string;
	readonly model?: string;
	readonly message: string;
	readonly details?: Record<string, unknown>;
}

export interface NightRunOptions {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly nightHome?: string;
	readonly outDir?: string;
	readonly prompt?: string;
	readonly until?: string;
	readonly forDuration?: string;
	readonly maxTasks?: number;
	readonly runMinutes?: number;
	readonly reservePercent?: number;
	readonly days?: number;
	readonly models?: readonly string[];
	readonly dryRun?: boolean;
	readonly caffeinate?: boolean;
	readonly notifyUrl?: string;
	readonly onLog?: (line: string) => void;
}

export interface NightRunSummary {
	readonly startedAt: number;
	readonly finishedAt: number;
	readonly deadlineAt: number;
	readonly outDir: string;
	readonly reportPath: string;
	readonly eventsPath: string;
	readonly dryRun: boolean;
	readonly tasks: readonly NightTaskRecord[];
	readonly limitsHit: number;
	readonly handoffs: number;
	readonly totalRuns: number;
}
