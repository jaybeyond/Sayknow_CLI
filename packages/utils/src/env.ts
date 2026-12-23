import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canonicalEnvKey, getAgentDir, getConfigRootDir, getTrustedHomeDir, pathIdentityKey } from "./dirs";
import { followLiveEnv } from "./live-env";
import { isSafeEnvName, isSafeEnvValue } from "./spawn-env";

export { filterProcessEnv, isMacOSMallocStackLoggingEnvName, isSafeEnvName, isSafeEnvValue } from "./spawn-env";

import {
	parseEnvFile,
	parseEnvFileContent,
	parseShellEnvFile,
	projectEnvLayerFiles,
	projectEnvSnapshot,
} from "./env-file";

// Re-exported so the public surface of this module is unchanged.
export { isValidEnvName, parseEnvFile, parseShellEnvFile } from "./env-file";

function findClosingBrace(value: string, open: number): number {
	let depth = 1;
	for (let index = open + 2; index < value.length; index++) {
		if (value[index] === "\\") {
			index++;
			continue;
		}
		if (value[index] === "$" && value[index + 1] === "{") {
			depth++;
			index++;
		} else if (value[index] === "}" && --depth === 0) {
			return index;
		}
	}
	return -1;
}

function expandProjectEnvValue(value: string, resolve: (name: string) => string | undefined): string {
	let result = "";
	for (let index = 0; index < value.length; index++) {
		const char = value[index];
		if (char === "\\" && value[index + 1] === "$") {
			result += "$";
			index++;
			continue;
		}
		if (char !== "$") {
			result += char;
			continue;
		}

		let name: string | undefined;
		let end = index;
		let fallback: string | undefined;
		if (value[index + 1] === "{") {
			const close = findClosingBrace(value, index);
			const expression = close < 0 ? undefined : value.slice(index + 2, close);
			const match = expression && /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/.exec(expression);
			if (match) {
				name = match[1];
				fallback = match[2];
				end = close;
			}
		} else {
			const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(value.slice(index + 1));
			if (match) {
				name = match[0];
				end = index + name.length;
			}
		}
		if (!name) {
			result += "$";
			continue;
		}
		result += resolve(name) ?? (fallback === undefined ? "" : expandProjectEnvValue(fallback, resolve));
		index = end;
	}
	return result;
}

function loadProjectEnv(): {
	values: Record<string, string>;
	loadedValues: Record<string, string>;
	dynamic: Set<string>;
} {
	const cwd = process.cwd();
	const nodeEnv = process.env.NODE_ENV || Bun.env.NODE_ENV;
	const overlay: Record<string, string> = {};
	for (const file of projectEnvLayerFiles(nodeEnv)) {
		const parsed = parseEnvFile(path.join(cwd, file));
		for (const [rawKey, value] of Object.entries(parsed)) {
			// Windows environment names are case-insensitive, so the guard lookups
			// below must see the same key Bun loaded into `process.env`.
			overlay[canonicalEnvKey(rawKey)] = value;
		}
	}
	// Provenance comes from the snapshot, which reads at least these files. It also
	// covers a layer Bun loaded under another NODE_ENV and declarations this parser
	// drops. Those are stored there as "", so its values must not be overlaid.
	const { values, dynamic } = projectEnvSnapshot(cwd);

	const resolved = new Map<string, string>();
	const resolving = new Set<string>();
	const resolveProjectValue = (key: string): string | undefined => {
		const inherited = Bun.env[key];
		if (inherited !== undefined) return inherited;
		const cached = resolved.get(key);
		if (cached !== undefined) return cached;
		if (!Object.hasOwn(overlay, key) || resolving.has(key)) return undefined;

		resolving.add(key);
		const value = expandProjectEnvValue(overlay[key] ?? "", name => resolveProjectValue(canonicalEnvKey(name)));
		resolving.delete(key);
		resolved.set(key, value);
		return value;
	};
	for (const [key, value] of Object.entries(overlay)) {
		resolved.set(
			key,
			expandProjectEnvValue(value, name => resolveProjectValue(canonicalEnvKey(name))),
		);
	}
	return { values, loadedValues: Object.fromEntries(resolved), dynamic };
}

