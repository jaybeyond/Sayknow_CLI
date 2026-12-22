import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@sayknow-cli/agent-core";
import {
	type CompactionPreparation,
	compactedMessages,
	compactToArchive,
	DEFAULT_PRUNE_CONFIG,
	estimateTextTokensHeuristic,
	listPrunableToolOutputs,
	pruneToolOutputs,
	renderMessageArchive,
	type SessionEntry,
} from "@sayknow-cli/agent-core/compaction";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
const call = (id: string, text: string, command: string): AgentMessage => ({
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "private reasoning" },
		{ type: "text", text },
		{ type: "toolCall", id, name: "bash", arguments: { command } },
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "test",
	stopReason: "toolUse",
	usage,
	timestamp: 1,
});
const result = (id: string, text: string, isError = false): AgentMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "bash",
	content: [{ type: "text", text }],
	isError,
	timestamp: 1,
});

function prepare(messages: AgentMessage[], overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "kept",
		messagesToSummarize: messages,
		turnPrefixMessages: [],
		recentMessages: [],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set(["b.ts"]) },
		settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 20000 },
		...overrides,
	};
}

function archive(preparation: CompactionPreparation, uri: string, contextWindow?: number) {
	const rendered = renderMessageArchive(compactedMessages(preparation));
	return { rendered, compaction: compactToArchive(preparation, rendered, uri, { contextWindow }) };
}

describe("context-mode compaction", () => {
	it("keeps the conversation verbatim and points each tool call at its full output", () => {
		const output = Array.from({ length: 50 }, (_, i) => `line ${i} SECRET_OUTPUT`).join("\n");
		const { rendered, compaction } = archive(
			prepare([user("배포는 절대 하지 마"), call("1", "테스트를 돌립니다.", "bun test"), result("1", output, true)]),
			"artifact://7",
		);
		expect(compaction.summary).toContain("[User] 배포는 절대 하지 마");
		expect(compaction.summary).toContain("[You] 테스트를 돌립니다.");
		expect(compaction.summary).not.toContain("SECRET_OUTPUT");
		expect(compaction.summary).toContain("b.ts");
		expect(rendered.text).not.toContain("private reasoning");

		const [, start, count] = compaction.summary.match(
			/bash command=bun test \(error\) → artifact:\/\/7:(\d+)\+(\d+)/,
		)!;
		const lines = rendered.text.split("\n").slice(Number(start) - 1, Number(start) - 1 + Number(count));
		expect(lines).toEqual(["=== tool result: bash (error) ===", ...output.split("\n")]);
	});

	it("carries the earlier journal and every archive through repeated compactions", () => {
		const first = archive(prepare([user("first request")]), "artifact://1").compaction;
		const second = archive(
			prepare([user("second request")], {
				previousSummary: first.summary,
				previousPreserveData: first.preserveData,
			}),
			"artifact://2",
		).compaction;
		expect(second.summary).toContain("artifact://1, artifact://2");
		expect(second.summary.match(/first request/g)).toHaveLength(1);
		expect(second.summary).toContain("second request");
	});

	it("keeps a summary written by another strategy", () => {
		const { compaction } = archive(prepare([user("next")], { previousSummary: "## Goal\nShip it" }), "artifact://1");
		expect(compaction.summary).toContain("## Goal\nShip it");
	});

	it("stays bounded, dropping tool lines before the user's words", () => {
		const messages = [user("ORIGINAL REQUEST")];
		for (let i = 0; i < 1500; i++) {
			messages.push(
				call(`${i}`, `step ${i} explanation text`, `command-${i} ${"x".repeat(100)}`),
				result(`${i}`, "ok"),
			);
		}
		messages.push(user("LATEST REQUEST"));
		const { compaction } = archive(prepare(messages), "artifact://1", 1_000_000);
		expect(estimateTextTokensHeuristic(compaction.summary)).toBeLessThan(9_000);
		expect(compaction.summary).toContain("ORIGINAL REQUEST");
		expect(compaction.summary).toContain("LATEST REQUEST");
		expect(compaction.summary).toContain("command-1499");
		expect(compaction.summary).not.toContain("command-0 ");
		expect(compaction.summary).toMatch(/\d+ older items are only in the archives/);
	});

	it("keeps only the latest todo list and leaves injected reminders out", () => {
		const todo = (text: string): AgentMessage => ({ ...result("t", text), toolName: "todo_write" }) as AgentMessage;
		const reminder = { ...user("injected reminder"), attribution: "agent" } as AgentMessage;
		const { compaction } = archive(prepare([todo("old list"), reminder, todo("new list")]), "artifact://1");
		expect(compaction.summary).toContain("[Todo list] new list");
		expect(compaction.summary).not.toContain("old list");
		expect(compaction.summary).not.toContain("injected reminder");
	});

	it("points pruned tool outputs at their archived original", () => {
		const outputs = [result("1", "old ".repeat(40_000)), result("2", "new ".repeat(60_000))];
		const entries = outputs.map(
			(message, i): SessionEntry => ({ type: "message", id: `e${i}`, parentId: null, timestamp: "", message }),
		);
		expect(listPrunableToolOutputs(entries).map(entry => entry.id)).toEqual(["e0"]);
		pruneToolOutputs(entries, { ...DEFAULT_PRUNE_CONFIG, archivedAt: id => `artifact://3:${id}` });
		expect(JSON.stringify(entries[0])).toContain("Full output: artifact://3:e0");
		expect(JSON.stringify(entries[1])).not.toContain("artifact://");
	});
});
