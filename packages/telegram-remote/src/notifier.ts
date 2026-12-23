import { scheduler } from "node:timers/promises";
import { findSessionView } from "./projection";
import type { Subscription, SubscriptionStore } from "./subscriptions";
import type {
	ChatReply,
	CoordinationStatus,
	CoordinatorClient,
	CoordinatorRoutingEvent,
	SendResult,
	SessionStatus,
	SessionView,
} from "./types";

export interface NotifierDeps {
	coordinator: CoordinatorClient;
	outbound: { send(message: { chatId: string; reply: ChatReply }): Promise<SendResult> };
	subscriptions: SubscriptionStore;
	renderCard(rawSessionId: string, view: SessionView, sub: { chatId: string; userId: string | null }): ChatReply;
	now?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	longPollMs?: number;
	digestThreshold?: number;
	logger?: (event: string, fields?: Record<string, number | string>) => void;
}

/** What one chat still has to be told. Every chat has its own, so none waits for another. */
interface ChatQueue {
	/** Sessions with news, each with the first event this chat has not been told about. */
	sessions: Map<string, number>;
	/** Attempts in a row that failed for a reason that may pass. */
	failures: number;
	retryAt: number;
	/** Telegram asked for fewer messages, so the next one covers everything. */
	digest: boolean;
}

interface SessionNews {
	sessionId: string;
	view: SessionView;
	sub: Subscription;
}

const NOTIFY_KINDS = [
	"session.state_changed",
	"turn.waiting_for_answer",
	"turn.completed",
	"turn.failed",
	"turn.cancelled",
] as const;
const NOTIFY_STATUSES: ReadonlySet<SessionStatus> = new Set(["blocked", "waiting_for_input", "failed", "done"]);
const LIMIT = 100;
const DEFAULT_LONG_POLL_MS = 25_000;
const DEFAULT_DIGEST_THRESHOLD = 5;
const BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10_000;
/** About an hour of trying. A chat that is still unreachable then loses what was waiting for it. */
const MAX_FAILURES = 360;

function backoffMs(failures: number): number {
	return Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (failures - 1));
}

export class TelegramRemoteNotifier {
	private readonly coordinator: CoordinatorClient;
	private readonly outbound: NotifierDeps["outbound"];
	private readonly subscriptions: SubscriptionStore;
	private readonly renderCard: NotifierDeps["renderCard"];
	private readonly now: () => number;
	private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	private readonly longPollMs: number;
	private readonly digestThreshold: number;
	private readonly logger?: NotifierDeps["logger"];
	private readonly queues = new Map<string, ChatQueue>();
	/** Last event read. The stored cursor stays behind any event a chat still waits for. */
	private cursor: number;
	private coordinatorFailures = 0;
	private stopped = new AbortController();
	private running: Promise<void> | null = null;

	constructor(deps: NotifierDeps) {
		this.coordinator = deps.coordinator;
		this.outbound = deps.outbound;
		this.subscriptions = deps.subscriptions;
		this.renderCard = deps.renderCard;
		this.now = deps.now ?? (() => performance.now());
		this.sleep = deps.sleep ?? ((ms, signal) => scheduler.wait(ms, { signal }).catch(() => undefined));
		this.longPollMs = deps.longPollMs ?? DEFAULT_LONG_POLL_MS;
		this.digestThreshold = deps.digestThreshold ?? DEFAULT_DIGEST_THRESHOLD;
		this.logger = deps.logger;
		this.cursor = deps.subscriptions.getCursor();
	}

	start(): Promise<void> {
		if (!this.running) {
			this.stopped = new AbortController();
			this.running = this.loop().finally(() => {
				this.running = null;
			});
		}
		return this.running;
	}

	/** Ends every pause at once. A running long poll ends when the coordinator is closed. */
	stop(): void {
		this.stopped.abort();
	}

	private async loop(): Promise<void> {
		while (!this.stopped.signal.aborted) {
			await this.pollDrain(this.longPollMs);
			// A coordinator that answers at once must not starve the rest of the process.
			await this.sleep(0, this.stopped.signal);
		}
	}

