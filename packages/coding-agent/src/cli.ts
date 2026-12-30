#!/usr/bin/env bun

/**
 * CLI entry point — registers all commands explicitly and delegates to the
 * lightweight CLI runner from pi-utils.
 */
import { Args, type CliConfig, Command, type CommandEntry, Flags, run } from "@sayknow-cli/utils/cli";
import { APP_NAME, formatBunRuntimeError, MIN_BUN_VERSION, VERSION } from "@sayknow-cli/utils/dirs";
import { isMacOSMallocStackLoggingEnvName } from "@sayknow-cli/utils/spawn-env";
import { isolateInstalledLauncher, isUnisolatedLauncher } from "./cli/bun-launch";

const THINKING_EFFORT_OPTIONS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const MANAGED_OWNER_SUPERVISOR_ARG = "--internal-managed-owner-supervisor";
const MANAGED_OWNER_CHILD_TOKEN_ENV = "SKC_MANAGED_OWNER_CHILD_TOKEN";
const TMUX_OWNER_ISOLATION_ARG = "--internal-tmux-owner-isolation";

if (Bun.semver.order(Bun.version, MIN_BUN_VERSION) < 0) {
	process.stderr.write(
		formatBunRuntimeError({
			currentVersion: Bun.version,
			minVersion: MIN_BUN_VERSION,
			execPath: process.execPath,
		}),
	);
	process.exit(1);
}

process.title = APP_NAME;
const rootHelpFlags = ["--help", "-h", "help"];
const versionFlags = ["--version", "-v"];

export const commands: CommandEntry[] = [
	{ name: "codex-native-hook", load: () => import("./commands/codex-native-hook").then(m => m.default) },
	{ name: "state", load: () => import("./commands/state").then(m => m.default) },
	{ name: "setup", load: () => import("./commands/setup").then(m => m.default) },
	{ name: "skills", load: () => import("./commands/skills").then(m => m.default) },
	{ name: "session", load: () => import("./commands/session").then(m => m.default) },
	{ name: "harness", load: () => import("./commands/harness").then(m => m.default) },
	{ name: "coordinator", load: () => import("./commands/coordinator").then(m => m.default) },
	{ name: "octo", load: () => import("./commands/octo").then(m => m.default) },
	{ name: "voyage", load: () => import("./commands/voyage").then(m => m.default) },
	{ name: "gc", load: () => import("./commands/gc").then(m => m.default) },
	{ name: "blueprint", load: () => import("./commands/blueprint").then(m => m.default) },
	{ name: "config", load: () => import("./commands/config").then(m => m.default) },
	{ name: "stats", load: () => import("./commands/stats").then(m => m.default) },
	{ name: "notify", load: () => import("./commands/notify").then(m => m.default) },
	{
		name: "sdk",
		load: () => import("./commands/sdk").then(m => m.default),
		dispatch: (argv, context) =>
			import("./commands/sdk-help").then(m =>
				m.dispatchSdkCommand(argv, context, () => import("./commands/sdk").then(mod => mod.default)),
			),
	},
	{ name: "daemon", load: () => import("./commands/daemon").then(m => m.default) },
	{ name: "serve", load: () => import("./commands/serve").then(m => m.default) },
	{ name: "web-search", aliases: ["q"], load: () => import("./commands/web-search").then(m => m.default) },
	{ name: "local-provider", load: () => import("./commands/local-provider").then(m => m.default) },
	{ name: "mcp-serve", load: () => import("./commands/mcp-serve").then(m => m.default) },
	{ name: "mcp", load: () => import("./commands/mcp").then(m => m.default) },
	{
		name: "contribute-pr",
		aliases: ["contribution-prep"],
		load: () => import("./commands/contribution-prep").then(m => m.default),
	},
	{ name: "sonar", load: () => import("./commands/sonar").then(m => m.default) },
	{ name: "migrate", load: () => import("./commands/migrate").then(m => m.default) },
	{ name: "lab", load: () => import("./commands/lab").then(m => m.default) },
	{ name: "night", load: () => import("./commands/night").then(m => m.default) },
	{ name: "update", load: () => import("./commands/update").then(m => m.default) },
	{ name: "auth", load: () => import("./commands/auth").then(m => m.default) },
	{ name: "antigravity", load: () => import("./commands/antigravity").then(m => m.default) },
	{ name: "read", load: () => import("./commands/read").then(m => m.default) },
	{ name: "plugin", load: () => import("./commands/plugin").then(m => m.default) },
	{ name: "completion", load: () => import("./commands/completion").then(m => m.default) },
	{ name: "launch", load: () => import("./commands/launch").then(m => m.default) },
	{ name: "telegram", load: () => import("./commands/telegram").then(m => m.default) },
	{ name: "computer", load: () => import("./commands/computer").then(m => m.default) },
];

