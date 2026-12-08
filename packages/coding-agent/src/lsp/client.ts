import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isEnoent, isKnownSinkPeerClosedError, logger, untilAborted } from "@sayknow-cli/utils";
import { projectSafeSpawnEnv } from "@sayknow-cli/utils/shell-config";
import { formatCrashDiagnosticNotice, writeCrashReport } from "../debug/crash-diagnostics";
import { registerResourceOwner, spawnOwnedProcess } from "../runtime/process-lifecycle";
import { ToolAbortError, throwIfAborted } from "../tools/tool-errors";
import { applyWorkspaceEdit } from "./edits";
import { getLspmuxCommand, isLspmuxSupported } from "./lspmux";
import type {
	LspClient,
	LspJsonRpcNotification,
	LspJsonRpcRequest,
	LspJsonRpcResponse,
	PublishDiagnosticsParams,
	ServerConfig,
	WorkspaceEdit,
} from "./types";
import { detectLanguageId, fileToUri } from "./utils";

// =============================================================================
// Client State
// =============================================================================

const clients = new Map<string, LspClient>();
const killedClients = new WeakSet<LspClient>();
const clientLocks = new Map<string, Promise<LspClient>>();
const fileOperationLocks = new Map<string, Promise<void>>();
const transportClosedErrors = new WeakMap<LspClient, Error>();
const readOnlyIdleTimers = new WeakMap<LspClient, ReturnType<typeof setTimeout>>();
const LSP_TRANSPORT_CLOSED_MESSAGE = "LSP transport closed";
const lspCleanupOwner = registerResourceOwner("lsp:clients", shutdownAll);

// Idle timeout configuration (disabled by default)
let idleTimeoutMs: number | null = null;
let idleCheckInterval: NodeJS.Timeout | null = null;
const IDLE_CHECK_INTERVAL_MS = 60 * 1000;

/**
 * Configure the idle timeout for LSP clients.
 * @param ms - Timeout in milliseconds, or null/undefined to disable
 */
export function setIdleTimeout(ms: number | null | undefined): void {
	idleTimeoutMs = ms ?? null;

	if (idleTimeoutMs && idleTimeoutMs > 0) {
		startIdleChecker();
	} else {
		stopIdleChecker();
	}
}

function startIdleChecker(): void {
	if (idleCheckInterval) return;
	idleCheckInterval = setInterval(() => {
		if (!idleTimeoutMs) return;
		const now = Date.now();
		for (const [key, client] of Array.from(clients.entries())) {
			if (!client.readOnly && now - client.lastActivity > idleTimeoutMs) {
				void shutdownClient(key);
			}
		}
	}, IDLE_CHECK_INTERVAL_MS);
}

function stopReadOnlyIdleTimer(client: LspClient): void {
	clearTimeout(readOnlyIdleTimers.get(client));
	readOnlyIdleTimers.delete(client);
}

function startReadOnlyIdleTimer(client: LspClient, timeoutMs: number): void {
	const schedule = (delay: number) => {
		readOnlyIdleTimers.set(
			client,
			setTimeout(() => {
				if (clients.get(client.name) !== client) return;
				const remaining = timeoutMs - (Date.now() - client.lastActivity);
				if (client.pendingRequests.size > 0) schedule(timeoutMs);
				else if (remaining > 0) schedule(remaining);
				else
					void shutdownClient(client.name).catch(error => {
						logger.debug("Failed to shut down idle read-only LSP client", { error: String(error) });
					});
			}, delay).unref(),
		);
	};
	schedule(timeoutMs);
}

function stopIdleChecker(): void {
	if (idleCheckInterval) {
		clearInterval(idleCheckInterval);
		idleCheckInterval = null;
	}
}

export function isIdleCheckerActiveForTests(): boolean {
	return idleCheckInterval !== null;
}

function rejectPendingRequests(client: LspClient, error: Error): void {
	for (const pending of client.pendingRequests.values()) {
		pending.reject(error);
	}
	client.pendingRequests.clear();
}

function deleteCachedClient(key: string, client: LspClient): void {
	if (clients.get(key) === client) {
		clients.delete(key);
	}
}

function deleteClientLock(key: string, clientPromise: Promise<LspClient>): void {
	if (clientLocks.get(key) === clientPromise) {
		clientLocks.delete(key);
	}
}

function evictDeadCachedClient(client: LspClient): void {
	if (client.proc.exitCode === null && !client.proc.killed && !client.owner?.disposed && !killedClients.has(client))
		return;
	terminalizeTransport(client, new Error("LSP server exited"));
}

function terminalizeTransport(client: LspClient, cause: unknown): Error {
	const existingError = transportClosedErrors.get(client);
	if (existingError) return existingError;

	const error = new Error(LSP_TRANSPORT_CLOSED_MESSAGE, { cause });
	transportClosedErrors.set(client, error);
	stopReadOnlyIdleTimer(client);
	deleteCachedClient(client.name, client);
	client.resolveProjectLoaded();
	rejectPendingRequests(client, error);
	void client.owner?.dispose().catch(disposeError => {
		logger.debug("Failed to dispose terminal LSP transport owner", { error: String(disposeError) });
	});
	return error;
}
// =============================================================================
// Client Capabilities
// =============================================================================

