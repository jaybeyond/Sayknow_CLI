import { describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@sayknow-cli/ai";
import type { AntigravityToolActivity } from "@sayknow-cli/coding-agent/antigravity/acp-runtime";
import type { Rule } from "@sayknow-cli/coding-agent/capability/rule";
import {
	ACTIVITY_FEED_VISIBLE,
	ActivityLedger,
	type FeedRow,
	INITIAL_ACTIVITY_STATE,
	reduceActivity,
	selectFeedRows,
} from "@sayknow-cli/coding-agent/modes/activity/activity-ledger";
import type { ActivityName } from "@sayknow-cli/coding-agent/modes/activity/station-classifier";
import type { AgentSessionEvent } from "@sayknow-cli/coding-agent/session/agent-session";

const CANARY = "CANARY_7f3a9c";

function assistant(model: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: `reply ${CANARY}` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
		...overrides,
	};
}

const start = (toolCallId: string, toolName: string, args: Record<string, unknown> = {}): AgentSessionEvent => ({
	type: "tool_execution_start",
	toolCallId,
	toolName,
	args,
});

const end = (
	toolCallId: string,
	toolName: string,
	options: { isError?: boolean; asyncState?: string; output?: string } = {},
): AgentSessionEvent => ({
	type: "tool_execution_end",
	toolCallId,
	toolName,
	isError: options.isError,
	result: {
		content: [{ type: "text", text: options.output ?? "ok" }],
		details: options.asyncState ? { async: { state: options.asyncState } } : undefined,
	},
});

const update = (toolCallId: string, toolName: string, asyncState: string): AgentSessionEvent => ({
	type: "tool_execution_update",
	toolCallId,
	toolName,
	args: {},
	partialResult: { content: [{ type: "text", text: "progress" }], details: { async: { state: asyncState } } },
});

const userMessage = (synthetic = false): AgentSessionEvent => ({
	type: "message_start",
	message: { role: "user", content: `hello ${CANARY}`, synthetic, timestamp: 2 },
});

const hookMessage = (customType: string, timestamp: number): AgentSessionEvent => ({
	type: "message_start",
	message: { role: "hookMessage", customType, content: `hook ${CANARY}`, display: true, timestamp },
});

const rule = (name: string): Rule => ({
	name,
	path: `/secret/${CANARY}/rules/${name}.md`,
	content: `body ${CANARY}`,
	_source: { provider: "test", providerName: "test", path: `/secret/${CANARY}`, level: "project" },
});

function ledgerWith(...events: AgentSessionEvent[]): ActivityLedger {
	const ledger = new ActivityLedger();
	for (const event of events) ledger.applySessionEvent(event);
	return ledger;
}

