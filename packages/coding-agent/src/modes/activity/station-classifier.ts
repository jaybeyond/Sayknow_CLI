/**
 * Pure classifier for the activity map side pane.
 *
 * Maps tool calls, bash commands, and Antigravity tool activities to a fixed
 * station plus a short display name. Nothing here performs I/O or keeps
 * arguments, paths, URLs, or command bodies: only the station id and a
 * validated `ActivityName` leave this module.
 */
import { sanitizeText } from "@sayknow-cli/utils";
import type { AntigravityToolActivity } from "../../antigravity/acp-runtime";
import { parseMCPToolName } from "../../runtime-mcp/tool-bridge";
import { isReadableUrlPath } from "../../tools/fetch";

export type StationId =
	| "you"
	| "model"
	| "files"
	| "shell"
	| "network"
	| "browser"
	| "memory"
	| "agents"
	| "skills"
	| "hooks";

/** Fixed English proper names (never translated, at most 7 cells, ASCII). */
export const STATION_LABELS: Readonly<Record<StationId, string>> = {
	you: "You",
	model: "Model",
	files: "Files",
	shell: "Shell",
	network: "Network",
	browser: "Browser",
	memory: "Memory",
	agents: "Agents",
	skills: "Skills",
	hooks: "Hooks",
};

declare const activityNameBrand: unique symbol;

/** Display-safe name: from `toActivityName`, `toModelName`, the MCP label builder here, or a fixed ASCII literal in the classifier or ledger that matches `ACTIVITY_NAME_PATTERN`. */
export type ActivityName = string & { readonly [activityNameBrand]: true };

const ACTIVITY_NAME_PATTERN = /^[A-Za-z0-9_.+:@-]{1,32}$/;

/**
 * Normalize an untrusted name for display. Anything outside the strict pattern
 * becomes `fallback`, so arguments, paths, and free text never reach the ledger.
 */
// ponytail: CJK or spaced names (rule names, custom types) fall back to the generic label; widen the pattern if users need them.
export function toActivityName(raw: string | undefined, fallback: string): ActivityName {
	if (raw !== undefined) {
		const clean = sanitizeText(raw).trim();
		if (ACTIVITY_NAME_PATTERN.test(clean)) return clean as ActivityName;
	}
	return fallback as ActivityName;
}

// Same character set as names, longer limit: Bedrock IDs reach 50 characters.
const MODEL_NAME_PATTERN = /^[A-Za-z0-9_.+:@-]{1,64}$/;
// Reject credential-shaped userinfo (`user:pass@host`) which otherwise matches `MODEL_NAME_PATTERN`.
const MODEL_USERINFO_PATTERN = /:[^@]*@/;

/**
 * Normalize a model ID for `◆` rows: the part after the last `/` or `\` of the
 * raw ID, or `model` when that part falls outside the pattern (fail-closed like
 * names). Split before any sanitizing: stripping an escape sequence first could
 * swallow a separator and join the previous segment into the name. URL
 * authorities without a path (`https://u:p@host`) and userinfo strings
 * (`u:p@host`) are rejected so credentials never reach the display.
 */
export function toModelName(raw: string): ActivityName {
	const sep = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
	const schemeIdx = raw.indexOf("://");
	if (schemeIdx !== -1 && sep <= schemeIdx + 2) {
		return "model" as ActivityName;
	}
	const last = sanitizeText(raw.slice(sep + 1)).trim();
	if (!MODEL_NAME_PATTERN.test(last) || MODEL_USERINFO_PATTERN.test(last)) {
		return "model" as ActivityName;
	}
	return last as ActivityName;
}

export interface StationActivity {
	readonly station: StationId;
	readonly name: ActivityName;
}

const TOOL_STATIONS: ReadonlyMap<string, StationId> = new Map<string, StationId>([
	["ask", "you"],
	["todo_write", "you"],
	["mission", "you"],
	["resolve", "you"],
	["report_finding", "you"],
	["read", "files"],
	["edit", "files"],
	["write", "files"],
	["find", "files"],
	["search", "files"],
	["ast_grep", "files"],
	["ast_edit", "files"],
	["locate", "files"],
	["lsp", "files"],
	["bash", "shell"],
	["eval", "shell"],
	["debug", "shell"],
	["bisect", "shell"],
	["reverse_engineer", "shell"],
	["calc", "shell"],
	["render_mermaid", "shell"],
	["recipe", "shell"],
	["job", "shell"],
	["monitor", "shell"],
	["cron", "shell"],
	["web_search", "network"],
	["ssh", "network"],
	["github", "network"],
	["gitlab", "network"],
	["telegram_send", "network"],
	["generate_image", "network"],
	["browser", "browser"],
	["computer", "browser"],
	["checkpoint", "memory"],
	["rewind", "memory"],
	["task", "agents"],
	["subagent", "agents"],
	["irc", "agents"],
	["yield", "agents"],
	["skill", "skills"],
	["search_tool_bm25", "skills"],
	["skill_discovery", "skills"],
]);

const SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;

function schemeOf(target: string | undefined): string | undefined {
	return target === undefined ? undefined : SCHEME_PATTERN.exec(target)?.[1]?.toLowerCase();
}

/** First target path/URL of a path-taking tool. Read only for its scheme prefix and dropped. */
function targetOf(args: unknown): string | undefined {
	if (typeof args !== "object" || args === null) return undefined;
	const record = args as Record<string, unknown>;
	if (typeof record.path === "string") return record.path;
	if (Array.isArray(record.paths) && typeof record.paths[0] === "string") return record.paths[0];
	return undefined;
}

function schemeStation(toolName: string, args: unknown): StationId | undefined {
	if (toolName !== "read" && toolName !== "write" && toolName !== "edit" && toolName !== "search") return undefined;
	const target = targetOf(args);
	const scheme = schemeOf(target);
	if (scheme === "memory") return "memory";
	if (toolName !== "read" || target === undefined) return undefined;
	if (scheme === "skill") return "skills";
	if (scheme === "agent") return "agents";
	if (isReadableUrlPath(target)) return "network";
	return undefined;
}

/** Classify one SKC tool call. `args` is inspected for scheme/command only, never kept. */
export function classifyToolCall(toolName: string, args: unknown): StationActivity {
	if (toolName === "bash") {
		const command = typeof args === "object" && args !== null ? (args as Record<string, unknown>).command : undefined;
		if (typeof command === "string") return classifyBashCommand(command);
		return { station: "shell", name: "bash" as ActivityName };
	}
	const name = toActivityName(toolName, "tool");
	const station = TOOL_STATIONS.get(toolName);
	if (station !== undefined) return { station: schemeStation(toolName, args) ?? station, name };
	if (toolName.startsWith("mcp__")) {
		const parsed = parseMCPToolName(toolName);
		if (!parsed) return { station: "network", name };
		// The only `/` path: both halves are validated names on their own.
		const label = `${toActivityName(parsed.serverName, "mcp")}/${toActivityName(parsed.toolName, "tool")}`;
		return { station: "network", name: label as ActivityName };
	}
	return { station: "hooks", name };
}

// ---------------------------------------------------------------------------
// Bash classification
// ---------------------------------------------------------------------------

// ponytail: name-based heuristic over a tiny quote-aware scanner. Commands held in variables and
// PowerShell land in Shell. Upgrade path: export command names from the natives brush parser.

const MAX_SCAN_CHARS = 4096;
const MAX_DEPTH = 4;
const MAX_SEGMENTS = 64;

const NETWORK_COMMANDS: ReadonlySet<string> = new Set([
	"curl",
	"wget",
	"gh",
	"glab",
	"ssh",
	"scp",
	"sftp",
	"rsync",
	"nc",
	"telnet",
	"ftp",
	"ping",
	"dig",
	"nslookup",
	"aws",
	"gcloud",
	"az",
	"kubectl",
]);

const NETWORK_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
	const pkg = new Set(["install", "i", "ci", "add", "publish", "update"]);
	const container = new Set(["pull", "push", "login"]);
	return new Map<string, ReadonlySet<string>>([
		["git", new Set(["push", "pull", "fetch", "clone", "ls-remote"])],
		["npm", pkg],
		["pnpm", pkg],
		["yarn", pkg],
		["bun", pkg],
		["pip", new Set(["install", "download"])],
		["pip3", new Set(["install", "download"])],
		["cargo", new Set(["install", "publish", "fetch"])],
		["docker", container],
		["podman", container],
		["brew", new Set(["install", "update", "upgrade"])],
		["go", new Set(["get", "install"])],
	]);
})();

const FILE_COMMANDS: ReadonlySet<string> = new Set([
	"cat",
	"head",
	"tail",
	"less",
	"grep",
	"rg",
	"ls",
	"tree",
	"stat",
	"wc",
	"file",
	"du",
	"mv",
	"cp",
	"rm",
	"mkdir",
	"rmdir",
	"touch",
	"ln",
	"chmod",
	"chown",
	"sed",
	"awk",
	"tee",
	"sort",
	"uniq",
	"cut",
	"diff",
	"find",
]);

