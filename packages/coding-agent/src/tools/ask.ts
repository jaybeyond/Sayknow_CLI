/**
 * Ask Tool - Interactive user prompting during execution
 *
 * Use this tool when you need to ask the user questions during execution.
 * This allows you to:
 *   1. Gather user preferences or requirements
 *   2. Clarify ambiguous instructions
 *   3. Get decisions on implementation choices as you work
 *   4. Offer choices to the user about what direction to take
 *
 * Usage notes:
 *   - Users will always be able to select "Other" to provide custom text input
 *   - Use multi: true to allow multiple answers to be selected for a question
 *   - Use recommended: <index> to mark the default option; "(Recommended)" suffix is added automatically
 *   - Questions may time out and auto-select the recommended option (configurable, disabled in plan mode)
 */

import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@sayknow-cli/agent-core";
import type { RawArgumentValidationResult } from "@sayknow-cli/ai/types";
import { validateToolArguments } from "@sayknow-cli/ai/utils/validation";
import {
	type Component,
	Container,
	Markdown,
	renderInlineMarkdown,
	TERMINAL,
	Text,
	visibleWidth,
	wrapTextWithAnsi,
} from "@sayknow-cli/tui";
import { logger, prompt, untilAborted } from "@sayknow-cli/utils";
import * as z from "zod/v4";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { gateAnswerToResult, questionToGate } from "../modes/shared/agent-wire/sonar-gate";
import { getMarkdownTheme, type Theme, theme } from "../modes/theme/theme";
import askDescription from "../prompts/tools/ask.md" with { type: "text" };
import { appendOrMergeSonarRound, syncSonarRecorderHud } from "../skc-runtime/sonar-recorder";
import { sonarStatePath } from "../skc-runtime/sonar-runtime";
import { SONAR_INTENT_CATEGORIES, sonarCharacterCount } from "../skc-runtime/sonar-state";
import { readBlueprintFinalRevision } from "../skc-runtime/state-runtime";
import { formatSonarSelectorPrompt, isSonarAskQuestion, renderSonarAskQuestion } from "../sonar/render-middleware";
import { renderStatusLine } from "../tui";
import type {
	AskAnswerRequest,
	AskRemoteInteraction,
	AskRemoteReceipt,
	AskSettlement,
	AskSettlementResult,
	ToolSession,
} from ".";
import { formatErrorMessage, formatMeta, formatTitle } from "./render-utils";
import { ToolAbortError } from "./tool-errors";
import { assertVoyageAskAllowed } from "./voyage-ask-guard";

// =============================================================================
// Types
// =============================================================================

const OptionItem = z.object({
	label: z.string().describe("display label"),
});

/**
 * Bounded by code points, not UTF-16 units: an emoji-padded field must hit the same
 * ceiling the gate adapter and interview state enforce, or oversized metadata survives
 * the tool boundary and only fails deeper in the recorder.
 */
const boundedText = (max: number) => z.string().refine(value => sonarCharacterCount(value) <= max);
const ADAPTER_TEXT_MAX = 256;
const CORE_TEXT_MAX = 128;
const LONG_TEXT_MAX = 2048;

/** Inert adapter context: never fetched, never allowed to alter the first question. */
const AskGateReferenceItem = z
	.object({
		reference_id: boundedText(ADAPTER_TEXT_MAX),
		label: boundedText(ADAPTER_TEXT_MAX),
		origin: boundedText(ADAPTER_TEXT_MAX),
		url: boundedText(LONG_TEXT_MAX).optional(),
		excerpt: boundedText(LONG_TEXT_MAX).optional(),
	})
	.strict();

/** One locked-intent line. `id` MUST carry its own category as a prefix. */
const IntentItem = z
	.object({
		id: z.string().min(1),
		category: z.enum(SONAR_INTENT_CATEGORIES),
		statement: boundedText(1_000).min(1),
	})
	.strict()
	.refine(item => item.id.startsWith(`${item.category}:`));

const IntentSubstitution = z
	.object({
		removed_id: z.string().min(1),
		replacement_ids: z.array(z.string().min(1)),
		rationale: boundedText(500),
	})
	.strict();

const IntentContract = z
	.object({ items: z.array(IntentItem).min(1).max(64), confirmation_options: z.array(z.string().min(1)).min(1) })
	.strict()
	.describe("Round 0 locked-intent manifest proposal");

const IntentReview = z
	.object({
		observed_items: z.array(IntentItem).min(1).max(64),
		supporting_substitutions: z.array(IntentSubstitution).max(64),
		approval_options: z.array(z.string().min(1)).min(1),
	})
	.strict()
	.describe("post-Round-0 locked-intent reduction review");

const sonarMetaBase = {
	round_id: boundedText(CORE_TEXT_MAX).describe("stable optional round identity").optional(),
	round: z.number().int().nonnegative().describe("round number"),
	component: boundedText(CORE_TEXT_MAX).min(1).describe("targeted topology component"),
	dimension: boundedText(CORE_TEXT_MAX).min(1).describe("targeted clarity dimension"),
	ambiguity: z.number().min(0).max(1).describe("ambiguity at ask time (0..1)"),
	confused_terms: z
		.array(boundedText(ADAPTER_TEXT_MAX))
		.max(32)
		.describe("inert adapter vocabulary; never alters the question")
		.optional(),
	references: z
		.array(AskGateReferenceItem)
		.max(32)
		.describe("inert adapter references; never auto-fetched")
		.optional(),
};

/**
 * Optional structured sonar round metadata; when present the round is
 * recorded automatically. The three branches are mutually exclusive **on the
 * wire**, not just at parse time: the manifest is locked exactly once, by the
 * Round 0 topology confirmation (accepting a contract on any later round would
 * let a mid-interview answer replace the locked intent), and a reduction review
 * only exists after Round 0 has locked a manifest. Providers that only see the
 * JSON schema must be unable to combine the two.
 */
const SonarTopologyMeta = z
	.object({
		...sonarMetaBase,
		round: z.literal(0).describe("the manifest is locked exactly once, at Round 0"),
		component: z.literal("review-topology"),
		intent_contract: IntentContract,
	})
	.strict()
	.describe("Round 0 topology confirmation carrying the locked-intent manifest proposal");
const SonarReviewMeta = z
	.object({
		...sonarMetaBase,
		round: z.number().int().min(1).describe("reviews only exist after Round 0 locked a manifest"),
		intent_review: IntentReview,
	})
	.strict()
	.describe("post-Round-0 locked-intent reduction review");
const SonarRoundMeta = z.object(sonarMetaBase).strict().describe("ordinary interview round metadata");
// Branch order is load-bearing: the intent-carrying branches must win when
// their key is present, and every branch is strict so a contract or review
// attached to the wrong round fails closed instead of being silently
// stripped by a laxer branch.
const SonarMeta = z.union([SonarTopologyMeta, SonarReviewMeta, SonarRoundMeta]);
type SonarMeta = z.infer<typeof SonarMeta>;

const WorkflowGateMeta = z.object({
	stage: z.enum(["sonar", "blueprint", "voyage"]).describe("workflow gate stage"),
	kind: z.enum(["question", "approval", "execution"]).describe("workflow gate kind"),
});

const QuestionText = z
	.string()
	.min(1)
	.refine(value => value.trim().length > 0, "ask question body must contain non-whitespace text")
	.describe("non-empty question text");

function createQuestionItemSchema(sonarSchema: z.ZodType<SonarMeta>) {
	return z.object({
		id: z.string().describe("question id"),
		question: QuestionText,
		options: z.array(OptionItem).describe("available options"),
		multi: z.boolean().describe("allow multiple selections").optional(),
		recommended: z.number().describe("recommended option index").optional(),
		workflowGate: WorkflowGateMeta.describe("optional workflow gate stage/kind override").optional(),
		sonar: sonarSchema.describe("optional Sonar round metadata").optional(),
	});
}