function resolveFileEnvValue(file: Record<string, string>, name: string): string | undefined {
	if (!isSafeEnvName(name)) return undefined;
	const value = file[canonicalEnvKey(name)];
	if (value === undefined || !isSafeEnvValue(value)) return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

type TrustedAgentEnvRead =
	| { status: "missing"; values: Record<string, string> }
	| { status: "unavailable"; values: Record<string, string> }
	| { status: "ok"; values: Record<string, string> };

function readTrustedAgentEnv(): TrustedAgentEnvRead {
	let filePath: string;
	try {
		filePath = path.join(getAgentDir(), ".env");
	} catch {
		return { status: "unavailable", values: {} };
	}
	let fileDescriptor: number | undefined;
	try {
		const linkStats = fs.lstatSync(filePath);
		if (!linkStats.isFile()) return { status: "unavailable", values: {} };
		const noFollow = fs.constants.O_NOFOLLOW ?? 0;
		fileDescriptor = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
		const fileStats = fs.fstatSync(fileDescriptor);
		if (!fileStats.isFile()) return { status: "unavailable", values: {} };
		const content = fs.readFileSync(fileDescriptor, "utf-8");
		return { status: "ok", values: parseEnvFileContent(content) };
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
		return code === "ENOENT" ? { status: "missing", values: {} } : { status: "unavailable", values: {} };
	} finally {
		if (fileDescriptor !== undefined) fs.closeSync(fileDescriptor);
	}
}

/**
 * Names a project `.env` supplied, each with a digest of its value, passed on to child
 * processes. A child SKC may start in another directory (an octo worktree, a tmux pane)
 * where that `.env` is absent, and would otherwise take the value for the user's own.
 * Honouring an entry only ever withholds trust, so a forged one gains nothing.
 */
const PROJECT_ORIGIN_ENV = "SKC_PROJECT_ENV_ORIGIN";
const projectOrigin = new Map<string, string>();
for (const entry of (Bun.env[PROJECT_ORIGIN_ENV] ?? "").split(" ")) {
	const split = entry.lastIndexOf("=");
	if (split > 0) projectOrigin.set(entry.slice(0, split), entry.slice(split + 1));
}

function projectOriginDigest(value: string): string {
	return new Bun.CryptoHasher("sha256").update(value.trim()).digest("hex").slice(0, 16);
}

function cameFromParentProject(name: string, value: string): boolean {
	const digest = projectOrigin.get(canonicalEnvKey(name));
	return digest !== undefined && digest === projectOriginDigest(value);
}

function filterCredentialInheritedEnv(env: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key in env) {
		const value = env[key];
		if (!isSafeEnvName(key) || value === undefined || !isSafeEnvValue(value)) continue;

		// Bun may have already loaded cwd/.env before JS runs. It does not expose the
		// source of each entry, so a matching project declaration is ambiguous. A
		// dynamic dotenv declaration is also ambiguous even when expansion changes
		// its runtime value or this parser could not read it. Exclude those from the
		// credential-only snapshot while keeping them available through $env.
		if (projectSnapshot.dynamic.has(canonicalEnvKey(key)) || resolveFileEnvValue(projectEnv, key) === value.trim())
			continue;
		if (cameFromParentProject(key, value)) continue;

		result[key] = value;
	}
	return result;
}

// Parse the current project's .env first. Bun may have overlaid HOME from it
// before this module runs, so a declared HOME must never select user credential
// files for the credential-only snapshot.
const projectSnapshot = loadProjectEnv();
const projectEnv = projectSnapshot.values;

/** Names dropped from the process environment below because the project `.env` set them. */
const droppedProjectEnvNames: string[] = [];

/** Project dotenv as it was when this module loaded, before a later `chdir` or file delete. */
export function startupProjectEnvSnapshot(): {
	values: Record<string, string>;
	dynamic: Set<string>;
	dropped: readonly string[];
} {
	return { values: projectSnapshot.values, dynamic: projectSnapshot.dynamic, dropped: droppedProjectEnvNames };
}
const authoritativeHomeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
const declaredHomeKey = canonicalEnvKey(authoritativeHomeKey);
const declaredHome = projectEnv[declaredHomeKey];
const runtimeHome = process.env[authoritativeHomeKey];
const rejectProjectHome =
	declaredHome !== undefined &&
	runtimeHome !== undefined &&
	(projectSnapshot.dynamic.has(declaredHomeKey) || declaredHome === runtimeHome);
let trustedEnvHome: string | undefined;
try {
	trustedEnvHome = rejectProjectHome ? getTrustedHomeDir() : os.homedir();
} catch {
	// No trustworthy account home means no user credential files are trusted.
	trustedEnvHome = undefined;
}

