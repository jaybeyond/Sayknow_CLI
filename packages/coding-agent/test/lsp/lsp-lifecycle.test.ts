import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	ensureFileOpen,
	getOrCreateClient,
	getOrCreateReadOnlyClient,
	type ReadOnlyLspStart,
	readOnlyDefinition,
	readOnlyDocumentText,
	readOnlyLocations,
	refreshFile,
	sendNotification,
	sendRequest,
	shutdownAll,
	startMessageReader,
	syncContent,
	waitForProjectLoaded,
} from "../../src/lsp/client";
import type { LspClient, ServerConfig } from "../../src/lsp/types";
import {
	disposeAllOwnedProcesses,
	liveOwnedProcessCount,
	type OwnedProcess,
} from "../../src/runtime/process-lifecycle";

const BUN = process.execPath;
const ORIGINAL_PATH = Bun.env.PATH;
const ORIGINAL_XDG_CONFIG_HOME = Bun.env.XDG_CONFIG_HOME;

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

function serverConfig(command: string, args: string[] = []): ServerConfig {
	return {
		command,
		args,
		fileTypes: ["ts"],
		rootMarkers: [],
	};
}

async function writeFakeLspServer(dir: string): Promise<string> {
	const script = path.join(dir, "fake-lsp.ts");
	await Bun.write(
		script,
		`let buffer = Buffer.alloc(0);\nfunction write(message) {\n  const body = JSON.stringify(message);\n  process.stdout.write(\`Content-Length: \${Buffer.byteLength(body, "utf8")}\\r\\n\\r\\n\${body}\`);\n}\nfunction handle(message) {\n  if (message.method === "initialize") {\n    write({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });\n    return;\n  }\n  if (message.method === "shutdown") {\n    write({ jsonrpc: "2.0", id: message.id, result: null });\n    process.exit(0);\n    return;\n  }\n}\nprocess.stdin.on("data", chunk => {\n  buffer = Buffer.concat([buffer, chunk]);\n  for (;;) {\n    const headerEnd = buffer.indexOf("\\r\\n\\r\\n");\n    if (headerEnd === -1) return;\n    const header = buffer.subarray(0, headerEnd).toString();\n    const match = /Content-Length: (\\d+)/i.exec(header);\n    if (!match) return;\n    const length = Number(match[1]);\n    const start = headerEnd + 4;\n    const end = start + length;\n    if (buffer.length < end) return;\n    const message = JSON.parse(buffer.subarray(start, end).toString());\n    buffer = buffer.subarray(end);\n    handle(message);\n  }\n});\nsetInterval(() => {}, 1000);\n`,
	);
	return script;
}

afterEach(async () => {
	await shutdownAll();
	await disposeAllOwnedProcesses();
	delete Bun.env.SKC_DISABLE_LSPMUX;
	if (ORIGINAL_XDG_CONFIG_HOME === undefined) {
		delete Bun.env.XDG_CONFIG_HOME;
	} else {
		Bun.env.XDG_CONFIG_HOME = ORIGINAL_XDG_CONFIG_HOME;
	}
	if (ORIGINAL_PATH === undefined) {
		delete Bun.env.PATH;
	} else {
		Bun.env.PATH = ORIGINAL_PATH;
	}
});

