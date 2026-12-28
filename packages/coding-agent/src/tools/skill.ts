/**
 * Skill Tool — agent-initiated skill chaining.
 *
 * Lets the agent hand off to another available skill in the current turn. The
 * callee's SKILL.md is dispatched through the same custom-message path used by
 * `/skill:<name>` typing, as a user-attribution message delivered same-turn
 * (without `deliverAs: "nextTurn"`). When the caller is one of the canonical
 * workflow skills, the tool first runs the native state handoff so workflow
 * mode-state and `skill-active-state.json` transition atomically. Runtime
 * project/user skills have no native workflow mode-state, so they are dispatched
 * directly and tracked by the prompt observer instead.
 *
 * Canonical workflow chaining is refused unless the caller's `current_phase` is
 * in `{complete, completed, handoff, failed, cancelled, canceled, inactive}`.
 * The agent declares readiness either by writing `current_phase: "handoff"` to
 * its mode-state or by running the handoff verb directly.
 */

import type { AgentTool, AgentToolResult } from "@sayknow-cli/agent-core";
import { prompt, untilAborted } from "@sayknow-cli/utils";
import * as z from "zod/v4";
import { findRuntimeSkillByName } from "../extensibility/runtime-skill-discovery";
import { resolveSubskillActivationForSkillInvocation } from "../extensibility/skc-plugins";
import { type BuiltSkillPromptMessage, buildSkillPromptMessage } from "../extensibility/skills";
import skillDescription from "../prompts/tools/skill.md" with { type: "text" };
import { SKILL_PROMPT_MESSAGE_TYPE } from "../session/messages";
import { runNativeStateCommand } from "../skc-runtime/state-runtime";
import { isCanonicalSkcWorkflowSkill } from "../skill-state/canonical-skills";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

const TERMINAL_PHASES = new Set(["complete", "completed", "handoff", "failed", "cancelled", "canceled", "inactive"]);

const skillSchema = z.object({
	name: z.string().describe("skill name as it appears in /skill:<name>").optional(),
	names: z
		.array(z.string())
		.min(1)
		.describe("batch of non-workflow skill names (e.g. bundled UI skills) to load together in a single turn")
		.optional(),
	section: z
		.string()
		.describe(
			'optional appendix/section filter for hybrid skills (e.g. "craft.md", "craft,framing", "outline", or "full")',
		)
		.optional(),
	args: z.string().describe("argument string passed to the skill").optional(),
});

function normalizeSkillName(name: string | undefined): string {
	return (name ?? "").trim();
}

const SKILL_NAME_GLOB_PATTERN = /[*?[\]{}]/;

type SkillToolInput = z.infer<typeof skillSchema>;

export interface SkillToolDetails {
	name: string;
	names?: string[];
	section?: string;
	path: string;
	args?: string;
	lineCount: number;
}