/**
 * Options of a wrapper command. Short options are letters; a bundle such as `-iu` is read
 * letter by letter, and an argument letter takes the rest of the word or the next word.
 * Any option outside the spec (including `command -v`, a lookup that runs nothing) might
 * swallow the next word, so the segment is reported under the wrapper's name rather than
 * guessing which word is the command.
 */
interface WrapperSpec {
	readonly flagLetters: string;
	readonly argLetters: string;
	readonly numericOption?: boolean;
	readonly longFlags?: readonly string[];
	readonly longArgs?: readonly string[];
}

const WRAPPERS: ReadonlyMap<string, WrapperSpec> = new Map<string, WrapperSpec>([
	[
		"sudo",
		{
			flagLetters: "AbBEHiKklnNPSsVv",
			argLetters: "acCDghpRrTtUu",
			longFlags: [
				"--askpass",
				"--background",
				"--bell",
				"--preserve-env",
				"--set-home",
				"--login",
				"--remove-timestamp",
				"--reset-timestamp",
				"--non-interactive",
				"--preserve-groups",
				"--stdin",
				"--shell",
				"--version",
				"--validate",
			],
			longArgs: [
				"--close-from",
				"--chroot",
				"--chdir",
				"--group",
				"--host",
				"--prompt",
				"--role",
				"--type",
				"--command-timeout",
				"--other-user",
				"--user",
			],
		},
	],
	[
		"env",
		{
			flagLetters: "i0v",
			argLetters: "aCPSu",
			longFlags: ["--ignore-environment", "--null", "--debug"],
			longArgs: ["--argv0", "--chdir", "--split-string", "--unset"],
		},
	],
	[
		"timeout",
		{
			flagLetters: "v",
			argLetters: "ks",
			longFlags: ["--foreground", "--preserve-status", "--verbose"],
			longArgs: ["--kill-after", "--signal"],
		},
	],
	["nohup", { flagLetters: "", argLetters: "" }],
	[
		"xargs",
		{
			flagLetters: "0iloprtx",
			argLetters: "adEILJnPRsS",
			longFlags: ["--null", "--interactive", "--no-run-if-empty", "--verbose", "--exit", "--open-tty"],
			longArgs: ["--arg-file", "--delimiter", "--max-args", "--max-chars", "--max-lines", "--max-procs"],
		},
	],
	[
		"time",
		{
			flagLetters: "apqv",
			argLetters: "fo",
			longFlags: ["--append", "--portability", "--quiet", "--verbose"],
			longArgs: ["--format", "--output"],
		},
	],
	["nice", { flagLetters: "", argLetters: "n", numericOption: true, longArgs: ["--adjustment"] }],
	["command", { flagLetters: "p", argLetters: "" }],
	["exec", { flagLetters: "cl", argLetters: "a" }],
]);

/**
 * A redirection word such as `2>/tmp/x`, `>>log`, `<in`, `&>out`, `{fd}>out`, `>|out`;
 * group 1 is the inline target. Longer operators come first so `<>` is not read as `<` + `>`.
 */
const REDIRECTION_PATTERN = /^(?:\d*|&|\{[A-Za-z_][A-Za-z0-9_]*\})(?:<<<|<>|<&|>&|>\||>>|<|>)(.*)$/;

const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const FIND_EXEC: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/**
 * Common commands whose names the feed may show besides the station sets above. Any other
 * command (a project script, a misread argument) is shown as `bash`, so a word the scanner
 * misreads can only ever surface as one of these well-known names.
 */
