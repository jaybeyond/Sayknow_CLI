import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { truncateToWidth } from "@sayknow-cli/tui";
import { sanitizeText } from "@sayknow-cli/utils";
import { resolveSkcTmuxCommand } from "../skc-runtime/tmux-common";
import type { SubagentExecutionIdentity } from "../task";
import type { ObservableSession } from "./session-observer-registry";

type TmuxResult = { exitCode: number | null; stdout?: { toString(): string } };
type TmuxSpawnSync = (command: string, args: string[], env: NodeJS.ProcessEnv) => TmuxResult;

function defaultSpawnSync(command: string, args: string[], env: NodeJS.ProcessEnv): TmuxResult {
	return Bun.spawnSync([command, ...args], { env, stdout: "pipe", stderr: "ignore" });
}

function sameIdentity(left: SubagentExecutionIdentity, right: SubagentExecutionIdentity): boolean {
	return (
		left.ownerId === right.ownerId && left.subagentId === right.subagentId && left.executionId === right.executionId
	);
}

function validPaneId(paneId: string | undefined): paneId is string {
	return typeof paneId === "string" && /^%\d+$/.test(paneId);
}

function safeLine(text: string): string {
	return truncateToWidth(sanitizeText(text.toWellFormed()).replace(/\s+/g, " ").trim(), 100);
}

function safeSnapshot(session: ObservableSession): string {
	const progress = session.progress;
	const lines = [
		"SKC subagent observer (read-only)",
		`Task: ${safeLine(session.description ?? session.label)}`,
		`State: ${session.status}`,
		`Updated: ${new Date(session.lastUpdate).toISOString()}`,
	];
	if (progress) {
		if (progress.retryState) lines.push("Waiting for provider retry");
		else if (progress.currentTool) lines.push(`Current tool: ${safeLine(progress.currentTool)}`);
		else if (progress.lastIntent) lines.push(`Activity: ${safeLine(progress.lastIntent)}`);
		if (progress.toolCount > 0) lines.push(`Tools: ${progress.toolCount}`);
		if (progress.durationMs !== undefined)
			lines.push(`Elapsed: ${Math.max(0, Math.floor(progress.durationMs / 1000))}s`);
		for (const output of progress.recentOutput.slice(0, 3).reverse()) {
			const preview = safeLine(output);
			if (preview) lines.push(`  ${preview}`);
		}
	}
	lines.push("Ctrl+S in the main pane opens details.");
	return `${lines.join("\n")}\n`;
}

/**
 * Owns a detached tmux pane which tails a per-view, sanitized progress snapshot.
 * The pane receives bounded previews, never commands, tool arguments, or session-file paths.
 */
export class TmuxSubagentObserver {
	#paneId?: string;
	#snapshotPath?: string;
	#identity?: SubagentExecutionIdentity;

	constructor(
		private readonly getSelected: () => ObservableSession | undefined,
		private readonly env: NodeJS.ProcessEnv = process.env,
		private readonly spawnSync: TmuxSpawnSync = defaultSpawnSync,
	) {}

	open(): { ok: true } | { ok: false; reason: "not_in_tmux" | "identity_unavailable" | "tmux_failed" } {
		const session = this.getSelected();
		if (!validPaneId(this.env.TMUX_PANE)) return { ok: false, reason: "not_in_tmux" };
		if (!session?.executionIdentity || session.status !== "active")
			return { ok: false, reason: "identity_unavailable" };
		this.close();
		this.#identity = { ...session.executionIdentity };
		try {
			this.#snapshotPath = path.join(
				fs.mkdtempSync(path.join(os.tmpdir(), "skc-subagent-observer-")),
				"progress.txt",
			);
			this.#writeSnapshot(session);
			const tmuxCommand = resolveSkcTmuxCommand(this.env);
			const result = this.spawnSync(
				tmuxCommand,
				[
					"split-window",
					"-d",
					"-v",
					"-l",
					"12",
					"-P",
					"-F",
					"#{pane_id}",
					"-t",
					this.env.TMUX_PANE,
					"/usr/bin/tail",
					"-F",
					this.#snapshotPath,
				],
				this.env,
			);
			const paneId = result.stdout?.toString().trim();
			if (result.exitCode !== 0 || !validPaneId(paneId)) {
				this.close();
				return { ok: false, reason: "tmux_failed" };
			}
			this.#paneId = paneId;
			return { ok: true };
		} catch {
			this.close();
			return { ok: false, reason: "tmux_failed" };
		}
	}

	sync(): void {
		if (!this.#identity) return;
		const session = this.getSelected();
		if (
			!session?.executionIdentity ||
			!sameIdentity(this.#identity, session.executionIdentity) ||
			session.status !== "active"
		) {
			this.close();
			return;
		}
		try {
			this.#writeSnapshot(session);
		} catch {
			this.close();
		}
	}

	close(): void {
		if (this.#paneId) {
			try {
				this.spawnSync(resolveSkcTmuxCommand(this.env), ["kill-pane", "-t", this.#paneId], this.env);
			} catch {
				// The parent may already have closed the pane/server.
			}
		}
		this.#paneId = undefined;
		this.#identity = undefined;
		if (this.#snapshotPath) {
			try {
				fs.rmSync(path.dirname(this.#snapshotPath), { recursive: true, force: true });
			} catch {
				// Snapshot cleanup must not affect the observed execution.
			}
		}
		this.#snapshotPath = undefined;
	}

	#writeSnapshot(session: ObservableSession): void {
		if (!this.#snapshotPath) return;
		const temporary = `${this.#snapshotPath}.next`;
		fs.writeFileSync(temporary, safeSnapshot(session), { encoding: "utf8", mode: 0o600 });
		fs.renameSync(temporary, this.#snapshotPath);
	}
}
