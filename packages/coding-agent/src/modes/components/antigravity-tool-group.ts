import { type Component, replaceTabs, truncateToWidth } from "@sayknow-cli/tui";
import { pluralize, sanitizeText } from "@sayknow-cli/utils";
import type { AntigravityToolActivity } from "../../antigravity/acp-runtime";
import { formatExpandHint, PREVIEW_LIMITS, TRUNCATE_LENGTHS } from "../../tools/render-utils";
import { theme } from "../theme/theme";

function sanitizeActivityTitle(title: string): string {
	return replaceTabs(sanitizeText(title))
		.replace(/\r?\n+/g, " ")
		.replace(/\s{2,}/g, " ")
		.trim();
}

function splitSanitizedOutputLines(output: string | undefined): string[] {
	if (!output) return [];
	const normalized = replaceTabs(sanitizeText(output)).replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n").map(line => line.trimEnd());
	while (lines.length > 0 && lines[0] === "") lines.shift();
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/**
 * Collapsible transcript component that groups consecutive Antigravity ACP
 * internal tool activities for a turn into one compact summary line by default,
 * expanding to a tree of individual calls on `ctrl+o`.
 */
export class AntigravityToolGroupComponent implements Component {
	#entries = new Map<string, AntigravityToolActivity>();
	#expanded = false;
	#manuallyExpanded: boolean | undefined;
	#cachedWidth: number | undefined;
	#cachedLines: string[] | undefined;

	get count(): number {
		return this.#entries.size;
	}

	addActivity(activity: AntigravityToolActivity): void {
		this.#entries.set(activity.toolCallId, activity);
		this.invalidate();
	}

	/** Applies automatic expansion unless this renderer instance has an explicit fold choice. */
	setExpanded(expanded: boolean): void {
		if (this.#manuallyExpanded !== undefined) return;
		if (this.#expanded === expanded) return;
		this.#expanded = expanded;
		this.invalidate();
	}

	/** Applies and pins an explicit fold choice for this renderer instance. */
	setManuallyExpanded(expanded: boolean): void {
		this.#manuallyExpanded = expanded;
		this.#expanded = expanded;
		this.invalidate();
	}

	invalidate(): void {
		this.#cachedWidth = undefined;
		this.#cachedLines = undefined;
	}

	render(width: number): string[] {
		if (width <= 0 || this.#entries.size === 0) return [];
		if (this.#cachedLines && this.#cachedWidth === width) {
			return this.#cachedLines;
		}
		const entries = [...this.#entries.values()];
		const lines =
			entries.length === 1
				? this.#renderSingle(entries[0], width)
				: this.#expanded
					? this.#renderExpanded(entries, width)
					: [this.#renderCollapsed(entries, width)];
		this.#cachedWidth = width;
		this.#cachedLines = lines;
		return lines;
	}

	#statusIcon(status: AntigravityToolActivity["status"]): string {
		return status === "failed" ? theme.fg("error", theme.status.error) : theme.fg("success", theme.status.success);
	}

	#renderSingle(entry: AntigravityToolActivity, width: number): string[] {
		const outputLines = splitSanitizedOutputLines(entry.output);
		const hasOutput = outputLines.length > 0;
		const header = this.#renderSingleHeader(entry, width, hasOutput && !this.#expanded);
		if (!hasOutput || !this.#expanded) {
			return [header];
		}
		const outputPrefix = `    ${theme.fg("dim", theme.tree.vertical)} `;
		return [
			header,
			...this.#renderOutputPreview(outputLines, entry.status, outputPrefix, PREVIEW_LIMITS.OUTPUT_EXPANDED, width),
		];
	}

	#renderSingleHeader(entry: AntigravityToolActivity, width: number, showExpandHint: boolean): string {
		const prefix = theme.fg("dim", "  ↳ Antigravity · ");
		const suffix = ` ${this.#statusIcon(entry.status)}`;
		const hint = showExpandHint ? formatExpandHint(theme, false, true) : "";
		const hintBlock = hint ? ` ${hint}` : "";
		const cleanTitle = sanitizeActivityTitle(entry.title) || entry.kind || "tool";
		const baseWidth = Bun.stringWidth(prefix) + Bun.stringWidth(suffix);
		const hintWidth = Bun.stringWidth(hintBlock);

		// Drop the expand hint on narrow widths before sacrificing the title or status icon.
		const includeHint = hintWidth > 0 && baseWidth + hintWidth + 8 <= width;
		const reserved = baseWidth + (includeHint ? hintWidth : 0);
		const titleBudget = width - reserved;
		if (titleBudget <= 0) {
			return truncateToWidth(`${prefix}${theme.fg("dim", cleanTitle)}${suffix}`, width);
		}
		const maxTitleWidth = Math.min(titleBudget, TRUNCATE_LENGTHS.CONTENT);
		const clipped = truncateToWidth(cleanTitle, maxTitleWidth);
		return truncateToWidth(`${prefix}${theme.fg("dim", clipped)}${suffix}${includeHint ? hintBlock : ""}`, width);
	}

	#renderOutputPreview(
		outputLines: readonly string[],
		status: AntigravityToolActivity["status"],
		indentPrefix: string,
		maxLines: number,
		width: number,
	): string[] {
		if (outputLines.length === 0) return [];
		const prefixWidth = Bun.stringWidth(indentPrefix);
		if (prefixWidth >= width) return [];
		const contentBudget = width - prefixWidth;
		const color = status === "failed" ? "error" : "toolOutput";
		const visible = outputLines.slice(0, maxLines);
		const rendered: string[] = [];
		for (const line of visible) {
			const clipped = truncateToWidth(line, contentBudget);
			rendered.push(truncateToWidth(`${indentPrefix}${theme.fg(color, clipped)}`, width));
		}
		const remaining = outputLines.length - visible.length;
		if (remaining > 0) {
			const more = truncateToWidth(`… ${remaining} more ${pluralize("line", remaining)}`, contentBudget);
			rendered.push(truncateToWidth(`${indentPrefix}${theme.fg("dim", more)}`, width));
		}
		return rendered;
	}

	#formatSummaryHeader(entries: readonly AntigravityToolActivity[]): string {
		let succeeded = 0;
		let failed = 0;
		for (const entry of entries) {
			if (entry.status === "failed") failed += 1;
			else succeeded += 1;
		}
		const countText = `${entries.length} ${pluralize("tool", entries.length)}`;
		const lead = theme.fg("dim", `  ↳ Antigravity · ${countText}`);
		if (failed === 0) {
			return `${lead} ${theme.fg("success", theme.status.success)}`;
		}
		if (succeeded === 0) {
			return `${lead} ${theme.fg("dim", "(")}${theme.fg("error", `${failed} ${theme.status.error}`)}${theme.fg("dim", ")")}`;
		}
		return `${lead} ${theme.fg("dim", "(")}${theme.fg("success", `${succeeded} ${theme.status.success}`)}${theme.fg("dim", ", ")}${theme.fg("error", `${failed} ${theme.status.error}`)}${theme.fg("dim", ")")}`;
	}

	#renderCollapsed(entries: readonly AntigravityToolActivity[], width: number): string {
		const header = this.#formatSummaryHeader(entries);
		const headerWidth = Bun.stringWidth(header);
		if (headerWidth >= width) {
			return truncateToWidth(header, width);
		}

		const hint = formatExpandHint(theme, false, true);
		const hintBlock = hint ? ` ${hint}` : "";
		const hintWidth = Bun.stringWidth(hintBlock);
		const lastEntry = entries[entries.length - 1];
		const lastTitle = lastEntry ? sanitizeActivityTitle(lastEntry.title) : "";

		// Drop the expand hint as a unit on narrow terminals before truncating the header.
		if (headerWidth + hintWidth > width) {
			return truncateToWidth(header, width);
		}

		const detailBudget = width - headerWidth - hintWidth;
		let detail = "";
		if (lastTitle && detailBudget >= 8) {
			const maxDetailTitle = Math.min(detailBudget - 3, TRUNCATE_LENGTHS.TITLE);
			detail = theme.fg("dim", ` · ${truncateToWidth(lastTitle, maxDetailTitle)}`);
		}
		return truncateToWidth(`${header}${detail}${hintBlock}`, width);
	}

	#renderExpanded(entries: readonly AntigravityToolActivity[], width: number): string[] {
		const lines: string[] = [truncateToWidth(this.#formatSummaryHeader(entries), width)];
		const total = entries.length;
		for (const [index, entry] of entries.entries()) {
			const isLast = index === total - 1;
			const connector = isLast ? theme.tree.last : theme.tree.branch;
			const icon = this.#statusIcon(entry.status);
			const rowPrefix = `    ${theme.fg("dim", connector)} ${icon} `;
			const titleBudget = width - Bun.stringWidth(rowPrefix);
			const cleanTitle = sanitizeActivityTitle(entry.title) || entry.kind || "tool";
			const rowTitle = titleBudget > 0 ? theme.fg("dim", truncateToWidth(cleanTitle, titleBudget)) : "";
			lines.push(truncateToWidth(`${rowPrefix}${rowTitle}`, width));

			const outputLines = splitSanitizedOutputLines(entry.output);
			if (outputLines.length > 0) {
				const outputPrefix = isLast ? "        " : `    ${theme.fg("dim", theme.tree.vertical)}   `;
				lines.push(
					...this.#renderOutputPreview(
						outputLines,
						entry.status,
						outputPrefix,
						PREVIEW_LIMITS.OUTPUT_COLLAPSED,
						width,
					),
				);
			}
		}
		return lines;
	}
}
