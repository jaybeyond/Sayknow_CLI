import * as fs from "node:fs/promises";
import { logger } from "@sayknow-cli/utils";
import { readJson, writeJson } from "./chat-daemon-control";
import type { DiscordInboundEvent, DiscordMessageComponent, DiscordProvider, DiscordThread } from "./discord-provider";

const API_BASE = "https://discord.com/api/v10";
const GATEWAY_INTENTS = 1 + 512 + 32_768;
const MAX_RATE_LIMIT_RETRIES = 2;
/** A request that Discord holds back for longer fails instead of waiting. */
const MAX_RATE_LIMIT_WAIT_MS = 60_000;
const NONCE_PREFIX = "<!-- skc-thread-nonce:";
const INVALID_SESSION_RECONNECT_DELAY_MS = 1_000;
const REQUEST_TIMEOUT_MS = 30_000;
const HELLO_TIMEOUT_MS = 30_000;
const MIN_RECONNECT_DELAY_MS = 250;
const MAX_RECONNECT_DELAY_MS = 30_000;
/** A connection that lasted this long was working, so its loss starts over at the shortest delay. */
const STABLE_CONNECTION_MS = 60_000;
/** Discord closes with these for a bad token, shard or intent setup: reconnecting cannot help until that is fixed. */
const REFUSED_CLOSE_CODES = new Set([4_004, 4_010, 4_011, 4_012, 4_013, 4_014]);
/** Every try spends one of the bot's 1,000 daily logins, and Discord resets the token when they run out. */
const REFUSED_RECONNECT_DELAY_MS = 5 * 60_000;
/** Discord ends the session on 1000 and 1001. After any other code the next connection can resume it. */
const RESUMABLE_CLOSE_CODE = 4_000;
/** Discord closes with these when the session cannot be resumed: a wrong sequence, or it timed out. */
const LOST_SESSION_CLOSE_CODES = new Set([4_007, 4_009]);
const MAX_EVENT_RETRIES = 3;
const EVENT_RETRY_DELAY_MS = 1_000;

const NONCE_SUFFIX = " -->";

export interface DiscordGatewaySocket {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open" | "message" | "close" | "error", listener: (event: Event) => void): void;
}

export interface DiscordTimer {
	cancel(): void;
}

type DiscordFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export interface DiscordLiveProviderOptions {
	applicationId: string;
	botToken: string;
	fetchImpl?: DiscordFetch;
	WebSocketImpl?: (url: string) => DiscordGatewaySocket;
	now?: () => number;
	sleep?: (milliseconds: number) => Promise<void>;
	setIntervalImpl?: (callback: () => void, milliseconds: number) => DiscordTimer;
	setTimeoutImpl?: (callback: () => void, milliseconds: number) => DiscordTimer;
	apiBaseUrl?: string;
	/** Where the gateway session is kept, so that a daemon that died gets the events it missed. */
	sessionFile?: string;
}

interface SavedGatewaySession {
	applicationId: string;
	sessionId: string;
	resumeGatewayUrl?: string;
	/** Every event up to this one was handled. */
	sequence: number;
}

type JsonRecord = Record<string, unknown>;

