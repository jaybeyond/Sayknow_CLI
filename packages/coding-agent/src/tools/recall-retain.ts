import type { AgentTool, AgentToolResult } from "@sayknow-cli/agent-core";
import * as z from "zod/v4";
import retainDescription from "../prompts/tools/retain.md" with { type: "text" };
import type { ToolSession } from ".";

const recallRetainSchema = z.object({
	items: z
		.array(
			z.object({
				content: z.string().describe("information to remember"),
				context: z.string().describe("source context").optional(),
			}),
		)
		.min(1)
		.describe("memories to retain"),
});

export type RecallRetainParams = z.infer<typeof recallRetainSchema>;
export class RecallRetainTool implements AgentTool<typeof recallRetainSchema> {
	readonly name = "retain";
	readonly label = "Retain";
	readonly description = retainDescription;
	readonly parameters = recallRetainSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): RecallRetainTool | null {
		if (session.settings.get("memory.backend") !== "recall") return null;
		return new RecallRetainTool(session);
	}

	async execute(_id: string, params: RecallRetainParams): Promise<AgentToolResult> {
		const state = this.session.getRecallSessionState?.();
		if (!state) {
			throw new Error("Recall backend is not initialised for this session.");
		}

		// Push every item onto the session-owned queue and return immediately.
		// The queue flushes either when it reaches its batch threshold or when
		// its debounce timer fires. If the eventual batch fails, the queue
		// surfaces a UI-only warning notice — the LLM is not informed.
		for (const item of params.items) {
			state.enqueueRetain(item.content, item.context);
		}

		const count = params.items.length;
		const noun = count === 1 ? "memory" : "memories";
		return {
			content: [{ type: "text", text: `${count} ${noun} queued.` }],
			details: { count },
		};
	}
}