	/** Reads the new events into the queues of the chats that follow them, then sends what is due. */
	private async pollDrain(timeoutMs: number): Promise<void> {
		const nextRetryMs = Math.min(...[...this.queues.values()].map(queue => queue.retryAt)) - this.now();
		let waitMs = Math.max(0, Math.min(timeoutMs, Math.ceil(nextRetryMs)));
		while (!this.stopped.signal.aborted) {
			const result = await this.coordinator.watchEvents?.({
				afterSeq: this.cursor,
				eventTypes: [...NOTIFY_KINDS],
				timeoutMs: waitMs,
				limit: LIMIT,
			});
			if (!result?.ok) return this.coordinatorFailed(result?.reason);
			for (const event of result.events) await this.enqueue(event);
			if (result.events.length < LIMIT) break;
			waitMs = 0;
		}
		await this.deliver();
	}

	private async enqueue(event: CoordinatorRoutingEvent): Promise<void> {
		this.cursor = Math.max(this.cursor, event.seq);
		if (!event.sessionId) return;
		for (const { chatId } of await this.subscriptions.followers(event.sessionId)) {
			const queue = this.queues.get(chatId) ?? { sessions: new Map(), failures: 0, retryAt: 0, digest: false };
			this.queues.set(chatId, queue);
			if (!queue.sessions.has(event.sessionId)) queue.sessions.set(event.sessionId, event.seq);
		}
	}

	private async deliver(): Promise<void> {
		const due = [...this.queues].filter(([, queue]) => queue.retryAt <= this.now());
		if (due.length > 0) {
			const status = await this.coordinator.getCoordinationStatus();
			if (!status.ok) return this.coordinatorFailed(status.reason);
			await Promise.all(due.map(([chatId, queue]) => this.deliverTo(chatId, queue, status)));
		}
		this.coordinatorFailures = 0;
		const waiting = [...this.queues.values()].flatMap(queue => [...queue.sessions.values()]);
		await this.subscriptions.setCursor(Math.min(this.cursor, ...waiting.map(seq => seq - 1)));
	}

	/**
	 * Tells one chat the current state of every session it has news about: one card each, or a single
	 * digest for a burst and after a rate limit. What cannot be sent now stays queued.
	 */
	private async deliverTo(chatId: string, queue: ChatQueue, status: CoordinationStatus): Promise<void> {
		const news: SessionNews[] = [];
		for (const sessionId of queue.sessions.keys()) {
			const sub = (await this.subscriptions.followers(sessionId)).find(follower => follower.chatId === chatId);
			const view = findSessionView(status, sessionId);
			if (sub && view && NOTIFY_STATUSES.has(view.status)) news.push({ sessionId, view, sub });
			else queue.sessions.delete(sessionId);
		}
		const digest = queue.digest || news.length > this.digestThreshold;
		while (news.length > 0) {
			const batch = news.splice(0, digest ? news.length : 1);
			const { sessionId, view, sub } = batch[0]!;
			const reply = digest ? digestOf(batch) : this.renderCard(sessionId, view, sub);
			const result = await this.outbound.send({ chatId, reply });
			if (!result.ok && !result.rejected) {
				if (++queue.failures < MAX_FAILURES) {
					queue.retryAt = this.now() + Math.max(backoffMs(queue.failures), result.retryAfterMs ?? 0);
					queue.digest ||= result.retryAfterMs !== undefined;
					return;
				}
				this.logger?.("notification_dropped", {
					chat: chatId,
					reason: "unreachable",
					sessions: queue.sessions.size,
				});
				break;
			}
			if (result.rejected) {
				this.logger?.("notification_dropped", { chat: chatId, reason: "rejected", sessions: batch.length });
			}
			queue.failures = 0;
			for (const told of batch) queue.sessions.delete(told.sessionId);
		}
		this.queues.delete(chatId);
	}

	private async coordinatorFailed(reason = "unavailable"): Promise<void> {
		if (this.stopped.signal.aborted) return;
		// Once per outage: until the coordinator answers again, every attempt would log the same.
		if (++this.coordinatorFailures === 1) this.logger?.("watch_failed", { reason });
		await this.sleep(backoffMs(this.coordinatorFailures), this.stopped.signal);
	}
}

function digestOf(news: SessionNews[]): ChatReply {
	const lines = news.map(({ view }) => `- ${view.name}: ${view.status}`);
	return { kind: "chat", text: ["Session updates:", ...lines].join("\n") };
}