const CLIENT_CAPABILITIES = {
	textDocument: {
		synchronization: {
			didSave: true,
			dynamicRegistration: false,
			willSave: false,
			willSaveWaitUntil: false,
		},
		hover: {
			contentFormat: ["markdown", "plaintext"],
			dynamicRegistration: false,
		},
		definition: {
			dynamicRegistration: false,
			linkSupport: true,
		},
		typeDefinition: {
			dynamicRegistration: false,
			linkSupport: true,
		},
		implementation: {
			dynamicRegistration: false,
			linkSupport: true,
		},
		references: {
			dynamicRegistration: false,
		},
		documentSymbol: {
			dynamicRegistration: false,
			hierarchicalDocumentSymbolSupport: true,
			symbolKind: {
				valueSet: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26],
			},
		},
		rename: {
			dynamicRegistration: false,
			prepareSupport: true,
		},
		codeAction: {
			dynamicRegistration: false,
			codeActionLiteralSupport: {
				codeActionKind: {
					valueSet: [
						"quickfix",
						"refactor",
						"refactor.extract",
						"refactor.inline",
						"refactor.rewrite",
						"source",
						"source.organizeImports",
						"source.fixAll",
					],
				},
			},
			resolveSupport: {
				properties: ["edit"],
			},
		},
		formatting: {
			dynamicRegistration: false,
		},
		rangeFormatting: {
			dynamicRegistration: false,
		},
		publishDiagnostics: {
			relatedInformation: true,
			versionSupport: true,
			tagSupport: { valueSet: [1, 2] },
			codeDescriptionSupport: true,
			dataSupport: true,
		},
	},
	window: {
		workDoneProgress: true,
	},
	workspace: {
		applyEdit: true,
		workspaceEdit: {
			documentChanges: true,
			resourceOperations: ["create", "rename", "delete"],
			failureHandling: "textOnlyTransactional",
		},
		configuration: true,
		symbol: {
			dynamicRegistration: false,
			symbolKind: {
				valueSet: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26],
			},
		},
		fileOperations: {
			dynamicRegistration: false,
			willCreate: false,
			didCreate: false,
			willRename: true,
			didRename: true,
			willDelete: false,
			didDelete: false,
		},
	},
	experimental: {
		snippetTextEdit: true,
	},
};

// =============================================================================
// LSP Message Protocol
// =============================================================================

/**
 * Parse a single LSP message from a buffer.
 * Returns the parsed message and remaining buffer, or null if incomplete.
 */
function parseMessage(
	buffer: Buffer,
): { message: LspJsonRpcResponse | LspJsonRpcNotification; remaining: Buffer } | null {
	// Only decode enough to find the header
	const headerEndIndex = findHeaderEnd(buffer);
	if (headerEndIndex === -1) return null;

	const headerText = new TextDecoder().decode(buffer.slice(0, headerEndIndex));
	const contentLengthMatch = headerText.match(/Content-Length: (\d+)/i);
	if (!contentLengthMatch) return null;

	const contentLength = Number.parseInt(contentLengthMatch[1], 10);
	const messageStart = headerEndIndex + 4; // Skip \r\n\r\n
	const messageEnd = messageStart + contentLength;

	if (buffer.length < messageEnd) return null;

	const messageBytes = buffer.subarray(messageStart, messageEnd);
	const messageText = new TextDecoder().decode(messageBytes);
	const remaining = buffer.subarray(messageEnd);

	return {
		message: JSON.parse(messageText),
		remaining,
	};
}

/**
 * Find the end of the header section (before \r\n\r\n)
 */
function findHeaderEnd(buffer: Uint8Array): number {
	for (let i = 0; i < buffer.length - 3; i++) {
		if (buffer[i] === 13 && buffer[i + 1] === 10 && buffer[i + 2] === 13 && buffer[i + 3] === 10) {
			return i;
		}
	}
	return -1;
}

async function writeMessage(
	client: LspClient,
	message: LspJsonRpcRequest | LspJsonRpcNotification | LspJsonRpcResponse,
): Promise<void> {
	const content = JSON.stringify(message);
	const terminalError = transportClosedErrors.get(client);
	if (terminalError) throw terminalError;

	try {
		await Promise.resolve(
			client.proc.stdin.write(`Content-Length: ${Buffer.byteLength(content, "utf-8")}\r\n\r\n${content}`),
		);
		await client.proc.stdin.flush();
	} catch (error) {
		if (isKnownSinkPeerClosedError(error)) {
			throw terminalizeTransport(client, error);
		}
		throw error;
	}
}

function queueWriteMessage(
	client: LspClient,
	message: LspJsonRpcRequest | LspJsonRpcNotification | LspJsonRpcResponse,
): Promise<void> {
	const write = client.writeQueue.catch(() => {}).then(() => writeMessage(client, message));
	client.writeQueue = write.catch(() => {});
	return write;
}

// =============================================================================
// Message Reader
// =============================================================================

/**
 * Start background message reader for a client.
 * Routes responses to pending requests and handles notifications.
 */
export async function startMessageReader(client: LspClient): Promise<void> {
	if (client.isReading) return;
	client.isReading = true;

	const reader = (client.proc.stdout as ReadableStream<Uint8Array>).getReader();

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				terminalizeTransport(client, new Error("LSP stdout closed"));
				break;
			}

			// Atomically update buffer before processing
			const currentBuffer: Buffer = Buffer.concat([client.messageBuffer, value]);
			client.messageBuffer = currentBuffer;

			// Process all complete messages in buffer
			// Use local variable to avoid race with concurrent buffer updates
			let workingBuffer = currentBuffer;
			let parsed = parseMessage(workingBuffer);
			while (parsed) {
				const { message, remaining } = parsed;
				workingBuffer = remaining;

				// Route message
				if ("id" in message && message.id !== undefined) {
					// Response to a request
					const pending = client.pendingRequests.get(message.id);
					if (pending) {
						client.pendingRequests.delete(message.id);
						if ("error" in message && message.error) {
							pending.reject(new Error(`LSP error: ${message.error.message}`));
						} else {
							pending.resolve(message.result);
						}
					} else if ("method" in message) {
						await handleServerRequest(client, message as LspJsonRpcRequest);
					}
				} else if (!client.readOnly && "method" in message) {
					// Server notification
					if (message.method === "textDocument/publishDiagnostics" && message.params) {
						const params = message.params as PublishDiagnosticsParams;
						client.diagnostics.set(params.uri, {
							diagnostics: params.diagnostics,
							version: params.version ?? null,
						});
						client.diagnosticsVersion += 1;
					} else if (message.method === "$/progress" && message.params) {
						const params = message.params as { token: string | number; value?: { kind?: string } };
						if (params.value?.kind === "begin") {
							client.activeProgressTokens.add(params.token);
						} else if (params.value?.kind === "end") {
							client.activeProgressTokens.delete(params.token);
							if (client.activeProgressTokens.size === 0) {
								client.resolveProjectLoaded();
							}
						}
					}
				}

				parsed = parseMessage(workingBuffer);
			}

			// Atomically commit processed buffer
			client.messageBuffer = workingBuffer;
		}
	} catch (err) {
		terminalizeTransport(client, err);
	} finally {
		reader.releaseLock();
		client.isReading = false;
	}
}

