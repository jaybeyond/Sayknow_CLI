import type { Component } from "@sayknow-cli/tui";
import { Text } from "@sayknow-cli/tui";
import { sanitizeDisplayLine } from "@sayknow-cli/utils";
import type { RenderResultOptions } from "../../extensibility/custom-tools/types";
import type { Theme } from "../../modes/theme/theme";
import type { ComputerToolDetails } from "../computer";
import { formatBadge, formatErrorMessage, replaceTabs } from "../render-utils";

const MAX_RENDER_TEXT = 64;

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function sanitizeLabel(raw: string, maxLen = MAX_RENDER_TEXT): string {
	const cleaned = replaceTabs(sanitizeDisplayLine(raw)).trim();
	if (cleaned.length <= maxLen) return cleaned;
	return `${cleaned.slice(0, maxLen - 1)}…`;
}

/** Condition shape only (type and group size); targets, names, text and stream ids stay out of the summary. */
function summarizeCondition(raw: unknown): string | undefined {
	const condition = asRecord(raw);
	if (typeof condition.type !== "string") return undefined;
	const type = sanitizeLabel(condition.type, 24);
	return Array.isArray(condition.conditions) ? `${type}(${condition.conditions.length})` : type;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function summarizeArgs(args: unknown): string {
	const input = asRecord(args);
	const modePrefix = typeof input.mode === "string" ? `[${sanitizeLabel(input.mode, 16)}] ` : "";
	if (input.action === "batch" && Array.isArray(input.actions)) {
		return `${modePrefix}batch ${plural(input.actions.length, "step")}`;
	}
	if (input.action === "parallel" && Array.isArray(input.lanes)) {
		// Lane app names are omitted; only the shape is shown.
		const steps = input.lanes.reduce<number>((sum, lane) => {
			const actions = asRecord(lane).actions;
			return sum + (Array.isArray(actions) ? actions.length : 0);
		}, 0);
		return `${modePrefix}parallel ${plural(input.lanes.length, "lane")} ${plural(steps, "step")}`;
	}
	const action = typeof input.action === "string" ? sanitizeLabel(input.action, 32) : "computer";
	const parts = [`${modePrefix}${action}`];
	if (typeof input.app === "string") parts.push(sanitizeLabel(input.app));
	if (typeof input.element_id === "number") parts.push(`#${input.element_id}`);
	if (typeof input.target === "string") parts.push(sanitizeLabel(input.target));
	if (typeof input.ref === "string") parts.push(`ref ${sanitizeLabel(input.ref, 24)}`);
	if (input.action === "wait_for") {
		const condition = summarizeCondition(input.condition);
		if (condition) parts.push(`until ${condition}`);
	}
	if (input.action === "claim" && typeof input.window === "number") parts.push(`window ${input.window}`);
	// The lease id is a capability token; never echo it.
	if (input.action === "release") parts.push("lease");
	if (typeof input.x === "number" && typeof input.y === "number") parts.push(`@ ${input.x},${input.y}`);
	if (typeof input.to_x === "number" && typeof input.to_y === "number") parts.push(`→ ${input.to_x},${input.to_y}`);
	if (typeof input.scroll_x === "number" || typeof input.scroll_y === "number") {
		parts.push(`scroll ${input.scroll_x ?? 0},${input.scroll_y ?? 0}`);
	}
	if (Array.isArray(input.keys)) parts.push(`keys ${sanitizeLabel(input.keys.join("+"))}`);
	if (typeof input.ms === "number") parts.push(`${input.ms}ms`);
	return parts.join(" ");
}

export function summarizeComputerDetails(
	details: ComputerToolDetails | undefined,
	isError: boolean,
	theme: Theme,
): string {
	if (!details) return isError ? "Computer action failed" : "Computer action completed";
	const modeTag =
		details.dryRun || details.mode === "dry_run"
			? "[dry-run]"
			: details.mode === "background"
				? "[bg]"
				: details.mode === "drive"
					? "[drive]"
					: undefined;
	if ((details.action === "batch" || details.action === "parallel") && details.steps) {
		const successCount = details.steps.filter(s => s.status === "success").length;
		const parts: string[] = [];
		if (modeTag) parts.push(modeTag);
		parts.push(`${details.action} ${successCount}/${details.steps.length}`);
		if (details.screenshot) parts.push(`screenshot ${details.screenshot.widthPx}x${details.screenshot.heightPx}`);
		if (details.code) parts.push(theme.fg(isError ? "error" : "muted", details.code));
		return parts.join(" ");
	}
	const parts: string[] = [];
	if (modeTag) parts.push(modeTag);
	parts.push(details.action);
	if (details.axSnapshot) {
		parts.push(
			`${sanitizeLabel(details.axSnapshot.appName)} #snap:${details.axSnapshot.snapshotId} (${details.axSnapshot.elementCount} elements)`,
		);
	} else if (details.axAction) {
		parts.push(
			`${sanitizeLabel(details.axAction.appName)} #${details.axAction.elementId} ${sanitizeLabel(details.axAction.label)}`,
		);
	} else if (details.openResult) {
		parts.push(
			`${details.openResult.kind} ${sanitizeLabel(details.openResult.resolved)}${details.openResult.background ? " (bg)" : ""}`,
		);
	} else {
		if (details.app) parts.push(sanitizeLabel(details.app));
		if (details.elementId !== undefined) parts.push(`#${details.elementId}`);
		if (details.target) parts.push(sanitizeLabel(details.target));
	}
	if (details.action === "wait_for" && details.snapshotId !== undefined) parts.push(`#snap:${details.snapshotId}`);
	if (details.x !== undefined && details.y !== undefined) parts.push(`@ ${details.x},${details.y}`);
	if (details.toX !== undefined && details.toY !== undefined) parts.push(`→ ${details.toX},${details.toY}`);
	if (details.scrollX !== undefined || details.scrollY !== undefined)
		parts.push(`scroll ${details.scrollX ?? 0},${details.scrollY ?? 0}`);
	if (details.screenshot) {
		const shot = details.screenshot;
		parts.push(`screenshot ${shot.widthPx}x${shot.heightPx}`);
		if (shot.pngBytes !== undefined) parts.push(`${shot.pngBytes} bytes`);
		if (shot.captureId) parts.push(`capture ${sanitizeLabel(String(shot.captureId), 24)}`);
	}
	if (details.safetyVerdict && details.safetyVerdict !== "allow") {
		parts.push(`safety:${details.safetyVerdict}`);
	}
	if (details.supervisor) parts.push(`supervisor ${sanitizeLabel(details.supervisor, 24)}`);
	if (details.code) parts.push(theme.fg(isError ? "error" : "muted", details.code));
	return parts.join(" ");
}

export const computerToolRenderer = {
	renderCall(args: unknown, _options: RenderResultOptions, theme: Theme): Component {
		return new Text(`${formatBadge("computer", "accent", theme)} ${summarizeArgs(args)}`);
	},
	renderResult(
		result: { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean },
		_options: RenderResultOptions,
		theme: Theme,
	): Component {
		if (result.isError) {
			const details = result.details as ComputerToolDetails | undefined;
			return new Text(
				formatErrorMessage(details?.message ?? result.content.find(c => c.type === "text")?.text, theme),
			);
		}
		return new Text(
			`${formatBadge("computer", "success", theme)} ${summarizeComputerDetails(result.details as ComputerToolDetails | undefined, false, theme)}`,
		);
	},
	mergeCallAndResult: true,
};
