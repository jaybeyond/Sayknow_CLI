import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { renameSync, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@sayknow-cli/agent-core";
import { estimateTextTokensHeuristic } from "@sayknow-cli/agent-core/compaction";
import {
	ANTHROPIC_THINKING,
	completeSimple,
	Effort,
	type Model,
	resolveDefaultRequestMaxTokens,
	type Usage,
} from "@sayknow-cli/ai";
import { clampThinkingLevelForModel } from "@sayknow-cli/ai/model-thinking";
import {
	getAgentDbPath,
	getMemoriesDir,
	isEnoent,
	logger,
	parseJsonlLenient,
	prompt,
	untilAborted,
} from "@sayknow-cli/utils";
import type { ModelRegistry } from "../config/model-registry";
import { resolveModelRoleValue } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import consolidationTemplate from "../prompts/memories/consolidation.md" with { type: "text" };
import readPathTemplate from "../prompts/memories/read-path.md" with { type: "text" };
import stageOneInputTemplate from "../prompts/memories/stage_one_input.md" with { type: "text" };
import stageOneSystemTemplate from "../prompts/memories/stage_one_system.md" with { type: "text" };
import unavailableTemplate from "../prompts/memories/unavailable.md" with { type: "text" };
import { loadSecretObfuscator, type SecretObfuscator } from "../secrets";
import type { AgentSession } from "../session/agent-session";
import {
	claimStage1Jobs,
	clearMemoryData as clearMemoryDataInDb,
	closeMemoryDb,
	enqueueGlobalWatermark,
	forgetThreadByRollout,
	heartbeatGlobalJob,
	listStage1OutputsForGlobal,
	type MemoryThread,
	markGlobalPhase2Failed,
	markGlobalPhase2FailedUnowned,
	markGlobalPhase2Succeeded,
	markStage1Failed,
	markStage1SucceededNoOutput,
	markStage1SucceededWithOutput,
	openMemoryDb,
	type Stage1Claim,
	type Stage1OutputRow,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "./storage";

interface MemoryRuntimeConfig {
	enabled: boolean;
	maxRolloutsPerStartup: number;
	maxRolloutAgeDays: number;
	minRolloutIdleHours: number;
	threadScanLimit: number;
	maxRawMemoriesForGlobal: number;
	stage1Concurrency: number;
	stage1LeaseSeconds: number;
	stage1RetryDelaySeconds: number;
	phase2LeaseSeconds: number;
	phase2RetryDelaySeconds: number;
	phase2HeartbeatSeconds: number;
	rolloutPayloadPercent: number;
	phase1InputTokenLimit: number;
	fallbackTokenLimit: number;
	summaryInjectionTokenLimit: number;
}

const DEFAULTS: MemoryRuntimeConfig = {
	enabled: false,
	maxRolloutsPerStartup: 64,
	maxRolloutAgeDays: 30,
	minRolloutIdleHours: 12,
	threadScanLimit: 300,
	maxRawMemoriesForGlobal: 200,
	stage1Concurrency: 8,
	stage1LeaseSeconds: 120,
	stage1RetryDelaySeconds: 120,
	phase2LeaseSeconds: 180,
	phase2RetryDelaySeconds: 180,
	phase2HeartbeatSeconds: 30,
	rolloutPayloadPercent: 0.7,
	phase1InputTokenLimit: 4_000,
	fallbackTokenLimit: 16_000,
	summaryInjectionTokenLimit: 5_000,
};

const PHASE2_RAW_MEMORIES_TOKEN_LIMIT = 20_000;
const PHASE2_ROLLOUT_SUMMARIES_TOKEN_LIMIT = 12_000;
// Ceiling for the phase 2 response. Phase 2 rewrites MEMORY.md, the summary and every
// skill in one JSON response, and on adaptive-thinking / reasoning-effort models the
// reasoning shares this budget. Twice the (approximate) input caps is a generous
// practical ceiling, not a guarantee that every response fits; a response that still
// overruns it is reported as truncation.
const PHASE2_MAX_OUTPUT_TOKENS = 2 * (PHASE2_RAW_MEMORIES_TOKEN_LIMIT + PHASE2_ROLLOUT_SUMMARIES_TOKEN_LIMIT);
// On a small context window phase 2 shrinks its inputs rather than let the response
// budget drop below the previous fixed budget.
const PHASE2_MIN_OUTPUT_TOKENS = 8_192;
// Request framing plus estimator error when fitting input + output into the context window.
const PHASE2_CONTEXT_SAFETY_TOKENS = 2_048;

interface Stage1Stats {
	claimed: number;
	succeeded: number;
	succeededNoOutput: number;
	failed: number;
	produced: number;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

interface Stage1OutputSchema {
	raw_memory: string;
	rollout_summary: string;
	rollout_slug: string | null;
}

interface ConsolidationSkillFileSchema {
	path: string;
	content: string;
}

interface ConsolidationSkillSchema {
	name: string;
	content?: string;
	scripts?: ConsolidationSkillFileSchema[];
	templates?: ConsolidationSkillFileSchema[];
	examples?: ConsolidationSkillFileSchema[];
}
interface ConsolidationOutputSchema {
	memory_md: string;
	memory_summary: string;
	skills: ConsolidationSkillSchema[];
}

/**
 * Start the background memory startup pipeline.
 *
 * Skips for ephemeral sessions, subagent sessions, disabled settings, or DB failures.
 */
export function startMemoryStartupTask(options: {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	taskDepth: number;
}): void {
	const { session, settings, modelRegistry, agentDir, taskDepth } = options;
	const cfg = loadMemoryConfig(settings);
	if (!cfg.enabled) return;
	if (taskDepth > 0) return;
	if (!session.sessionManager.getSessionFile()) return;

	const dbPath = getAgentDbPath(agentDir);
	try {
		const db = openMemoryDb(dbPath);
		closeMemoryDb(db);
	} catch (error) {
		logger.debug("Memory startup skipped: state DB unavailable", { error: String(error) });
		return;
	}

	void runMemoryStartup({ session, modelRegistry, agentDir, config: cfg }).catch(error => {
		logger.warn("Memory startup failed", { error: String(error) });
	});
}

/**
 * Build memory usage instructions for prompt injection.
 */
export async function buildMemoryToolDeveloperInstructions(
	agentDir: string,
	settings: Settings,
	session?: AgentSession,
	namespaceKey?: string,
	cwd = session?.sessionManager?.getCwd() ?? settings.getCwd(),
): Promise<string | undefined> {
	const cfg = loadMemoryConfig(settings);
	if (namespaceKey === undefined && !cfg.enabled) return undefined;
	const root = namespaceKey === undefined ? undefined : getMemoryNamespaceDir(agentDir, namespaceKey);
	if (root && (await isMemoryNamespaceCleared(root))) return undefined;
	const summaryPath = path.join(getMemoryRoot(agentDir, cwd, namespaceKey), "memory_summary.md");

	let text: string;
	try {
		text = await Bun.file(summaryPath).text();
	} catch {
		return unavailableTemplate;
	}
	if (root && (await isMemoryNamespaceCleared(root))) return undefined;

	const summary = text.trim();
	if (!summary) return unavailableTemplate;
	const truncated = truncateByApproxTokens(summary, cfg.summaryInjectionTokenLimit);
	if (!truncated.trim()) return unavailableTemplate;

	return prompt.render(readPathTemplate, {
		memory_summary: truncated,
	});
}

/**
 * Clear all persisted memory state and generated artifacts.
 */
export async function clearMemoryData(agentDir: string, cwd: string): Promise<void> {
	const db = openMemoryDb(getAgentDbPath(agentDir));
	try {
		clearMemoryDataInDb(db);
	} finally {
		closeMemoryDb(db);
	}
	await fs.rm(getMemoryRoot(agentDir, cwd), { recursive: true, force: true });
}

// ponytail: one embedding process owns a namespace; coordinate across processes before sharing a data directory.
const activeNamespaces = new Set<string>();
const clearingNamespaces = new Set<string>();
const namespaceWriters = new Map<string, { abort: AbortController; done: Promise<void> }>();

async function isMemoryNamespaceCleared(root: string): Promise<boolean> {
	if (clearingNamespaces.has(path.resolve(root))) return true;
	try {
		await fs.lstat(`${root}.cleared`);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

async function syncDirectory(dir: string): Promise<void> {
	const handle = await fs.open(dir, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** Permanently fence a namespace, drain its in-process writer, then delete its data. */
export async function clearMemoryNamespace(agentDir: string, namespaceKey: string): Promise<void> {
	const root = path.resolve(getMemoryNamespaceDir(agentDir, namespaceKey));
	if (activeNamespaces.has(root)) throw new Error("Memory namespace is busy");
	activeNamespaces.add(root);
	clearingNamespaces.add(root);
	const writer = namespaceWriters.get(root);
	writer?.abort.abort();
	try {
		const parent = path.dirname(root);
		await fs.mkdir(parent, { recursive: true, mode: 0o700 });
		// A separate marker survives removal of the per-key database and every workspace under it.
		await fs.mkdir(`${root}.cleared`, { recursive: true, mode: 0o700 });
		await syncDirectory(parent);
		await writer?.done;
		await fs.rm(root, { recursive: true, force: true });
		await syncDirectory(parent);
	} finally {
		clearingNamespaces.delete(root);
		activeNamespaces.delete(root);
	}
}

/** Remove indexed memory for a rollout before unlinking it. The host must fence re-admission until unlink completes. */
export async function forgetMemoryThread(agentDir: string, namespaceKey: string, rolloutPath: string): Promise<void> {
	const root = path.resolve(getMemoryNamespaceDir(agentDir, namespaceKey));
	if (!path.isAbsolute(rolloutPath)) throw new Error("Memory rollout path must be absolute");
	if (activeNamespaces.has(root) || namespaceWriters.has(root)) throw new Error("Memory namespace is busy");
	activeNamespaces.add(root);
	try {
		if (await isMemoryNamespaceCleared(root)) return;
		const dbPath = path.join(root, "memory.db");
		let canonical: string;
		try {
			canonical = await fs.realpath(rolloutPath);
			await fs.stat(dbPath);
		} catch (error) {
			if (isEnoent(error)) return;
			throw error;
		}
		const db = openMemoryDb(dbPath);
		try {
			forgetThreadByRollout(db, canonical);
		} finally {
			closeMemoryDb(db);
		}
	} finally {
		activeNamespaces.delete(root);
	}
}

/**
 * Force-enqueue global consolidation maintenance work.
 */
export function enqueueMemoryConsolidation(agentDir: string, cwd: string, sourceUpdatedAt = unixNow()): void {
	const db = openMemoryDb(getAgentDbPath(agentDir));
	try {
		enqueueGlobalWatermark(db, sourceUpdatedAt, cwd, { forceDirtyWhenNotAdvanced: true });
	} finally {
		closeMemoryDb(db);
	}
}

interface ScopedMemoryRun {
	/** The same trusted agent directory supplied to createAgentSession. */
	readonly agentDir: string;
	readonly namespaceKey: string;
	readonly cwd: string;
	readonly signal: AbortSignal;
	readonly model: Model;
	readonly apiKey: string;
	/** One call is reserved for phase two; zero skips consolidation entirely. */
	readonly maxCalls: number;
	readonly maxRollouts: number;
	/** True only while the embedding host still owns the admitted turn and scope. */
	readonly isCurrent: () => boolean;
	/** Called with the canonical rollout path before reading any transcript data. */
	readonly ownsRollout: (realPath: string) => boolean;
}

export interface ScopedMemoryUsage {
	readonly phase: 1 | 2;
	readonly usage: Usage;
}

type ScopedMemoryContext = ScopedMemoryRun & { usage: ScopedMemoryUsage[] };

function memoryRunEnded(scope: ScopedMemoryRun | undefined): boolean {
	if (!scope) return false;
	try {
		return scope.signal.aborted || scope.isCurrent() !== true;
	} catch {
		return true;
	}
}

type MemoryRunOptions = {
	session: AgentSession;
	modelRegistry: ModelRegistry;
	agentDir: string;
	config: MemoryRuntimeConfig;
	scoped?: ScopedMemoryContext;
};

/** Explicit host-turn maintenance; returns usage from provider responses received during this invocation. */
export async function consolidateMemoryNamespace(
	session: AgentSession,
	scope: ScopedMemoryRun,
): Promise<readonly ScopedMemoryUsage[]> {
	const config = loadMemoryConfig(session.settings);
	if (!session.sessionManager.getSessionFile() || memoryRunEnded(scope)) return [];
	if (session.settings.get("memory.backend") !== "off" || config.enabled) {
		throw new Error("Scoped memory requires the ambient memory backend to be disabled");
	}
	if (scope.cwd !== session.sessionManager.getCwd() || !scope.apiKey) {
		throw new Error("Memory consolidation requires the current workspace and bound model credentials");
	}
	if (![scope.maxCalls, scope.maxRollouts].every(value => Number.isSafeInteger(value) && value >= 0)) {
		throw new Error("Invalid scoped memory budget");
	}
	if (scope.maxCalls === 0) return [];
	const root = path.resolve(getMemoryNamespaceDir(scope.agentDir, scope.namespaceKey));
	if (activeNamespaces.has(root) || namespaceWriters.has(root)) return [];
	const abort = new AbortController();
	const { promise: done, resolve: settled } = Promise.withResolvers<void>();
	const scoped: ScopedMemoryContext = { ...scope, signal: AbortSignal.any([scope.signal, abort.signal]), usage: [] };
	const options = {
		session,
		modelRegistry: session.modelRegistry,
		agentDir: scope.agentDir,
		config: {
			...config,
			maxRolloutsPerStartup: Math.min(config.maxRolloutsPerStartup, scope.maxRollouts, scope.maxCalls - 1),
		},
		scoped,
	};
	namespaceWriters.set(root, { abort, done });
	try {
		if ((await isMemoryNamespaceCleared(root)) || memoryRunEnded(scoped)) return [];
		if (options.config.maxRolloutsPerStartup > 0) await runPhase1(options);
		if (!memoryRunEnded(scoped)) await runPhase2(options);
	} catch (error) {
		if (!memoryRunEnded(scoped)) throw error;
	} finally {
		namespaceWriters.delete(root);
		settled();
	}
	return scoped.usage;
}

async function isOwnedRollout(scope: ScopedMemoryRun, file: string): Promise<boolean> {
	try {
		const canonical = await fs.realpath(file);
		return !memoryRunEnded(scope) && canonical === file && scope.ownsRollout(canonical) === true;
	} catch {
		return false;
	}
}
async function runMemoryStartup(options: Omit<MemoryRunOptions, "scoped">): Promise<void> {
	await runPhase1(options);
	await runPhase2(options);
	await options.session.refreshBaseSystemPrompt?.();
}

async function runPhase1(options: MemoryRunOptions): Promise<void> {
	const { session, modelRegistry, agentDir, config, scoped } = options;
	const db = scoped
		? await openMemoryNamespaceDb(agentDir, scoped.namespaceKey)
		: openMemoryDb(getAgentDbPath(agentDir));
	const nowSec = unixNow();
	const workerId = `memory-${process.pid}`;
	const cwd = scoped?.cwd ?? session.sessionManager.getCwd();
	const memoryRoot = getMemoryRoot(agentDir, cwd, scoped?.namespaceKey);
	const currentThreadId = session.sessionManager.getSessionId();

	try {
		const threads = await collectThreads(session, currentThreadId, scoped);
		if (memoryRunEnded(scoped)) return;
		upsertThreads(db, threads);

		const phase1Model =
			scoped?.model ?? (await resolveMemoryModel({ modelRegistry, session, fallbackRole: "default" }));
		if (!phase1Model) {
			logger.debug("Phase1 skipped: no model available");
			return;
		}
		const phase1ApiKey = scoped ? scoped.apiKey : await modelRegistry.getApiKey(phase1Model, session.sessionId);
		if (!phase1ApiKey) {
			logger.debug("Phase1 skipped: no API key for phase1 model", {
				provider: phase1Model.provider,
				model: phase1Model.id,
			});
			return;
		}

		const claims = claimStage1Jobs(db, {
			nowSec,
			cwd,
			threadScanLimit: config.threadScanLimit,
			maxRolloutsPerStartup: config.maxRolloutsPerStartup,
			maxRolloutAgeDays: config.maxRolloutAgeDays,
			minRolloutIdleHours: config.minRolloutIdleHours,
			leaseSeconds: config.stage1LeaseSeconds,
			runningConcurrencyCap: config.stage1Concurrency,
			workerId,
			excludeThreadIds: currentThreadId ? [currentThreadId] : [],
		});
		if (claims.length === 0) return;

		const stats: Stage1Stats = {
			claimed: claims.length,
			succeeded: 0,
			succeededNoOutput: 0,
			failed: 0,
			produced: 0,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		const obfuscator = await loadSecretObfuscator(session.settings, cwd);
		await runWithConcurrency(claims, config.stage1Concurrency, async claim => {
			const result = await runStage1Job({
				claim,
				model: phase1Model,
				apiKey: phase1ApiKey,
				modelMaxTokens: computeModelTokenBudget(phase1Model, config),
				config,
				metadata: session.agent?.metadataForProvider(phase1Model.provider),
				scoped,
				obfuscator,
			});
			// A late provider response must not record an output or a failure for a cancelled turn.
			if (memoryRunEnded(scoped)) return;

			if (result.kind === "failed") {
				logger.error("Memory phase1 stage1 job failed", {
					threadId: claim.threadId,
					rolloutPath: claim.rolloutPath,
					reason: result.reason,
				});
				markStage1Failed(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					retryDelaySeconds: config.stage1RetryDelaySeconds,
					reason: result.reason,
					nowSec: unixNow(),
				});
				stats.failed += 1;
				return;
			}

			if (result.kind === "no_output") {
				markStage1SucceededNoOutput(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					sourceUpdatedAt: claim.sourceUpdatedAt,
					nowSec: unixNow(),
					cwd: claim.cwd,
				});
				stats.succeededNoOutput += 1;
				return;
			}

			markStage1SucceededWithOutput(db, {
				threadId: claim.threadId,
				ownershipToken: claim.ownershipToken,
				sourceUpdatedAt: claim.sourceUpdatedAt,
				rawMemory: result.output.rawMemory,
				rolloutSummary: result.output.rolloutSummary,
				rolloutSlug: result.output.rolloutSlug,
				nowSec: unixNow(),
				cwd: claim.cwd,
			});
			stats.succeeded += 1;
			stats.produced += 1;
			if (result.usage) {
				stats.usage.input += result.usage.input;
				stats.usage.output += result.usage.output;
				stats.usage.cacheRead += result.usage.cacheRead;
				stats.usage.cacheWrite += result.usage.cacheWrite;
				stats.usage.total += result.usage.totalTokens || 0;
			}
		});

		logger.debug("Memory phase1 completed", {
			memoryRoot,
			claimed: stats.claimed,
			succeeded: stats.succeeded,
			succeededNoOutput: stats.succeededNoOutput,
			failed: stats.failed,
			produced: stats.produced,
			usage: stats.usage,
		});
	} finally {
		closeMemoryDb(db);
	}
}

async function runPhase2(options: MemoryRunOptions): Promise<void> {
	const { session, modelRegistry, agentDir, config, scoped } = options;
	const cwd = scoped?.cwd ?? session.sessionManager.getCwd();
	const db = scoped
		? await openMemoryNamespaceDb(agentDir, scoped.namespaceKey)
		: openMemoryDb(getAgentDbPath(agentDir));
	const nowSec = unixNow();
	const workerId = `memory-${process.pid}`;
	const memoryRoot = getMemoryRoot(agentDir, cwd, scoped?.namespaceKey);

	try {
		if (memoryRunEnded(scoped)) return;
		const claimResult = tryClaimGlobalPhase2Job(db, {
			workerId,
			leaseSeconds: config.phase2LeaseSeconds,
			nowSec,
			cwd,
		});
		if (claimResult.kind !== "claimed") return;

		const claim = claimResult.claim;
		const outputs = listStage1OutputsForGlobal(db, config.maxRawMemoriesForGlobal, cwd);
		const newWatermark = computeCompletionWatermark(claim.inputWatermark, outputs);

		const complete = () =>
			markGlobalPhase2Succeeded(db, {
				ownershipToken: claim.ownershipToken,
				newWatermark,
				nowSec: unixNow(),
				cwd,
			});
		if (!scoped) await syncPhase2Artifacts(memoryRoot, outputs);
		if (memoryRunEnded(scoped)) return;
		if (outputs.length === 0) {
			if (scoped) {
				await publishScopedPhase2(db, memoryRoot, outputs, undefined, scoped, complete);
				return;
			}
			await cleanupConsolidatedArtifacts(memoryRoot);
			if (!complete()) {
				logger.warn("Phase2 empty-input completion lost ownership", { memoryRoot });
			}
			return;
		}

		const phase2Model =
			scoped?.model ?? (await resolveMemoryModel({ modelRegistry, session, fallbackRole: "default" }));
		if (!phase2Model) {
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: "No model available for phase2",
				memoryRoot,
				cwd,
			});
			return;
		}
		const phase2ApiKey = scoped ? scoped.apiKey : await modelRegistry.getApiKey(phase2Model, session.sessionId);
		if (!phase2ApiKey) {
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: "No API key available for phase2",
				memoryRoot,
				cwd,
			});
			return;
		}

		let heartbeatLostOwnership = false;
		// Scoped runs already have the namespace lock and are bounded by the host turn.
		const heartbeat = scoped
			? undefined
			: setInterval(() => {
					const ok = heartbeatGlobalJob(db, {
						ownershipToken: claim.ownershipToken,
						leaseSeconds: config.phase2LeaseSeconds,
						nowSec: unixNow(),
						cwd,
					});
					if (!ok) {
						heartbeatLostOwnership = true;
						if (heartbeat) clearInterval(heartbeat);
					}
				}, config.phase2HeartbeatSeconds * 1000);

		try {
			const obfuscator = await loadSecretObfuscator(session.settings, cwd);
			const consolidated = await runConsolidationModel({
				memoryRoot,
				model: phase2Model,
				apiKey: phase2ApiKey,
				metadata: session.agent?.metadataForProvider(phase2Model.provider),
				inputRows: scoped ? outputs : undefined,
				scoped,
				obfuscator,
			});
			if (memoryRunEnded(scoped)) return;
			if (scoped) {
				await publishScopedPhase2(db, memoryRoot, outputs, consolidated, scoped, complete);
				return;
			}
			await applyConsolidation(memoryRoot, consolidated);
			if (heartbeatLostOwnership) {
				throw new Error("Phase2 lease ownership lost before completion");
			}
			const marked = complete();
			if (!marked) {
				throw new Error("Phase2 could not mark success: ownership lost");
			}
		} catch (error) {
			if (memoryRunEnded(scoped)) return;
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: String(error),
				memoryRoot,
				cwd,
				error,
			});
		} finally {
			if (heartbeat) clearInterval(heartbeat);
		}
	} finally {
		closeMemoryDb(db);
	}
}

