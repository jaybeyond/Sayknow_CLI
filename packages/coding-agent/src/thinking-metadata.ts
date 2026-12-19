export type ThinkingLevelValue = "inherit" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ThinkingModeValue = "effort" | "budget" | "google-level" | "anthropic-adaptive" | "anthropic-budget-effort";

/**
 * Provider/native-free structural view of a model used to format thinking level
 * and mode descriptions in UI selectors.
 */
export interface ThinkingMetadataModel {
	provider?: string;
	id?: string;
	api?: string;
	thinking?: {
		mode?: ThinkingModeValue;
		defaultLevel?: string;
	};
	compat?: object;
}

/**
 * Metadata used to render thinking selector values in the coding-agent UI.
 *
 * This module is intentionally provider/native-free so schema generation can
 * import settings metadata before native addons have been built in CI.
 */
export interface ThinkingLevelMetadata {
	value: ThinkingLevelValue;
	label: string;
	description: string;
}

export interface ThinkingModeMetadata {
	mode: ThinkingModeValue;
	label: string;
	description: string;
}

type ThinkingEffortValue = Exclude<ThinkingLevelValue, "inherit" | "off">;

const THINKING_LEVEL_METADATA: Record<ThinkingLevelValue, ThinkingLevelMetadata> = {
	inherit: {
		value: "inherit",
		label: "inherit",
		description: "Inherit session default",
	},
	off: { value: "off", label: "off", description: "No reasoning" },
	minimal: {
		value: "minimal",
		label: "min",
		description: "Very brief reasoning",
	},
	low: { value: "low", label: "low", description: "Light reasoning" },
	medium: {
		value: "medium",
		label: "medium",
		description: "Moderate reasoning",
	},
	high: { value: "high", label: "high", description: "Deep reasoning" },
	xhigh: {
		value: "xhigh",
		label: "xhigh",
		description: "Extra-high reasoning",
	},
	max: {
		value: "max",
		label: "max",
		description: "Maximum reasoning",
	},
};

const ANTHROPIC_BUDGET_LABELS: Record<ThinkingEffortValue, string> = {
	minimal: "~1k",
	low: "~4k",
	medium: "~8k",
	high: "~16k",
	xhigh: "~32k",
	max: "~64k",
};

const BEDROCK_BUDGET_LABELS: Record<ThinkingEffortValue, string> = {
	minimal: "~1k",
	low: "~2k",
	medium: "~8k",
	high: "~16k",
	xhigh: "~16k",
	max: "~32k",
};

const GOOGLE_BUDGET_LABELS: Record<ThinkingEffortValue, string> = {
	minimal: "~1k",
	low: "~4k",
	medium: "~8k",
	high: "~16k",
	xhigh: "~24k",
	max: "~24k",
};

const GENERIC_BUDGET_LABELS: Record<ThinkingEffortValue, string> = {
	minimal: "~1k",
	low: "~2k",
	medium: "~8k",
	high: "~16k",
	xhigh: "~32k",
	max: "~64k",
};

const GOOGLE_LEVEL_LABELS: Record<ThinkingEffortValue, string> = {
	minimal: "MINIMAL",
	low: "LOW",
	medium: "MEDIUM",
	high: "HIGH",
	xhigh: "HIGH",
	max: "HIGH",
};

const ANTHROPIC_ADAPTIVE_EFFORT_LABELS: Record<ThinkingEffortValue, string> = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

function isBinaryToggleModel(model: ThinkingMetadataModel | undefined): boolean {
	if (model?.thinking?.mode !== "effort") return false;
	if (model.api !== "openai-completions" || model.provider === "kimi-code") return false;
	const compat = model.compat;
	if (!compat) return false;
	const format = "thinkingFormat" in compat ? compat.thinkingFormat : undefined;
	const supportsReasoningEffort = "supportsReasoningEffort" in compat ? compat.supportsReasoningEffort : undefined;
	return (format === "zai" || format === "qwen") && supportsReasoningEffort !== true;
}

function budgetLabelForModel(model: ThinkingMetadataModel, effort: ThinkingEffortValue): string {
	switch (model.api) {
		case "anthropic-messages":
			return ANTHROPIC_BUDGET_LABELS[effort];
		case "bedrock-converse-stream":
			return BEDROCK_BUDGET_LABELS[effort];
		case "google-generative-ai":
		case "google-gemini-cli":
		case "google-vertex":
			return GOOGLE_BUDGET_LABELS[effort];
		default:
			return GENERIC_BUDGET_LABELS[effort];
	}
}

/**
 * Returns display metadata for the model's thinking control mode.
 */
export function getThinkingModeMetadata(model: ThinkingMetadataModel | undefined): ThinkingModeMetadata | undefined {
	const mode = model?.thinking?.mode;
	if (!mode) return undefined;
	if (isBinaryToggleModel(model)) {
		return {
			mode,
			label: "on/off toggle",
			description: "Binary thinking toggle",
		};
	}
	switch (mode) {
		case "anthropic-adaptive":
			return { mode, label: "adaptive effort", description: "Anthropic adaptive thinking" };
		case "anthropic-budget-effort":
			return { mode, label: "budget + effort", description: "Thinking token budget + effort" };
		case "budget":
			return { mode, label: "token budget", description: "Fixed thinking token budget" };
		case "google-level":
			return { mode, label: "thinkingLevel", description: "Google thinkingLevel" };
		case "effort":
			return { mode, label: "reasoning effort", description: "Provider reasoning effort" };
	}
}

/**
 * Returns display metadata for a thinking selector, tailored to `model`'s
 * provider and thinking mode when supplied.
 */
export function getThinkingLevelMetadata(
	level: ThinkingLevelValue,
	model?: ThinkingMetadataModel,
): ThinkingLevelMetadata {
	const base = THINKING_LEVEL_METADATA[level];
	if (!model?.thinking?.mode || level === "inherit") {
		return base;
	}

	const binaryToggle = isBinaryToggleModel(model);
	if (level === "off") {
		return binaryToggle ? { ...base, description: "Disable thinking" } : base;
	}

	const effort = level as ThinkingEffortValue;
	const isDefault = model.thinking.defaultLevel === effort;
	const defaultSuffix = isDefault ? " [default]" : "";

	if (binaryToggle) {
		return { ...base, description: `Enable thinking (on/off toggle)${defaultSuffix}` };
	}

	switch (model.thinking.mode) {
		case "anthropic-adaptive": {
			const adaptiveEffort = ANTHROPIC_ADAPTIVE_EFFORT_LABELS[effort];
			return {
				...base,
				description: `Adaptive thinking (${adaptiveEffort} effort)${defaultSuffix}`,
			};
		}
		case "anthropic-budget-effort": {
			const budget = budgetLabelForModel(model, effort);
			return {
				...base,
				description: `${base.description} (${budget} budget + ${effort} effort)${defaultSuffix}`,
			};
		}
		case "budget": {
			const budget = budgetLabelForModel(model, effort);
			return {
				...base,
				description: `${base.description} (${budget} token budget)${defaultSuffix}`,
			};
		}
		case "google-level": {
			const googleLevel = GOOGLE_LEVEL_LABELS[effort];
			return {
				...base,
				description: `${base.description} (thinkingLevel: ${googleLevel})${defaultSuffix}`,
			};
		}
		case "effort":
			return {
				...base,
				description: `${base.description} (effort: ${effort})${defaultSuffix}`,
			};
	}
}
