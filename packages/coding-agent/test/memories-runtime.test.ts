import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { estimateTextTokensHeuristic } from "@sayknow-cli/agent-core/compaction";
import type { Model } from "@sayknow-cli/ai";
import * as ai from "@sayknow-cli/ai";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryNamespace,
	consolidateMemoryNamespace,
	forgetMemoryThread,
	getMemoryRoot,
	openMemoryNamespaceDb,
	startMemoryStartupTask,
} from "@sayknow-cli/coding-agent/memories";
import * as memoryStorage from "@sayknow-cli/coding-agent/memories/storage";
import { localBackend } from "@sayknow-cli/coding-agent/memory-backend";
import { getAgentDbPath, logger, Snowflake } from "@sayknow-cli/utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

test("namespaces isolate summaries and job rows, and clearing only removes the selected namespace", async () => {
	const agentDir = await makeTempDir("memory-namespaces");
	const cwd = "/workspace/project";
	const settings = Settings.isolated({ "memory.backend": "local" });
	const session = { sessionManager: { getCwd: () => cwd } } as Parameters<
		typeof buildMemoryToolDeveloperInstructions
	>[2];
	const scopes = ["a".repeat(64), "b".repeat(64)];
	for (const [i, scope] of scopes.entries()) {
		const root = getMemoryRoot(agentDir, cwd, scope);
		await fs.mkdir(root, { recursive: true });
		await fs.writeFile(path.join(root, "memory_summary.md"), `Scope summary ${i}`);
		const db = await openMemoryNamespaceDb(agentDir, scope);
		try {
			memoryStorage.enqueueGlobalWatermark(db, i + 1, cwd);
		} finally {
			memoryStorage.closeMemoryDb(db);
		}
	}
	const [a, b] = scopes as [string, string];
	const instructions = (scope: string) => buildMemoryToolDeveloperInstructions(agentDir, settings, session, scope);
	expect(await instructions(a)).toContain("Scope summary 0");
	expect(await instructions(b)).toContain("Scope summary 1");
	expect(await instructions(b)).not.toContain("Scope summary 0");
	const rootA = getMemoryRoot(agentDir, cwd, a);
	const secondCwd = "/workspace-project";
	const secondRoot = getMemoryRoot(agentDir, secondCwd, a);
	expect(secondRoot).not.toEqual(rootA);
	await fs.mkdir(path.join(secondRoot, "skills"), { recursive: true });
	await fs.writeFile(path.join(secondRoot, "skills", "SKILL.md"), "Second workspace artifact");
	const dbA = await openMemoryNamespaceDb(agentDir, a);
	try {
		memoryStorage.enqueueGlobalWatermark(dbA, 3, secondCwd);
		expect(dbA.query("SELECT input_watermark FROM jobs ORDER BY input_watermark").all()).toEqual([
			{ input_watermark: 1 },
			{ input_watermark: 3 },
		]);
	} finally {
		memoryStorage.closeMemoryDb(dbA);
	}
	const dbBPath = path.join(path.dirname(path.dirname(getMemoryRoot(agentDir, cwd, b))), "memory.db");
	const dbBBefore = await fs.readFile(dbBPath);
	await clearMemoryNamespace(agentDir, a);
	await clearMemoryNamespace(agentDir, a);
	await expect(fs.stat(path.dirname(path.dirname(rootA)))).rejects.toHaveProperty("code", "ENOENT");
	expect(await instructions(a)).toBeUndefined();
	await expect(openMemoryNamespaceDb(agentDir, a)).rejects.toThrow("Memory namespace is cleared");
	await expect(fs.stat(path.dirname(path.dirname(rootA)))).rejects.toHaveProperty("code", "ENOENT");
	expect(await instructions(b)).toContain("Scope summary 1");
	expect(await fs.readFile(dbBPath)).toEqual(dbBBefore);
	const dbB = await openMemoryNamespaceDb(agentDir, b);
	try {
		expect(dbB.query("SELECT input_watermark FROM jobs").all()).toEqual([{ input_watermark: 2 }]);
	} finally {
		memoryStorage.closeMemoryDb(dbB);
	}
	expect(() => getMemoryRoot(agentDir, cwd, "unallocated")).toThrow("Invalid memory namespace key");
	await fs.rm(agentDir, { recursive: true, force: true });
	createdDirs.delete(agentDir);
});
interface SessionFixture {
	agentDir: string;
	sessionDir: string;
	sessionFile: string;
	settings: Settings;
	session: any;
	modelRegistry: any;
	model: Model;
}

const createdDirs = new Set<string>();

async function makeTempDir(prefix: string): Promise<string> {
	const dir = path.join(os.tmpdir(), `${prefix}-${Snowflake.next()}`);
	await fs.mkdir(dir, { recursive: true });
	createdDirs.add(dir);
	return dir;
}