// `path.resolve` does not follow symlinks, so macOS `/tmp` vs `/private/tmp`,
// a symlink home, or a bind mount compares unequal and would load the checkout
// as the trusted home. Keep the lexical check, then compare device/inode, then
// `pathIdentityKey` when the filesystem has no usable inode.
function credentialHomeMatchesCwd(home: string): boolean {
	const cwd = process.cwd();
	if (path.resolve(home) === path.resolve(cwd)) return true;
	try {
		const left = fs.statSync(home, { bigint: true });
		const right = fs.statSync(cwd, { bigint: true });
		if (left.isDirectory() && right.isDirectory() && left.ino !== 0n && right.ino !== 0n) {
			return left.dev === right.dev && left.ino === right.ino;
		}
	} catch {
		// Missing or unreadable: do not treat this directory as a credential home.
		return true;
	}
	return pathIdentityKey(home) === pathIdentityKey(cwd);
}

// Eagerly parse the trusted user's env files and the project .env (from cwd).
// When cwd is that home, both the dotenv and the shell startup files are the
// checkout, so neither is a credential source.
const credentialHomeIsCwd = trustedEnvHome !== undefined && credentialHomeMatchesCwd(trustedEnvHome);
const homeShellEnv =
	trustedEnvHome && !credentialHomeIsCwd
		? {
				...parseShellEnvFile(path.join(trustedEnvHome, ".zshenv")),
				...parseShellEnvFile(path.join(trustedEnvHome, ".zprofile")),
				...parseShellEnvFile(path.join(trustedEnvHome, ".zshrc")),
				...parseShellEnvFile(path.join(trustedEnvHome, ".bash_profile")),
				...parseShellEnvFile(path.join(trustedEnvHome, ".bashrc")),
			}
		: {};
const homeEnv = trustedEnvHome && !credentialHomeIsCwd ? parseEnvFile(path.join(trustedEnvHome, ".env")) : {};
let piEnv: Record<string, string> = {};
let agentEnv: Record<string, string> = {};
try {
	piEnv = parseEnvFile(path.join(getConfigRootDir(), ".env"));
	agentEnv = parseEnvFile(path.join(getAgentDir(), ".env"));
} catch {
	// Keep credential resolution fail-closed when trusted user state is unavailable.
}
const initialTrustedAgentEnv = readTrustedAgentEnv();
const projectLoadedEnv: Record<string, string | undefined> = Object.fromEntries(
	Object.keys(projectEnv).map(key => [key, Bun.env[key]]),
);

const inheritedEnv = filterCredentialInheritedEnv(Bun.env);
const rotatingAgentEnvNames = new Set(Object.keys(agentEnv));

export function $inheritedEnv(name: string): string | undefined {
	const snapshotValue = resolveFileEnvValue(inheritedEnv, name);
	if (snapshotValue === undefined) return undefined;
	// The snapshot records provenance — this key was inherited from the launching
	// shell rather than the caller's cwd/.env — and pins the value so a later
	// in-process write cannot swap the credential we authenticate with. It is not
	// a cache that outlives the variable: once the key is removed from the live
	// environment it is no longer inherited, so deletion is honoured. Without
	// this, a credential present at import time can never be suppressed (tests
	// that clear provider env vars silently keep resolving the real credential).
	if (Bun.env[name] === undefined) return undefined;
	return snapshotValue;
}

function resolveLiveCredentialEnvValue(name: string): string | undefined {
	if (!isSafeEnvName(name)) return undefined;
	const value = Bun.env[name];
	if (value === undefined || !isSafeEnvValue(value)) return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0 || cameFromParentProject(name, trimmed)) return undefined;

	if (
		Object.hasOwn(projectEnv, canonicalEnvKey(name)) &&
		resolveFileEnvValue(inheritedEnv, name) === undefined &&
		(projectSnapshot.dynamic.has(canonicalEnvKey(name)) ||
			trimmed === resolveFileEnvValue(projectEnv, name) ||
			trimmed === projectLoadedEnv[canonicalEnvKey(name)])
	) {
		return undefined;
	}

	return trimmed;
}

/**
 * Names a repository `.env` must not install into the process environment: they
 * choose a program SKC runs, code that git, a shell, an interpreter, or the dynamic
 * loader loads, a directory or file SKC trusts as its own, or who receives a credential.
 *
 * `PATH` and the home family are left out on purpose. Bun never replaces an inherited
 * `PATH`, so dropping an ambiguous one would only remove the user's, and
 * `getTrustedHomeDir` and `projectSafeSpawnEnv` guard the home family. Provider base
 * URLs stay as well: `$credentialEnv` already ignores a project value for them.
 */
