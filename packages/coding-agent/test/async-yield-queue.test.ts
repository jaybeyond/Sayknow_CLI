import { afterEach, describe, expect, test } from "bun:test";
import type { AgentMessage } from "@sayknow-cli/agent-core";
import { type AsyncJob, AsyncJobManager } from "@sayknow-cli/coding-agent/async";
import type { CustomMessage } from "@sayknow-cli/coding-agent/session/messages";
import {
	DEFAULT_IDLE_FLUSH_DELAY_MS,
	IDLE_ASYNC_COALESCE_DELAY_MS,
	resolveIdleAsyncCoalesceDelayMs,
	YieldQueue,
} from "@sayknow-cli/coding-agent/session/yield-queue";
import type { ToolSession } from "@sayknow-cli/coding-agent/tools";
import { JobTool } from "@sayknow-cli/coding-agent/tools/job";

type AsyncEntry = {
	jobId: string;
	result: string;
	job: AsyncJob | undefined;
	durationMs: number | undefined;
};

type AsyncDetails = {
	jobs: Array<{
		jobId: string;
		type?: "bash" | "task";
		label?: string;
		durationMs?: number;
	}>;
};

function buildAsyncMessage(entries: AsyncEntry[]): CustomMessage<AsyncDetails> | null {
	if (entries.length === 0) return null;
	return {
		role: "custom",
		customType: "async-result",
		content: entries.map(entry => entry.result).join("\n"),
		display: true,
		attribution: "agent",
		details: {
			jobs: entries.map(entry => ({
				jobId: entry.jobId,
				type: entry.job?.type,
				label: entry.job?.label,
				durationMs: entry.durationMs,
			})),
		},
		timestamp: 0,
	};
}

function asyncDetails(message: AgentMessage): AsyncDetails {
	if (message.role !== "custom") throw new Error(`Expected custom message, got ${message.role}`);
	return (message as CustomMessage<AsyncDetails>).details ?? { jobs: [] };
}

function createToolSession(): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings: {
			get: (key: string) => (key === "async.pollWaitDuration" ? "5s" : undefined),
		},
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getAgentId: () => null,
	} as unknown as ToolSession;
}

function createHarness(initialStreaming: boolean) {
	let streaming = initialStreaming;
	const followUps: AgentMessage[] = [];
	const prompts: AgentMessage[][] = [];
	const scheduledFlushes: Array<() => Promise<void>> = [];
	const queue = new YieldQueue({
		isStreaming: () => streaming,
		injectStreaming: message => {
			followUps.push(message);
		},
		injectIdle: async messages => {
			prompts.push(messages);
		},
		scheduleIdleFlush: run => {
			scheduledFlushes.push(run);
		},
	});
	let manager!: AsyncJobManager;
	queue.register<AsyncEntry>("async-result", {
		isStale: entry => manager.isDeliverySuppressed(entry.jobId),
		build: buildAsyncMessage,
	});
	manager = new AsyncJobManager({
		onJobComplete: (jobId, result, job) => {
			if (manager.isDeliverySuppressed(jobId)) return;
			queue.enqueue<AsyncEntry>("async-result", {
				jobId,
				result,
				job,
				durationMs: job ? Math.max(0, Date.now() - job.startTime) : undefined,
			});
		},
	});
	AsyncJobManager.setInstance(manager);
	return {
		manager,
		queue,
		followUps,
		prompts,
		scheduledFlushes,
		setStreaming: (value: boolean) => {
			streaming = value;
		},
	};
}

async function waitUntil(predicate: () => boolean, message: string): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(message);
		await Bun.sleep(5);
	}
}

afterEach(async () => {
	const manager = AsyncJobManager.instance();
	if (manager) {
		await manager.dispose({ timeoutMs: 200 });
	}
	AsyncJobManager.resetForTests();
});