function createModel(
	id = "test-model",
	reasoning = false,
	limits: { maxTokens?: number; contextWindow?: number } = { contextWindow: 32_000 },
): Model {
	return {
		provider: "openai",
		id,
		name: id,
		reasoning,
		...(reasoning ? { thinking: { mode: "effort", minLevel: ai.Effort.Low, maxLevel: ai.Effort.High } } : {}),
		...(limits.contextWindow !== undefined ? { contextWindow: limits.contextWindow } : {}),
		...(limits.maxTokens !== undefined ? { maxTokens: limits.maxTokens } : {}),
	} as Model;
}

function consolidatedResponse(): ai.AssistantMessage {
	return createAssistantMessage(JSON.stringify({ memory_md: "# Memory", memory_summary: "Summary", skills: [] }));
}

/** Run phase 1 + phase 2 for one rollout and return the phase 2 request. */
async function runPhase2(
	fx: SessionFixture,
	threadId: string,
	phase2Response: ai.AssistantMessage,
	rawMemory?: string,
): Promise<{ input: string; options: ai.SimpleStreamOptions | undefined }> {
	await writeRollout(fx, threadId);
	const stage1 = rawMemory
		? createAssistantMessage(
				JSON.stringify({ rollout_summary: `Summary ${threadId}`, rollout_slug: threadId, raw_memory: rawMemory }),
			)
		: stage1Response(threadId);
	const completeSpy = vi
		.spyOn(ai, "completeSimple")
		.mockResolvedValueOnce(stage1)
		.mockResolvedValueOnce(phase2Response);

	startMemoryStartupTask({
		session: fx.session,
		settings: fx.settings,
		modelRegistry: fx.modelRegistry,
		agentDir: fx.agentDir,
		taskDepth: 0,
	});

	await waitFor(() => expect(completeSpy).toHaveBeenCalledTimes(2));
	const [, context, options] = completeSpy.mock.calls[1] ?? [];
	const content = context?.messages[0]?.content;
	const input = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
	return { input, options };
}

async function writeRollout(fx: SessionFixture, threadId: string): Promise<void> {
	const rows = [
		{ type: "session", id: threadId, cwd: fx.agentDir },
		{ type: "message", message: { role: "user", content: "summarize this rollout" } },
	];
	await fs.writeFile(
		path.join(fx.sessionDir, `${threadId}.jsonl`),
		`${rows.map(row => JSON.stringify(row)).join("\n")}\n`,
	);
}

function stage1Response(slug: string): ai.AssistantMessage {
	return createAssistantMessage(
		JSON.stringify({ rollout_summary: `Summary ${slug}`, rollout_slug: slug, raw_memory: `Raw ${slug}` }),
	);
}

function readGlobalJob(fx: SessionFixture): { status: string; last_error: string | null } | undefined {
	const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
	try {
		return db
			.prepare("SELECT status, last_error FROM jobs WHERE kind = 'memory_consolidate_global' AND job_key = ?")
			.get(`global:${fx.session.sessionManager.getCwd()}`) as
			| { status: string; last_error: string | null }
			| undefined;
	} finally {
		memoryStorage.closeMemoryDb(db);
	}
}

function createModelRegistry(model: Model): any {
	return {
		find: vi.fn(() => model),
		getAll: vi.fn(() => [model]),
		getApiKey: vi.fn(async () => "test-api-key"),
	};
}

async function createFixture(
	overrides?: Partial<Record<string, unknown>>,
	model = createModel(),
): Promise<SessionFixture> {
	const agentDir = await makeTempDir("memories-runtime-agent");
	const sessionDir = path.join(agentDir, "sessions");
	await fs.mkdir(sessionDir, { recursive: true });
	const sessionFile = path.join(sessionDir, "current-session.jsonl");
	await fs.writeFile(sessionFile, `${JSON.stringify({ type: "session", id: "current-thread", cwd: agentDir })}\n`);

	const settings = Settings.isolated({
		"memories.enabled": true,
		"memories.minRolloutIdleHours": 0,
		"memories.maxRolloutsPerStartup": 16,
		"memories.threadScanLimit": 64,
		"memories.phase2HeartbeatSeconds": 1,
		...(overrides ?? {}),
	});
	const modelRegistry = createModelRegistry(model);
	const refreshBaseSystemPrompt = vi.fn(async () => undefined);
	const session = {
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionDir: () => sessionDir,
			getSessionId: () => "current-thread",
			getCwd: () => agentDir,
		},
		settings,
		taskDepth: 0,
		model,
		modelRegistry,
		refreshBaseSystemPrompt,
	};

	return { agentDir, sessionDir, sessionFile, settings, session, modelRegistry, model };
}

