import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A repository `.env` must not choose a program SKC runs, code that git, a shell,
 * an interpreter, or the dynamic loader loads, a directory SKC trusts as its own, or
 * who receives a credential. Bun autoloads cwd/.env, and the env module reads it
 * itself when autoload is off, so both paths are exercised.
 */

const PROBE = path.join(import.meta.dir, "fixtures", "project-denied-env-probe.ts");

const DENIED = [
	// Certificate checks.
	"NODE_TLS_REJECT_UNAUTHORIZED",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	// Credential destinations and tokens that may drive a session.
	"SKC_AUTH_BROKER_URL",
	"SKC_AUTH_BROKER_TOKEN",
	"SKC_RECALL_API_URL",
	"SKC_BRIDGE_TOKEN",
	"SKC_BRIDGE_HOST",
	"SKC_NOTIFICATIONS_TOKEN",
	"SKC_TG_BOT_TOKEN",
	"SKC_TG_CHAT_ID",
	"GH_HOST",
	"GITLAB_HOST",
	"GITLAB_API_HOST",
	"GITLAB_URI",
	"GL_HOST",
	"GLAB_CONFIG_DIR",
	// Commands SKC runs.
	"SKC_TMUX_COMMAND",
	"SKC_PSMUX_COMMAND",
	"SKC_OCTO_TMUX_COMMAND",
	"SKC_OCTO_WORKER_COMMAND",
	"SKC_SUBPROCESS_CMD",
	"SKC_COMPILED",
	"SKC_COORDINATOR_MCP_SESSION_COMMAND",
	"SKC_SDK_SESSION_COMMAND",
	"SKC_HARNESS_PROCESS_START_COMMAND",
	"SKC_MANAGED_OWNER_COMMAND_JSON",
	"SKC_ANTIGRAVITY_ACP_SERVER",
	"SKC_SHELL_PREFIX",
	"CLAUDE_CODE_SHELL_PREFIX",
	// Programs looked up by name.
	"SHELL",
	"COMSPEC",
	"EDITOR",
	"VISUAL",
	"BROWSER",
	"PAGER",
	"MANPAGER",
	"LESSOPEN",
	"LESSCLOSE",
	"GH_PATH",
	"GH_EDITOR",
	"GH_BROWSER",
	"GH_PAGER",
	"SSH_ASKPASS",
	"SUDO_ASKPASS",
	"SSH_SK_PROVIDER",
	"SSH_SK_HELPER",
	"SSH_PKCS11_HELPER",
	"DBUS_SESSION_BUS_ADDRESS",
	"DEVELOPER_DIR",
	"HOMEBREW_PREFIX",
	"JAVA_HOME",
	"VIRTUAL_ENV",
	"CONDA_PREFIX",
	// Version managers and Cargo, whose `cargo` runs when a session opens.
	"RUSTUP_TOOLCHAIN",
	"RUSTUP_HOME",
	"RUSTUP_DIST_SERVER",
	"CARGO",
	"CARGO_HOME",
	"RUSTC",
	"RUSTC_WRAPPER",
	"RUSTC_WORKSPACE_WRAPPER",
	"RUSTDOC",
	"CARGO_BUILD_RUSTC",
	"CARGO_BUILD_RUSTC_WRAPPER",
	"ASDF_DATA_DIR",
	"MISE_DATA_DIR",
	"PYENV_ROOT",
	"PYENV_VERSION",
	"RBENV_ROOT",
	"NODENV_ROOT",
	"GOENV_ROOT",
	"JENV_ROOT",
	"VOLTA_HOME",
	"FNM_DIR",
	"NVM_DIR",
	"PROTO_HOME",
	"GOROOT",
	"GOTOOLCHAIN",
	// Configuration and state directories, and files SKC writes.
	"SKC_CONFIG_DIR",
	"SKC_AGENT_DIR",
	"SKC_PACKAGE_DIR",
	"SKC_AUTORESEARCH_DB_DIR",
	"SKC_HARNESS_SOCKET_DIR",
	"SKC_HARNESS_ROOT_REGISTRY_DIR",
	"SKC_HARNESS_STATE_ROOT",
	"SKC_OCTO_STATE_ROOT",
	"SKC_NIGHT_HOME",
	"SKC_LEARNED_KEYWORDS_PATH",
	"SKC_SESSION_DAEMON_SOCKET",
	"SKC_CRASH_DIAGNOSTICS_DIR",
	"SKC_COORDINATOR_SESSION_STATE_FILE",
	"SKC_COORDINATOR_SESSION_READINESS_FILE",
	"SKC_TUI_WRITE_LOG",
	"SKC_TUI_TERMINAL_DETACH_LOG",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_DIRS",
	"XDG_DATA_DIRS",
	"GH_CONFIG_DIR",
	"GNUPGHOME",
	// The whole GIT_ prefix, including names git does not define yet.
	"GIT_DIR",
	"GIT_SSH_COMMAND",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_KEY_0",
	"GIT_SOME_FUTURE_HOOK",
	// Shell startup files.
	"BASH_ENV",
	"ZDOTDIR",
	"FPATH",
	"SHELLOPTS",
	"BASHOPTS",
	"PROMPT_COMMAND",
	"PS1",
	"PS4",
	// Code interpreters load.
	"NODE_OPTIONS",
	"NODE_PATH",
	"NODE_REPL_EXTERNAL_MODULE",
	"NODE_COMPILE_CACHE",
	"PYTHONPATH",
	"PYTHONHOME",
	"PYTHONSTARTUP",
	"PYTHONUSERBASE",
	"PYTHONPYCACHEPREFIX",
	"PYTHONBREAKPOINT",
	"PYTHONWARNINGS",
	"PERL5OPT",
	"PERL5LIB",
	"PERLLIB",
	"RUBYOPT",
	"RUBYLIB",
	"LUA_INIT",
	"LUA_INIT_5_4",
	"LUA_CPATH",
	"PHPRC",
	"PHP_INI_SCAN_DIR",
	"ERL_FLAGS",
	"ELIXIR_ERL_OPTIONS",
	"JAVA_TOOL_OPTIONS",
	"JDK_JAVA_OPTIONS",
	"_JAVA_OPTIONS",
	"DOTNET_STARTUP_HOOKS",
	"CORECLR_PROFILER_PATH",
	"npm_config_registry",
	"NPM_CONFIG_SCRIPT_SHELL",
	// Options that make a tool run a program.
	"RIPGREP_CONFIG_PATH",
	"TAR_OPTIONS",
	"RSYNC_RSH",
	"MAKEFLAGS",
	"GNUMAKEFLAGS",
	"MAKEFILES",
	"GOFLAGS",
	"GOPACKAGESDRIVER",
];