const QuestionItem = createQuestionItemSchema(SonarMeta);
/**
 * Round 0 of an active Sonar interview: only the topology confirmation may carry intent authority.
 * The metadata is required: question prose and `workflowGate` cannot record an interview answer.
 */
const TopologyQuestionItem = createQuestionItemSchema(SonarTopologyMeta).extend({
	sonar: SonarTopologyMeta.describe("required Round 0 topology and locked-intent metadata"),
});
/** After Round 0 locked a manifest: ordinary rounds and reduction reviews, never a new contract. */
const PostTopologyQuestionItem = createQuestionItemSchema(z.union([SonarRoundMeta, SonarReviewMeta])).extend({
	sonar: z.union([SonarRoundMeta, SonarReviewMeta]).describe("required positive-round interview metadata"),
});

/**
 * Outside an active Sonar interview no sonar authority exists, so the
 * provider-facing schema omits the metadata entirely and validation strips it.
 */
const OrdinaryQuestionItem = z.object({
	id: z.string().describe("question id"),
	question: QuestionText,
	options: z.array(OptionItem).describe("available options"),
	multi: z.boolean().describe("allow multiple selections").optional(),
	recommended: z.number().describe("recommended option index").optional(),
	workflowGate: WorkflowGateMeta.describe("optional workflow gate stage/kind override").optional(),
});

export const askSchema = z.object({
	questions: z.array(QuestionItem).min(1).describe("questions to ask"),
});

const topologyAskSchema = z.object({
	questions: z.array(TopologyQuestionItem).length(1).describe("exactly one Round 0 topology question"),
});

const postTopologyAskSchema = z.object({
	questions: z.array(PostTopologyQuestionItem).length(1).describe("exactly one positive-round interview question"),
});

type SonarAskStage = "topology" | "post-topology" | undefined;

/** Tool-call arguments may carry containers as JSON text before coercion. */
function decodeEncodedContainer(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
	try {
		return JSON.parse(trimmed);
	} catch {
		return value;
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Integrity rejections with actionable corrections, checked on the raw
 * arguments before any coercion: blank question bodies (including empty extra
 * "metadata"/"ignore" questions), and active-interview asks that carry more
 * than one question or no structured `sonar` metadata.
 */
function askIntegrityRejection(
	arguments_: Record<string, unknown>,
	stage: SonarAskStage,
): RawArgumentValidationResult | undefined {
	const root = decodeEncodedContainer(arguments_);
	if (!isPlainRecord(root)) return undefined;
	const questions = decodeEncodedContainer(root.questions);
	if (!Array.isArray(questions)) return undefined;
	for (const rawQuestion of questions) {
		const question = decodeEncodedContainer(rawQuestion);
		if (isPlainRecord(question) && typeof question.question === "string" && question.question.trim().length === 0)
			return { outcome: "reject", code: "ask-question-body-required" };
	}
	if (stage === undefined) return undefined;
	if (questions.length !== 1) return { outcome: "reject", code: "ask-sonar-single-question-required" };
	const question = decodeEncodedContainer(questions[0]);
	if (isPlainRecord(question) && decodeEncodedContainer(question.sonar) == null)
		return { outcome: "reject", code: "ask-sonar-metadata-required" };
	return undefined;
}

const ordinaryAskSchema = z.object({
	questions: z.array(OrdinaryQuestionItem).min(1).describe("questions to ask"),
});

export type AskToolInput = z.infer<typeof askSchema>;

/** Result for a single question */
export interface QuestionResult {
	id: string;
	question: string;
	options: string[];
	multi: boolean;
	selectedOptions: string[];
	customInput?: string;
}

export interface AskToolDetails {
	question?: string;
	options?: string[];
	multi?: boolean;
	selectedOptions?: string[];
	customInput?: string;
	/** Set when the user answered with a clarification question instead of a choice. */
	clarificationQuestion?: string;
	/** Multi-part question mode */
	results?: QuestionResult[];
}

// =============================================================================
// Constants
// =============================================================================

const OTHER_OPTION = "Other (type your own)";
const RECOMMENDED_SUFFIX = " (Recommended)";

/** A one-shot local receipt used to normalize legacy string answer sources. */
function legacyAskReceipt(value: string): {
	source: "remote";
	interaction: AskRemoteInteraction;
	settle(settlement: AskSettlement): Promise<AskSettlementResult>;
} {
	let settled: Promise<AskSettlementResult> | undefined;
	return {
		interaction: { kind: "value", value },
		source: "remote",
		settle(settlement) {
			if (!settled) {
				settled = Promise.resolve(
					settlement.kind === "commit"
						? { kind: "committed", ack: { status: "failed", reason: "unsupported" } }
						: settlement.kind === "invalid"
							? { kind: "invalid_closed" }
							: { kind: "resolved_without_commit" },
				);
			}
			return settled;
		},
	};
}
const SONAR_SELECTOR_SCROLL_TITLE_ROWS = Number.MAX_SAFE_INTEGER;
const SONAR_RECORDER_AWAIT_TIMEOUT_MS = 250;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function awaitSonarRecorderPersistence(persistence: Promise<void>): Promise<void> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			persistence,
			new Promise<never>((_resolve, reject) => {
				timeout = setTimeout(
					() => reject(new Error(`timed out after ${SONAR_RECORDER_AWAIT_TIMEOUT_MS}ms`)),
					SONAR_RECORDER_AWAIT_TIMEOUT_MS,
				);
			}),
		]);
	} catch (error) {
		logger.warn(`ask: sonar round recording failed: ${errorMessage(error)}`);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function getDoneOptionLabel(): string {
	return `${theme.status.success} Done selecting`;
}

/** Add "(Recommended)" suffix to the option at the given index if not already present */
function addRecommendedSuffix(labels: string[], recommendedIndex?: number): string[] {
	if (recommendedIndex === undefined || recommendedIndex < 0 || recommendedIndex >= labels.length) {
		return labels;
	}
	return labels.map((label, i) => {
		if (i === recommendedIndex && !label.endsWith(RECOMMENDED_SUFFIX)) {
			return label + RECOMMENDED_SUFFIX;
		}
		return label;
	});
}

function getAutoSelectionOnTimeout(optionLabels: string[], recommended?: number): string[] {
	if (optionLabels.length === 0) return [];
	if (typeof recommended === "number" && recommended >= 0 && recommended < optionLabels.length) {
		return [optionLabels[recommended]];
	}
	return [optionLabels[0]];
}

/** Strip "(Recommended)" suffix from a label */
function stripRecommendedSuffix(label: string): string {
	return label.endsWith(RECOMMENDED_SUFFIX) ? label.slice(0, -RECOMMENDED_SUFFIX.length) : label;
}

function formatNumberedOptionLabel(label: string, index: number): string {
	if (/^\s*\d+[.)]\s+/.test(label)) {
		return label;
	}
	return `${index + 1}. ${label}`;
}

function numberOptionLabels(labels: string[]): string[] {
	return labels.map(formatNumberedOptionLabel);
}

// =============================================================================
// Question Selection Logic
// =============================================================================

interface SelectionResult {
	selectedOptions: string[];
	customInput?: string;
	timedOut: boolean;
	navigation?: "back" | "forward";
	cancelled?: boolean;
}