/**
 * Handle workspace/configuration requests from the server.
 */
async function handleConfigurationRequest(client: LspClient, message: LspJsonRpcRequest): Promise<void> {
	if (typeof message.id !== "number") return;
	const params = message.params as { items?: Array<{ section?: string }> };
	const items = params?.items ?? [];
	const result = items.map(item => {
		const section = item.section ?? "";
		return client.config.settings?.[section] ?? {};
	});
	await sendResponse(client, message.id, result, "workspace/configuration");
}

/**
 * Handle workspace/applyEdit requests from the server.
 */
async function handleApplyEditRequest(client: LspClient, message: LspJsonRpcRequest): Promise<void> {
	if (typeof message.id !== "number") return;
	if (client.readOnly) {
		await sendResponse(
			client,
			message.id,
			{ applied: false, failureReason: "Read-only LSP client" },
			"workspace/applyEdit",
		);
		return;
	}
	const params = message.params as { edit?: WorkspaceEdit };
	if (!params?.edit) {
		await sendResponse(
			client,
			message.id,
			{ applied: false, failureReason: "No edit provided" },
			"workspace/applyEdit",
		);
		return;
	}

	try {
		await applyWorkspaceEdit(params.edit, client.cwd);
		await sendResponse(client, message.id, { applied: true }, "workspace/applyEdit");
	} catch (err) {
		await sendResponse(client, message.id, { applied: false, failureReason: String(err) }, "workspace/applyEdit");
	}
}

/**
 * Respond to a server-initiated request.
 */
async function handleServerRequest(client: LspClient, message: LspJsonRpcRequest): Promise<void> {
	if (message.method === "workspace/configuration") {
		await handleConfigurationRequest(client, message);
		return;
	}
	if (message.method === "workspace/applyEdit") {
		await handleApplyEditRequest(client, message);
		return;
	}
	if (message.method === "window/workDoneProgress/create") {
		// Accept progress token registration from the server
		if (typeof message.id === "number") {
			await sendResponse(client, message.id, null, message.method);
		}
		return;
	}
	if (typeof message.id !== "number") return;
	await sendResponse(client, message.id, null, message.method, {
		code: -32601,
		message: `Method not found: ${message.method}`,
	});
}

/**
 * Send an LSP response to the server.
 */
async function sendResponse(
	client: LspClient,
	id: number,
	result: unknown,
	method: string,
	error?: { code: number; message: string; data?: unknown },
): Promise<void> {
	const response: LspJsonRpcResponse = {
		jsonrpc: "2.0",
		id,
		...(error ? { error } : { result }),
	};

	try {
		await queueWriteMessage(client, response);
	} catch (err) {
		logger.error("LSP failed to respond.", { method, error: String(err) });
	}
}

// =============================================================================
// Client Management
// =============================================================================

/** Timeout for warmup initialize requests (5 seconds) */
export const WARMUP_TIMEOUT_MS = 5000;

/** Max time to wait for the server to report project loading completion via $/progress */
const PROJECT_LOAD_TIMEOUT_MS = 15_000;

/** A host-provided launch specification. The host must supply OS confinement. */
export interface ReadOnlyLspLaunch {
	/** Host-validated confinement wrapper, with no global lspmux or command discovery. */
	readonly command: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	/** Unique to the approved owner generation; abort shuts down the owned process. */
	readonly ownerSignal: AbortSignal;
	/** Canonical identity of the server the confinement wrapper is allowed to execute. */
	readonly serverPath: string;
	readonly approveStart: (request: Readonly<ReadOnlyLspStart>, signal: AbortSignal) => Promise<boolean>;
	/** Change the digest or owner signal whenever the admission policy changes. */
	readonly policyDigest: string;
	readonly admitPath: (path: string) => boolean;
	readonly idleTimeoutMs: number;
}

export interface ReadOnlyLspStart {
	readonly approvalId: string;
	readonly ownerGeneration: number;
	readonly cwd: string;
	readonly serverPath: string;
	readonly digest: string;
}

async function readOnlyLspIdentity(file: string, directory = false) {
	if (!path.isAbsolute(file)) throw new Error("Read-only LSP requires absolute paths");
	const canonical = await realpath(file);
	const info = await stat(canonical);
	if (directory ? !info.isDirectory() : !info.isFile() || (info.mode & 0o111) === 0) {
		throw new Error("Read-only LSP requires an existing workspace and executables");
	}
	return { canonical, dev: info.dev, ino: info.ino, ...(directory ? {} : { size: info.size, mtimeMs: info.mtimeMs }) };
}

const readOnlyOwners = new WeakMap<AbortSignal, number>();
let nextReadOnlyOwner = 0;
const readOnlyStarts = new Map<string, { controller: AbortController; callers: number }>();
const readOnlySelections = new WeakMap<AbortSignal, Map<string, { key?: string; ready: Promise<void> }>>();

async function selectReadOnlyIdentity(owner: AbortSignal, server: string, key?: string): Promise<void> {
	let selections = readOnlySelections.get(owner);
	if (!selections) {
		selections = new Map();
		readOnlySelections.set(owner, selections);
	}
	const previous = selections.get(server);
	const selected =
		previous?.key === key && previous
			? previous
			: {
					key,
					ready:
						previous?.ready.then(async () => {
							if (!previous.key) return;
							const pending = clientLocks.get(previous.key);
							readOnlyStarts.get(previous.key)?.controller.abort();
							await pending?.catch(() => {});
							await shutdownClient(previous.key);
						}) ?? Promise.resolve(),
				};
	selections.set(server, selected);
	await selected.ready;
	if (selections.get(server) !== selected) throw new Error("Read-only LSP selection changed");
	throwIfAborted(owner);
}

async function awaitReadOnlyStart(key: string, promise: Promise<LspClient>, signal?: AbortSignal): Promise<LspClient> {
	const start = readOnlyStarts.get(key);
	if (!start) throw new Error("Missing read-only LSP startup");
	start.callers++;
	try {
		return await untilAborted(signal, promise);
	} finally {
		if (--start.callers === 0 && signal?.aborted && readOnlyStarts.get(key) === start) {
			start.controller.abort(signal.reason);
			await promise.catch(() => {});
		}
	}
}

