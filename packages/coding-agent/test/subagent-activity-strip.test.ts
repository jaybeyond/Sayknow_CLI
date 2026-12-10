import { describe, expect, test, vi } from "bun:test";
import { SubagentActivityStripComponent } from "../src/modes/components/subagent-activity-strip";
import { type ObservableSession, SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { initTheme } from "../src/modes/theme/theme";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";

function stripAnsi(value: string): string {
	return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

function session(id: string, label: string, contextTokens?: number, contextWindow?: number): ObservableSession {
	return {
		id,
		kind: "subagent",
		label,
		status: "active",
		lastUpdate: 1,
		progress:
			contextTokens === undefined || contextWindow === undefined
				? undefined
				: ({ contextTokens, contextWindow } as ObservableSession["progress"]),
	};
}

describe("SubagentActivityStripComponent", () => {
	test("limits active rows and does not report context usage as task progress", async () => {
		await initTheme();
		const sessions = [
			session("one", "한글 작업", 50, 200),
			session("two", "second\u001b[31m task"),
			session("three", "third task"),
			session("four", "fourth task"),
			{ ...session("done", "completed task"), status: "completed" as const },
		];
		const registry = { getSessions: () => sessions } as Pick<SessionObserverRegistry, "getSessions">;
		const lines = new SubagentActivityStripComponent(registry).render(80).map(stripAnsi);

		expect(lines).toEqual(["  ◌ 한글 작업 running", "  ◌ second task running", "  +2 more active subagents"]);
	});

	test("ignores progress from another owner and removes the row on pause without waiting", async () => {
		await initTheme();
		const registry = new SessionObserverRegistry();
		const bus = new EventBus();
		registry.subscribeToEventBus(bus);
		try {
			const strip = new SubagentActivityStripComponent(registry);
			const binding = { ownerId: "mine", subagentId: "worker", executionId: "run" };
			const lifecycle = {
				id: "worker",
				index: 0,
				agent: "planner",
				description: "계획",
				executionIdentity: binding,
			};
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...lifecycle, status: "started" });
			expect(strip.update(77)).toBe(true);
			bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				executionIdentity: { ...binding, ownerId: "other" },
				progress: { id: "worker", currentTool: "foreign", status: "running" },
			});
			expect(strip.update(77)).toBe(false);
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...lifecycle, status: "paused" });
			expect(strip.update(77)).toBe(true);
			expect(strip.render(77)).toEqual([]);
		} finally {
			registry.dispose();
		}
	});

	test("flushes a continuous burst at the first deadline and skips unchanged rows", async () => {
		await initTheme();
		const registry = new SessionObserverRegistry();
		const bus = new EventBus();
		const strip = new SubagentActivityStripComponent(registry);
		const rendered: string[][] = [];
		const unsubscribe = registry.onChange(() => {
			if (strip.update(80)) rendered.push(strip.render(80).map(stripAnsi));
		});
		registry.subscribeToEventBus(bus);
		const lifecycle = { id: "worker", index: 0, agent: "planner", description: "계획" };
		const update = (currentTool: string) =>
			bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				...lifecycle,
				progress: { id: lifecycle.id, currentTool, status: "running", durationMs: 0 },
			});
		vi.useFakeTimers();
		try {
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...lifecycle, status: "started" });
			update("first");
			for (let i = 1; i <= 4; i++) {
				vi.advanceTimersByTime(50);
				update(`tool-${i}`);
			}
			vi.advanceTimersByTime(49);
			expect(rendered).toEqual([["  ◌ 계획 running"]]);
			vi.advanceTimersByTime(1);
			expect(rendered.at(-1)).toEqual(["  ◌ 계획 running · tool-4 · 0s"]);
			update("tool-4");
			vi.advanceTimersByTime(250);
			expect(rendered).toHaveLength(2);
			update("pending-render");
			bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { ...lifecycle, status: "completed" });
			expect(rendered.at(-1)).toEqual([]);
			vi.advanceTimersByTime(250);
			expect(rendered).toHaveLength(3);
		} finally {
			unsubscribe();
			registry.dispose();
			vi.useRealTimers();
		}
	});
});