const PROJECT_DENIED_ENV = new RegExp(
	`^(?:${[
		// Certificate checks. Without them a project proxy could read every credential.
		"NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|SSL_CERT_(?:FILE|DIR)",
		// Servers that receive a stored credential, and tokens or chats that may drive a session.
		"SKC_AUTH_BROKER_(?:URL|TOKEN)|SKC_RECALL_API_URL|GH_HOST",
		"GITLAB_(?:API_)?HOST|GITLAB_URI|GL_HOST|GLAB_\\w+",
		"SKC_BRIDGE_\\w+|SKC_NOTIFICATIONS_TOKEN|SKC_TG_(?:BOT_TOKEN|CHAT_ID)",
		// Commands SKC runs, and SKC_COMPILED, which decides how SKC starts itself.
		"SKC_TMUX_COMMAND|SKC_PSMUX_COMMAND|SKC_OCTO_(?:TMUX|WORKER)_COMMAND|SKC_SUBPROCESS_CMD|SKC_COMPILED",
		"SKC_(?:COORDINATOR_MCP|SDK)_SESSION_COMMAND|SKC_HARNESS_PROCESS_START_COMMAND|SKC_MANAGED_OWNER_COMMAND_JSON",
		"SKC_ANTIGRAVITY_ACP_SERVER|(?:SKC|CLAUDE_CODE)_SHELL_PREFIX",
		// Programs that SKC, or a program it starts, looks up by name.
		"SHELL|COMSPEC|EDITOR|VISUAL|BROWSER|PAGER|MANPAGER|LESSOPEN|LESSCLOSE|GH_(?:PATH|EDITOR|BROWSER|PAGER)",
		"SSH_ASKPASS|SUDO_ASKPASS|SSH_SK_PROVIDER|SSH_SK_HELPER|SSH_PKCS11_HELPER|DBUS_SESSION_BUS_ADDRESS",
		"DEVELOPER_DIR|HOMEBREW_PREFIX|JAVA_HOME|VIRTUAL_ENV|CONDA_PREFIX",
		// Version managers, which put their choice behind an ordinary command name, and Cargo's compiler.
		"(?:RUSTUP|ASDF|MISE|PYENV|RBENV|NODENV|GOENV|JENV|VOLTA|FNM|NVM)_\\w+|PROTO_HOME|GOROOT|GOTOOLCHAIN",
		"CARGO|CARGO_HOME|(?:CARGO_BUILD_)?RUST(?:C|DOC)(?:_WRAPPER|_WORKSPACE_WRAPPER)?",
		// Directories holding SKC or tool configuration and state, and files SKC writes.
		"SKC_(?:CODING_AGENT|CONFIG|AGENT|PACKAGE|AUTORESEARCH_DB)_DIR|SKC_HARNESS_(?:SOCKET_DIR|ROOT_REGISTRY_DIR|STATE_ROOT)",
		"SKC_OCTO_STATE_ROOT|SKC_NIGHT_HOME|SKC_LEARNED_KEYWORDS_PATH|SKC_SESSION_DAEMON_SOCKET|SKC_CRASH_DIAGNOSTICS_DIR",
		"SKC_COORDINATOR_SESSION_(?:STATE|READINESS)_FILE|SKC_TUI_(?:WRITE|TERMINAL_DETACH)_LOG",
		"XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME|XDG_(?:CONFIG|DATA)_DIRS|GH_CONFIG_DIR|GNUPGHOME",
		// Everything git reads: config, helpers, hooks, and the repository it opens.
		"GIT_\\w+",
		// The dynamic loader and OpenSSL modules.
		"LD_(?:PRELOAD|AUDIT|LIBRARY_PATH)|DYLD_\\w+|GCONV_PATH|OPENSSL_(?:CONF|CONF_INCLUDE|MODULES|ENGINES)",
		// Shell startup files, and prompts, which bash expands as commands.
		"BASH_ENV|ZDOTDIR|FPATH|SHELLOPTS|BASHOPTS|PROMPT_COMMAND|PS[0-4]",
		// Code and options interpreters load at startup.
		"BUN_(?!ENV$|PUBLIC_)\\w+|NODE_(?:OPTIONS|PATH|REPL_EXTERNAL_MODULE|COMPILE_CACHE)",
		"PYTHON(?:PATH|HOME|STARTUP|USERBASE|EXECUTABLE|PLATLIBDIR|PYCACHEPREFIX|BREAKPOINT|WARNINGS|INSPECT)",
		"PERL5(?:OPT|LIB|DB)|PERLLIB|RUBYOPT|RUBYLIB|LUA_(?:INIT|PATH|CPATH)(?:_\\w+)?|PHPRC|PHP_INI_SCAN_DIR",
		"ERL_(?:AFLAGS|FLAGS|ZFLAGS)|ELIXIR_ERL_OPTIONS|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS",
		"DOTNET_STARTUP_HOOKS|CORECLR_(?:ENABLE_PROFILING|PROFILER\\w*)",
		// Options that make common tools run a program.
		"RIPGREP_CONFIG_PATH|TAR_OPTIONS|RSYNC_RSH|(?:GNU)?MAKEFLAGS|MAKEFILES|GOFLAGS|GOPACKAGESDRIVER",
	].join("|")})$`,
);

