/**
 * Context-mode compaction: no model call. Older turns move to a session artifact, and the
 * context keeps the user's and the assistant's own words verbatim plus one line per tool
 * call that points at its full output.
 */

import type { ToolResultMessage } from "@sayknow-cli/ai";
import type { AgentMessage } from "../types";
import { type CompactionPreparation, type CompactionResult, estimateTextTokensHeuristic } from "./compaction";
import { type ConvertToLlm, convertToLlm } from "./messages";
import { withOpenAiRemoteCompactionPreserveData } from "./openai";
import archiveContextTemplate from "./prompts/compaction-archive-context.md" with { type: "text" };
import { computeFileLists, redactProviderRefusalExplanations, upsertFileOperations } from "./utils";

const PRESERVE_KEY = "contextMode";
const MAX_JOURNAL_TOKENS = 8_000;
const USER_TEXT_MAX_CHARS = 6_000;
const ASSISTANT_TEXT_MAX_CHARS = 3_000;
const TOOL_ARGUMENT_MAX_CHARS = 140;

type JournalKind = "summary" | "user" | "assistant" | "tool" | "todo";

interface JournalItem {
	kind: JournalKind;
	text: string;
}

interface PreservedJournal {
	archives: string[];
	items: JournalItem[];
}

export interface ArchivedMessages {
	/** Full text of the messages. Private reasoning is left out. */
	text: string;
	/** Line selector (`start+count`) of each message, by its index in the input. */
	selectors: string[];
}

function messageText(message: AgentMessage, convert: ConvertToLlm): string {
	return convert([message])
		.map(converted => {
			if (typeof converted.content === "string") return converted.content;
			return converted.content
				.map(block => {
					if (block.type === "text") return block.text;
					if (block.type === "image") return `[image ${block.mimeType}]`;
					if (block.type === "toolCall") return `${block.name}(${JSON.stringify(block.arguments ?? {}, null, 1)})`;
					return "";
				})
				.filter(Boolean)
				.join("\n");
		})
		.join("\n");
}

function messageLabel(message: AgentMessage): string {
	if (message.role === "toolResult") return `tool result: ${message.toolName}${message.isError ? " (error)" : ""}`;
	if (message.role === "custom" || message.role === "hookMessage") return `context: ${message.customType}`;
	return message.role;
}

/** Render messages for the archive artifact, recording where each one starts. */
export function renderMessageArchive(
	messages: readonly AgentMessage[],
	convert: ConvertToLlm = convertToLlm,
): ArchivedMessages {
	const lines: string[] = [];
	const selectors: string[] = [];
	for (const message of messages) {
		const start = lines.length + 1;
		lines.push(`=== ${messageLabel(message)} ===`, ...messageText(message, convert).split(/\r?\n/), "");
		selectors.push(`${start}+${lines.length - start}`);
	}
	return { text: lines.join("\n"), selectors };
}

/** Keep the start and end of an oversized message and point at the full text. */
function clip(text: string, maxChars: number, pointer: string): string {
	if (text.length <= maxChars) return text;
	const head = Math.floor(maxChars * 0.7);
	return `${text.slice(0, head)}\n[… ${text.length - maxChars} characters in ${pointer} …]\n${text.slice(head - maxChars)}`;
}

