import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SPAWN_PROVENANCE_ENV } from "../sdk/bus/config";
import type {
	SkcOctoConfig,
	SkcOctoSnapshot,
	SkcOctoStartOptions,
	SkcOctoTask,
	SkcOctoWorker,
	SkcOctoWorkerCli,
	SkcOctoWorkerLifecycle,
	SkcOctoWorktreeMode,
} from "./octo-runtime";
import { createInitialSkcOctoWorkerMemoryGuardLedger, workerMemoryGuardLedgerPath } from "./octo-worker-memory-guard";
import { resolveSessionIdFromSources } from "./session-resolution";

/** Launch-specific option wiring kept separate from runtime dispatch. */
export function withOctoLaunchTransport(
	options: SkcOctoStartOptions,
	mailboxDeliveryTransport: SkcOctoStartOptions["mailboxDeliveryTransport"],
): SkcOctoStartOptions {
	return { ...options, mailboxDeliveryTransport };
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function powershellQuote(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

/** @internal Exported for unit tests. */
export function buildWorkerCommand(
	config: SkcOctoConfig,
	worker: SkcOctoWorker,
	platform: NodeJS.Platform = process.platform,
	promptOverride?: string,
): string {
	const quote = platform === "win32" ? powershellQuote : shellQuote;
	const envAssignment = (key: string, value: string): string =>
		platform === "win32" ? `$env:${key} = ${quote(value)};` : `${key}=${quote(value)}`;
	const workspace = worker.worktree_path
		? `Worker worktree: ${worker.worktree_path}.`
		: `Worker cwd: ${config.leader.cwd}.`;
	const initialPrompt =
		promptOverride ??
		[
			`You are ${worker.id} in skc octo ${config.octo_name}.`,
			`Octo state root: ${config.state_root}.`,
			workspace,
			`Octo brief (context only): ${config.task}`,
			"Before implementation, claim your worker-owned task and treat the claimed task record as the source of truth. Do not implement directly from the broad octo brief.",
			`Before claiming work, send startup ACK: skc octo api worker-startup-ack --input '{"octo_name":"${config.octo_name}","worker_id":"${worker.id}","protocol_version":"1"}' --json.`,
			"Use skc octo api update-worker-status to report task-local activity, then claim-task/transition-task-status with this worker id; keep heartbeat current during long work, record completion_evidence (summary plus a passed command or verified inspection/artifact item) before completed, and do not mutate leader-owned goal state.",
		].join("\n");
	const prompt =
		initialPrompt
			.replace(/[\uFEFF\u200B]/g, "")
			.replace(/\r?\n+/g, " ")
			.trim() || `Worker ${worker.id} ready.`;
	const envLines = [
		envAssignment("SKC_OCTO_WORKER", `${config.octo_name}/${worker.id}`),
		envAssignment("SKC_OCTO_INTERNAL_WORKER", `${config.octo_name}/${worker.id}`),
		envAssignment("SKC_OCTO_NAME", config.octo_name),
		envAssignment("SKC_OCTO_WORKER_ID", worker.id),
		envAssignment("SKC_OCTO_STATE_ROOT", config.state_root),
		...(config.skc_session_id ? [envAssignment("SKC_SESSION_ID", config.skc_session_id)] : []),
		envAssignment("SKC_OCTO_LEADER_CWD", config.leader.cwd),
		envAssignment("SKC_OCTO_DISPLAY_NAME", config.display_name),
		envAssignment(SPAWN_PROVENANCE_ENV, config.leader.session_id.trim() || config.octo_name),
		...(worker.worktree_path ? [envAssignment("SKC_OCTO_WORKTREE_PATH", worker.worktree_path)] : []),
		envAssignment(
			"SKC_OCTO_WORKER_MEMORY_GUARD_PATH",
			workerMemoryGuardLedgerPath(path.join(config.state_root, config.octo_name), worker.id),
		),
	];
	const joined = envLines.join(" ");
	const clearInheritedSession = config.skc_session_id
		? ""
		: platform === "win32"
			? "$env:SKC_SESSION_ID = $null; "
			: "unset SKC_SESSION_ID; ";
	if (platform === "win32")
		return `& { ${clearInheritedSession}${joined} & ${config.worker_command} ${quote(prompt)} }`;
	return `${clearInheritedSession}${joined} ${config.worker_command} ${quote(prompt)}`;
}

interface SkcTmuxBinary {
	command: string;
	isPsmux: boolean;
}

interface SkcTmuxLeaderContext {
	sessionName: string;
	windowIndex: string;
	leaderPaneId: string;
	target: string;
}

export interface SkcOctoLaunchRuntime {
	maxWorkers: number;
	resolveWorkerCliPlan(workerCount: number, env: NodeJS.ProcessEnv): SkcOctoWorkerCli[];
	resolveStateRoot(cwd: string, env: NodeJS.ProcessEnv): string;
	sanitizeName(value: string): string;
	makeOctoName(task: string, env: NodeJS.ProcessEnv): string;
	octoDir(stateRoot: string, octoName: string): string;
	resolveDefaultWorktreeMode(mode?: SkcOctoWorktreeMode): SkcOctoWorktreeMode;
	resolveTmuxBinary(input: { env: NodeJS.ProcessEnv; platform: NodeJS.Platform }): SkcTmuxBinary;
	readTmuxLeaderContext(tmuxCommand: string, env: NodeJS.ProcessEnv): SkcTmuxLeaderContext;
	buildWorkers(workerCount: number, agentType: string, stateRoot: string): SkcOctoWorker[];
	buildInitialTasks(task: string, workers: SkcOctoWorker[]): SkcOctoTask[];
	ensureWorkerWorktree(
		cwd: string,
		dir: string,
		octoName: string,
		worker: SkcOctoWorker,
		mode: SkcOctoWorktreeMode,
		platform: NodeJS.Platform,
		isPsmux: boolean,
	): Promise<SkcOctoWorker>;
	rollbackCreatedWorktrees(workers: SkcOctoWorker[]): Promise<void>;
	resolveWorkerCommand(cwd: string, env: NodeJS.ProcessEnv): string;
	mailboxDirPath(dir: string, worker: string): string;
	mailboxPath(dir: string, worker: string): string;
	workerDir(dir: string, worker: string): string;
	workerLifecyclePath(dir: string, worker: string): string;
	writeJson(filePath: string, value: unknown): Promise<void>;
	now(): string;
	writePhase(dir: string, phase: "starting" | "running" | "failed"): Promise<void>;
	writeTask(dir: string, task: SkcOctoTask): Promise<void>;
	appendEvent(dir: string, event: { type: string; message: string; data?: Record<string, unknown> }): Promise<unknown>;
	appendTelemetry(
		dir: string,
		event: { type: string; message: string; data?: Record<string, unknown> },
	): Promise<unknown>;
	startTmuxSession(
		config: SkcOctoConfig,
		dir: string,
		dryRun: boolean,
		env: NodeJS.ProcessEnv,
	): Promise<SkcOctoWorker[]>;
	killWorkerPanes(config: SkcOctoConfig): void;
	writeWorkerLifecycleForConfig(
		dir: string,
		config: SkcOctoConfig,
		state: "starting",
		updates: (worker: SkcOctoWorker) => Partial<SkcOctoWorkerLifecycle>,
	): Promise<unknown>;
	readSnapshot(octoName: string, cwd: string, env: NodeJS.ProcessEnv): Promise<SkcOctoSnapshot>;
}

async function initializeStateDirs(
	runtime: SkcOctoLaunchRuntime,
	dir: string,
	workers: SkcOctoWorker[],
	platform: NodeJS.Platform,
): Promise<void> {
	await fs.mkdir(path.join(dir, "mailbox"), { recursive: true });
	for (const worker of workers) {
		await fs.mkdir(runtime.mailboxDirPath(dir, worker.id), { recursive: true });
		await runtime.writeJson(runtime.mailboxPath(dir, worker.id), { messages: [] });
		await runtime.writeJson(path.join(runtime.workerDir(dir, worker.id), "status.json"), {
			state: "idle",
			updated_at: runtime.now(),
		});
		await runtime.writeJson(runtime.workerLifecyclePath(dir, worker.id), {
			worker: worker.id,
			lifecycle_state: "starting",
			worker_status_state: "idle",
			updated_at: runtime.now(),
		} satisfies SkcOctoWorkerLifecycle);
		await runtime.writeJson(path.join(runtime.workerDir(dir, worker.id), "heartbeat.json"), {
			pid: 0,
			last_turn_at: runtime.now(),
			turn_count: 0,
			alive: true,
		});
		await runtime.writeJson(
			workerMemoryGuardLedgerPath(dir, worker.id),
			createInitialSkcOctoWorkerMemoryGuardLedger({
				workerId: worker.id,
				platform,
				now: runtime.now(),
			}),
		);
	}
	await fs.mkdir(runtime.mailboxDirPath(dir, "leader-fixed"), { recursive: true });
	await runtime.writeJson(runtime.mailboxPath(dir, "leader-fixed"), { messages: [] });
}

/** Creates persistent octo state, worktrees, and tmux worker panes. */
export async function startSkcOctoLaunch(
	runtime: SkcOctoLaunchRuntime,
	options: SkcOctoStartOptions,
): Promise<SkcOctoSnapshot> {
	const cwd = options.cwd ?? process.cwd();
	const env = options.env ?? process.env;
	const skcSessionId = resolveSessionIdFromSources({ envSessionId: env.SKC_SESSION_ID })?.skcSessionId;
	if (!Number.isInteger(options.workerCount) || options.workerCount < 1 || options.workerCount > runtime.maxWorkers)
		throw new Error(`invalid_octo_worker_count:${options.workerCount}:expected_1_${runtime.maxWorkers}`);
	const workerCliPlan = runtime.resolveWorkerCliPlan(options.workerCount, env);
	const stateRoot = runtime.resolveStateRoot(cwd, env);
	const octoName = runtime.sanitizeName(options.octoName ?? runtime.makeOctoName(options.task, env));
	const displayName = runtime.sanitizeName(options.octoName ?? options.task).slice(0, 30) || octoName;
	const dir = runtime.octoDir(stateRoot, octoName);
	const createdAt = runtime.now();
	const worktreeMode = runtime.resolveDefaultWorktreeMode(options.worktreeMode);
	const platform = options.platform ?? process.platform;
	const tmuxBinary = runtime.resolveTmuxBinary({ env, platform });
	const tmuxCommand = tmuxBinary.command;
	const tmuxContext = options.dryRun
		? { sessionName: "dry-run", windowIndex: "0", leaderPaneId: "%dry-run-leader", target: "dry-run:0" }
		: runtime.readTmuxLeaderContext(tmuxCommand, env);
	const initialWorkers = runtime.buildWorkers(options.workerCount, options.agentType, stateRoot);
	const initialTasks = runtime.buildInitialTasks(options.task, initialWorkers);
	const workers: SkcOctoWorker[] = [];
	try {
		for (const worker of initialWorkers)
			workers.push(
				options.dryRun
					? worker
					: await runtime.ensureWorkerWorktree(
							cwd,
							dir,
							octoName,
							worker,
							worktreeMode,
							platform,
							tmuxBinary.isPsmux,
						),
			);
	} catch (error) {
		await runtime.rollbackCreatedWorktrees(workers);
		throw error;
	}
	const tasksByOwner = new Map<string, string[]>();
	for (const task of initialTasks) {
		const owner = task.owner?.trim();
		if (!owner) continue;
		const assigned = tasksByOwner.get(owner) ?? [];
		assigned.push(task.id);
		tasksByOwner.set(owner, assigned);
	}
	const workersWithAssignments = workers.map(worker => ({
		...worker,
		assigned_tasks: tasksByOwner.get(worker.id) ?? worker.assigned_tasks,
	}));
	const config: SkcOctoConfig = {
		octo_name: octoName,
		display_name: displayName,
		requested_name: options.octoName ?? displayName,
		task: options.task,
		agent_type: options.agentType,
		worker_count: options.workerCount,
		max_workers: runtime.maxWorkers,
		state_root: stateRoot,
		worker_command: runtime.resolveWorkerCommand(cwd, env),
		...(skcSessionId ? { skc_session_id: skcSessionId } : {}),
		worker_cli_plan: workerCliPlan,
		tmux_command: tmuxCommand,
		tmux_session: tmuxContext.sessionName,
		tmux_session_name: tmuxContext.sessionName,
		tmux_target: tmuxContext.target,
		workspace_mode: worktreeMode.enabled ? "worktree" : "direct",
		dry_run: options.dryRun ?? false,
		leader: {
			session_id: env.SKC_SESSION_ID ?? env.CODEX_SESSION_ID ?? "",
			pane_id: tmuxContext.leaderPaneId,
			cwd,
		},
		leader_cwd: cwd,
		octo_state_root: stateRoot,
		workers: workersWithAssignments,
		created_at: createdAt,
		updated_at: createdAt,
	};
	await initializeStateDirs(runtime, dir, config.workers, platform);
	await runtime.writeJson(path.join(dir, "config.json"), config);
	await runtime.writeJson(path.join(dir, "manifest.v2.json"), {
		version: 2,
		octo_name: config.octo_name,
		display_name: config.display_name,
		requested_name: config.requested_name,
		tmux_session: config.tmux_session,
		tmux_session_name: config.tmux_session_name,
		tmux_target: config.tmux_target,
		worker_command: config.worker_command,
		worker_cli_plan: config.worker_cli_plan,
		tmux_command: config.tmux_command,
		leader: config.leader,
		workers: config.workers,
		workspace_mode: config.workspace_mode,
		dry_run: config.dry_run,
		created_at: createdAt,
		updated_at: createdAt,
	});
	await runtime.writePhase(dir, "starting");
	for (const task of initialTasks) await runtime.writeTask(dir, task);
	await runtime.appendEvent(dir, {
		type: "octo_started",
		message: options.dryRun
			? "Created native skc octo dry-run state without starting tmux workers"
			: "Started native skc octo runtime",
		data: {
			worker_count: options.workerCount,
			agent_type: options.agentType,
			workspace_mode: config.workspace_mode,
			dry_run: config.dry_run,
		},
	});
	await runtime.appendTelemetry(dir, {
		type: "octo_runtime",
		message: options.dryRun ? "Native skc octo dry-run state initialized" : "Native skc octo runtime initialized",
		data: {
			state_root: stateRoot,
			worker_command: config.worker_command,
			worker_cli_plan: workerCliPlan,
			workspace_mode: config.workspace_mode,
			dry_run: config.dry_run,
		},
	});
	let tmuxWorkers: SkcOctoWorker[];
	try {
		tmuxWorkers = await runtime.startTmuxSession(config, dir, options.dryRun ?? false, env);
	} catch (error) {
		await runtime.writePhase(dir, "failed");
		await runtime.appendEvent(dir, {
			type: "octo_start_failed",
			message: error instanceof Error ? error.message : String(error),
		});
		runtime.killWorkerPanes(config);
		await runtime.rollbackCreatedWorktrees(config.workers);
		throw error;
	}
	const runningConfig = {
		...config,
		workers: tmuxWorkers.map(worker => ({ ...worker, status: "idle" as const, last_heartbeat: runtime.now() })),
		updated_at: runtime.now(),
	};
	await runtime.writeJson(path.join(dir, "config.json"), runningConfig);
	await runtime.writeWorkerLifecycleForConfig(dir, runningConfig, "starting", worker => ({
		pane_id: worker.pane_id,
		started_at: runningConfig.created_at,
	}));
	await runtime.writePhase(dir, "running");
	return runtime.readSnapshot(octoName, cwd, env);
}