async function showHelp(config: CliConfig): Promise<void> {
	const { renderRootHelp } = await import("@sayknow-cli/utils/cli");
	const { getExtraHelpText } = await import("./cli/fast-help");
	renderRootHelp(config);
	const extra = getExtraHelpText();
	if (extra.trim().length > 0) {
		process.stdout.write(`\n${extra}\n`);
	}
}

async function installRuntimeGlobals(): Promise<void> {
	await import("@sayknow-cli/utils/postmortem");
	// fetch() deliberately stays on HTTP/1.1. Bun's HTTP/2 client (per-request
	// `protocol: "http2"`) wedges a pooled connection while uploading large
	// request bodies (~300KB): every later request on it waits forever for
	// response headers. Do not re-enable HTTP/2 without re-running that probe.
	const { warnIfMacOSNoFileLimitTooLow } = await import("./cli/nofile-limit");
	warnIfMacOSNoFileLimitTooLow();

	// Secondary in-process scrub of the macOS malloc-stack-logging vars. The real
	// boundary is the darwin re-exec guard at the top of runCli(): Bun snapshots the
	// spawn-default environment at startup, so deleting these here does NOT clean the
	// env children inherit by default — it only tidies `process.env` for code that
	// reads it directly. Kept as belt-and-braces for the rare re-exec-unavailable
	// fallback; managed spawns already use filterProcessEnv and the native PTY lane
	// strips them independently.
	for (const name of Object.keys(process.env)) {
		if (isMacOSMallocStackLoggingEnvName(name)) delete process.env[name];
	}
}

function isStatsHelpFastPath(argv: string[]): boolean {
	return argv[0] === "stats" && (argv.includes("--help") || argv.includes("-h"));
}

function showStatsFastHelp(): void {
	process.stdout.write(`Usage: ${APP_NAME} stats [options]

View usage statistics

Options:
  -p, --port <number>   Port for the dashboard server (default: 3847)
  -j, --json            Output stats as JSON
  -s, --summary         Print summary to console
  -h, --help            Show this help
`);
}

export function interactiveBootstrapText(
	argv: readonly string[],
	stdinIsTTY = process.stdin.isTTY,
	stdoutIsTTY = process.stdout.isTTY,
): string | undefined {
	if (!stdinIsTTY || !stdoutIsTTY || argv[0] !== "launch") return undefined;
	for (let index = 1; index < argv.length; index++) {
		const arg = argv[index];
		if (
			arg === "--print" ||
			arg?.startsWith("--print=") ||
			arg === "-p" ||
			arg === "--export" ||
			arg?.startsWith("--export=") ||
			arg === "--list-models" ||
			arg?.startsWith("--list-models=") ||
			arg === "--mode" ||
			arg?.startsWith("--mode=") ||
			arg === "--help" ||
			arg?.startsWith("--help=") ||
			arg === "-h" ||
			arg === "--version" ||
			arg?.startsWith("--version=") ||
			arg === "-v"
		)
			return undefined;
	}
	return "\u001b[?25h\u001b[38;5;45mSKC\u001b[0m warming workspace\r\n\r\n> ";
}

function isNotifyDaemonInternalFastPath(argv: string[]): boolean {
	return argv[0] === "notify" && argv[1] === "daemon-internal";
}

async function runNotifyDaemonInternalFastPath(argv: string[]): Promise<void> {
	const { parseNotifyArgs, runNotifyCommand } = await import("./cli/notify-cli");
	const cmd = parseNotifyArgs(argv);
	if (cmd?.action !== "daemon-internal") {
		throw new Error("invalid notify daemon-internal fast path");
	}
	await runNotifyCommand(cmd);
}

