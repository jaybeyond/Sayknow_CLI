import type { AgentTool, AgentToolResult } from "@sayknow-cli/agent-core";
import { logger, untilAborted } from "@sayknow-cli/utils";
import * as z from "zod/v4";
import reflectDescription from "../prompts/tools/reflect.md" with { type: "text" };
import { ensureBankMission } from "../recall/bank";
import type { ToolSession } from ".";

const recallReflectSchema = z.object({
	query: z.string().describe("question to answer"),
	context: z.string().describe("optional context").optional(),
});

export type RecallReflectParams = z.infer<typeof recallReflectSchema>;

export class RecallReflectTool implements AgentTool<typeof recallReflectSchema> {
	readonly name = "reflect";
	readonly label = "Reflect";
	readonly description = reflectDescription;
	readonly parameters = recallReflectSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): RecallReflectTool | null {
		if (session.settings.get("memory.backend") !== "recall") return null;
		return new RecallReflectTool(session);
	}

	async execute(_id: string, params: RecallReflectParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const state = this.session.getRecallSessionState?.();
			if (!state) {
				throw new Error("Recall backend is not initialised for this session.");
			}

			try {
				await ensureBankMission(state.client, state.bankId, state.config, state.missionsSet);
				const response = await state.client.reflect(state.bankId, params.query, {
					context: params.context,
					budget: state.config.recallBudget,
					tags: state.recallTags,
					tagsMatch: state.recallTagsMatch,
				});
				const text = response.text?.trim() || "No relevant information found to reflect on.";
				return {
					content: [{ type: "text", text }],
					details: {},
				};
			} catch (err) {
				logger.warn("reflect failed", { bankId: state.bankId, error: String(err) });
				throw err instanceof Error ? err : new Error(String(err));
			}
		});
	}
}
