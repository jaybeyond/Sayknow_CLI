import type { SkcOctoConfig, SkcOctoMailboxMessage } from "./octo-runtime";
import type {
	SkcOctoMailboxDeliveryInput,
	SkcOctoMailboxDeliveryResult,
	SkcOctoMailboxDeliveryTransport,
	SkcOctoNotification,
	SkcOctoNotificationDeliveryState,
	SkcOctoNotificationSummary,
	SkcOctoPaneAttemptResult,
} from "./octo-store";

/** Runtime-owned filesystem and participant operations used by notification delivery. */
export interface OctoNotificationRuntime {
	findOctoDir(octoName: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string>;
	readConfig(dir: string): Promise<SkcOctoConfig>;
	assertKnownParticipant(config: SkcOctoConfig, participant: string): void;
	messageId(input: {
		octoName: string;
		fromWorker: string;
		toWorker: string;
		body: string;
		idempotencyKey?: string;
		createdKey: string;
	}): string;
	messageNotificationId(octoName: string, recipient: string, messageId: string): string;
	now(): string;
	randomId(): string;
	appendEvent(
		dir: string,
		event: {
			type: string;
			worker?: string;
			message?: string;
			data?: Record<string, unknown>;
		},
	): Promise<void>;
	readMailbox(dir: string, worker: string): Promise<{ messages: SkcOctoMailboxMessage[] }>;
	writeMailboxMessage(dir: string, worker: string, message: SkcOctoMailboxMessage): Promise<SkcOctoMailboxMessage>;
	listNotifications(dir: string): Promise<SkcOctoNotification[]>;
	readNotification(dir: string, id: string): Promise<SkcOctoNotification>;
	writeNotification(dir: string, notification: SkcOctoNotification): Promise<SkcOctoNotification>;
}

export async function deliverOctoMailboxMessage(
	transport: SkcOctoMailboxDeliveryTransport | undefined,
	input: SkcOctoMailboxDeliveryInput,
): Promise<SkcOctoMailboxDeliveryResult | null> {
	if (!transport) return null;
	try {
		return await transport.deliverMailboxMessage(input);
	} catch {
		return null;
	}
}

export function emptyOctoNotificationSummary(): SkcOctoNotificationSummary {
	return {
		total: 0,
		replay_eligible: 0,
		by_state: {
			pending: 0,
			sent: 0,
			queued: 0,
			deferred: 0,
			failed: 0,
			delivered: 0,
			acknowledged: 0,
		},
	};
}

export function isReplayEligibleOctoNotification(state: SkcOctoNotificationDeliveryState): boolean {
	return state === "pending" || state === "queued" || state === "deferred" || state === "failed";
}

export function summarizeOctoNotifications(notifications: SkcOctoNotification[]): SkcOctoNotificationSummary {
	const summary = emptyOctoNotificationSummary();
	for (const notification of notifications) {
		summary.total += 1;
		summary.by_state[notification.delivery_state] += 1;
		if (isReplayEligibleOctoNotification(notification.delivery_state)) summary.replay_eligible += 1;
	}
	return summary;
}

export async function createOctoMessageNotification(
	runtime: OctoNotificationRuntime,
	dir: string,
	octoName: string,
	message: SkcOctoMailboxMessage,
	state: SkcOctoNotificationDeliveryState = "pending",
): Promise<SkcOctoNotification> {
	return runtime.writeNotification(dir, {
		id: runtime.messageNotificationId(octoName, message.to_worker, message.message_id),
		kind: "mailbox_message",
		octo_name: octoName,
		recipient: message.to_worker,
		source: { type: "message", id: message.message_id },
		idempotency_key: message.idempotency_key,
		delivery_state: state,
		created_at: message.created_at,
		updated_at: runtime.now(),
		replay_count: 0,
	});
}

export async function reconcileOctoNotifications(
	runtime: OctoNotificationRuntime,
	dir: string,
	config: SkcOctoConfig,
): Promise<SkcOctoNotificationSummary> {
	for (const recipient of ["leader-fixed", ...config.workers.map(worker => worker.id)]) {
		for (const message of (await runtime.readMailbox(dir, recipient)).messages) {
			await createOctoMessageNotification(
				runtime,
				dir,
				config.octo_name,
				message,
				message.delivered_at ? "acknowledged" : message.notified_at ? "delivered" : "pending",
			);
		}
	}
	return summarizeOctoNotifications(await runtime.listNotifications(dir));
}

async function attemptConfiguredMailboxTransport(
	runtime: OctoNotificationRuntime,
	dir: string,
	config: SkcOctoConfig,
	notification: SkcOctoNotification,
	cwd: string,
	env: NodeJS.ProcessEnv,
	transport?: SkcOctoMailboxDeliveryTransport,
): Promise<SkcOctoNotification | null> {
	if (notification.kind !== "mailbox_message" || notification.source.type !== "message") return null;
	const message = (await runtime.readMailbox(dir, notification.recipient)).messages.find(
		candidate => candidate.message_id === notification.source.id,
	);
	if (!message) return null;
	const result = await deliverOctoMailboxMessage(transport, {
		octo_name: config.octo_name,
		state_dir: dir,
		config,
		notification,
		message,
		cwd,
		env,
	});
	if (!result || (result.transport === "sdk" && result.state === "failed")) return null;
	return runtime.writeNotification(dir, {
		...notification,
		delivery_state: result.state,
		pane_attempt_result: result.transport === "pane" ? result.state : undefined,
		pane_attempt_reason: result.reason ?? result.transport,
		pane_attempt_at: runtime.now(),
		updated_at: runtime.now(),
	});
}

async function attemptPaneNotification(
	runtime: OctoNotificationRuntime,
	dir: string,
	config: SkcOctoConfig,
	notification: SkcOctoNotification,
	env: NodeJS.ProcessEnv,
	cwd: string,
	transport?: SkcOctoMailboxDeliveryTransport,
): Promise<SkcOctoNotification> {
	const transported = await attemptConfiguredMailboxTransport(runtime, dir, config, notification, cwd, env, transport);
	if (transported) return transported;
	const paneId =
		notification.recipient === "leader-fixed"
			? config.leader.pane_id
			: config.workers.find(worker => worker.id === notification.recipient)?.pane_id;
	let result: SkcOctoPaneAttemptResult = "deferred";
	let reason = "pane_missing";
	if (paneId) {
		if (config.tmux_session === "dry-run" || env.SKC_OCTO_FAKE_PANE_ATTEMPT === "sent") {
			result = "sent";
			reason = "dry_run_or_fake_tmux";
		} else {
			result = "queued";
			reason = "tmux_delivery_recorded_without_injection";
		}
	}
	return runtime.writeNotification(dir, {
		...notification,
		delivery_state: result,
		pane_attempt_result: result,
		pane_attempt_reason: reason,
		pane_attempt_at: runtime.now(),
		updated_at: runtime.now(),
	});
}

export async function replayOctoNotifications(
	runtime: OctoNotificationRuntime,
	octoName: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	transport?: SkcOctoMailboxDeliveryTransport,
): Promise<{
	notifications: SkcOctoNotification[];
	summary: SkcOctoNotificationSummary;
}> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	const config = await runtime.readConfig(dir);
	await reconcileOctoNotifications(runtime, dir, config);
	const notifications = await Promise.all(
		(await runtime.listNotifications(dir)).map(async notification =>
			isReplayEligibleOctoNotification(notification.delivery_state)
				? attemptPaneNotification(
						runtime,
						dir,
						config,
						{
							...notification,
							replay_count: (notification.replay_count ?? 0) + 1,
						},
						env,
						cwd,
						transport,
					)
				: notification,
		),
	);
	return { notifications, summary: summarizeOctoNotifications(notifications) };
}

