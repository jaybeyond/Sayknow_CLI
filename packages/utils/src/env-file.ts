/**
 * Environment-file parsing primitives.
 *
 * Kept in a leaf module so both `env.ts` and `dirs.ts` can use them. `env.ts`
 * imports `dirs.ts`, so anything `dirs.ts` needs from the env layer has to live
 * below both of them.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isSafeEnvValue } from "./spawn-env";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A line Bun itself reads as a declaration: the key, then the text after its
 * separator. The line parser accepts more (`KEY:value`, or a key after a BOM or
 * no-break space), so a declaration only it can see must not hide an earlier one.
 */
const BUN_DECLARATION = /^[\t\v\f ]*(?:export[\t\v\f ]+)?([\w.-]+)[\t\v\f ]*(?:=|:(?=[\t\v\f ]))([\s\S]*)$/;

/** Bun trims bytes, so it can cut the last character of a value and leave this in its place. */
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd);

/**
 * Strict shell-identifier shape. Used for dotenv keys we accept into
 * `Bun.env` — those should be referenceable as `$NAME` from POSIX shells,
 * so we reject anything outside `[A-Za-z_][A-Za-z0-9_]*`.
 */
export function isValidEnvName(name: string): boolean {
	return ENV_NAME_RE.test(name);
}

function stripInlineShellComment(value: string): string {
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === "\\") {
			i++;
			continue;
		}
		if ((char === '"' || char === "'") && (!quote || quote === char)) {
			quote = quote ? undefined : char;
			continue;
		}
		if (char === "#" && !quote && (i === 0 || /\s/.test(value[i - 1] ?? ""))) {
			return value.slice(0, i).trimEnd();
		}
	}
	return value.trimEnd();
}

/**
 * Strips an unquoted trailing `# comment` the way Bun's dotenv loader does.
 * Outside quotes, `#` starts a comment even after a backslash (`a\#b` loads
 * as `a\`). A backslash before a quote does not open a quoted span
 * (`a\"b#c` loads as `a\"b`). Inside quotes, a backslash skips the next byte,
 * so `#` and the closer stay in the value. Shell files use
 * `stripInlineShellComment`, whose POSIX rule requires whitespace before `#`.
 */
function stripInlineDotenvComment(value: string): string {
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		const next = value[i + 1];
		if (!quote && char === "\\" && (next === '"' || next === "'")) {
			i++;
			continue;
		}
		if (quote && char === "\\") {
			i++;
			continue;
		}
		if ((char === '"' || char === "'") && (!quote || quote === char)) {
			quote = quote ? undefined : char;
			continue;
		}
		if (char === "#" && !quote) return value.slice(0, i);
	}
	return value;
}

/**
 * Parses simple POSIX shell environment assignments from files such as
 * ~/.zshrc without executing user shell code. Supports `export KEY=value` and
 * `KEY=value`, including single/double quoted literal values. Dynamic shell
 * expressions are intentionally ignored because evaluating startup files would
 * run arbitrary code during CLI startup.
 */
