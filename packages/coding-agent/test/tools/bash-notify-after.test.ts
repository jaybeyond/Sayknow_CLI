import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { BashTool } from "../../src/tools/bash";
import type { ToolSession } from "../../src/tools/index";

interface NotificationRecord {
	customType: string;
	content: string;
	details?: Record<string, unknown>;
}

function createSession(settings: Settings, notifications: NotificationRecord[]): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getSessionId: () => "bash-notify-after-session",
		getAgentId: () => "0-BashNotifyTest",
		steer: (msg: NotificationRecord) => notifications.push(msg),
		sendCustomMessage: async (msg: NotificationRecord) => {
			notifications.push(msg);
		},
		allocateOutputArtifact: async () => ({}),
	} as unknown as ToolSession;
}

describe("BashTool notify_after", () => {
	const previousInstance = AsyncJobManager.instance();
	let manager: AsyncJobManager;
	let completedJobs: string[];
	let settings: Settings;

	beforeEach(async () => {
		completedJobs = [];
		settings = Settings.isolated({ "async.enabled": true });
		manager = new AsyncJobManager({
			onJobComplete: async jobId => {
				completedJobs.push(jobId);
			},
		});
		AsyncJobManager.setInstance(manager);
	});

	afterEach(async () => {
		await manager.dispose({ timeoutMs: 500 });
		AsyncJobManager.setInstance(previousInstance);
	});

	it("emits a one-shot progress notification without killing the running background command", async () => {
		const notifications: NotificationRecord[] = [];
		const tool = new BashTool(createSession(settings, notifications));
		const start = await tool.execute("call-1", {
			command: "printf 'step-1\\n'; sleep 0.25; printf 'step-2-done\\n'",
			async: true,
			timeout: 30,
			notify_after: 0.08,
		});
		const jobId = start.details?.async?.jobId;
		expect(jobId).toBeDefined();

		await manager.waitForAll();

		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.customType).toBe("task-notification");
		expect(notifications[0]?.details).toMatchObject({
			taskId: jobId,
			kind: "bash-heartbeat",
			stillRunning: true,
		});
		expect(notifications[0]?.content).toContain("process was NOT killed");
		expect(notifications[0]?.content).toContain("step-1");
		expect(completedJobs).toContain(jobId!);
		expect(manager.getJob(jobId!)?.status).toBe("completed");
		expect(manager.getJob(jobId!)?.resultText).toContain("step-2-done");
	});

	it("cancels notify_after cleanly when the command finishes before the threshold", async () => {
		const notifications: NotificationRecord[] = [];
		const tool = new BashTool(createSession(settings, notifications));
		await tool.execute("call-2", {
			command: "printf 'fast\\n'",
			async: true,
			timeout: 30,
			notify_after: 0.3,
		});
		await manager.waitForAll();
		await Bun.sleep(350);

		expect(notifications).toHaveLength(0);
	});

	it("does not emit a background progress notification while still running in the foreground", async () => {
		const notifications: NotificationRecord[] = [];
		const fgSettings = Settings.isolated({
			"async.enabled": true,
			"bash.autoBackground.enabled": false,
		});
		const tool = new BashTool(createSession(fgSettings, notifications));
		const result = await tool.execute("call-fg", {
			command: "printf 'fg-start\\n'; sleep 0.2; printf 'fg-done\\n'",
			timeout: 30,
			notify_after: 0.05,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("fg-done");
		expect(notifications).toHaveLength(0);
	});

	it("rejects out-of-range notify_after values", async () => {
		const notifications: NotificationRecord[] = [];
		const tool = new BashTool(createSession(settings, notifications));
		await expect(
			tool.execute("call-3", {
				command: "printf 'x\\n'",
				async: true,
				notify_after: 4000,
			}),
		).rejects.toThrow(/notify_after must be between/);
	});
});