export class SkillTool implements AgentTool<typeof skillSchema, SkillToolDetails> {
	readonly name = "skill";
	readonly label = "Skill";
	readonly summary = "Chain into another available skill in the current turn";
	readonly loadMode = "essential";
	readonly description: string;
	readonly parameters = skillSchema;
	readonly strict = true;

	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
		this.description = prompt.render(skillDescription);
	}

	#getRuntimeSkillPolicy() {
		return {
			...this.#session.settings.getGroup("skills"),
			disabledExtensions: this.#session.settings.get("disabledExtensions"),
		};
	}

	static createIf(session: ToolSession): SkillTool | null {
		// The tool can only chain when the session can deliver the same-turn
		// custom message. Without `sendCustomMessage` (e.g. minimal tool
		// harnesses in tests) there is nothing useful to do.
		if (!session.sendCustomMessage) return null;
		const skills = session.skills ?? [];
		if (skills.length === 0) return null;
		return new SkillTool(session);
	}

	async execute(
		_toolCallId: string,
		input: SkillToolInput,
		signal?: AbortSignal,
	): Promise<AgentToolResult<SkillToolDetails>> {
		return untilAborted(signal, async () => {
			const sendCustomMessage = this.#session.sendCustomMessage;
			if (!sendCustomMessage) {
				throw new ToolError("skill tool: session has no custom-message bridge");
			}
			const skills = this.#session.skills ?? [];
			const rawRequestedNames: string[] = [];
			if (input.name !== undefined) {
				const single = normalizeSkillName(input.name);
				if (single) rawRequestedNames.push(single);
			}
			if (Array.isArray(input.names)) {
				for (const item of input.names) {
					const normalized = normalizeSkillName(item);
					if (normalized) rawRequestedNames.push(normalized);
				}
			}
			const requestedNames = rawRequestedNames.filter((name, idx) => rawRequestedNames.indexOf(name) === idx);
			if (requestedNames.length === 0) {
				throw new ToolError("skill tool: `name` is required");
			}
			for (const candidate of requestedNames) {
				// Fail fast on glob/wildcard names (e.g. `*`). A model that sees the
				// `--skills '*'` launch filter may echo the glob into the skill tool.
				if (SKILL_NAME_GLOB_PATTERN.test(candidate)) {
					throw new ToolError(
						`skill tool: "${candidate}" is not a valid skill name. The name must be a single concrete skill (e.g. "blueprint"), not a glob or wildcard pattern. Pass one exact skill name as shown in /skill:<name>.`,
					);
				}
			}

			const section = input.section?.trim() || undefined;
			const activeState = this.#session.getActiveSkillState?.();
			const activeSkill = normalizeSkillName(activeState?.skill);
			const args = (input.args ?? "").trim();

			// Multi-skill batch path (non-workflow skills such as bundled UI skills).
			if (requestedNames.length > 1) {
				const canonicalInBatch = requestedNames.filter(name => isCanonicalSkcWorkflowSkill(name));
				if (canonicalInBatch.length > 0) {
					throw new ToolError(
						`skill tool: canonical workflow skill(s) (${canonicalInBatch.join(", ")}) cannot be batch-loaded via \`names\`. Invoke one workflow skill at a time with \`name\`.`,
					);
				}
				if (activeSkill && isCanonicalSkcWorkflowSkill(activeSkill)) {
					const phase = (this.#session.getActiveSkillPhase?.() ?? "running").trim().toLowerCase();
					if (!TERMINAL_PHASES.has(phase)) {
						throw new ToolError(
							`skill tool: refusing to chain from "${activeSkill}" (phase=${phase}) into "${requestedNames.join(", ")}". Finalize the current skill (skc state ${activeSkill} write --input '{"current_phase":"handoff"}' --json) or run skc state ${activeSkill} handoff --to ${requestedNames[0]} --json directly before chaining.`,
						);
					}
				}

				const loaded: { name: string; path: string; lineCount: number; message: string }[] = [];
				for (const targetName of requestedNames) {
					if (activeSkill && targetName === activeSkill) {
						throw new ToolError(
							`skill tool: refusing to chain into currently active skill "${targetName}". Follow the active skill instructions instead of invoking it recursively.`,
						);
					}
					const skill =
						skills.find(s => s.name === targetName) ??
						(await findRuntimeSkillByName(this.#session.cwd, targetName, this.#getRuntimeSkillPolicy()));
					if (!skill) {
						const available = skills.map(s => s.name).sort();
						const hint =
							available.length > 0
								? ` Available: ${available.join(", ")}. Use skill_discovery to find project/user runtime skills.`
								: " Use skill_discovery to find project/user runtime skills.";
						throw new ToolError(`skill tool: unknown skill "${targetName}".${hint}`);
					}
					const activationResult = await resolveSubskillActivationForSkillInvocation({
						cwd: this.#session.cwd,
						sessionId: this.#session.getSessionId?.() ?? activeState?.session_id?.trim() ?? undefined,
						skillName: skill.name,
						args,
					});
					let built: BuiltSkillPromptMessage;
					try {
						built = await buildSkillPromptMessage(skill, activationResult.cleanedArgs, {
							subskillActivation: activationResult.activation,
							subskillActivationSet: activationResult.activeSubskillsToPersist,
							cwd: this.#session.cwd,
							sessionId: this.#session.getSessionId?.() ?? activeState?.session_id?.trim() ?? undefined,
							section,
							liveMessages: this.#session.getLiveMessages?.(),
						});
					} catch (error) {
						throw new ToolError(error instanceof Error ? error.message : String(error));
					}
					loaded.push({
						name: skill.name,
						path: skill.filePath,
						lineCount: built.details.lineCount,
						message: built.message,
					});
				}

				const combinedMessage = loaded
					.map(item => `<!-- skc-skill: ${item.name} -->\n${item.message}`)
					.join("\n\n===\n\n");
				const totalLines = loaded.reduce((sum, item) => sum + item.lineCount, 0);
				const labelName = loaded.map(item => item.name).join(", ");
				const firstPath = loaded[0]?.path ?? "";

				await sendCustomMessage(
					{
						customType: SKILL_PROMPT_MESSAGE_TYPE,
						content: combinedMessage,
						display: true,
						details: {
							name: labelName,
							path: firstPath,
							args: args || undefined,
							lineCount: totalLines,
						},
						attribution: "user",
					},
					{ triggerTurn: false },
				);

				const summary = JSON.stringify({
					callees: loaded.map(item => ({ name: item.name, path: item.path, lineCount: item.lineCount })),
					section,
					args: args || undefined,
					lineCount: totalLines,
				});
				return {
					content: [{ type: "text", text: summary }],
					details: {
						name: labelName,
						names: loaded.map(item => item.name),
						section,
						path: firstPath,
						args: args || undefined,
						lineCount: totalLines,
					},
				};
			}

			const requestedName = requestedNames[0]!;
			if (activeSkill && requestedName === activeSkill && !section) {
				throw new ToolError(
					`skill tool: refusing to chain into currently active skill "${requestedName}". Follow the active skill instructions instead of invoking it recursively.`,
				);
			}

			const skill =
				skills.find(s => s.name === requestedName) ??
				(isCanonicalSkcWorkflowSkill(requestedName)
					? undefined
					: await findRuntimeSkillByName(this.#session.cwd, requestedName, this.#getRuntimeSkillPolicy()));
			if (!skill) {
				const available = skills.map(s => s.name).sort();
				const hint =
					available.length > 0
						? ` Available: ${available.join(", ")}. Use skill_discovery to find project/user runtime skills.`
						: " Use skill_discovery to find project/user runtime skills.";
				throw new ToolError(`skill tool: unknown skill "${requestedName}".${hint}`);
			}

			// Phase guard + atomic native handoff only apply to canonical workflow
			// skills. Runtime project/user skills do not have a native mode-state,
			// so there is no `skc state <skill>` command to run for them.
			if (activeSkill && isCanonicalSkcWorkflowSkill(activeSkill) && !section) {
				const phase = (this.#session.getActiveSkillPhase?.() ?? "running").trim().toLowerCase();
				const sessionId = activeState?.session_id?.trim() || this.#session.getSessionId?.();
				const approval = this.#session.blueprintApproval;
				const approvedFinal =
					activeSkill === "blueprint" &&
					phase === "final" &&
					approval &&
					approval.sessionId === sessionId &&
					this.#session.getSessionId?.() === sessionId &&
					approval.target === requestedName &&
					!this.#session.taskDepth &&
					!this.#session.currentAgentType;
				if (!approvedFinal && activeSkill === "blueprint" && phase === "final") {
					throw new ToolError(
						"Blueprint requires explicit approval of this plan and destination via the final approval selector. Do not rewrite the final phase.",
					);
				}
				if (!approvedFinal && !TERMINAL_PHASES.has(phase)) {
					throw new ToolError(
						`skill tool: refusing to chain from "${activeSkill}" (phase=${phase}) into "${requestedName}". Finalize the current skill (skc state ${activeSkill} write --input '{"current_phase":"handoff"}' --json) or run skc state ${activeSkill} handoff --to ${requestedName} --json directly before chaining.`,
					);
				}
				const cwd = this.#session.cwd;
				const handoffArgs = ["handoff", "--mode", activeSkill, "--to", requestedName, "--json"];
				if (sessionId) {
					handoffArgs.push("--session-id", sessionId);
				}
				signal?.throwIfAborted();
				if (approvedFinal) this.#session.blueprintApproval = undefined;
				const handoff = await runNativeStateCommand(
					handoffArgs,
					cwd,
					approvedFinal ? approval.revision : undefined,
				);
				if (handoff.status !== 0) {
					throw new ToolError(
						`skill tool: handoff failed (status=${handoff.status}): ${(handoff.stderr ?? "").trim() || "no detail"}`,
					);
				}
			}

			const activationResult = await resolveSubskillActivationForSkillInvocation({
				cwd: this.#session.cwd,
				sessionId: this.#session.getSessionId?.() ?? activeState?.session_id?.trim() ?? undefined,
				skillName: skill.name,
				args,
			});
			let built: BuiltSkillPromptMessage;
			try {
				built = await buildSkillPromptMessage(skill, activationResult.cleanedArgs, {
					subskillActivation: activationResult.activation,
					subskillActivationSet: activationResult.activeSubskillsToPersist,
					cwd: this.#session.cwd,
					sessionId: this.#session.getSessionId?.() ?? activeState?.session_id?.trim() ?? undefined,
					section,
					liveMessages: this.#session.getLiveMessages?.(),
				});
			} catch (error) {
				throw new ToolError(error instanceof Error ? error.message : String(error));
			}

			await sendCustomMessage(
				{
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: built.message,
					display: true,
					details: built.details,
					attribution: "user",
				},
				{ triggerTurn: false },
			);

			const summary = JSON.stringify({
				callee: skill.name,
				path: skill.filePath,
				section,
				args: activationResult.cleanedArgs || undefined,
				lineCount: built.details.lineCount,
			});
			return {
				content: [{ type: "text", text: summary }],
				details: {
					name: skill.name,
					section,
					path: skill.filePath,
					args: activationResult.cleanedArgs || undefined,
					lineCount: built.details.lineCount,
				},
			};
		});
	}
}