const OTHER_DISPLAYED_COMMANDS = [
	"eval",
	"echo",
	"printf",
	"cd",
	"pwd",
	"export",
	"source",
	"test",
	"true",
	"false",
	"sleep",
	"date",
	"which",
	"jq",
	"tar",
	"zip",
	"unzip",
	"gzip",
	"ps",
	"kill",
	"make",
	"cmake",
	"node",
	"npx",
	"bunx",
	"deno",
	"tsx",
	"tsc",
	"tsgo",
	"biome",
	"eslint",
	"prettier",
	"vitest",
	"jest",
	"python",
	"python3",
	"pytest",
	"uv",
	"ruby",
	"java",
	"gradle",
	"mvn",
	"rustc",
	"rustup",
	"swift",
	"xcodebuild",
	"dotnet",
	"php",
	"perl",
	"psql",
	"sqlite3",
	"tmux",
	"terraform",
	"helm",
	"skc",
];
const DISPLAYED_COMMANDS: ReadonlySet<string> = new Set([
	...NETWORK_COMMANDS,
	...NETWORK_SUBCOMMANDS.keys(),
	...FILE_COMMANDS,
	...WRAPPERS.keys(),
	...SHELLS,
	...OTHER_DISPLAYED_COMMANDS,
]);
const ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const NUMERIC_PATTERN = /^\d+(?:\.\d+)?[smhd]?$/;
const ARRAY_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\+?=$/;
/** Characters that make a skipped `(…)` value too rich to balance safely (see `skipParens`). */
const UNSAFE_IN_PARENS = "\\'\"#`";
/** A backslash-newline whose backslash is not itself escaped; group 1 keeps escaped pairs. */
const LINE_CONTINUATION = /(?<!\\)((?:\\\\)*)\\\n/g;
/**
 * Constructs the scanner does not model exactly: heredocs and here-strings, ANSI-C quotes,
 * line continuations, arrays, arithmetic (`((`, `$[`), process substitution, `case`,
 * `${…}` expansions, and any character outside printable ASCII, tab, and newline (CR,
 * Unicode blanks). A command that contains one still gets a station, but its name falls
 * back to `bash`. The scanner adds two more triggers it sees directly: a `(` glued to a word
 * (extended globs, function definitions) and a `{` / `}` word in argument position.
 */
const UNTRUSTED_NAME_PATTERN = /<<|\$'|\\\n|=\(|\(\(|[<>]\(|\$\{|\$\[|[^\x20-\x7e\t\n]|(?:^|[\s;&|(`])case\s/;

interface ScanBudget {
	segments: number;
	halted: boolean;
	/** Set when the input holds an UNTRUSTED_NAME_PATTERN construct or nests past MAX_DEPTH. */
	untrusted: boolean;
}

interface Scanner {
	readonly src: string;
	pos: number;
	readonly budget: ScanBudget;
	readonly segments: string[][];
}

/**
 * Split `src` into command segments (arrays of unquoted words). Linear in the
 * input; nesting deeper than MAX_DEPTH is scanned but not collected.
 */
function scanCommand(src: string, budget: ScanBudget): string[][] {
	let text = src.slice(0, MAX_SCAN_CHARS);
	if (UNTRUSTED_NAME_PATTERN.test(text)) budget.untrusted = true;
	if (text.includes("\\\n")) {
		// Bash drops backslash-newline (one not itself escaped) before it reads operators, so
		// `>\<NL>|` is `>|`. A heredoc body with a quoted delimiter keeps it, so reading stops at
		// the first `<<` (fail closed). ponytail: also dropped inside single quotes, where it only
		// changes text that is never a command name.
		text = text.replace(LINE_CONTINUATION, "$1");
		const heredoc = text.indexOf("<<");
		if (heredoc !== -1) text = text.slice(0, heredoc);
	}
	const scanner: Scanner = { src: text, pos: 0, budget, segments: [] };
	scanSequence(scanner, 1, undefined);
	return scanner.segments;
}

/**
 * Index just past the `)` matching the `(` at `open`. A value with quoting, escapes,
 * expansions, or comments (or no matching `)`) returns the end of `src`: the rest of the
 * command is not read, so a `)` the scanner misreads can never expose a later argument.
 * ponytail: plain `name=(a b)` and `$((i+1))` only; anything richer fails closed, at the
 * cost of not classifying commands after it.
 */
function skipParens(src: string, open: number): number {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		const c = src[i]!;
		if (c === "(") {
			// `<(…)` / `>(…)` hold commands whose own `)` (a case pattern) cannot be balanced here.
			if (src[i - 1] === "<" || src[i - 1] === ">") return src.length;
			depth += 1;
		} else if (c === ")" && --depth === 0) return i + 1;
		else if (UNSAFE_IN_PARENS.includes(c) || (c === "$" && !/[A-Za-z0-9_]/.test(src[i + 1] ?? ""))) {
			return src.length;
		}
	}
	return src.length;
}

