import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { validateAntigravityLoginServer, withInstalledAntigravityCli } from "../src/commands/antigravity";
import { createTrustedAntigravityTempDir } from "./helpers/antigravity-trusted-temp";

const cli = path.resolve(import.meta.dir, "../src/cli.ts");

function buildIsolatedTuiEnv(overrides: Record<string, string | undefined>): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		TERM: process.env.TERM ?? "xterm-256color",
	};
	for (const key of ["PATH", "COLORTERM", "LANG", "LC_ALL", "TMPDIR", "SHELL", "USER", "LOGNAME", "XDG_RUNTIME_DIR"]) {
		if (process.env[key] !== undefined) env[key] = process.env[key];
	}
	return { ...env, ...overrides };
}

const fixture = (
	bun: string,
	options?: { allowSanitizedPath?: boolean; expectedPermissionOutcome?: "cancelled" | "allow" },
) => `#!${bun}
import * as path from 'node:path';
import * as readline from 'node:readline';
const lines = readline.createInterface({ input: process.stdin });
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let model = 'default';
let thinking = 'high';
let authenticated = false;
const allowSanitizedPath = ${options?.allowSanitizedPath === true ? "true" : "false"};
const expectedPermissionOutcome = ${JSON.stringify(options?.expectedPermissionOutcome ?? "cancelled")};
const config = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'default', name: 'Default' }, { group: 'gemini', name: 'Gemini', options: [{ value: 'gemini-4-hydrogen', name: 'Hydrogen' }] }] },
  { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: thinking, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
];
for await (const line of lines) {
  const r = JSON.parse(line);
  let result;
  switch (r.method) {
    case 'initialize': {
      const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
      const invalidPath = allowSanitizedPath
        ? pathEntries.length === 0 || pathEntries.some(entry => !path.isAbsolute(entry))
        : Boolean(process.env.PATH);
      if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS || invalidPath || Object.keys(r.params.clientCapabilities).length) process.exit(2);
      result = {protocolVersion:1,authMethods:[{id:'gemini-api-key',name:'API key'},{id:'oauth-personal',name:'Personal'}]}; break;
    }
    case 'authenticate':
      if (r.params.methodId !== 'oauth-personal') process.exit(3);
      if (await Bun.file('./crash').exists()) process.exit(23);
      if (await Bun.file('./deny').exists()) { send({id:r.id,error:{code:-32000,message:'private-oauth-token'}}); continue; }
      authenticated = true; result = {}; break;
    case 'session/new':
      if (!authenticated || JSON.stringify(r.params.mcpServers) !== '[]' || Object.keys(r.params).some(k => k !== 'cwd' && k !== 'mcpServers')) process.exit(4);
      result = {sessionId:'test',configOptions:config()}; break;
    case 'session/set_config_option':
      if (r.params.configId === 'model') {
        if (r.params.value !== 'gemini-4-hydrogen') process.exit(5);
        model = r.params.value; result = {configOptions:config()}; break;
      }
      if (r.params.configId === 'thought_level') {
        thinking = r.params.value; result = {configOptions:config()}; break;
      }
      process.exit(5);
    case 'session/prompt':
      if (model !== 'gemini-4-hydrogen') process.exit(6);
      if (r.params.prompt[0].text === 'Wait') {
        send({method:'session/update',params:{sessionId:'test',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'waiting for cancellation'}}}});
        globalThis.promptId = r.id; continue;
      }
      send({id:999,method:'session/request_permission',params:{sessionId:'test',toolCall:{toolCallId:'call',title:'shell'},options:[{kind:'allow_once',name:'Allow',optionId:'allow'}]}});
      globalThis.promptId = r.id; continue;
    case 'session/cancel':
      await Bun.write('./cancelled', r.params.sessionId);
      send({id:globalThis.promptId,result:{stopReason:'cancelled'}}); continue;
    default: {
      const matched = expectedPermissionOutcome === 'allow'
        ? r.result?.outcome?.outcome === 'selected' && r.result?.outcome?.optionId === 'allow'
        : r.result?.outcome?.outcome === 'cancelled';
      if (r.id !== 999 || !matched) process.exit(7);
      send({method:'session/update',params:{sessionId:'test',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Hydrogen response'}}}});
      send({id:globalThis.promptId,result:{stopReason:'end_turn'}}); continue;
    }
  }
  send({id:r.id,result});
}
`;

