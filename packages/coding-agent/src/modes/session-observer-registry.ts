import type {
	AgentProgress,
	SubagentExecutionIdentity,
	SubagentLifecyclePayload,
	SubagentProgressPayload,
} from "../task";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "../task";
import type { EventBus } from "../utils/event-bus";

export interface ObservableSession {
	id: string;
	kind: "main" | "subagent";
	label: string;
	agent?: string;
	description?: string;
	status: "active" | "completed" | "failed" | "aborted" | "paused";
	sessionFile?: string;
	executionIdentity?: SubagentExecutionIdentity;
	lastUpdate: number;
	/** Latest progress snapshot from the subagent executor */
	progress?: AgentProgress;
}

const STATUS_MAP: Record<string, ObservableSession["status"]> = {
	started: "active",
	completed: "completed",
	failed: "failed",
	aborted: "aborted",
	paused: "paused",
};

export function sameExecution(
	left: SubagentExecutionIdentity | undefined,
	right: SubagentExecutionIdentity | undefined,
): boolean {
	return (
		left?.ownerId === right?.ownerId &&
		left?.subagentId === right?.subagentId &&
		left?.executionId === right?.executionId
	);
}

export class SessionObserverRegistry {
	#sessions = new Map<string, ObservableSession>();
	#listeners = new Set<() => void>();
	#eventBusUnsubscribers: Array<() => void> = [];
	#progressNotifyTimer: NodeJS.Timeout | undefined;

	/** Add a change listener. Returns unsubscribe function. */
	onChange(cb: () => void): () => void {
		this.#listeners.add(cb);
		return () => this.#listeners.delete(cb);
	}

	#notifyListeners(): void {
		for (const cb of this.#listeners) cb();
	}
	#notifyProgressListeners(): void {
		if (this.#progressNotifyTimer !== undefined) return;
		this.#progressNotifyTimer = setTimeout(() => {
			this.#progressNotifyTimer = undefined;
			this.#notifyListeners();
		}, 250);
	}

	#notifyTerminalListeners(): void {
		if (this.#progressNotifyTimer !== undefined) {
			clearTimeout(this.#progressNotifyTimer);
			this.#progressNotifyTimer = undefined;
		}
		this.#notifyListeners();
	}

	setMainSession(sessionFile?: string): void {
		const existing = this.#sessions.get("main");
		this.#sessions.set("main", {
			id: "main",
			kind: "main",
			label: "Main Session",
			status: "active",
			sessionFile: sessionFile ?? existing?.sessionFile,
			lastUpdate: Date.now(),
		});
		this.#notifyListeners();
	}

	getSessions(): ObservableSession[] {
		const sessions = [...this.#sessions.values()];
		sessions.sort((a, b) => {
			if (a.kind === "main") return -1;
			if (b.kind === "main") return 1;
			return a.lastUpdate - b.lastUpdate;
		});
		return sessions;
	}

	getActiveSubagentCount(): number {
		let count = 0;
		for (const s of this.#sessions.values()) {
			if (s.kind === "subagent" && s.status === "active") count++;
		}
		return count;
	}

	/** Clear all tracked sessions (e.g. on session switch). Keeps EventBus subscriptions and listeners. */
	resetSessions(): void {
		this.#sessions.clear();
		if (this.#progressNotifyTimer !== undefined) {
			clearTimeout(this.#progressNotifyTimer);
			this.#progressNotifyTimer = undefined;
		}
		this.#notifyListeners();
	}

	dispose(): void {
		for (const unsub of this.#eventBusUnsubscribers) unsub();
		this.#eventBusUnsubscribers = [];
		if (this.#progressNotifyTimer !== undefined) {
			clearTimeout(this.#progressNotifyTimer);
			this.#progressNotifyTimer = undefined;
		}
		this.#sessions.clear();
		this.#listeners.clear();
	}

	subscribeToEventBus(eventBus: EventBus): void {
		// Dispose previous EventBus subscriptions if called again
		for (const unsub of this.#eventBusUnsubscribers) unsub();
		this.#eventBusUnsubscribers = [];

		this.#eventBusUnsubscribers.push(
			eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				const payload = data as SubagentLifecyclePayload;
				const status = STATUS_MAP[payload.status];
				if (!status) return;

				const existing = this.#sessions.get(payload.id);
				let changed = false;
				if (existing) {
					if (!sameExecution(payload.executionIdentity, existing.executionIdentity)) {
						if (payload.status !== "started" || !payload.executionIdentity) return;
						existing.executionIdentity = payload.executionIdentity;
						existing.progress = undefined;
						existing.sessionFile = undefined;
						changed = true;
					}
					if (existing.status !== status) {
						existing.status = status;
						changed = true;
					}
					if (payload.description && existing.description !== payload.description) {
						existing.description = payload.description;
						changed = true;
					}
					if (payload.sessionFile && existing.sessionFile !== payload.sessionFile) {
						existing.sessionFile = payload.sessionFile;
						changed = true;
					}
					if (changed) existing.lastUpdate = Date.now();
				} else {
					this.#sessions.set(payload.id, {
						id: payload.id,
						kind: "subagent",
						label: payload.description ?? `Subagent #${payload.index}`,
						agent: payload.agent,
						description: payload.description,
						status,
						sessionFile: payload.sessionFile,
						executionIdentity: payload.executionIdentity,
						lastUpdate: Date.now(),
					});
					changed = true;
				}
				if (changed) this.#notifyTerminalListeners();
			}),
		);

		this.#eventBusUnsubscribers.push(
			eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
				const payload = data as SubagentProgressPayload;
				const progress = payload.progress;
				const id = progress.id;
				const terminalStatus =
					progress.status === "completed" ||
					progress.status === "failed" ||
					progress.status === "aborted" ||
					progress.status === "paused"
						? progress.status
						: undefined;
				const existing = this.#sessions.get(id);
				let changed = false;
				if (existing) {
					if (!sameExecution(payload.executionIdentity, existing.executionIdentity)) return;
					// The producer emits immutable snapshots; the fixed notification window
					// already bounds refreshes without serializing recent output on every event.
					if (existing.progress !== progress) {
						existing.progress = progress;
						changed = true;
					}
					if (progress.description && existing.description !== progress.description) {
						existing.description = progress.description;
						changed = true;
					}
					if (payload.sessionFile && existing.sessionFile !== payload.sessionFile) {
						existing.sessionFile = payload.sessionFile;
						changed = true;
					}
					if (terminalStatus && existing.status !== terminalStatus) {
						existing.status = terminalStatus;
						changed = true;
					}
					if (changed) existing.lastUpdate = Date.now();
				} else {
					this.#sessions.set(id, {
						id,
						kind: "subagent",
						label: progress.description ?? `Subagent #${payload.index}`,
						agent: payload.agent,
						description: progress.description,
						status: terminalStatus ?? "active",
						sessionFile: payload.sessionFile,
						executionIdentity: payload.executionIdentity,
						lastUpdate: Date.now(),
						progress,
					});
					changed = true;
				}
				if (changed) {
					if (terminalStatus) this.#notifyTerminalListeners();
					else this.#notifyProgressListeners();
				}
			}),
		);
	}
}