function scanSequence(s: Scanner, depth: number, terminator: ")" | "`" | undefined): void {
	const { src } = s;
	const collect = depth <= MAX_DEPTH;
	if (!collect) s.budget.untrusted = true;
	let segment: string[] | undefined;
	let word = "";
	let wordStarted = false;
	let wordQuoted = false;
	let inDouble = false;
	let awaitingHeredoc = false;
	let heredocStrip = false;
	// Source positions of the last unquoted, unescaped `$` (not the second of `$$`), `>`, and
	// `<`, so `$'`, `$((`, `>|`, `>&`, and `<&` are recognised exactly where bash sees them.
	let dollarAt = -2;
	let greaterAt = -2;
	let lessAt = -2;
	const heredocs: { delimiter: string; strip: boolean }[] = [];

	const endSegment = (): void => {
		segment = undefined;
	};
	const finishWord = (): void => {
		if (!wordStarted) return;
		const value = word;
		const quoted = wordQuoted;
		word = "";
		wordStarted = false;
		wordQuoted = false;
		if (awaitingHeredoc) {
			awaitingHeredoc = false;
			heredocs.push({ delimiter: value, strip: heredocStrip });
			return;
		}
		if (!quoted && (value === "{" || value === "}")) {
			// A group brace in command position, or a plain `{` argument bash keeps as a word:
			// the scanner cannot tell which, so the name is not trusted.
			s.budget.untrusted = true;
			endSegment();
			return;
		}
		if (!collect || s.budget.halted) return;
		if (!segment) {
			if (s.budget.segments >= MAX_SEGMENTS) {
				s.budget.halted = true;
				return;
			}
			s.budget.segments += 1;
			segment = [];
			s.segments.push(segment);
		}
		segment.push(value);
	};
	const nested = (closer: ")" | "`"): void => {
		const inner: Scanner = { src, pos: s.pos, budget: s.budget, segments: s.segments };
		scanSequence(inner, depth + 1, closer);
		s.pos = inner.pos;
	};
	const skipHeredocBodies = (): void => {
		while (heredocs.length > 0 && s.pos < src.length) {
			const { delimiter, strip } = heredocs[0]!;
			let end = src.indexOf("\n", s.pos);
			if (end === -1) end = src.length;
			const line = src.slice(s.pos, end);
			s.pos = Math.min(end + 1, src.length);
			if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) heredocs.shift();
		}
		heredocs.length = 0;
	};

	while (s.pos < src.length && !s.budget.halted) {
		const c = src[s.pos]!;
		if (inDouble) {
			if (c === '"') {
				inDouble = false;
				s.pos += 1;
			} else if (c === "\\" && s.pos + 1 < src.length) {
				word += src[s.pos + 1];
				s.pos += 2;
			} else if (c === "$" && src[s.pos + 1] === "(" && src[s.pos + 2] === "(") {
				s.pos = skipParens(src, s.pos + 1);
			} else if (c === "$" && src[s.pos + 1] === "(") {
				s.pos += 2;
				nested(")");
			} else if (c === "`") {
				s.pos += 1;
				nested("`");
			} else {
				word += c;
				s.pos += 1;
			}
			continue;
		}
		if (terminator !== undefined && c === terminator) {
			s.pos += 1;
			finishWord();
			return;
		}
		switch (c) {
			case "'": {
				wordStarted = true;
				wordQuoted = true;
				// ANSI-C `$'…'` honours backslash escapes, so `\'` does not close it.
				const ansi = dollarAt === s.pos - 1;
				if (ansi) word = word.slice(0, -1);
				let end = s.pos + 1;
				while (end < src.length && src[end] !== "'") end += ansi && src[end] === "\\" ? 2 : 1;
				word += src.slice(s.pos + 1, Math.min(end, src.length));
				s.pos = end + 1;
				break;
			}
			case '"':
				wordStarted = true;
				wordQuoted = true;
				inDouble = true;
				s.pos += 1;
				break;
			case "\\":
				if (src[s.pos + 1] === "\n") {
					s.pos += 2;
				} else {
					wordStarted = true;
					word += src[s.pos + 1] ?? "";
					s.pos += 2;
				}
				break;
			case " ":
			case "\t":
			case "\r":
				finishWord();
				s.pos += 1;
				break;
			case "\n":
				finishWord();
				endSegment();
				s.pos += 1;
				skipHeredocBodies();
				break;
			case ";":
				finishWord();
				endSegment();
				s.pos += 1;
				break;
			case "|":
				// `>|` (noclobber) is a redirection, not a pipe.
				if (greaterAt === s.pos - 1) {
					word += c;
				} else {
					finishWord();
					endSegment();
				}
				s.pos += 1;
				break;
			case "&": {
				// `>&`, `<&`, and `&>` are redirections, not separators.
				if (greaterAt === s.pos - 1 || lessAt === s.pos - 1 || src[s.pos + 1] === ">") {
					wordStarted = true;
					word += c;
				} else {
					finishWord();
					endSegment();
				}
				s.pos += 1;
				break;
			}
			case "(": {
				const dollar = dollarAt === s.pos - 1;
				const arithmetic = src[s.pos + 1] === "(" && (word === "" || dollar);
				if (arithmetic || ARRAY_ASSIGNMENT_PATTERN.test(word)) {
					// `$((…))` / `((…))` arithmetic and `name=(…)` array values hold no commands: skip them.
					if (dollar) word = word.slice(0, -1);
					if (word === "") wordStarted = false;
					s.pos = skipParens(src, s.pos);
					break;
				}
				// A `(` glued to a word is an extended glob (`!(x)`, `@(a|b)`) or a function
				// definition, not a subshell: still scanned, but the name is not trusted.
				if (wordStarted && !/[$<>]$/.test(word)) s.budget.untrusted = true;
				// `$(`, `<(`, `>(` substitution or a subshell: drop the sigil and scan the inside.
				if (word.endsWith("$") || word.endsWith("<") || word.endsWith(">")) word = word.slice(0, -1);
				if (word === "") wordStarted = false;
				s.pos += 1;
				nested(")");
				break;
			}
			case ")":
				finishWord();
				endSegment();
				s.pos += 1;
				break;
			case "`":
				s.pos += 1;
				nested("`");
				break;
			case "#":
				if (!wordStarted) {
					const end = src.indexOf("\n", s.pos);
					s.pos = end === -1 ? src.length : end;
				} else {
					word += c;
					s.pos += 1;
				}
				break;
			case "<":
				if (src[s.pos + 1] === "<" && src[s.pos + 2] !== "<") {
					finishWord();
					s.pos += 2;
					heredocStrip = src[s.pos] === "-";
					if (heredocStrip) s.pos += 1;
					awaitingHeredoc = true;
				} else {
					// `<<<` is a here-string, not a heredoc: keep it whole so its second `<` is not re-read.
					const operator = src.startsWith("<<<", s.pos) ? "<<<" : c;
					wordStarted = true;
					word += operator;
					s.pos += operator.length;
					lessAt = s.pos - 1;
				}
				break;
			default:
				if (c === "$") dollarAt = dollarAt === s.pos - 1 ? -2 : s.pos;
				else if (c === ">") greaterAt = s.pos;
				wordStarted = true;
				word += c;
				s.pos += 1;
		}
	}
	finishWord();
}