/** Stage a complete workspace snapshot, then replace the live link at a single turn boundary. */
async function publishScopedPhase2(
	db: Database,
	memoryRoot: string,
	outputs: Stage1OutputRow[],
	consolidated: Awaited<ReturnType<typeof runConsolidationModel>> | undefined,
	scoped: ScopedMemoryRun,
	complete: () => boolean,
): Promise<void> {
	if (memoryRunEnded(scoped)) return;
	const parent = path.dirname(memoryRoot);
	await fs.mkdir(parent, { recursive: true, mode: 0o700 });
	const name = `generation-${randomUUID()}`;
	const staged = path.join(parent, name);
	const link = `${staged}.link`;
	let published = false;
	try {
		await fs.mkdir(staged, { mode: 0o700 });
		await syncPhase2Artifacts(staged, outputs, scoped);
		if (consolidated) await applyConsolidation(staged, consolidated, scoped);
		if (memoryRunEnded(scoped)) return;
		await fs.symlink(name, link, "dir");
		if (memoryRunEnded(scoped)) return;
		// No await between the final ownership check, lease update and live link replacement.
		// ponytail: a process exit between rename and SQLite commit can replay the completed snapshot;
		// use one storage engine if the filesystem and DB must also commit atomically across a crash.
		db.transaction(() => {
			if (!complete()) throw new Error("Phase2 could not mark success: ownership lost");
			renameSync(link, memoryRoot);
			published = true;
		})();
		try {
			for (const entry of await fs.readdir(parent)) {
				if (entry === name || !/^generation-[a-f0-9-]{36}(\.link)?$/.test(entry)) continue;
				await fs.rm(path.join(parent, entry), { recursive: true, force: true });
			}
		} catch (error) {
			logger.warn("Failed to remove retired memory generations", { error: String(error) });
		}
	} finally {
		if (!published) {
			await fs.rm(link, { force: true });
			await fs.rm(staged, { recursive: true, force: true });
		}
	}
}