/** Host entry point that cannot fall back to the legacy writable launcher. */
export async function getOrCreateReadOnlyClient(
	config: ServerConfig,
	cwd: string,
	confinedLaunch: ReadOnlyLspLaunch | null | undefined,
	options: { initTimeoutMs?: number; signal?: AbortSignal } = {},
): Promise<LspClient> {
	if (!confinedLaunch) throw new Error("Read-only LSP confinement is unavailable");
	return getOrCreateClient(config, cwd, options.initTimeoutMs, confinedLaunch, options.signal);
}

export async function getOrCreateClient(
	config: ServerConfig,
	cwd: string,
	initTimeoutMs?: number,
	readOnlyLaunch?: ReadOnlyLspLaunch,
	startupCallerSignal?: AbortSignal,
): Promise<LspClient> {
	let key = `${config.command}:${cwd}`;
	let approvedStart: ((signal: AbortSignal) => Promise<void>) | undefined;
	if (readOnlyLaunch) {
		const launch = readOnlyLaunch;
		throwIfAborted(launch.ownerSignal);
		throwIfAborted(startupCallerSignal);
		if (
			!Number.isSafeInteger(launch.idleTimeoutMs) ||
			launch.idleTimeoutMs <= 0 ||
			launch.idleTimeoutMs > 0x7fff_ffff
		) {
			throw new Error("Invalid read-only LSP idle timeout");
		}
		const approvedCwd = await realpath(cwd).catch(async error => {
			await selectReadOnlyIdentity(launch.ownerSignal, config.command);
			throw error;
		});
		cwd = approvedCwd;
		const snapshot = { ...launch, args: [...launch.args], env: { ...launch.env } };
		config = { ...config, initOptions: structuredClone(config.initOptions), settings: undefined };
		const currentIdentity = async () =>
			JSON.stringify(
				await Promise.all([
					readOnlyLspIdentity(approvedCwd, true),
					readOnlyLspIdentity(snapshot.command),
					readOnlyLspIdentity(snapshot.serverPath),
				]),
			);
		const identity = await currentIdentity().catch(async error => {
			await selectReadOnlyIdentity(launch.ownerSignal, config.command);
			throw error;
		});
		throwIfAborted(launch.ownerSignal);
		throwIfAborted(startupCallerSignal);
		readOnlyLaunch = snapshot;
		let owner = readOnlyOwners.get(readOnlyLaunch.ownerSignal);
		if (owner === undefined) {
			owner = ++nextReadOnlyOwner;
			readOnlyOwners.set(readOnlyLaunch.ownerSignal, owner);
		}
		key = `read-only:${createHash("sha256")
			.update(
				JSON.stringify([
					owner,
					cwd,
					config.command,
					config.initOptions,
					readOnlyLaunch.command,
					readOnlyLaunch.args,
					readOnlyLaunch.env,
					readOnlyLaunch.serverPath,
					readOnlyLaunch.policyDigest,
					readOnlyLaunch.idleTimeoutMs,
					identity,
				]),
			)
			.digest("hex")}`;
		await selectReadOnlyIdentity(launch.ownerSignal, config.command, key);
		throwIfAborted(startupCallerSignal);
		const request: ReadOnlyLspStart = Object.freeze({
			approvalId: randomUUID(),
			ownerGeneration: owner,
			cwd,
			serverPath: snapshot.serverPath,
			digest: key,
		});
		approvedStart = async signal => {
			const approved = await untilAborted(signal, () => snapshot.approveStart(request, signal));
			throwIfAborted(signal);
			if (approved !== true) throw new Error("Read-only LSP launch not approved");
			if ((await currentIdentity()) !== identity) throw new Error("Read-only LSP launch identity changed");
			throwIfAborted(signal);
		};
	}
	// A read-only caller must not observe a cached client until initialize succeeds.
	const pendingInitialization = clientLocks.get(key);
	if (readOnlyLaunch && pendingInitialization)
		return awaitReadOnlyStart(key, pendingInitialization, startupCallerSignal);

	// Check if client already exists
	const existingClient = clients.get(key);
	if (existingClient) {
		evictDeadCachedClient(existingClient);
		if (clients.has(key)) {
			existingClient.lastActivity = Date.now();
			return existingClient;
		}
	}

	// Check if another coroutine is already creating this client
	const existingLock = clientLocks.get(key);
	if (existingLock) {
		return existingLock;
	}

	// Create new client with lock
	const start = readOnlyLaunch ? { controller: new AbortController(), callers: 0 } : undefined;
	const startupSignal =
		start && readOnlyLaunch ? AbortSignal.any([readOnlyLaunch.ownerSignal, start.controller.signal]) : undefined;
	if (start) readOnlyStarts.set(key, start);
	let clientPromise!: Promise<LspClient>;
	clientPromise = (async () => {
		const baseCommand = config.resolvedCommand ?? config.command;
		const baseArgs = config.args ?? [];

		if (approvedStart && startupSignal) await approvedStart(startupSignal);
		// Wrap with lspmux if available and supported
		const { command, args, env } =
			readOnlyLaunch ??
			(isLspmuxSupported(baseCommand)
				? await getLspmuxCommand(baseCommand, baseArgs, cwd)
				: { command: baseCommand, args: baseArgs });
		throwIfAborted(startupSignal);

		const owner = spawnOwnedProcess([command, ...args], {
			cwd,
			stdin: "pipe",
			env: readOnlyLaunch ? { ...readOnlyLaunch.env } : { ...projectSafeSpawnEnv(), ...env },
			signal: readOnlyLaunch?.ownerSignal,
			name: `lsp:${config.command}`,
		});
		const proc = owner.child;

		let resolveProjectLoaded!: () => void;
		const projectLoaded = new Promise<void>(resolve => {
			resolveProjectLoaded = resolve;
		});
		// Auto-resolve after timeout in case server doesn't use progress tokens
		const projectLoadTimeout = setTimeout(resolveProjectLoaded, PROJECT_LOAD_TIMEOUT_MS);
		const originalResolve = resolveProjectLoaded;
		resolveProjectLoaded = () => {
			clearTimeout(projectLoadTimeout);
			originalResolve();
		};

		const client: LspClient = {
			name: key,
			cwd,
			proc,
			owner,
			config,
			readOnly: readOnlyLaunch !== undefined,
			admitPath: readOnlyLaunch?.admitPath,
			requestId: 0,
			diagnostics: new Map(),
			diagnosticsVersion: 0,
			openFiles: new Map(),
			pendingRequests: new Map(),
			messageBuffer: new Uint8Array(0),
			isReading: false,
			lastActivity: Date.now(),
			writeQueue: Promise.resolve(),
			activeProgressTokens: new Set(),
			projectLoaded,
			resolveProjectLoaded,
		};
		const originalKill = proc.kill.bind(proc);
		proc.kill = (...args: Parameters<typeof proc.kill>) => {
			killedClients.add(client);
			return originalKill(...args);
		};
		clients.set(key, client);

		// Register crash recovery and durably terminalize retained references on exit.
		proc.exited.then(async () => {
			if (!client.readOnly) deleteClientLock(key, clientPromise);
			let error = new Error(`LSP server exited unexpectedly (code ${proc.exitCode})`);
			if (!client.readOnly && client.pendingRequests.size > 0) {
				// Strip informational log lines (e.g. marksman's [INF]/[DBG] prefix)
				// — they are startup noise, not actionable errors.
				const rawStderr = proc.peekStderr().trim();
				const stderr = rawStderr
					.split("\n")
					.filter(line => !/^\[\d{2}:\d{2}:\d{2} (?:INF|DBG|VRB)\]/.test(line))
					.join("\n")
					.trim();
				const crashNotice = formatCrashDiagnosticNotice(
					await writeCrashReport(
						{
							kind: "lsp",
							command: [command, ...args],
							exitCode: proc.exitCode,
							stderr,
							protocol: "lsp",
						},
						{ cwd },
					),
				);
				const diagnosticSuffix = crashNotice ? `\n${crashNotice}` : "";
				const code = proc.exitCode;
				error = new Error(
					stderr
						? `LSP server exited (code ${code}): ${stderr}${diagnosticSuffix}`
						: `LSP server exited unexpectedly (code ${code})${diagnosticSuffix}`,
				);
			}
			terminalizeTransport(client, error);
		});

		// Start background message reader
		startMessageReader(client);

		try {
			// Send initialize request
			const initResult = (await requestLsp(
				client,
				"initialize",
				{
					processId: process.pid,
					rootUri: fileToUri(cwd),
					rootPath: cwd,
					capabilities: client.readOnly
						? {
								workspace: { applyEdit: false },
								textDocument: {
									definition: CLIENT_CAPABILITIES.textDocument.definition,
									hover: { contentFormat: ["plaintext"] },
									documentSymbol: { hierarchicalDocumentSymbolSupport: true },
								},
							}
						: CLIENT_CAPABILITIES,
					initializationOptions: config.initOptions ?? {},
					workspaceFolders: [{ uri: fileToUri(cwd), name: cwd.split("/").pop() ?? "workspace" }],
				},
				startupSignal,
				initTimeoutMs,
			)) as { capabilities?: unknown };

			if (!initResult) {
				throw new Error("Failed to initialize LSP: no response");
			}

			client.serverCapabilities = initResult.capabilities as LspClient["serverCapabilities"];

			// Send initialized notification
			await untilAborted(startupSignal, () => sendNotification(client, "initialized", {}));
			throwIfAborted(startupSignal);
			const terminalError = transportClosedErrors.get(client);
			if (terminalError) throw terminalError;
			if (readOnlyLaunch) startReadOnlyIdleTimer(client, readOnlyLaunch.idleTimeoutMs);

			return client;
		} catch (err) {
			// Clean up on initialization failure
			deleteCachedClient(key, client);
			if (!client.readOnly) deleteClientLock(key, clientPromise);
			if (client.readOnly) {
				await owner.dispose();
				await owner.awaitExit({ timeoutMs: 1_000 });
			} else await shutdownClientInstance(client);
			throw err;
		} finally {
			if (!client.readOnly) deleteClientLock(key, clientPromise);
		}
	})();

	clientLocks.set(key, clientPromise);
	if (start) {
		const settled = () => {
			deleteClientLock(key, clientPromise);
			if (readOnlyStarts.get(key) === start) readOnlyStarts.delete(key);
		};
		void clientPromise.then(settled, settled);
		return awaitReadOnlyStart(key, clientPromise, startupCallerSignal);
	}
	try {
		return await clientPromise;
	} finally {
		deleteClientLock(key, clientPromise);
	}
}