export function parseShellEnvFile(filePath: string): Record<string, string> {
	const result: Record<string, string> = {};
	try {
		const content = fs.readFileSync(filePath, "utf-8");
		for (const line of content.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;

			const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
			if (!match) continue;

			const key = match[1];
			if (!isValidEnvName(key)) continue;

			let value = stripInlineShellComment(match[2] ?? "").trim();
			if (value.endsWith(";")) value = value.slice(0, -1).trimEnd();
			if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
				value = value.slice(1, -1);
			}
			if (!isSafeEnvValue(value)) continue;
			if (/[$`]/.test(value)) continue;

			result[key] = value;
		}
	} catch {
		// File doesn't exist or can't be read - return empty result
	}

	return result;
}

/**
 * Parses a .env file synchronously and extracts key-value string pairs.
 * Ignores lines that are empty or start with '#'. Trims whitespace.
 * Allows values to be quoted with single or double quotes.
 * Returns an object of key-value pairs.
 *
 * The trust guards (`trustedAgentDirOverrideFor`, `trustedConfigDirName`,
 * `filterCredentialInheritedEnv`) decide provenance by comparing
 * `process.env` against this parse, so the accepted syntax must be a superset
 * of what Bun's own dotenv loader honors in `cwd/.env`: `export KEY=value`,
 * whitespace around `=` or `:`, and `#` comments after unquoted values, including
 * a backslash before `#` (quotes keep their `#`). Values that Bun would expand
 * (`$VAR`, `${VAR}`, backticks,
 * command substitution) are kept as their literal text: the trust rule only
 * needs the parser to see the key at all, and an operator environment value
 * cannot equal attacker-written expansion text, so a literal parse stays
 * conservative.
 */
export function parseEnvFile(filePath: string): Record<string, string> {
	try {
		return parseEnvFileContent(fs.readFileSync(filePath, "utf-8"));
	} catch {
		// File doesn't exist or can't be read - return empty result
		return {};
	}
}

/** Parse dotenv content that has already been read from a trusted file. */
export function parseEnvFileContent(content: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		// Skip comments and blank lines
		if (!trimmed || trimmed.startsWith("#")) continue;

		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|:)\s*(.*)$/.exec(trimmed);
		if (!match) continue;

		const key = match[1];
		if (!isValidEnvName(key)) continue;

		// Strip an unquoted trailing `# comment` the way Bun's dotenv loader
		// does (`KEY=v#note` loads as `v`); quoted `#` survives. A quoted value
		// then ends at the first unescaped closer, as Bun 1.4 loads it; a suffix
		// after the closer is classified dynamic below because Bun 1.3 keeps it.
		let value = stripInlineDotenvComment(match[2] ?? "").trim();
		value = dotenvQuotedLiteral(value);
		if (!isSafeEnvValue(value)) continue;

		result[key] = value;
	}

	return result;
}

/**
 * What the caller's checkout declares through its dotenv files.
 *
 * `values` holds one declaration per key: the one the live environment value could
 * have come from when any layer has it, else the last one in layer order. So a
 * caller that compares a live value with `values` sees every declaration.
 * `dynamic` holds the keys whose surviving declaration is one Bun expands at load
 * time, or whose raw text this line parser does not decode. Provenance refuses
 * those keys instead of comparing a value Bun may have loaded differently.
 */
export interface ProjectEnvSnapshot {
	values: Record<string, string>;
	dynamic: Set<string>;
	/** True when at least one project dotenv layer could not be read safely. */
	incomplete?: boolean;
}

export interface ProjectEnvSnapshotOptions {
	/** Maximum bytes read from each dotenv layer; unsafe files mark the snapshot incomplete. */
	maxFileBytes?: number;
}

/**
 * Windows environment variable names are case-insensitive, so a project dotenv
 * line `userprofile=...` is what `process.env.USERPROFILE` resolves to. Every
 * provenance lookup is spelled in upper case, so the snapshot must be keyed the
 * same way or the declaration is invisible to the guard while still being live
 * in the process. POSIX names are case-sensitive and must not fold.
 */
export function canonicalEnvKey(name: string): string {
	return process.platform === "win32" ? name.toUpperCase() : name;
}

/** `trim()` removes this from a line start, but Bun does not read a key after it. */
const NO_BREAK_SPACE = String.fromCharCode(0xa0);

/**
 * Bun lets a declaration cross line breaks: between the key and its separator,
 * before an opening quote, and after the `:` of a bare `KEY:` line, whose value is
 * then the whole next line. Rewrite those onto one line for the line parser. That
 * next line stays as well, marked as not read by Bun, because SKC still loads it.
 */
function joinSplitDeclarations(content: string): string {
	return content
		.replace(/(?<![^\r\n])([\t\v\f ]*(?:export[\t\v\f ]+)?[\w.-]+)[\t\v\f ]*[\r\n][\t\v\f \r\n]*(?=[=:])/g, "$1")
		.replace(/([=:])[\t\v\f ]*[\r\n][\t\v\f \r\n]*(?=["'`])/g, "$1 ")
		.replace(
			/(?<![^\r\n])([\t\v\f ]*(?:export[\t\v\f ]+)?[\w.-]+[\t\v\f ]*:)(?:\n|\r(?!\n))(?=([^\r\n]*))/g,
			`$1 $2\n${NO_BREAK_SPACE}`,
		);
}

/**
 * Whether Bun 1.3 may continue this quoted value onto later physical lines.
 *
 * Bun 1.3 ends a quoted value at a closer followed only by whitespace or a `#`
 * comment, scanning across newlines until it finds one. A line without such a
 * closer can therefore swallow later `KEY=` lines, which the line parser still
 * reads as declarations. A closer preceded by a backslash is not trusted.
 */
function quotedValueMayContinue(raw: string): boolean {
	const value = raw.trimStart();
	const opener = value[0];
	if (opener !== '"' && opener !== "'" && opener !== "`") return false;
	for (let i = 1; i < value.length; i++) {
		if (value[i] !== opener || value[i - 1] === "\\") continue;
		if (/^[\t\v\f ]*(?:#.*)?$/.test(value.slice(i + 1))) return false;
	}
	return true;
}

/**
 * Keys whose last declaration is not safe to value-compare.
 *
 * The line parser drops the suffix after the first unescaped closing quote,
 * matching Bun 1.4, and strips an unquoted `#` comment even when a backslash
 * precedes the hash. Classification refuses a value that parser would not
 * store the way Bun loaded it. Other backslashes stay in the compared text.
 * The bytes inside the quotes are not decoded. Every declaration after a quoted
 * value that may continue onto later lines is refused: Bun 1.3 may have read
 * that line as part of the value and kept an earlier declaration of the key.
 * Bun also loads names that are not shell identifiers (e.g.
 * `npm_config_node-options`, which npm reads as `node-options`). The line parser
 * drops those, so they are always refused.
 */
function quotedDeclarationKeys(content: string): Set<string> {
	const quoted = new Set<string>();
	// Bun also ends a line at a carriage return on its own, and the line parser does
	// not. No editor writes that today, so refuse every declaration in such a file.
	let continued = /\r(?!\n)/.test(content);
	for (const line of content.split(/[\r\n]/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const wasContinued = continued;
		// Any declaration Bun reads can open a value, including a name the line parser drops.
		const separator = /[=:]/.exec(line);
		if (separator && quotedValueMayContinue(line.slice(separator.index + 1))) continued = true;
		const match = BUN_DECLARATION.exec(line);
		const key = match?.[1];
		if (!key) continue;
		const canonical = canonicalEnvKey(key);
		const disagrees = !isValidEnvName(key) || rawValueDisagreesWithLineParser(match[2] ?? "");
		if (wasContinued || disagrees) quoted.add(canonical);
		else quoted.delete(canonical);
	}
	return quoted;
}

/** Index of the first unescaped closer, or -1. A backslash skips the next character. */
function indexOfUnescapedCloser(value: string, opener: '"' | "'"): number {
	for (let i = 1; i < value.length; i++) {
		if (value[i] === "\\") {
			i++;
			continue;
		}
		if (value[i] === opener) return i;
	}
	return -1;
}

/**
 * Bun 1.4 ends a quoted dotenv value at the first unescaped closer and drops
 * the suffix (`KEY="v" ignored` loads as `v`). Bun 1.3 keeps that whole line
 * text instead, so `rawValueDisagreesWithLineParser` refuses a suffixed value.
 * Bytes inside the quotes are not decoded. An unclosed value keeps the
 * previous surrounding-pair cut.
 */
function dotenvQuotedLiteral(value: string): string {
	const opener = value[0];
	if (opener !== '"' && opener !== "'") return value;
	const closed = indexOfUnescapedCloser(value, opener);
	if (closed !== -1) return value.slice(1, closed);
	if (value.endsWith(opener)) return value.slice(1, -1);
	return value;
}

function rawValueDisagreesWithLineParser(raw: string): boolean {
	// The line parser drops a value that holds NUL, and a line that `.` cannot cross.
	if (raw.includes("\0") || !/^.*$/.test(raw)) return true;
	const uncommented = stripInlineDotenvComment(raw);
	const quoted = /["'`]/.test(uncommented);
	// `trim()` removes a no-break space or BOM that Bun keeps. Next to a quote, that
	// character decides whether Bun treats the value as quoted.
	if (quoted && /^[\t\v\f ]*[^\S\t\v\f ]|[^\S\t\v\f ][\t\v\f ]*$/.test(uncommented)) return true;
	const trimmed = uncommented.trim();
	const opener = trimmed[0];
	if (opener === '"' || opener === "'") {
		const closed = indexOfUnescapedCloser(trimmed, opener);
		if (closed !== -1) {
			// Bun 1.3 (the runtime SKC ships on) loads `"v" x` as the raw text, while
			// Bun 1.4 loads `v`. Neither form can be value-compared safely across both.
			if (trimmed.slice(closed + 1).trim() !== "") return true;
			const inner = trimmed.slice(1, closed);
			if (inner.includes(opener) || inner.includes("`")) return true;
			// Bun turns only `\n` and `\r` into controls inside double quotes.
			if (opener === '"' && /\\[nr]/.test(inner)) return true;
			// Provenance trims the snapshot and compares it with Bun's untrimmed runtime value.
			if (inner !== inner.trim()) return true;
			return false;
		}
	}
	return quoted;
}

/**
 * The layered dotenv declarations Bun overlays into `process.env` for a cwd.
 *
 * Lives in this leaf module so every consumer shares ONE notion of provenance.
 * `dirs.ts` resolves the config, agent and log directories from it, and
 * `scripts/test-preload.ts` decides test isolation from it — a second, narrower
 * reader (only `cwd/.env`, its own regex, its own dynamic test) is how a
 * `SKC_LOG_DIR` declared in `.env.local` / `.env.$NODE_ENV` came to be honored
 * by the preload and then rejected in production, silently routing test log
 * records to the operator's canonical sink. This module imports only `node:fs`,
 * `node:path` and the import-free `./spawn-env`, so importing it has no side
 * effects and cannot freeze resolver state the way importing `dirs.ts` would.
 *
 * `.env.local` is deliberately skipped when `NODE_ENV === "test"`, matching the
 * convention that a local override file is not part of a test run.
 */
/** Files Bun overlays for a cwd. Unset NODE_ENV selects the development layer. */
export function projectEnvLayerFiles(nodeEnv: string | undefined): string[] {
	const validNodeEnv = nodeEnv && /^[A-Za-z0-9_-]+$/.test(nodeEnv) ? nodeEnv : undefined;
	const layer = validNodeEnv ?? (nodeEnv ? undefined : "development");
	return [
		".env",
		...(layer ? [`.env.${layer}`] : []),
		...(layer !== "test" ? [".env.local"] : []),
		...(layer ? [`.env.${layer}.local`] : []),
	];
}

function readBoundedEnvFile(filePath: string, maxFileBytes: number): { content?: string; incomplete: boolean } {
	let fileDescriptor: number | undefined;
	try {
		// Non-blocking open lets fstat reject FIFOs and device files before any read.
		fileDescriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
		const initialStat = fs.fstatSync(fileDescriptor);
		if (!initialStat.isFile() || initialStat.size > maxFileBytes) return { incomplete: true };

		const buffer = Buffer.allocUnsafe(maxFileBytes + 1);
		let bytesRead = 0;
		while (bytesRead < buffer.byteLength) {
			const count = fs.readSync(fileDescriptor, buffer, bytesRead, buffer.byteLength - bytesRead, bytesRead);
			if (count === 0) break;
			bytesRead += count;
		}
		if (bytesRead > maxFileBytes || fs.fstatSync(fileDescriptor).size > maxFileBytes) {
			return { incomplete: true };
		}
		return { content: buffer.subarray(0, bytesRead).toString("utf-8"), incomplete: false };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { incomplete: false };
		}
		return { incomplete: true };
	} finally {
		if (fileDescriptor !== undefined) fs.closeSync(fileDescriptor);
	}
}

/**
 * Layers whose values may already be in this process, the one SKC overlays first.
 *
 * Bun picks its layer before any code runs, from `BUN_ENV ?? NODE_ENV`: exactly
 * `production` or `test`, and development for everything else. A project file can
 * declare both names, so the values visible now do not say which layer Bun read.
 * Development is therefore always a candidate.
 */
function projectEnvLayerCandidates(): Set<string> {
	const { BUN_ENV: bunEnv, NODE_ENV: nodeEnv } = process.env;
	const layers = new Set([nodeEnv || "development", "development"]);
	if (bunEnv === "production" || bunEnv === "test") layers.add(bunEnv);
	return layers;
}

function readProjectEnvLayers(cwd: string, files: string[], maxFileBytes: number | undefined): ProjectEnvSnapshot {
	const values: Record<string, string> = {};
	const dynamic = new Set<string>();
	let incomplete = false;
	for (const file of files) {
		const filePath = path.join(cwd, file);
		let content: string;
		if (maxFileBytes === undefined) {
			try {
				content = fs.readFileSync(filePath, "utf-8");
			} catch {
				continue;
			}
		} else {
			const boundedRead = readBoundedEnvFile(filePath, maxFileBytes);
			if (boundedRead.incomplete) {
				incomplete = true;
				continue;
			}
			if (boundedRead.content === undefined) continue;
			content = boundedRead.content;
		}
		const text = joinSplitDeclarations(content);
		const quoted = quotedDeclarationKeys(text);
		const seen = new Set<string>();
		for (const line of text.split("\n")) {
			for (const [rawKey, value] of Object.entries(parseEnvFileContent(line))) {
				const key = canonicalEnvKey(rawKey);
				seen.add(key);
				const live = process.env[key];
				// Bun and this parser can disagree about which declaration wins, so one
				// that matches the live value stays.
				if (live === undefined || values[key] !== live) {
					values[key] = live !== undefined && live.trim() === value.trim() ? live : value;
				}
				// A quoted declaration Bun may decode differently is refused, same as `$`.
				// Unquoted values, and one plain pair of quotes, still compare by text.
				if (quoted.has(key) || /[$`]/.test(value) || live?.includes(REPLACEMENT_CHARACTER)) dynamic.add(key);
				else if (BUN_DECLARATION.test(line)) dynamic.delete(key);
			}
		}
		// The line parser drops a key when `.` cannot cross its line, or when Bun
		// accepts a non-identifier name. Keep that key in the snapshot so the value Bun
		// loaded is not an override.
		for (const key of quoted) {
			if (seen.has(key)) continue;
			values[key] = "";
			dynamic.add(key);
		}
	}
	return incomplete ? { values, dynamic, incomplete: true } : { values, dynamic };
}

export function projectEnvSnapshot(cwd = process.cwd(), options: ProjectEnvSnapshotOptions = {}): ProjectEnvSnapshot {
	if (
		options.maxFileBytes !== undefined &&
		(!Number.isSafeInteger(options.maxFileBytes) || options.maxFileBytes < 0)
	) {
		throw new RangeError("maxFileBytes must be a non-negative safe integer");
	}
	const merged: ProjectEnvSnapshot = { values: {}, dynamic: new Set() };
	for (const layer of projectEnvLayerCandidates()) {
		const read = readProjectEnvLayers(cwd, projectEnvLayerFiles(layer), options.maxFileBytes);
		for (const [key, value] of Object.entries(read.values)) {
			if (merged.values[key] === undefined || value === process.env[key]) merged.values[key] = value;
		}
		for (const key of read.dynamic) merged.dynamic.add(key);
		if (read.incomplete) merged.incomplete = true;
	}
	return merged;
}