/** Discord REST/Gateway implementation. The only credential is held privately and is never emitted. */
export class DiscordLiveProvider implements DiscordProvider {
	readonly applicationId: string;
	readonly #token: string;
	readonly #fetch: DiscordFetch;
	readonly #webSocket: (url: string) => DiscordGatewaySocket;
	readonly #now: () => number;
	readonly #sleep: (milliseconds: number) => Promise<void>;
	readonly #setInterval: (callback: () => void, milliseconds: number) => DiscordTimer;
	readonly #setTimeout: (callback: () => void, milliseconds: number) => DiscordTimer;
	readonly #apiBaseUrl: string;
	readonly #sessionFile: string | undefined;
	#sessionSaved: Promise<void> = Promise.resolve();
	/** Events of the current gateway session that are not handled yet. */
	#handling = new Set<number>();
	#botUserId = "";
	#stopped = true;
	#socket: DiscordGatewaySocket | undefined;
	#heartbeat: DiscordTimer | undefined;
	#reconnect: DiscordTimer | undefined;
	#sequence: number | null = null;
	#sessionId: string | undefined;
	#resumeGatewayUrl: string | undefined;
	#gatewayUrl: string | undefined;
	#onEvent: ((event: DiscordInboundEvent) => Promise<void>) | undefined;
	#gatewayError: Error | undefined;
	#gatewayReady = false;
	#awaitingHeartbeatAck = false;
	#connectedAt = 0;
	#shortConnections = 0;
	/** When Discord takes the next request again, by method and path. Only set for requests that failed. */
	readonly #limitedUntil = new Map<string, number>();

	constructor(options: DiscordLiveProviderOptions) {
		this.applicationId = options.applicationId;
		this.#token = options.botToken;
		this.#fetch = options.fetchImpl ?? fetch;
		this.#webSocket = options.WebSocketImpl ?? (url => new WebSocket(url));
		this.#now = options.now ?? Date.now;
		this.#sleep = options.sleep ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
		this.#setInterval =
			options.setIntervalImpl ??
			((callback, milliseconds) => {
				const timer = setInterval(callback, milliseconds);
				return { cancel: () => clearInterval(timer) };
			});
		this.#setTimeout =
			options.setTimeoutImpl ??
			((callback, milliseconds) => {
				const timer = setTimeout(callback, milliseconds);
				return { cancel: () => clearTimeout(timer) };
			});
		this.#apiBaseUrl = options.apiBaseUrl ?? API_BASE;
		this.#sessionFile = options.sessionFile;
	}

	get botUserId(): string {
		return this.#botUserId;
	}
	get transportHealthy(): boolean {
		return (
			!this.#stopped &&
			!this.#gatewayError &&
			this.#gatewayReady &&
			!this.#awaitingHeartbeatAck &&
			this.#socket?.readyState === 1
		);
	}
	get gatewayError(): Error | undefined {
		return this.#gatewayError;
	}