function markPhase2FailureWithFallback(
	db: Database,
	params: {
		claim: { ownershipToken: string; inputWatermark: number };
		retryDelaySeconds: number;
		reason: string;
		memoryRoot: string;
		cwd: string;
		error?: unknown;
	},
): void {
	const { claim, retryDelaySeconds, reason, memoryRoot, cwd, error } = params;
	const nowSec = unixNow();
	const strictFailed = markGlobalPhase2Failed(db, {
		ownershipToken: claim.ownershipToken,
		retryDelaySeconds,
		reason,
		nowSec,
		cwd,
	});
	if (strictFailed) return;

	const unownedFailed = markGlobalPhase2FailedUnowned(db, {
		retryDelaySeconds,
		reason,
		nowSec,
		cwd,
	});
	if (!unownedFailed) {
		logger.warn("Phase2 could not mark failure (ownership lost and unowned fallback skipped)", {
			error: error ? String(error) : undefined,
			memoryRoot,
			reason,
			inputWatermark: claim.inputWatermark,
		});
	}
}

async function collectThreads(
	session: AgentSession,
	currentThreadId?: string,
	scoped?: ScopedMemoryRun,
): Promise<MemoryThread[]> {
	const sessionDir = scoped
		? await fs.realpath(session.sessionManager.getSessionDir())
		: session.sessionManager.getSessionDir();
	const files = await fs.readdir(sessionDir);
	const threads: MemoryThread[] = [];
	for (const name of files) {
		if (!name.endsWith(".jsonl")) continue;
		const fullPath = path.join(sessionDir, name);
		if (scoped && !(await isOwnedRollout(scoped, fullPath))) continue;
		let stat: Stats;
		try {
			stat = await fs.stat(fullPath);
		} catch {
			continue;
		}
		if (scoped && !stat.isFile()) continue;
		let cwd = "";
		let id = name.slice(0, -6);
		try {
			const fileText = await Bun.file(fullPath).text();
			const firstLine = fileText.split("\n", 1)[0] ?? "";
			const parsed = parseJsonlLenient(firstLine);
			const header = Array.isArray(parsed) && parsed.length > 0 ? (parsed[0] as Record<string, unknown>) : undefined;
			if (header && header.type === "session") {
				if (typeof header.cwd === "string") cwd = header.cwd;
				if (typeof header.id === "string") id = header.id;
			}
		} catch {
			// ignore malformed session files
		}

		if (currentThreadId && id === currentThreadId) continue;
		if (scoped && cwd !== scoped.cwd) continue;
		threads.push({
			id,
			updatedAt: Math.floor(stat.mtimeMs / 1000),
			rolloutPath: fullPath,
			cwd,
			sourceKind: "cli",
		});
	}
	return threads;
}