describe("ActivityLedger tool calls", () => {
	test("start/end pairing keeps the start classification and counts once", () => {
		const ledger = ledgerWith(start("c1", "read", { path: "https://example.com/x" }));
		expect(ledger.snapshot().stations.network).toMatchObject({ running: 1, total: 1, concurrency: 1 });
		expect(ledger.snapshot().now).toEqual({ station: "network", name: "read" as ActivityName, more: 0 });

		ledger.applySessionEvent(end("c1", "read"));
		const snapshot = ledger.snapshot();
		expect(snapshot.stations.network).toMatchObject({ running: 0, total: 1, errors: 0 });
		expect(snapshot.stations.files.total).toBe(0);
		expect(snapshot.now).toBeUndefined();
		expect(snapshot.feed).toEqual([{ kind: "done", station: "network", name: "read", folded: 0 }] as FeedRow[]);
	});

	test("end without start records a completion; duplicate end is ignored", () => {
		const ledger = ledgerWith(end("c1", "edit", { isError: true }));
		expect(ledger.snapshot().stations.files).toMatchObject({ running: 0, total: 1, errors: 1 });
		const epoch = ledger.mutationEpoch;
		ledger.applySessionEvent(end("c1", "edit", { isError: true }));
		expect(ledger.mutationEpoch).toBe(epoch);
		expect(ledger.snapshot().stations.files).toMatchObject({ total: 1, errors: 1 });
	});

	test("duplicate end after a paired run and restart of an ended id are ignored", () => {
		const ledger = ledgerWith(start("c1", "bash", { command: "bun test" }), end("c1", "bash"));
		const epoch = ledger.mutationEpoch;
		ledger.applySessionEvent(end("c1", "bash"));
		ledger.applySessionEvent(start("c1", "bash", { command: "bun test" }));
		expect(ledger.mutationEpoch).toBe(epoch);
		expect(ledger.snapshot().stations.shell).toMatchObject({ running: 0, total: 1 });
	});

	test("concurrent calls in one station report concurrency", () => {
		const ledger = ledgerWith(start("a", "bash"), start("b", "eval"), start("c", "job"));
		expect(ledger.snapshot().stations.shell).toMatchObject({ running: 3, concurrency: 3, total: 3 });
		expect(ledger.snapshot().runningCount).toBe(3);
		expect(ledger.snapshot().now).toEqual({ station: "shell", name: "job" as ActivityName, more: 2 });
	});

	test("Agents concurrency is max(running agent calls, active subagents)", () => {
		const ledger = ledgerWith(start("t1", "task"));
		ledger.setActiveSubagentCount(3);
		expect(ledger.snapshot().stations.agents).toMatchObject({ running: 1, concurrency: 3 });
		ledger.setActiveSubagentCount(0);
		expect(ledger.snapshot().stations.agents.concurrency).toBe(1);
		const epoch = ledger.mutationEpoch;
		ledger.setActiveSubagentCount(0);
		expect(ledger.mutationEpoch).toBe(epoch);
	});

	test("failures persist until a non-synthetic user message clears them", () => {
		const ledger = ledgerWith(start("a", "bash"), end("a", "bash", { isError: true }));
		expect(ledger.snapshot().stations.shell.errors).toBe(1);
		ledger.applySessionEvent(userMessage(true));
		expect(ledger.snapshot().stations.shell.errors).toBe(1);
		expect(ledger.snapshot().stations.you.total).toBe(0);
		ledger.applySessionEvent(userMessage());
		const snapshot = ledger.snapshot();
		expect(snapshot.stations.shell).toMatchObject({ errors: 0, total: 1 });
		expect(snapshot.stations.you.total).toBe(1);
		expect(snapshot.feed.map(row => row.kind)).toEqual(["failed", "done"]);
	});

	test("background calls keep running after end until update reports a final state", () => {
		const ledger = ledgerWith(start("bg", "task"), end("bg", "task", { asyncState: "running" }));
		expect(ledger.snapshot().stations.agents.running).toBe(1);

		ledger.applySessionEvent({ type: "agent_end", messages: [] });
		expect(ledger.snapshot().stations.agents.running).toBe(1);

		ledger.applySessionEvent(update("bg", "task", "running"));
		expect(ledger.snapshot().stations.agents.running).toBe(1);

		ledger.applySessionEvent(update("bg", "task", "failed"));
		expect(ledger.snapshot().stations.agents).toMatchObject({ running: 0, total: 1, errors: 1 });
		ledger.applySessionEvent(end("bg", "task"));
		expect(ledger.snapshot().stations.agents.total).toBe(1);
	});

	test("agent_end clears non-background runs and model streaming without feed rows", () => {
		const ledger = ledgerWith(
			{ type: "message_start", message: assistant("anthropic/claude-sonnet-4-5") },
			start("a", "read", { path: "src/x.ts" }),
			start("bg", "bash"),
			end("bg", "bash", { asyncState: "running" }),
		);
		expect(ledger.snapshot().stations.model.running).toBe(1);
		ledger.applySessionEvent({ type: "agent_end", messages: [] });
		const snapshot = ledger.snapshot();
		expect(snapshot.stations.files).toMatchObject({ running: 0, total: 1 });
		expect(snapshot.stations.shell.running).toBe(1);
		expect(snapshot.model.streaming).toBe(false);
		expect(snapshot.feed).toEqual([{ kind: "running", station: "shell", name: "bash", folded: 0 }] as FeedRow[]);
		// A late end for a cleared call is not double counted.
		ledger.applySessionEvent(end("a", "read"));
		expect(ledger.snapshot().stations.files.total).toBe(1);
	});

	test("late ends after agent_end are consumed once even after many newer ends", () => {
		const ledger = new ActivityLedger();
		for (let i = 0; i < 200; i++) ledger.applySessionEvent(start(`a${i}`, "bash"));
		ledger.applySessionEvent({ type: "agent_end", messages: [] });
		for (let i = 0; i < 300; i++) {
			ledger.applySessionEvent(start(`b${i}`, "bash"));
			ledger.applySessionEvent(end(`b${i}`, "bash"));
		}
		for (let i = 0; i < 200; i++) ledger.applySessionEvent(end(`a${i}`, "bash"));
		for (let i = 0; i < 200; i++) ledger.applySessionEvent(end(`a${i}`, "bash"));
		expect(ledger.snapshot().stations.shell.total).toBe(500);
	});

	test("running calls are capped at 256; over-cap calls are counted once when they end", () => {
		const ledger = new ActivityLedger();
		for (let i = 0; i < 300; i++) ledger.applySessionEvent(start(`c${i}`, "bash"));
		expect(ledger.snapshot().runningCount).toBe(256);
		expect(ledger.snapshot().stations.shell.total).toBe(256);
		for (let i = 299; i >= 0; i--) ledger.applySessionEvent(end(`c${i}`, "bash"));
		expect(ledger.snapshot().runningCount).toBe(0);
		expect(ledger.snapshot().stations.shell.total).toBe(300);
	});
});