type BashVerdict = "network" | "files" | "shell";

interface SegmentVerdict {
	readonly verdict: BashVerdict;
	readonly command: string;
}

function basename(word: string): string {
	const slash = word.lastIndexOf("/");
	return slash === -1 ? word : word.slice(slash + 1);
}

/** Index of the first word after `start` that is not an option, skipping option arguments listed in `withArg`. */
function firstOperand(words: readonly string[], start: number, withArg: ReadonlySet<string>): number {
	let i = start;
	while (i < words.length && words[i]!.startsWith("-")) {
		i += withArg.has(words[i]!) ? 2 : 1;
	}
	return i;
}

const GIT_OPTIONS_WITH_ARG: ReadonlySet<string> = new Set(["-C", "-c", "--git-dir", "--work-tree"]);
const NO_OPTIONS_WITH_ARG: ReadonlySet<string> = new Set();

/** Index of the first word at or after `i` that is neither a redirection nor its separate target. */
function skipRedirections(words: readonly string[], i: number): number {
	while (i < words.length) {
		const match = REDIRECTION_PATTERN.exec(words[i]!);
		if (!match) break;
		i += match[1] === "" ? 2 : 1;
	}
	return i;
}

/**
 * Words a wrapper option spans (1, or 2 when its argument is the next word), or `undefined`
 * when the spec cannot tell.
 */
function wrapperOptionWidth(spec: WrapperSpec, word: string): 1 | 2 | undefined {
	if (word.startsWith("--")) {
		const eq = word.indexOf("=");
		const name = eq === -1 ? word : word.slice(0, eq);
		if (spec.longArgs?.includes(name)) return eq === -1 ? 2 : 1;
		return eq === -1 && spec.longFlags?.includes(name) ? 1 : undefined;
	}
	if (spec.numericOption && /^-\d+$/.test(word)) return 1;
	for (let k = 1; k < word.length; k++) {
		const letter = word[k]!;
		if (spec.argLetters.includes(letter)) return k === word.length - 1 ? 2 : 1;
		if (!spec.flagLetters.includes(letter)) return undefined;
	}
	return 1;
}

/** The command part of a word with a glued redirection (`ls>/tmp/x`, `cat</in`, `ls&>out`). */
function commandWord(word: string): string {
	const cut = word.search(/[<>]/);
	return cut === -1 ? word : word.slice(0, cut).replace(/&$/, "");
}