function shouldPersistResponseItemForMemories(message: AgentMessage): boolean {
	const role = (message as { role: string }).role;
	if (role === "system" || role === "developer" || role === "user" || role === "assistant") {
		return true;
	}
	if (role !== "toolResult") return false;
	const toolName = (message as { toolName?: string }).toolName;
	if (toolName === "bash" || toolName === "eval" || toolName === "read" || toolName === "search") {
		const text = extractMessageText(message);
		return text.length > 0 && text.length <= 32_000;
	}
	return false;
}

function extractPersistableMessages(payload: string): AgentMessage[] {
	const rows = parseJsonlLenient(payload);
	if (!Array.isArray(rows)) return [];
	const messages: AgentMessage[] = [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const entry = row as Record<string, unknown>;
		if (entry.type !== "message") continue;
		const maybeMessage = entry.message;
		if (!maybeMessage || typeof maybeMessage !== "object") continue;
		const message = maybeMessage as AgentMessage;
		if (shouldPersistResponseItemForMemories(message)) {
			messages.push(message);
		}
	}
	return messages;
}

async function runStage1Job(options: {
	claim: Stage1Claim;
	model: Model;
	apiKey: string;
	modelMaxTokens: number;
	config: MemoryRuntimeConfig;
	metadata?: Record<string, unknown>;
	scoped?: ScopedMemoryContext;
	obfuscator: SecretObfuscator | undefined;
}): Promise<
	| {
			kind: "output";
			output: { rawMemory: string; rolloutSummary: string; rolloutSlug: string | null };
			usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens?: number };
	  }
	| { kind: "no_output" }
	| { kind: "failed"; reason: string }
