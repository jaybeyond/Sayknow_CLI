import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as readline from "node:readline";
import {
	ClientSideConnection,
	ndJsonStream,
	PROTOCOL_VERSION,
	type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { sanitizeText } from "@sayknow-cli/utils";
import { Command, Flags } from "@sayknow-cli/utils/cli";
import { APP_NAME, getAgentDir, VERSION } from "@sayknow-cli/utils/dirs";
import {
	buildAntigravitySpawnEnv,
	getAntigravityPersonalDir,
	isLocalAntigravityTerminal,
	readAntigravityTierName,
	selectAntigravityConfigByCategory,
	validateAntigravityLoginServer,
	withInstalledAntigravityCli,
} from "../antigravity/acp-runtime";

export { isLocalAntigravityTerminal, validateAntigravityLoginServer, withInstalledAntigravityCli };

const AUTH_METHOD = "oauth-personal";
const REQUEST_TIMEOUT_MS = 30_000;
const SIGN_IN_TIMEOUT_MS = 300_000;

async function withDeadline<T>(request: Promise<T>, timeout: number): Promise<T> {
	const expired = Promise.withResolvers<never>();
	const timer = setTimeout(() => expired.reject(new Error("Antigravity ACP request timed out.")), timeout);
	timer.unref();
	try {
		return await Promise.race([request, expired.promise]);
	} finally {
		clearTimeout(timer);
	}
}

function display(text: string): string {
	return sanitizeText(text)
		.replaceAll("\t", "    ")
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "");
}

function modelSelector(options: SessionConfigOption[]) {
	return selectAntigravityConfigByCategory(options, "model");
}

function thinkingSelector(options: SessionConfigOption[]) {
	return selectAntigravityConfigByCategory(options, "thought_level");
}

function formatAntigravitySessionHeader(options: SessionConfigOption[]): string {
	const model = modelSelector(options)?.selector.currentValue;
	const thinking = thinkingSelector(options)?.selector.currentValue;
	const parts: string[] = [];
	if (model) parts.push(display(model).slice(0, 120));
	if (thinking) parts.push(`thinking: ${display(thinking).slice(0, 40)}`);
	const summary = parts.length > 0 ? ` (${parts.join(", ")})` : "";
	const commands = thinkingSelector(options)
		? "/models, /model <id>, /thinking <level>, /exit"
		: "/models, /model <id>, /exit";
	return `Antigravity session${summary}. ${commands}\n`;
}

export default class Antigravity extends Command {
	static description = "Use Google's official Antigravity ACP server in an interactive Google account session";

	static flags = {
		server: Flags.string({
			description: "Absolute path to the official Antigravity ACP Registry executable",
			required: true,
		}),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Antigravity);
		await runAntigravity(flags.server ?? "");
	}
}