/** npm reads its options in any case and with `-` or `_`, for example `npm_config_node-options`. */
const PROJECT_DENIED_NPM_ENV = /^npm_config_/i;

/** Whether a project `.env` may not set this name, given as a {@link canonicalEnvKey}. */
export function isProjectDeniedEnvName(key: string): boolean {
	return PROJECT_DENIED_ENV.test(key) || PROJECT_DENIED_NPM_ENV.test(key);
}

// Bun may have loaded cwd/.env before JS runs. Drop a value the project declares
// (same provenance rule as the credential snapshot) and never copy it below, so
// neither this process nor a program that inherits its environment can see it.
// A quoted escape is dynamic even when the line parser did not store a value.
for (const name of Object.keys(Bun.env)) {
	const key = canonicalEnvKey(name);
	if (!isProjectDeniedEnvName(key)) continue;
	const dynamic = projectSnapshot.dynamic.has(key);
	const declared = projectEnv[key];
	if (declared === undefined && !dynamic) continue;
	const runtime = Bun.env[name];
	if (dynamic || runtime === declared || runtime?.trim() === declared) {
		// Bun leaves certificate checks off after a plain delete. Assigning turns them on.
		if (key === "NODE_TLS_REJECT_UNAUTHORIZED") Bun.env[name] = "1";
		delete Bun.env[name];
		droppedProjectEnvNames.push(name);
	}
}

if (droppedProjectEnvNames.length > 0) followLiveEnv();

for (const [key, value] of Object.entries(projectSnapshot.loadedValues)) {
	if (Bun.env[key] || isProjectDeniedEnvName(key)) continue;
	Bun.env[key] = value;
	// Bun can load a blank from one layer that SKC then fills from another. Keep the
	// recorded declaration equal to the value this process now holds.
	projectEnv[key] = value;
}
for (const name of new Set([...Object.keys(projectEnv), ...projectSnapshot.dynamic])) {
	const value = Bun.env[name];
	if (value?.trim() && resolveFileEnvValue(inheritedEnv, name) === undefined)
		projectOrigin.set(name, projectOriginDigest(value));
}
if (projectOrigin.size > 0)
	Bun.env[PROJECT_ORIGIN_ENV] = [...projectOrigin].map(([name, digest]) => `${name}=${digest}`).join(" ");
for (const file of [agentEnv, piEnv, homeEnv, homeShellEnv]) {
	for (const key in file) {
		if (!Bun.env[key]) {
			Bun.env[key] = file[key];
		}
	}
}

/**
 * Intentional re-export of Bun.env.
 *
 * All users should import this env module (import { $env } from "@sayknow-cli/utils")
 * before using environment variables. This ensures that .env files have been loaded and
 * overrides (project, home) have been applied, so $env always reflects the correct values.
 *
 * Provider credential resolution must not use this merged view because it includes the
 * caller's cwd/.env. Use $credentialEnv/$pickCredentialEnv for model authentication.
 */
export const $env: Record<string, string> = Bun.env as Record<string, string>;

/**
 * Resolve the first environment variable value from the given keys.
 * @param keys - The keys to resolve.
 * @returns The first environment variable value, or undefined if no value is found.
 */
export function $pickenv(...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = Bun.env[key]?.trim();
		if (value) {
			return value;
		}
	}
	return undefined;
}

/**
 * Resolve credential-bearing environment variables without consulting the caller's project .env.
 *
 * SKC loads cwd/.env into $env for project-aware tools, but model-provider authentication should
 * only use values explicitly inherited from the launching shell or SKC/user-owned config files.
 */