> {
	const { claim, model, apiKey, modelMaxTokens, config } = options;
	try {
		if (options.scoped && !(await isOwnedRollout(options.scoped, claim.rolloutPath))) return { kind: "no_output" };
		const rolloutRaw = await Bun.file(claim.rolloutPath).text();
		const persisted = extractPersistableMessages(rolloutRaw);
		const serializedItems = JSON.stringify(options.obfuscator?.obfuscateObject(persisted) ?? persisted);
		const budgetTokens = Math.min(
			config.phase1InputTokenLimit,
			Math.floor(modelMaxTokens * config.rolloutPayloadPercent),
		);
		const truncatedItems = truncateByApproxTokens(serializedItems, budgetTokens);
		const inputPrompt = prompt.render(stageOneInputTemplate, {
			thread_id: claim.threadId,
			response_items_json: truncatedItems,
		});

		if (memoryRunEnded(options.scoped)) return { kind: "no_output" };
		const response = await untilAborted(options.scoped?.signal, () =>
			completeSimple(
				model,
				{
					systemPrompt: [stageOneSystemTemplate],
					messages: [{ role: "user", content: [{ type: "text", text: inputPrompt }], timestamp: Date.now() }],
				},
				{
					apiKey,
					signal: options.scoped?.signal,
					metadata: options.metadata,
					maxTokens: Math.max(1024, Math.min(4096, Math.floor(modelMaxTokens * 0.2))),
					reasoning: clampThinkingLevelForModel(model, Effort.Low),
				},
			),
		);
		options.scoped?.usage.push({ phase: 1, usage: response.usage });
		if (memoryRunEnded(options.scoped)) return { kind: "no_output" };

		if (response.stopReason === "error") {
			return { kind: "failed", reason: response.errorMessage || "stage1 model error" };
		}
		const text = response.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map(c => c.text)
			.join("\n")
			.trim();
		const parsed = parseJsonObject(text);
		if (!parsed) {
			return { kind: "failed", reason: "stage1 JSON parse failure" };
		}
		const schemaOutput = parseStage1OutputSchema(parsed);
		if (!schemaOutput) {
			return { kind: "failed", reason: "stage1 JSON schema validation failure" };
		}

		const rawMemory = redactSecrets(schemaOutput.raw_memory).trim();
		const rolloutSummary = redactSecrets(schemaOutput.rollout_summary).trim();
		const rolloutSlug = schemaOutput.rollout_slug === null ? null : redactSecrets(schemaOutput.rollout_slug).trim();
		if (!rawMemory || !rolloutSummary) {
			return { kind: "no_output" };
		}
		return {
			kind: "output",
			output: {
				rawMemory,
				rolloutSummary,
				rolloutSlug: rolloutSlug || null,
			},
			usage: response.usage,
		};
	} catch (error) {
		return { kind: "failed", reason: String(error) };
	}
}

function rolloutSummariesByFilename(outputs: Stage1OutputRow[]): Map<string, string> {
	const summaries = new Map<string, string>();
	for (const row of outputs) {
		const filename = `${formatRolloutFilename(row.threadId, row.rolloutSlug)}.md`;
		const body = [`thread_id: ${row.threadId}`, `updated_at: ${row.sourceUpdatedAt}`, "", row.rolloutSummary].join(
			"\n",
		);
		summaries.set(filename, body.trim());
	}
	return summaries;
}

async function syncPhase2Artifacts(
	memoryRoot: string,
	outputs: Stage1OutputRow[],
	scoped?: ScopedMemoryRun,
): Promise<void> {
	if (memoryRunEnded(scoped)) return;
	const summariesDir = path.join(memoryRoot, "rollout_summaries");
	await fs.mkdir(summariesDir, { recursive: true });

	const summaries = rolloutSummariesByFilename(outputs);
	for (const [filename, text] of summaries) {
		if (memoryRunEnded(scoped)) return;
		await Bun.write(path.join(summariesDir, filename), `${text}\n`);
	}

	const currentFiles = await fs.readdir(summariesDir).catch(() => [] as string[]);
	for (const file of currentFiles) {
		if (!file.endsWith(".md")) continue;
		if (summaries.has(file)) continue;
		if (memoryRunEnded(scoped)) return;
		await fs.rm(path.join(summariesDir, file), { force: true });
	}

	if (memoryRunEnded(scoped)) return;
	const rawBody = buildRawMemoriesMarkdown(outputs);
	await Bun.write(path.join(memoryRoot, "raw_memories.md"), rawBody);
}

async function cleanupConsolidatedArtifacts(memoryRoot: string): Promise<void> {
	await fs.rm(path.join(memoryRoot, "MEMORY.md"), { force: true });
	await fs.rm(path.join(memoryRoot, "memory_summary.md"), { force: true });
	await fs.rm(path.join(memoryRoot, "skills"), { recursive: true, force: true });
}

function buildRawMemoriesMarkdown(outputs: Stage1OutputRow[]): string {
	if (outputs.length === 0) {
		return "# Raw Memories\n\nNo raw memories yet.\n";
	}

	const blocks = outputs.map(row => {
		const header = [`## ${row.threadId}`, `updated_at: ${row.sourceUpdatedAt}`, ""].join("\n");
		return `${header}${row.rawMemory.trim()}\n`;
	});
	return `# Raw Memories\n\n${blocks.join("\n")}`;
}

async function readRolloutSummaries(memoryRoot: string): Promise<string> {
	const summariesDir = path.join(memoryRoot, "rollout_summaries");
	const names = await fs.readdir(summariesDir).catch(() => [] as string[]);
	const summaryNames = names.filter(name => name.endsWith(".md")).sort((a, b) => a.localeCompare(b));
	if (summaryNames.length === 0) return "No rollout summaries yet.";

	const blocks: string[] = [];
	for (const name of summaryNames) {
		const text = await Bun.file(path.join(summariesDir, name))
			.text()
			.catch(() => "");
		if (!text.trim()) continue;
		blocks.push(`--- ${name} ---\n${text.trim()}`);
	}
	if (blocks.length === 0) return "No rollout summaries yet.";
	return blocks.join("\n\n");
}

async function runConsolidationModel(options: {
	memoryRoot: string;
	model: Model;
	apiKey: string;
	metadata?: Record<string, unknown>;
	scoped?: ScopedMemoryContext;
	obfuscator: SecretObfuscator | undefined;
	inputRows?: Stage1OutputRow[];
}): Promise<{
	memoryMd: string;
	memorySummary: string;
	skills: Array<{
		name: string;
		content: string;
		scripts: ConsolidationSkillFileSchema[];
		templates: ConsolidationSkillFileSchema[];
		examples: ConsolidationSkillFileSchema[];
	}>;
}> {
	const { memoryRoot, model, apiKey, inputRows } = options;
	const rawMemories = inputRows
		? buildRawMemoriesMarkdown(inputRows)
		: await Bun.file(path.join(memoryRoot, "raw_memories.md")).text();
	const rolloutSummaries = inputRows
		? [...rolloutSummariesByFilename(inputRows)]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([name, text]) => `--- ${name} ---\n${text}`)
				.join("\n\n")
		: await readRolloutSummaries(memoryRoot);
	const reasoning = clampThinkingLevelForModel(model, Effort.Low);
	const hide = (text: string): string => options.obfuscator?.obfuscate(text) ?? text;
	const { input, maxTokens } = buildPhase2Request(model, hide(rawMemories), hide(rolloutSummaries), reasoning);

	if (memoryRunEnded(options.scoped)) throw new Error("Scoped memory turn ended");
	const response = await untilAborted(options.scoped?.signal, () =>
		completeSimple(
			model,
			{
				messages: [{ role: "user", content: [{ type: "text", text: input }], timestamp: Date.now() }],
			},
			{
				apiKey,
				signal: options.scoped?.signal,
				metadata: options.metadata,
				maxTokens,
				reasoning,
			},
		),
	);
	options.scoped?.usage.push({ phase: 2, usage: response.usage });
	if (response.stopReason === "error") {
		throw new Error(response.errorMessage || "phase2 model error");
	}
	if (response.stopReason === "length") {
		throw new Error(`phase2 output truncated at the max output token limit (${response.usage.output} output tokens)`);
	}
	const text = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n")
		.trim();
	if (!text) {
		const thinkingBlocks = response.content.filter(c => c.type === "thinking").length;
		throw new Error(
			`phase2 returned no text (stopReason=${response.stopReason}, ${response.usage.output} output tokens, ${thinkingBlocks} thinking blocks)`,
		);
	}
	const parsed = parseJsonObject(text);
	if (!parsed) throw new Error("phase2 JSON parse failure");
	const schemaOutput = parseConsolidationOutputSchema(parsed);
	if (!schemaOutput) throw new Error("phase2 JSON schema validation failure");
	const memoryMd = redactSecrets(schemaOutput.memory_md).trim();
	const memorySummary = redactSecrets(schemaOutput.memory_summary).trim();
	const skills = schemaOutput.skills
		.map(item => {
			const name = sanitizeSkillName(item.name.trim());
			const content = redactSecrets(item.content ?? "").trim();
			if (!name || !content) return null;
			return {
				name,
				content,
				scripts: sanitizeConsolidationSkillFiles(item.scripts, "scripts"),
				templates: sanitizeConsolidationSkillFiles(item.templates, "templates"),
				examples: sanitizeConsolidationSkillFiles(item.examples, "examples"),
			};
		})
		.filter(
			(
				item,
			): item is {
				name: string;
				content: string;
				scripts: ConsolidationSkillFileSchema[];
				templates: ConsolidationSkillFileSchema[];
				examples: ConsolidationSkillFileSchema[];
			} => item !== null,
		);
	if (!memoryMd || !memorySummary) {
		throw new Error("phase2 returned empty consolidated memory");
	}
	return { memoryMd, memorySummary, skills };
}