export async function sendOctoMessage(
	runtime: OctoNotificationRuntime,
	octoName: string,
	fromWorker: string,
	toWorker: string,
	body: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	idempotencyKey?: string,
	transport?: SkcOctoMailboxDeliveryTransport,
): Promise<SkcOctoMailboxMessage> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	const config = await runtime.readConfig(dir);
	runtime.assertKnownParticipant(config, fromWorker);
	runtime.assertKnownParticipant(config, toWorker);
	const createdKey = idempotencyKey ?? runtime.randomId();
	const message: SkcOctoMailboxMessage = {
		message_id: runtime.messageId({
			octoName: config.octo_name,
			fromWorker,
			toWorker,
			body,
			idempotencyKey,
			createdKey,
		}),
		from_worker: fromWorker,
		to_worker: toWorker,
		body,
		created_at: runtime.now(),
		...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
	};
	const written = await runtime.writeMailboxMessage(dir, toWorker, message);
	const existing = (await runtime.listNotifications(dir)).some(
		notification => notification.id === runtime.messageNotificationId(config.octo_name, toWorker, written.message_id),
	);
	const notification = await createOctoMessageNotification(runtime, dir, config.octo_name, written);
	if (!existing) await attemptPaneNotification(runtime, dir, config, notification, env, cwd, transport);
	await runtime.appendEvent(dir, {
		type: "message_sent",
		worker: fromWorker,
		message: body,
		data: { to_worker: toWorker, message_id: written.message_id },
	});
	return written;
}

export async function listOctoMailbox(
	runtime: OctoNotificationRuntime,
	octoName: string,
	worker: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<SkcOctoMailboxMessage[]> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	const config = await runtime.readConfig(dir);
	runtime.assertKnownParticipant(config, worker);
	return (await runtime.readMailbox(dir, worker)).messages;
}

export async function markOctoMailboxMessage(
	runtime: OctoNotificationRuntime,
	octoName: string,
	worker: string,
	messageId: string,
	field: "delivered_at" | "notified_at",
	cwd: string,
	env: NodeJS.ProcessEnv,
): Promise<SkcOctoMailboxMessage> {
	const dir = await runtime.findOctoDir(octoName, cwd, env);
	const config = await runtime.readConfig(dir);
	runtime.assertKnownParticipant(config, worker);
	const message = (await runtime.readMailbox(dir, worker)).messages.find(
		candidate => candidate.message_id === messageId,
	);
	if (!message) throw new Error(`message_not_found:${messageId}`);
	const written = await runtime.writeMailboxMessage(dir, worker, {
		...message,
		[field]: message[field] ?? runtime.now(),
	});
	const id = runtime.messageNotificationId(config.octo_name, worker, messageId);
	const existing =
		(await runtime.listNotifications(dir)).find(notification => notification.id === id) ??
		(await createOctoMessageNotification(runtime, dir, config.octo_name, written));
	const state: SkcOctoNotificationDeliveryState = field === "delivered_at" ? "acknowledged" : "delivered";
	await runtime.writeNotification(dir, {
		...existing,
		delivery_state: state,
		updated_at: runtime.now(),
	});
	if (existing.delivery_state !== state)
		await runtime.appendEvent(dir, {
			type: `message_${field === "delivered_at" ? "acknowledged" : "notified"}`,
			worker,
			message: messageId,
		});
	return written;
}