/**
 * Ensure a file is opened in the LSP client.
 * Sends didOpen notification if the file is not already tracked.
 */
export async function ensureFileOpen(client: LspClient, filePath: string, signal?: AbortSignal): Promise<void> {
	if (client.readOnly) throw new Error("File synchronization is not supported by the read-only LSP client");
	throwIfAborted(signal);
	const uri = fileToUri(filePath);
	const lockKey = `${client.name}:${uri}`;

	// Check if file is already open
	if (client.openFiles.has(uri)) {
		return;
	}

	// Check if another operation is already opening this file
	const existingLock = fileOperationLocks.get(lockKey);
	if (existingLock) {
		await untilAborted(signal, () => existingLock);
		return;
	}

	// Lock and open file
	const openPromise = (async () => {
		throwIfAborted(signal);
		// Double-check after acquiring lock
		if (client.openFiles.has(uri)) {
			return;
		}

		let content: string;
		try {
			content = await Bun.file(filePath).text();
			throwIfAborted(signal);
		} catch (err) {
			if (isEnoent(err)) return;
			throw err;
		}
		const languageId = detectLanguageId(filePath);
		throwIfAborted(signal);

		await sendNotification(client, "textDocument/didOpen", {
			textDocument: {
				uri,
				languageId,
				version: 1,
				text: content,
			},
		});

		client.openFiles.set(uri, { version: 1, languageId });
		client.lastActivity = Date.now();
	})();

	fileOperationLocks.set(lockKey, openPromise);
	try {
		await openPromise;
	} finally {
		fileOperationLocks.delete(lockKey);
	}
}

/**
 * Wait for the server's initial project loading to complete.
 * Races the server's $/progress tracking against the abort signal.
 * Returns immediately if loading already completed or timed out.
 */
export async function waitForProjectLoaded(client: LspClient, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return;
	await untilAborted(signal, client.projectLoaded);
}

