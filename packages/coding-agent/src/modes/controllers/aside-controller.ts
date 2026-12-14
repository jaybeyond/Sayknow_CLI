import asideUserPrompt from "../../prompts/system/aside-user.md" with { type: "text" };
import type { AsideConversationScope, AsideTurnCapture } from "../../session/agent-session";
import {
	ASIDE_MAX_QUESTION_UTF8_BYTES,
	type AsideTextExchange,
	boundAsideExchanges,
	sanitizeAsideError,
	utf8ByteLength,
} from "../../session/aside-contract";
import { AsidePanelComponent } from "../components/aside-panel";
import type { InteractiveModeContext } from "../types";

type AsideFollowUpResult = "accepted" | "busy" | "closed" | "rejected";

interface ActiveAsideTurn extends AsideTurnCapture {
	abortController: AbortController | undefined;
	active: boolean;
}

interface AsideRequest {
	component: AsidePanelComponent;
	conversationScope: AsideConversationScope | undefined;
	activeTurn: ActiveAsideTurn | undefined;
	inFlight: boolean;
	contextExchanges: AsideTextExchange[];
}

export class AsideController {
	#activeRequest: AsideRequest | undefined;

	constructor(private readonly ctx: InteractiveModeContext) {}

	hasActiveRequest(): boolean {
		return this.#activeRequest !== undefined;
	}

	hasOpenPanel(): boolean {
		return this.hasActiveRequest();
	}

	isTurnInFlight(): boolean {
		return this.#activeRequest?.inFlight ?? false;
	}

	handleEscape(): boolean {
		if (!this.#activeRequest) return false;
		this.#closeActiveRequest();
		return true;
	}

	dispose(): void {
		this.#closeActiveRequest();
	}

	async start(question: string): Promise<void> {
		if (this.hasOpenPanel()) {
			this.ctx.showStatus(
				"A /aside chat is already open. Type a follow-up or press Esc to return to the main chat.",
			);
			return;
		}
		const trimmedQuestion = question.trim();
		if (!trimmedQuestion) {
			this.ctx.showStatus("Usage: /aside <question>");
			return;
		}
		if (!this.#acceptQuestion(trimmedQuestion) || !this.#hasModel()) return;
		const scope = this.ctx.session.createAsideConversationScope(asideUserPrompt);
		const request = this.#openRequest(trimmedQuestion, scope);
		void this.#runRequest(request);
	}

	async submitFollowUp(question: string): Promise<AsideFollowUpResult> {
		const request = this.#activeRequest;
		if (!request) return "closed";
		if (request.inFlight) {
			this.ctx.showStatus("The /aside chat is still answering. Wait for it to finish.");
			return "busy";
		}
		const trimmedQuestion = question.trim();
		if (!trimmedQuestion) return "closed";
		if (!this.#acceptQuestion(trimmedQuestion)) return "rejected";
		if (!request.conversationScope) return "closed";
		request.activeTurn = this.#createTurn(trimmedQuestion, request.conversationScope);
		request.inFlight = true;
		request.component.beginTurn(trimmedQuestion);
		void this.#runRequest(request);
		return "accepted";
	}

	#acceptQuestion(question: string): boolean {
		if (utf8ByteLength(question) <= ASIDE_MAX_QUESTION_UTF8_BYTES) return true;
		this.ctx.showError(`/aside questions are limited to ${ASIDE_MAX_QUESTION_UTF8_BYTES} UTF-8 bytes.`);
		return false;
	}

	#hasModel(): boolean {
		if (this.ctx.session.model) return true;
		this.ctx.showError("No active model available for /aside.");
		return false;
	}

	#createTurn(question: string, scope: AsideConversationScope): ActiveAsideTurn {
		return { question, scope, abortController: new AbortController(), active: true };
	}

	#openRequest(question: string, scope: AsideConversationScope): AsideRequest {
		const request: AsideRequest = {
			component: new AsidePanelComponent({ question, tui: this.ctx.ui }),
			conversationScope: scope,
			activeTurn: this.#createTurn(question, scope),
			inFlight: true,
			contextExchanges: [],
		};
		this.ctx.asideContainer.clear();
		this.ctx.asideContainer.addChild(request.component);
		this.ctx.ui.requestRender();
		this.#activeRequest = request;
		return request;
	}

	async #runRequest(request: AsideRequest): Promise<void> {
		const turn = request.activeTurn;
		const abortController = turn?.abortController;
		if (!turn?.scope || !abortController) return;
		try {
			const { replyText } = await this.ctx.session.runEphemeralTurn({
				purpose: "aside",
				turn,
				contextExchanges: request.contextExchanges.map(exchange => ({ ...exchange })),
				onTextDelta: delta => {
					if (turn.active && this.#isActiveRequest(request)) request.component.appendText(delta);
				},
				signal: abortController.signal,
			});
			if (!turn.active || !this.#isActiveRequest(request)) return;
			request.inFlight = false;
			request.contextExchanges = boundAsideExchanges([
				...request.contextExchanges,
				{ question: turn.question, answer: replyText },
			]);
			if (replyText) request.component.setAnswer(replyText);
			request.component.markComplete();
		} catch {
			if (!turn.active || !this.#isActiveRequest(request)) return;
			request.inFlight = false;
			if (abortController.signal.aborted) {
				request.component.markAborted();
				return;
			}
			request.component.markError(sanitizeAsideError("Side-chat request failed."));
		} finally {
			if (request.activeTurn === turn) request.activeTurn = undefined;
			this.#scrubTurn(turn);
		}
	}

	#scrubTurn(turn: ActiveAsideTurn): void {
		turn.active = false;
		turn.question = "";
		turn.abortController = undefined;
		turn.scope = undefined;
	}

	#closeActiveRequest(): void {
		const request = this.#activeRequest;
		if (!request) return;
		this.#activeRequest = undefined;
		const turn = request.activeTurn;
		const abortController = turn?.abortController;
		if (turn) this.#scrubTurn(turn);
		request.activeTurn = undefined;
		request.contextExchanges.splice(0);
		request.inFlight = false;
		if (request.conversationScope) {
			request.conversationScope.messages.splice(0);
			request.conversationScope.systemPrompt.splice(0);
			request.conversationScope = undefined;
		}
		abortController?.abort();
		request.component.close();
		this.ctx.editor?.setText("");
		this.ctx.pendingImages = [];
		this.ctx.asideContainer.clear();
		this.ctx.ui.requestRender();
	}

	#isActiveRequest(request: AsideRequest): boolean {
		return this.#activeRequest === request;
	}
}
