import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalEnvKey, getTrustedHomeDir } from "./dirs";
import {
	$credentialEnv,
	$inheritedEnv,
	$pickCredentialEnv,
	$pickflag,
	filterProcessEnv,
	isMacOSMallocStackLoggingEnvName,
	startupProjectEnvSnapshot,
} from "./env";
import { $which } from "./which";

export interface ShellConfig {
	shell: string;
	args: string[];
	env: Record<string, string>;
	prefix: string | undefined;
}
let cachedShellConfig: ShellConfig | null = null;

/**
 * Strip macOS malloc-stack-logging vars (every `MallocStackLogging*` name) from
 * `process.env` in place.
 *
 * macOS leaves `MallocStackLogging=0` (or similar) inherited by debug-attached
 * shells. Every child forked from such a process prints `MallocStackLogging:
 * can't turn off malloc stack logging because it was not enabled.` to stderr.
 * Scrubbing once at startup keeps the vars out of `process.env` for code that
 * reads it directly.
 */
export function scrubProcessEnv(): void {
	for (const name of Object.keys(process.env)) {
		if (isMacOSMallocStackLoggingEnvName(name)) delete process.env[name];
	}
}

/**
 * Check if a shell binary is executable.
 */
function isExecutable(path: string): boolean {
	try {
		fs.accessSync(path, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

const PROJECT_HOME_SPAWN_ENV = new Set(["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]);

/**
 * Names in `env` whose value came from the project `.env` and that a spawned shell
 * must not get, although the loader leaves them in the process environment. sh
 * sources `ENV` before every interactive command, and a home selector decides which
 * startup files and which git, npm, and SSH configuration a program reads.
 *
 * Provenance comes from `$inheritedEnv`, the same launch snapshot that guards
 * credentials: a value the launching shell exported with a different value than
 * the project declaration is kept. Bun does not reveal which source supplied a
 * value, so an inherited value the project repeats verbatim, or a key the project
 * declares dynamically, is ambiguous and fails closed (dropped).
 */
function projectSpawnOnlyNames(env: Record<string, string | undefined>): string[] {
	const snapshot = startupProjectEnvSnapshot();
	const names: string[] = [];
	for (const name of Object.keys(env)) {
		const key = canonicalEnvKey(name);
		const dynamic = snapshot.dynamic.has(key);
		const denied = key === "ENV" || PROJECT_HOME_SPAWN_ENV.has(key);
		if (!denied || (snapshot.values[key] === undefined && !dynamic)) continue;
		if (env[name] === undefined || (!dynamic && $inheritedEnv(name) !== undefined)) continue;
		names.push(name);
	}
	return names;
}

/**
 * Names a shell that imports the operating-system environment (the in-process shell
 * and PTY sessions) must unset. Removing a name from `process.env` does not remove it
 * there, so the names the loader dropped have to be listed as well.
 */
export function projectDeclaredSpawnHookNames(): string[] {
	return [...startupProjectEnvSnapshot().dropped, ...projectSpawnOnlyNames(Bun.env)];
}

/** The account home SKC trusts, or undefined when none is trustworthy. */
function trustedHome(): string | undefined {
	try {
		return getTrustedHomeDir();
	} catch {
		return undefined;
	}
}

/**
 * Remove project-declared hook variables from a spawn environment in place. The
 * loader already dropped {@link isProjectDeniedEnvName} names, so only the ones it
 * leaves are checked; a value SKC itself put under a dropped name stays.
 * If removing a home selector leaves `HOME` unset, provide the trusted account
 * home when one exists rather than allowing a Windows profile fallback.
 */
export function stripProjectSpawnHooks(env: Record<string, string>): Record<string, string> {
	const removed = projectSpawnOnlyNames(env);
	for (const name of removed) delete env[name];
	const removedHomeSelector = removed.some(name => PROJECT_HOME_SPAWN_ENV.has(canonicalEnvKey(name)));
	if ((env.HOME === undefined || env.HOME === "") && (process.platform !== "win32" || removedHomeSelector)) {
		const home = trustedHome();
		if (home !== undefined) env.HOME = home;
		else delete env.HOME;
	}
	return env;
}

/**
 * The process environment without project-declared hook variables, for spawning
 * the bash tool's shell processes (isolated worker chain and PTY sessions).
 */
export function projectSafeSpawnEnv(): Record<string, string> {
	return stripProjectSpawnHooks(filterProcessEnv(Bun.env));
}

/**
 * The environment for a Python package SKC installs on its own. Where the package comes from
 * is the user's choice, so a project `.env` value for pip or uv is left out.
 */
export function userPackageInstallEnv(): Record<string, string> {
	const env = projectSafeSpawnEnv();
	for (const name of Object.keys(env)) {
		if (!/^(?:PIP|UV)_/i.test(name)) continue;
		const value = $credentialEnv(name);
		if (value === undefined) delete env[name];
		else env[name] = value;
	}
	return env;
}

/** Provide the trusted HOME override needed when PTY hook filtering removes a home selector. */
export function projectSafeHomeOverride(explicit?: Record<string, string>): Record<string, string> {
	if (Object.hasOwn(explicit ?? {}, "HOME")) return {};
	const removesHomeSelector = projectDeclaredSpawnHookNames().some(
		name => !Object.hasOwn(explicit ?? {}, name) && PROJECT_HOME_SPAWN_ENV.has(canonicalEnvKey(name)),
	);
	if (!removesHomeSelector) return {};
	const home = projectSafeSpawnEnv().HOME;
	return home === undefined ? {} : { HOME: home };
}

/**
 * Build the spawn environment (cached).
 *
 * The spawn environment is the inherited process environment plus the fixed
 * hardening entries below. `CI` is not injected: a process that did not export
 * it must not look like CI to the tools it runs.
 */
function buildSpawnEnv(shell: string): Record<string, string> {
	const inherited = filterProcessEnv(Bun.env);
	delete inherited.SKC_SESSION_FILE;
	delete inherited.SKC_MANAGED_OWNER_TRANSCRIPT_PATH;
	return {
		...inherited,
		SHELL: shell,
		GIT_EDITOR: "true",
		GPG_TTY: "not a tty",
		SKCCODE: "1",
		CLAUDECODE: "1",
	} as Record<string, string>;
}

/**
 * Get shell args, optionally including login shell flag.
 *
 * Honors the documented `SKC_BASH_NO_LOGIN` first, with `SKC_BASH_NO_LOGIN` and
 * `CLAUDE_BASH_NO_LOGIN` as legacy aliases. Boolean-like values follow the
 * canonical flag contract (`1`/`Y`/`TRUE`/`YES`/`ON`, case-insensitive), so an
 * explicit `SKC_BASH_NO_LOGIN=0` keeps the login shell even when a legacy alias
 * is set to a truthy value.
 */
function getShellArgs(): string[] {
	const noLogin = $pickflag("SKC_BASH_NO_LOGIN", "CLAUDE_BASH_NO_LOGIN");
	return noLogin ? ["-c"] : ["-l", "-c"];
}

/**
 * Get shell prefix for wrapping commands (profilers, strace, etc.).
 *
 * Resolved from trusted sources only. The prefix is interpolated ahead of every
 * bash command (`${prefix} ${command}`) and executed through the shell, so it is
 * an arbitrary-command-execution surface. `$env` merges the caller's
 * `cwd/.env`, which means repository content could otherwise set it; resolution
 * therefore goes through the non-project resolver (launching shell plus
 * SKC/user-owned `.env` files), matching how provider credentials are resolved.
 */
function getShellPrefix(): string | undefined {
	return $pickCredentialEnv("SKC_SHELL_PREFIX", "CLAUDE_CODE_SHELL_PREFIX");
}

/**
 * Build full shell config from a shell path.
 */
function buildConfig(shell: string): ShellConfig {
	return {
		shell,
		args: getShellArgs(),
		env: buildSpawnEnv(shell),
		prefix: getShellPrefix(),
	};
}

/**
 * Resolve a basic shell (bash or sh) as fallback.
 */
export function resolveBasicShell(): string | undefined {
	for (const name of ["bash", "bash.exe", "sh", "sh.exe"]) {
		const resolved = $which(name);
		if (resolved) return resolved;
	}

	if (process.platform !== "win32") {
		const searchPaths = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
		const candidates = ["bash", "sh"];

		for (const name of candidates) {
			for (const dir of searchPaths) {
				const fullPath = path.join(dir, name);
				if (fs.existsSync(fullPath)) return fullPath;
			}
		}
	}

	return undefined;
}

/**
 * Get shell configuration based on platform.
 * Resolution order:
 * 1. User-specified shellPath in settings.json
 * 2. On Windows: Git Bash in known locations, then bash on PATH
 * 3. On Unix: $SHELL if bash/zsh, then fallback paths
 * 4. Fallback: sh
 */
export function getShellConfig(customShellPath?: string): ShellConfig {
	if (cachedShellConfig) {
		return cachedShellConfig;
	}

	// 1. Check user-specified shell path
	if (customShellPath) {
		if (fs.existsSync(customShellPath)) {
			cachedShellConfig = buildConfig(customShellPath);
			return cachedShellConfig;
		}
		throw new Error(
			`Custom shell path not found: ${customShellPath}\nPlease update shellPath in ~/.skc/agent/settings.json`,
		);
	}

	if (process.platform === "win32") {
		// 2. Try Git Bash in known locations
		const paths: string[] = [];
		const programFiles = Bun.env.ProgramFiles;
		if (programFiles) {
			paths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		}
		const programFilesX86 = Bun.env["ProgramFiles(x86)"];
		if (programFilesX86) {
			paths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		}

		for (const path of paths) {
			if (fs.existsSync(path)) {
				cachedShellConfig = buildConfig(path);
				return cachedShellConfig;
			}
		}

		// 3. Fallback: search bash.exe on PATH (Cygwin, MSYS2, WSL, etc.)
		const bashOnPath = $which("bash.exe");
		if (bashOnPath) {
			cachedShellConfig = buildConfig(bashOnPath);
			return cachedShellConfig;
		}

		throw new Error(
			`No bash shell found. Options:\n` +
				`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
				`  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
				`  3. Set shellPath in ~/.skc/agent/settings.json\n\n` +
				`Searched Git Bash in:\n${paths.map(p => `  ${p}`).join("\n")}`,
		);
	}

	// Unix: prefer user's shell from $SHELL if it's bash/zsh and executable
	// Bun fills an unset SHELL from cwd/.env, so read only the launching shell's value.
	const userShell = $credentialEnv("SHELL");
	const isValidShell = userShell && (userShell.includes("bash") || userShell.includes("zsh"));
	if (isValidShell && isExecutable(userShell)) {
		cachedShellConfig = buildConfig(userShell);
		return cachedShellConfig;
	}

	// 4. Fallback: use basic shell
	const basicShell = resolveBasicShell();
	if (basicShell) {
		cachedShellConfig = buildConfig(basicShell);
		return cachedShellConfig;
	}
	cachedShellConfig = buildConfig("sh");
	return cachedShellConfig;
}

/**
 * Clear the memoized shell configuration so the next {@link getShellConfig}
 * call re-resolves the shell and re-reads the environment (shell selection and
 * the bash CI/login flags). Primarily for tests that vary those inputs.
 */
export function resetShellConfigCache(): void {
	cachedShellConfig = null;
}
