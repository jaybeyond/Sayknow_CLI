import type { AgentTool, AgentToolResult } from "@sayknow-cli/agent-core";
import { logger, untilAborted } from "@sayknow-cli/utils";
import * as z from "zod/v4";
import recallDescription from "../prompts/tools/recall.md" with { type: "text" };
import { formatCurrentTime, formatMemories } from "../recall/content";
import type { ToolSession } from ".";

const recallRecallSchema = z.object({
	query: z.string().describe("natural language search query"),
});

export type RecallRecallParams = z.infer<typeof recallRecallSchema>;

export class RecallRecallTool implements AgentTool<typeof recallRecallSchema> {
	readonly name = "recall";
	readonly label = "Recall";
	readonly description = recallDescription;
	readonly parameters = recallRecallSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): RecallRecallTool | null {
		if (session.settings.get("memory.backend") !== "recall") return null;
		return new RecallRecallTool(session);
	}

	async execute(_id: string, params: RecallRecallParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const state = this.session.getRecallSessionState?.();
			if (!state) {
				throw new Error("Recall backend is not initialised for this session.");
			}

			try {
				const response = await state.client.recall(state.bankId, params.query, {
					budget: state.config.recallBudget,
					maxTokens: state.config.recallMaxTokens,
					types: state.config.recallTypes.length > 0 ? state.config.recallTypes : undefined,
					tags: state.recallTags,
					tagsMatch: state.recallTagsMatch,
				});
				const results = response.results ?? [];
				if (results.length === 0) {
					return {
						content: [{ type: "text", text: "No relevant memories found." }],
						details: {},
					};
				}
				const formatted = formatMemories(results);
				return {
					content: [
						{
							type: "text",
							text: `Found ${results.length} relevant memories (as of ${formatCurrentTime()} UTC):\n\n${formatted}`,
						},
					],
					details: {},
				};
			} catch (err) {
				logger.warn("recall failed", { bankId: state.bankId, error: String(err) });
				throw err instanceof Error ? err : new Error(String(err));
			}
		});
	}
}
