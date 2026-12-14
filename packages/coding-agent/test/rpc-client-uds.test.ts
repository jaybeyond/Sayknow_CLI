import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { type AgentEvent, ThinkingLevel } from "@sayknow-cli/agent-core";
import {
	defineRpcClientTool,
	RpcClient,
	type RpcSessionEventListener,
} from "@sayknow-cli/coding-agent/modes/rpc/rpc-client";
import { AGENT_WIRE_EVENT_TYPES } from "../src/modes/shared/agent-wire/event-contract";
import { AgentWireFrameSequencer, toAgentWireEventFrame } from "../src/modes/shared/agent-wire/event-envelope";
import type { AgentSessionEvent } from "../src/session/agent-session";
import { EVENT_FIXTURES } from "./agent-wire/fixtures";
import { createHarnessCliEnv, type HarnessCliEnv } from "./harness-control-plane/cli-workspace-env";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const cliEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
const fixtureModelsYaml = `providers:
  rpc-test:
    auth: none
    api: openai-responses
    baseUrl: http://127.0.0.1:9/v1
    models:
      - id: rpc-test-model
        contextWindow: 100000
        maxTokens: 4096
        cost:
          input: 0
          output: 0
          cacheRead: 0
          cacheWrite: 0
`;

const defaultSelectionModelsYaml = `providers:
  rpc-test:
    auth: none
    api: openai-responses
    baseUrl: http://127.0.0.1:9/v1
    models:
      - id: rpc-test-a
        contextWindow: 100000
        maxTokens: 4096
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      - id: rpc-test-b
        contextWindow: 100000
        maxTokens: 4096
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      - id: rpc-test-c
        contextWindow: 100000
        maxTokens: 4096
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
`;

let workspace: string;
let agentDir: string;
let cliEnv: HarnessCliEnv;

beforeEach(async () => {
	workspace = await mkdtemp(path.join(tmpdir(), "rpc-client-uds-"));
	agentDir = path.join(workspace, ".skc", "agent");
	cliEnv = createHarnessCliEnv(repoRoot);
	await mkdir(agentDir, { recursive: true });
	await writeFile(path.join(agentDir, "models.yml"), fixtureModelsYaml);
	cliEnv.env.SKC_CODING_AGENT_DIR = agentDir;
	cliEnv.env.SKC_CODING_AGENT_DIR = agentDir;
});

afterEach(async () => {
	try {
		cliEnv.cleanup();
	} catch {}
	await rm(workspace, { recursive: true, force: true });
});

/** `--mode rpc` is retired (docs/sdk.md); args.ts rejects it before any server binds or reads stdin. */
const REMOVAL_MESSAGE = "--mode rpc was removed; external control now uses the Sayknow-CLI SDK (docs/sdk.md)";