function isChatDaemonInternalFastPath(argv: string[]): boolean {
	return argv[0] === "daemon" && (argv[1] === "discord-internal" || argv[1] === "slack-internal");
}

async function runChatDaemonInternalFastPath(argv: string[]): Promise<void> {
	const action = argv[1];
	if (action !== "discord-internal" && action !== "slack-internal") {
		throw new Error("invalid chat daemon internal fast path");
	}
	const { runChatDaemonInternal } = await import("./sdk/bus/chat-daemon-cli");
	await runChatDaemonInternal(action === "discord-internal" ? "discord" : "slack", argv.slice(2));
}

type MemoryGuardNativeSmokeLoad = () => Record<string, unknown>;
type WindowsJobMemoryProbeResult = Record<string, unknown> & { kind: string };
type MemoryGuardNativeSmokeReceipt = {
	api: "memory_guard_windows_job_probe_v1";
	source: "skc_natives";
	result: WindowsJobMemoryProbeResult;
};

export function isMemoryGuardNativeSmokeFastPath(argv: readonly string[]): boolean {
	return (
		argv.length === 3 && argv[0] === "internal" && argv[1] === "memory-guard-native-smoke" && argv[2] === "--json"
	);
}

function parseWindowsJobMemoryProbeResult(value: unknown): WindowsJobMemoryProbeResult {
	if (!value || typeof value !== "object") {
		throw new Error("memory-guard-native-smoke: native probe returned a non-object result");
	}
	const result = value as Record<string, unknown>;
	if (typeof result.kind !== "string") {
		throw new Error("memory-guard-native-smoke: native probe result is missing a string kind tag");
	}
	return result as WindowsJobMemoryProbeResult;
}

export async function runMemoryGuardNativeSmokeFastPath(
	options: { loadNative?: MemoryGuardNativeSmokeLoad; writeStdout?: (text: string) => void } = {},
): Promise<void> {
	const loadNative = options.loadNative ?? (await import("@sayknow-cli/natives/loader-state")).loadNative;
	const probe = loadNative().probeWindowsJobMemory;
	if (typeof probe !== "function") {
		throw new Error("memory-guard-native-smoke: probeWindowsJobMemory export missing from native addon");
	}
	const receipt: MemoryGuardNativeSmokeReceipt = {
		api: "memory_guard_windows_job_probe_v1",
		source: "skc_natives",
		result: parseWindowsJobMemoryProbeResult((probe as () => unknown)()),
	};
	(options.writeStdout ?? (text => process.stdout.write(text)))(`${JSON.stringify(receipt)}\n`);
}

function rootFixtureArg(argv: string[]): { present: boolean; id: string | undefined } {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		// Stop at the first subcommand token so a `--fixture` flag belonging to a
		// subcommand never hijacks the root fast-path into fixture-report mode.
		if (isSubcommand(arg)) return { present: false, id: undefined };
		if (arg === "--fixture") return { present: true, id: argv[i + 1] };
	}
	return { present: false, id: undefined };
}

function hasRootFastFlag(argv: string[], flags: readonly string[]): boolean {
	for (const arg of argv) {
		if (isSubcommand(arg)) return false;
		if (flags.includes(arg)) return true;
	}
	return false;
}

function hasRootHelpFlag(argv: string[]): boolean {
	return hasRootFastFlag(argv, rootHelpFlags);
}

function hasRootVersionFlag(argv: string[]): boolean {
	return hasRootFastFlag(argv, versionFlags);
}