/**
 * Sync in-memory content to the LSP client without reading from disk.
 * Use this to provide instant feedback during edits before the file is saved.
 */
export async function syncContent(
	client: LspClient,
	filePath: string,
	content: string,
	signal?: AbortSignal,
): Promise<void> {
	if (client.readOnly) throw new Error("File synchronization is not supported by the read-only LSP client");
	const uri = fileToUri(filePath);
	const lockKey = `${client.name}:${uri}`;
	throwIfAborted(signal);

	const existingLock = fileOperationLocks.get(lockKey);
	if (existingLock) {
		await untilAborted(signal, () => existingLock);
	}

	const syncPromise = (async () => {
		// Clear stale diagnostics before syncing new content
		client.diagnostics.delete(uri);

		const info = client.openFiles.get(uri);

		if (!info) {
			// Open file with provided content instead of reading from disk
			const languageId = detectLanguageId(filePath);
			throwIfAborted(signal);
			await sendNotification(client, "textDocument/didOpen", {
				textDocument: {
					uri,
					languageId,
					version: 1,
					text: content,
				},
			});
			client.openFiles.set(uri, { version: 1, languageId });
			client.lastActivity = Date.now();
			return;
		}

		const version = ++info.version;
		throwIfAborted(signal);
		await sendNotification(client, "textDocument/didChange", {
			textDocument: { uri, version },
			contentChanges: [{ text: content }],
		});
		client.lastActivity = Date.now();
	})();

	fileOperationLocks.set(lockKey, syncPromise);
	try {
		await syncPromise;
	} finally {
		fileOperationLocks.delete(lockKey);
	}
}

/**
 * Notify LSP that a file was saved.
 * Assumes content was already synced via syncContent - just sends didSave.
 */
export async function notifySaved(client: LspClient, filePath: string, signal?: AbortSignal): Promise<void> {
	const uri = fileToUri(filePath);
	const info = client.openFiles.get(uri);
	if (!info) return; // File not open, nothing to notify

	throwIfAborted(signal);
	await sendNotification(client, "textDocument/didSave", {
		textDocument: { uri },
	});
	client.lastActivity = Date.now();
}

/**
 * Refresh a file in the LSP client.
 * Increments version, sends didChange and didSave notifications.
 */
export async function refreshFile(client: LspClient, filePath: string, signal?: AbortSignal): Promise<void> {
	if (client.readOnly) throw new Error("File synchronization is not supported by the read-only LSP client");
	throwIfAborted(signal);
	const uri = fileToUri(filePath);
	const lockKey = `${client.name}:${uri}`;

	const existingLock = fileOperationLocks.get(lockKey);
	if (existingLock) {
		await untilAborted(signal, () => existingLock);
	}

	const refreshPromise = (async () => {
		throwIfAborted(signal);
		// Drop cached diagnostics for this URI before asking the server to recompute.
		// Otherwise an unrelated publishDiagnostics notification can advance the global
		// diagnostics version and cause waiters to accept stale unversioned diagnostics.
		client.diagnostics.delete(uri);
		const info = client.openFiles.get(uri);

		if (!info) {
			await ensureFileOpen(client, filePath, signal);
			return;
		}

		let content: string;
		try {
			content = await Bun.file(filePath).text();
			throwIfAborted(signal);
		} catch (err) {
			if (isEnoent(err)) return;
			throw err;
		}
		const version = ++info.version;
		throwIfAborted(signal);

		await sendNotification(client, "textDocument/didChange", {
			textDocument: { uri, version },
			contentChanges: [{ text: content }],
		});
		throwIfAborted(signal);

		await sendNotification(client, "textDocument/didSave", {
			textDocument: { uri },
			text: content,
		});

		client.lastActivity = Date.now();
	})();

	fileOperationLocks.set(lockKey, refreshPromise);
	try {
		await refreshPromise;
	} finally {
		fileOperationLocks.delete(lockKey);
	}
}

/**
 * Shutdown a specific client by key.
 */
async function shutdownClientInstance(client: LspClient): Promise<void> {
	stopReadOnlyIdleTimer(client);
	const err = new Error("LSP client shutdown");
	rejectPendingRequests(client, err);

	const shutdown = requestLsp(client, "shutdown", null, undefined, 5_000).catch(() => {});
	await Promise.race([shutdown, Bun.sleep(5_000)]);
	await client.owner?.dispose();
	await client.owner?.awaitExit({ timeoutMs: 1_000 });
	await Promise.race([client.proc.exited.catch(() => undefined), Bun.sleep(1_000)]);
}

export async function shutdownClient(key: string): Promise<void> {
	const client = clients.get(key);
	if (!client) return;
	clients.delete(key);
	await shutdownClientInstance(client);
}

// =============================================================================
// LSP Protocol Methods
// =============================================================================

/** Default timeout for LSP requests (30 seconds) */
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

function isWorkspaceFile(cwd: string, file: string): boolean {
	const relative = path.relative(cwd, file);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function workspaceFile(cwd: string, file: string): Promise<string | undefined> {
	if (!isWorkspaceFile(cwd, file)) return undefined;
	try {
		const canonical = await realpath(file);
		return isWorkspaceFile(cwd, canonical) && (await stat(canonical)).isFile() ? canonical : undefined;
	} catch {
		return undefined;
	}
}

function isPosition(value: unknown): value is { line: number; character: number } {
	if (!value || typeof value !== "object") return false;
	const { line, character } = value as { line?: unknown; character?: unknown };
	return [line, character].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 0x7fff_ffff);
}

async function admitReadOnlyFile(client: LspClient, file: string, signal?: AbortSignal): Promise<string> {
	throwIfAborted(signal);
	if (!client.readOnly || typeof file !== "string" || path.isAbsolute(file))
		throw new Error("Invalid read-only LSP query");
	const cwd = client.cwd;
	if ((await realpath(cwd)) !== cwd) throw new Error("Read-only LSP workspace changed");
	const input = await workspaceFile(cwd, path.resolve(cwd, file));
	if (!input || client.admitPath?.(input) !== true)
		throw new Error("Read-only LSP requires an admitted file in the workspace");
	throwIfAborted(signal);
	return input;
}

