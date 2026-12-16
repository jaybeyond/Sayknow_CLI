import type { AssistantMessage } from "@sayknow-cli/ai";
import { logger } from "@sayknow-cli/utils";
import INTERRUPTED_AUTO_CONTINUE_PROMPT_RAW from "../../prompts/system/interrupted-auto-continue.md" with {
	type: "text",
};
import type { AgentSessionEvent } from "../../session/agent-session";

export const INTERRUPTED_AUTO_CONTINUE_PROMPT = INTERRUPTED_AUTO_CONTINUE_PROMPT_RAW.trim();

export const DEFAULT_INTERRUPTED_AUTO_CONTINUE_DELAY_MS = 1_500;
export const DEFAULT_INTERRUPTED_AUTO_CONTINUE_MAX_ATTEMPTS = 3;
export const MAX_INTERRUPTED_AUTO_CONTINUE_ATTEMPTS = 10;

const INTERRUPTED_PAUSE_NOTICES: ReadonlySet<string> = new Set([
	"The interrupted step was not resumed automatically. Send a message to continue.",
	"Automatic resume was already used for this request.",
]);

const NON_RECOVERABLE_ERROR_PATTERNS: readonly RegExp[] = [
	/\b(?:401|403)\b/u,
	/\b(?:unauthorized|forbidden|authentication failed|invalid api key|not logged in|permission denied)\b/iu,
	/\b(?:400|invalid_request_error|invalid request|bad request|model_not_found|context_length_exceeded)\b/iu,
	/\b(?:insufficient_quota|payment required|billing)\b/iu,
	/\b(?:cancelled by user|canceled by user|operation aborted)\b/iu,
];

export function isInterruptedPauseNotice(
	event: Pick<Extract<AgentSessionEvent, { type: "notice" }>, "source" | "message">,
): boolean {
	return event.source === "retry" && INTERRUPTED_PAUSE_NOTICES.has(event.message);
}

export function isNonRecoverableInterruptError(errorMessage: string | undefined): boolean {
	if (!errorMessage) return false;
	return NON_RECOVERABLE_ERROR_PATTERNS.some(pattern => pattern.test(errorMessage));
}

export function clampAutoContinueMaxAttempts(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_INTERRUPTED_AUTO_CONTINUE_MAX_ATTEMPTS;
	}
	return Math.max(0, Math.min(MAX_INTERRUPTED_AUTO_CONTINUE_ATTEMPTS, Math.floor(value)));
}

export interface InterruptedStepContinueHost {
	isEnabled(): boolean;
	maxAttempts(): number;
	delayMs?: number;
	hasQueuedUserInput(): boolean;
	isSessionBusy(): boolean;
	waitForIdle?: () => Promise<void>;
	getLastAssistantMessage(): AssistantMessage | undefined;
	showStatus(message: string): void;
	installEscapeHandler(onCancel: () => void): () => void;
	sendContinuationPrompt(prompt: string): Promise<void>;
}

/**
 * Interactive supervisor that automatically sends a bounded continuation turn when
 * AgentSession pauses an interrupted step instead of leaving the user to manually
 * send "continue". Preserves all low-level auto-resume safety guards and lets the
 * user cancel immediately with Esc or by submitting their own message.
 */
export class InterruptedStepContinueController {
	readonly #host: InterruptedStepContinueHost;
	#attempts = 0;
	#pendingTimer?: NodeJS.Timeout;
	#restoreEscape?: () => void;
	#expectingContinuationStart = false;
	#disposed = false;

	constructor(host: InterruptedStepContinueHost) {
		this.#host = host;
	}

	get attempts(): number {
		return this.#attempts;
	}

	get hasPendingContinuation(): boolean {
		return this.#pendingTimer !== undefined;
	}

	onAgentStart(): void {
		if (this.#expectingContinuationStart) {
			this.#expectingContinuationStart = false;
			return;
		}
		this.#clearPending();
		this.#attempts = 0;
	}

	onAssistantMessageEnd(message: AssistantMessage): void {
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		const hasToolCalls = message.content.some(block => block.type === "toolCall");
		if (!hasToolCalls) {
			this.#attempts = 0;
		}
	}

	handleRetryPauseNotice(event: Pick<Extract<AgentSessionEvent, { type: "notice" }>, "source" | "message">): boolean {
		if (this.#disposed || !isInterruptedPauseNotice(event)) return false;
		if (!this.#host.isEnabled()) return false;
		const maxAttempts = clampAutoContinueMaxAttempts(this.#host.maxAttempts());
		if (maxAttempts <= 0 || this.#attempts >= maxAttempts) return false;
		// Notice fires inside agent_end settlement while promptInFlight/retryPromise are still
		// unwinding; only queued user input blocks scheduling here. Busy state is re-checked
		// after settlement when the timer fires.
		if (this.#host.hasQueuedUserInput()) return false;

		const lastAssistant = this.#host.getLastAssistantMessage();
		if (lastAssistant?.stopReason === "aborted") return false;
		if (isNonRecoverableInterruptError(lastAssistant?.errorMessage)) return false;

		this.#clearPending();
		const nextAttempt = this.#attempts + 1;
		const delayMs = Math.max(0, this.#host.delayMs ?? DEFAULT_INTERRUPTED_AUTO_CONTINUE_DELAY_MS);
		this.#restoreEscape = this.#host.installEscapeHandler(() => {
			this.cancel(true);
		});
		this.#host.showStatus(
			`Interrupted step paused — continuing automatically (${nextAttempt}/${maxAttempts})… (Esc to cancel)`,
		);
		this.#pendingTimer = setTimeout(() => {
			this.#pendingTimer = undefined;
			this.#releaseEscapeHandler();
			void this.#dispatchContinuation();
		}, delayMs);
		return true;
	}

	cancel(notifyUser = false): void {
		const hadPending = this.#pendingTimer !== undefined;
		this.#clearPending();
		if (hadPending && notifyUser) {
			this.#host.showStatus("Cancelled automatic continuation.");
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#clearPending();
	}

	#clearPending(): void {
		if (this.#pendingTimer !== undefined) {
			clearTimeout(this.#pendingTimer);
			this.#pendingTimer = undefined;
		}
		this.#releaseEscapeHandler();
	}

	#releaseEscapeHandler(): void {
		if (this.#restoreEscape) {
			const restore = this.#restoreEscape;
			this.#restoreEscape = undefined;
			restore();
		}
	}

	async #dispatchContinuation(): Promise<void> {
		if (this.#disposed) return;
		if (!this.#host.isEnabled() || this.#host.hasQueuedUserInput()) return;
		if (this.#host.isSessionBusy() && this.#host.waitForIdle) {
			try {
				await this.#host.waitForIdle();
			} catch {
				return;
			}
		}
		if (this.#disposed || !this.#host.isEnabled() || this.#host.isSessionBusy() || this.#host.hasQueuedUserInput()) {
			return;
		}
		const maxAttempts = clampAutoContinueMaxAttempts(this.#host.maxAttempts());
		if (this.#attempts >= maxAttempts) return;

		this.#attempts += 1;
		this.#expectingContinuationStart = true;
		try {
			await this.#host.sendContinuationPrompt(INTERRUPTED_AUTO_CONTINUE_PROMPT);
		} catch (error) {
			logger.warn("Automatic continuation after interrupted step failed", {
				attempt: this.#attempts,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			this.#expectingContinuationStart = false;
		}
	}
}