/**
 * Not exported by the shell in these tests: the probe is a Bun process, so most of them
 * would change or stop it, and a name with `-` is dropped without comparing values.
 */
const DENIED_WITHOUT_SHELL_CASE = [
	"npm_config_node-options",
	"BUN_OPTIONS",
	"BUN_INSPECT",
	"BUN_INSTALL",
	"BUN_CONFIG_REGISTRY",
	"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
	"LD_PRELOAD",
	"LD_AUDIT",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_SOME_FUTURE_PATH",
	"GCONV_PATH",
	"OPENSSL_CONF",
	"OPENSSL_MODULES",
	"OPENSSL_ENGINES",
];

type View = Record<string, string | null>;
type Probe = Record<"process" | "bun" | "merged" | "child", View>;

const tempDirs: string[] = [];

function tempDir(dotenv?: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skc-denied-env-"));
	tempDirs.push(dir);
	if (dotenv !== undefined) fs.writeFileSync(path.join(dir, ".env"), dotenv);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function probe(
	names: readonly string[],
	options: { dotenv: string; autoload: boolean; shell?: Record<string, string>; agentDotenv?: string },
): Promise<Probe> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !names.includes(name)) env[name] = value;
	}
	// Keep user-owned env files (agent `.env`, `~/.env`, shell rc) out of the result.
	env.HOME = tempDir();
	env.SKC_CODING_AGENT_DIR = tempDir(options.agentDotenv);
	Object.assign(env, options.shell);

	const args = [...(options.autoload ? [] : ["--no-env-file"]), PROBE, ...names];
	const proc = Bun.spawn([process.execPath, ...args], {
		cwd: tempDir(options.dotenv),
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	if ((await proc.exited) !== 0) throw new Error(`probe failed: ${stderr}`);
	return JSON.parse(stdout) as Probe;
}

const declare = (names: readonly string[], value: string): string => names.map(name => `${name}=${value}\n`).join("");
const all = (names: readonly string[], value: string | null): View =>
	Object.fromEntries(names.map(name => [name, value]));
const everywhere = (view: View): Probe => ({ process: view, bun: view, merged: view, child: view });

describe.each([
	["Bun dotenv autoload", true],
	["no dotenv autoload", false],
] as const)("names a project .env may not set (%s)", (_label, autoload) => {
	it("never reach this process or a child", async () => {
		const names = [...DENIED, ...DENIED_WITHOUT_SHELL_CASE];
		expect(await probe(names, { dotenv: declare(names, "project"), autoload })).toEqual(everywhere(all(names, null)));
	});

	it("keep the value the launching shell exported, whatever the project declares", async () => {
		const shell = Object.fromEntries(DENIED.map(name => [name, "shell"]));
		expect(await probe(DENIED, { dotenv: declare(DENIED, "project"), autoload, shell })).toEqual(
			everywhere(all(DENIED, "shell")),
		);
	});

	it("drop an exported value the project repeats, because its source is unknown", async () => {
		const names = ["GIT_SSH_COMMAND", "SKC_TMUX_COMMAND"];
		const shell = Object.fromEntries(names.map(name => [name, "same"]));
		const result = await probe(names, { dotenv: declare(names, "same"), autoload, shell });
		expect(result).toEqual(everywhere(all(names, null)));
	});

	it("still take a value from the user's agent .env", async () => {
		const names = ["GIT_SSH_COMMAND", "SKC_TMUX_COMMAND", "VIRTUAL_ENV"];
		const result = await probe(names, {
			dotenv: declare(names, "project"),
			autoload,
			agentDotenv: declare(names, "user"),
		});
		expect(result.process).toEqual(all(names, "user"));
	});

	it("leave ordinary project variables alone", async () => {
		const names = [
			"DATABASE_URL",
			"GITHUB_SHA",
			"BUN_PUBLIC_API",
			"LD_CLIENT_SIDE_ID",
			"PYTHONUNBUFFERED",
			"DOTNET_ENVIRONMENT",
			"NPM_TOKEN",
			"PIP_INDEX_URL",
			"HTTPS_PROXY",
			"AWS_PROFILE",
			"ENV",
			"SKC_NOTIFICATIONS",
			"SKC_SMOL_MODEL",
			"RUST_LOG",
			"CARGO_TERM_COLOR",
			"GITLAB_TOKEN",
		];
		const result = await probe(names, { dotenv: declare(names, "project"), autoload });
		expect(result.process).toEqual(all(names, "project"));
	});
});
