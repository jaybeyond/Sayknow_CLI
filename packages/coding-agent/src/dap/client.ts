import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { isKnownSinkPeerClosedError, logger } from "@sayknow-cli/utils";
import { projectSafeSpawnEnv } from "@sayknow-cli/utils/shell-config";
import { formatCrashDiagnosticNotice, writeCrashReport } from "../debug/crash-diagnostics";
import { NON_INTERACTIVE_ENV } from "../exec/non-interactive-env";
import { type OwnedProcess, spawnOwnedProcess } from "../runtime/process-lifecycle";
import { ToolAbortError } from "../tools/tool-errors";
import type {
	DapCapabilities,
	DapClientState,
	DapEventMessage,
	DapInitializeArguments,
	DapPendingRequest,
	DapRequestMessage,
	DapResolvedAdapter,
	DapResponseMessage,
} from "./types";

interface DapSpawnOptions {
	adapter: DapResolvedAdapter;
	cwd: string;
}

/** Minimal write interface shared by Bun.FileSink and Bun TCP sockets. */
interface DapWriteSink {
	write(data: string | Uint8Array): number | Promise<number>;
	flush(): number | Promise<number> | undefined;
}

type DapEventHandler = (body: unknown, event: DapEventMessage) => void | Promise<void>;
type DapReverseRequestHandler = (args: unknown) => unknown | Promise<unknown>;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

function findHeaderEnd(buffer: Uint8Array): number {
	for (let index = 0; index < buffer.length - 3; index += 1) {
		if (buffer[index] === 13 && buffer[index + 1] === 10 && buffer[index + 2] === 13 && buffer[index + 3] === 10) {
			return index;
		}
	}
	return -1;
}

function parseMessage(
	buffer: Buffer,
): { message: DapResponseMessage | DapEventMessage | DapRequestMessage; remaining: Buffer } | null {
	const headerEndIndex = findHeaderEnd(buffer);
	if (headerEndIndex === -1) return null;
	const headerText = new TextDecoder().decode(buffer.slice(0, headerEndIndex));
	const contentLengthMatch = headerText.match(/^Content-Length: (\d+)/im);
	if (!contentLengthMatch) return null;
	const contentLength = Number.parseInt(contentLengthMatch[1], 10);
	const messageStart = headerEndIndex + 4;
	const messageEnd = messageStart + contentLength;
	if (buffer.length < messageEnd) return null;
	const messageText = new TextDecoder().decode(buffer.subarray(messageStart, messageEnd));
	return {
		message: JSON.parse(messageText) as DapResponseMessage | DapEventMessage | DapRequestMessage,
		remaining: buffer.subarray(messageEnd),
	};
}

async function writeMessage(sink: DapWriteSink, message: DapRequestMessage | DapResponseMessage): Promise<void> {
	const content = JSON.stringify(message);
	const frame = `Content-Length: ${Buffer.byteLength(content, "utf-8")}\r\n\r\n${content}`;
	await Promise.resolve(sink.write(frame));
	await Promise.resolve(sink.flush());
}

function toErrorMessage(value: unknown): string {
	if (value instanceof Error) return value.message;
	return String(value);
}

async function drainReadable(readable: ReadableStream<Uint8Array>): Promise<void> {
	const reader = readable.getReader();
	try {
		while (!(await reader.read()).done) {}
	} catch {
		/* drain best-effort */
	} finally {
		reader.releaseLock();
	}
}
export class DapClient {
	readonly adapter: DapResolvedAdapter;
	readonly cwd: string;
	readonly proc: DapClientState["proc"];
	readonly #owner: OwnedProcess;
	/** ReadableStream of DAP bytes — from proc.stdout (stdio) or a socket (socket mode). */
	readonly #readable: ReadableStream<Uint8Array>;
	/** Write sink — proc.stdin (stdio) or a socket (socket mode). */
	readonly #writeSink: DapWriteSink;
	/** Optional socket to close on dispose (socket mode only). */
	readonly #socket?: { end(): void };
	#requestSeq = 0;
	#pendingRequests = new Map<number, DapPendingRequest>();
	#messageBuffer = Buffer.alloc(0);
	#isReading = false;
	#disposed = false;
	#terminalError: Error | undefined;
	#disposePromise: Promise<void> | undefined;
	#writeQueue: Promise<void> = Promise.resolve();
	#lastActivity = Date.now();
	#capabilities?: DapCapabilities;
	#initialized = false;
	#eventHandlers = new Map<string, Set<DapEventHandler>>();
	#anyEventHandlers = new Set<DapEventHandler>();
	#reverseRequestHandlers = new Map<string, DapReverseRequestHandler>();

