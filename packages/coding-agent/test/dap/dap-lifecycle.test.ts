import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DapClient } from "../../src/dap/client";
import { DapSessionManager } from "../../src/dap/session";
import type { DapCapabilities, DapClientState, DapEventMessage, DapResolvedAdapter } from "../../src/dap/types";
import {
	disposeAllOwnedProcesses,
	liveOwnedProcessCount,
	type OwnedProcess,
	spawnOwnedProcess,
} from "../../src/runtime/process-lifecycle";

const BUN = process.execPath;

const SOCKET_ADAPTER: DapResolvedAdapter = {
	name: "fake-socket",
	command: BUN,
	args: [],
	resolvedCommand: BUN,
	languages: [],
	fileTypes: [],
	rootMarkers: [],
	launchDefaults: {},
	attachDefaults: {},
	connectMode: "socket",
};

const STDIO_ADAPTER: DapResolvedAdapter = {
	...SOCKET_ADAPTER,
	name: "fake-stdio",
	connectMode: "stdio",
};

type DapEventHandler = (body: unknown, event: DapEventMessage) => void | Promise<void>;
type DapReverseRequestHandler = (args: unknown) => unknown | Promise<unknown>;

class RunInTerminalFakeClient {
	readonly adapter = STDIO_ADAPTER;
	readonly cwd: string;
	readonly proc: DapClientState["proc"];
	readonly #handlers = new Map<string, Set<DapEventHandler>>();
	#reverseHandlers = new Map<string, DapReverseRequestHandler>();
	#alive = true;
	readonly #exited = Promise.withResolvers<number>();
	readonly #terminalCwd?: string;
	readonly #terminalArgs?: string[];

	constructor(cwd: string, terminal?: { cwd?: string; args?: string[] }) {
		this.cwd = cwd;
		this.#terminalCwd = terminal?.cwd;
		this.#terminalArgs = terminal?.args;
		this.proc = {
			exited: this.#exited.promise,
			exitCode: null,
			stdin: { write: () => 0, flush: () => undefined },
			stdout: new ReadableStream<Uint8Array>(),
			stderr: new ReadableStream<Uint8Array>(),
			peekStderr: () => "",
			kill: () => {
				this.#alive = false;
				this.#exited.resolve(0);
				return true;
			},
		} as unknown as DapClientState["proc"];
	}

	async initialize(): Promise<DapCapabilities> {
		queueMicrotask(() => this.#emit("initialized", {}));
		return { supportsConfigurationDoneRequest: true };
	}

	async sendRequest(command: string): Promise<unknown> {
		if (command === "launch") {
			const handler = this.#reverseHandlers.get("runInTerminal");
			if (!handler) throw new Error("runInTerminal handler was not registered");
			return handler({
				args: this.#terminalArgs ?? [BUN, "-e", "setInterval(() => {}, 1000)"],
				cwd: this.#terminalCwd ?? this.cwd,
			});
		}
		if (command === "configurationDone") return {};
		if (command === "disconnect") {
			this.#alive = false;
			this.#exited.resolve(0);
			return {};
		}
		return {};
	}

	waitForEvent(event: string): Promise<unknown> {
		if (event === "stopped" || event === "terminated" || event === "exited") {
			return Promise.reject(new Error(`DAP event ${event} timed out after 1ms`));
		}
		const { promise, resolve } = Promise.withResolvers<unknown>();
		const unsubscribe = this.onEvent(event, body => {
			unsubscribe();
			resolve(body);
		});
		return promise;
	}

	onEvent(event: string, handler: DapEventHandler): () => void {
		const handlers = this.#handlers.get(event) ?? new Set<DapEventHandler>();
		handlers.add(handler);
		this.#handlers.set(event, handlers);
		return () => handlers.delete(handler);
	}

	onReverseRequest(command: string, handler: DapReverseRequestHandler): () => void {
		this.#reverseHandlers.set(command, handler);
		return () => this.#reverseHandlers.delete(command);
	}

	isAlive(): boolean {
		return this.#alive;
	}

	async dispose(): Promise<void> {
		this.#alive = false;
		this.#exited.resolve(0);
	}

	#emit(event: string, body: unknown): void {
		const message: DapEventMessage = { seq: 1, type: "event", event, body };
		for (const handler of this.#handlers.get(event) ?? []) {
			void handler(body, message);
		}
	}
}