interface NavigationControls {
	allowBack: boolean;
	allowForward: boolean;
	progressText?: string;
}
interface AskSingleQuestionOptions {
	recommended?: number;
	timeout?: number;
	signal?: AbortSignal;
	initialSelection?: Pick<SelectionResult, "selectedOptions" | "customInput">;
	navigation?: NavigationControls;
	scrollTitleRows?: number;
	otherOptionLabel?: string;
}

interface UIContext {
	select(
		prompt: string,
		options: string[],
		options_?: {
			initialIndex?: number;
			timeout?: number;
			signal?: AbortSignal;
			outline?: boolean;
			wrapFocused?: boolean;
			scrollTitleRows?: number;
			onTimeout?: () => void;
			onLeft?: () => void;
			onRight?: () => void;
			helpText?: string;
			customInput?: { optionLabel: string; onSubmit: (text: string) => void };
		},
	): Promise<string | undefined>;
	editor(
		title: string,
		prefill?: string,
		dialogOptions?: { signal?: AbortSignal },
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined>;
}

async function askSingleQuestion(
	ui: UIContext,
	question: string,
	optionLabels: string[],
	multi: boolean,
	options: AskSingleQuestionOptions = {},
): Promise<SelectionResult> {
	const { recommended, timeout, signal, initialSelection, navigation, scrollTitleRows } = options;
	const doneLabel = getDoneOptionLabel();
	const otherOptionLabel = options.otherOptionLabel ?? OTHER_OPTION;
	let selectedOptions = [...(initialSelection?.selectedOptions ?? [])];
	let customInput = initialSelection?.customInput;
	let timedOut = false;

	const selectOption = async (
		prompt: string,
		optionsToShow: string[],
		initialIndex?: number,
	): Promise<{
		choice: string | undefined;
		timedOut: boolean;
		navigation?: "back" | "forward";
		inlineInput?: string;
	}> => {
		let timeoutTriggered = false;
		const onTimeout = () => {
			timeoutTriggered = true;
		};
		// Inline custom input: the TUI selector keeps the question and option
		// list on screen and collects the "Other" text below the list, instead
		// of swapping to a separate editor screen that hides the question.
		let inlineInput: string | undefined;
		let navigationAction: "back" | "forward" | undefined;
		const baseHelpText = navigation
			? "up/down navigate  enter select  ←/→ question  esc cancel"
			: "up/down navigate  enter select  esc cancel";
		const helpText =
			scrollTitleRows === undefined
				? baseHelpText
				: navigation
					? "↑/↓ select  enter  ←/→ question  esc  PgUp/PgDn/Ctrl+u/d: question · Wheel: transcript"
					: "↑/↓ select  enter  esc  PgUp/PgDn/Ctrl+u/d: question · Wheel: transcript";
		const dialogOptions = {
			initialIndex,
			timeout,
			signal,
			outline: true,
			wrapFocused: true,
			scrollTitleRows,
			onTimeout,
			helpText,
			customInput: {
				optionLabel: otherOptionLabel,
				onSubmit: (text: string) => {
					inlineInput = text;
				},
			},
			onLeft: navigation?.allowBack
				? () => {
						navigationAction = "back";
					}
				: undefined,
			onRight: navigation?.allowForward
				? () => {
						navigationAction = "forward";
					}
				: undefined,
		};
		const startMs = Date.now();
		const choice = signal
			? await untilAborted(signal, () => ui.select(prompt, optionsToShow, dialogOptions))
			: await ui.select(prompt, optionsToShow, dialogOptions);
		if (!timeoutTriggered && choice === undefined && typeof timeout === "number") {
			timeoutTriggered = Date.now() - startMs >= timeout;
		}
		return { choice, timedOut: timeoutTriggered, navigation: navigationAction, inlineInput };
	};

	// Fallback for UI contexts that don't support inline custom input (they
	// resolve the "Other" label without invoking customInput.onSubmit).
	const promptForCustomInput = async (): Promise<{ input: string | undefined }> => {
		const dialogOptions = signal ? { signal } : undefined;
		const showCustomInput = () => ui.editor("Enter your response:", undefined, dialogOptions, { promptStyle: true });
		const input = signal ? await untilAborted(signal, showCustomInput) : await showCustomInput();
		return { input };
	};

	const promptWithProgress = navigation?.progressText ? `${question} (${navigation.progressText})` : question;
	if (multi) {
		const selected = new Set<string>(selectedOptions);
		let cursorIndex = Math.min(Math.max(recommended ?? 0, 0), Math.max(optionLabels.length - 1, 0));
		const firstSelected = selectedOptions[0];
		if (firstSelected) {
			const selectedIndex = optionLabels.indexOf(firstSelected);
			if (selectedIndex >= 0) cursorIndex = selectedIndex;
		}
		while (true) {
			const opts: string[] = [];

			for (const opt of optionLabels) {
				const checkbox = selected.has(opt) ? theme.checkbox.checked : theme.checkbox.unchecked;
				opts.push(`${checkbox} ${opt}`);
			}

			if (!navigation?.allowForward && selected.size > 0) {
				opts.push(doneLabel);
			}
			opts.push(otherOptionLabel);

			const prefix = selected.size > 0 ? `(${selected.size} selected) ` : "";
			const {
				choice,
				timedOut: selectTimedOut,
				navigation: arrowNavigation,
				inlineInput,
			} = await selectOption(`${prefix}${promptWithProgress}`, opts, cursorIndex);

			if (arrowNavigation) {
				return { selectedOptions: Array.from(selected), customInput, timedOut, navigation: arrowNavigation };
			}
			if (choice === undefined) {
				if (selectTimedOut) {
					timedOut = true;
					break;
				}
				return { selectedOptions: Array.from(selected), customInput, timedOut, cancelled: true };
			}
			if (choice === doneLabel) break;

			if (choice === otherOptionLabel) {
				if (selectTimedOut) {
					timedOut = true;
					break;
				}
				const input = inlineInput !== undefined ? inlineInput : (await promptForCustomInput()).input;
				if (input === undefined) {
					break;
				}
				customInput = input;
				break;
			}

			const selectedIdx = opts.indexOf(choice);
			if (selectedIdx >= 0) {
				cursorIndex = selectedIdx;
			}

			const checkedPrefix = `${theme.checkbox.checked} `;
			const uncheckedPrefix = `${theme.checkbox.unchecked} `;
			let opt: string | undefined;
			if (choice.startsWith(checkedPrefix)) {
				opt = choice.slice(checkedPrefix.length);
			} else if (choice.startsWith(uncheckedPrefix)) {
				opt = choice.slice(uncheckedPrefix.length);
			}
			if (opt) {
				if (selected.has(opt)) {
					selected.delete(opt);
				} else {
					selected.add(opt);
				}
			}

			if (selectTimedOut) {
				timedOut = true;
				break;
			}
		}
		selectedOptions = Array.from(selected);
	} else {
		const displayLabels = addRecommendedSuffix(optionLabels, recommended);
		const optionsWithNavigation = [...displayLabels, otherOptionLabel];

		let initialIndex = recommended;
		const previouslySelected = selectedOptions[0];
		if (previouslySelected) {
			const selectedIndex = optionLabels.indexOf(previouslySelected);
			if (selectedIndex >= 0) initialIndex = selectedIndex;
		} else if (customInput !== undefined) {
			initialIndex = displayLabels.length;
		}
		if (initialIndex !== undefined) {
			const maxIndex = Math.max(optionsWithNavigation.length - 1, 0);
			initialIndex = Math.max(0, Math.min(initialIndex, maxIndex));
		}

		const {
			choice,
			timedOut: selectTimedOut,
			navigation: arrowNavigation,
			inlineInput,
		} = await selectOption(promptWithProgress, optionsWithNavigation, initialIndex);
		timedOut = selectTimedOut;

		if (arrowNavigation) {
			return { selectedOptions, customInput, timedOut, navigation: arrowNavigation };
		}
		if (choice === undefined) {
			if (!timedOut) {
				return { selectedOptions, customInput, timedOut, cancelled: true };
			}
		} else if (choice === otherOptionLabel) {
			if (!selectTimedOut) {
				const input = inlineInput !== undefined ? inlineInput : (await promptForCustomInput()).input;
				if (input !== undefined) {
					customInput = input;
					selectedOptions = [];
				}
				// If input was dismissed (undefined), keep prior selectedOptions/customInput intact
			}
		} else {
			const index = displayLabels.indexOf(choice);
			const selected = index >= 0 ? optionLabels[index] : choice;
			if (selected !== undefined && optionLabels.includes(selected)) {
				selectedOptions = [selected];
				customInput = undefined;
			} else {
				// A remote answer (e.g. a typed Telegram reply) that is not one of the
				// listed options is the "provide my own" custom input — recorded the same
				// as picking Other and typing it. The local selector can only ever return
				// a listed entry, so this branch is reached only for free-text answers.
				customInput = choice;
				selectedOptions = [];
			}
		}
		if (navigation?.allowForward) {
			return { selectedOptions, customInput, timedOut, navigation: "forward" };
		}
	}

	if (timedOut && selectedOptions.length === 0 && customInput === undefined) {
		selectedOptions = getAutoSelectionOnTimeout(optionLabels, recommended);
	}

	return { selectedOptions, customInput, timedOut };
}

function formatQuestionResult(result: QuestionResult): string {
	if (result.customInput !== undefined) {
		return `${result.id}: "${result.customInput}"`;
	}
	if (result.selectedOptions.length > 0) {
		return result.multi
			? `${result.id}: [${result.selectedOptions.join(", ")}]`
			: `${result.id}: ${result.selectedOptions[0]}`;
	}
	return `${result.id}: (cancelled)`;
}

// =============================================================================
// Tool Class
// =============================================================================

type AskParams = AskToolInput;
type AskParametersSchema =
	| typeof ordinaryAskSchema
	| typeof askSchema
	| typeof topologyAskSchema
	| typeof postTopologyAskSchema;

/**
 * Ask tool for interactive user prompting during execution.
 *
 * Allows gathering user preferences, clarifying instructions, and getting decisions
 * on implementation choices as the agent works.
 */
export class AskTool implements AgentTool<AskParametersSchema, AskToolDetails> {
	readonly name = "ask";
	readonly label = "Ask";
	readonly summary = "Ask the user a clarifying question";
	readonly description: string;
	/**
	 * Provider-facing metadata authority follows the durable sonar stage:
	 * Round 0 may lock an intent contract, later rounds may only review it, and a
	 * session with no active interview exposes (and accepts) no metadata at all.
	 * A host that does not track interview stages at all cannot fail closed on
	 * one, so it keeps the complete (still mutually exclusive) metadata union.
	 */
	get parameters(): AskParametersSchema {
		if (typeof this.session.getSonarAskStage !== "function") return askSchema;
		const stage = this.session.getSonarAskStage();
		if (stage === "topology") return topologyAskSchema;
		if (stage === "post-topology") return postTopologyAskSchema;
		return ordinaryAskSchema;
	}
	readonly rawArgumentValidation = (arguments_: Record<string, unknown>): RawArgumentValidationResult =>
		askIntegrityRejection(arguments_, this.session.getSonarAskStage?.()) ?? { outcome: "passthrough" };
	readonly strict = true;
	/**
	 * These fields are rendered to the user and carry no executable or durable
	 * meaning. IDs and workflow/sonar metadata remain fail-closed.
	 */
	readonly displaySafeEscapedArgFields = ["questions.question", "questions.options.label"] as const;
	readonly loadMode = "discoverable";