	constructor(
		adapter: DapResolvedAdapter,
		cwd: string,
		owner: OwnedProcess,
		options?: { readable?: ReadableStream<Uint8Array>; writeSink?: DapWriteSink; socket?: { end(): void } },
	) {
		this.adapter = adapter;
		this.cwd = cwd;
		this.proc = owner.child as DapClientState["proc"];
		this.#owner = owner;
		this.#readable = options?.readable ?? (this.proc.stdout as ReadableStream<Uint8Array>);
		this.#writeSink = options?.writeSink ?? this.proc.stdin;
		this.#socket = options?.socket;
	}

	#queueWriteMessage(message: DapRequestMessage | DapResponseMessage): Promise<void> {
		const write = this.#writeQueue
			.catch(() => {})
			.then(() => {
				if (this.#terminalError) throw this.#terminalError;
				if (this.#disposed) throw new Error(`DAP adapter ${this.adapter.name} is not running`);
				return writeMessage(this.#writeSink, message);
			});
		this.#writeQueue = write.catch(() => {});
		return write;
	}

	static async spawn({ adapter, cwd }: DapSpawnOptions): Promise<DapClient> {
		if (adapter.connectMode === "socket") {
			return DapClient.#spawnSocket({ adapter, cwd });
		}
		// Merge non-interactive env and start in a new session (detached → setsid)
		// so the adapter process tree has no controlling terminal. Without this,
		// debuggee children can reach /dev/tty and trigger SIGTTIN, suspending
		// the parent harness under shell job control.
		const env = {
			...projectSafeSpawnEnv(),
			...NON_INTERACTIVE_ENV,
		};
		const owner = spawnOwnedProcess([adapter.resolvedCommand, ...adapter.args], {
			cwd,
			stdin: "pipe",
			env,
			name: `dap:${adapter.name}`,
		});
		const client = new DapClient(adapter, cwd, owner);
		const proc = owner.child as DapClientState["proc"];
		proc.exited.then(() => {
			client.#handleProcessExit();
		});
		void client.startMessageReader();
		return client;
	}

	/**
	 * Spawn a socket-mode adapter (e.g. dlv).
	 * macOS/Linux: connect to a unix domain socket via --listen=unix:<path>
	 * Windows: the adapter dials into our TCP listener via --client-addr
	 */
	static async #spawnSocket({ adapter, cwd }: DapSpawnOptions): Promise<DapClient> {
		const env = {
			...projectSafeSpawnEnv(),
			...NON_INTERACTIVE_ENV,
		};
		// A TCP listener takes whichever local process connects first, and that peer can
		// ask us to run commands. Only Windows still needs one.
		if (process.platform !== "win32") {
			return DapClient.#spawnSocketUnix({ adapter, cwd, env });
		}
		return DapClient.#spawnSocketClientAddr({ adapter, cwd, env });
	}

	/** macOS/Linux: spawn adapter with --listen=unix:<path>, then connect to the socket. */
	static async #spawnSocketUnix({
		adapter,
		cwd,
		env,
	}: {
		adapter: DapResolvedAdapter;
		cwd: string;
		env: Record<string, string | undefined>;
	}): Promise<DapClient> {
		// mkdtemp creates the directory 0700, so only this user can reach the socket.
		// `/tmp` and not os.tmpdir(): socket paths are limited to about 104 bytes.
		const socketDir = await fs.mkdtemp("/tmp/skc-dap-");
		const socketPath = `${socketDir}/dap.sock`;
		let owner: OwnedProcess | undefined;
		let transport: SocketTransport | undefined;

		try {
			owner = spawnOwnedProcess([adapter.resolvedCommand, ...adapter.args, `--listen=unix:${socketPath}`], {
				cwd,
				stdin: "pipe",
				env,
				name: `dap:${adapter.name}:unix-socket`,
			});
			const proc = owner.child as DapClientState["proc"];
			void drainReadable(proc.stdout);

			// Wait for the socket file to appear (dlv needs to start listening)
			await waitForCondition(
				// `Bun.file(path).size` returns 0 for a missing file instead of
				// throwing, so it can't gate socket readiness. Use an existence
				// check so the adapter has actually created the listener socket.
				() => existsSync(socketPath),
				10_000,
				proc,
			);

			transport = await connectSocket({ unix: socketPath }, 10_000);
			const client = new DapClient(adapter, cwd, owner, transport);
			proc.exited.then(() => client.#handleProcessExit());
			void client.startMessageReader();
			return client;
		} catch (err) {
			transport?.socket.end();
			await owner?.dispose();
			await owner?.awaitExit({ timeoutMs: 1_000 });
			throw err;
		} finally {
			await fs.rm(socketDir, { recursive: true, force: true });
		}
	}

	/** Windows: listen on a random TCP port, spawn adapter with --client-addr, accept connection. */
	static async #spawnSocketClientAddr({
		adapter,
		cwd,
		env,
	}: {
		adapter: DapResolvedAdapter;
		cwd: string;
		env: Record<string, string | undefined>;
	}): Promise<DapClient> {
		const { promise: connPromise, resolve: resolveConn } = Promise.withResolvers<Bun.Socket<undefined>>();

		// Listen on port 0 (OS picks a free port)
		const server = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open(socket) {
					resolveConn(socket);
				},
				data() {},
				close() {},
				error() {},
			},
		});

		const port = server.port;
		const owner = spawnOwnedProcess([adapter.resolvedCommand, ...adapter.args, `--client-addr=127.0.0.1:${port}`], {
			cwd,
			stdin: "pipe",
			env,
			name: `dap:${adapter.name}:client-addr`,
		});
		const proc = owner.child as DapClientState["proc"];
		void drainReadable(proc.stdout);

		// Wait for dlv to connect (with timeout)
		let rawSocket: Bun.Socket<undefined>;
		const { promise: timeoutPromise, reject: rejectTimeout } = Promise.withResolvers<never>();
		const connectTimeout = setTimeout(
			() => rejectTimeout(new Error(`${adapter.name} did not connect within 10s`)),
			10_000,
		);
		try {
			rawSocket = await Promise.race([connPromise, timeoutPromise]);
		} catch (err) {
			await owner.dispose();
			await owner.awaitExit({ timeoutMs: 1_000 });
			throw err;
		} finally {
			clearTimeout(connectTimeout);
			server.stop();
		}

		const { readable, writeSink, socket } = wrapBunSocket(rawSocket);
		const client = new DapClient(adapter, cwd, owner, { readable, writeSink, socket });
		proc.exited.then(() => client.#handleProcessExit());
		void client.startMessageReader();
		return client;
	}

	get capabilities(): DapCapabilities | undefined {
		return this.#capabilities;
	}

	get lastActivity(): number {
		return this.#lastActivity;
	}

	isAlive(): boolean {
		return !this.#disposed && this.proc.exitCode === null;
	}

	async initialize(args: DapInitializeArguments, signal?: AbortSignal, timeoutMs?: number): Promise<DapCapabilities> {
		const body = (await this.sendRequest("initialize", args, signal, timeoutMs)) as DapCapabilities | undefined;
		this.#capabilities = body ?? {};
		return this.#capabilities;
	}

	onEvent(event: string, handler: DapEventHandler): () => void {
		const handlers = this.#eventHandlers.get(event) ?? new Set<DapEventHandler>();
		handlers.add(handler);
		this.#eventHandlers.set(event, handlers);
		return () => {
			handlers.delete(handler);
			if (handlers.size === 0) {
				this.#eventHandlers.delete(event);
			}
		};
	}

	onAnyEvent(handler: DapEventHandler): () => void {
		this.#anyEventHandlers.add(handler);
		return () => {
			this.#anyEventHandlers.delete(handler);
		};
	}

	onReverseRequest(command: string, handler: DapReverseRequestHandler): () => void {
		this.#reverseRequestHandlers.set(command, handler);
		return () => {
			if (this.#reverseRequestHandlers.get(command) === handler) {
				this.#reverseRequestHandlers.delete(command);
			}
		};
	}

	async waitForEvent<TBody>(
		event: string,
		predicate?: (body: TBody) => boolean,
		signal?: AbortSignal,
		timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
	): Promise<TBody> {
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new ToolAbortError();
		}
		const { promise, resolve, reject } = Promise.withResolvers<TBody>();
		// A transport close can reject this before the caller awaits it; the caller still observes the rejection.
		void promise.catch(() => {});
		let timeout: NodeJS.Timeout | undefined;
		const cleanup = () => {
			unsubscribe();
			if (timeout) clearTimeout(timeout);
			if (signal) {
				signal.removeEventListener("abort", abortHandler);
			}
		};
		const abortHandler = () => {
			cleanup();
			reject(signal?.reason instanceof Error ? signal.reason : new ToolAbortError());
		};
		const unsubscribe = this.onEvent(event, body => {
			const typedBody = body as TBody;
			if (predicate && !predicate(typedBody)) {
				return;
			}
			cleanup();
			resolve(typedBody);
		});
		if (signal) {
			signal.addEventListener("abort", abortHandler, { once: true });
		}
		timeout = setTimeout(() => {
			cleanup();
			reject(new Error(`DAP event ${event} timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		return promise;
	}

	async sendRequest<TBody = unknown>(
		command: string,
		args?: unknown,
		signal?: AbortSignal,
		timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
	): Promise<TBody> {
		if (this.#terminalError) throw this.#terminalError;
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new ToolAbortError();
		}
		if (this.#disposed) {
			throw new Error(`DAP adapter ${this.adapter.name} is not running`);
		}
		const requestSeq = ++this.#requestSeq;
		const request: DapRequestMessage = {
			seq: requestSeq,
			type: "request",
			command,
			arguments: args,
		};
		const { promise, resolve, reject } = Promise.withResolvers<TBody>();
		// The readable side can close (rejecting every pending request) while the write below is still awaited,
		// before this promise is returned to a caller. Mark it handled so that rejection is not reported as
		// unhandled; the caller still observes it when it awaits the returned promise.
		void promise.catch(() => {});
		let timeout: NodeJS.Timeout | undefined;
		const cleanup = () => {
			if (timeout) clearTimeout(timeout);
			if (signal) {
				signal.removeEventListener("abort", abortHandler);
			}
		};
		const abortHandler = () => {
			this.#pendingRequests.delete(requestSeq);
			cleanup();
			reject(signal?.reason instanceof Error ? signal.reason : new ToolAbortError());
		};
		timeout = setTimeout(() => {
			if (!this.#pendingRequests.has(requestSeq)) return;
			this.#pendingRequests.delete(requestSeq);
			cleanup();
			reject(new Error(`DAP request ${command} timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		if (signal) {
			signal.addEventListener("abort", abortHandler, { once: true });
		}
		this.#pendingRequests.set(requestSeq, {
			command,
			resolve: body => {
				cleanup();
				resolve(body as TBody);
			},
			reject: error => {
				cleanup();
				reject(error);
			},
		});
		this.#lastActivity = Date.now();
		try {
			await this.#queueWriteMessage(request);
		} catch (error) {
			this.#pendingRequests.delete(requestSeq);
			cleanup();
			if (isKnownSinkPeerClosedError(error)) throw this.#terminalizeTransport(error);
			throw error;
		}
		return promise;
	}

	async sendResponse(request: DapRequestMessage, success: boolean, body?: unknown, message?: string): Promise<void> {
		const response: DapResponseMessage = {
			seq: ++this.#requestSeq,
			type: "response",
			request_seq: request.seq,
			success,
			command: request.command,
			...(message ? { message } : {}),
			...(body !== undefined ? { body } : {}),
		};
		await this.#queueWriteMessage(response);
	}

	async dispose(): Promise<void> {
		if (!this.#disposed) {
			const error = new Error(`DAP adapter ${this.adapter.name} disposed`);
			this.#disposed = true;
			this.#terminalError = error;
			this.#rejectPendingRequests(error);
		}
		await this.#beginOwnerDisposal();
	}

	async startMessageReader(): Promise<void> {
		if (this.#isReading) return;
		this.#isReading = true;
		const reader = this.#readable.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) {
					this.#terminalizeTransport(new Error("DAP readable closed"));
					break;
				}
				const currentBuffer = Buffer.concat([this.#messageBuffer, value]);
				this.#messageBuffer = currentBuffer;
				let workingBuffer = currentBuffer;
				let parsed = parseMessage(workingBuffer);
				while (parsed) {
					const { message, remaining } = parsed;
					workingBuffer = Buffer.from(remaining);
					this.#lastActivity = Date.now();
					if (message.type === "response") {
						this.#handleResponse(message);
					} else if (message.type === "event") {
						await this.#dispatchEvent(message);
					} else {
						await this.#handleAdapterRequest(message);
					}
					parsed = parseMessage(workingBuffer);
				}
				this.#messageBuffer = workingBuffer;
			}
		} catch (error) {
			this.#terminalizeTransport(error);
		} finally {
			reader.releaseLock();
			this.#isReading = false;
		}
	}

	#handleResponse(message: DapResponseMessage): void {
		const pending = this.#pendingRequests.get(message.request_seq);
		if (!pending) {
			return;
		}
		this.#pendingRequests.delete(message.request_seq);
		if (message.success) {
			if (pending.command === "initialize") this.#initialized = true;
			pending.resolve(message.body);
			return;
		}
		const errorMessage = message.message ?? `DAP request ${pending.command} failed`;
		pending.reject(new Error(errorMessage));
	}

	async #dispatchEvent(message: DapEventMessage): Promise<void> {
		const handlers = Array.from(this.#eventHandlers.get(message.event) ?? []);
		const anyHandlers = Array.from(this.#anyEventHandlers);
		for (const handler of [...handlers, ...anyHandlers]) {
			try {
				await handler(message.body, message);
			} catch (error) {
				logger.warn("DAP event handler failed", {
					adapter: this.adapter.name,
					event: message.event,
					error: toErrorMessage(error),
				});
			}
		}
	}

	async #handleAdapterRequest(message: DapRequestMessage): Promise<void> {
		try {
			const handler = this.#reverseRequestHandlers.get(message.command);
			if (handler) {
				let body: unknown;
				try {
					// The protocol forbids adapter requests before the `initialize` response.
					if (!this.#initialized) {
						throw new Error(`${message.command} request arrived before initialize completed`);
					}
					body = await handler(message.arguments);
				} catch (error) {
					const errorMessage = toErrorMessage(error);
					await this.sendResponse(
						message,
						false,
						{
							error: {
								id: 1,
								format: errorMessage,
							},
						},
						errorMessage,
					);
					return;
				}
				await this.sendResponse(message, true, body);
				return;
			}
			const errorMessage = `Unsupported DAP request: ${message.command}`;
			await this.sendResponse(
				message,
				false,
				{
					error: {
						id: 1,
						format: errorMessage,
					},
				},
				errorMessage,
			);
		} catch (error) {
			if (isKnownSinkPeerClosedError(error)) {
				this.#terminalizeTransport(error);
				return;
			}
			logger.warn("Failed to answer DAP adapter request", {
				adapter: this.adapter.name,
				command: message.command,
				error: toErrorMessage(error),
			});
		}
	}

	async #handleProcessExit(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		const stderr = this.proc.peekStderr().trim();
		const exitCode = this.proc.exitCode;
		const crashNotice = formatCrashDiagnosticNotice(
			await writeCrashReport(
				{
					kind: "dap",
					command: [this.adapter.resolvedCommand, ...this.adapter.args],
					exitCode,
					stderr,
					protocol: this.adapter.connectMode ?? "stdio",
				},
				{ cwd: this.cwd },
			),
		);
		const diagnosticSuffix = crashNotice ? `\n${crashNotice}` : "";
		const error = new Error(
			stderr
				? `DAP adapter exited (code ${exitCode}): ${stderr}${diagnosticSuffix}`
				: `DAP adapter exited unexpectedly (code ${exitCode})${diagnosticSuffix}`,
		);
		this.#terminalError = error;
		this.#rejectPendingRequests(error);
	}

	#terminalizeTransport(cause: unknown): Error {
		if (this.#terminalError) return this.#terminalError;
		const error = new Error(`DAP adapter ${this.adapter.name} transport closed`, { cause });
		this.#terminalError = error;
		this.#disposed = true;
		this.#rejectPendingRequests(error);
		void this.#beginOwnerDisposal();
		return error;
	}

	#beginOwnerDisposal(): Promise<void> {
		if (this.#disposePromise) return this.#disposePromise;
		this.#disposePromise = (async () => {
			try {
				this.#socket?.end();
			} catch {
				/* socket may already be closed */
			}
			try {
				await this.#owner.dispose();
				await this.#owner.awaitExit({ timeoutMs: 1_000 });
			} catch (disposeError) {
				logger.debug("Failed to dispose DAP adapter", {
					adapter: this.adapter.name,
					error: toErrorMessage(disposeError),
				});
			}
		})();
		return this.#disposePromise;
	}

	#rejectPendingRequests(error: Error): void {
		for (const pending of this.#pendingRequests.values()) {
			pending.reject(error);
		}
		this.#pendingRequests.clear();
	}
}