async function collect(proc: Bun.Subprocess<"ignore", "pipe", "pipe">) {
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

function expectUsageRefusal(result: { exitCode: number; stdout: string; stderr: string }): void {
	expect(result.exitCode, result.stderr).toBe(2);
	expect(result.stdout).toContain("USAGE");
	expect(result.stderr).toContain(REMOVAL_MESSAGE);
}

async function exists(filePath: string): Promise<boolean> {
	try {
		await stat(filePath);
		return true;
	} catch {
		return false;
	}
}

function spawnRpc(socketPath: string) {
	return Bun.spawn(
		[
			"bun",
			cliEntry,
			"--mode",
			"rpc",
			"--provider",
			"rpc-test",
			"--model",
			"rpc-test-model",
			"--session-dir",
			path.join(workspace, "sessions"),
			"--listen",
			socketPath,
		],
		{
			cwd: workspace,
			env: { ...cliEnv.env, SKC_HARNESS_STATE_ROOT: workspace, NO_COLOR: "1", SKC_TERMINAL_NOTIFICATIONS: "off" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
}

describe("RpcClient UDS transport", () => {
	test("cannot set a durable default through the removed UDS server: the launch fails closed and config.yml is untouched", async () => {
		await writeFile(path.join(agentDir, "models.yml"), defaultSelectionModelsYaml);
		const configFile = path.join(agentDir, "config.yml");
		await writeFile(configFile, "modelRoles:\n  default: rpc-test/rpc-test-a:off\n");
		const configBaseline = await Bun.file(configFile).text();
		const socketPath = path.join(workspace, "rpc-client-default-selection.sock");
		const sessionDir = path.join(workspace, "default-selection-sessions");
		const proc = Bun.spawn(
			[
				"bun",
				cliEntry,
				"--mode",
				"rpc",
				"--provider",
				"rpc-test",
				"--model",
				"rpc-test-a",
				"--session-dir",
				sessionDir,
				"--listen",
				socketPath,
			],
			{
				cwd: workspace,
				env: { ...cliEnv.env, SKC_HARNESS_STATE_ROOT: workspace, NO_COLOR: "1", SKC_TERMINAL_NOTIFICATIONS: "off" },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const client = new RpcClient({ transport: "uds", socketPath });
		try {
			expectUsageRefusal(await collect(proc));
			await expect(client.start()).rejects.toThrow();
			await expect(client.setDefaultModelSelection("rpc-test", "rpc-test-b", ThinkingLevel.Off)).rejects.toThrow(
				"Client not started",
			);
			// The durable selector is byte-for-byte untouched and no session state appeared.
			expect(await Bun.file(configFile).text()).toBe(configBaseline);
			expect(await exists(sessionDir)).toBe(false);
			expect(await Bun.file(socketPath).exists()).toBe(false);
		} finally {
			client.stop();
			proc.kill();
		}
	}, 45_000);

	test("surfaces the removal to UDS clients: no server comes up, start() rejects instead of hanging, and stop() stays safe", async () => {
		const socketPath = path.join(workspace, "rpc.sock");
		const proc = spawnRpc(socketPath);
		try {
			expectUsageRefusal(await collect(proc));
			await expect(stat(socketPath)).rejects.toThrow();

			let toolCalls = 0;
			const hostEchoTool = defineRpcClientTool({
				name: "host_echo",
				label: "Host Echo",
				description: "Echoes a message from the host",
				parameters: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
				async execute(args) {
					toolCalls++;
					return `echo:${String(args.message)}`;
				},
			});
			const client = new RpcClient({
				transport: "uds",
				socketPath,
				customTools: [hostEchoTool],
			});
			const extensionRequests: unknown[] = [];
			const gates: unknown[] = [];
			client.onExtensionUiRequest(req => extensionRequests.push(req));
			client.onWorkflowGate(gate => gates.push(gate));

			// The unbound path fails the connect itself (ENOENT), well inside the 30s ready timeout.
			const started = Date.now();
			await expect(client.start()).rejects.toThrow();
			expect(Date.now() - started).toBeLessThan(20_000);

			// Every request stays fail-closed; no host tool, UI request, or gate is ever dispatched.
			await expect(client.getPendingWorkflowGates()).rejects.toThrow("Client not started");
			await expect(client.getState()).rejects.toThrow("Client not started");
			await expect(client.bash("printf never-runs")).rejects.toThrow("Client not started");
			expect(extensionRequests).toHaveLength(0);
			expect(gates).toHaveLength(0);
			expect(toolCalls).toBe(0);
			expect(() => client.stop()).not.toThrow();

			const reconnect = new RpcClient({ transport: "uds", socketPath });
			await expect(reconnect.start()).rejects.toThrow();
			reconnect.stop();
		} finally {
			proc.kill();
		}
	}, 60_000);

	test("dispatches real server UI, workflow gate, and host-tool frames over UDS", async () => {
		const socketPath = path.join(workspace, "frame-dispatch.sock");
		let serverSocket: net.Socket | undefined;
		let buffered = "";
		const hostToolResult = Promise.withResolvers<unknown>();
		const server = await new Promise<net.Server>((resolve, reject) => {
			const srv = net.createServer(socket => {
				serverSocket = socket;
				socket.unref();
				socket.write(`${JSON.stringify({ type: "ready" })}\n`);
				setTimeout(() => {
					socket.write(
						`${JSON.stringify({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Confirm", message: "ok?" })}\n`,
					);
					socket.write(
						`${JSON.stringify({ type: "workflow_gate", gate_id: "wg_uds_blueprint_000001", stage: "blueprint", kind: "approval", schema: { type: "object" }, schema_hash: "hash", context: { title: "Approve?" }, created_at: "2026-06-16T00:00:00.000Z", required: true })}\n`,
					);
					socket.write(
						`${JSON.stringify({ type: "host_tool_call", id: "host-call-1", toolCallId: "tc-1", toolName: "host_echo", arguments: { message: "uds" } })}\n`,
					);
				}, 0);
				socket.on("data", data => {
					buffered += typeof data === "string" ? data : new TextDecoder().decode(data);
					let nl = buffered.indexOf("\n");
					while (nl >= 0) {
						const line = buffered.slice(0, nl).trim();
						buffered = buffered.slice(nl + 1);
						if (line) {
							const frame = JSON.parse(line) as { type?: string; id?: string; result?: unknown };
							if (frame.type === "host_tool_result" && frame.id === "host-call-1")
								hostToolResult.resolve(frame.result);
							if (frame.type === "set_host_tools") {
								socket.write(
									`${JSON.stringify({ id: frame.id, type: "response", command: "set_host_tools", success: true, data: { toolNames: ["host_echo"] } })}\n`,
								);
							}
						}
						nl = buffered.indexOf("\n");
					}
				});
			});
			srv.once("error", reject);
			srv.unref();
			srv.listen(socketPath, () => resolve(srv));
		});
		try {
			let toolCalls = 0;
			const client = new RpcClient({
				transport: "uds",
				socketPath,
				customTools: [
					defineRpcClientTool({
						name: "host_echo",
						label: "Host Echo",
						description: "Echoes a message from the host",
						parameters: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
						async execute(args) {
							toolCalls++;
							return `echo:${String(args.message)}`;
						},
					}),
				],
			});
			const ui = Promise.withResolvers<unknown>();
			const gate = Promise.withResolvers<unknown>();
			client.onExtensionUiRequest(req => ui.resolve(req));
			client.onWorkflowGate(frame => gate.resolve(frame));
			await client.start();
			expect(
				await Promise.race([ui.promise, Bun.sleep(3000).then(() => ({ timeout: "ui", buffered }))]),
			).toMatchObject({
				id: "ui-1",
				method: "confirm",
			});
			expect(
				await Promise.race([gate.promise, Bun.sleep(3000).then(() => ({ timeout: "gate", buffered }))]),
			).toMatchObject({
				gate_id: "wg_uds_blueprint_000001",
			});
			expect(
				await Promise.race([hostToolResult.promise, Bun.sleep(3000).then(() => ({ timeout: "tool", buffered }))]),
			).toMatchObject({
				content: [{ type: "text", text: "echo:uds" }],
			});
			client.stop();
			expect(toolCalls).toBe(1);
		} finally {
			serverSocket?.end();
			server.close();
		}
	}, 30_000);

	test("dispatches every registered agent-wire event type through onSessionEvent", async () => {
		const socketPath = path.join(workspace, "full-event-stream.sock");
		const sequencer = new AgentWireFrameSequencer("rpc-client-full-events");
		const requiredRendererEvents = [
			"notice",
			"subagent_steer_message",
			"todo_reminder",
			"auto_retry_start",
			"auto_retry_end",
			"thinking_level_changed",
			"mission_updated",
		] as const;
		let serverSocket: net.Socket | undefined;
		const server = await new Promise<net.Server>((resolve, reject) => {
			const srv = net.createServer(socket => {
				serverSocket = socket;
				socket.unref();
				socket.write(`${JSON.stringify({ type: "ready" })}\n`);
				for (const type of AGENT_WIRE_EVENT_TYPES) {
					socket.write(`${JSON.stringify(toAgentWireEventFrame(EVENT_FIXTURES[type], sequencer))}\n`);
				}
			});
			srv.once("error", reject);
			srv.unref();
			srv.listen(socketPath, () => resolve(srv));
		});
		try {
			const client = new RpcClient({ transport: "uds", socketPath });
			const events: AgentSessionEvent[] = [];
			client.onSessionEvent((event: AgentSessionEvent) => events.push(event));
			await client.start();
			await Bun.sleep(50);

			expect(events.map(event => event.type)).toEqual([...AGENT_WIRE_EVENT_TYPES]);
			for (const type of requiredRendererEvents) {
				expect(events.map(event => event.type)).toContain(type);
			}
			client.stop();
		} finally {
			serverSocket?.end();
			server.close();
		}
	}, 30_000);
	test("collectEvents and onEvent keep legacy core-only event collection while onSessionEvent receives the full stream", async () => {
		const socketPath = path.join(workspace, "collect-events-core-filter.sock");
		const sequencer = new AgentWireFrameSequencer("rpc-client-collect-core");
		let serverSocket: net.Socket | undefined;
		const server = await new Promise<net.Server>((resolve, reject) => {
			const srv = net.createServer(socket => {
				serverSocket = socket;
				socket.unref();
				socket.write(`${JSON.stringify({ type: "ready" })}\n`);
				setTimeout(() => {
					for (const type of ["notice", "tool_execution_start", "agent_end"] as const) {
						socket.write(`${JSON.stringify(toAgentWireEventFrame(EVENT_FIXTURES[type], sequencer))}\n`);
					}
				}, 20);
			});
			srv.once("error", reject);
			srv.unref();
			srv.listen(socketPath, () => resolve(srv));
		});
		try {
			const client = new RpcClient({ transport: "uds", socketPath });
			const streamedEvents: AgentSessionEvent[] = [];
			const reusableFullListener: RpcSessionEventListener = event => streamedEvents.push(event);
			const unsubscribeFullListener = client.onSessionEvent(reusableFullListener);
			const coreEvents: AgentEvent[] = [];
			const unsubscribeCoreListener = client.onEvent((event: AgentEvent) => coreEvents.push(event));
			let inferredNotice = false;
			const unsubscribeInferredFullListener = client.onSessionEvent(event => {
				if (event.type === "notice") inferredNotice = true;
			});
			await client.start();

			const collectedEvents = await client.collectEvents(3000);

			expect(streamedEvents.map(event => event.type)).toEqual(["notice", "tool_execution_start", "agent_end"]);
			expect(collectedEvents.map(event => event.type)).toEqual(["tool_execution_start", "agent_end"]);
			expect(inferredNotice).toBe(true);
			expect(coreEvents.map(event => event.type)).toEqual(["tool_execution_start", "agent_end"]);
			unsubscribeInferredFullListener();
			unsubscribeCoreListener();
			unsubscribeFullListener();
			client.stop();
		} finally {
			serverSocket?.end();
			server.close();
		}
	}, 30_000);

	test("stdio transport surfaces the removal error from start() instead of a JSONL parse failure", async () => {
		const sessionDir = path.join(workspace, "stdio-sessions");
		const client = new RpcClient({
			cliPath: cliEntry,
			cwd: workspace,
			provider: "rpc-test",
			model: "rpc-test-model",
			sessionDir,
			env: { ...cliEnv.env, SKC_HARNESS_STATE_ROOT: workspace, NO_COLOR: "1", SKC_TERMINAL_NOTIFICATIONS: "off" },
		});
		try {
			// The usage text lands on stdout; the client must report the child's exit code and
			// stderr (the removal notice) rather than the JSONL parse noise.
			const error = await client.start().then(
				() => undefined,
				(reason: unknown) => reason,
			);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toMatch(/exited with code 2/);
			expect((error as Error).message).toContain(REMOVAL_MESSAGE);
			await expect(client.getState()).rejects.toThrow("Client not started");
			expect(await exists(sessionDir)).toBe(false);
		} finally {
			client.stop();
		}
	}, 30_000);
});