export class RootHelpCommand extends Command {
	static description = "Sayknow-CLI: an AI coding assistant";
	static hidden = true;
	static args = {
		messages: Args.string({
			description: "Messages to send (prefix files with @)",
			required: false,
			multiple: true,
		}),
	};
	static flags = {
		model: Flags.string({ description: 'Model to use (fuzzy match: "opus", "gpt-5.2", or "openai/gpt-5.2")' }),
		smol: Flags.string({ description: "Smol/fast model for lightweight tasks (or SKC_SMOL_MODEL env)" }),
		slow: Flags.string({ description: "Slow/reasoning model for thorough analysis (or SKC_SLOW_MODEL env)" }),
		plan: Flags.string({ description: "Plan model for architectural planning (or SKC_PLAN_MODEL env)" }),
		mpreset: Flags.string({ description: "Model profile preset to activate for this session" }),
		default: Flags.boolean({ description: "Persist --mpreset as the default model profile" }),
		provider: Flags.string({ description: "Provider to use (legacy; prefer --model)" }),
		"api-key": Flags.string({ description: "API key (defaults to env vars)" }),
		credential: Flags.string({
			description:
				"Stored credential selector: email:<addr>, id:<n>, account:<id>, project:<id>, org:<organization id or name>, or provider/email:<addr>",
		}),
		"system-prompt": Flags.string({ description: "System prompt (default: coding assistant prompt)" }),
		"append-system-prompt": Flags.string({ description: "Append text or file contents to the system prompt" }),
		"mcp-config": Flags.string({ description: "Tools-only MCP config file (absolute path)" }),
		"allow-home": Flags.boolean({ description: "Allow starting in ~ without auto-switching to a temp dir" }),
		mode: Flags.string({
			description: "Output mode: text (default), json, or acp",
			options: ["text", "json", "acp"],
		}),
		print: Flags.boolean({ char: "p", description: "Non-interactive mode: process prompt and exit" }),
		continue: Flags.boolean({ char: "c", description: "Continue previous session" }),
		resume: Flags.string({ char: "r", description: "Resume a session (by ID prefix, path, or picker if omitted)" }),
		"session-dir": Flags.string({ description: "Directory for session storage and lookup" }),
		"no-session": Flags.boolean({ description: "Don't save session (ephemeral)" }),
		models: Flags.string({ description: "Comma-separated model patterns for Alt+N cycling" }),
		"no-tools": Flags.boolean({ description: "Disable all built-in tools" }),
		"no-lsp": Flags.boolean({ description: "Disable LSP tools, formatting, and diagnostics" }),
		"no-pty": Flags.boolean({ description: "Disable PTY-based interactive bash execution" }),
		tmux: Flags.boolean({ description: "Launch interactive startup inside tmux" }),
		tools: Flags.string({ description: "Comma-separated list of tools to enable (default: all)" }),
		thinking: Flags.string({
			description: `Set thinking level: ${THINKING_EFFORT_OPTIONS.join(", ")}`,
			options: [...THINKING_EFFORT_OPTIONS],
		}),
		hook: Flags.string({ description: "Load a hook/extension file (can be used multiple times)", multiple: true }),
		extension: Flags.string({
			char: "e",
			description: "Load an extension file (can be used multiple times)",
			multiple: true,
		}),
		"no-extensions": Flags.boolean({ description: "Disable extension discovery (explicit -e paths still work)" }),
		"no-skills": Flags.boolean({ description: "Disable skills discovery and loading" }),
		skills: Flags.string({ description: "Comma-separated glob patterns to filter skills (e.g., git-*,docker)" }),
		"no-rules": Flags.boolean({ description: "Disable rules discovery and loading" }),
		export: Flags.string({ description: "Export session file to HTML and exit" }),
		"list-models": Flags.string({ description: "List available models (with optional fuzzy search)" }),
		"no-title": Flags.boolean({ description: "Disable title auto-generation" }),
	};
	static examples = [
		`# Interactive mode\n  ${APP_NAME}`,
		`# Interactive mode with initial prompt\n  ${APP_NAME} "List all .ts files in src/"`,
		`# Include files in initial message\n  ${APP_NAME} @prompt.md @image.png "What color is the sky?"`,
		`# Non-interactive mode (process and exit)\n  ${APP_NAME} -p "List all .ts files in src/"`,
		`# Continue previous session\n  ${APP_NAME} --continue "What did we discuss?"`,
		`# Launch in a sibling git worktree\n  ${APP_NAME} --worktree`,
		`# Use different model (fuzzy matching)\n  ${APP_NAME} --model opus "Help me refactor this code"`,
		`# Limit model cycling to specific models\n  ${APP_NAME} --models claude-sonnet,claude-haiku,gpt-4o`,
		`# Pin a stored credential for this session\n  ${APP_NAME} --credential email:me@example.com`,
		`# Activate a model profile for this session\n  ${APP_NAME} --mpreset codex-medium`,
		`# Persist a model profile as the default\n  ${APP_NAME} --mpreset opencodego --default`,
		`# Export a session file to HTML\n  ${APP_NAME} --export ~/.skc/agent/sessions/--path--/session.jsonl`,
	];
	static strict = false;
	async run(): Promise<void> {}
}

