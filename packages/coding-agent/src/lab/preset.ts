/**
 * Lab research preset: the static research system prompt, the exact tool
 * allowlist, and a hard boundary assertion that fails launch if any
 * non-allowlisted tool is active.
 */
import labResearchPrompt from "../prompts/system/lab-research.md" with { type: "text" };
import type { LabDataContext } from "./data-context";

/**
 * tool; `read` and `web_search` are the existing built-ins. `bash` is exposed
 * through the read-only restriction profile below for inspection commands only,
 * and `goal` is required so Lab sessions cannot finish without explicit goal
 * completion. Everything else (edit, write, task, skill, browser, eval-js, ...) is excluded.
 */
export const LAB_READ_ONLY_BASH_PREFIXES: readonly string[] = [
	"grep",
	"rg",
	"tree",
	"ls",
	"pwd",
	"wc",
	"du",
	"file",
	"stat",
];
export const LAB_TOOL_ALLOWLIST: readonly string[] = [
	"python",
	"read",
	"web_search",
	"search_tool_bm25",
	"bash",
	"mission",
	"complete_research",
];

export function isLabToolAllowed(name: string): boolean {
	return LAB_TOOL_ALLOWLIST.includes(name.toLowerCase());
}

/**
 * Hard boundary: throws if any active tool is outside the allowlist. Call this
 * after the session's tool registry is fully assembled and before running, so a
 * tool leaked in by defaults/discovery/extensions fails the launch loudly.
 */
export function assertLabToolAllowlist(activeToolNames: readonly string[]): void {
	const leaked = activeToolNames.filter(name => !isLabToolAllowed(name));
	if (leaked.length > 0) {
		throw new Error(
			`Lab tool boundary violation: non-allowlisted active tool(s) [${leaked.join(", ")}]. ` +
				`Lab mode allows only: ${LAB_TOOL_ALLOWLIST.join(", ")}.`,
		);
	}
}

/** The research prompt text (exported for testing / prompt assembly). */
export const LAB_RESEARCH_PROMPT: string = labResearchPrompt;

/**
 * Build the systemPrompt transform for createAgentSession: appends the research
 * prompt, data context, and prior-notebook replay context to the default blocks.
 */
export function buildLabSystemPrompt(
	dataContext: LabDataContext | null,
	resumeContext?: string,
): (defaultPrompt: string[]) => string[] {
	return (defaultPrompt: string[]): string[] => {
		const blocks = [...defaultPrompt, labResearchPrompt];
		if (dataContext) {
			blocks.push(`# Data context (from ${dataContext.path})\n\n${dataContext.content}`);
		}
		if (resumeContext && resumeContext.trim().length > 0) {
			blocks.push(`# Prior notebook replay context\n\n${resumeContext}`);
		}
		return blocks;
	};
}
