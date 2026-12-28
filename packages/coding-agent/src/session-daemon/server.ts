/**
 * Shared multi-session SKC daemon server (`skc serve`).
 *
 * Keeps a single Bun runtime, native addon, AuthStorage, and ModelRegistry resident
 * in memory while multiplexing N independent AgentSessions over a Unix Domain Socket.
 * Each additional session adds only lightweight JS session state (~few MB) instead of
 * duplicating a full 400+ MB process.
 */
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { isRetiredSelector, type Model, RETIRED_CHAT_PROVIDER_MESSAGE } from "@sayknow-cli/ai";
import { getAgentDir, logger, VERSION } from "@sayknow-cli/utils";
import { ModelRegistry } from "../config/model-registry";
import { parseModelPattern, resolveModelScope } from "../config/model-resolver";
import { Settings } from "../config/settings";
import { processIncarnation } from "../sdk/broker/process-incarnation";
import { createAgentSession, discoverAuthStorage } from "../sdk/session";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { SessionManager } from "../session/session-manager";
import {
	isSessionDaemonGone,
	readSessionDaemonRecords,
	resolveSessionDaemonSocketPath,
	writeSessionDaemonRecord,
} from "./discovery";
import type { DaemonEvent, DaemonRequest, DaemonSessionSummary } from "./protocol";

export interface SessionDaemonOptions {
	readonly socketPath?: string;
	readonly idleTimeoutMs?: number;
	readonly defaultCwd?: string;
}

export interface SessionDaemonHandle {
	readonly socketPath: string;
	readonly pid: number;
	readonly sessionCount: () => number;
	close(): Promise<void>;
	readonly closed: Promise<void>;
}

interface ManagedDaemonSession {
	readonly sessionId: string;
	readonly cwd: string;
	readonly session: AgentSession;
	readonly createdAt: number;
	lastActiveAt: number;
	busy: boolean;
}

function daemonMetaPath(socketPath: string): string {
	return `${socketPath}.meta.json`;
}

function writeEvent(socket: net.Socket, event: DaemonEvent): void {
	if (socket.destroyed || !socket.writable) return;
	socket.write(`${JSON.stringify(event)}\n`);
}

function formatModelLabel(session: AgentSession): string | null {
	const model = session.model;
	return model ? `${model.provider}/${model.id}` : null;
}