async function waitFor(assertion: () => Promise<void> | void, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	let lastError: unknown;
	while (Date.now() - start < timeoutMs) {
		try {
			await assertion();
			return;
		} catch (error) {
			lastError = error;
		}
		await Bun.sleep(20);
	}
	throw lastError;
}

describe("memories runtime", () => {
	let savedXdgData: string | undefined;
	let savedXdgState: string | undefined;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
		// Prevent getXdgDataPath/getXdgStatePath from resolving to real user data
		savedXdgData = process.env.XDG_DATA_HOME;
		savedXdgState = process.env.XDG_STATE_HOME;
		process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
		process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.env.XDG_DATA_HOME = savedXdgData;
		process.env.XDG_STATE_HOME = savedXdgState;
		for (const dir of createdDirs) {
			await fs.rm(dir, { recursive: true, force: true });
		}
		createdDirs.clear();
	});

	test("explicit namespaced consolidation reads only owned rollouts with the bound model", async () => {
		const fx = await createFixture({ "memory.backend": "off", "memories.enabled": false });
		await writeRollout(fx, "owned");
		await writeRollout(fx, "different-bot");
		const owned = await fs.realpath(path.join(fx.sessionDir, "owned.jsonl"));
		const signal = new AbortController().signal;
		const entered = Promise.withResolvers<void>();
		const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
		const stageOne = Promise.withResolvers<ai.AssistantMessage>();
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockImplementationOnce(() => {
				entered.resolve();
				return stageOne.promise;
			})
			.mockResolvedValueOnce(consolidatedResponse());
		const scope = {
			agentDir: fx.agentDir,
			namespaceKey: "a".repeat(64),
			cwd: fx.agentDir,
			model: fx.model,
			apiKey: "bound-key",
			maxCalls: 2,
			maxRollouts: 1,
			signal,
			isCurrent: () => true,
			ownsRollout: (file: string) => file === owned,
		};
		await consolidateMemoryNamespace(fx.session, { ...scope, signal: AbortSignal.abort() });
		await consolidateMemoryNamespace(fx.session, { ...scope, maxCalls: 0 });
		await consolidateMemoryNamespace(fx.session, { ...scope, maxCalls: 1 });
		await expect(consolidateMemoryNamespace(fx.session, { ...scope, maxRollouts: -1 })).rejects.toThrow(
			"Invalid scoped memory budget",
		);
		expect(complete).not.toHaveBeenCalled();
		const running = consolidateMemoryNamespace(fx.session, scope);
		try {
			await Promise.race([
				entered.promise,
				running.then(() => {
					throw new Error("Scoped consolidation never entered stage one");
				}),
			]);
			await expect(forgetMemoryThread(fx.agentDir, scope.namespaceKey, owned)).rejects.toThrow(
				"Memory namespace is busy",
			);
			await consolidateMemoryNamespace(fx.session, scope);
			expect(complete).toHaveBeenCalledTimes(1);
		} finally {
			stageOne.resolve(stage1Response("owned"));
			await running;
		}
		expect(complete).toHaveBeenCalledTimes(2);
		expect(await running).toEqual([
			{ phase: 1, usage: stage1Response("owned").usage },
			{ phase: 2, usage: consolidatedResponse().usage },
		]);
		expect(setIntervalSpy).not.toHaveBeenCalled();
		for (const [model, , options] of complete.mock.calls) {
			expect(model).toBe(fx.model);
			expect(options?.apiKey).toBe("bound-key");
			expect(options?.signal?.aborted).toBe(false);
		}
		expect(fx.modelRegistry.getApiKey).not.toHaveBeenCalled();
		const db = await openMemoryNamespaceDb(fx.agentDir, scope.namespaceKey);
		try {
			expect(db.query("SELECT id FROM threads").all()).toEqual([{ id: "owned" }]);
		} finally {
			memoryStorage.closeMemoryDb(db);
		}
		expect(
			await buildMemoryToolDeveloperInstructions(fx.agentDir, fx.settings, fx.session, scope.namespaceKey),
		).toContain("Summary");
		await forgetMemoryThread(fx.agentDir, scope.namespaceKey, owned);
		await fs.unlink(owned);
		await forgetMemoryThread(fx.agentDir, scope.namespaceKey, owned);
		const retired = await openMemoryNamespaceDb(fx.agentDir, scope.namespaceKey);
		try {
			expect(retired.query("SELECT id FROM threads").all()).toEqual([]);
			expect(retired.query("SELECT thread_id FROM stage1_outputs").all()).toEqual([]);
			expect(retired.query("SELECT kind, status FROM jobs").all()).toEqual([
				{ kind: "memory_consolidate_global", status: "pending" },
			]);
		} finally {
			memoryStorage.closeMemoryDb(retired);
		}
		await consolidateMemoryNamespace(fx.session, scope);
		expect(
			await buildMemoryToolDeveloperInstructions(fx.agentDir, fx.settings, fx.session, scope.namespaceKey),
		).not.toContain("Consolidated summary");
		const current = getMemoryRoot(fx.agentDir, fx.agentDir, scope.namespaceKey);
		expect((await fs.readdir(path.dirname(current))).sort()).toEqual(["current", await fs.readlink(current)]);
		await expect(fs.stat(path.join(current, "memory_summary.md"))).rejects.toHaveProperty("code", "ENOENT");
		await clearMemoryNamespace(fx.agentDir, scope.namespaceKey);
		await consolidateMemoryNamespace(fx.session, scope);
		expect(complete).toHaveBeenCalledTimes(2);
		await expect(openMemoryNamespaceDb(fx.agentDir, scope.namespaceKey)).rejects.toThrow(
			"Memory namespace is cleared",
		);
	});
	test("clear fences and drains a writer without waiting for its late provider response", async () => {
		const fx = await createFixture({ "memory.backend": "off", "memories.enabled": false });
		await writeRollout(fx, "owned");
		const owned = await fs.realpath(path.join(fx.sessionDir, "owned.jsonl"));
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const reply = Promise.withResolvers<ai.AssistantMessage>();
		const provider = vi.spyOn(ai, "completeSimple").mockImplementationOnce((_model, _context, options) => {
			entered.resolve(options?.signal);
			return reply.promise;
		});
		const scope = {
			agentDir: fx.agentDir,
			cwd: fx.agentDir,
			namespaceKey: "3".repeat(64),
			model: fx.model,
			apiKey: "bound-key",
			maxCalls: 2,
			maxRollouts: 1,
			signal: new AbortController().signal,
			isCurrent: () => true,
			ownsRollout: (file: string) => file === owned,
		};
		const root = path.dirname(path.dirname(getMemoryRoot(fx.agentDir, fx.agentDir, scope.namespaceKey)));
		const running = consolidateMemoryNamespace(fx.session, scope);
		const providerSignal = await Promise.race([
			entered.promise,
			running.then(() => {
				throw new Error("No provider call");
			}),
		]);
		try {
			await clearMemoryNamespace(fx.agentDir, scope.namespaceKey);
			await running;
			expect(providerSignal?.aborted).toBe(true);
			await expect(fs.stat(root)).rejects.toHaveProperty("code", "ENOENT");
		} finally {
			reply.resolve(stage1Response("owned"));
		}
		await consolidateMemoryNamespace(fx.session, scope);
		expect(provider).toHaveBeenCalledTimes(1);
		await expect(fs.stat(root)).rejects.toHaveProperty("code", "ENOENT");
	});

	test.each([1, 2])("does not commit a late provider response from an ended turn in phase %i", async phase => {
		const fx = await createFixture({ "memory.backend": "off", "memories.enabled": false });
		await writeRollout(fx, "owned");
		const owned = await fs.realpath(path.join(fx.sessionDir, "owned.jsonl"));
		const controller = new AbortController();
		let current = true;
		const late = Promise.withResolvers<ai.AssistantMessage>();
		const complete = vi.spyOn(ai, "completeSimple");
		if (phase === 2) complete.mockResolvedValueOnce(stage1Response("owned"));
		complete.mockImplementationOnce(async () => {
			if (phase === 1) {
				controller.abort();
				return late.promise;
			}
			current = false;
			return consolidatedResponse();
		});
		const scope = {
			agentDir: fx.agentDir,
			namespaceKey: "c".repeat(64),
			cwd: fx.agentDir,
			model: fx.model,
			apiKey: "bound-key",
			maxCalls: 2,
			maxRollouts: 1,
			signal: controller.signal,
			isCurrent: () => current,
			ownsRollout: (file: string) => file === owned,
		};
		const run = consolidateMemoryNamespace(fx.session, scope);
		try {
			await Promise.race([
				run,
				Bun.sleep(1_000).then(() => {
					throw new Error("Scoped run did not settle without a provider response");
				}),
			]);
		} finally {
			late.resolve(stage1Response("owned"));
			await run;
		}
		expect(complete).toHaveBeenCalledTimes(phase);
		const db = await openMemoryNamespaceDb(fx.agentDir, scope.namespaceKey);
		try {
			expect(db.query("SELECT thread_id FROM stage1_outputs").all()).toEqual(
				phase === 1 ? [] : [{ thread_id: "owned" }],
			);
			const kind = phase === 1 ? "memory_stage1" : "memory_consolidate_global";
			expect(db.query("SELECT status, last_error FROM jobs WHERE kind = ?").get(kind)).toEqual({
				status: "running",
				last_error: null,
			});
		} finally {
			memoryStorage.closeMemoryDb(db);
		}
		const root = getMemoryRoot(fx.agentDir, scope.cwd, scope.namespaceKey);
		await expect(fs.stat(root)).rejects.toHaveProperty("code", "ENOENT");
	});

	test("keeps the prior published generation when abort arrives during replacement staging", async () => {
		const fx = await createFixture({ "memory.backend": "off", "memories.enabled": false });
		await writeRollout(fx, "owned");
		const owned = await fs.realpath(path.join(fx.sessionDir, "owned.jsonl"));
		const namespaceKey = "d".repeat(64);
		const root = getMemoryRoot(fx.agentDir, fx.agentDir, namespaceKey);
		const summaryPath = path.join(root, "memory_summary.md");
		const parent = path.dirname(root);
		const previous = "generation-00000000-0000-4000-8000-000000000000";
		await fs.mkdir(path.join(parent, previous), { recursive: true });
		await fs.symlink(previous, root, "dir");
		await fs.writeFile(summaryPath, "prior summary");
		await fs.writeFile(path.join(root, "raw_memories.md"), "prior raw memory");
		const controller = new AbortController();
		const symlink = fs.symlink;
		vi.spyOn(fs, "symlink").mockImplementation(async (...args) => {
			await symlink(...args);
			if (String(args[1]).endsWith(".link")) controller.abort();
		});
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(stage1Response("owned"))
			.mockResolvedValueOnce(consolidatedResponse());
		await consolidateMemoryNamespace(fx.session, {
			agentDir: fx.agentDir,
			namespaceKey,
			cwd: fx.agentDir,
			model: fx.model,
			apiKey: "bound-key",
			maxCalls: 2,
			maxRollouts: 1,
			signal: controller.signal,
			isCurrent: () => true,
			ownsRollout: (file: string) => file === owned,
		});
		expect(controller.signal.aborted).toBe(true);
		expect(await fs.readFile(summaryPath, "utf8")).toBe("prior summary");
		expect(await fs.readFile(path.join(root, "raw_memories.md"), "utf8")).toBe("prior raw memory");
		expect(await fs.readlink(root)).toBe(previous);
		expect((await fs.readdir(parent)).sort()).toEqual(["current", previous]);
	});

	test("startup gating skips when disabled or subagent depth", async () => {
		const disabled = await createFixture({ "memories.enabled": false });
		const openSpy = vi.spyOn(memoryStorage, "openMemoryDb");
		startMemoryStartupTask({
			session: disabled.session,
			settings: disabled.settings,
			modelRegistry: disabled.modelRegistry,
			agentDir: disabled.agentDir,
			taskDepth: 0,
		});
		expect(openSpy).not.toHaveBeenCalled();

		const subagent = await createFixture({ "memories.enabled": true });
		startMemoryStartupTask({
			session: subagent.session,
			settings: subagent.settings,
			modelRegistry: subagent.modelRegistry,
			agentDir: subagent.agentDir,
			taskDepth: 1,
		});
		expect(openSpy).not.toHaveBeenCalled();
	});

	test("startup gating skips when DB is unavailable", async () => {
		const fx = await createFixture();
		vi.spyOn(memoryStorage, "openMemoryDb").mockImplementation(() => {
			throw new Error("db unavailable");
		});
		const stage1Spy = vi.spyOn(ai, "completeSimple");

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await Bun.sleep(50);
		expect(stage1Spy).not.toHaveBeenCalled();
	});

	test("runs phase1 to phase2 and writes consolidated outputs", async () => {
		const fx = await createFixture();
		const rolloutPath = path.join(fx.sessionDir, "thread-a.jsonl");
		const rolloutRows = [
			{ type: "session", id: "thread-a", cwd: fx.agentDir },
			{ type: "message", message: { role: "user", content: "summarize this rollout" } },
		];
		await fs.writeFile(rolloutPath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);

		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			expect(options?.reasoning).toBeUndefined();
			return createAssistantMessage(
				completeSpy.mock.calls.length === 1
					? JSON.stringify({
							rollout_summary: "Rollout summary A",
							rollout_slug: "thread-a-rollout",
							raw_memory: "Raw memory A",
						})
					: JSON.stringify({
							memory_md: "# Memory\n\nConsolidated body",
							memory_summary: "Consolidated summary",
							skills: [{ name: "deploy-playbook", content: "# Deploy\nUse blue/green." }],
						}),
			);
		});

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await waitFor(async () => {
			expect((await fs.readFile(path.join(memoryRoot, "MEMORY.md"), "utf8")).trim()).toBe(
				"# Memory\n\nConsolidated body",
			);
			expect((await fs.readFile(path.join(memoryRoot, "memory_summary.md"), "utf8")).trim()).toBe(
				"Consolidated summary",
			);
			expect(
				(await fs.readFile(path.join(memoryRoot, "skills", "deploy-playbook", "SKILL.md"), "utf8")).trim(),
			).toBe("# Deploy\nUse blue/green.");
		});

		await waitFor(() => {
			expect(fx.session.refreshBaseSystemPrompt).toHaveBeenCalledTimes(1);
		});
		expect(completeSpy).toHaveBeenCalledTimes(2);
	});

	test("a retired default model sends no past conversation to another provider", async () => {
		const fx = await createFixture();
		fx.settings.setModelRole("default", "google/gemini-2.5-pro");
		fx.session.model = undefined;
		await writeRollout(fx, "thread-retired");
		const completeSpy = vi.spyOn(ai, "completeSimple").mockResolvedValue(stage1Response("thread-retired"));
		const skipped = vi.spyOn(logger, "debug");
		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});
		await waitFor(() => expect(skipped).toHaveBeenCalledWith("Phase1 skipped: no model available"));
		expect(completeSpy).not.toHaveBeenCalled();
	});

	test("keeps supported reasoning efforts for thinking-capable memory models", async () => {
		const fx = await createFixture(undefined, createModel("reasoning-model", true));
		const rolloutPath = path.join(fx.sessionDir, "thread-reasoning.jsonl");
		await fs.writeFile(
			rolloutPath,
			`${JSON.stringify({ type: "session", id: "thread-reasoning", cwd: fx.agentDir })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "summarize this rollout" } })}\n`,
		);

		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({ rollout_summary: "Summary", rollout_slug: "reasoning", raw_memory: "Raw" }),
				),
			)
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({ memory_md: "# Memory\n\nMerged", memory_summary: "Summary", skills: [] }),
				),
			);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(() => expect(completeSpy).toHaveBeenCalledTimes(2));
		expect(completeSpy.mock.calls[0]?.[2]).toMatchObject({ reasoning: ai.Effort.Low });
		expect(completeSpy.mock.calls[1]?.[2]).toMatchObject({ reasoning: ai.Effort.Low });
	});

	test.each([
		{ maxTokens: 128_000, expected: 64_000 },
		{ maxTokens: 16_000, expected: 16_000 },
	])("phase2 response budget is the model limit capped at 64k on a large context (model $maxTokens)", async ({
		maxTokens,
		expected,
	}) => {
		const fx = await createFixture(
			undefined,
			createModel("budget-model", true, { maxTokens, contextWindow: 1_000_000 }),
		);
		const phase2 = await runPhase2(fx, "budget", consolidatedResponse());
		expect(phase2.options?.maxTokens).toBe(expected);
	});

	test("phase2 leaves the response budget to the provider default when no limit is known", async () => {
		const fx = await createFixture(undefined, createModel("unknown-model", false, { contextWindow: undefined }));
		const phase2 = await runPhase2(fx, "unknown", consolidatedResponse());
		expect(phase2.options?.maxTokens).toBeUndefined();
	});

	test("phase2 keeps input + response inside a context window shared with the output limit", async () => {
		// groq/mistral-saba-24b shape: maxTokens === contextWindow.
		const fx = await createFixture(
			undefined,
			createModel("small-model", false, { maxTokens: 32_768, contextWindow: 32_768 }),
		);
		const phase2 = await runPhase2(fx, "small", consolidatedResponse());
		const maxTokens = phase2.options?.maxTokens ?? 0;
		expect(estimateTextTokensHeuristic(phase2.input) + maxTokens).toBeLessThanOrEqual(32_768);
		expect(maxTokens).toBeGreaterThan(8_192);
	});

	test.each([
		{ mode: "effort" as const, thinkingReserve: 0 },
		{ mode: "budget" as const, thinkingReserve: ai.ANTHROPIC_THINKING[ai.Effort.Low] },
	])("phase2 shrinks oversized inputs to fit a small context window ($mode thinking)", async ({
		mode,
		thinkingReserve,
	}) => {
		const model = createModel("small-reasoning-model", true, { maxTokens: 32_768, contextWindow: 32_768 });
		model.thinking = { mode, minLevel: ai.Effort.Low, maxLevel: ai.Effort.High };
		const fx = await createFixture(undefined, model);
		const phase2 = await runPhase2(fx, "oversized", consolidatedResponse(), "x".repeat(200_000));

		const maxTokens = phase2.options?.maxTokens ?? 0;
		expect(phase2.input).toContain("...[truncated]...");
		expect(estimateTextTokensHeuristic(phase2.input) + maxTokens + thinkingReserve).toBeLessThanOrEqual(32_768);
		expect(maxTokens).toBeGreaterThanOrEqual(8_192);
	});

	test("phase2 reports a reasoning-only response as empty text instead of a JSON parse failure", async () => {
		const fx = await createFixture(
			undefined,
			createModel("thinking-only-model", true, { maxTokens: 128_000, contextWindow: 1_000_000 }),
		);
		const thinkingOnly = createAssistantMessage("");
		thinkingOnly.content = [{ type: "thinking", thinking: "planning the rewrite" }];
		thinkingOnly.usage.output = 1_200;
		await runPhase2(fx, "thinking-only", thinkingOnly);

		await waitFor(() => {
			expect(readGlobalJob(fx)?.last_error).toBe(
				"Error: phase2 returned no text (stopReason=stop, 1200 output tokens, 1 thinking blocks)",
			);
		});
	});

	test("phase2 reports a length-truncated response as truncation and keeps prior memory", async () => {
		const fx = await createFixture(
			undefined,
			createModel("truncating-model", true, { maxTokens: 128_000, contextWindow: 1_000_000 }),
		);
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "MEMORY.md"), "prior memory");
		await writeRollout(fx, "thread-truncated");

		const truncated = createAssistantMessage('{"memory_md": "# Memory\\n\\nhalf-writ');
		truncated.stopReason = "length";
		truncated.usage.output = 64_000;
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(stage1Response("truncated"))
			.mockResolvedValueOnce(truncated);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(() => {
			const job = readGlobalJob(fx);
			expect(job?.status).toBe("error");
			expect(job?.last_error).toBe(
				"Error: phase2 output truncated at the max output token limit (64000 output tokens)",
			);
		});
		expect(await fs.readFile(path.join(memoryRoot, "MEMORY.md"), "utf8")).toBe("prior memory");
	});

	test("falls back to the most recently used model instead of registry order when no role or session model is set", async () => {
		const fx = await createFixture();
		const retiredModel = createModel("retired-model");
		const mruModel = createModel("mru-model");
		fx.session.model = undefined;
		fx.modelRegistry.getAll = vi.fn(() => [retiredModel, mruModel]);
		vi.spyOn(fx.settings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => ["openai/mru-model"],
		} as any);

		const rolloutPath = path.join(fx.sessionDir, "thread-mru.jsonl");
		const rolloutRows = [
			{ type: "session", id: "thread-mru", cwd: fx.agentDir },
			{ type: "message", message: { role: "user", content: "summarize this rollout" } },
		];
		await fs.writeFile(rolloutPath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);

		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						rollout_summary: "Rollout summary MRU",
						rollout_slug: "thread-mru-rollout",
						raw_memory: "Raw memory MRU",
					}),
				),
			)
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						memory_md: "# Memory\n\nMRU body",
						memory_summary: "MRU summary",
						skills: [],
					}),
				),
			);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(() => {
			expect(completeSpy).toHaveBeenCalled();
		});
		const usedModel = completeSpy.mock.calls[0]?.[0] as Model;
		expect(usedModel.id).toBe("mru-model");
	});

	test("local backend enqueue starts maintenance immediately for the explicit local selector", async () => {
		const fx = await createFixture({ "memory.backend": "local", "memories.enabled": false });
		const rolloutPath = path.join(fx.sessionDir, "thread-local.jsonl");
		const rolloutRows = [
			{ type: "session", id: "thread-local", cwd: fx.agentDir },
			{ type: "message", message: { role: "user", content: "persist this local memory" } },
		];
		await fs.writeFile(rolloutPath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);

		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						rollout_summary: "Local backend rollout summary",
						rollout_slug: "local-memory",
						raw_memory: "Local backend raw memory",
					}),
				),
			)
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						memory_md: "# Memory\n\nLocal backend persisted body",
						memory_summary: "Local backend persisted summary",
						skills: [],
					}),
				),
			);

		await localBackend.enqueue(fx.agentDir, fx.session.sessionManager.getCwd(), fx.session);

		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		expect(fx.settings.getCwd()).not.toBe(fx.session.sessionManager.getCwd());
		await waitFor(async () => {
			expect((await fs.readFile(path.join(memoryRoot, "memory_summary.md"), "utf8")).trim()).toBe(
				"Local backend persisted summary",
			);
			const payload = await localBackend.buildDeveloperInstructions(fx.agentDir, fx.settings, fx.session);
			expect(payload).toContain("Local backend persisted summary");
			expect(payload).not.toContain("memory://");
			expect(payload).not.toContain(memoryRoot);
		});

		expect(ai.completeSimple).toHaveBeenCalledTimes(2);
		await waitFor(() => {
			expect(fx.session.refreshBaseSystemPrompt).toHaveBeenCalledTimes(1);
		});
	});

	test("local backend enqueue keeps subagent sessions from starting local maintenance", async () => {
		const fx = await createFixture({ "memory.backend": "local" });
		fx.session.taskDepth = 1;
		const completeSimpleSpy = vi.spyOn(ai, "completeSimple");

		await localBackend.enqueue(fx.agentDir, fx.session.sessionManager.getCwd(), fx.session);
		await Bun.sleep(50);

		expect(completeSimpleSpy).not.toHaveBeenCalled();
		expect(fx.session.refreshBaseSystemPrompt).not.toHaveBeenCalled();
	});

	test("phase2 sync prunes stale summaries and preserves raw memory ordering", async () => {
		const fx = await createFixture();
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			createAssistantMessage(
				JSON.stringify({
					memory_md: "# Memory\n\nMerged",
					memory_summary: "Merged summary",
					skills: [{ name: "ops", content: "# Ops\nRunbook" }],
				}),
			),
		);

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(db, [
			{
				id: "thread-a",
				updatedAt: 100,
				rolloutPath: "/tmp/a.jsonl",
				cwd: fx.session.sessionManager.getCwd(),
				sourceKind: "cli",
			},
			{
				id: "thread-b",
				updatedAt: 200,
				rolloutPath: "/tmp/b.jsonl",
				cwd: fx.session.sessionManager.getCwd(),
				sourceKind: "cli",
			},
		]);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-a", 100, "raw-a", "summary-a", "alpha", 100);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-b", 200, "raw-b", "summary-b", "beta", 200);
		memoryStorage.enqueueGlobalWatermark(db, 200, fx.session.sessionManager.getCwd(), {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(path.join(memoryRoot, "rollout_summaries"), { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "rollout_summaries", "old.md"), "stale");

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(async () => {
			const files = await fs.readdir(path.join(memoryRoot, "rollout_summaries"));
			expect(files.includes("old.md")).toBe(false);
			expect(files).toEqual(expect.arrayContaining(["thread-a-alpha.md", "thread-b-beta.md"]));
			const raw = await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8");
			expect(raw.indexOf("## thread-b")).toBeLessThan(raw.indexOf("## thread-a"));
		});
	});

	test("phase2 empty-input cleanup removes consolidated files and skills dir", async () => {
		const fx = await createFixture();
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(path.join(memoryRoot, "skills", "legacy"), { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "MEMORY.md"), "legacy memory");
		await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), "legacy summary");
		await fs.writeFile(path.join(memoryRoot, "skills", "legacy", "SKILL.md"), "legacy skill");

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.enqueueGlobalWatermark(db, 300, fx.session.sessionManager.getCwd(), {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(async () => {
			expect(await Bun.file(path.join(memoryRoot, "MEMORY.md")).exists()).toBe(false);
			expect(await Bun.file(path.join(memoryRoot, "memory_summary.md")).exists()).toBe(false);
			expect(await Bun.file(path.join(memoryRoot, "skills")).exists()).toBe(false);
			expect((await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8")).trim()).toBe(
				"# Raw Memories\n\nNo raw memories yet.",
			);
		});
	});
});

