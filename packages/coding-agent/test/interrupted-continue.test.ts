import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@sayknow-cli/agent-core";
import type { AssistantMessage } from "@sayknow-cli/ai";
import { createMockModel } from "@sayknow-cli/ai/providers/mock";
import { AssistantMessageEventStream } from "@sayknow-cli/ai/utils/event-stream";
import { TempDir } from "@sayknow-cli/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import {
	INTERRUPTED_AUTO_CONTINUE_PROMPT,
	InterruptedStepContinueController,
	isInterruptedPauseNotice,
	isNonRecoverableInterruptError,
} from "../src/modes/controllers/interrupted-continue";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { inMemorySessionManager } from "./helpers/in-memory-session";

function makeAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "partial output" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "error",
		errorMessage: "The socket connection was closed unexpectedly.",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
		...overrides,
	};
}

describe("InterruptedStepContinueController", () => {
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		if (authStorage) {
			authStorage.close();
			authStorage = undefined;
		}
		if (tempDir) {
			tempDir.removeSync();
			tempDir = undefined;
		}
	});

	it("recognizes interrupted retry pause notices and filters unrelated notices", () => {
		expect(
			isInterruptedPauseNotice({
				source: "retry",
				message: "The interrupted step was not resumed automatically. Send a message to continue.",
			}),
		).toBe(true);
		expect(
			isInterruptedPauseNotice({
				source: "retry",
				message: "Automatic resume was already used for this request.",
			}),
		).toBe(true);
		expect(
			isInterruptedPauseNotice({
				source: "retry",
				message: "Resuming the interrupted step automatically.",
			}),
		).toBe(false);
		expect(
			isInterruptedPauseNotice({
				source: "other",
				message: "The interrupted step was not resumed automatically. Send a message to continue.",
			}),
		).toBe(false);
	});

	it("classifies non-recoverable auth, bad-request, billing, and user-abort errors", () => {
		expect(isNonRecoverableInterruptError("401 Unauthorized: invalid api key")).toBe(true);
		expect(isNonRecoverableInterruptError("403 Forbidden")).toBe(true);
		expect(isNonRecoverableInterruptError("400 invalid_request_error")).toBe(true);
		expect(isNonRecoverableInterruptError("insufficient_quota on billing account")).toBe(true);
		expect(isNonRecoverableInterruptError("Operation aborted")).toBe(true);
		expect(isNonRecoverableInterruptError("The socket connection was closed unexpectedly.")).toBe(false);
		expect(isNonRecoverableInterruptError("503 Service temporarily unavailable")).toBe(false);
		expect(isNonRecoverableInterruptError("Antigravity ACP stream stalled after 120s")).toBe(false);
	});

	it("schedules even while the interrupted prompt is still unwinding, then dispatches after idle up to maxAttempts", async () => {
		const sent: string[] = [];
		const statuses: string[] = [];
		let escapeHandler: (() => void) | undefined;
		let busy = true; // Notice fires while promptInFlightCount > 0 in AgentSession
		const controller = new InterruptedStepContinueController({
			isEnabled: () => true,
			maxAttempts: () => 2,
			delayMs: 10,
			hasQueuedUserInput: () => false,
			isSessionBusy: () => busy,
			waitForIdle: async () => {
				busy = false;
			},
			getLastAssistantMessage: () => makeAssistant(),
			showStatus: msg => statuses.push(msg),
			installEscapeHandler: onCancel => {
				escapeHandler = onCancel;
				return () => {
					escapeHandler = undefined;
				};
			},
			sendContinuationPrompt: async prompt => {
				controller.onAgentStart();
				sent.push(prompt);
			},
		});

		const pauseNotice = {
			source: "retry",
			message: "The interrupted step was not resumed automatically. Send a message to continue.",
		};

		// Attempt 1 (busy=true at notice time, settles before dispatch)
		expect(controller.handleRetryPauseNotice(pauseNotice)).toBe(true);
		expect(escapeHandler).toBeDefined();
		await Bun.sleep(30);
		expect(sent).toEqual([INTERRUPTED_AUTO_CONTINUE_PROMPT]);
		expect(controller.attempts).toBe(1);
		expect(escapeHandler).toBeUndefined();

		// Attempt 2
		busy = true;
		expect(
			controller.handleRetryPauseNotice({
				source: "retry",
				message: "Automatic resume was already used for this request.",
			}),
		).toBe(true);
		await Bun.sleep(30);
		expect(sent).toHaveLength(2);
		expect(controller.attempts).toBe(2);

		// Attempt 3 exceeds cap -> returns false so warning is surfaced to user
		expect(controller.handleRetryPauseNotice(pauseNotice)).toBe(false);
		expect(statuses.some(s => s.includes("(1/2)"))).toBe(true);
		expect(statuses.some(s => s.includes("(2/2)"))).toBe(true);

		// Normal completion resets the cap for future turns
		controller.onAssistantMessageEnd(makeAssistant({ stopReason: "stop", errorMessage: undefined }));
		expect(controller.attempts).toBe(0);
		expect(controller.handleRetryPauseNotice(pauseNotice)).toBe(true);
		controller.dispose();
	});

	it("cancels cleanly on Esc and restores the previous escape handler without sending a prompt", async () => {
		const sent: string[] = [];
		const statuses: string[] = [];
		let restored = false;
		let activeEscape: (() => void) | undefined;

		const controller = new InterruptedStepContinueController({
			isEnabled: () => true,
			maxAttempts: () => 3,
			delayMs: 40,
			hasQueuedUserInput: () => false,
			isSessionBusy: () => false,
			getLastAssistantMessage: () => makeAssistant(),
			showStatus: msg => statuses.push(msg),
			installEscapeHandler: onCancel => {
				activeEscape = onCancel;
				return () => {
					restored = true;
					activeEscape = undefined;
				};
			},
			sendContinuationPrompt: async prompt => {
				sent.push(prompt);
			},
		});

		expect(
			controller.handleRetryPauseNotice({
				source: "retry",
				message: "The interrupted step was not resumed automatically. Send a message to continue.",
			}),
		).toBe(true);
		expect(controller.hasPendingContinuation).toBe(true);

		activeEscape?.();
		expect(restored).toBe(true);
		expect(controller.hasPendingContinuation).toBe(false);
		expect(statuses).toContain("Cancelled automatic continuation.");

		await Bun.sleep(60);
		expect(sent).toHaveLength(0);
		controller.dispose();
	});

	it("does not schedule continuation when disabled, user input is queued, user-aborted, or non-recoverable", () => {
		let enabled = false;
		let queued = false;
		let lastMessage: AssistantMessage | undefined = makeAssistant();

		const controller = new InterruptedStepContinueController({
			isEnabled: () => enabled,
			maxAttempts: () => 3,
			delayMs: 10,
			hasQueuedUserInput: () => queued,
			isSessionBusy: () => false,
			getLastAssistantMessage: () => lastMessage,
			showStatus: () => {},
			installEscapeHandler: () => () => {},
			sendContinuationPrompt: async () => {},
		});

		const notice = {
			source: "retry",
			message: "The interrupted step was not resumed automatically. Send a message to continue.",
		};

		// Disabled
		expect(controller.handleRetryPauseNotice(notice)).toBe(false);

		// Queued user input
		enabled = true;
		queued = true;
		expect(controller.handleRetryPauseNotice(notice)).toBe(false);

		// User abort
		queued = false;
		lastMessage = makeAssistant({ stopReason: "aborted", errorMessage: "Aborted" });
		expect(controller.handleRetryPauseNotice(notice)).toBe(false);

		// Non-recoverable auth error
		lastMessage = makeAssistant({ stopReason: "error", errorMessage: "401 Unauthorized" });
		expect(controller.handleRetryPauseNotice(notice)).toBe(false);

		controller.dispose();
	});

	it("cancels pending continuation and resets attempts when a new user turn starts", async () => {
		const sent: string[] = [];
		const controller = new InterruptedStepContinueController({
			isEnabled: () => true,
			maxAttempts: () => 2,
			delayMs: 50,
			hasQueuedUserInput: () => false,
			isSessionBusy: () => false,
			getLastAssistantMessage: () => makeAssistant(),
			showStatus: () => {},
			installEscapeHandler: () => () => {},
			sendContinuationPrompt: async prompt => {
				controller.onAgentStart();
				sent.push(prompt);
			},
		});

		const notice = {
			source: "retry",
			message: "The interrupted step was not resumed automatically. Send a message to continue.",
		};

		expect(controller.handleRetryPauseNotice(notice)).toBe(true);
		// User manually submits a new message before the countdown fires
		controller.onAgentStart();
		expect(controller.hasPendingContinuation).toBe(false);
		expect(controller.attempts).toBe(0);

		await Bun.sleep(70);
		expect(sent).toHaveLength(0);
		controller.dispose();
	});

	it("end-to-end with real AgentSession: automatically continues after a visible-text + cut-off tool call socket close", async () => {
		tempDir = TempDir.createSync("@interrupted-continue-e2e-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = createMockModel({ provider: "anthropic", id: "claude-opus-5-5" });
		authStorage.setRuntimeApiKey(model.provider, "test-key");

		let callCount = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: () => {
				callCount++;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (callCount === 1) {
						// Exact shape that triggers AgentSession's "The interrupted step was not resumed automatically" warning
						const interrupted: AssistantMessage = makeAssistant({
							provider: model.provider,
							model: model.id,
							api: model.api,
							content: [
								{ type: "text", text: "already visible" },
								{ type: "toolCall", id: "call_cut", name: "eval", arguments: {} },
							],
							stopReason: "error",
							errorMessage: "The socket connection was closed unexpectedly. (transport=ECONNRESET)",
						});
						stream.push({ type: "start", partial: interrupted });
						stream.push({ type: "error", reason: "error", error: interrupted });
						stream.end(interrupted);
						return;
					}
					const recovered: AssistantMessage = makeAssistant({
						provider: model.provider,
						model: model.id,
						api: model.api,
						content: [{ type: "text", text: "continued and finished" }],
						stopReason: "stop",
						errorMessage: undefined,
					});
					stream.push({ type: "start", partial: recovered });
					stream.push({ type: "done", reason: "stop", message: recovered });
					stream.end(recovered);
				});
				return stream;
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"fallback.auto": false,
			"retry.enabled": true,
			"retry.autoResume": true,
			"retry.autoContinueInterrupted": true,
			"retry.autoContinueMaxAttempts": 3,
		});
		session = new AgentSession({
			agent,
			sessionManager: inMemorySessionManager(),
			settings,
			modelRegistry,
		});

		const statuses: string[] = [];
		const warnings: string[] = [];
		let noticeSeenWhileStreaming = false;
		const controller = new InterruptedStepContinueController({
			isEnabled: () =>
				settings.get("retry.enabled") !== false &&
				settings.get("retry.autoResume") !== false &&
				settings.get("retry.autoContinueInterrupted") !== false,
			maxAttempts: () => settings.get("retry.autoContinueMaxAttempts"),
			delayMs: 25,
			hasQueuedUserInput: () => session!.agent.hasQueuedMessages(),
			isSessionBusy: () => session!.isStreaming || session!.isRetrying || session!.isCompacting,
			waitForIdle: () => session!.waitForIdle(),
			getLastAssistantMessage: () => {
				for (let i = session!.messages.length - 1; i >= 0; i--) {
					const m = session!.messages[i];
					if (m?.role === "assistant") return m as AssistantMessage;
				}
				return undefined;
			},
			showStatus: msg => statuses.push(msg),
			installEscapeHandler: () => () => {},
			sendContinuationPrompt: async prompt => {
				await session!.prompt(prompt, { expandPromptTemplates: false, attribution: "agent" });
			},
		});

		session.subscribe(event => {
			if (event.type === "agent_start") controller.onAgentStart();
			if (event.type === "message_end" && event.message.role === "assistant") {
				controller.onAssistantMessageEnd(event.message);
			}
			if (event.type === "notice") {
				if (event.source === "retry" && session!.isStreaming) {
					noticeSeenWhileStreaming = true;
				}
				if (!controller.handleRetryPauseNotice(event) && event.level === "warning") {
					warnings.push(event.message);
				}
			}
		});

		await session.prompt("finish the task");
		await session.waitForIdle();
		// Wait for the 25ms continuation timer + Turn 2 completion
		const deadline = Date.now() + 2_000;
		while (callCount < 2 && Date.now() < deadline) {
			await Bun.sleep(15);
		}
		await session.waitForIdle();

		// Confirms the real AgentSession timing that broke the first draft:
		expect(noticeSeenWhileStreaming).toBe(true);
		expect(warnings).toEqual([]);
		expect(statuses.some(s => s.includes("continuing automatically (1/3)"))).toBe(true);
		expect(callCount).toBe(2);
		const finalAssistant = [...session.messages].reverse().find((m): m is AssistantMessage => m.role === "assistant");
		expect(finalAssistant?.stopReason).toBe("stop");
		expect(finalAssistant?.content).toEqual([{ type: "text", text: "continued and finished" }]);
		// Successful completion resets the continuation counter
		expect(controller.attempts).toBe(0);
		controller.dispose();
	});
});
