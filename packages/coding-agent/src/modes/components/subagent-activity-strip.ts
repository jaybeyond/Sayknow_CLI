import { type Component, truncateToWidth } from "@sayknow-cli/tui";
import { sanitizeText } from "@sayknow-cli/utils";
import type { ObservableSession, SessionObserverRegistry } from "../session-observer-registry";
import { theme } from "../theme/theme";

const MAX_ROWS = 3;

function sanitizeLabel(value: string): string {
	return sanitizeText(value.toWellFormed()).replace(/\s+/g, " ").trim();
}

function activityLabel(session: ObservableSession): string {
	const progress = session.progress;
	if (progress?.retryState) return "retrying";
	if (progress?.status === "paused") return "paused";
	if (progress?.status === "pending") return "queued";
	const activity = progress?.currentTool ?? progress?.lastIntent;
	return activity ? `running · ${sanitizeLabel(activity)}` : "running";
}

/** Passive, pinned summary of currently active subagents. */
export class SubagentActivityStripComponent implements Component {
	constructor(private readonly registry: Pick<SessionObserverRegistry, "getSessions">) {}

	#renderedSignature = "";

	update(width: number): boolean {
		const signature = this.render(width).join("\n");
		if (signature === this.#renderedSignature) return false;
		this.#renderedSignature = signature;
		return true;
	}

	invalidate(): void {
		// Rows are derived from the current snapshot on each render.
	}

	render(width: number): string[] {
		if (width <= 0) return [];
		const active = this.registry
			.getSessions()
			.filter(session => session.kind === "subagent" && session.status === "active");
		if (active.length === 0) return [];

		const visible = active.slice(0, MAX_ROWS);
		const rows = visible.map((session, index) => {
			if (index === MAX_ROWS - 1 && active.length > MAX_ROWS) {
				return theme.fg("muted", `  +${active.length - (MAX_ROWS - 1)} more active subagents`);
			}
			const label = sanitizeLabel(session.description ?? session.label) || "Subagent";
			const duration = session.progress?.durationMs;
			const elapsed = duration === undefined ? "" : ` · ${Math.floor(Math.max(0, duration) / 1000)}s`;
			return `${theme.fg("accent", "  ◌")} ${theme.fg("text", label)} ${theme.fg("muted", activityLabel(session) + elapsed)}`;
		});
		return rows.map(row => truncateToWidth(row, width));
	}
}