export async function startSessionDaemon(options: SessionDaemonOptions = {}): Promise<SessionDaemonHandle> {
	const socketPath = resolveSessionDaemonSocketPath(options.socketPath);
	const defaultCwd = options.defaultCwd ?? process.cwd();
	const startedAt = Date.now();

	await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
	// Remove stale socket file if present and unreachable.
	await fs.rm(socketPath, { force: true }).catch(() => {});

	// Shared heavy singletons initialized ONCE for all sessions hosted by this daemon.
	const authStorage = await discoverAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage);
	const settingsCache = new Map<string, Settings>();

	const getSettingsForCwd = async (cwd: string): Promise<Settings> => {
		const resolved = path.resolve(cwd);
		let cached = settingsCache.get(resolved);
		if (!cached) {
			cached = await Settings.init({ cwd: resolved });
			settingsCache.set(resolved, cached);
		}
		return cached;
	};

	const sessions = new Map<string, ManagedDaemonSession>();
	const clients = new Set<net.Socket>();
	const closedDeferred = Promise.withResolvers<void>();
	let closing = false;
	let idleTimer: NodeJS.Timeout | undefined;

	const resetIdleTimer = (): void => {
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
		const idleMs = options.idleTimeoutMs;
		if (!idleMs || idleMs <= 0 || closing) return;
		if (sessions.size === 0 && clients.size === 0) {
			idleTimer = setTimeout(() => {
				void close();
			}, idleMs);
		}
	};

	const buildStatsEvent = (id?: string | number): DaemonEvent => {
		const mem = process.memoryUsage();
		return {
			...(id !== undefined ? { id } : {}),
			ev: "stats",
			pid: process.pid,
			version: VERSION,
			uptimeMs: Date.now() - startedAt,
			sessionCount: sessions.size,
			clientCount: clients.size,
			rssBytes: mem.rss,
			heapUsedBytes: mem.heapUsed,
			rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
			heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
			openSessionIds: [
				...new Set(
					Array.from(sessions.values()).flatMap(entry => [
						entry.sessionId,
						entry.session.sessionManager.getSessionId(),
					]),
				),
			],
		};
	};

	const handleRequest = async (socket: net.Socket, req: DaemonRequest): Promise<void> => {
		const id = req.id;
		const reply = (event: DaemonEvent) => writeEvent(socket, id !== undefined ? { ...event, id } : event);
		try {
			switch (req.op) {
				case "ping": {
					reply({ ev: "pong", pid: process.pid, version: VERSION, uptimeMs: Date.now() - startedAt });
					return;
				}
				case "stats": {
					reply(buildStatsEvent(id));
					return;
				}
				case "list_sessions": {
					const list: DaemonSessionSummary[] = Array.from(sessions.values()).map(entry => ({
						sessionId: entry.sessionId,
						cwd: entry.cwd,
						model: formatModelLabel(entry.session),
						thinkingLevel: entry.session.thinkingLevel ?? null,
						busy: entry.busy,
						createdAt: entry.createdAt,
						lastActiveAt: entry.lastActiveAt,
					}));
					reply({ ev: "sessions", sessions: list });
					return;
				}
				case "create_session": {
					if (isRetiredSelector(req.model?.trim() ?? "")) {
						reply({ ev: "error", code: "model_not_found", message: RETIRED_CHAT_PROVIDER_MESSAGE });
						return;
					}
					const cwd = path.resolve(req.cwd || defaultCwd);
					const cwdSettings = await getSettingsForCwd(cwd);
					const sessionManager = req.noSession ? SessionManager.inMemory(cwd) : SessionManager.create(cwd);

					let resolvedModel: Model | undefined;
					if (req.model && req.model.trim().length > 0) {
						const available = modelRegistry.getAvailable();
						const match = parseModelPattern(req.model.trim(), available);
						if (match.model) {
							resolvedModel = match.model;
						} else {
							const scoped = await resolveModelScope([req.model.trim()], modelRegistry);
							resolvedModel = scoped[0]?.model;
						}
					}

					const created = await createAgentSession({
						cwd,
						authStorage,
						modelRegistry,
						settings: cwdSettings,
						sessionManager,
						model: resolvedModel,
						toolNames: req.noTools ? [] : undefined,
						enableLsp: req.noLsp ? false : undefined,
						skills: req.noSkills ? [] : undefined,
						disableExtensionDiscovery: true,
						systemPrompt: req.systemPrompt ? [req.systemPrompt] : undefined,
					});

					const sessionId = created.session.sessionId || crypto.randomUUID();
					const entry: ManagedDaemonSession = {
						sessionId,
						cwd,
						session: created.session,
						createdAt: Date.now(),
						lastActiveAt: Date.now(),
						busy: false,
					};
					sessions.set(sessionId, entry);
					resetIdleTimer();

					const rssMb = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
					reply({
						ev: "session_created",
						sessionId,
						cwd,
						model: formatModelLabel(created.session),
						thinkingLevel: created.session.thinkingLevel ?? null,
						rssMb,
					});
					return;
				}
				case "prompt": {
					const entry = sessions.get(req.sessionId);
					if (!entry) {
						reply({ ev: "error", code: "session_not_found", message: `Session not found: ${req.sessionId}` });
						return;
					}
					if (entry.busy) {
						reply({
							ev: "error",
							code: "session_busy",
							message: `Session is already running a turn: ${req.sessionId}`,
						});
						return;
					}
					entry.busy = true;
					entry.lastActiveAt = Date.now();

					const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
						if (event.type === "message_update") {
							const sub = event.assistantMessageEvent;
							if (sub.type === "text_delta" && sub.delta) {
								reply({ ev: "delta", sessionId: entry.sessionId, text: sub.delta });
							} else if (sub.type === "thinking_delta" && sub.delta) {
								reply({ ev: "thinking_delta", sessionId: entry.sessionId, text: sub.delta });
							}
						} else if (event.type === "tool_execution_start") {
							reply({
								ev: "tool_start",
								sessionId: entry.sessionId,
								toolCallId: event.toolCallId,
								toolName: event.toolName,
							});
						} else if (event.type === "tool_execution_end") {
							reply({
								ev: "tool_end",
								sessionId: entry.sessionId,
								toolCallId: event.toolCallId,
								toolName: event.toolName,
								isError: Boolean(event.isError),
							});
						}
					});

					try {
						await entry.session.prompt(req.text);
						reply({ ev: "turn_done", sessionId: entry.sessionId, ok: true });
					} catch (error) {
						reply({
							ev: "turn_done",
							sessionId: entry.sessionId,
							ok: false,
							error: error instanceof Error ? error.message : String(error),
						});
					} finally {
						unsubscribe();
						entry.busy = false;
						entry.lastActiveAt = Date.now();
					}
					return;
				}
				case "abort": {
					const entry = sessions.get(req.sessionId);
					if (!entry) {
						reply({ ev: "error", code: "session_not_found", message: `Session not found: ${req.sessionId}` });
						return;
					}
					await entry.session.abort();
					reply({ ev: "aborted", sessionId: entry.sessionId });
					return;
				}
				case "set_model": {
					const entry = sessions.get(req.sessionId);
					if (!entry) {
						reply({ ev: "error", code: "session_not_found", message: `Session not found: ${req.sessionId}` });
						return;
					}
					const available = modelRegistry.getAvailable();
					const match = parseModelPattern(req.model.trim(), available);
					if (!match.model) {
						const message = isRetiredSelector(req.model.trim())
							? RETIRED_CHAT_PROVIDER_MESSAGE
							: `Model not found: ${req.model}`;
						reply({ ev: "error", code: "model_not_found", message });
						return;
					}
					await entry.session.setModel(match.model);
					entry.lastActiveAt = Date.now();
					reply({ ev: "model_changed", sessionId: entry.sessionId, model: formatModelLabel(entry.session) });
					return;
				}
				case "compact": {
					const entry = sessions.get(req.sessionId);
					if (!entry) {
						reply({ ev: "error", code: "session_not_found", message: `Session not found: ${req.sessionId}` });
						return;
					}
					try {
						await entry.session.compact();
						reply({ ev: "compacted", sessionId: entry.sessionId, ok: true });
					} catch (error) {
						reply({
							ev: "compacted",
							sessionId: entry.sessionId,
							ok: false,
							error: error instanceof Error ? error.message : String(error),
						});
					}
					return;
				}
				case "close_session": {
					const entry = sessions.get(req.sessionId);
					if (!entry) {
						reply({ ev: "error", code: "session_not_found", message: `Session not found: ${req.sessionId}` });
						return;
					}
					sessions.delete(req.sessionId);
					await entry.session.dispose();
					reply({ ev: "session_closed", sessionId: req.sessionId });
					resetIdleTimer();
					return;
				}
				case "shutdown": {
					reply({ ev: "shutting_down" });
					setTimeout(() => {
						void close();
					}, 10);
					return;
				}
				default: {
					reply({
						ev: "error",
						code: "unknown_op",
						message: `Unknown daemon op: ${String((req as { op?: unknown }).op)}`,
					});
				}
			}
		} catch (error) {
			reply({
				ev: "error",
				code: "internal_error",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const server = net.createServer(socket => {
		clients.add(socket);
		resetIdleTimer();
		socket.setEncoding("utf8");
		let buffer = "";

		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let newlineIndex = buffer.indexOf("\n");
			while (newlineIndex >= 0) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);
				newlineIndex = buffer.indexOf("\n");
				if (!line) continue;
				let parsed: DaemonRequest;
				try {
					parsed = JSON.parse(line) as DaemonRequest;
				} catch {
					writeEvent(socket, { ev: "error", code: "parse_error", message: "Invalid JSON line" });
					continue;
				}
				void handleRequest(socket, parsed);
			}
		});

		socket.on("close", () => {
			clients.delete(socket);
			resetIdleTimer();
		});

		socket.on("error", err => {
			logger.debug("Session daemon client socket error", { error: err.message });
		});
	});

	// A daemon that was killed left its record behind.
	for (const record of await readSessionDaemonRecords(getAgentDir()).catch(() => []))
		if (isSessionDaemonGone(record)) await fs.rm(record.file, { force: true }).catch(() => {});

	// Written before the first client can connect, so `skc gc` always knows that this daemon may hold sessions.
	const meta = JSON.stringify(
		{ pid: process.pid, incarnation: processIncarnation(process.pid), socketPath, startedAt, version: VERSION },
		null,
		2,
	);
	const recordFile = await writeSessionDaemonRecord(meta);

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			server.off("error", reject);
			resolve();
		});
	});

	await fs.chmod(socketPath, 0o600).catch(() => {});
	await Bun.write(daemonMetaPath(socketPath), meta);

	const close = async (): Promise<void> => {
		if (closing) return closedDeferred.promise;
		closing = true;
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
		for (const client of clients) {
			client.destroy();
		}
		clients.clear();
		for (const entry of sessions.values()) {
			await entry.session.dispose().catch(() => {});
		}
		sessions.clear();
		await new Promise<void>(resolve => {
			server.close(() => resolve());
		});
		await fs.rm(socketPath, { force: true }).catch(() => {});
		await fs.rm(daemonMetaPath(socketPath), { force: true }).catch(() => {});
		await fs.rm(recordFile, { force: true }).catch(() => {});
		closedDeferred.resolve();
	};

	resetIdleTimer();

	return {
		socketPath,
		pid: process.pid,
		sessionCount: () => sessions.size,
		close,
		closed: closedDeferred.promise,
	};
}