function oneLine(text: string, maxChars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1)}…`;
}

function describeArguments(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	return Object.entries(args)
		.filter(([key]) => key !== "_i")
		.map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
		.join(" ");
}

function journalItems(messages: readonly AgentMessage[], archive: ArchivedMessages, uri: string): JournalItem[] {
	const pointer = (index: number) => `${uri}:${archive.selectors[index]}`;
	const results = new Map<string, { index: number; message: ToolResultMessage }>();
	messages.forEach((message, index) => {
		if (message.role === "toolResult") results.set(message.toolCallId, { index, message });
	});

	const items: JournalItem[] = [];
	messages.forEach((message, index) => {
		if (message.role === "user") {
			const text = messageText(message, convertToLlm).trim();
			// Agent-attributed user messages are injected reminders, not the user speaking.
			if (text && message.attribution !== "agent") {
				items.push({ kind: "user", text: clip(text, USER_TEXT_MAX_CHARS, pointer(index)) });
			}
		} else if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim()) {
					items.push({
						kind: "assistant",
						text: clip(block.text.trim(), ASSISTANT_TEXT_MAX_CHARS, pointer(index)),
					});
				} else if (block.type === "toolCall") {
					const result = results.get(block.id);
					const status = !result ? " (no result)" : result.message.isError ? " (error)" : "";
					const brief = oneLine(describeArguments(block.arguments), TOOL_ARGUMENT_MAX_CHARS);
					items.push({
						kind: "tool",
						text: `${block.name} ${brief}${status} → ${pointer(result?.index ?? index)}`,
					});
				}
			}
		} else if (message.role === "toolResult") {
			if (message.toolName === "todo_write" && !message.isError) {
				items.push({
					kind: "todo",
					text: clip(messageText(message, convertToLlm).trim(), ASSISTANT_TEXT_MAX_CHARS, pointer(index)),
				});
			}
		} else if (message.role !== "developer") {
			items.push({ kind: "tool", text: `${messageLabel(message)} → ${pointer(index)}` });
		}
	});
	return items;
}

const HEADINGS: Record<JournalKind, string> = {
	summary: "[Earlier summary]",
	user: "[User]",
	assistant: "[You]",
	tool: "-",
	todo: "[Todo list]",
};

function renderItem(item: JournalItem): string {
	return `${HEADINGS[item.kind]} ${item.text}`;
}

function itemTokens(item: JournalItem): number {
	return estimateTextTokensHeuristic(`${renderItem(item)}\n\n`);
}

/** Drop the oldest items of the given kinds until they fit; returns how many went. */
function dropOldest(items: JournalItem[], kinds: readonly JournalKind[], excessTokens: number, keep?: JournalItem) {
	let excess = excessTokens;
	let dropped = 0;
	for (let i = 0; i < items.length && excess > 0; ) {
		const item = items[i]!;
		if (item === keep || !kinds.includes(item.kind)) {
			i++;
			continue;
		}
		excess -= itemTokens(item);
		items.splice(i, 1);
		dropped++;
	}
	return dropped;
}

function fitJournal(all: JournalItem[], budget: number): { items: JournalItem[]; dropped: number } {
	const latestTodo = all.findLast(item => item.kind === "todo");
	const items = all.filter(item => item.kind !== "todo" || item === latestTodo);
	const tokens = (kinds?: readonly JournalKind[]) =>
		items.reduce((sum, item) => (!kinds || kinds.includes(item.kind) ? sum + itemTokens(item) : sum), 0);
	// Tool lines are recoverable by search, so they give way first; the user's words go last.
	let dropped = dropOldest(items, ["tool"], tokens(["tool"]) - Math.floor(budget / 3));
	dropped += dropOldest(items, ["assistant"], tokens() - budget);
	dropped += dropOldest(items, ["tool", "summary"], tokens() - budget);
	dropped += dropOldest(
		items,
		["user"],
		tokens() - budget,
		items.find(item => item.kind === "user"),
	);
	return { items, dropped };
}

function readPreserved(data: Record<string, unknown> | undefined): PreservedJournal | undefined {
	const value = data?.[PRESERVE_KEY] as Partial<PreservedJournal> | undefined;
	return Array.isArray(value?.archives) && Array.isArray(value.items) ? (value as PreservedJournal) : undefined;
}

/** Messages a compaction removes from context, in order. */
export function compactedMessages(preparation: CompactionPreparation): AgentMessage[] {
	return [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
}

/**
 * Build the compaction result for messages already saved at `uri`.
 * `archive` must be the rendering of {@link compactedMessages} for the same preparation.
 */
export function compactToArchive(
	preparation: CompactionPreparation,
	archive: ArchivedMessages,
	uri: string,
	options: { contextWindow?: number; extraContext?: readonly string[] } = {},
): CompactionResult {
	if (!preparation.firstKeptEntryId) {
		throw new Error("First kept entry has no ID - session may need migration");
	}
	const previous = readPreserved(preparation.previousPreserveData);
	const earlier: JournalItem[] =
		previous?.items ?? (preparation.previousSummary ? [{ kind: "summary", text: preparation.previousSummary }] : []);
	const window = options.contextWindow ?? 0;
	const budget = window > 0 ? Math.min(MAX_JOURNAL_TOKENS, Math.floor(window / 10)) : MAX_JOURNAL_TOKENS;
	const { items, dropped } = fitJournal(
		[...earlier, ...journalItems(compactedMessages(preparation), archive, uri)],
		budget,
	);
	const archives = [...(previous?.archives ?? []), uri];

	const journal = items.map(renderItem).join("\n\n");
	const { readFiles, modifiedFiles } = computeFileLists(preparation.fileOps);
	const parts = [
		archiveContextTemplate.trim(),
		`Archives, oldest first: ${archives.join(", ")}`,
		...(dropped > 0 ? [`${dropped} older items are only in the archives.`] : []),
		"## Conversation so far",
		journal || "(no conversation text)",
		...(options.extraContext?.length ? ["## Additional context", ...options.extraContext] : []),
	];
	const preserved: PreservedJournal = { archives, items };
	return {
		summary: upsertFileOperations(redactProviderRefusalExplanations(parts.join("\n\n")), readFiles, modifiedFiles),
		shortSummary: `Moved older turns to ${uri}`,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: { readFiles, modifiedFiles },
		preserveData: {
			...withOpenAiRemoteCompactionPreserveData(preparation.previousPreserveData, undefined),
			[PRESERVE_KEY]: preserved,
		},
	};
}