	constructor(private readonly session: ToolSession) {
		this.description = prompt.render(askDescription);
	}

	static createIf(session: ToolSession): AskTool | null {
		return session.hasUI || session.getWorkflowGateEmitter?.() ? new AskTool(session) : null;
	}

	/** Send terminal notification when ask tool is waiting for input */
	#sendAskNotification(): void {
		const method = this.session.settings.get("ask.notify");
		if (method === "off") return;
		TERMINAL.sendNotification("Waiting for input");
	}

	/**
	 * Record a resolved sonar round when the question carries structured
	 * metadata. The runtime owns durable record/merge semantics; this tool is only the
	 * caller. Best-effort: a state-write hiccup must not break the user's answer flow.
	 */
	async #recordSonarRound(
		q: AskParams["questions"][number],
		selectedOptions: string[],
		customInput: string | undefined,
	): Promise<void> {
		const meta = q.sonar;
		if (!meta) return;
		// A stage/kind override addresses a non-sonar gate; recording it as
		// an interview round would corrupt the interview state.
		if (q.workflowGate && (q.workflowGate.stage !== "sonar" || q.workflowGate.kind !== "question")) return;
		const cwd = this.session.cwd;
		const sessionId = this.session.getSessionId?.() ?? undefined;
		const statePath = sonarStatePath(cwd, sessionId);
		await awaitSonarRecorderPersistence(
			appendOrMergeSonarRound(
				cwd,
				statePath,
				{
					round: meta.round,
					round_id: meta.round_id,
					questionId: q.id,
					questionText: q.question,
					component: meta.component,
					dimension: meta.dimension,
					ambiguity: meta.ambiguity,
					selectedOptions,
					customInput,
					// The Round 0 manifest is locked from the confirmation answer itself, and any
					// later reduction is reviewed against that lock. Dropping them here leaves the
					// recorder nothing to bind, so the "locked intent" is never actually locked.
					intent_contract: "intent_contract" in meta ? meta.intent_contract : undefined,
					intent_review: "intent_review" in meta ? meta.intent_review : undefined,
				},
				{ sessionId },
			).then(async () => {
				await syncSonarRecorderHud(cwd, statePath, sessionId);
			}),
		);
	}

	async execute(
		_toolCallId: string,
		params: AskParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<AskToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<AskToolDetails>> {
		await assertVoyageAskAllowed(this.session.cwd, {
			sessionId: this.session.getSessionId?.(),
			activeSkillState: this.session.getActiveSkillState?.(),
		});
		// Recheck at execution time as well: direct SDK callers and a phase change
		// after tool-call validation must not open an unrecordable interview ask.
		params = askSchema.parse(
			validateToolArguments(
				{
					name: this.name,
					description: this.description,
					parameters: this.parameters,
					rawArgumentValidation: this.rawArgumentValidation,
				},
				{ type: "toolCall", id: _toolCallId, name: this.name, arguments: params },
			),
		);
		const gateEmitter = this.session.getWorkflowGateEmitter?.();
		// A negotiated unattended run answers through workflow gates even when a UI
		// exists; otherwise gates are the headless answer path only.
		const canUseWorkflowGate =
			gateEmitter?.supportsRemoteGateAnswers() === true &&
			(gateEmitter.isUnattended?.() === true || !context?.hasUI);

		// Headless fallback: unattended workflow gates are the non-TUI answer path.
		if (!canUseWorkflowGate && (!context?.hasUI || !context.ui)) {
			context?.abort();
			throw new ToolAbortError("Ask tool requires interactive mode");
		}

		const extensionUi = context?.ui;
		let activeRemoteReceipt: AskRemoteReceipt | undefined;
		let remoteGeneration = 0;
		type RemoteRaceResult = {
			winner: "remote";
			value: string;
			receipt: AskRemoteReceipt;
			settlement?: AskSettlement;
		};
		const ignoreRemoteAnswerFailure = (error: unknown): Promise<never> => {
			if (!(error instanceof Error && error.name === "AbortError")) {
				logger.warn("Ask remote answer source failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return new Promise<never>(() => {});
		};
		const settleActiveRemote = async (settlement: AskSettlement): Promise<void> => {
			const receipt = activeRemoteReceipt;
			activeRemoteReceipt = undefined;
			if (receipt) await receipt.settle(settlement);
		};
		// Headless/SDK sessions never initialize the TUI theme and never render
		// checkbox-decorated labels, so any non-matching prefix is correct there.
		const checkbox = theme?.checkbox ?? { checked: "[x]", unchecked: "[ ]" };
		const checkedPrefix = `${checkbox.checked} `;
		const uncheckedPrefix = `${checkbox.unchecked} `;
		/** The option a displayed label stands for, without checkbox, numbering, or recommendation decoration. */
		const semanticLabel = (label: string): string =>
			stripRecommendedSuffix(
				(label.startsWith(checkedPrefix)
					? label.slice(checkedPrefix.length)
					: label.startsWith(uncheckedPrefix)
						? label.slice(uncheckedPrefix.length)
						: label
				).replace(/^\s*\d+[.)]\s+/, ""),
			);
		/** Turn a typed or legacy remote answer into a race result, or park forever when it cannot count. */
		const acceptRemoteAnswer = (
			answer: AskRemoteReceipt | string | undefined,
			generation: number,
			resolveValue: (receipt: AskRemoteReceipt, value: string) => RemoteRaceResult,
		): RemoteRaceResult | Promise<RemoteRaceResult> => {
			// undefined is not a valid remote answer (registration failed, or the local
			// UI already won and aborted us): never settle the race, let the local
			// selector decide instead of cancelling the ask.
			if (answer === undefined) return new Promise<never>(() => {});
			const receipt = typeof answer === "string" ? legacyAskReceipt(answer) : answer;
			if (generation !== remoteGeneration) {
				return receipt
					.settle({ kind: "resolve_without_commit", reason: "aborted" })
					.then(() => new Promise<never>(() => {}));
			}
			if (receipt.interaction.kind !== "value") {
				// No remote controls are advertised, so a control interaction has nothing to
				// act on: close it as invalid and keep waiting for a real answer.
				return receipt
					.settle({ kind: "invalid", reason: "invalid_control" })
					.then(() => new Promise<never>(() => {}));
			}
			return resolveValue(receipt, receipt.interaction.value);
		};
		const ui: UIContext = {
			select: (prompt, options, dialogOptions) => {
				if (!extensionUi) throw new ToolAbortError("Ask tool requires interactive mode");
				const source = this.session.getAskAnswerSource?.();
				if (!source) return extensionUi.select(prompt, options, dialogOptions);
				// Race the local UI against a remote answer (e.g. a Telegram reply via the
				// notifications SDK) so asks can be answered without RPC mode. First valid
				// answer wins; the loser is aborted so neither side is left hanging:
				//   - local wins  -> abort the remote source (marks the action resolved-locally)
				//   - remote wins -> abort the local selector so the TUI dialog actually closes
				// Typed sources (`awaitAnswerRequest`) hand back a receipt that is settled once
				// the answer is accepted, so SDK-routed interactions commit durably.
				const remoteController = new AbortController();
				const localController = new AbortController();
				const generation = ++remoteGeneration;
				// Propagate external cancellation to both race legs and invalidate late replies.
				const toolSignal = dialogOptions?.signal;
				const abortRace = () => {
					if (generation === remoteGeneration) remoteGeneration++;
					localController.abort();
					remoteController.abort();
				};
				if (toolSignal) {
					if (toolSignal.aborted) abortRace();
					else toolSignal.addEventListener("abort", abortRace, { once: true });
				}
				const request: AskAnswerRequest = { question: prompt, options, interaction: "selector", controls: [] };
				const remote = (
					source.awaitAnswerRequest
						? source.awaitAnswerRequest(request, remoteController.signal)
						: source.awaitAnswer(prompt, options, remoteController.signal)
				)
					.then(answer =>
						acceptRemoteAnswer(answer, generation, (receipt, remoteValue) => {
							const selectedValue =
								options.find(
									option =>
										option === remoteValue ||
										option === `${checkedPrefix}${remoteValue}` ||
										option === `${uncheckedPrefix}${remoteValue}`,
								) ?? remoteValue;
							if (semanticLabel(selectedValue) === OTHER_OPTION) {
								// "Other" only transitions to the custom editor; the answer arrives there.
								return {
									winner: "remote" as const,
									value: selectedValue,
									receipt,
									settlement: { kind: "resolve_without_commit", reason: "other_transition" },
								};
							}
							if (
								(selectedValue.startsWith(checkedPrefix) || selectedValue.startsWith(uncheckedPrefix)) &&
								options.includes(selectedValue)
							) {
								// Multi-select: a listed entry toggles and the question is shown again.
								return {
									winner: "remote" as const,
									value: selectedValue,
									receipt,
									settlement: { kind: "resolve_without_commit", reason: "toggle" },
								};
							}
							return { winner: "remote" as const, value: selectedValue, receipt };
						}),
					)
					.catch(ignoreRemoteAnswerFailure);
				const local = extensionUi
					.select(prompt, options, { ...dialogOptions, signal: localController.signal })
					.then(answer => {
						if (generation === remoteGeneration) remoteGeneration++;
						remoteController.abort();
						return { winner: "local" as const, value: answer };
					})
					.catch(error => {
						if (generation === remoteGeneration) remoteGeneration++;
						remoteController.abort();
						throw error;
					});
				// The losing selector may reject when aborted after the race already settled;
				// swallow that so it is not an unhandled rejection (the race result is unaffected).
				void local.catch(() => undefined);
				return Promise.race([local, remote]).then(async result => {
					if (result.winner === "remote") {
						localController.abort();
						if (result.settlement) await result.receipt.settle(result.settlement);
						else activeRemoteReceipt = result.receipt;
					} else {
						void remote.then(remoteResult =>
							remoteResult.receipt.settle({ kind: "resolve_without_commit", reason: "aborted" }),
						);
					}
					return result.value;
				});
			},
			editor: (title, prefill, dialogOptions, editorOptions) => {
				if (!extensionUi) throw new ToolAbortError("Ask tool requires interactive mode");
				const source = this.session.getAskAnswerSource?.();
				if (!source) return extensionUi.editor(title, prefill, dialogOptions, editorOptions);
				// Race the local editor against a remote free-text answer so "Other / type
				// your own" custom input can be provided remotely (e.g. a typed Telegram
				// reply) instead of blocking on the local-only editor. Mirrors `select`.
				const remoteController = new AbortController();
				const localController = new AbortController();
				const generation = ++remoteGeneration;
				const toolSignal = dialogOptions?.signal;
				const abortRace = () => {
					if (generation === remoteGeneration) remoteGeneration++;
					localController.abort();
					remoteController.abort();
				};
				if (toolSignal) {
					if (toolSignal.aborted) abortRace();
					else toolSignal.addEventListener("abort", abortRace, { once: true });
				}
				const request: AskAnswerRequest = {
					question: title,
					options: [],
					interaction: "custom_editor",
					controls: [],
				};
				const remote = (
					source.awaitAnswerRequest
						? source.awaitAnswerRequest(request, remoteController.signal)
						: source.awaitAnswer(title, [], remoteController.signal)
				)
					.then(answer =>
						acceptRemoteAnswer(answer, generation, (receipt, value) => ({
							winner: "remote" as const,
							value,
							receipt,
						})),
					)
					.catch(ignoreRemoteAnswerFailure);
				const local = extensionUi
					.editor(title, prefill, { ...(dialogOptions ?? {}), signal: localController.signal }, editorOptions)
					.then(answer => {
						if (generation === remoteGeneration) remoteGeneration++;
						remoteController.abort();
						return { winner: "local" as const, value: answer };
					})
					.catch(error => {
						if (generation === remoteGeneration) remoteGeneration++;
						remoteController.abort();
						throw error;
					});
				void local.catch(() => undefined);
				return Promise.race([local, remote]).then(result => {
					if (result.winner === "remote") {
						activeRemoteReceipt = result.receipt;
						localController.abort();
					} else {
						void remote.then(remoteResult =>
							remoteResult.receipt.settle({ kind: "resolve_without_commit", reason: "aborted" }),
						);
					}
					return result.value;
				});
			},
		};

		// Determine timeout based on settings and plan mode
		const planModeEnabled = this.session.getPlanModeState?.()?.enabled ?? false;
		// Settings.get("ask.timeout") returns seconds (0 = disabled), convert to ms
		const timeoutSeconds = this.session.settings.get("ask.timeout");
		const settingsTimeout = timeoutSeconds === 0 ? null : timeoutSeconds * 1000;
		const timeout = planModeEnabled ? null : settingsTimeout;

		// Send notification if waiting and not suppressed
		this.#sendAskNotification();

		const askQuestion = async (
			q: AskParams["questions"][number],
			options?: {
				previous?: QuestionResult;
				navigation?: NavigationControls;
				navigationLabel?: "Next" | "Done";
			},
		) => {
			const rawOptionLabels = q.options.map(o => o.label);
			const requiresDecision = q.workflowGate?.kind === "approval" || q.workflowGate?.kind === "execution";
			// Unattended (#316/#323/G011): route the question through the workflow-gate
			// emitter instead of the interactive UI; the external agent answers over RPC.
			if (gateEmitter && canUseWorkflowGate) {
				const gateQuestion = {
					id: q.id,
					question: q.question,
					options: q.options,
					multi: q.multi,
					// Interactive multi-select allows finishing with nothing selected
					// ("Next"); the gate path must keep the same empty-answer semantics.
					allowEmpty: q.multi === true,
					navigationLabel: options?.navigationLabel,
					recommended: q.recommended,
					workflowGate: q.workflowGate,
					sonar: q.sonar,
				};
				const answer = await gateEmitter.emitGate(questionToGate(gateQuestion));
				const decoded = gateAnswerToResult(gateQuestion, answer);
				return {
					optionLabels: rawOptionLabels,
					selectedOptions: decoded.selectedOptions,
					customInput: decoded.customInput,
					clarificationQuestion: decoded.clarificationQuestion,
					navigation: undefined as NavigationControls | undefined,
					cancelled: false,
					timedOut: false,
				};
			}
			for (;;)
				try {
					const sonarPrompt = formatSonarSelectorPrompt(q.question);
					const isSonarQuestion = sonarPrompt !== null || q.sonar !== undefined;
					const displayQuestion = sonarPrompt ?? q.question;
					const shouldNumberOptions = isSonarQuestion || isSonarAskQuestion(q.question);
					const optionLabels = shouldNumberOptions ? numberOptionLabels(rawOptionLabels) : rawOptionLabels;
					const initialSelection =
						shouldNumberOptions && options?.previous
							? {
									...options.previous,
									selectedOptions: options.previous.selectedOptions.map(selected => {
										const rawIndex = rawOptionLabels.indexOf(selected);
										return rawIndex >= 0 ? (optionLabels[rawIndex] ?? selected) : selected;
									}),
								}
							: options?.previous;
					const {
						selectedOptions: displaySelectedOptions,
						customInput,
						navigation,
						cancelled,
						timedOut,
					} = await askSingleQuestion(ui, displayQuestion, optionLabels, q.multi ?? false, {
						recommended: q.recommended,
						timeout: requiresDecision ? undefined : (timeout ?? undefined),
						signal,
						initialSelection,
						navigation: options?.navigation,
						scrollTitleRows: isSonarQuestion ? SONAR_SELECTOR_SCROLL_TITLE_ROWS : undefined,
						otherOptionLabel: shouldNumberOptions
							? formatNumberedOptionLabel(OTHER_OPTION, optionLabels.length)
							: undefined,
					});
					if (timedOut && requiresDecision) throw new ToolAbortError("Workflow approval timed out");
					const selectedOptions = shouldNumberOptions
						? displaySelectedOptions.map(selected => {
								const displayIndex = optionLabels.indexOf(selected);
								return displayIndex >= 0 ? (rawOptionLabels[displayIndex] ?? selected) : selected;
							})
						: displaySelectedOptions;
					if (activeRemoteReceipt) {
						// A remote answer won this question: settle its receipt with the outcome so
						// the answer source can acknowledge (commit) or release it.
						const settlement: AskSettlement =
							customInput !== undefined && customInput.trim().length === 0
								? { kind: "invalid", reason: "empty_custom" }
								: cancelled
									? { kind: "resolve_without_commit", reason: "cancelled" }
									: timedOut
										? { kind: "resolve_without_commit", reason: "timed_out" }
										: navigation === "back"
											? { kind: "resolve_without_commit", reason: "back_navigation" }
											: navigation === "forward" &&
													selectedOptions.length === 0 &&
													(customInput === undefined || customInput.trim().length === 0)
												? { kind: "resolve_without_commit", reason: "empty_navigation" }
												: selectedOptions.length > 0 || (customInput?.trim().length ?? 0) > 0
													? { kind: "commit" }
													: { kind: "resolve_without_commit", reason: "cancelled" };
						await settleActiveRemote(settlement);
						// An empty remote custom answer is rejected, not recorded: ask again.
						if (settlement.kind === "invalid") continue;
					}
					return {
						optionLabels: rawOptionLabels,
						selectedOptions,
						customInput,
						clarificationQuestion: undefined as string | undefined,
						navigation,
						cancelled,
						timedOut,
					};
				} catch (error) {
					await settleActiveRemote({
						kind: "resolve_without_commit",
						reason: error instanceof Error && error.name === "AbortError" ? "aborted" : "exception",
					});
					if (error instanceof Error && error.name === "AbortError") {
						throw new ToolAbortError("Ask input was cancelled");
					}
					throw error;
				}
		};

		// A new Blueprint approval gate supersedes any earlier token, however it is packaged or answered.
		// Only the single-question path below may issue a new one.
		const isBlueprintApproval = (q: AskParams["questions"][number]) =>
			q.workflowGate?.stage === "blueprint" && q.workflowGate.kind === "approval";
		if (params.questions.some(isBlueprintApproval)) this.session.blueprintApproval = undefined;

		if (params.questions.length === 1) {
			const [q] = params.questions;
			const approval = isBlueprintApproval(q);
			const sessionId =
				approval && !q.multi && !this.session.taskDepth && !this.session.currentAgentType
					? this.session.getSessionId?.()
					: undefined;
			const revision = sessionId ? await readBlueprintFinalRevision(this.session.cwd, sessionId) : undefined;
			const { optionLabels, selectedOptions, customInput, clarificationQuestion, cancelled, timedOut } =
				await askQuestion(q);

			if (clarificationQuestion !== undefined) {
				return this.#clarificationResult(q, optionLabels, clarificationQuestion);
			}
			if (!timedOut && (cancelled || (selectedOptions.length === 0 && customInput === undefined))) {
				context?.abort();
				throw new ToolAbortError("Ask tool was cancelled by the user");
			}
			await this.#recordSonarRound(q, selectedOptions, customInput);
			if (
				sessionId &&
				revision &&
				!signal?.aborted &&
				!timedOut &&
				!cancelled &&
				customInput === undefined &&
				selectedOptions.length === 1
			) {
				const label = stripRecommendedSuffix(selectedOptions[0]!).trim().toLowerCase();
				const target =
					label === "approve execution via voyage"
						? "voyage"
						: label === "approve execution via octo"
							? "octo"
							: undefined;
				if (target) this.session.blueprintApproval = { sessionId, revision, target };
			}
			const details: AskToolDetails = {
				question: q.question,
				options: optionLabels,
				multi: q.multi ?? false,
				selectedOptions,
				customInput,
			};

			const responseParts: string[] = [];
			if (selectedOptions.length > 0) {
				responseParts.push(
					q.multi ? `User selected: ${selectedOptions.join(", ")}` : `User selected: ${selectedOptions[0]}`,
				);
			}
			if (customInput !== undefined) {
				responseParts.push(
					customInput.includes("\n")
						? `User provided custom input:\n${customInput
								.split("\n")
								.map(line => `  ${line}`)
								.join("\n")}`
						: `User provided custom input: ${customInput}`,
				);
			}
			const responseText = responseParts.length > 0 ? responseParts.join("\n") : "User cancelled the selection";

			return { content: [{ type: "text" as const, text: responseText }], details };
		}

		const resultsByIndex: Array<QuestionResult | undefined> = Array.from({ length: params.questions.length });
		let questionIndex = 0;
		while (questionIndex < params.questions.length) {
			const q = params.questions[questionIndex]!;
			const previous = resultsByIndex[questionIndex];
			const navigation: NavigationControls = {
				allowBack: questionIndex > 0,
				allowForward: true,
				progressText: `${questionIndex + 1}/${params.questions.length}`,
			};
			const {
				optionLabels,
				selectedOptions,
				customInput,
				clarificationQuestion,
				navigation: navAction,
				cancelled,
				timedOut,
			} = await askQuestion(q, {
				previous,
				navigation,
				navigationLabel: questionIndex + 1 < params.questions.length ? "Next" : "Done",
			});

			// A clarification is an answer about the ask itself: stop the sequence and
			// surface the question instead of treating the empty selection as a cancel.
			if (clarificationQuestion !== undefined) {
				return this.#clarificationResult(q, optionLabels, clarificationQuestion);
			}
			if (cancelled && !timedOut) {
				context?.abort();
				throw new ToolAbortError("Ask tool was cancelled by the user");
			}

			resultsByIndex[questionIndex] = {
				id: q.id,
				question: q.question,
				options: optionLabels,
				multi: q.multi ?? false,
				selectedOptions,
				customInput,
			};

			await this.#recordSonarRound(q, selectedOptions, customInput);

			if (navAction === "back") {
				questionIndex = Math.max(0, questionIndex - 1);
				continue;
			}

			questionIndex += 1;
		}

		const results = resultsByIndex.map((result, index) => {
			if (result) return result;
			const q = params.questions[index]!;
			return {
				id: q.id,
				question: q.question,
				options: q.options.map(o => o.label),
				multi: q.multi ?? false,
				selectedOptions: [],
			};
		});

		const details: AskToolDetails = { results };
		const responseLines = results.map(formatQuestionResult);
		const responseText = `User answers:\n${responseLines.join("\n")}`;

		return { content: [{ type: "text" as const, text: responseText }], details };
	}

	/** A clarification answer surfaces the user's question instead of a selection. */
	#clarificationResult(
		q: AskParams["questions"][number],
		optionLabels: string[],
		clarificationQuestion: string,
	): AgentToolResult<AskToolDetails> {
		return {
			content: [
				{
					type: "text" as const,
					text: `User asked a clarification question about the choices: ${clarificationQuestion}`,
				},
			],
			details: {
				question: q.question,
				options: optionLabels,
				multi: q.multi ?? false,
				selectedOptions: [],
				customInput: undefined,
				clarificationQuestion,
			},
		};
	}
}