/**
 * Determine whether argv[0] is a known subcommand name.
 * If not, the entire argv is treated as args to the default "launch" command.
 */
function isSubcommand(first: string | undefined): boolean {
	if (!first || first.startsWith("-") || first.startsWith("@")) return false;
	return commands.some(e => e.name === first || e.aliases?.includes(first));
}

/**
 * Smoke-test entry. Spawns the stats sync worker and the browser tab worker, then verifies their protocol.
 *
 * Purpose: catch silent compiled-worker load regressions (issues #1011,
 * #1027, and #2598). Neither `--version` nor `stats --summary` spawns both
 * worker entries on a fresh install. This probe proves each bundled worker
 * module resolves and evaluates; the tab-worker probe also completes its
 * bootstrap/closed protocol without launching a browser. Wired into
 * `scripts/install-tests/run-ci.sh` so binary / source-link / tarball installs
 * exercise it on every CI run.
 */
async function runSmokeTest(): Promise<void> {
	const { smokeTestSyncWorker } = await import("@sayknow-cli/stats");
	await smokeTestSyncWorker();
	// Prove the embedded native addon extracts and the new perf exports resolve in
	// the COMPILED single binary (dev runs only load the on-disk .node). Loading the
	// natives module triggers loadNative()/embedded extraction; calling each new
	// export confirms the symbols are present in the shipped binary.
	const { h06FormatHashLines, h02ScoreSequenceFuzzy, h01FindBestFuzzyMatch } = await import("@sayknow-cli/natives");
	const hashed = h06FormatHashLines("a\nb", 1);
	if (hashed.split("\n").length !== 2) {
		throw new Error(`smoke-test: h06FormatHashLines returned unexpected output: ${JSON.stringify(hashed)}`);
	}
	if (typeof h02ScoreSequenceFuzzy !== "function" || typeof h01FindBestFuzzyMatch !== "function") {
		throw new Error("smoke-test: native fuzzy exports missing from embedded addon");
	}
	const { smokeTestTabWorker } = await import("./tools/browser/tab-worker-smoke");
	await smokeTestTabWorker();
	process.stdout.write("smoke-test: ok\n");
}

/** Normalize the sole `skc resume` alias into the value-less launch intent. */
export function normalizeResumeAlias(argv: readonly string[]): string[] {
	return argv.length === 1 && argv[0] === "resume" ? ["--resume"] : [...argv];
}

function routeLegacyRootArgv(argv: readonly string[]): string[] | undefined {
	if (argv[0] === "coordinator-mcp") return ["mcp-serve", "coordinator", ...argv.slice(1)];
	return undefined;
}

/** Apply the same default-launch routing used by runCli after root fast paths. */
export function routeRootArgv(argv: readonly string[]): string[] {
	const normalizedArgv = normalizeResumeAlias(argv);
	const legacyArgv = routeLegacyRootArgv(normalizedArgv);
	if (legacyArgv) return legacyArgv;
	const first = normalizedArgv[0];
	return first === "--help" || first === "-h" || first === "--version" || first === "-v" || first === "help"
		? normalizedArgv
		: isSubcommand(first)
			? normalizedArgv
			: ["launch", ...normalizedArgv];
}