export async function runAntigravity(
	server: string,
	options?: { embedded?: boolean; launchArgs?: readonly string[] },
): Promise<void> {
	if (!isLocalAntigravityTerminal()) {
		throw new Error(
			"Antigravity personal sign-in requires an interactive terminal on this machine, outside worker sessions.",
		);
	}
	if (!path.isAbsolute(server)) {
		throw new Error("Pass the absolute path to the official Antigravity ACP executable with --server.");
	}
	let executable = options?.embedded ? server : await fs.realpath(server);
	if (!options?.embedded && !(await fs.stat(executable)).isFile()) {
		throw new Error("Antigravity ACP server must be a regular file.");
	}
	const geminiHome = getAntigravityPersonalDir(getAgentDir());
	const env = buildAntigravitySpawnEnv(geminiHome);
	await fs.mkdir(geminiHome, { recursive: true, mode: 0o700 });
	const cwd = process.cwd();
	if (options?.embedded) executable = await validateAntigravityLoginServer(executable, cwd);
	const child = Bun.spawn(
		[executable, ...(options?.launchArgs ?? []), ...(process.platform === "linux" ? ["--uid="] : [])],
		{
			// The ACP session receives the workspace explicitly. Startup does not run in it.
			cwd: path.dirname(executable),
			env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
		},
	);
	let config: SessionConfigOption[] = [];
	let sessionId: string | undefined;
	let activePrompt: Promise<unknown> | undefined;
	let interrupted = false;
	const terminal = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
	const connection = new ClientSideConnection(
		() => ({
			requestPermission: () => {
				if (!interrupted) process.stdout.write("\nAntigravity tool permission declined.\n");
				return { outcome: { outcome: "cancelled" } };
			},
			sessionUpdate: notification => {
				if (notification.sessionId !== sessionId) return;
				const { update } = notification;
				if (update.sessionUpdate === "config_option_update") config = update.configOptions;
				if (
					activePrompt &&
					!interrupted &&
					update.sessionUpdate === "agent_message_chunk" &&
					update.content.type === "text"
				) {
					process.stdout.write(display(update.content.text));
				}
			},
		}),
		ndJsonStream(
			new WritableStream<Uint8Array>({
				async write(bytes) {
					if ((await child.stdin.write(bytes)) < bytes.byteLength)
						throw new Error("Antigravity ACP input closed.");
					await child.stdin.flush();
				},
			}),
			child.stdout,
		),
	);
	const stop = () => {
		if (interrupted) return;
		interrupted = true;
		if (activePrompt && sessionId) {
			void withDeadline(
				connection.cancel({ sessionId }).then(() => activePrompt),
				500,
			)
				.catch(() => {})
				.finally(() => terminal.close());
		} else {
			terminal.close();
		}
	};
	terminal.on("SIGINT", stop);
	if (!options?.embedded) process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	const ended = Promise.withResolvers<void>();
	let terminalClosed = false;
	terminal.once("close", () => {
		terminalClosed = true;
		ended.resolve();
	});
	let stage = "initialize";
	try {
		const interact = async () => {
			const hello = await withDeadline(
				connection.initialize({
					protocolVersion: PROTOCOL_VERSION,
					clientCapabilities: {},
					clientInfo: { name: APP_NAME, version: VERSION },
				}),
				REQUEST_TIMEOUT_MS,
			);
			if (interrupted || terminalClosed) return;
			if (
				hello.protocolVersion !== PROTOCOL_VERSION ||
				!hello.authMethods?.some(method => method.id === AUTH_METHOD)
			) {
				throw new Error("Unsupported Antigravity ACP server or missing personal Google sign-in.");
			}
			stage = "complete Google sign-in";
			process.stdout.write("Complete Google sign-in in the browser opened by Antigravity.\n");
			const authResult = await withDeadline(connection.authenticate({ methodId: AUTH_METHOD }), SIGN_IN_TIMEOUT_MS);
			if (interrupted || terminalClosed) return;
			const tierName = readAntigravityTierName(authResult);
			if (tierName) process.stdout.write(`Signed in (${tierName}).\n`);
			stage = "open session";
			const session = await withDeadline(connection.newSession({ cwd, mcpServers: [] }), REQUEST_TIMEOUT_MS);
			if (interrupted || terminalClosed) return;
			sessionId = session.sessionId;
			config = session.configOptions ?? [];
			process.stdout.write(formatAntigravitySessionHeader(config));
			terminal.setPrompt("agy> ");
			terminal.prompt();
			for await (const line of terminal) {
				if (interrupted) break;
				const input = line.trim();
				if (input === "/exit") break;
				const models = modelSelector(config);
				const thinking = thinkingSelector(config);
				if (input === "/models") {
					process.stdout.write(
						models
							? `${models.entries.map(entry => `${entry.value === models.selector.currentValue ? "* " : "  "}${display(entry.value).slice(0, 160)}`).join("\n")}\n`
							: "Antigravity did not report a model list for this session.\n",
					);
				} else if (input.startsWith("/model ")) {
					const value = input.slice(7).trim();
					if (!models?.entries.some(entry => entry.value === value)) {
						process.stdout.write("Model not offered for this session. Run /models to see the available IDs.\n");
					} else {
						stage = "select model";
						const response = await withDeadline(
							connection.setSessionConfigOption({
								sessionId,
								configId: models.selector.id,
								value,
							}),
							REQUEST_TIMEOUT_MS,
						);
						if (interrupted || terminalClosed) return;
						config = response.configOptions;
						if (modelSelector(config)?.selector.currentValue !== value)
							throw new Error("Antigravity did not confirm model selection.");
						process.stdout.write(`Selected ${display(value).slice(0, 160)}\n`);
					}
				} else if (input === "/thinking") {
					process.stdout.write(
						thinking
							? `${thinking.entries.map(entry => `${entry.value === thinking.selector.currentValue ? "* " : "  "}${display(entry.value).slice(0, 80)}`).join("\n")}\n`
							: "Antigravity did not report thinking levels for this session.\n",
					);
				} else if (input.startsWith("/thinking ")) {
					const value = input.slice(10).trim();
					if (!thinking?.entries.some(entry => entry.value === value)) {
						process.stdout.write("Thinking level not offered for this session. Run /thinking to see options.\n");
					} else {
						stage = "select thinking level";
						const response = await withDeadline(
							connection.setSessionConfigOption({
								sessionId,
								configId: thinking.selector.id,
								value,
							}),
							REQUEST_TIMEOUT_MS,
						);
						if (interrupted || terminalClosed) return;
						config = response.configOptions;
						if (thinkingSelector(config)?.selector.currentValue !== value)
							throw new Error("Antigravity did not confirm thinking level selection.");
						process.stdout.write(`Selected thinking: ${display(value).slice(0, 80)}\n`);
					}
				} else if (input) {
					stage = "prompt";
					const request = connection.prompt({ sessionId, prompt: [{ type: "text", text: input }] });
					activePrompt = request;
					const result = await request;
					activePrompt = undefined;
					if (interrupted) break;
					process.stdout.write(
						result.stopReason === "end_turn" ? "\n" : `\nAntigravity stopped: ${display(result.stopReason)}\n`,
					);
				}
				terminal.prompt();
			}
		};
		await Promise.race([
			interact(),
			ended.promise,
			child.exited.then(() => {
				throw new Error("Antigravity ACP server exited.");
			}),
		]);
		if (!interrupted && child.exitCode !== null) throw new Error("Antigravity ACP server exited.");
	} catch {
		if (!interrupted)
			throw new Error(
				`Antigravity could not ${stage}. Verify the official ACP server and your Google account access.`,
			);
	} finally {
		interrupted = true;
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		terminal.close();
		if (options?.embedded) process.stdin.pause();
		if (child.exitCode === null) {
			child.kill();
			const limit = setTimeout(() => child.kill("SIGKILL"), 1000);
			try {
				await child.exited;
			} finally {
				clearTimeout(limit);
			}
		}
	}
}