test("rejects noninteractive Antigravity before accessing the executable", async () => {
	const proc = Bun.spawn([process.execPath, cli, "antigravity", "--server", "/not-installed"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
	expect(await new Response(proc.stderr).text()).toContain("requires an interactive terminal");
	expect(await proc.exited).toBe(1);
});
test.skipIf(process.platform !== "darwin")("rejects unsigned cask executables and Homebrew wrappers", async () => {
	const root = await createTrustedAntigravityTempDir(".skc-agy-cask-");
	try {
		const cask = path.join(root, "antigravity-cli", "1.5.27", "antigravity");
		const workspace = path.join(root, "workspace");
		await fs.mkdir(path.dirname(cask), { recursive: true });
		await fs.mkdir(workspace);
		await Bun.write(cask, fixture(process.execPath));
		await fs.chmod(cask, 0o700);
		let launched = false;
		expect(
			await withInstalledAntigravityCli(workspace, async () => {
				launched = true;
			}, [root]),
		).toBeUndefined();
		expect(launched).toBe(false);

		await fs.rm(cask);
		await fs.mkdir(path.join(path.dirname(cask), ".homebrew-command-wrappers"));
		await Bun.write(path.join(path.dirname(cask), ".homebrew-command-wrappers", "agy"), fixture(process.execPath));
		expect(
			await withInstalledAntigravityCli(workspace, async () => {
				launched = true;
			}, [root]),
		).toBeUndefined();
		expect(launched).toBe(false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
test.skipIf(process.platform !== "darwin")("stages and launches a discovered official Cask executable", async () => {
	let hasInstalledCask = false;
	for (const root of ["/opt/homebrew/Caskroom/antigravity-cli", "/usr/local/Caskroom/antigravity-cli"]) {
		try {
			const entries = await fs.readdir(root);
			for (const version of entries) {
				const stats = await fs.lstat(path.join(root, version, "antigravity")).catch(() => undefined);
				if (stats?.isFile() && !stats.isSymbolicLink()) {
					hasInstalledCask = true;
					break;
				}
			}
		} catch {
			// Cask root absent on this machine.
		}
		if (hasInstalledCask) break;
	}
	const workspace = await createTrustedAntigravityTempDir(".skc-agy-workspace-");
	try {
		let staged: string | undefined;
		const result = await withInstalledAntigravityCli(workspace, async server => {
			staged = server;
			expect(path.basename(server)).toBe("cli");
			expect(await validateAntigravityLoginServer(server, workspace)).toBe(server);
			return "launched";
		});
		if (!hasInstalledCask) {
			expect(result).toBeUndefined();
			return;
		}
		expect(result).toBe("launched");
		expect(staged).toBeDefined();
		// The verified copy stays for the next connection.
		expect(await Bun.file(staged!).exists()).toBe(true);
	} finally {
		await fs.rm(workspace, { recursive: true, force: true });
	}
});

for (const denied of [false, true]) {
	test.skipIf(process.platform === "win32")(
		`uses only interactive Personal OAuth (${denied ? "denied" : "authenticated"})`,
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-agy-test-"));
			try {
				const server = path.join(dir, "fake-server");
				await Bun.write(server, fixture(process.execPath));
				await fs.chmod(server, 0o700);
				if (denied) await Bun.write(path.join(dir, "deny"), "deny");
				let output = "";
				const decoder = new TextDecoder();
				const proc = Bun.spawn([process.execPath, cli, "antigravity", "--server", server], {
					cwd: dir,
					env: {
						...process.env,
						HOME: dir,
						SKC_CODING_AGENT_DIR: dir,
						GEMINI_API_KEY: "secret",
						GOOGLE_API_KEY: "secret",
						GOOGLE_APPLICATION_CREDENTIALS: "/secret",
					},
					terminal: {
						cols: 120,
						rows: 32,
						data(_terminal, data) {
							output += decoder.decode(data, { stream: true });
						},
					},
				});
				try {
					let cursor = 0;
					const waitFor = async (text: string) => {
						for (let n = 0; n < 240; n++) {
							const match = output.indexOf(text, cursor);
							if (match >= 0) {
								cursor = match + text.length;
								return;
							}
							if (proc.exitCode !== null) break;
							await Bun.sleep(25);
						}
						throw new Error(`Missing ${text}: ${output}`);
					};
					if (denied) {
						await waitFor("could not complete Google sign-in");
						expect(output).not.toContain("private-oauth-token");
						expect(await proc.exited).toBe(1);
					} else {
						await waitFor("agy> ");
						proc.terminal?.write("/models\n");
						await waitFor("  gemini-4-hydrogen");
						await waitFor("agy> ");
						proc.terminal?.write("/model unsupported\n");
						await waitFor("Model not offered");
						await waitFor("agy> ");
						proc.terminal?.write("/model gemini-4-hydrogen\n");
						await waitFor("Selected gemini-4-hydrogen");
						await waitFor("agy> ");
						proc.terminal?.write("Hello\n");
						await waitFor("tool permission declined");
						await waitFor("Hydrogen response");
						await waitFor("agy> ");
						proc.terminal?.write("Wait\n");
						await waitFor("waiting for cancellation");
						proc.terminal?.write("\x03");
						expect(await proc.exited).toBe(0);
						expect(await Bun.file(path.join(dir, "cancelled")).text()).toBe("test");
					}
				} finally {
					if (proc.exitCode === null) proc.kill("SIGKILL");
					await proc.exited;
					proc.terminal?.close();
				}
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
		12000,
	);
}

for (const entry of ["menu", "direct", "denied", "crash", "remote"] as const) {
	test.skipIf(process.platform === "win32")(
		`local ACP login via ${entry} stays inside SKC TUI`,
		async () => {
			const dir = await createTrustedAntigravityTempDir(".skc-agy-test-");
			try {
				const server = path.join(dir, "fake-server");
				const cwd = path.join(dir, "workspace");
				const home = path.join(dir, "home");
				const agentDir = path.join(home, "agent");
				await fs.mkdir(cwd);
				await fs.mkdir(agentDir, { recursive: true });
				const expectYoloAutoApprove = entry === "menu";
				const configLines = ["disabledProviders:", "  - ollama", "  - lm-studio", "  - llama.cpp"];
				if (!expectYoloAutoApprove) {
					configLines.push("providers:", "  antigravityYolo: false");
				}
				await Bun.write(path.join(agentDir, "config.yml"), `${configLines.join("\n")}\n`);
				await Bun.write(
					server,
					fixture(process.execPath, {
						allowSanitizedPath: true,
						expectedPermissionOutcome: expectYoloAutoApprove ? "allow" : "cancelled",
					}),
				);
				await fs.chmod(server, 0o700);
				if (entry === "denied") await Bun.write(path.join(dir, "deny"), "deny");
				if (entry === "crash") await Bun.write(path.join(dir, "crash"), "crash");
				const link = path.join(dir, "server-link");
				await fs.symlink(server, link);
				expect(await validateAntigravityLoginServer(server, cwd)).toBe(server);
				await expect(validateAntigravityLoginServer(link, cwd)).rejects.toThrow("trusted absolute server path");
				await expect(validateAntigravityLoginServer(server, dir)).rejects.toThrow("outside the workspace");
				await fs.mkdir(path.join(dir, ".git"));
				await expect(validateAntigravityLoginServer(server, cwd)).rejects.toThrow("outside the workspace");
				await fs.rmdir(path.join(dir, ".git"));
				let output = "";
				let cursor = 0;
				const decoder = new TextDecoder();
				const proc = Bun.spawn(
					[process.execPath, cli, "--no-session", "--no-lsp", "--no-extensions", "--no-skills"],
					{
						cwd,
						env: buildIsolatedTuiEnv({
							HOME: home,
							SKC_CODING_AGENT_DIR: agentDir,
							SKC_ANTIGRAVITY_ACP_SERVER: server,
							SSH_CONNECTION: entry === "remote" ? "192.0.2.1 12345 192.0.2.2 22" : undefined,
						}),
						terminal: {
							cols: 120,
							rows: 40,
							data: (_terminal, data) => {
								output += decoder.decode(data, { stream: true });
							},
						},
					},
				);
				const waitFor = async (text: string) => {
					for (let n = 0; n < 320; n++) {
						const index = output.indexOf(text, cursor);
						if (index >= 0) {
							cursor = index + text.length;
							return;
						}
						if (proc.exitCode !== null) break;
						await Bun.sleep(25);
					}
					throw new Error(`Missing ${text}: ${output.slice(-2800)}`);
				};
				const submit = async (text: string) => {
					proc.terminal?.write(text);
					await Bun.sleep(60);
					proc.terminal?.write("\r");
				};
				try {
					await waitFor("/changelog");
					if (entry === "remote") {
						await submit("/login antigravity-acp");
						await waitFor("Antigravity ACP login is available only from the local interactive editor.");
						await submit("/login");
						await waitFor("Select provider to login:");
						expect(output).not.toContain("Google Antigravity (ACP)");
						expect(output).not.toContain("agy> ");
						return;
					}
					await submit(entry === "menu" ? "/login" : "/login antigravity-acp");
					if (entry === "menu") {
						await waitFor("Google Antigravity (ACP)");
						expect(output).not.toContain("Google Cloud Code Assist (Gemini CLI)");
						expect(output).not.toContain("Antigravity (Gemini 3");
						proc.terminal?.write("\r");
					}
					if (entry === "denied" || entry === "crash") {
						await waitFor("Antigravity ACP did not complete");
						await submit("/login");
						await waitFor("Google Antigravity (ACP)");
						expect(output).not.toContain("private-oauth-token");
						return;
					}
					await waitFor("Signed in to Google Antigravity");
					await waitFor("Active model: antigravity-acp/default");
					expect(output).not.toContain("agy> ");

					await submit("/model antigravity-acp/gemini-4-hydrogen");
					await waitFor("Default model set to antigravity-acp/gemini-4-hydrogen");
					await waitFor("⬢ Hydrogen");
					await submit("Hello");
					if (expectYoloAutoApprove) {
						await waitFor("Hydrogen response");
						expect(output).not.toContain("Antigravity permission: shell");
					} else {
						await waitFor("Antigravity permission: shell");
						await waitFor("Decline");
						proc.terminal?.write("\x1b[B");
						await Bun.sleep(40);
						proc.terminal?.write("\r");
						await waitFor("Hydrogen response");
					}

					const paletteHint = process.platform === "darwin" ? "⌃P" : "Ctrl+P";
					if (entry === "direct") {
						await waitFor(paletteHint);
						await submit("Wait");
						await waitFor("Working…");
						await Bun.sleep(200);
						proc.terminal?.write("\x1b");
						for (let n = 0; n < 120; n++) {
							if (await Bun.file(path.join(dir, "cancelled")).exists()) break;
							await Bun.sleep(25);
						}
						expect(await Bun.file(path.join(dir, "cancelled")).text()).toBe("test");
					} else {
						await waitFor(paletteHint);
						await submit("/logout google");
						await waitFor("Successfully logged out of Google Antigravity (ACP)");
					}
					expect(output).not.toContain("agy> ");
				} finally {
					if (proc.exitCode === null) proc.kill("SIGKILL");
					await proc.exited;
					proc.terminal?.close();
				}
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
		20000,
	);
}