describe("buildMemoryToolDeveloperInstructions", () => {
	let savedXdgData: string | undefined;
	let savedXdgState: string | undefined;

	beforeEach(() => {
		savedXdgData = process.env.XDG_DATA_HOME;
		savedXdgState = process.env.XDG_STATE_HOME;
		process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
		process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.env.XDG_DATA_HOME = savedXdgData;
		process.env.XDG_STATE_HOME = savedXdgState;
		for (const dir of createdDirs) {
			await fs.rm(dir, { recursive: true, force: true });
		}
		createdDirs.clear();
	});

	test("returns undefined when local memory is disabled", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({ "memory.backend": "off" });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, settings)).toBeUndefined();
	});

	test("renders unconfirmed guidance for missing or empty local summaries", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({ "memory.backend": "local" });

		const missingPayload = await buildMemoryToolDeveloperInstructions(agentDir, settings);
		expect(missingPayload).toBeDefined();
		expect(missingPayload).toContain("no confirmed memory payload");
		expect(missingPayload).toContain("Do not claim");
		expect(missingPayload).not.toContain("memory://");
		expect(missingPayload).not.toContain(agentDir);

		const memoryRoot = getMemoryRoot(agentDir, settings.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), "   \n\t\n");
		const emptyPayload = await buildMemoryToolDeveloperInstructions(agentDir, settings);
		expect(emptyPayload).toBeDefined();
		expect(emptyPayload).toContain("durable memory is not confirmed");
		expect(emptyPayload).not.toContain(memoryRoot);
	});

	test("renders payload with truncation for non-empty summary", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({
			"memory.backend": "local",
			"memories.summaryInjectionTokenLimit": 8,
		});
		const memoryRoot = getMemoryRoot(agentDir, settings.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(
			path.join(memoryRoot, "memory_summary.md"),
			`${"A".repeat(120)}\n${"B".repeat(120)}\n${"C".repeat(120)}`,
		);

		const payload = await buildMemoryToolDeveloperInstructions(agentDir, settings);
		expect(payload).toBeDefined();
		expect(payload).not.toContain("memory://");
		expect(payload).not.toContain(memoryRoot);
		expect(payload).toContain("...[truncated]...");
	});
});