describe("ActivityLedger model, hooks, rules", () => {
	test("model change emits one row with provider stripped; same model emits none", () => {
		const ledger = ledgerWith(
			{ type: "message_start", message: assistant("anthropic/claude-sonnet-4-5") },
			{ type: "message_end", message: assistant("anthropic/claude-sonnet-4-5") },
			{ type: "message_start", message: assistant("anthropic/claude-sonnet-4-5") },
			{ type: "message_end", message: assistant("anthropic/claude-sonnet-4-5") },
		);
		expect(ledger.snapshot().feed).toEqual([]);
		expect(ledger.snapshot().stations.model).toMatchObject({ total: 2, running: 0 });

		ledger.applySessionEvent({ type: "message_start", message: assistant("openrouter/openai/gpt-5.1") });
		ledger.applySessionEvent({ type: "message_end", message: assistant("openrouter/openai/gpt-5.1") });
		const epoch = ledger.mutationEpoch;
		ledger.applySessionEvent({ type: "message_end", message: assistant("openrouter/openai/gpt-5.1") });
		expect(ledger.mutationEpoch).toBe(epoch);
		expect(ledger.snapshot().feed).toEqual([
			{ kind: "model-change", station: "model", name: "gpt-5.1", previousName: "claude-sonnet-4-5", folded: 0 },
		] as FeedRow[]);
	});

	test("model IDs up to 64 characters stay distinct, so a switch between long IDs still emits a row", () => {
		const sonnet = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
		const opus = "us.anthropic.claude-opus-4-1-20250805-v1:0";
		const ledger = ledgerWith(
			{ type: "message_start", message: assistant(`amazon-bedrock/${sonnet}`) },
			{ type: "message_end", message: assistant(`amazon-bedrock/${sonnet}`) },
			{ type: "message_start", message: assistant(`amazon-bedrock/${opus}`) },
			{ type: "message_end", message: assistant(`amazon-bedrock/${opus}`) },
			{ type: "message_start", message: assistant(`m\\${"a".repeat(64)}`) },
			{ type: "message_end", message: assistant(`m\\${"a".repeat(64)}`) },
		);
		expect(ledger.snapshot().feed).toEqual([
			{ kind: "model-change", station: "model", name: opus, previousName: sonnet, folded: 0 },
			{ kind: "model-change", station: "model", name: "a".repeat(64), previousName: opus, folded: 0 },
		] as FeedRow[]);
		ledger.applySessionEvent({ type: "message_end", message: assistant("Llama-3.3+(3.1v3.3)-70B-Hanami-x1") });
		expect(ledger.snapshot().feed.at(-1)?.name).toBe("model" as ActivityName);
		ledger.applySessionEvent({ type: "message_end", message: assistant(`m/${"b".repeat(65)}`) });
		expect(ledger.snapshot().feed.at(-1)?.name).toBe("model" as ActivityName);
		expect(ledger.snapshot().feed).toHaveLength(3);
	});

	test("an escape sequence cannot hide a model ID separator and join a directory into the name", () => {
		for (const model of [`${CANARY}\x1b/x`, `${CANARY}\x1b[/llama`, `${CANARY}\x1b]8;;/z`, `${CANARY}\x1b\\x.gguf`]) {
			const ledger = ledgerWith(
				{ type: "message_end", message: assistant("claude-opus-4-6") },
				{ type: "message_end", message: assistant(model) },
			);
			expect(JSON.stringify(ledger.snapshot())).not.toContain(CANARY);
		}
	});

	test("compaction and retry rows land on Model without adding to its total", () => {
		const ledger = ledgerWith({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		expect(ledger.snapshot().stations.model.running).toBe(1);
		ledger.applySessionEvent({
			type: "auto_compaction_end",
			action: "context-full",
			result: undefined,
			aborted: false,
			willRetry: false,
			errorMessage: `failed ${CANARY}`,
		});
		ledger.applySessionEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 10,
			errorMessage: `429 ${CANARY}`,
		});
		const snapshot = ledger.snapshot();
		expect(snapshot.stations.model).toMatchObject({ running: 0, total: 0, errors: 1 });
		expect(snapshot.feed.map((row): string[] => [row.kind, row.name])).toEqual([
			["failed", "compaction"],
			["done", "retry"],
		]);
	});

	test("with no tool call running, the now row shows the model's own work instead of idle", () => {
		const ledger = ledgerWith({ type: "message_start", message: assistant("anthropic/claude-sonnet-4-5") });
		expect(ledger.snapshot().now).toEqual({ station: "model", name: "request" as ActivityName, more: 0 });
		ledger.applySessionEvent(start("c1", "read"));
		expect(ledger.snapshot().now).toMatchObject({ station: "files", more: 0 });
		ledger.applySessionEvent(end("c1", "read"));
		ledger.applySessionEvent({ type: "message_end", message: assistant("anthropic/claude-sonnet-4-5") });
		expect(ledger.snapshot().now).toBeUndefined();
		ledger.applySessionEvent({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		expect(ledger.snapshot().now).toEqual({ station: "model", name: "compaction" as ActivityName, more: 0 });
		ledger.applySessionEvent({
			type: "auto_compaction_end",
			action: "context-full",
			result: undefined,
			aborted: false,
			willRetry: false,
		});
		expect(ledger.snapshot().now).toBeUndefined();
	});

	test("duplicate hook signatures are ignored; custom types normalize", () => {
		const ledger = ledgerWith(hookMessage("lint-hook", 5), hookMessage("lint-hook", 5), hookMessage("lint-hook", 6));
		expect(ledger.snapshot().stations.hooks.total).toBe(2);
		ledger.applySessionEvent(hookMessage(`bad name ${CANARY}`, 7));
		expect(ledger.snapshot().feed.at(-1)).toMatchObject({ station: "hooks", name: "hook", folded: 2 });
	});

	test("hook signatures are capped at 64 (oldest forgotten)", () => {
		const ledger = new ActivityLedger();
		for (let i = 0; i < 65; i++) ledger.applySessionEvent(hookMessage("h", i));
		ledger.applySessionEvent(hookMessage("h", 64));
		expect(ledger.snapshot().stations.hooks.total).toBe(65);
		ledger.applySessionEvent(hookMessage("h", 0));
		expect(ledger.snapshot().stations.hooks.total).toBe(66);
	});

	test("stream rules count once per rule under Hooks", () => {
		const ledger = ledgerWith({ type: "stream_rule_triggered", rules: [rule("no-console"), rule("검사")] });
		expect(ledger.snapshot().stations.hooks.total).toBe(2);
		expect(ledger.snapshot().feed).toEqual([
			{ kind: "done", station: "hooks", name: "rule", folded: 1 },
		] as FeedRow[]);
	});
});

describe("ActivityLedger Antigravity", () => {
	const activity = (overrides: Partial<AntigravityToolActivity>): AntigravityToolActivity => ({
		toolCallId: "ag-1",
		title: "SKC:read(src/index.ts)",
		status: "completed",
		...overrides,
	});

	test("completed/failed count once per toolCallId; allow is ignored; deny fails once", () => {
		const ledger = new ActivityLedger();
		ledger.applyAntigravityActivity(activity({ title: "Auto-reviewed allow: SKC:read(x)" }));
		expect(ledger.mutationEpoch).toBe(0);
		ledger.applyAntigravityActivity(activity({}));
		ledger.applyAntigravityActivity(activity({ status: "failed" }));
		expect(ledger.snapshot().stations.files).toMatchObject({ total: 1, errors: 0 });

		ledger.applyAntigravityActivity(
			activity({ toolCallId: "ag-2", title: "Auto-reviewed deny: SKC:bash(rm -rf /)" }),
		);
		ledger.applyAntigravityActivity(activity({ toolCallId: "ag-2", title: "SKC:bash(rm -rf /)", status: "failed" }));
		expect(ledger.snapshot().feed.at(-1)).toEqual({
			kind: "failed",
			station: "files",
			name: "denied",
			folded: 0,
		} as FeedRow);
		expect(ledger.snapshot().stations.files).toMatchObject({ total: 2, errors: 1 });
	});

	test("agent_start and reset forget toolCallIds", () => {
		const ledger = new ActivityLedger();
		ledger.applyAntigravityActivity(activity({ toolCallId: "skc-acp-exec-1", title: "SKC:execute" }));
		ledger.applySessionEvent({ type: "agent_start" });
		ledger.applyAntigravityActivity(activity({ toolCallId: "skc-acp-exec-1", title: "SKC:execute" }));
		expect(ledger.snapshot().stations.shell.total).toBe(2);
	});

	test("Antigravity ids are capped at 256", () => {
		const ledger = new ActivityLedger();
		for (let i = 0; i < 257; i++) ledger.applyAntigravityActivity(activity({ toolCallId: `ag-${i}` }));
		ledger.applyAntigravityActivity(activity({ toolCallId: "ag-256" }));
		expect(ledger.snapshot().stations.files.total).toBe(257);
		ledger.applyAntigravityActivity(activity({ toolCallId: "ag-0" }));
		expect(ledger.snapshot().stations.files.total).toBe(258);
	});
});

describe("feed folding and selection", () => {
	test("three consecutive completions of one station fold into one +2 row; failures never fold", () => {
		const ledger = ledgerWith(
			end("a", "read"),
			end("b", "edit"),
			end("c", "write"),
			end("d", "bash", { isError: true }),
			end("e", "bash", { isError: true }),
		);
		expect(ledger.snapshot().feed).toEqual([
			{ kind: "done", station: "files", name: "write", folded: 2 },
			{ kind: "failed", station: "shell", name: "bash", folded: 0 },
			{ kind: "failed", station: "shell", name: "bash", folded: 0 },
		] as FeedRow[]);
	});

	test("running rows are not pushed out by later completions", () => {
		const ledger = ledgerWith(start("long", "browser"));
		for (let i = 0; i < 40; i++) ledger.applySessionEvent(end(`x${i}`, i % 2 === 0 ? "read" : "bash"));
		const feed = ledger.snapshot().feed;
		expect(feed).toHaveLength(ACTIVITY_FEED_VISIBLE);
		expect(feed.at(-1)).toEqual({ kind: "running", station: "browser", name: "browser", folded: 0 } as FeedRow);
	});

	test("kept feed rows are capped at 64 after folding", () => {
		let state = INITIAL_ACTIVITY_STATE;
		for (let i = 0; i < 100; i++) {
			state = reduceActivity(state, {
				type: "call_end",
				callId: `x${i}`,
				station: i % 2 === 0 ? "files" : "shell",
				name: "n" as ActivityName,
				failed: false,
				background: false,
			});
		}
		expect(state.feed).toHaveLength(64);
	});

	test("running rows take at most half the rows and overflow into +N", () => {
		const ledger = new ActivityLedger();
		for (let i = 0; i < 4; i++) ledger.applySessionEvent(end(`d${i}`, i % 2 === 0 ? "read" : "bash"));
		for (let i = 0; i < 11; i++) ledger.applySessionEvent(start(`r${i}`, "task"));
		const feed = ledger.snapshot().feed;
		const running = feed.filter(row => row.kind === "running");
		expect(running).toHaveLength(8);
		expect(running.at(-1)?.folded).toBe(3);
		expect(feed.slice(0, 4).every(row => row.kind !== "running")).toBe(true);

		const six = selectFeedRows(feed, 6);
		expect(six.map(row => row.kind)).toEqual(["done", "done", "done", "running", "running", "running"]);
		expect(six.at(-1)?.folded).toBe(8);
		expect(selectFeedRows(feed, 1)).toEqual([{ ...running[0]!, folded: 10 }]);
		expect(selectFeedRows(feed, 0)).toEqual([]);
	});
});

describe("mutationEpoch and reset", () => {
	test("epoch increments only on visible change and the snapshot is cached until then", () => {
		const ledger = new ActivityLedger();
		ledger.applySessionEvent({ type: "agent_start" });
		ledger.applySessionEvent({ type: "turn_start" });
		ledger.applySessionEvent(userMessage(true));
		ledger.reset();
		expect(ledger.mutationEpoch).toBe(0);

		const empty = ledger.snapshot();
		ledger.applySessionEvent(start("a", "bash"));
		expect(ledger.mutationEpoch).toBe(1);
		const first = ledger.snapshot();
		expect(first).not.toBe(empty);
		expect(ledger.snapshot()).toBe(first);

		// Model id bookkeeping alone is not visible.
		ledger.applySessionEvent({ type: "message_end", message: assistant("claude-opus-4") });
		expect(ledger.mutationEpoch).toBe(1);
		expect(ledger.snapshot()).toBe(first);
	});

	test("reset returns to the empty snapshot and forgets dedupe state", () => {
		const ledger = ledgerWith(start("a", "bash"), end("b", "read", { isError: true }), hookMessage("h", 1), {
			type: "message_end",
			message: assistant("claude-opus-4"),
		});
		ledger.setActiveSubagentCount(2);
		const fresh = new ActivityLedger().snapshot();
		ledger.reset();
		expect(ledger.snapshot()).toEqual(fresh);
		ledger.applySessionEvent(hookMessage("h", 1));
		ledger.applySessionEvent(end("b", "read"));
		ledger.applySessionEvent({ type: "message_end", message: assistant("claude-sonnet-4-5") });
		expect(ledger.snapshot().stations.hooks.total).toBe(1);
		expect(ledger.snapshot().stations.files.total).toBe(1);
		expect(ledger.snapshot().feed.some(row => row.kind === "model-change")).toBe(false);
	});
});

describe("privacy canary", () => {
	test("no argument, path, URL, command body, title detail, or output reaches the snapshot", () => {
		const ledger = new ActivityLedger();
		const events: AgentSessionEvent[] = [
			userMessage(),
			{ type: "message_start", message: assistant("provider/claude-sonnet-4-5") },
			{ type: "message_end", message: assistant("provider/claude-sonnet-4-5", { errorMessage: CANARY }) },
			{ type: "message_end", message: assistant("provider/claude-opus-4") },
			start("p1", "read", { path: `/home/${CANARY}/secret.txt` }),
			end("p1", "read", { output: `contents ${CANARY}` }),
			start("p2", "read", { path: `https://${CANARY}.example.com/?token=${CANARY}` }),
			end("p2", "read", { isError: true, output: CANARY }),
			start("p3", "bash", { command: `curl -H "Authorization: ${CANARY}" https://x/${CANARY}` }),
			start("p4", "bash", { command: `${CANARY}=1 sudo -u ${CANARY} rm -rf /${CANARY}` }),
			start("p5", "bash", { command: `echo $(cat /tmp/${CANARY})` }),
			start("p6", "mcp__srv__tool", { query: CANARY }),
			start("p7", `${CANARY} tool`, { x: CANARY }),
			update("p3", "bash", "completed"),
			end("p4", "bash", { output: CANARY, asyncState: "running" }),
			hookMessage(`${CANARY} type`, 9),
			{ type: "stream_rule_triggered", rules: [rule(`rule ${CANARY}`)] },
			{
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 2,
				delayMs: 1,
				errorMessage: CANARY,
			},
		];
		for (const event of events) ledger.applySessionEvent(event);
		for (const [toolCallId, title, kind] of [
			["skc-acp-url-1", `SKC:read(skill://${CANARY}/SKILL.md)`, "read"],
			["skc-acp-exec-1", `SKC:execute(${CANARY})`, "execute"],
			["ag-1", `SKC:bash(curl https://${CANARY})`, "execute"],
			["ag-2", `Auto-reviewed deny: SKC:edit(/etc/${CANARY})`, "edit"],
			["ag-3", `Edit /Users/${CANARY}/file.ts`, "other"],
		] as const) {
			ledger.applyAntigravityActivity({ toolCallId, title, kind, status: "completed", output: CANARY });
		}

		const snapshot = ledger.snapshot();
		expect(snapshot.stations.network.total).toBeGreaterThan(0);
		expect(JSON.stringify(snapshot)).not.toContain(CANARY);
		expect(JSON.stringify(snapshot).toLowerCase()).not.toContain(CANARY.toLowerCase());
	});
});