describe("LSP lifecycle behavior", () => {
	it("does not reuse a writable server or another owner's read-only client", async () => {
		const cwd = await tempDir("skc-lsp-read-only-");
		const firstOwner = new AbortController();
		const secondOwner = new AbortController();
		try {
			const script = await writeFakeLspServer(cwd);
			const config = serverConfig(BUN, [script]);
			const approveStart = vi.fn(async () => true);
			const launch = {
				command: BUN,
				serverPath: BUN,
				policyDigest: "fixture",
				idleTimeoutMs: 30_000,
				admitPath: () => true,
				args: [script],
				env: {},
				ownerSignal: firstOwner.signal,
				approveStart,
			};
			const writable = await getOrCreateClient(config, cwd, 1_000);
			const [first, sameOwner] = await Promise.all([
				getOrCreateClient(config, cwd, 1_000, launch),
				getOrCreateClient(config, cwd, 1_000, launch),
			]);
			const second = await getOrCreateClient(config, cwd, 1_000, { ...launch, ownerSignal: secondOwner.signal });
			expect(approveStart).toHaveBeenCalledTimes(2);
			expect(first.readOnly).toBe(true);
			expect(first).toBe(sameOwner);
			expect(first).not.toBe(writable);
			expect(first).not.toBe(second);
			await expect(sendRequest(first, "textDocument/rename", null)).rejects.toThrow("read-only LSP client");
			const rotated = await getOrCreateClient(config, cwd, 1_000, { ...launch, policyDigest: "updated-fixture" });
			expect(rotated).not.toBe(first);
			expect(first.proc.exitCode).not.toBeNull();
			expect(approveStart).toHaveBeenCalledTimes(3);
			firstOwner.abort();
			await rotated.proc.exited;
			await expect(getOrCreateClient(config, cwd, 1_000, launch)).rejects.toThrow();
			expect(second.proc.exitCode).toBeNull();
		} finally {
			firstOwner.abort();
			secondOwner.abort();
			await shutdownAll();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("requires explicit approval before creating a read-only client and permits a later approved retry", async () => {
		const cwd = await tempDir("skc-lsp-approval-");
		const owner = new AbortController();
		try {
			const script = await writeFakeLspServer(cwd);
			const config = serverConfig(BUN, [script]);
			const approveStart = vi
				.fn(async (_request: ReadOnlyLspStart, _signal: AbortSignal) => false)
				.mockResolvedValueOnce(false)
				.mockResolvedValueOnce(true);
			const launch = {
				command: BUN,
				serverPath: BUN,
				policyDigest: "fixture",
				idleTimeoutMs: 75,
				admitPath: () => true,
				args: [script],
				env: {},
				ownerSignal: owner.signal,
				approveStart,
			};
			const baseline = liveOwnedProcessCount();
			await expect(getOrCreateReadOnlyClient(config, cwd, null)).rejects.toThrow("confinement is unavailable");
			await expect(getOrCreateReadOnlyClient(config, cwd, undefined)).rejects.toThrow("confinement is unavailable");
			await expect(getOrCreateReadOnlyClient(config, cwd, launch)).rejects.toThrow("launch not approved");
			expect(liveOwnedProcessCount()).toBe(baseline);
			const client = await getOrCreateReadOnlyClient(config, cwd, launch, { initTimeoutMs: 1_000 });
			expect(client.readOnly).toBe(true);
			expect(approveStart).toHaveBeenCalledTimes(2);
			const [first, second] = approveStart.mock.calls;
			expect(first[0].approvalId).not.toBe(second[0].approvalId);
			expect(first[0].digest).toBe(second[0].digest);
			expect(second[1].aborted).toBe(false);
			await expect(Promise.race([client.proc.exited, Bun.sleep(1_000).then(() => "still running")])).resolves.toBe(
				0,
			);
		} finally {
			owner.abort();
			await shutdownAll();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it.each(["owner", "turn"])("does not spawn when the %s cancels pending approval", async cancel => {
		const cwd = await tempDir("skc-lsp-approval-abort-");
		const owner = new AbortController();
		const turn = new AbortController();
		const entered = Promise.withResolvers<void>();
		const approval = Promise.withResolvers<boolean>();
		try {
			const baseline = liveOwnedProcessCount();
			const script = await writeFakeLspServer(cwd);
			const startup = getOrCreateClient(
				serverConfig(BUN, [script]),
				cwd,
				1_000,
				{
					command: BUN,
					serverPath: BUN,
					policyDigest: "fixture",
					idleTimeoutMs: 30_000,
					admitPath: () => true,
					args: [script],
					env: {},
					ownerSignal: owner.signal,
					approveStart: async () => {
						entered.resolve();
						return approval.promise;
					},
				},
				turn.signal,
			);
			const failed = captureError(startup);
			await Promise.race([
				entered.promise,
				failed.then(error => {
					throw error;
				}),
			]);
			(cancel === "owner" ? owner : turn).abort();
			expect(await failed).toBeInstanceOf(Error);
			approval.resolve(true);
			await Bun.sleep(0);
			expect(liveOwnedProcessCount()).toBe(baseline);
		} finally {
			owner.abort();
			approval.resolve(false);
			await shutdownAll();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("waits for the child to exit when the last caller aborts initialization", async () => {
		const cwd = await tempDir("skc-lsp-init-abort-");
		const owner = new AbortController();
		const turn = new AbortController();
		try {
			const script = path.join(cwd, "waiting-lsp.ts");
			await Bun.write(script, "process.stdin.resume();\n");
			const baseline = liveOwnedProcessCount();
			const startup = getOrCreateClient(
				serverConfig(BUN, [script]),
				cwd,
				5_000,
				{
					command: BUN,
					serverPath: BUN,
					args: [script],
					env: {},
					ownerSignal: owner.signal,
					policyDigest: "fixture",
					idleTimeoutMs: 30_000,
					admitPath: () => true,
					approveStart: async () => true,
				},
				turn.signal,
			);
			const failure = captureError(startup);
			const deadline = Date.now() + 1_000;
			while (liveOwnedProcessCount() === baseline && Date.now() < deadline) await Bun.sleep(5);
			expect(liveOwnedProcessCount()).toBe(baseline + 1);
			turn.abort(new Error("test turn cancelled"));
			expect(await failure).toBeInstanceOf(Error);
			expect(liveOwnedProcessCount()).toBe(baseline);
		} finally {
			owner.abort();
			await shutdownAll();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("only queries admitted files and bounds all seven read-only responses", async () => {
		const base = await fs.realpath(await tempDir("skc-lsp-definition-"));
		try {
			const cwd = path.join(base, "workspace");
			await fs.mkdir(cwd);
			const input = path.join(cwd, "input.ts");
			const target = path.join(cwd, "target.ts");
			const neighbor = path.join(base, "neighbor.ts");
			const excluded = path.join(cwd, "excluded.ts");
			await Promise.all([input, target, neighbor, excluded].map(file => fs.writeFile(file, "")));
			const position = { line: 0, character: 0 };
			const result = [target, neighbor, excluded].map(file => ({
				uri: pathToFileURL(file).href,
				range: { start: position, end: position },
			}));
			const pendingRequests = new Map<number, { resolve: (value: unknown) => void }>();
			const write = vi.fn((frame: string) => {
				const request = JSON.parse(frame.split("\r\n\r\n")[1]);
				if (request.method === "textDocument/references")
					expect(request.params.context.includeDeclaration).toBe(true);
				const pending = pendingRequests.get(request.id);
				pendingRequests.delete(request.id);
				const range = { start: position, end: position };
				const replies: Record<string, unknown> = {
					"textDocument/hover": { contents: { kind: "plaintext", value: "a".repeat(2048) } },
					"textDocument/documentSymbol": [
						{ name: "local", selectionRange: range, children: [{ name: "nested", selectionRange: range }] },
						{ name: "outside", location: result[1] },
					],
					"textDocument/diagnostic": {
						items: [
							{ message: "local", range, relatedInformation: [{ location: result[1], message: "outside" }] },
						],
						relatedDocuments: { [result[1].uri]: { items: [{ message: "outside", range }] } },
					},
				};
				pending?.resolve(replies[request.method] ?? result);
			});
			const client = {
				cwd,
				readOnly: true,
				admitPath: (file: string) => file !== excluded,
				requestId: 0,
				pendingRequests,
				openFiles: new Map(),
				serverCapabilities: { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } },
				writeQueue: Promise.resolve(),
				proc: { stdin: { write, flush: () => {} } },
			} as unknown as LspClient;
			await expect(readOnlyDefinition(client, "missing.ts", position)).rejects.toThrow(
				"requires an admitted file in the workspace",
			);
			await expect(readOnlyDefinition(client, "excluded.ts", position)).rejects.toThrow("requires an admitted file");
			await expect(sendRequest(client, "textDocument/definition", {})).rejects.toThrow("Raw requests");
			await expect(ensureFileOpen(client, input)).rejects.toThrow("File synchronization");
			await expect(refreshFile(client, input)).rejects.toThrow("File synchronization");
			await expect(syncContent(client, input, "fixture")).rejects.toThrow("File synchronization");
			await expect(sendNotification(client, "textDocument/didSave", {})).rejects.toThrow(
				"Notification is not supported",
			);
			expect(write).not.toHaveBeenCalled();
			expect(await readOnlyDefinition(client, "input.ts", position)).toEqual([{ file: "target.ts", ...position }]);
			for (const action of ["references", "type_definition", "implementation"] as const) {
				expect(await readOnlyLocations(client, action, "input.ts", position)).toEqual([
					{ file: "target.ts", ...position },
				]);
			}
			await expect(readOnlyLocations(client, "rename" as never, "input.ts", position)).rejects.toThrow(
				"Invalid read-only LSP query",
			);
			await expect(readOnlyDocumentText(client, { action: "diagnostics", file: "excluded.ts" })).rejects.toThrow(
				"requires an admitted file",
			);
			expect(await readOnlyDocumentText(client, { action: "hover", file: "input.ts", position })).toEqual([
				{ text: "a".repeat(1024), ...position },
			]);
			expect(await readOnlyDocumentText(client, { action: "symbols", file: "input.ts" })).toEqual([
				{ text: "local", ...position },
				{ text: "nested", ...position },
			]);
			expect(await readOnlyDocumentText(client, { action: "diagnostics", file: "input.ts" })).toEqual([
				{ text: "local", ...position },
			]);
			await fs.writeFile(input, "changed");
			await readOnlyDocumentText(client, { action: "hover", file: "input.ts", position });
			await fs.writeFile(target, "x".repeat(1024 * 1024 + 1));
			await expect(readOnlyDefinition(client, "target.ts", position)).rejects.toThrow("too large");
			client.serverCapabilities = {};
			await expect(readOnlyDocumentText(client, { action: "diagnostics", file: "input.ts" })).rejects.toThrow(
				"diagnostics are unavailable",
			);
			const frames = write.mock.calls.map(([frame]) => JSON.parse(frame.split("\r\n\r\n")[1]));
			expect(frames.map(frame => frame.method)).toEqual([
				"textDocument/didOpen",
				"textDocument/definition",
				"textDocument/references",
				"textDocument/typeDefinition",
				"textDocument/implementation",
				"textDocument/hover",
				"textDocument/documentSymbol",
				"textDocument/diagnostic",
				"textDocument/didChange",
				"textDocument/hover",
			]);
			expect(frames[0].params.textDocument).toMatchObject({ uri: pathToFileURL(input).href, version: 1, text: "" });
			expect(frames[8].params).toEqual({
				textDocument: { uri: pathToFileURL(input).href, version: 2 },
				contentChanges: [{ text: "changed" }],
			});
		} finally {
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("answers an edit request with an explicit read-only refusal", async () => {
		const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "workspace/applyEdit" });
		const write = vi.fn();
		const client = {
			readOnly: true,
			proc: {
				stdin: { write, flush: () => {} },
				stdout: new ReadableStream({
					start(controller) {
						controller.enqueue(Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
						controller.close();
					},
				}),
			},
			pendingRequests: new Map(),
			messageBuffer: new Uint8Array(),
			writeQueue: Promise.resolve(),
			resolveProjectLoaded: () => {},
		} as unknown as LspClient;
		await startMessageReader(client);
		expect(write).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(write.mock.calls[0]?.[0]).split("\r\n\r\n")[1])).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: { applied: false, failureReason: "Read-only LSP client" },
		});
	});
	it("kill-then-immediately-reacquire evicts the dead cached client before async cleanup", async () => {
		const cwd = await tempDir("skc-lsp-reload-");
		try {
			const script = await writeFakeLspServer(cwd);
			const config = serverConfig(BUN, [script]);
			const first = await getOrCreateClient(config, cwd, 1_000);
			const pending = sendRequest(first, "workspace/neverResponds", null, undefined, 60_000);
			const pendingSettled = captureError(pending);
			expect(first.pendingRequests.size).toBe(1);

			first.proc.kill();
			const second = await getOrCreateClient(config, cwd, 1_000);
			const terminalError = await pendingSettled;
			await first.proc.exited.catch(() => undefined);
			const staleError = await captureError(sendRequest(first, "workspace/stale", null, undefined, 50));
			expect(staleError).toBe(terminalError);
			const cachedAfterFirstExit = await getOrCreateClient(config, cwd, 1_000);

			expect(second).not.toBe(first);
			expect(second.proc.exitCode).toBeNull();
			expect(second.proc.killed).toBe(false);
			expect(cachedAfterFirstExit).toBe(second);
			await shutdownAll();
			const secondExitCode = await second.proc.exited;
			expect(secondExitCode).not.toBeNull();
			expect(first.pendingRequests.size).toBe(0);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("terminalizes pending requests when the stdout stream reaches EOF", async () => {
		const pending = Promise.withResolvers<unknown>();
		const owner = {
			dispose: vi.fn(async () => {}),
		} as unknown as OwnedProcess;
		const client = {
			name: "eof-client",
			cwd: "/tmp",
			config: serverConfig(BUN),
			proc: {
				stdout: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.close();
					},
				}),
			},
			owner,
			requestId: 1,
			diagnostics: new Map(),
			diagnosticsVersion: 0,
			openFiles: new Map(),
			pendingRequests: new Map([[1, { resolve: pending.resolve, reject: pending.reject }]]),
			messageBuffer: new Uint8Array(),
			isReading: false,
			lastActivity: 0,
			writeQueue: Promise.resolve(),
			activeProgressTokens: new Set(),
			projectLoaded: Promise.resolve(),
			resolveProjectLoaded: vi.fn(),
		} as unknown as LspClient;

		await startMessageReader(client);
		const pendingError = await captureError(pending.promise);
		expect(pendingError.message).toBe("LSP transport closed");
		expect((pendingError.cause as Error).message).toBe("LSP stdout closed");
		expect(client.pendingRequests.size).toBe(0);
		expect(owner.dispose).toHaveBeenCalledTimes(1);
	});

	it.each([
		"EPIPE",
		"ERR_STREAM_DESTROYED",
	] as const)("terminalizes and evicts a client when its owned stdin sink reports %s", async code => {
		const cwd = await tempDir("skc-lsp-peer-close-");
		try {
			const script = await writeFakeLspServer(cwd);
			const config = serverConfig(BUN, [script]);
			const first = await getOrCreateClient(config, cwd, 1_000);
			const serializationError = Object.assign(new Error("serialization failed"), { code });
			const params = {
				toJSON(): never {
					throw serializationError;
				},
			};
			expect(await captureError(sendNotification(first, "test/serialization", params))).toBe(serializationError);

			const pending = captureError(sendRequest(first, "workspace/neverResponds", null, undefined, 60_000));
			expect(first.pendingRequests.size).toBe(1);
			await Bun.sleep(10);

			const unrelatedSinkError = Object.assign(new Error("unrelated sink failure"), { code: "EIO" });
			Object.defineProperty(first.proc.stdin, "flush", {
				configurable: true,
				value: async () => {
					throw unrelatedSinkError;
				},
			});
			expect(await captureError(sendNotification(first, "test/unrelatedFailure", {}))).toBe(unrelatedSinkError);
			expect(first.pendingRequests.size).toBe(1);

			const peerClosedError = Object.assign(new Error("peer closed"), { code });
			Object.defineProperty(first.proc.stdin, "flush", {
				configurable: true,
				value: async () => {
					throw peerClosedError;
				},
			});
			const notificationError = await captureError(sendNotification(first, "test/afterClose", {}));
			const pendingError = await pending;
			expect(notificationError.message).toBe("LSP transport closed");
			expect(notificationError.cause).toBe(peerClosedError);
			expect(pendingError).toBe(notificationError);
			expect(first.pendingRequests.size).toBe(0);

			const staleRequestError = await captureError(sendRequest(first, "test/stale", null));
			expect(staleRequestError).toBe(notificationError);

			const second = await getOrCreateClient(config, cwd, 1_000);
			expect(second).not.toBe(first);
			expect(second.proc.exitCode).toBeNull();
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("waitForProjectLoaded removes its abort listener after project loading settles", async () => {
		const controller = new AbortController();
		let activeAbortListeners = 0;
		const originalAdd = controller.signal.addEventListener.bind(controller.signal);
		const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
		controller.signal.addEventListener = ((type, listener, options) => {
			if (type === "abort") activeAbortListeners += 1;
			return originalAdd(type, listener, options);
		}) as typeof controller.signal.addEventListener;
		controller.signal.removeEventListener = ((type, listener, options) => {
			if (type === "abort") activeAbortListeners -= 1;
			return originalRemove(type, listener, options);
		}) as typeof controller.signal.removeEventListener;

		const client = {
			projectLoaded: Promise.resolve(),
		} as Parameters<typeof waitForProjectLoaded>[0];

		await waitForProjectLoaded(client, controller.signal);
		expect(activeAbortListeners).toBe(0);
	});

	it("lspmux status probe clears its timeout and reaps the probe process when status hangs", async () => {
		const cwd = await tempDir("skc-lspmux-timeout-");
		const binDir = path.join(cwd, "bin");
		const configHome = path.join(cwd, "config");
		try {
			await fs.mkdir(binDir, { recursive: true });
			await fs.mkdir(path.join(configHome, "lspmux"), { recursive: true });
			await Bun.write(path.join(configHome, "lspmux", "config.toml"), "instance_timeout = 60\n");
			const lspmux = path.join(binDir, "lspmux");
			await Bun.write(lspmux, `#!/usr/bin/env ${BUN}\nsetInterval(() => {}, 1000);\n`);
			await fs.chmod(lspmux, 0o755);
			const runner = path.join(cwd, "probe.ts");
			await Bun.write(
				runner,
				`import { detectLspmux } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/lsp/lspmux.ts"))};\nimport { liveOwnedProcessCount, disposeAllOwnedProcesses } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/runtime/process-lifecycle.ts"))};\nconst before = liveOwnedProcessCount();\nconst state = await detectLspmux();\nconst after = liveOwnedProcessCount();\nawait disposeAllOwnedProcesses();\nconsole.log(JSON.stringify({ state, before, after }));\n`,
			);
			// Hermetic probe: bun test shares one process across test files, so
			// ambient state left by another file must not reach this probe.
			// (1) A disable flag in Bun.env (SKC_DISABLE_LSPMUX / SKC_DISABLE_LSPMUX)
			//     would short-circuit detectLspmux() to available:false.
			// (2) A drifted process.cwd() (an earlier test that chdir'd into a temp
			//     dir without restoring) would make the trust root a temp ancestor of
			//     binDir, so the external lspmux is misjudged project-controlled and
			//     available flips false. Pin cwd to this in-repo test dir so the trust
			//     root resolves to the repo and binDir (under os.tmpdir()) stays external.
			const probeEnv: Record<string, string | undefined> = {
				...Bun.env,
				PATH: ORIGINAL_PATH ? `${binDir}${path.delimiter}${ORIGINAL_PATH}` : binDir,
				XDG_CONFIG_HOME: configHome,
			};
			delete probeEnv.SKC_DISABLE_LSPMUX;
			delete probeEnv.SKC_DISABLE_LSPMUX;
			const proc = Bun.spawn([BUN, runner], {
				cwd: import.meta.dir,
				env: probeEnv,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(stderr).toBe("");
			expect(exitCode).toBe(0);
			const result = JSON.parse(stdout) as {
				state: { available: boolean; running: boolean };
				before: number;
				after: number;
			};
			expect(result.state.available).toBe(true);
			expect(result.state.running).toBe(false);
			expect(result.after).toBe(result.before);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	}, 3_000);
});