describe("async result yield queue delivery", () => {
	test("job poll acknowledgement suppresses already staged completion", async () => {
		const harness = createHarness(true);
		const jobId = harness.manager.register("bash", "race job", async () => "inline result");

		await harness.manager.waitForAll();
		await waitUntil(() => harness.queue.has("async-result"), "Timed out waiting for staged async result");

		const tool = new JobTool(createToolSession());
		const result = await tool.execute("tool-call", { poll: [jobId] });
		expect(result.details?.jobs.find(job => job.id === jobId)?.status).toBe("completed");

		await harness.queue.flush("streaming");

		expect(harness.followUps).toHaveLength(0);
	});

	test("multiple completions in one yield window become one follow-up", async () => {
		const harness = createHarness(true);
		const firstJobId = harness.manager.register("bash", "first", async () => "first result");
		const secondJobId = harness.manager.register("task", "second", async () => "second result");

		await harness.manager.waitForAll();
		expect(await harness.manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);
		await harness.queue.flush("streaming");

		expect(harness.followUps).toHaveLength(1);
		const deliveredIds = asyncDetails(harness.followUps[0]!)
			.jobs.map(job => job.jobId)
			.sort();
		expect(deliveredIds).toEqual([firstJobId, secondJobId].sort());
	});

	test("idle completion prompts once after scheduled idle flush", async () => {
		const harness = createHarness(false);
		const jobId = harness.manager.register("bash", "idle job", async () => "idle result");

		await harness.manager.waitForAll();
		expect(await harness.manager.drainDeliveries({ timeoutMs: 2_000 })).toBe(true);

		expect(harness.scheduledFlushes).toHaveLength(1);
		expect(harness.prompts).toHaveLength(0);
		await harness.scheduledFlushes[0]!();

		expect(harness.prompts).toHaveLength(1);
		expect(harness.prompts[0]).toHaveLength(1);
		expect(asyncDetails(harness.prompts[0]![0]!).jobs.map(job => job.jobId)).toEqual([jobId]);
	});

	test("resolveIdleAsyncCoalesceDelayMs coalesces only when sibling async work is active or queued", () => {
		expect(
			resolveIdleAsyncCoalesceDelayMs({
				hasAsyncResult: false,
				queuedDeliveries: 3,
				otherRunningNonMonitorJobs: 2,
			}),
		).toBe(DEFAULT_IDLE_FLUSH_DELAY_MS);

		expect(
			resolveIdleAsyncCoalesceDelayMs({
				hasAsyncResult: true,
				queuedDeliveries: 1,
				otherRunningNonMonitorJobs: 0,
			}),
		).toBe(DEFAULT_IDLE_FLUSH_DELAY_MS);

		expect(
			resolveIdleAsyncCoalesceDelayMs({
				hasAsyncResult: true,
				queuedDeliveries: 2,
				otherRunningNonMonitorJobs: 0,
			}),
		).toBe(IDLE_ASYNC_COALESCE_DELAY_MS);

		expect(
			resolveIdleAsyncCoalesceDelayMs({
				hasAsyncResult: true,
				queuedDeliveries: 1,
				otherRunningNonMonitorJobs: 1,
			}),
		).toBe(IDLE_ASYNC_COALESCE_DELAY_MS);
	});

	test("parallel idle completions finishing within the coalesce window merge into one prompt turn", async () => {
		const prompts: AgentMessage[][] = [];
		const timers: NodeJS.Timeout[] = [];
		let manager!: AsyncJobManager;
		const queue = new YieldQueue({
			isStreaming: () => false,
			injectStreaming: () => {},
			injectIdle: async messages => {
				prompts.push(messages);
			},
			scheduleIdleFlush: run => {
				const delayMs = resolveIdleAsyncCoalesceDelayMs({
					hasAsyncResult: queue.has("async-result"),
					queuedDeliveries: manager.getDeliveryState().queued,
					otherRunningNonMonitorJobs: manager.getRunningJobs().filter(job => !job.metadata?.monitor).length,
				});
				timers.push(
					setTimeout(() => {
						void (async () => {
							if (queue.has("async-result") && manager.hasPendingDeliveries()) {
								await manager.drainDeliveries({ timeoutMs: 250 });
							}
							await run();
						})();
					}, delayMs),
				);
			},
		});
		queue.register<AsyncEntry>("async-result", {
			isStale: entry => manager.isDeliverySuppressed(entry.jobId),
			build: buildAsyncMessage,
		});
		manager = new AsyncJobManager({
			onJobComplete: async (jobId, result, job) => {
				// Simulate async spill formatting delay that previously outran the 1ms flush.
				await Bun.sleep(15);
				if (manager.isDeliverySuppressed(jobId)) return;
				queue.enqueue<AsyncEntry>("async-result", {
					jobId,
					result,
					job,
					durationMs: job ? Math.max(0, Date.now() - job.startTime) : undefined,
				});
			},
		});
		AsyncJobManager.setInstance(manager);

		try {
			const jobA = manager.register("task", "worker-a", async () => {
				await Bun.sleep(10);
				return "done a";
			});
			const jobB = manager.register("task", "worker-b", async () => {
				await Bun.sleep(40);
				return "done b";
			});

			await waitUntil(() => prompts.length > 0, "Timed out waiting for coalesced idle prompt");
			await Bun.sleep(60);

			expect(prompts).toHaveLength(1);
			const deliveredIds = asyncDetails(prompts[0]![0]!)
				.jobs.map(job => job.jobId)
				.sort();
			expect(deliveredIds).toEqual([jobA, jobB].sort());
		} finally {
			for (const timer of timers) clearTimeout(timer);
		}
	});
});