/** Poll a condition until it returns true, or timeout/process exit. */
async function waitForCondition(
	check: () => boolean,
	timeoutMs: number,
	proc: { exitCode: number | null },
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		if (proc.exitCode !== null) {
			throw new Error("Adapter process exited before socket was ready (Delve must be 1.22.1 or newer)");
		}
		await Bun.sleep(50);
	}
	throw new Error(`Socket not ready after ${timeoutMs}ms`);
}

interface SocketTransport {
	readable: ReadableStream<Uint8Array>;
	writeSink: DapWriteSink;
	socket: { end(): void };
}

/** Adapt a Bun.Socket to DapWriteSink. */
function socketToSink(socket: Bun.Socket<undefined>): DapWriteSink {
	return {
		write(data: string | Uint8Array) {
			return socket.write(data);
		},
		flush() {
			socket.flush();
			return undefined;
		},
	};
}

/** Connect to a unix domain socket and return DAP transport streams. */
async function connectSocket(options: { unix: string }, timeoutMs = 10_000): Promise<SocketTransport> {
	const { promise, resolve, reject } = Promise.withResolvers<SocketTransport>();
	let streamController: ReadableStreamDefaultController<Uint8Array>;

	const readable = new ReadableStream<Uint8Array>({
		start(controller) {
			streamController = controller;
		},
	});

	const timeout = setTimeout(() => reject(new Error(`Socket connect timed out after ${timeoutMs}ms`)), timeoutMs);
	let settled = false;
	const settle = (fn: () => void) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeout);
		fn();
	};
	try {
		const socketPromise = Bun.connect({
			unix: options.unix,
			socket: {
				open(socket) {
					settle(() =>
						resolve({
							readable,
							writeSink: socketToSink(socket),
							socket,
						}),
					);
				},
				data(_socket, data) {
					streamController.enqueue(new Uint8Array(data));
				},
				close() {
					try {
						streamController.close();
					} catch {
						/* already closed */
					}
				},
				error(_socket, err) {
					settle(() => reject(err));
				},
			},
		});
		void socketPromise.catch(err => settle(() => reject(err)));
	} catch (err) {
		settle(() => reject(err));
	}

	return promise;
}

/** Wrap an already-connected Bun.Socket into DAP transport streams. */
function wrapBunSocket(rawSocket: Bun.Socket<undefined>): SocketTransport {
	let streamController: ReadableStreamDefaultController<Uint8Array>;

	const readable = new ReadableStream<Uint8Array>({
		start(controller) {
			streamController = controller;
		},
	});

	// Attach data/close/error handlers to the already-open socket
	rawSocket.reload({
		socket: {
			open() {},
			data(_socket, data) {
				streamController.enqueue(new Uint8Array(data));
			},
			close() {
				try {
					streamController.close();
				} catch {
					/* already closed */
				}
			},
			error(_socket, err) {
				try {
					streamController.error(err);
				} catch {
					/* already closed */
				}
			},
		},
	});

	return {
		readable,
		writeSink: socketToSink(rawSocket),
		socket: rawSocket,
	};
}
