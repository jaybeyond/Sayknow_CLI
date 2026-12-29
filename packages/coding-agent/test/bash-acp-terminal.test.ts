import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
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

	it("keeps what a stopped command printed and says it may have taken effect", async () => {
		const stop = new AbortController();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-stopped",
			waitForExit: () => new Promise(() => {}),
			currentOutput: async () => ({ output: "A\n", truncated: false }),
			kill: async () => {},
			release: async () => {},
		};
		const tool = new BashTool(makeSession({ capabilities: { terminal: true }, createTerminal: async () => handle }));
		const run = tool.execute("call-stopped", { command: "echo A; sleep 30" }, stop.signal);
		setTimeout(() => stop.abort(), 20);
		await expect(run).rejects.toThrow(/^A\n\nCommand aborted\. Part of it may already have taken effect\./);
	});

	it("does not wait on a client that never returns the output of a stopped command", async () => {
		const stop = new AbortController();
		const handle: ClientBridgeTerminalHandle = {
			terminalId: "term-stuck",
			waitForExit: () => new Promise(() => {}),
			currentOutput: () => new Promise(() => {}),
			kill: async () => {},
			release: async () => {},
		};
		const releaseSpy = spyOn(handle, "release");
		const tool = new BashTool(makeSession({ capabilities: { terminal: true }, createTerminal: async () => handle }));
		const started = Date.now();
		const run = tool.execute("call-stuck", { command: "sleep 30" }, stop.signal);
		stop.abort();
		await expect(run).rejects.toThrow("Command aborted");
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(releaseSpy).toHaveBeenCalledTimes(1);
	});

	it("takes the folder out of a leading cd only when it is one literal path", async () => {
		const calls: Array<{ command: string; cwd?: string }> = [];
		const root = realpathSync(mkdtempSync(path.join(tmpdir(), "skc-cd-")));
		mkdirSync(path.join(root, "a; b"));
		const tool = new BashTool(
			makeSession({
				capabilities: { terminal: true },
				createTerminal: async params => {
					calls.push({ command: params.command, cwd: params.cwd });
					return {
						terminalId: "term-cd",
						waitForExit: async () => ({ exitCode: 0, signal: null }),
						currentOutput: async () => ({ output: "ok", truncated: false }),
						kill: async () => {},
						release: async () => {},
					};
				},
			}),
		);
		try {
			const quoted = `cd "${root}/a; b" && ls`;
			const whole = [
				`cd ${root}; ls && echo ok`,
				`cd ${root} | cat && echo ok`,
				`cd ${root} > /dev/null && ls`,
				'cd "$HOME" && ls',
				"cd $(pwd) && ls",
			];
			for (const command of [`cd ${root} && ls`, quoted, ...whole]) await tool.execute("call-cd", { command });
			expect(calls.slice(0, 2)).toEqual([
				{ command: "ls", cwd: root },
				{ command: "ls", cwd: path.join(root, "a; b") },
			]);
			expect(calls.slice(2)).toEqual(whole.map(command => ({ command, cwd: "/tmp" })));
		} finally {
			rmSync(root, { recursive: true, force: true });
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