const READ_ONLY_MAX_DOCUMENT_BYTES = 1024 * 1024;
const readOnlyDocuments = new WeakMap<LspClient, Map<string, { size: number; mtimeMs: number }>>();
const readOnlyDocumentQueues = new WeakMap<LspClient, Promise<void>>();

/** Serialized so concurrent queries cannot open the same document twice. */
function openReadOnlyDocument(client: LspClient, input: string, signal?: AbortSignal): Promise<void> {
	const next = (readOnlyDocumentQueues.get(client) ?? Promise.resolve())
		.catch(() => {})
		.then(() => syncReadOnlyDocument(client, input, signal));
	readOnlyDocumentQueues.set(client, next);
	return next;
}

/** Gives the server the admitted file's on-disk text. Never sends edits, saves, or unadmitted files. */
async function syncReadOnlyDocument(client: LspClient, input: string, signal?: AbortSignal): Promise<void> {
	throwIfAborted(signal);
	const info = await stat(input);
	if (info.size > READ_ONLY_MAX_DOCUMENT_BYTES) throw new Error("Read-only LSP file is too large");
	const uri = fileToUri(input);
	let documents = readOnlyDocuments.get(client);
	if (!documents) {
		documents = new Map();
		readOnlyDocuments.set(client, documents);
	}
	const seen = documents.get(uri);
	if (seen && seen.size === info.size && seen.mtimeMs === info.mtimeMs) return;
	const text = await Bun.file(input).text();
	throwIfAborted(signal);
	if (Buffer.byteLength(text) > READ_ONLY_MAX_DOCUMENT_BYTES) throw new Error("Read-only LSP file is too large");
	const open = client.openFiles.get(uri);
	const languageId = open?.languageId ?? detectLanguageId(input);
	const version = open ? open.version + 1 : 1;
	client.lastActivity = Date.now();
	// The public notification gate stays closed; only this admitted on-disk text is forwarded.
	await queueWriteMessage(
		client,
		open
			? {
					jsonrpc: "2.0",
					method: "textDocument/didChange",
					params: { textDocument: { uri, version }, contentChanges: [{ text }] },
				}
			: {
					jsonrpc: "2.0",
					method: "textDocument/didOpen",
					params: { textDocument: { uri, languageId, version, text } },
				},
	);
	client.openFiles.set(uri, { version, languageId });
	documents.set(uri, { size: info.size, mtimeMs: info.mtimeMs });
}

const readOnlyTextMethods = {
	hover: "textDocument/hover",
	symbols: "textDocument/documentSymbol",
	diagnostics: "textDocument/diagnostic",
} as const;

type LspPosition = { line: number; character: number };

function readOnlyRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** No metadata links are forwarded. Text is untrusted and must be displayed as plain text. */
export async function readOnlyDocumentText(
	client: LspClient,
	query: { file: string } & ({ action: "hover"; position: LspPosition } | { action: "symbols" | "diagnostics" }),
	signal?: AbortSignal,
): Promise<Array<LspPosition & { text: string }>> {
	const { action, file } = query;
	if (!Object.hasOwn(readOnlyTextMethods, action) || (action === "hover" && !isPosition(query.position)))
		throw new Error("Invalid read-only LSP query");
	if (action === "diagnostics" && !readOnlyRecord(client.serverCapabilities)?.diagnosticProvider)
		throw new Error("Read-only LSP diagnostics are unavailable for this server");
	const input = await admitReadOnlyFile(client, file, signal);
	await openReadOnlyDocument(client, input, signal);
	const uri = fileToUri(input);
	const position = action === "hover" ? { line: query.position.line, character: query.position.character } : undefined;
	const result = await requestLsp(
		client,
		readOnlyTextMethods[action],
		{ textDocument: { uri }, ...(position ? { position } : {}) },
		signal,
	);
	if ((await admitReadOnlyFile(client, file, signal)) !== input) throw new Error("Read-only LSP file changed");
	const output: Array<LspPosition & { text: string }> = [];
	let remaining = 8_192;
	const append = (text: unknown, start: unknown) => {
		if (typeof text !== "string" || !isPosition(start)) return;
		const bounded = text
			.slice(0, Math.min(remaining, 1_024))
			.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
			.trim();
		if (!bounded) return;
		remaining -= bounded.length;
		output.push({ line: start.line, character: start.character, text: bounded });
	};
	if (action === "hover") {
		const contents = readOnlyRecord(result)?.contents;
		for (const item of (Array.isArray(contents) ? contents : [contents]).slice(0, 100)) {
			append(typeof item === "string" ? item : readOnlyRecord(item)?.value, position);
		}
		return output;
	}
	const items = action === "symbols" ? result : readOnlyRecord(result)?.items;
	const pending: unknown[] = Array.isArray(items) ? items.slice(0, 100) : [];
	for (const item of pending) {
		if (!remaining) break;
		const data = readOnlyRecord(item);
		if (!data) continue;
		const location = readOnlyRecord(data.location);
		if (action === "symbols" && data.location !== undefined && location?.uri !== uri) continue;
		const range = readOnlyRecord(location?.range ?? data.selectionRange ?? data.range);
		append(action === "symbols" ? data.name : data.message, range?.start);
		if (action === "symbols" && Array.isArray(data.children))
			pending.push(...data.children.slice(0, Math.max(0, 100 - pending.length)));
	}
	return output;
}

const readOnlyLocationMethods = {
	definition: "textDocument/definition",
	type_definition: "textDocument/typeDefinition",
	implementation: "textDocument/implementation",
	references: "textDocument/references",
} as const;

/** Structured query surface for an already confined client. Only admitted workspace files reach the server. */
export async function readOnlyDefinition(
	client: LspClient,
	file: string,
	position: { line: number; character: number },
	signal?: AbortSignal,
) {
	return readOnlyLocations(client, "definition", file, position, signal);
}