function classifySegment(words: readonly string[], depth: number, budget: ScanBudget): SegmentVerdict | undefined {
	let i = skipRedirections(words, 0);
	while (i < words.length && ASSIGNMENT_PATTERN.test(words[i]!)) i = skipRedirections(words, i + 1);
	let lastWrapper: string | undefined;
	while (i < words.length) {
		const wrapper = basename(commandWord(words[i]!));
		const spec = WRAPPERS.get(wrapper);
		if (spec === undefined) break;
		lastWrapper = wrapper;
		i += 1;
		let optionsDone = false;
		while (i < words.length) {
			i = skipRedirections(words, i);
			const word = words[i];
			if (word === undefined) break;
			if (!optionsDone && word === "--") {
				optionsDone = true;
				i += 1;
			} else if (!optionsDone && word.startsWith("-")) {
				const width = wrapperOptionWidth(spec, word);
				if (width === undefined) return { verdict: "shell", command: wrapper };
				// A redirection between an option and its argument does not take the argument's place.
				i = width === 2 ? skipRedirections(words, i + 1) + 1 : i + 1;
			} else if (NUMERIC_PATTERN.test(word) || ASSIGNMENT_PATTERN.test(word)) {
				i += 1;
			} else {
				break;
			}
		}
	}
	i = skipRedirections(words, i);
	if (i >= words.length) return lastWrapper === undefined ? undefined : { verdict: "shell", command: lastWrapper };
	const command = basename(commandWord(words[i]!));
	const rest = words.slice(i + 1);

	if (SHELLS.has(command)) {
		// With `-c`, the script is the first word after the options (each `o`/`O` in a bundle
		// takes one argument). In `bash run.sh -c x`, `-c` follows the script file: an argument.
		let sawC = false;
		let j = 0;
		for (; j < rest.length; j++) {
			const word = rest[j]!;
			if (word === "--") {
				j += 1;
				break;
			}
			if (!/^[-+]/.test(word)) break;
			if (word === "--rcfile" || word === "--init-file") j += 1;
			else if (/^[-+][A-Za-z]+$/.test(word)) {
				if (word[0] === "-" && word.includes("c")) sawC = true;
				j += word.replace(/[^oO]/g, "").length;
			}
		}
		const script = sawC ? rest[j] : undefined;
		if (script !== undefined && depth < MAX_DEPTH) return classifyScript(script, depth + 1, budget, command);
		return { verdict: "shell", command };
	}
	if (command === "eval") {
		if (rest.length > 0 && depth < MAX_DEPTH) return classifyScript(rest.join(" "), depth + 1, budget, command);
		return { verdict: "shell", command };
	}
	if (command === "find") {
		const exec = rest.findIndex(word => FIND_EXEC.has(word));
		if (exec === -1) return { verdict: "files", command };
		return classifySegment(rest.slice(exec + 1), depth, budget) ?? { verdict: "shell", command };
	}
	if (NETWORK_COMMANDS.has(command)) return { verdict: "network", command };
	const subcommands = NETWORK_SUBCOMMANDS.get(command);
	if (subcommands !== undefined) {
		const operand = rest[firstOperand(rest, 0, command === "git" ? GIT_OPTIONS_WITH_ARG : NO_OPTIONS_WITH_ARG)];
		if (operand !== undefined && subcommands.has(operand)) return { verdict: "network", command };
		return { verdict: "shell", command };
	}
	if (FILE_COMMANDS.has(command)) return { verdict: "files", command };
	return { verdict: "shell", command };
}

/** Combine rule: any Network wins, Files only when every segment is file-only, else Shell. */
function classifyScript(script: string, depth: number, budget: ScanBudget, fallbackCommand: string): SegmentVerdict {
	const verdicts: SegmentVerdict[] = [];
	for (const words of scanCommand(script, budget)) {
		const verdict = classifySegment(words, depth, budget);
		if (verdict) verdicts.push(verdict);
	}
	const network = verdicts.find(v => v.verdict === "network");
	if (network) return network;
	if (verdicts.length > 0 && verdicts.every(v => v.verdict === "files")) return verdicts[0]!;
	const first = verdicts.find(v => v.verdict === "shell") ?? verdicts[0];
	return { verdict: "shell", command: first?.command ?? fallbackCommand };
}

/**
 * Classify a bash command line by command names. Scans at most 4096 chars,
 * nesting depth 4, and 64 segments; anything past a limit is ignored. Never throws.
 * The name is shown only for a command in DISPLAYED_COMMANDS and only when the command uses
 * no construct the scanner does not model exactly (UNTRUSTED_NAME_PATTERN, deep nesting);
 * otherwise it is `bash`. The station is classified either way.
 */