/** Run the CLI with the given argv (no `process.argv` prefix). */
export async function runCli(argv: string[]): Promise<void> {
	// Ahead of the re-exec below: its child runs with the isolation flags and would look protected.
	const entry = process.argv[1];
	if (entry && isUnisolatedLauncher(entry)) {
		const isolation = await isolateInstalledLauncher(entry);
		if (isolation === "failed" && (argv[0] === "--version" || argv[0] === "-v"))
			process.stderr.write(
				"Warning: skc could not protect its launcher, so a bunfig.toml in the folder you start it from can run code. " +
					"Install skc as your own user instead of root, or use the standalone binary, before you open untrusted repositories.\n",
			);
	}
	// macOS malloc-env launch boundary. Re-exec once with a scrubbed environment
	// BEFORE any fast path or other subprocess spawn, so the startup env snapshot Bun hands
	// to every child lane (Bun.spawn defaults, node:child_process, native PTY, tmux
	// owner, plugin installs, subagents) is clean. This runs ahead of the
	// tmux-owner-isolation and notify-daemon fast paths so those lanes execute inside
	// the already-scrubbed process too. The cheap inline predicate keeps the common
	// (uncontaminated / non-darwin) path free of extra module loads; the guard module
	// (SKC_MALLOC_ENV_REEXEC) loads only when a re-exec is due.
	if (
		process.platform === "darwin" &&
		process.env.SKC_MALLOC_ENV_REEXEC === undefined &&
		Object.keys(process.env).some(isMacOSMallocStackLoggingEnvName)
	) {
		const { reexecWithScrubbedMallocEnv } = await import("./cli/malloc-env-guard");
		const code = await reexecWithScrubbedMallocEnv();
		if (code !== null) {
			process.exitCode = code;
			return;
		}
		// Re-exec could not be spawned; fall through and run in this process.
	}
	if (isMemoryGuardNativeSmokeFastPath(argv)) {
		await runMemoryGuardNativeSmokeFastPath();
		return;
	}
	if (argv.length === 1 && argv[0] === TMUX_OWNER_ISOLATION_ARG) {
		const { runTmuxOwnerIsolationCliFromStdin } = await import("./skc-runtime/tmux-owner-isolation-cli");
		await runTmuxOwnerIsolationCliFromStdin();
		return;
	}
	if (argv.length === 1 && argv[0] === MANAGED_OWNER_SUPERVISOR_ARG) {
		const { runManagedOwnerSupervisor } = await import("./skc-runtime/managed-owner-supervisor");
		await runManagedOwnerSupervisor();
		return;
	}
	if (process.env[MANAGED_OWNER_CHILD_TOKEN_ENV] !== undefined) {
		const { admitManagedOwnerBeforeCli, completeManagedOwnerRecovery } = await import(
			"./skc-runtime/managed-owner-admission"
		);
		const admission = await admitManagedOwnerBeforeCli();
		if (admission.kind === "blocked") return;
		if (admission.kind === "recovery") {
			await completeManagedOwnerRecovery(admission.context);
			return;
		}
	}
	if (isNotifyDaemonInternalFastPath(argv)) {
		await runNotifyDaemonInternalFastPath(argv);
		return;
	}
	if (isChatDaemonInternalFastPath(argv)) {
		await runChatDaemonInternalFastPath(argv);
		return;
	}
	if (argv[0] === "--smoke-test") {
		await runSmokeTest();
		return;
	}
	const fixtureArg = rootFixtureArg(argv);
	if (fixtureArg.present) {
		const id = fixtureArg.id;
		if (!id || id.startsWith("-")) {
			process.stderr.write(`${APP_NAME} --fixture requires a fixture id\n`);
			process.exitCode = 1;
			return;
		}
		const { runFixtureReport } = await import("./cli/fixture-report");
		process.exitCode = await runFixtureReport(id);
		return;
	}
	const normalizedArgv = normalizeResumeAlias(argv);
	const legacyArgv = routeLegacyRootArgv(normalizedArgv);
	if (!legacyArgv && hasRootHelpFlag(normalizedArgv)) {
		const { renderRootHelp } = await import("@sayknow-cli/utils/cli");
		const { getExtraHelpText } = await import("./cli/fast-help");
		renderRootHelp({ bin: APP_NAME, version: VERSION, commands: new Map([["launch", RootHelpCommand]]) });
		const extra = getExtraHelpText();
		if (extra.trim().length > 0) {
			process.stdout.write(`\n${extra}\n`);
		}
		return;
	}
	if (!legacyArgv && hasRootVersionFlag(normalizedArgv)) {
		process.stdout.write(`${APP_NAME}/${VERSION}\n`);
		return;
	}
	const runArgv = legacyArgv ?? routeRootArgv(normalizedArgv);
	if (isStatsHelpFastPath(runArgv)) {
		showStatsFastHelp();
		return;
	}
	const bootstrap = interactiveBootstrapText(runArgv);
	if (bootstrap) process.stdout.write(bootstrap);
	await installRuntimeGlobals();
	return run({ bin: APP_NAME, version: VERSION, argv: runArgv, commands, help: showHelp });
}

if (import.meta.main) {
	await runCli(process.argv.slice(2));
}