// =============================================================================
// TUI Renderer
// =============================================================================

interface AskRenderArgs {
	question?: string;
	options?: Array<{ label: string }>;
	multi?: boolean;
	questions?: Array<{
		id: string;
		question?: string;
		options?: Array<{ label: string }>;
		multi?: boolean;
	}>;
}

/** Render custom input as a single block with continuation lines (not one entry per line) */
function renderCustomInput(
	uiTheme: Theme,
	prefix: string,
	customInput: string,
	isLastEntry: boolean,
	includeLeadingNewline = true,
): string {
	const lines = customInput.split("\n");
	const branch = isLastEntry ? uiTheme.tree.last : uiTheme.tree.branch;
	const firstLine = lines[0] ?? "";
	let text = `${includeLeadingNewline ? "\n" : ""}${prefix}${uiTheme.fg("dim", branch)} ${uiTheme.styledSymbol("status.success", "success")} ${uiTheme.fg("toolOutput", firstLine)}`;
	const continuationIndent = isLastEntry ? "   " : `${uiTheme.fg("dim", uiTheme.tree.vertical)}  `;
	for (let i = 1; i < lines.length; i++) {
		text += `\n${prefix}${continuationIndent}   ${uiTheme.fg("toolOutput", lines[i])}`;
	}
	return text;
}