async function applyConsolidation(
	memoryRoot: string,
	consolidated: {
		memoryMd: string;
		memorySummary: string;
		skills: Array<{
			name: string;
			content: string;
			scripts: ConsolidationSkillFileSchema[];
			templates: ConsolidationSkillFileSchema[];
			examples: ConsolidationSkillFileSchema[];
		}>;
	},
	scoped?: ScopedMemoryRun,
): Promise<void> {
	if (memoryRunEnded(scoped)) return;
	await Bun.write(path.join(memoryRoot, "MEMORY.md"), `${consolidated.memoryMd.trim()}\n`);
	await Bun.write(path.join(memoryRoot, "memory_summary.md"), `${consolidated.memorySummary.trim()}\n`);
	if (memoryRunEnded(scoped)) return;
	const skillsDir = path.join(memoryRoot, "skills");
	await fs.mkdir(skillsDir, { recursive: true });
	const keep = new Set<string>();
	for (const skill of consolidated.skills) {
		if (memoryRunEnded(scoped)) return;
		const dir = path.join(skillsDir, skill.name);
		keep.add(skill.name);
		await fs.mkdir(dir, { recursive: true });
		const files = new Map<string, string>();
		files.set("SKILL.md", `${skill.content.trim()}\n`);
		for (const item of skill.scripts) {
			files.set(path.posix.join("scripts", item.path), `${item.content.trim()}\n`);
		}
		for (const item of skill.templates) {
			files.set(path.posix.join("templates", item.path), `${item.content.trim()}\n`);
		}
		for (const item of skill.examples) {
			files.set(path.posix.join("examples", item.path), `${item.content.trim()}\n`);
		}

		for (const [relativePath, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
			if (memoryRunEnded(scoped)) return;
			await Bun.write(path.join(dir, ...relativePath.split("/")), content);
		}

		const keepFiles = new Set(files.keys());
		const existingFiles = await listRelativeFiles(dir);
		for (const relativePath of existingFiles) {
			if (memoryRunEnded(scoped)) return;
			if (keepFiles.has(relativePath)) continue;
			await fs.rm(path.join(dir, ...relativePath.split("/")), { force: true });
		}
		await pruneEmptyDirectories(dir, scoped);
	}
	const dirs = await fs.readdir(skillsDir, { withFileTypes: true }).catch(() => []);
	for (const dirent of dirs) {
		if (memoryRunEnded(scoped)) return;
		if (!dirent.isDirectory()) continue;
		if (keep.has(dirent.name)) continue;
		await fs.rm(path.join(skillsDir, dirent.name), { recursive: true, force: true });
	}
}

async function listRelativeFiles(rootDir: string, prefix = ""): Promise<string[]> {
	const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
	const files: string[] = [];
	for (const entry of entries) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			files.push(...(await listRelativeFiles(path.join(rootDir, entry.name), relative)));
			continue;
		}
		if (entry.isFile()) files.push(relative);
	}
	return files;
}

async function pruneEmptyDirectories(rootDir: string, scoped?: ScopedMemoryRun): Promise<void> {
	const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (memoryRunEnded(scoped)) return;
		if (!entry.isDirectory()) continue;
		const child = path.join(rootDir, entry.name);
		await pruneEmptyDirectories(child, scoped);
		const childEntries = await fs.readdir(child).catch(() => []);
		if (childEntries.length === 0 && !memoryRunEnded(scoped)) {
			await fs.rm(child, { recursive: true, force: true });
		}
	}
}

function computeCompletionWatermark(claimedInputWatermark: number, outputs: Stage1OutputRow[]): number {
	const maxOutputWatermark = outputs.reduce((max, row) => Math.max(max, row.sourceUpdatedAt), claimedInputWatermark);
	return Math.max(claimedInputWatermark, maxOutputWatermark);
}

function formatRolloutFilename(threadId: string, rolloutSlug: string | null): string {
	if (!rolloutSlug) return threadId;
	const normalized = rolloutSlug
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/_+$/g, "")
		.slice(0, 20);
	if (!normalized) return threadId;
	return `${threadId}-${normalized}`;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		const match = text.match(/\{[\s\S]*\}/);
		if (!match) return undefined;
		try {
			const parsed = JSON.parse(match[0]) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function parseStage1OutputSchema(value: Record<string, unknown>): Stage1OutputSchema | undefined {
	if (!hasExactKeys(value, ["rollout_summary", "rollout_slug", "raw_memory"])) return undefined;
	if (typeof value.rollout_summary !== "string") return undefined;
	if (!(typeof value.rollout_slug === "string" || value.rollout_slug === null)) return undefined;
	if (typeof value.raw_memory !== "string") return undefined;
	return {
		rollout_summary: value.rollout_summary,
		rollout_slug: value.rollout_slug,
		raw_memory: value.raw_memory,
	};
}

function parseConsolidationOutputSchema(value: Record<string, unknown>): ConsolidationOutputSchema | undefined {
	if (!hasExactKeys(value, ["memory_md", "memory_summary", "skills"])) return undefined;
	if (typeof value.memory_md !== "string") return undefined;
	if (typeof value.memory_summary !== "string") return undefined;
	if (!Array.isArray(value.skills)) return undefined;
	const skills: ConsolidationSkillSchema[] = [];
	for (const item of value.skills) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
		const data = item as Record<string, unknown>;
		if (!hasExactKeys(data, ["name", "content", "scripts", "templates", "examples"], true)) return undefined;
		if (typeof data.name !== "string") return undefined;
		if (!(typeof data.content === "string" || data.content === undefined)) return undefined;
		const scripts = parseConsolidationSkillFileArray(data.scripts);
		const templates = parseConsolidationSkillFileArray(data.templates);
		const examples = parseConsolidationSkillFileArray(data.examples);
		if (!scripts || !templates || !examples) return undefined;
		skills.push({
			name: data.name,
			content: data.content,
			scripts,
			templates,
			examples,
		});
	}
	return {
		memory_md: value.memory_md,
		memory_summary: value.memory_summary,
		skills,
	};
}