	async createThread(input: {
		guildId: string;
		parentId: string;
		name: string;
		nonce: string;
	}): Promise<DiscordThread> {
		const marker = `${NONCE_PREFIX}${input.nonce}${NONCE_SUFFIX}`;
		const starter = await this.#findStarterMessage(input.parentId, marker);
		if (starter?.thread) {
			const existing = this.#starterThread(starter.thread, input.guildId, input.parentId);
			if (!existing) throw new Error("Discord returned an invalid starter-message thread");
			return existing;
		}
		const messageId = starter?.id ?? (await this.#createStarterMessage(input.parentId, marker));
		const body = await this.#request(`/channels/${input.parentId}/messages/${messageId}/threads`, {
			method: "POST",
			body: JSON.stringify({ name: input.name, auto_archive_duration: 1_440 }),
		});
		return this.#thread(body, input.guildId, input.parentId);
	}

	async #createStarterMessage(parentId: string, marker: string): Promise<string> {
		const message = await this.#request(`/channels/${parentId}/messages`, {
			method: "POST",
			body: JSON.stringify({ content: marker }),
		});
		const id = this.#string(message, "id");
		if (!id) throw new Error("Discord returned an invalid starter-message response");
		return id;
	}

	async #findStarterMessage(parentId: string, marker: string): Promise<{ id: string; thread?: unknown } | undefined> {
		const messages = await this.#request(`/channels/${parentId}/messages?limit=100`);
		if (!Array.isArray(messages)) return undefined;
		for (const message of messages) {
			if (!this.#messageContent(message).includes(marker)) continue;
			const id = this.#string(message, "id");
			if (id)
				return {
					id,
					...(this.#record(message).thread === undefined ? {} : { thread: this.#record(message).thread }),
				};
		}
		return undefined;
	}

	async findThreadByNonce(input: { guildId: string; parentId: string; nonce: string }): Promise<DiscordThread | null> {
		const marker = `${NONCE_PREFIX}${input.nonce}${NONCE_SUFFIX}`;
		const parentMessages = await this.#request(`/channels/${input.parentId}/messages?limit=100`);
		if (Array.isArray(parentMessages))
			for (const message of parentMessages) {
				if (!this.#messageContent(message).includes(marker)) continue;
				const thread = this.#starterThread(this.#record(message).thread, input.guildId, input.parentId);
				if (thread) return thread;
			}
		const candidates = await this.#listThreads(input.guildId, input.parentId);
		for (const candidate of candidates) {
			const messages = await this.#request(`/channels/${candidate.id}/messages?limit=25`);
			if (Array.isArray(messages) && messages.some(message => this.#messageContent(message).includes(marker)))
				return candidate;
		}
		return null;
	}

	async postMessage(input: {
		threadId: string;
		content: string;
		nonce?: string;
		components?: DiscordMessageComponent[];
	}): Promise<{ id: string }> {
		const body = await this.#request(`/channels/${input.threadId}/messages`, {
			method: "POST",
			body: JSON.stringify({
				content: input.content,
				...(input.nonce === undefined ? {} : { nonce: input.nonce, enforce_nonce: true }),
				...(input.components === undefined
					? {}
					: {
							components: input.components.map(component => ({
								type: component.type,
								components: component.components.map(select => ({
									type: select.type,
									custom_id: select.customId,
									...(select.placeholder === undefined ? {} : { placeholder: select.placeholder }),
									...(select.minValues === undefined ? {} : { min_values: select.minValues }),
									...(select.maxValues === undefined ? {} : { max_values: select.maxValues }),
									options: select.options,
								})),
							})),
						}),
			}),
		});
		const id = this.#string(body, "id");
		if (!id) throw new Error("Discord returned an invalid message response");
		return { id };
	}

	async deferInteraction(input: { id: string; token: string }): Promise<void> {
		await this.#interactionRequest(
			`/interactions/${encodeURIComponent(input.id)}/${encodeURIComponent(input.token)}/callback`,
			{
				method: "POST",
				body: JSON.stringify({ type: 6 }),
			},
		);
	}

	async archiveThread(input: { threadId: string; locked?: boolean }): Promise<void> {
		await this.#request(`/channels/${input.threadId}`, {
			method: "PATCH",
			body: JSON.stringify({ archived: true, ...(input.locked === undefined ? {} : { locked: input.locked }) }),
		});
	}

	async unarchiveThread(input: { threadId: string }): Promise<void> {
		await this.#request(`/channels/${input.threadId}`, {
			method: "PATCH",
			body: JSON.stringify({ archived: false, locked: false }),
		});
	}

	async findMessageByNonce(input: { threadId: string; nonce: string }): Promise<{ id: string } | null> {
		const messages = await this.#request(`/channels/${input.threadId}/messages?limit=100`);
		if (!Array.isArray(messages)) return null;
		for (const message of messages) {
			const record = this.#record(message);
			if (record.nonce !== input.nonce) continue;
			const id = this.#string(record, "id");
			if (id) return { id };
		}
		return null;
	}

	async start(onEvent: (event: DiscordInboundEvent) => Promise<void>): Promise<void> {
		if (!this.#stopped) return;
		this.#onEvent = onEvent;
		this.#stopped = false;
		this.#shortConnections = 0;
		try {
			const me = await this.#request("/users/@me");
			const id = this.#string(me, "id");
			if (!id) throw new Error("Discord returned an invalid current-user response");
			this.#botUserId = id;
			const gateway = await this.#request("/gateway/bot");
			const url = this.#string(gateway, "url");
			if (!url) throw new Error("Discord returned an invalid gateway response");
			this.#gatewayUrl = url;
			await this.#restoreSession();
			this.#connect(this.#resumeGatewayUrl ?? url);
		} catch (error) {
			await this.stop();
			throw error;
		}
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		this.#heartbeat?.cancel();
		this.#reconnect?.cancel();
		this.#heartbeat = undefined;
		this.#reconnect = undefined;
		this.#gatewayReady = false;
		this.#awaitingHeartbeatAck = false;
		const socket = this.#socket;
		this.#socket = undefined;
		if (socket && socket.readyState !== 3) {
			socket.close(1_000, "stopped");
			this.#forgetSession();
		}
		await this.#sessionSaved;
	}

	#connect(baseUrl: string): void {
		if (this.#stopped) return;
		const url = `${baseUrl.replace(/\/$/, "")}/?v=10&encoding=json`;
		const socket = this.#webSocket(url);
		this.#socket = socket;
		this.#gatewayError = undefined;
		this.#gatewayReady = false;
		this.#awaitingHeartbeatAck = false;
		this.#connectedAt = this.#now();
		// The heartbeat replaces this timer once Discord says hello. Nothing else ends a connection
		// that is never answered: Bun does not time out a WebSocket handshake.
		this.#heartbeat = this.#setInterval(
			() => socket.close(RESUMABLE_CLOSE_CODE, "no gateway hello"),
			HELLO_TIMEOUT_MS,
		);
		socket.addEventListener("message", event => {
			void this.#handleGateway(socket, event).catch(error => this.#handleGatewayFailure(socket, error));
		});
		socket.addEventListener("close", event => {
			const { code } = event as CloseEvent;
			const refused = REFUSED_CLOSE_CODES.has(code);
			if (refused)
				logger.error("Discord refused the gateway connection; check the bot token and its Message Content intent", {
					code,
				});
			if (LOST_SESSION_CLOSE_CODES.has(code)) this.#forgetSession();
			this.#scheduleReconnect(socket, refused ? REFUSED_RECONNECT_DELAY_MS : undefined);
		});
		socket.addEventListener("error", () => {
			if (socket.readyState !== 3) socket.close(RESUMABLE_CLOSE_CODE, "gateway socket error");
		});
	}

	async #handleGateway(socket: DiscordGatewaySocket, event: Event): Promise<void> {
		const data = (event as MessageEvent).data;
		if (typeof data !== "string") return;
		let frame: JsonRecord;
		try {
			frame = JSON.parse(data) as JsonRecord;
		} catch {
			return;
		}
		if (typeof frame.s === "number") this.#sequence = frame.s;
		if (frame.op === 10) {
			const interval = this.#number(this.#record(frame.d), "heartbeat_interval");
			if (!interval) return;
			this.#sendHeartbeat(socket);
			this.#heartbeat?.cancel();
			this.#heartbeat = this.#setInterval(() => this.#sendHeartbeat(socket), interval);
			this.#identifyOrResume(socket);
			return;
		}
		if (frame.op === 1) {
			this.#sendHeartbeat(socket);
			return;
		}
		if (frame.op === 11) {
			if (socket === this.#socket) this.#awaitingHeartbeatAck = false;
			return;
		}
		if (frame.op === 9) {
			// Discord permits a RESUME only when d is exactly true. An invalid
			// non-resumable session must discard all resume identity before IDENTIFY.
			if (frame.d !== true) this.#forgetSession();
			this.#gatewayReady = false;
			this.#awaitingHeartbeatAck = false;
			this.#scheduleReconnect(socket, INVALID_SESSION_RECONNECT_DELAY_MS);
			if (socket.readyState !== 3) socket.close(RESUMABLE_CLOSE_CODE, "invalid session");
			return;
		}
		if (frame.op === 7) {
			socket.close(RESUMABLE_CLOSE_CODE, "reconnect requested");
			return;
		}
		if (frame.op !== 0) return;
		const payload = this.#record(frame.d);
		if (frame.t === "READY") {
			this.#sessionId = this.#string(payload, "session_id");
			this.#resumeGatewayUrl = this.#string(payload, "resume_gateway_url");
			this.#saveSession();
		}
		if (frame.t === "READY" || frame.t === "RESUMED") this.#gatewayReady = true;
		const inbound = this.#inbound(frame.t, payload);
		if (!inbound || inbound.bot || inbound.authorId === this.#botUserId) return;
		const handling = this.#handling;
		const sequence = this.#sequence ?? 0;
		handling.add(sequence);
		try {
			await this.#deliver(inbound);
		} finally {
			if (!this.#stopped) {
				handling.delete(sequence);
				this.#saveSession();
			}
		}
	}

	async #restoreSession(): Promise<void> {
		if (!this.#sessionFile) return;
		const saved = await readJson<SavedGatewaySession>(this.#sessionFile);
		if (saved?.applicationId !== this.applicationId || !saved.sessionId || !Number.isInteger(saved.sequence)) return;
		this.#sessionId = saved.sessionId;
		this.#resumeGatewayUrl = saved.resumeGatewayUrl;
		this.#sequence = saved.sequence;
	}

	/** Records how far events were handled. Without it a crash only loses events, so a failed write is not fatal. */
	#saveSession(): void {
		const file = this.#sessionFile;
		if (!file) return;
		this.#sessionSaved = this.#sessionSaved
			.then(async () => {
				if (!this.#sessionId || this.#sequence === null) return await fs.rm(file, { force: true });
				const session: SavedGatewaySession = {
					applicationId: this.applicationId,
					sessionId: this.#sessionId,
					resumeGatewayUrl: this.#resumeGatewayUrl,
					sequence: Math.min(this.#sequence, ...[...this.#handling].map(sequence => sequence - 1)),
				};
				await writeJson(file, session);
			})
			.catch(error => logger.warn("Could not save the Discord gateway session", { error: String(error) }));
	}

	/**
	 * Hands a failed event over again: a resume starts after the last event received, so Discord will not.
	 * That cannot run a command twice, because the daemon records an event under its id before it acts on it.
	 */
	async #deliver(event: DiscordInboundEvent): Promise<void> {
		for (let attempt = 0; !this.#stopped; attempt++) {
			try {
				return await this.#onEvent?.(event);
			} catch (error) {
				if (attempt >= MAX_EVENT_RETRIES) {
					logger.error("Discord message or answer was dropped after repeated failures", {
						eventId: event.id,
						error: String(error),
					});
					throw error;
				}
				await this.#sleep(EVENT_RETRY_DELAY_MS * 2 ** attempt);
			}
		}
	}

	#forgetSession(): void {
		this.#sequence = null;
		this.#sessionId = undefined;
		this.#resumeGatewayUrl = undefined;
		this.#handling = new Set();
		this.#saveSession();
	}

	#handleGatewayFailure(socket: DiscordGatewaySocket, error: unknown): void {
		// Only a new connection clears the error, so a late failure must not mark the connection that replaced this one.
		if (socket === this.#socket)
			this.#gatewayError = error instanceof Error ? error : new Error("Discord gateway event handler failed");
		if (socket.readyState !== 3) socket.close(1_011, "gateway handler failed");
	}

	#identifyOrResume(socket: DiscordGatewaySocket): void {
		if (this.#sessionId && this.#sequence !== null) {
			socket.send(
				JSON.stringify({ op: 6, d: { token: this.#token, session_id: this.#sessionId, seq: this.#sequence } }),
			);
			return;
		}
		socket.send(
			JSON.stringify({
				op: 2,
				d: {
					token: this.#token,
					intents: GATEWAY_INTENTS,
					properties: { os: "bun", browser: "skc", device: "skc" },
				},
			}),
		);
	}

	#sendHeartbeat(socket: DiscordGatewaySocket): void {
		if (socket !== this.#socket || socket.readyState !== 1) return;
		if (this.#awaitingHeartbeatAck) {
			this.#gatewayReady = false;
			this.#gatewayError = new Error("Discord gateway heartbeat ACK timed out");
			socket.close(RESUMABLE_CLOSE_CODE, "missed heartbeat ACK");
			return;
		}
		this.#awaitingHeartbeatAck = true;
		socket.send(JSON.stringify({ op: 1, d: this.#sequence }));
		this.#saveSession();
	}

	#scheduleReconnect(socket: DiscordGatewaySocket, minimumDelayMs = MIN_RECONNECT_DELAY_MS): void {
		if (socket !== this.#socket) return;
		this.#heartbeat?.cancel();
		this.#heartbeat = undefined;
		if (this.#stopped || this.#reconnect) return;
		if (this.#now() - this.#connectedAt >= STABLE_CONNECTION_MS) this.#shortConnections = 0;
		const backoffMs = Math.min(MAX_RECONNECT_DELAY_MS, MIN_RECONNECT_DELAY_MS * 2 ** this.#shortConnections++);
		this.#reconnect = this.#setTimeout(
			() => {
				this.#reconnect = undefined;
				this.#connect(this.#resumeGatewayUrl ?? this.#gatewayUrl ?? "wss://gateway.discord.gg");
			},
			// Spread out, so that bots which lost Discord together do not all come back at the same moment.
			Math.max(minimumDelayMs, backoffMs) * (1 + Math.random() / 2),
		);
	}

	async #listThreads(guildId: string, parentId: string): Promise<DiscordThread[]> {
		const result: DiscordThread[] = [];
		const active = this.#record(await this.#request(`/guilds/${guildId}/threads/active`));
		const activeThreads = active.threads;
		if (Array.isArray(activeThreads))
			for (const thread of activeThreads) {
				const parsed = this.#threadOrUndefined(thread, guildId, parentId);
				if (parsed) result.push(parsed);
			}
		const archived = this.#record(await this.#request(`/channels/${parentId}/threads/archived/public?limit=100`));
		const archivedThreads = archived.threads;
		if (Array.isArray(archivedThreads))
			for (const thread of archivedThreads) {
				const parsed = this.#threadOrUndefined(thread, guildId, parentId);
				if (parsed) result.push(parsed);
			}
		return result;
	}

	async #request(path: string, init: RequestInit = {}): Promise<unknown> {
		return await this.#requestWithHeaders(
			path,
			{ Authorization: `Bot ${this.#token}`, "Content-Type": "application/json" },
			init,
		);
	}
	async #interactionRequest(path: string, init: RequestInit = {}): Promise<unknown> {
		return await this.#requestWithHeaders(path, { "Content-Type": "application/json" }, init);
	}
	async #requestWithHeaders(path: string, headers: Record<string, string>, init: RequestInit): Promise<unknown> {
		const route = `${init.method ?? "GET"} ${path.split("?", 1)[0]}`;
		for (let attempt = 0; ; attempt++) {
			if ((this.#limitedUntil.get(route) ?? 0) > this.#now())
				throw new Error("Discord API rate limit has not expired yet");
			const mergedHeaders = new Headers(headers);
			for (const [key, value] of new Headers(init.headers)) mergedHeaders.set(key, value);
			const response = await this.#fetch(`${this.#apiBaseUrl}${path}`, {
				...init,
				headers: mergedHeaders,
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			if (response.status !== 429) {
				if (!response.ok) throw new Error(`Discord API request failed (${response.status})`);
				return response.status === 204 ? undefined : await response.json();
			}
			// A blocked address gets a plain page instead of JSON, with the wait only in the header.
			const limited = this.#record(await response.json().catch(() => undefined));
			const seconds = this.#number(limited, "retry_after") ?? (Number(response.headers.get("retry-after")) || 1);
			const waitMs = Math.max(0, seconds * 1_000);
			if (attempt >= MAX_RATE_LIMIT_RETRIES || waitMs > MAX_RATE_LIMIT_WAIT_MS) {
				// Failed effects are retried within seconds, which would be earlier than Discord asked.
				for (const [limitedRoute, until] of this.#limitedUntil)
					if (until <= this.#now()) this.#limitedUntil.delete(limitedRoute);
				this.#limitedUntil.set(route, this.#now() + waitMs);
				throw new Error("Discord API rate limit retry exhausted");
			}
			await this.#sleep(waitMs);
		}
	}

	#thread(value: unknown, guildId: string, parentId: string): DiscordThread {
		const thread = this.#threadOrUndefined(value, guildId, parentId);
		if (!thread) throw new Error("Discord returned an invalid thread response");
		return thread;
	}
	#threadOrUndefined(value: unknown, guildId: string, parentId: string): DiscordThread | undefined {
		const record = this.#record(value);
		const id = this.#string(record, "id");
		if (!id || this.#string(record, "parent_id") !== parentId) return undefined;
		const metadata = this.#record(record.thread_metadata);
		return { id, guildId, parentId, archived: metadata.archived === true, locked: metadata.locked === true };
	}

	#starterThread(value: unknown, guildId: string, parentId: string): DiscordThread | undefined {
		const thread = this.#record(value);
		const id = this.#string(thread, "id");
		if (!id) return undefined;
		const metadata = this.#record(thread.thread_metadata);
		return { id, guildId, parentId, archived: metadata.archived === true, locked: metadata.locked === true };
	}
	#messageContent(value: unknown): string {
		return this.#string(this.#record(value), "content") ?? "";
	}
	#record(value: unknown): JsonRecord {
		return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
	}
	#string(value: unknown, key: string): string | undefined {
		const record = this.#record(value);
		return typeof record[key] === "string" ? record[key] : undefined;
	}
	#number(record: JsonRecord, key: string): number | undefined {
		return typeof record[key] === "number" ? record[key] : undefined;
	}
	#parentId(data: JsonRecord): string | undefined {
		return (
			this.#string(data, "parent_id") ??
			this.#string(this.#record(data.thread), "parent_id") ??
			this.#string(this.#record(data.channel), "parent_id")
		);
	}
	#inbound(type: unknown, data: JsonRecord): DiscordInboundEvent | undefined {
		if (type === "MESSAGE_CREATE") {
			const id = this.#string(data, "id");
			const guildId = this.#string(data, "guild_id");
			const threadId = this.#string(data, "channel_id");
			const author = this.#record(data.author);
			const authorId = this.#string(author, "id");
			const parentId = this.#parentId(data);
			if (!id || !guildId || !threadId || !authorId) return undefined;
			return {
				id,
				guildId,
				parentId,
				threadId,
				authorId,
				bot: author.bot === true,
				content: this.#string(data, "content"),
			};
		}
		if (type === "INTERACTION_CREATE") {
			const id = this.#string(data, "id");
			const token = this.#string(data, "token");
			const guildId = this.#string(data, "guild_id");
			const threadId = this.#string(data, "channel_id");
			const member = this.#record(data.member);
			const user = this.#record(member.user);
			const authorId = this.#string(user, "id");
			const parentId = this.#parentId(data);
			const interaction = this.#record(data.data);
			const customId = this.#string(interaction, "custom_id");
			if (!id || !token || !guildId || !threadId || !parentId || !authorId || !customId) return undefined;
			const values = interaction.values;
			const value =
				Array.isArray(values) && (typeof values[0] === "string" || typeof values[0] === "number")
					? values[0]
					: (this.#string(interaction, "value") ?? this.#number(interaction, "value"));
			return {
				id,
				guildId,
				parentId,
				threadId,
				authorId,
				interaction: { id, token, customId, ...(value === undefined ? {} : { value }) },
			};
		}
		return undefined;
	}
}
