import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { getShellConfig } from "@sayknow-cli/utils/shell-config";
import { NON_INTERACTIVE_ENV } from "../src/exec/non-interactive-env";
import type { ClientBridge, ClientBridgeTerminalHandle } from "../src/session/client-bridge";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";

function makeSession(bridge: ClientBridge): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		settings: {
			// Bash runs the tmux self-injection guard with the configured shell env.
			getShellConfig: () => getShellConfig(),
			get(key: string) {
				if (key === "async.enabled") return false;
				if (key === "bash.autoBackground.enabled") return false;
				if (key === "bash.autoBackground.thresholdMs") return 60_000;
				if (key === "bashInterceptor.enabled") return false;
				if (key === "astGrep.enabled") return false;
				if (key === "astEdit.enabled") return false;
				if (key === "search.enabled") return false;
				if (key === "find.enabled") return false;
				return undefined;
			},
			getBashInterceptorRules() {
				return [];
			},
		},
		getClientBridge: () => bridge,
	} as unknown as ToolSession;
}

afterEach(() => {
	mock.restore();
});

describe("BashTool ACP terminal routing", () => {
	it("routes through bridge, emits terminalId update, and releases the handle", async () => {
		const stubText = "hello from terminal\n";

		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-xyz",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => ({ output: stubText, truncated: false }),
			kill: async () => {},
			release: async () => {},
		};

		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};

		const createSpy = spyOn(bridge, "createTerminal");
		const releaseSpy = spyOn(handle, "release");

		const updates: Array<{ details?: { terminalId?: string } }> = [];

		const tool = new BashTool(makeSession(bridge));
		const result = await tool.execute("call-1", { command: "echo hi" }, undefined, update => {
			updates.push(update as { details?: { terminalId?: string } });
		});

		// createTerminal must be called with the expanded command
		expect(createSpy).toHaveBeenCalledTimes(1);
		const params = createSpy.mock.calls[0]![0];
		expect(params.command).toBe("echo hi");

		// The first onUpdate must carry the terminalId so the editor can embed it
		expect(updates.length).toBeGreaterThanOrEqual(1);
		expect(updates[0]!.details?.terminalId).toBe("term-xyz");

		// The final result text must contain the stub output
		const text = result.content.find(c => c.type === "text");
		expect(text?.text).toContain("hello from terminal");

		// The result details must carry terminalId for the ACP event mapper
		expect(result.details?.terminalId).toBe("term-xyz");

		// The handle must always be released
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("sends the non-interactive defaults, which the command's own env overrides", async () => {
		let env: Record<string, string> = {};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async params => {
				env = Object.fromEntries((params.env ?? []).map(({ name, value }) => [name, value]));
				return {
					terminalId: "term-env",
					waitForExit: async () => ({ exitCode: 0, signal: null }),
					currentOutput: async () => ({ output: "", truncated: false }),
					kill: async () => {},
					release: async () => {},
				};
			},
		};
		const tool = new BashTool(makeSession(bridge));
		await tool.execute("call-env", { command: "echo hi" });
		expect(env).toMatchObject(NON_INTERACTIVE_ENV);
		await tool.execute("call-env-own", { command: "echo hi", env: { PAGER: "less", OWN: "1" } });
		expect(env).toMatchObject({ ...NON_INTERACTIVE_ENV, PAGER: "less", OWN: "1" });
	});

	it("releases the client terminal when final output retrieval fails", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-output-failure",
			waitForExit: async () => ({ exitCode: 0, signal: null }),
			currentOutput: async () => {
				throw new Error("client output unavailable");
			},
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const releaseSpy = spyOn(handle, "release");

		const tool = new BashTool(makeSession(bridge));

		await expect(tool.execute("call-output-failure", { command: "echo hi" })).rejects.toThrow(
			/client output unavailable/,
		);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("releases the client terminal when waiting for exit fails", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-exit-failure",
			waitForExit: async () => {
				throw new Error("client wait unavailable");
			},
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const releaseSpy = spyOn(handle, "release");

		const tool = new BashTool(makeSession(bridge));

		await expect(tool.execute("call-exit-failure", { command: "echo hi" })).rejects.toThrow(
			/client wait unavailable/,
		);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("survives a wait that fails after a stop during terminal creation", async () => {
		const exit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const stop = new AbortController();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-stopped-early",
			waitForExit: () => exit.promise,
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const killSpy = spyOn(handle, "kill");
		const releaseSpy = spyOn(handle, "release");
		const tool = new BashTool(
			makeSession({
				capabilities: { terminal: true },
				createTerminal: async () => {
					stop.abort();
					return handle;
				},
			}),
		);
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => void unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			await expect(tool.execute("call-stopped-early", { command: "sleep 60" }, stop.signal)).rejects.toThrow(
				"Command aborted",
			);
			expect(killSpy).toHaveBeenCalledTimes(1);
			expect(releaseSpy).toHaveBeenCalledTimes(1);
			exit.reject(new Error("terminal released"));
			await Bun.sleep(10);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("kills and releases the client terminal when the command times out", async () => {
		const pendingExit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-timeout",
			waitForExit: async () => pendingExit.promise,
			currentOutput: async () => ({ output: "", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const bridge: ClientBridge = {
			capabilities: { terminal: true },
			createTerminal: async () => handle,
		};
		const killSpy = spyOn(handle, "kill");
		const releaseSpy = spyOn(handle, "release");

		spyOn(Bun, "sleep").mockImplementation(async () => {});

		const tool = new BashTool(makeSession(bridge));

		await expect(tool.execute("call-timeout", { command: "sleep 60", timeout: 1 })).rejects.toThrow(
			/Command timed out after 1 seconds/,
		);

		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
		pendingExit.resolve({ exitCode: null, signal: "TERM" });
	});

	it("says that a command timed out even when it printed something first", async () => {
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-timeout-output",
			waitForExit: () => new Promise(() => {}),
			currentOutput: async () => ({ output: "half done\n", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const tool = new BashTool(makeSession({ capabilities: { terminal: true }, createTerminal: async () => handle }));
		spyOn(Bun, "sleep").mockImplementation(async () => {});

		await expect(tool.execute("call-timeout-output", { command: "build", timeout: 1 })).rejects.toThrow(
			"[Command timed out after 1 seconds]\nhalf done\n",
		);
	});
});