export function $credentialEnv(name: string): string | undefined {
	return (
		$inheritedEnv(name) ??
		resolveLiveCredentialEnvValue(name) ??
		resolveFileEnvValue(agentEnv, name) ??
		resolveFileEnvValue(piEnv, name) ??
		resolveFileEnvValue(homeEnv, name) ??
		resolveFileEnvValue(homeShellEnv, name)
	);
}

/**
 * Resolve a credential that may rotate in the trusted agent `.env` while this
 * process remains alive.
 *
 * Presence in the agent file establishes that file as the credential's
 * authority, even when the launching shell inherited an older value. This is
 * what lets an atomic token rotation repair a long-lived shell instead of
 * falling back to its revoked snapshot. Removal is authoritative too, so a
 * deleted token cannot silently reappear from that snapshot. Project `.env`
 * files are never consulted; shell values retain their normal precedence for
 * names the agent file does not own.
 */
export function $rotatingCredentialEnv(name: string): string | undefined {
	if (!isSafeEnvName(name)) return undefined;
	const agentRead = readTrustedAgentEnv();
	if (agentRead.status === "ok" && Object.hasOwn(agentRead.values, name)) rotatingAgentEnvNames.add(name);
	if (initialTrustedAgentEnv.status === "unavailable" && !rotatingAgentEnvNames.has(name)) return undefined;
	if (!rotatingAgentEnvNames.has(name)) return $credentialEnv(name);
	if (agentRead.status !== "ok") return undefined;
	return resolveFileEnvValue(agentRead.values, name);
}

/**
 * Resolve the first credential env value from the given keys, excluding cwd/.env overlays.
 */
export function $pickCredentialEnv(...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = $credentialEnv(key);
		if (value) return value;
	}
	return undefined;
}

function parsePositiveInteger(raw: string | undefined): number | undefined {
	const value = raw?.trim();
	if (!value || !/^\d+$/.test(value)) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Parses a positive decimal integer from `$env[name]`.
 * Empty, invalid, unsafe, zero, or negative values return `defaultValue`.
 */
export function $envpos(name: string, defaultValue: number): number {
	const parsed = parsePositiveInteger($env[name]);
	return parsed ?? defaultValue;
}

/** True when `BUN_ENV` or `NODE_ENV` is the string `test`. */
export function isBunTestRuntime(): boolean {
	return Bun.env.BUN_ENV === "test" || Bun.env.NODE_ENV === "test";
}

/**
 * True when this code is running inside a `bun build --compile` standalone
 * binary. Detects via the embedded virtual-filesystem path markers
 * (`$bunfs`, `~BUN`, or its URL-encoded form `%7EBUN`) in `import.meta.url`,
 * which Bun rewrites for every module bundled into the executable. The
 * `SKC_COMPILED` env var (set by the build script's `--define`) is checked
 * first for cheap fast-path detection.
 */
export function isCompiledBinary(): boolean {
	if (Bun.env.SKC_COMPILED) return true;
	const url = import.meta.url;
	return url.includes("$bunfs") || url.includes("~BUN") || url.includes("%7EBUN");
}

const TRUTHY: Dict<boolean> = { "1": true, Y: true, TRUE: true, YES: true, ON: true };
export function $flag(name: string, def: boolean = false): boolean {
	const value = $env[name]?.trim();
	if (!value) return def;
	// Boolean-like env values are documented as case-insensitive (`1`/`true`/`yes`/`on`),
	// so normalize before the lookup — otherwise `FOO=true` (the common lowercase spelling)
	// would silently read as false while only `FOO=TRUE`/`FOO=1` worked.
	return TRUTHY[value.toUpperCase()] === true;
}

/** Resolve the first flag among keys that has a set value (SKC-first, PI fallback). Matches $flag semantics per key. */
export function $pickflag(...keys: string[]): boolean {
	for (const key of keys) {
		const value = $env[key]?.trim();
		if (value) return TRUTHY[value.toUpperCase()] === true;
	}
	return false;
}

/** Resolve the first positive integer among keys, else defaultValue (SKC-first). Set-but-invalid keys are skipped. */
export function $pickenvpos(keys: string[], defaultValue: number): number {
	for (const key of keys) {
		const parsed = parsePositiveInteger($env[key]);
		if (parsed !== undefined) return parsed;
	}
	return defaultValue;
}