function hasExactKeys(value: Record<string, unknown>, expectedKeys: string[], allowMissing = false): boolean {
	const sortedKeys = Object.keys(value).sort();
	const sortedExpected = [...expectedKeys].sort();
	if (!allowMissing && sortedKeys.length !== sortedExpected.length) return false;
	for (const key of sortedKeys) {
		if (!sortedExpected.includes(key)) return false;
	}
	if (allowMissing) return true;
	for (let i = 0; i < sortedExpected.length; i += 1) {
		if (sortedKeys[i] !== sortedExpected[i]) return false;
	}
	return true;
}

function redactSecrets(input: string): string {
	let out = input;
	const patterns = [
		// A PEM block is redacted whole and therefore runs first; the narrower rules
		// would otherwise consume its base64 body and leave a truncated key behind.
		/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		/(?:sk|pk|rk|tok|key|secret|token|password)[-_A-Za-z0-9]{12,}/g,
		// The leading boundary is anchored. Without it the first segment re-tries
		// every offset of a long token-character run before failing to find `.`,
		// which is quadratic: 200 KB of ordinary prose cost ~10.6s.
		/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
		// ABIA (bearer) and ACCA (context) complete the AWS identifier prefixes the
		// session-import and crash scrubbers already list.
		/(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}/g,
		// GitHub tokens carry no keyword the first pattern recognizes, so without
		// this they reached MEMORY.md and memory_summary.md verbatim — and the
		// summary is injected into every later session. Same shapes the
		// contribution-prep scrubber already covers.
		/\b(?:gh[opsur]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g,
		// Google API keys are a fixed 39-character shape carrying no keyword.
		/\bAIza[0-9A-Za-z_-]{35}\b/g,
		/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
		// The shapes `crash/upstream/envelope.ts` classifies as credential-like.
		// Stripe and Hugging Face separate with `_`, so the keyword rule above,
		// which requires `sk`/`pk`/`rk` followed by `[-_A-Za-z0-9]`, still misses
		// `hf_` and `npm_` entirely.
		/\bnpm_[A-Za-z0-9]{20,}\b/g,
		/\bglpat-[A-Za-z0-9_-]{20,}\b/g,
		/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
		/\bhf_[A-Za-z0-9]{20,}\b/g,
		// Basic-auth credentials in a URL. The scheme repetition is bounded for the
		// same reason the boundary above is anchored.
		/(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,15}:\/\/[^/\s:@]{1,256}:[^/\s@]{1,256}@/gi,
	];
	for (const pattern of patterns) {
		out = out.replace(pattern, "[REDACTED]");
	}
	return redactBearerAndBasicAssignments(out);
}

/**
 * Bearer and Basic assignments have no vendor prefix, so the rules above miss
 * them. A following word with no digit, "+", "/", or "=" stays, which keeps
 * phrases such as "Basic authentication" and "the bearer of".
 */
function bearerOrBasicValueIsCredential(value: string): boolean {
	if (value.length < 8) return false;
	if (value.includes("+") || value.includes("/") || value.includes("=")) return true;
	return value.length >= 12 && /[0-9]/.test(value);
}

function redactBearerAndBasicAssignments(input: string): string {
	const labeled = /(["']?authorization["']?\s*[:=]\s*["']?)((?:bearer|basic)\s+["']?)([A-Za-z0-9._~+/=-]{8,})/gi;
	const bare = /\b((?:bearer|basic)\s+["']?)([A-Za-z0-9._~+/=-]{8,})/gi;
	let out = input.replace(labeled, (match, label: string, scheme: string, value: string) =>
		bearerOrBasicValueIsCredential(value) ? `${label}${scheme}[REDACTED]` : match,
	);
	out = out.replace(bare, (match, scheme: string, value: string) =>
		bearerOrBasicValueIsCredential(value) ? `${scheme}[REDACTED]` : match,
	);
	return out;
}

/** Secret scrubbing applied to every phase-2 consolidation output. Test seam. */
export function redactMemorySecretsForTesting(input: string): string {
	return redactSecrets(input);
}

function sanitizeSkillName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
}

function parseConsolidationSkillFileArray(value: unknown): ConsolidationSkillFileSchema[] | undefined {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return undefined;
	const files: ConsolidationSkillFileSchema[] = [];
	for (const item of value) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
		const data = item as Record<string, unknown>;
		if (!hasExactKeys(data, ["path", "content"])) return undefined;
		if (typeof data.path !== "string" || typeof data.content !== "string") return undefined;
		files.push({ path: data.path, content: data.content });
	}
	return files;
}

function sanitizeConsolidationSkillFiles(
	files: ConsolidationSkillFileSchema[] | undefined,
	bucket: "scripts" | "templates" | "examples",
): ConsolidationSkillFileSchema[] {
	if (!files || files.length === 0) return [];
	const sanitized = new Map<string, string>();
	for (const file of files) {
		const relativePath = sanitizeSkillRelativePath(file.path);
		if (!relativePath) continue;
		const content = redactSecrets(file.content).trim();
		if (!content) continue;
		sanitized.set(path.posix.join(bucket, relativePath), content);
	}
	return [...sanitized.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([fullPath, content]) => ({
			path: fullPath.slice(bucket.length + 1),
			content,
		}));
}

function sanitizeSkillRelativePath(rawPath: string): string | undefined {
	const normalized = rawPath.replace(/\\/g, "/").trim();
	if (!normalized) return undefined;
	if (normalized.startsWith("/")) return undefined;
	if (normalized.includes("\0")) return undefined;
	if (normalized.includes(":")) return undefined;
	const parts = normalized.split("/").filter(Boolean);
	if (parts.length === 0) return undefined;
	for (const part of parts) {
		if (part === "." || part === "..") return undefined;
		if (!/^[A-Za-z0-9._-]+$/.test(part)) return undefined;
	}
	return parts.join("/");
}

function extractMessageText(message: AgentMessage): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(item => {
			if (item.type === "text") return item.text;
			if (item.type === "toolCall") return `${item.toolName} ${JSON.stringify(item.arguments)}`;
			return "";
		})
		.join("\n");
}

function truncateByApproxTokens(text: string, tokenLimit: number): string {
	if (tokenLimit <= 0) return "";
	const maxChars = tokenLimit * 4;
	if (text.length <= maxChars) return text;
	const head = Math.floor(maxChars * 0.6);
	const tail = maxChars - head;
	return `${text.slice(0, head)}\n\n...[truncated]...\n\n${text.slice(-tail)}`;
}

/**
 * Render the phase 2 prompt and choose its response budget.
 *
 * The budget is the model's output limit capped at PHASE2_MAX_OUTPUT_TOKENS (or the
 * provider layer's request default when the limit is unknown). When the context window
 * is known, input + response + any thinking budget the provider adds on top must fit
 * in it: the response budget is clamped to the remaining room, and the inputs are
 * shrunk when that room would fall below PHASE2_MIN_OUTPUT_TOKENS.
 */
function buildPhase2Request(
	model: Model,
	rawMemories: string,
	rolloutSummaries: string,
	reasoning: Effort | undefined,
): { input: string; maxTokens: number | undefined } {
	const outputLimit =
		Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0
			? Math.min(model.maxTokens, PHASE2_MAX_OUTPUT_TOKENS)
			: undefined;
	let rawTokens = Math.min(PHASE2_RAW_MEMORIES_TOKEN_LIMIT, Math.ceil(rawMemories.length / 4));
	let rolloutTokens = Math.min(PHASE2_ROLLOUT_SUMMARIES_TOKEN_LIMIT, Math.ceil(rolloutSummaries.length / 4));
	const render = () =>
		prompt.render(consolidationTemplate, {
			raw_memories: truncateByApproxTokens(rawMemories, rawTokens),
			rollout_summaries: truncateByApproxTokens(rolloutSummaries, rolloutTokens),
		});

	const contextWindow =
		Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : undefined;
	if (contextWindow === undefined) return { input: render(), maxTokens: outputLimit };

	const responseCeiling = resolveDefaultRequestMaxTokens(model, outputLimit);
	const minResponse = Math.min(PHASE2_MIN_OUTPUT_TOKENS, responseCeiling);
	// Budget-mode providers may add the thinking budget on top of maxTokens.
	const addsThinkingBudget = model.thinking?.mode === "budget" || model.thinking?.mode === "anthropic-budget-effort";
	const thinkingReserve = reasoning && addsThinkingBudget ? ANTHROPIC_THINKING[reasoning] : 0;
	const inputRoom = contextWindow - PHASE2_CONTEXT_SAFETY_TOKENS - thinkingReserve - minResponse;

	for (let attempt = 0; attempt < 4; attempt++) {
		const input = render();
		const inputTokens = estimateTextTokensHeuristic(input);
		if (inputTokens <= inputRoom) {
			const room = contextWindow - PHASE2_CONTEXT_SAFETY_TOKENS - thinkingReserve - inputTokens;
			return { input, maxTokens: Math.min(responseCeiling, room) };
		}
		if (inputRoom <= 0 || rawTokens + rolloutTokens === 0) break;
		const scale = (inputRoom / inputTokens) * 0.9;
		rawTokens = Math.floor(rawTokens * scale);
		rolloutTokens = Math.floor(rolloutTokens * scale);
	}
	throw new Error(`phase2 input does not fit the model context window (${contextWindow} tokens)`);
}

function computeModelTokenBudget(model: Model, config: MemoryRuntimeConfig): number {
	const maxTokens =
		Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : config.fallbackTokenLimit;
	return Math.max(2048, Math.floor(maxTokens));
}

async function resolveMemoryModel(options: {
	modelRegistry: ModelRegistry;
	session: AgentSession;
	fallbackRole: string;
}): Promise<Model | undefined> {
	const { modelRegistry, session, fallbackRole } = options;
	const requestedModel = session.settings.getModelRole(fallbackRole) || session.settings.getModelRole("default");
	let retired = false;
	if (requestedModel) {
		const resolved = resolveModelRoleValue(requestedModel, modelRegistry.getAll(), {
			settings: session.settings,
			matchPreferences: { usageOrder: session.settings.getStorage()?.getModelUsageOrder() },
			modelRegistry,
		});
		if (resolved.model) return resolved.model;
		retired = resolved.retired !== undefined;
	}
	if (session.model) return session.model;
	// Past conversations must not go to a provider the user never chose for them.
	if (retired) return undefined;
	// No configured role and no active session model (e.g. background startup
	// before lazy model resolution): prefer the most recently used model over
	// raw registry order. `getAll()[0]` can be a retired model the provider
	// now rejects with 404, which permanently fails consolidation jobs.
	const allModels = modelRegistry.getAll();
	const usageOrder = session.settings.getStorage()?.getModelUsageOrder() ?? [];
	for (const usedKey of usageOrder) {
		const match = allModels.find(model => `${model.provider}/${model.id}` === usedKey);
		if (match) return match;
	}
	return allModels[0];
}

function loadMemoryConfig(settings: Settings): MemoryRuntimeConfig {
	return {
		enabled: settings.get("memory.backend") === "local" || settings.get("memories.enabled") === true,
		maxRolloutsPerStartup: settings.get("memories.maxRolloutsPerStartup") ?? DEFAULTS.maxRolloutsPerStartup,
		maxRolloutAgeDays: settings.get("memories.maxRolloutAgeDays") ?? DEFAULTS.maxRolloutAgeDays,
		minRolloutIdleHours: settings.get("memories.minRolloutIdleHours") ?? DEFAULTS.minRolloutIdleHours,
		threadScanLimit: settings.get("memories.threadScanLimit") ?? DEFAULTS.threadScanLimit,
		maxRawMemoriesForGlobal: settings.get("memories.maxRawMemoriesForGlobal") ?? DEFAULTS.maxRawMemoriesForGlobal,
		stage1Concurrency: settings.get("memories.stage1Concurrency") ?? DEFAULTS.stage1Concurrency,
		stage1LeaseSeconds: settings.get("memories.stage1LeaseSeconds") ?? DEFAULTS.stage1LeaseSeconds,
		stage1RetryDelaySeconds: settings.get("memories.stage1RetryDelaySeconds") ?? DEFAULTS.stage1RetryDelaySeconds,
		phase2LeaseSeconds: settings.get("memories.phase2LeaseSeconds") ?? DEFAULTS.phase2LeaseSeconds,
		phase2RetryDelaySeconds: settings.get("memories.phase2RetryDelaySeconds") ?? DEFAULTS.phase2RetryDelaySeconds,
		phase2HeartbeatSeconds: settings.get("memories.phase2HeartbeatSeconds") ?? DEFAULTS.phase2HeartbeatSeconds,
		rolloutPayloadPercent: settings.get("memories.rolloutPayloadPercent") ?? DEFAULTS.rolloutPayloadPercent,
		phase1InputTokenLimit: settings.get("memories.phase1InputTokenLimit") ?? DEFAULTS.phase1InputTokenLimit,
		fallbackTokenLimit: settings.get("memories.fallbackTokenLimit") ?? DEFAULTS.fallbackTokenLimit,
		summaryInjectionTokenLimit:
			settings.get("memories.summaryInjectionTokenLimit") ?? DEFAULTS.summaryInjectionTokenLimit,
	};
}

function getMemoryNamespaceDir(agentDir: string, namespaceKey: string): string {
	if (typeof namespaceKey !== "string" || namespaceKey.length !== 64 || /[^a-f0-9]/.test(namespaceKey)) {
		throw new Error("Invalid memory namespace key");
	}
	return path.join(getMemoriesDir(agentDir), `ns-${namespaceKey}`);
}

export function getMemoryRoot(agentDir: string, cwd: string, namespaceKey?: string): string {
	if (namespaceKey === undefined) return path.join(getMemoriesDir(agentDir), encodeProjectPath(cwd));
	return path.join(
		getMemoryNamespaceDir(agentDir, namespaceKey),
		createHash("sha256").update(cwd).digest("hex"),
		"current",
	);
}

/** A physical DB per namespace keeps the existing jobs, thread and output keys isolated without a schema migration. */
export async function openMemoryNamespaceDb(agentDir: string, namespaceKey: string): Promise<Database> {
	const dir = getMemoryNamespaceDir(agentDir, namespaceKey);
	if (await isMemoryNamespaceCleared(dir)) throw new Error("Memory namespace is cleared");
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	if (await isMemoryNamespaceCleared(dir)) throw new Error("Memory namespace is cleared");
	return openMemoryDb(path.join(dir, "memory.db"));
}

function encodeProjectPath(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function unixNow(): number {
	return Math.floor(Date.now() / 1000);
}

async function runWithConcurrency<T>(
	items: T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	const queue = [...items];
	const workers = new Array(Math.max(1, concurrency)).fill(0).map(async () => {
		while (queue.length > 0) {
			const item = queue.shift();
			if (!item) return;
			await worker(item);
		}
	});
	await Promise.all(workers);
}