async function tempDir(prefix: string): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof Error) return error;
		throw error;
	}
	throw new Error("Expected promise to reject");
}

function frame(message: unknown): string {
	const body = JSON.stringify(message);
	return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

/** A real DapClient whose adapter side is driven by the test. */
function fakePeer() {
	const written: string[] = [];
	const sink = {
		write: (data: string) => written.push(data),
		flush: () => undefined,
	};
	const child = { stdin: sink, stdout: new ReadableStream<Uint8Array>(), exitCode: null };
	const owner = { child, dispose: async () => {}, awaitExit: async () => ({ exited: true, code: 0 }) };
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const readable = new ReadableStream<Uint8Array>({
		start(value) {
			controller = value;
		},
	});
	const client = new DapClient(STDIO_ADAPTER, "/tmp", owner as unknown as OwnedProcess, { readable, writeSink: sink });
	void client.startMessageReader();
	const send = (raw: string) => controller?.enqueue(new TextEncoder().encode(raw));
	return {
		client,
		send,
		sendMessage: (message: unknown) => send(frame(message)),
		responses: () =>
			written
				.map(data => JSON.parse(data.slice(data.indexOf("\r\n\r\n") + 4)) as { type: string })
				.filter(message => message.type === "response"),
	};
}

afterEach(async () => {
	await disposeAllOwnedProcesses();
});

describe("DAP lifecycle behavior", () => {
	it("socket-mode startup timeout disposes the adapter process", async () => {
		const cwd = await tempDir("skc-dap-socket-timeout-");
		try {
			const script = path.join(cwd, "adapter.ts");
			await Bun.write(script, "setInterval(() => {}, 1000);\n");
			const before = liveOwnedProcessCount();

			await expect(
				DapClient.spawn({
					adapter: { ...SOCKET_ADAPTER, args: [script] },
					cwd,
				}),
			).rejects.toThrow(/did not connect within 10s|timed out|Connection refused|ENOENT|Socket not ready/);

			expect(liveOwnedProcessCount()).toBe(before);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	}, 15_000);

	it("readable EOF rejects pending and future requests and exposes awaitable disposal", async () => {
		const sink = {
			write: vi.fn(() => 1),
			flush: vi.fn(() => undefined),
		};
		const child = {
			stdin: sink,
			stdout: new ReadableStream<Uint8Array>(),
			stderr: new ReadableStream<Uint8Array>(),
			exited: Promise.resolve(0),
			exitCode: null,
			killed: false,
			kill: () => true,
		};
		const disposeGate = Promise.withResolvers<void>();
		const awaitExit = vi.fn(async () => ({ exited: true, code: 0 }));
		const owner = {
			child,
			dispose: vi.fn(() => disposeGate.promise),
			awaitExit,
		} as unknown as OwnedProcess;
		let readableController: ReadableStreamDefaultController<Uint8Array> | undefined;
		const readable = new ReadableStream<Uint8Array>({
			start(controller) {
				readableController = controller;
			},
		});
		const client = new DapClient(STDIO_ADAPTER, "/tmp", owner, { readable, writeSink: sink });

		const readerLoop = client.startMessageReader();
		const pending = captureError(client.sendRequest("pending", {}, undefined, 5_000));
		await Bun.sleep(0);
		readableController?.close();
		await readerLoop;

		const terminalError = await pending;
		expect(terminalError.message).toBe("DAP adapter fake-stdio transport closed");
		expect((terminalError.cause as Error).message).toBe("DAP readable closed");
		const staleError = await captureError(client.sendRequest("stale", {}, undefined, 50));
		expect(staleError).toBe(terminalError);
		expect(sink.write).toHaveBeenCalledTimes(1);

		let disposalSettled = false;
		const disposal = client.dispose().then(() => {
			disposalSettled = true;
		});
		await Bun.sleep(0);
		expect(disposalSettled).toBe(false);
		disposeGate.resolve();
		await disposal;
		expect(owner.dispose).toHaveBeenCalledTimes(1);
		expect(awaitExit).toHaveBeenCalledTimes(1);
	});

	it("does not leak an unhandled rejection when the readable closes while a request write is pending", async () => {
		const writeGate = Promise.withResolvers<number>();
		const sink = {
			write: vi.fn(() => writeGate.promise),
			flush: vi.fn(() => undefined),
		};
		const owner = {
			child: {
				stdin: sink,
				stdout: new ReadableStream<Uint8Array>(),
				stderr: new ReadableStream<Uint8Array>(),
				exited: Promise.resolve(0),
				exitCode: null,
				killed: false,
				kill: () => true,
			},
			dispose: vi.fn(async () => {}),
			awaitExit: vi.fn(async () => ({ exited: true, code: 0 })),
		} as unknown as OwnedProcess;
		let readableController: ReadableStreamDefaultController<Uint8Array> | undefined;
		const readable = new ReadableStream<Uint8Array>({
			start(controller) {
				readableController = controller;
			},
		});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const client = new DapClient(STDIO_ADAPTER, "/tmp", owner, { readable, writeSink: sink });
			const readerLoop = client.startMessageReader();
			// The adapter exits right after spawn: its stdout closes while the initialize write is still in flight.
			const pending = captureError(client.sendRequest("initialize", {}, undefined, 5_000));
			await Bun.sleep(0);
			expect(sink.write).toHaveBeenCalledTimes(1);
			readableController?.close();
			await readerLoop;
			writeGate.reject(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

			const error = await pending;
			expect(error.message).toBe("DAP adapter fake-stdio transport closed");
			await Bun.sleep(10);
			expect(unhandled).toEqual([]);
			await client.dispose();
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it.skipIf(process.platform === "win32")(
		"socket-mode startup failure removes the temporary socket directory",
		async () => {
			const cwd = await tempDir("skc-dap-unix-socket-timeout-");
			try {
				const script = path.join(cwd, "adapter.ts");
				const socketPathMarker = path.join(cwd, "socket-path");

				await Bun.write(
					script,
					`const listen = process.argv.find(arg => arg.startsWith("--listen=unix:"));\nif (!listen) throw new Error("missing listen arg");\nconst socketPath = listen.slice("--listen=unix:".length);\nawait Bun.write(${JSON.stringify(socketPathMarker)}, socketPath);\nawait Bun.write(socketPath, "not a socket");\nsetInterval(() => {}, 1000);\n`,
				);

				await expect(
					DapClient.spawn({
						adapter: { ...SOCKET_ADAPTER, args: [script] },
						cwd,
					}),
				).rejects.toThrow();

				const socketPath = await Bun.file(socketPathMarker).text();
				await expect(fs.stat(path.dirname(socketPath))).rejects.toThrow(/ENOENT/);
			} finally {
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
		15_000,
	);

	it.skipIf(process.platform === "win32")(
		"socket-mode adapters are reached through a socket only this user can open",
		async () => {
			const cwd = await tempDir("skc-dap-unix-socket-private-");
			try {
				const script = path.join(cwd, "adapter.ts");
				const report = path.join(cwd, "report.json");
				await Bun.write(
					script,
					`import * as fs from "node:fs";
import * as path from "node:path";
const listen = process.argv.find(arg => arg.startsWith("--listen=unix:"));
if (!listen) throw new Error("missing listen arg");
const socketPath = listen.slice("--listen=unix:".length);
const dir = fs.statSync(path.dirname(socketPath));
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ dir: path.dirname(socketPath), mode: dir.mode & 0o777, uid: dir.uid }));
Bun.listen({
	unix: socketPath,
	socket: {
		data(socket) {
			const body = JSON.stringify({ seq: 1, type: "response", request_seq: 1, success: true, command: "initialize", body: { supportsConfigurationDoneRequest: true } });
			socket.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
		},
	},
});
`,
				);

				const client = await DapClient.spawn({ adapter: { ...SOCKET_ADAPTER, args: [script] }, cwd });
				try {
					expect(await client.initialize({ adapterID: "fake" }, undefined, 5_000)).toEqual({
						supportsConfigurationDoneRequest: true,
					});
					const { dir, mode, uid } = await Bun.file(report).json();
					expect(mode).toBe(0o700);
					expect(uid).toBe(process.getuid?.());
					await expect(fs.stat(dir)).rejects.toThrow(/ENOENT/);
				} finally {
					await client.dispose();
				}
			} finally {
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
		15_000,
	);

	it("reads Content-Length only from the start of a header line", async () => {
		const peer = fakePeer();
		const pending = peer.client.initialize({ adapterID: "fake" }, undefined, 5_000);
		const body = JSON.stringify({
			seq: 1,
			type: "response",
			request_seq: 1,
			success: true,
			command: "initialize",
			body: { supportsConfigurationDoneRequest: true },
		});
		peer.send(`X-Note: Content-Length: 2\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
		expect(await pending).toEqual({ supportsConfigurationDoneRequest: true });
	});

	it("refuses adapter requests until initialize has completed", async () => {
		const peer = fakePeer();
		const ran: unknown[] = [];
		peer.client.onReverseRequest("runInTerminal", args => {
			ran.push(args);
			return { processId: 1 };
		});
		const pending = peer.client.initialize({ adapterID: "fake" }, undefined, 5_000);
		peer.sendMessage({ seq: 1, type: "request", command: "runInTerminal", arguments: { args: ["early"] } });
		await Bun.sleep(0);
		expect(ran).toEqual([]);
		expect(peer.responses()).toMatchObject([{ request_seq: 1, success: false }]);

		// A real adapter's request can share a chunk with its initialize response.
		peer.send(
			frame({ seq: 2, type: "response", request_seq: 1, success: true, command: "initialize", body: {} }) +
				frame({ seq: 3, type: "request", command: "runInTerminal", arguments: { args: ["ok"] } }),
		);
		await pending;
		await Bun.sleep(0);
		expect(ran).toEqual([{ args: ["ok"] }]);
		expect(peer.responses()).toMatchObject([
			{ request_seq: 1, success: false },
			{ request_seq: 3, success: true, body: { processId: 1 } },
		]);
	});

	it.skipIf(process.platform === "win32")(
		"dispose reaps adapter child process groups through owned lifecycle",
		async () => {
			const cwd = await tempDir("skc-dap-dispose-owner-");
			try {
				const marker = path.join(cwd, "child-ready");
				const script = path.join(cwd, "adapter.ts");
				await Bun.write(
					script,
					`const child = Bun.spawn([process.execPath, "-e", "await Bun.write(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", ${JSON.stringify(marker)}], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });\nsetInterval(() => {}, 1000);\n`,
				);
				const client = await DapClient.spawn({ adapter: { ...STDIO_ADAPTER, args: [script] }, cwd });
				await Bun.sleep(1_000);
				expect(await Bun.file(marker).exists()).toBe(true);

				await client.dispose();
				expect(client.proc.killed).toBe(true);
				expect(liveOwnedProcessCount()).toBe(0);
			} finally {
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"tracks runInTerminal debuggees as owned processes and reaps only the session child on dispose",
		async () => {
			const cwd = await tempDir("skc-dap-runterminal-");
			const unrelated = spawnOwnedProcess([BUN, "-e", "setInterval(() => {}, 1000)"], {
				name: "dap-test:unrelated",
			});
			try {
				const manager = new DapSessionManager();
				const fake = new RunInTerminalFakeClient(cwd);
				const originalSpawn = DapClient.spawn;
				DapClient.spawn = async () => fake as unknown as DapClient;
				try {
					const before = liveOwnedProcessCount();
					const summary = await manager.launch({ adapter: STDIO_ADAPTER, program: "fake", cwd }, undefined, 25);
					expect(liveOwnedProcessCount()).toBeGreaterThan(before);

					await manager.terminate(undefined, 25);
					expect(manager.listSessions().some(session => session.id === summary.id)).toBe(false);
					expect(unrelated.child.exitCode).toBeNull();
					expect(liveOwnedProcessCount()).toBe(1);
				} finally {
					DapClient.spawn = originalSpawn;
				}
			} finally {
				await unrelated.dispose();
				await unrelated.awaitExit({ timeoutMs: 1_000 });
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")("rejects runInTerminal when cwd leaves the workspace", async () => {
		const cwd = await tempDir("skc-dap-runterminal-bound-");
		const outside = await tempDir("skc-dap-runterminal-outside-");
		const marker = path.join(outside, "ran");
		try {
			const manager = new DapSessionManager();
			const fake = new RunInTerminalFakeClient(cwd, {
				cwd: outside,
				args: [BUN, "-e", `await Bun.write(${JSON.stringify(marker)}, "ran")`],
			});
			const originalSpawn = DapClient.spawn;
			DapClient.spawn = async () => fake as unknown as DapClient;
			try {
				const before = liveOwnedProcessCount();
				await expect(
					manager.launch({ adapter: STDIO_ADAPTER, program: "fake", cwd }, undefined, 25),
				).rejects.toThrow(/escapes the workspace/);
				expect(liveOwnedProcessCount()).toBe(before);
				expect(await Bun.file(marker).exists()).toBe(false);
			} finally {
				DapClient.spawn = originalSpawn;
			}
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"rejects runInTerminal when the execution cwd is outside the session workspace",
		async () => {
			const workspace = await tempDir("skc-dap-runterminal-ws-");
			const outside = await tempDir("skc-dap-runterminal-exec-");
			const marker = path.join(outside, "ran");
			try {
				const manager = new DapSessionManager();
				const fake = new RunInTerminalFakeClient(workspace, {
					cwd: outside,
					args: [BUN, "-e", `await Bun.write(${JSON.stringify(marker)}, "ran")`],
				});
				const originalSpawn = DapClient.spawn;
				DapClient.spawn = async () => fake as unknown as DapClient;
				try {
					const before = liveOwnedProcessCount();
					await expect(
						manager.launch({ adapter: STDIO_ADAPTER, program: "fake", cwd: outside, workspace }, undefined, 25),
					).rejects.toThrow(/escapes the workspace/);
					expect(liveOwnedProcessCount()).toBe(before);
					expect(await Bun.file(marker).exists()).toBe(false);
				} finally {
					DapClient.spawn = originalSpawn;
				}
			} finally {
				await fs.rm(workspace, { recursive: true, force: true });
				await fs.rm(outside, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"still allows runInTerminal when the execution cwd stays inside the session workspace",
		async () => {
			const workspace = await tempDir("skc-dap-runterminal-ws-ok-");
			const nested = path.join(workspace, "nested");
			await fs.mkdir(nested);
			try {
				const manager = new DapSessionManager();
				const fake = new RunInTerminalFakeClient(workspace, { cwd: nested });
				const originalSpawn = DapClient.spawn;
				DapClient.spawn = async () => fake as unknown as DapClient;
				try {
					const before = liveOwnedProcessCount();
					const summary = await manager.launch(
						{ adapter: STDIO_ADAPTER, program: "fake", cwd: nested, workspace },
						undefined,
						25,
					);
					expect(liveOwnedProcessCount()).toBeGreaterThan(before);
					await manager.terminate(undefined, 25);
					expect(manager.listSessions().some(session => session.id === summary.id)).toBe(false);
				} finally {
					DapClient.spawn = originalSpawn;
				}
			} finally {
				await fs.rm(workspace, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"still allows runInTerminal when cwd stays inside the workspace",
		async () => {
			const cwd = await tempDir("skc-dap-runterminal-inside-");
			const nested = path.join(cwd, "nested");
			await fs.mkdir(nested);
			try {
				const manager = new DapSessionManager();
				const fake = new RunInTerminalFakeClient(cwd, { cwd: nested });
				const originalSpawn = DapClient.spawn;
				DapClient.spawn = async () => fake as unknown as DapClient;
				try {
					const before = liveOwnedProcessCount();
					const summary = await manager.launch({ adapter: STDIO_ADAPTER, program: "fake", cwd }, undefined, 25);
					expect(liveOwnedProcessCount()).toBeGreaterThan(before);
					await manager.terminate(undefined, 25);
					expect(manager.listSessions().some(session => session.id === summary.id)).toBe(false);
				} finally {
					DapClient.spawn = originalSpawn;
				}
			} finally {
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
	);
});