interface RenderOptionListEntry {
	prefix: string;
	label: string;
}

class AskOptionList implements Component {
	constructor(private readonly entries: RenderOptionListEntry[]) {}

	render(width: number): string[] {
		const lines: string[] = [];
		for (const entry of this.entries) {
			const prefixWidth = visibleWidth(entry.prefix);
			const availableWidth = Math.max(1, width - prefixWidth);
			const wrapped = wrapTextWithAnsi(entry.label, availableWidth);
			const continuation = " ".repeat(prefixWidth);
			for (let i = 0; i < wrapped.length; i++) {
				lines.push(`${i === 0 ? entry.prefix : continuation}${wrapped[i]}`);
			}
		}
		return lines;
	}

	invalidate(): void {}
}

export const askToolRenderer = {
	renderCall(args: AskRenderArgs, _options: RenderResultOptions, uiTheme: Theme): Component {
		const label = formatTitle("Ask", uiTheme);
		const mdTheme = getMarkdownTheme();
		const accentStyle = { color: (t: string) => uiTheme.fg("accent", t) };

		// Multi-part questions
		if (args.questions && args.questions.length > 0) {
			const container = new Container();
			container.addChild(new Text(`${label} ${uiTheme.fg("muted", `${args.questions.length} questions`)}`, 0, 0));

			for (let i = 0; i < args.questions.length; i++) {
				const q = args.questions[i];
				const question = q.question ?? "";
				const isLastQ = i === args.questions.length - 1;
				const qBranch = isLastQ ? uiTheme.tree.last : uiTheme.tree.branch;
				const continuation = isLastQ ? " " : uiTheme.tree.vertical;

				const meta: string[] = [];
				if (q.multi) meta.push("multi");
				if (q.options?.length) meta.push(`options:${q.options.length}`);
				const metaStr = meta.length > 0 ? uiTheme.fg("dim", ` · ${meta.join(" · ")}`) : "";

				container.addChild(
					new Text(` ${uiTheme.fg("dim", qBranch)} ${uiTheme.fg("dim", `[${q.id}]`)}${metaStr}`, 0, 0),
				);
				const sonarQuestion = renderSonarAskQuestion(question, uiTheme);
				container.addChild(sonarQuestion ?? new Markdown(question, 3, 0, mdTheme, accentStyle));

				const qOptions = q.options;
				if (qOptions?.length) {
					const entries = qOptions.map((opt, j) => {
						const isLastOpt = j === qOptions.length - 1;
						const optBranch = isLastOpt ? uiTheme.tree.last : uiTheme.tree.branch;
						const shouldNumberOption = sonarQuestion !== null || isSonarAskQuestion(question);
						const displayLabel = shouldNumberOption ? formatNumberedOptionLabel(opt.label, j) : opt.label;
						const optLabel = renderInlineMarkdown(displayLabel, mdTheme, t => uiTheme.fg("muted", t));
						return {
							prefix: ` ${uiTheme.fg("dim", continuation)}   ${uiTheme.fg("dim", optBranch)} ${uiTheme.fg("dim", uiTheme.checkbox.unchecked)} `,
							label: optLabel,
						};
					});
					container.addChild(new AskOptionList(entries));
				}
			}
			return container;
		}

		// Single question
		if (!args.question) {
			return new Text(formatErrorMessage("No question provided", uiTheme), 0, 0);
		}
		const question = args.question;

		const container = new Container();
		const meta: string[] = [];
		if (args.multi) meta.push("multi");
		if (args.options?.length) meta.push(`options:${args.options.length}`);
		container.addChild(new Text(`${label}${formatMeta(meta, uiTheme)}`, 0, 0));
		const sonarQuestion = renderSonarAskQuestion(question, uiTheme);
		container.addChild(sonarQuestion ?? new Markdown(question, 1, 0, mdTheme, accentStyle));

		const options = args.options;
		if (options?.length) {
			const entries = options.map((opt, i) => {
				const isLast = i === options.length - 1;
				const branch = isLast ? uiTheme.tree.last : uiTheme.tree.branch;
				const shouldNumberOption = sonarQuestion !== null || isSonarAskQuestion(question);
				const displayLabel = shouldNumberOption ? formatNumberedOptionLabel(opt.label, i) : opt.label;
				const optLabel = renderInlineMarkdown(displayLabel, mdTheme, t => uiTheme.fg("muted", t));
				return {
					prefix: ` ${uiTheme.fg("dim", branch)} ${uiTheme.fg("dim", uiTheme.checkbox.unchecked)} `,
					label: optLabel,
				};
			});
			container.addChild(new AskOptionList(entries));
		}

		return container;
	},

	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: AskToolDetails },
		_options: RenderResultOptions,
		uiTheme: Theme,
	): Component {
		const { details } = result;
		const mdTheme = getMarkdownTheme();
		const accentStyle = { color: (t: string) => uiTheme.fg("accent", t) };

		if (!details) {
			const txt = result.content[0];
			const fallback = txt?.type === "text" && txt.text ? txt.text : "";
			const header = renderStatusLine({ icon: "warning", title: "Ask" }, uiTheme);
			return new Text(`${header}\n${uiTheme.fg("dim", fallback)}`, 0, 0);
		}

		// Multi-part results
		if (details.results && details.results.length > 0) {
			const hasAnySelection = details.results.some(
				r => r.customInput !== undefined || (r.selectedOptions && r.selectedOptions.length > 0),
			);
			const header = renderStatusLine(
				{
					icon: hasAnySelection ? "success" : "warning",
					title: "Ask",
					meta: [`${details.results.length} questions`],
				},
				uiTheme,
			);
			const container = new Container();
			container.addChild(new Text(header, 0, 0));

			for (let i = 0; i < details.results.length; i++) {
				const r = details.results[i];
				const isLastQuestion = i === details.results.length - 1;
				const branch = isLastQuestion ? uiTheme.tree.last : uiTheme.tree.branch;
				const continuation = isLastQuestion ? "   " : `${uiTheme.fg("dim", uiTheme.tree.vertical)}  `;
				const hasSelection = r.customInput !== undefined || r.selectedOptions.length > 0;
				const statusIcon = hasSelection
					? uiTheme.styledSymbol("status.success", "success")
					: uiTheme.styledSymbol("status.warning", "warning");

				container.addChild(
					new Text(` ${uiTheme.fg("dim", branch)} ${statusIcon} ${uiTheme.fg("dim", `[${r.id}]`)}`, 0, 0),
				);
				container.addChild(
					renderSonarAskQuestion(r.question, uiTheme) ?? new Markdown(r.question, 3, 0, mdTheme, accentStyle),
				);

				const answerLines: string[] = [];
				for (let j = 0; j < r.selectedOptions.length; j++) {
					const isLast = j === r.selectedOptions.length - 1 && r.customInput === undefined;
					const optBranch = isLast ? uiTheme.tree.last : uiTheme.tree.branch;
					const selectedLabel = renderInlineMarkdown(r.selectedOptions[j], mdTheme, t =>
						uiTheme.fg("toolOutput", t),
					);
					answerLines.push(
						`${continuation}${uiTheme.fg("dim", optBranch)} ${uiTheme.fg("success", uiTheme.checkbox.checked)} ${selectedLabel}`,
					);
				}
				if (answerLines.length > 0) {
					container.addChild(new Text(answerLines.join("\n"), 0, 0));
				}
				if (r.customInput !== undefined) {
					container.addChild(new Text(renderCustomInput(uiTheme, continuation, r.customInput, true, false), 0, 0));
				} else if (r.selectedOptions.length === 0) {
					container.addChild(
						new Text(
							`${continuation}${uiTheme.fg("dim", uiTheme.tree.last)} ${uiTheme.styledSymbol("status.warning", "warning")} ${uiTheme.fg("warning", "Cancelled")}`,
							0,
							0,
						),
					);
				}
			}
			return container;
		}

		// Single question result
		if (!details.question) {
			const txt = result.content[0];
			const fallback = txt?.type === "text" && txt.text ? txt.text : "";
			return new Text(fallback, 0, 0);
		}

		const hasSelection =
			details.customInput !== undefined || (details.selectedOptions && details.selectedOptions.length > 0);
		const header = renderStatusLine({ icon: hasSelection ? "success" : "warning", title: "Ask" }, uiTheme);
		const container = new Container();
		container.addChild(new Text(header, 0, 0));
		container.addChild(
			renderSonarAskQuestion(details.question, uiTheme) ??
				new Markdown(details.question, 1, 0, mdTheme, accentStyle),
		);

		const answerLines: string[] = [];
		if (details.selectedOptions && details.selectedOptions.length > 0) {
			for (let i = 0; i < details.selectedOptions.length; i++) {
				const isLast = i === details.selectedOptions.length - 1 && details.customInput === undefined;
				const branch = isLast ? uiTheme.tree.last : uiTheme.tree.branch;
				const selectedLabel = renderInlineMarkdown(details.selectedOptions[i], mdTheme, t =>
					uiTheme.fg("toolOutput", t),
				);
				answerLines.push(
					` ${uiTheme.fg("dim", branch)} ${uiTheme.fg("success", uiTheme.checkbox.checked)} ${selectedLabel}`,
				);
			}
		}
		if (answerLines.length > 0) {
			container.addChild(new Text(answerLines.join("\n"), 0, 0));
		}
		if (details.customInput !== undefined) {
			container.addChild(new Text(renderCustomInput(uiTheme, " ", details.customInput, true, false), 0, 0));
		} else if (!details.selectedOptions || details.selectedOptions.length === 0) {
			container.addChild(
				new Text(
					` ${uiTheme.fg("dim", uiTheme.tree.last)} ${uiTheme.styledSymbol("status.warning", "warning")} ${uiTheme.fg("warning", "Cancelled")}`,
					0,
					0,
				),
			);
		}

		return container;
	},
};
