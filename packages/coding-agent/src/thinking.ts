import { type ResolvedThinkingLevel, ThinkingLevel } from "@sayknow-cli/agent-core/thinking";
import {
	clampThinkingLevelForModel,
	type Effort,
	getSupportedEfforts,
	supportsThinkingOff,
	THINKING_EFFORTS,
} from "@sayknow-cli/ai/model-thinking";
import type { Model } from "@sayknow-cli/ai/types";

export {
	getThinkingLevelMetadata,
	getThinkingModeMetadata,
	type ThinkingLevelMetadata,
	type ThinkingMetadataModel,
	type ThinkingModeMetadata,
	type ThinkingModeValue,
} from "./thinking-metadata";

const THINKING_LEVELS = new Set<string>([ThinkingLevel.Inherit, ThinkingLevel.Off, ...THINKING_EFFORTS]);
const EFFORT_LEVELS = new Set<string>(THINKING_EFFORTS);

/**
 * Parses a provider-facing effort value.
 */
export function parseEffort(value: string | null | undefined): Effort | undefined {
	return value !== undefined && value !== null && EFFORT_LEVELS.has(value) ? (value as Effort) : undefined;
}

/**
 * Parses an agent-local thinking selector.
 */
export function parseThinkingLevel(value: string | null | undefined): ThinkingLevel | undefined {
	return value !== undefined && value !== null && THINKING_LEVELS.has(value) ? (value as ThinkingLevel) : undefined;
}

/**
 * Converts an agent-local selector into the effort sent to providers.
 */
export function toReasoningEffort(level: ThinkingLevel | undefined): Effort | undefined {
	if (level === undefined || level === ThinkingLevel.Off || level === ThinkingLevel.Inherit) {
		return undefined;
	}
	return level;
}

function fallbackEffortWhenOffUnsupported(model: Model | undefined): Effort | undefined {
	if (!model?.reasoning || supportsThinkingOff(model) || !model.thinking) {
		return undefined;
	}
	return model.thinking.defaultLevel ?? getSupportedEfforts(model)[0];
}

/**
 * Returns the selectable thinking levels for `model`, including `off` only when
 * the model supports disabling reasoning.
 */
export function getSelectableThinkingLevels(model: Model | undefined): ThinkingLevel[] {
	if (!model?.reasoning) {
		return [ThinkingLevel.Off];
	}
	let efforts: readonly Effort[];
	try {
		efforts = getSupportedEfforts(model);
	} catch {
		return [ThinkingLevel.Off];
	}
	const levels: ThinkingLevel[] = supportsThinkingOff(model) ? [ThinkingLevel.Off] : [];
	for (const effort of efforts) {
		const level = parseThinkingLevel(effort);
		if (level && !levels.includes(level)) {
			levels.push(level);
		}
	}
	return levels.length > 0 ? levels : [ThinkingLevel.Off];
}

/**
 * Resolves a selector against the current model while preserving explicit "off"
 * for models that support disabling reasoning, and clamping "off" to the model's
 * fallback effort for always-on reasoning models.
 */
export function resolveThinkingLevelForModel(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
): ResolvedThinkingLevel | undefined {
	if (level === undefined || level === ThinkingLevel.Inherit) {
		return undefined;
	}
	if (level === ThinkingLevel.Off) {
		return fallbackEffortWhenOffUnsupported(model) ?? ThinkingLevel.Off;
	}
	return clampThinkingLevelForModel(model, level);
}

export function clampExplicitThinkingLevelForModel(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
	if (level === undefined || level === ThinkingLevel.Inherit) {
		return level;
	}
	if (level === ThinkingLevel.Off) {
		return fallbackEffortWhenOffUnsupported(model) ?? ThinkingLevel.Off;
	}
	return clampThinkingLevelForModel(model, level);
}

/**
 * Fit a level carried over from a target's previous model onto the newly chosen
 * one. A model without reasoning drops it and an effort the model lacks clamps
 * to its nearest supported effort, so a persisted selector never names a level
 * the model cannot honour. Levels the user typed explicitly do not go through here.
 */
export function carryThinkingLevelToModel(model: Model, level: ThinkingLevel | undefined): ThinkingLevel | undefined {
	if (!model.reasoning) return undefined;
	// ponytail: without thinking metadata the supported efforts are unknown, so keep the level as-is.
	if (!model.thinking) return level;
	return clampExplicitThinkingLevelForModel(model, level);
}

export interface SelectorThinkingSuffix {
	selector: string;
	thinkingLevel?: ThinkingLevel;
	invalidSuffix?: string;
}

/** Split the final selector suffix once, preserving colons in model IDs. */
export function splitSelectorThinkingSuffix(selector: string): SelectorThinkingSuffix {
	const colonIndex = selector.lastIndexOf(":");
	if (colonIndex === -1) return { selector };

	const suffix = selector.slice(colonIndex + 1);
	const thinkingLevel = parseThinkingLevel(suffix);
	return thinkingLevel
		? { selector: selector.slice(0, colonIndex), thinkingLevel }
		: { selector: selector.slice(0, colonIndex), invalidSuffix: suffix };
}

export function formatClampedModelSelector(selector: string, model: Model | undefined): string {
	const slashIdx = selector.indexOf("/");
	if (slashIdx <= 0) return selector;
	const id = selector.slice(slashIdx + 1);
	const { selector: baseId, thinkingLevel } = splitSelectorThinkingSuffix(id);
	if (!thinkingLevel) return selector;
	const clamped = clampExplicitThinkingLevelForModel(model, thinkingLevel);
	return clamped && clamped !== ThinkingLevel.Inherit
		? `${selector.slice(0, slashIdx + 1)}${baseId}:${clamped}`
		: selector.slice(0, slashIdx + 1) + baseId;
}