export function classifyBashCommand(command: string): StationActivity {
	const budget: ScanBudget = { segments: 0, halted: false, untrusted: false };
	const { verdict, command: name } = classifyScript(command, 1, budget, "bash");
	const shown = !budget.untrusted && DISPLAYED_COMMANDS.has(name) ? name : "bash";
	return { station: verdict, name: toActivityName(shown, "bash") };
}

// ---------------------------------------------------------------------------
// Antigravity activities
// ---------------------------------------------------------------------------

/** Literals emitted by `acp-runtime.ts` auto-review (pinned by the contract test). */
export const ANTIGRAVITY_AUTO_REVIEW_ALLOW_PREFIX = "Auto-reviewed allow: ";
export const ANTIGRAVITY_AUTO_REVIEW_DENY_PREFIX = "Auto-reviewed deny: ";

/** Call-id prefixes emitted by `mcp-bridge.ts` (pinned by the contract test). */
const BRIDGE_SEARCH_ID_PREFIX = "skc-acp-search-";
const BRIDGE_EXECUTE_ID_PREFIX = "skc-acp-exec-";
const BRIDGE_URL_ID_PREFIX = "skc-acp-url-";

// The tool name must be followed by `(` or end the title; `SKC:server:tool` style names fall to the kind row.
const BRIDGE_TITLE_PATTERN = /^SKC:([A-Za-z0-9_.-]+)(?:\((.*))?$/s;

const KIND_STATIONS: ReadonlyMap<string, StationId> = new Map<string, StationId>([
	["read", "files"],
	["search", "files"],
	["edit", "files"],
	["delete", "files"],
	["move", "files"],
	["execute", "shell"],
	["fetch", "network"],
	["think", "model"],
	["switch_mode", "model"],
	["mcp", "network"],
	["other", "hooks"],
]);

export type AntigravityActivityClass =
	| { readonly status: "ignored" }
	| { readonly status: "completed" | "failed"; readonly station: StationId; readonly name: ActivityName };

function internalUrlStation(detail: string | undefined): StationId {
	switch (schemeOf(detail?.trim())) {
		case "skill":
			return "skills";
		case "memory":
			return "memory";
		case "agent":
			return "agents";
		default:
			return "files";
	}
}

function classifyAntigravityTitle(toolCallId: string, title: string, kind: string | undefined): StationActivity {
	if (toolCallId.startsWith(BRIDGE_SEARCH_ID_PREFIX))
		return { station: "skills", name: "tool-search" as ActivityName };
	if (toolCallId.startsWith(BRIDGE_EXECUTE_ID_PREFIX)) return { station: "shell", name: "execute" as ActivityName };
	const match = BRIDGE_TITLE_PATTERN.exec(title);
	if (toolCallId.startsWith(BRIDGE_URL_ID_PREFIX)) {
		return { station: internalUrlStation(match?.[2]), name: "read" as ActivityName };
	}
	if (match) {
		const toolName = match[1]!;
		const detail = match[2]?.replace(/\)$/, "");
		const classified = classifyToolCall(toolName, undefined);
		// Titles are cut at 80 chars, so only the start of a bash command is seen.
		if (toolName === "bash" && detail) return { station: classifyBashCommand(detail).station, name: classified.name };
		return classified;
	}
	return { station: KIND_STATIONS.get(kind ?? "other") ?? "hooks", name: toActivityName(kind, "other") };
}

/**
 * Classify one finished Antigravity tool activity. The title is read for
 * classification only and never returned. Duplicate suppression per
 * `toolCallId` is the ledger's job.
 */
export function classifyAntigravityActivity(activity: AntigravityToolActivity): AntigravityActivityClass {
	const { title } = activity;
	if (title.startsWith(ANTIGRAVITY_AUTO_REVIEW_ALLOW_PREFIX)) return { status: "ignored" };
	if (title.startsWith(ANTIGRAVITY_AUTO_REVIEW_DENY_PREFIX)) {
		const { station } = classifyAntigravityTitle(
			activity.toolCallId,
			title.slice(ANTIGRAVITY_AUTO_REVIEW_DENY_PREFIX.length),
			activity.kind,
		);
		return { status: "failed", station, name: "denied" as ActivityName };
	}
	const { station, name } = classifyAntigravityTitle(activity.toolCallId, title, activity.kind);
	return { status: activity.status, station, name };
}