export async function readOnlyLocations(
	client: LspClient,
	action: keyof typeof readOnlyLocationMethods,
	file: string,
	position: { line: number; character: number },
	signal?: AbortSignal,
): Promise<Array<{ file: string; line: number; character: number }>> {
	if (!Object.hasOwn(readOnlyLocationMethods, action) || !isPosition(position))
		throw new Error("Invalid read-only LSP query");
	const input = await admitReadOnlyFile(client, file, signal);
	await openReadOnlyDocument(client, input, signal);
	const cwd = client.cwd;
	const result = await requestLsp(
		client,
		readOnlyLocationMethods[action],
		{
			textDocument: { uri: fileToUri(input) },
			position: { line: position.line, character: position.character },
			...(action === "references" ? { context: { includeDeclaration: true } } : {}),
		},
		signal,
	);
	if ((await admitReadOnlyFile(client, file, signal)) !== input) throw new Error("Read-only LSP file changed");
	const locations = [];
	const candidates: unknown[] = Array.isArray(result) ? result : [result];
	for (const candidate of candidates.slice(0, 100)) {
		throwIfAborted(signal);
		if (!candidate || typeof candidate !== "object") continue;
		const {
			targetUri,
			uri: locationUri,
			targetSelectionRange,
			targetRange,
			range,
		} = candidate as {
			targetUri?: unknown;
			uri?: unknown;
			targetSelectionRange?: { start?: unknown };
			targetRange?: { start?: unknown };
			range?: { start?: unknown };
		};
		const uri = targetUri ?? locationUri;
		const start = (targetSelectionRange ?? targetRange ?? range)?.start;
		if (typeof uri !== "string" || !uri.startsWith("file://") || !isPosition(start)) continue;
		let file: string;
		try {
			file = fileURLToPath(uri);
		} catch {
			continue;
		}
		const target = await workspaceFile(cwd, file);
		if (target && client.admitPath?.(target) === true) {
			locations.push({ file: path.relative(cwd, target), line: start.line, character: start.character });
		}
	}
	throwIfAborted(signal);
	return locations;
}

/**
 * Send an LSP request and wait for response.
 */
export async function sendRequest(
	client: LspClient,
	method: string,
	params: unknown,
	signal?: AbortSignal,
	timeoutMs?: number,
): Promise<unknown> {
	if (client.readOnly) throw new Error("Raw requests are not supported by the read-only LSP client");
	return requestLsp(client, method, params, signal, timeoutMs);
}

async function requestLsp(
	client: LspClient,
	method: string,
	params: unknown,
	signal?: AbortSignal,
	timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<unknown> {
	const terminalError = transportClosedErrors.get(client);
	if (terminalError) throw terminalError;
	// Atomically increment and capture request ID
	const id = ++client.requestId;
	if (signal?.aborted) {
		const reason = signal.reason instanceof Error ? signal.reason : new ToolAbortError();
		return Promise.reject(reason);
	}

	const request: LspJsonRpcRequest = {
		jsonrpc: "2.0",
		id,
		method,
		params,
	};

	client.lastActivity = Date.now();

	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	let timeout: NodeJS.Timeout | undefined;
	const cleanup = () => {
		if (signal) {
			signal.removeEventListener("abort", abortHandler);
		}
	};
	const abortHandler = () => {
		if (client.pendingRequests.has(id)) {
			client.pendingRequests.delete(id);
		}
		void sendNotification(client, "$/cancelRequest", { id }).catch(() => {});
		if (timeout) clearTimeout(timeout);
		cleanup();
		const reason = signal?.reason instanceof Error ? signal.reason : new ToolAbortError();
		reject(reason);
	};

	// Set timeout
	timeout = setTimeout(() => {
		if (client.pendingRequests.has(id)) {
			client.pendingRequests.delete(id);
			const err = new Error(`LSP request ${method} timed out after ${timeoutMs}ms`);
			cleanup();
			reject(err);
		}
	}, timeoutMs);
	if (signal) {
		signal.addEventListener("abort", abortHandler, { once: true });
		if (signal.aborted) {
			abortHandler();
			return promise;
		}
	}

	// Register pending request with timeout wrapper
	client.pendingRequests.set(id, {
		resolve: result => {
			if (timeout) clearTimeout(timeout);
			cleanup();
			resolve(result);
		},
		reject: err => {
			if (timeout) clearTimeout(timeout);
			cleanup();
			reject(err);
		},
		method,
	});

	// Write request
	queueWriteMessage(client, request).catch(err => {
		if (timeout) clearTimeout(timeout);
		client.pendingRequests.delete(id);
		cleanup();
		reject(err);
	});
	return promise;
}

/**
 * Send an LSP notification (no response expected).
 */
export async function sendNotification(client: LspClient, method: string, params: unknown): Promise<void> {
	if (client.readOnly && !["initialized", "exit", "$/cancelRequest"].includes(method)) {
		throw new Error("Notification is not supported by the read-only LSP client");
	}
	const notification: LspJsonRpcNotification = {
		jsonrpc: "2.0",
		method,
		params,
	};

	client.lastActivity = Date.now();
	await queueWriteMessage(client, notification);
}

/**
 * Shutdown all LSP clients.
 */
export async function shutdownAll(): Promise<void> {
	stopIdleChecker();
	const pending = [];
	for (const [key, start] of readOnlyStarts) {
		const promise = clientLocks.get(key);
		start.controller.abort();
		if (promise) pending.push(promise);
	}
	clientLocks.clear();
	fileOperationLocks.clear();
	const clientsToShutdown = [...clients.values()].filter(client => !readOnlyStarts.has(client.name));
	clients.clear();
	await Promise.allSettled([...pending, ...clientsToShutdown.map(client => shutdownClientInstance(client))]);
}

/** Status of an LSP server */
export interface LspServerStatus {
	name: string;
	status: "connecting" | "ready" | "error";
	fileTypes: string[];
	error?: string;
}

/**
 * Get status of all active LSP clients.
 */
export function getActiveClients(): LspServerStatus[] {
	return Array.from(clients.values()).map(client => ({
		name: client.config.command,
		status: "ready" as const,
		fileTypes: client.config.fileTypes,
	}));
}

// =============================================================================
// Process Cleanup
// =============================================================================

// Register cleanup on module unload
if (typeof process !== "undefined") {
	process.on("beforeExit", () => {
		void shutdownAll();
	});
	process.on("exit", () => {
		lspCleanupOwner();
		for (const client of clients.values()) {
			client.proc.kill();
		}
	});
	process.on("SIGINT", () => {
		void (async () => {
			await shutdownAll();
			process.exit(0);
		})();
	});
	process.on("SIGTERM", () => {
		void (async () => {
			await shutdownAll();
			process.exit(0);
		})();
	});
}
