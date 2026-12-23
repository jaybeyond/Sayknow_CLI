import { describe, expect, it } from "bun:test";
import { AgentSideConnection } from "@agentclientprotocol/sdk";
import { createReverseConnection } from "../../src/modes/acp/acp-agent";
import { callConnectionMethod } from "../../src/sdk/acp";
import { MAX_REVERSE_PAYLOAD_BYTES } from "../../src/sdk/host/reverse-leases";

describe("ACP reverse calls", () => {
	it("calls SDK connection methods with their connection as `this`", async () => {
		// The real SDK class: requestPermission reads `this.connection`, which a detached call loses.
		const sent: unknown[] = [];
		const connection = Object.create(AgentSideConnection.prototype) as AgentSideConnection;
		Object.assign(connection, {
			connection: {
				sendRequest: async (method: string, params: unknown) => {
					sent.push([method, params]);
					return { ok: 1 };
				},
			},
		});
		const detached = connection.requestPermission;
		expect(() => Reflect.apply(detached, undefined, [{}])).toThrow();

		const params = { sessionId: "s1", options: [], toolCall: { toolCallId: "t1" } };
		expect(await callConnectionMethod(connection, "requestPermission", params)).toEqual({ ok: 1 });
		expect(sent).toEqual([["session/request_permission", params]]);
		expect(callConnectionMethod(connection, "noSuchMethod", {})).toBeUndefined();
	});

	// "request" is what hosts up to 0.9.13 send; they keep running after skc is upgraded.
	it.each(["permission.request", "request"])("routes %s to the client's permission prompt", async method => {
		const sent: unknown[] = [];
		const connection = {
			request: () => {
				throw new Error("must not reach the raw JSON-RPC request");
			},
			requestPermission: async (params: unknown) => {
				sent.push(params);
				return { outcome: { outcome: "selected", optionId: "allow_once" } };
			},
		};
		const toolCall = { toolCallId: "t1" };
		const reverse = createReverseConnection(connection, "s1");
		expect(await reverse.request!(method, { toolCall, options: [], aborted: false })).toEqual({
			outcome: "selected",
			optionId: "allow_once",
		});
		expect(sent).toEqual([{ sessionId: "s1", toolCall, options: [] }]);
	});

	it("keeps the client's terminal handle and drives it by id", async () => {
		const calls: unknown[] = [];
		const connection = {
			createTerminal: async (params: unknown) => {
				calls.push(params);
				return {
					id: "term-1",
					currentOutput: async () => ({ output: "hi", truncated: false }),
					waitForExit: async () => ({ exitCode: 0 }),
					kill: async () => void calls.push("kill"),
					release: async () => void calls.push("release"),
				};
			},
		};
		const { request } = createReverseConnection(connection, "s1");
		const terminalId = "term-1";
		expect(await request!("terminal.create", { command: "echo hi" })).toEqual({ terminalId });
		expect(await request!("terminal.output", { terminalId })).toEqual({ output: "hi", truncated: false });
		expect(await request!("terminal.wait_for_exit", { terminalId })).toEqual({ exitCode: 0 });
		await request!("terminal.kill", { terminalId });
		await request!("terminal.release", { terminalId });
		expect(calls).toEqual([{ command: "echo hi", sessionId: "s1" }, "kill", "release"]);
		await expect(request!("terminal.output", { terminalId })).rejects.toThrow("Unknown terminal");
	});

	it("cleans terminal output like local output, so binary output fits the payload limit", async () => {
		const limit = 50 * 1024;
		let output = `\x1b[31mred\x1b[0m\r\n${"\0".repeat(limit)}end`;
		const connection = {
			createTerminal: async () => ({ id: "term-1", currentOutput: async () => ({ output, truncated: true }) }),
		};
		const { request } = createReverseConnection(connection, "s1");
		await request!("terminal.create", { command: "cat binary" });
		const read = () => request!("terminal.output", { terminalId: "term-1" });
		expect(await read()).toEqual({ output: "red\nend", truncated: true });
		// Every byte invalid is the largest text that survives cleaning.
		output = "\ufffd".repeat(limit);
		expect(Buffer.byteLength(JSON.stringify(await read()))).toBeLessThan(MAX_REVERSE_PAYLOAD_BYTES);
	});

	it("passes on a refused terminal and releases the ones left when the session goes away", async () => {
		const released: string[] = [];
		let next = 0;
		const connection = {
			createTerminal: async () => {
				if (next === 2) throw new Error("no such directory");
				const id = `term-${++next}`;
				return { id, release: async () => void released.push(id) };
			},
		};
		const { request, releaseTerminals } = createReverseConnection(connection, "s1");
		await request!("terminal.create", { command: "a" });
		await request!("terminal.create", { command: "b" });
		await expect(request!("terminal.create", { command: "c" })).rejects.toThrow("no such directory");
		await expect(request!("terminal.kill", { terminalId: "other" })).rejects.toThrow("Unknown terminal");
		await request!("terminal.release", { terminalId: "term-1" });
		releaseTerminals!();
		releaseTerminals!();
		expect(released).toEqual(["term-1", "term-2"]);
	});

	it("refuses unlisted methods even when the connection has one by that name", async () => {
		const reverse = createReverseConnection({ extMethod: async () => ({}) }, "s1");
		await expect(reverse.request!("extMethod", {})).rejects.toThrow("unavailable");
	});
});
