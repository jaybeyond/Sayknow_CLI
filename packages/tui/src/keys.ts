/**
 * Keyboard input handling for terminal applications.
 *
 * Supports both legacy terminal sequences and Kitty keyboard protocol.
 * See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
 * Reference: https://github.com/sst/opentui/blob/7da92b4088aebfe27b9f691c04163a48821e49fd/packages/core/src/lib/parse.keypress.ts
 *
 * Symbol keys are also supported, however some ctrl+symbol combos
 * overlap with ASCII codes, e.g. ctrl+[ = ESC.
 * See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/#legacy-ctrl-mapping-of-ascii-keys
 * Those can still be * used for ctrl+shift combos
 *
 * API:
 * - matchesKey(data, keyId) - Check if input matches a key identifier
 * - parseKey(data) - Parse input and return the key identifier
 * - Key - Helper object for creating typed key identifiers
 * - setKittyProtocolActive(active) - Set global Kitty protocol state
 * - isKittyProtocolActive() - Query global Kitty protocol state
 */

import type { KeyEventType } from "@sayknow-cli/natives";
import * as nativeKeys from "@sayknow-cli/natives";

// =============================================================================
// Platform Detection
// =============================================================================

function isWindowsTerminalSession(): boolean {
	return (
		Boolean(process.env.WT_SESSION) && !process.env.SSH_CONNECTION && !process.env.SSH_CLIENT && !process.env.SSH_TTY
	);
}

/**
 * Raw 0x08 (BS) is ambiguous in legacy terminals.
 *
 * - Windows Terminal uses it for Ctrl+Backspace.
 * - Some legacy terminals and tmux setups send it for plain Backspace.
 *
 * Prefer explicit Kitty / CSI-u / modifyOtherKeys sequences whenever they are
 * available. Fall back to a Windows Terminal heuristic only for raw BS bytes.
 */
function matchesRawBackspace(data: string, expectedModifier: number): boolean {
	if (data === "\x7f") return expectedModifier === 0;
	if (data !== "\x08") return false;
	// On Windows Terminal, 0x08 = Ctrl+Backspace. On others, it's plain Backspace.
	return isWindowsTerminalSession() ? expectedModifier === 4 : expectedModifier === 0;
}

export { isWindowsTerminalSession, matchesRawBackspace };

// =============================================================================
// Global Kitty Protocol State
// =============================================================================

let kittyProtocolActive = false;

/**
 * Set the global Kitty keyboard protocol state.
 * Called by ProcessTerminal after detecting protocol support.
 */
export function setKittyProtocolActive(active: boolean): void {
	kittyProtocolActive = active;
	lastEscData = undefined;
}

/**
 * Query whether Kitty keyboard protocol is currently active.
 */
export function isKittyProtocolActive(): boolean {
	return kittyProtocolActive;
}

// =============================================================================
// Type-Safe Key Identifiers
// =============================================================================

type Letter =
	| "a"
	| "b"
	| "c"
	| "d"
	| "e"
	| "f"
	| "g"
	| "h"
	| "i"
	| "j"
	| "k"
	| "l"
	| "m"
	| "n"
	| "o"
	| "p"
	| "q"
	| "r"
	| "s"
	| "t"
	| "u"
	| "v"
	| "w"
	| "x"
	| "y"
	| "z";

type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";

type SymbolKey =
	| "`"
	| "-"
	| "="
	| "["
	| "]"
	| "\\"
	| ";"
	| "'"
	| '"'
	| ","
	| "."
	| "/"
	| "!"
	| "@"
	| "#"
	| "$"
	| "%"
	| "^"
	| "&"
	| "*"
	| "("
	| ")"
	| "_"
	| "+"
	| "|"
	| "~"
	| "{"
	| "}"
	| ":"
	| "<"
	| ">"
	| "?";

type SpecialKey =
	| "escape"
	| "esc"
	| "enter"
	| "return"
	| "tab"
	| "space"
	| "backspace"
	| "delete"
	| "insert"
	| "clear"
	| "home"
	| "end"
	| "pageUp"
	| "pageDown"
	| "up"
	| "down"
	| "left"
	| "right"
	| "f1"
	| "f2"
	| "f3"
	| "f4"
	| "f5"
	| "f6"
	| "f7"
	| "f8"
	| "f9"
	| "f10"
	| "f11"
	| "f12";

export type BaseKey = Letter | Digit | SymbolKey | SpecialKey;
export type KeyModifier = "ctrl" | "shift" | "alt" | "super";

type ModifiedKeyId<Key extends string, RemainingModifiers extends KeyModifier = KeyModifier> = {
	[M in RemainingModifiers]: `${M}+${Key}` | `${M}+${ModifiedKeyId<Key, Exclude<RemainingModifiers, M>>}`;
}[RemainingModifiers];

/**
 * Union type of all valid key identifiers.
 * Provides autocomplete and catches typos at compile time.
 */
export type KeyId = BaseKey | ModifiedKeyId<BaseKey>;

export interface ParsedKeyId {
	keyId: KeyId;
	modifiers: KeyModifier[];
	baseKey: BaseKey;
}

const BASE_KEYS = new Set<string>([
	..."abcdefghijklmnopqrstuvwxyz",
	..."0123456789",
	"`",
	"-",
	"=",
	"[",
	"]",
	"\\",
	";",
	"'",
	'"',
	",",
	".",
	"/",
	"!",
	"@",
	"#",
	"$",
	"%",
	"^",
	"&",
	"*",
	"(",
	")",
	"_",
	"+",
	"|",
	"~",
	"{",
	"}",
	":",
	"<",
	">",
	"?",
	"escape",
	"esc",
	"enter",
	"return",
	"tab",
	"space",
	"backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);

const KEY_MODIFIERS: readonly KeyModifier[] = ["ctrl", "alt", "shift", "super"];

/**
 * Parse a case-insensitive key identifier into normalized dispatch parts.
 * The legacy `plus` base-key alias normalizes to `+`; the trailing `+` in
 * values such as `ctrl++` is the literal plus base.
 */
export function parseKeyId(value: string): ParsedKeyId | undefined {
	if (hasControlChars(value) || value.length === 0) return undefined;

	const lowerCaseValue = value
		.trim()
		.toLowerCase()
		.replace(/\s*\+\s*/g, "+");
	const normalized = lowerCaseValue === "plus" ? "+" : lowerCaseValue.replace(/\+plus$/, "++");
	const baseKey = normalized.endsWith("+") ? "+" : normalized.split("+").pop();
	if (!baseKey || !BASE_KEYS.has(baseKey)) return undefined;

	const modifierSource = normalized.slice(0, normalized.length - baseKey.length);
	const modifierParts =
		modifierSource.length === 0
			? []
			: modifierSource
					.slice(0, -1)
					.split("+")
					.map(part => part.trim());
	if (modifierParts.some(part => !KEY_MODIFIERS.includes(part as KeyModifier))) return undefined;

	const modifiers = modifierParts as KeyModifier[];
	if (new Set(modifiers).size !== modifiers.length) return undefined;

	const canonicalBase = baseKey === "pageup" ? "pageUp" : baseKey === "pagedown" ? "pageDown" : baseKey;
	return {
		keyId: [...modifiers, canonicalBase].join("+") as KeyId,
		modifiers,
		baseKey: canonicalBase as BaseKey,
	};
}

/** Whether a value is a valid canonical key identifier. */
export function isKeyId(value: string): value is KeyId {
	return parseKeyId(value)?.keyId === value;
}

/**
 * Typed helper for constructing key identifiers with autocomplete.
 *
 * The runtime values are just the canonical key-name strings (so `Key.enter`
 * is literally `"enter"`); the value of `Key` over a bag of magic strings is
 * that each property is typed to the exact `KeyId` literal it produces and the
 * modifier methods return precisely-typed concatenations (e.g. `Key.ctrl("c")`
 * is `"ctrl+c"`, not just `string`). This mirrors the upstream
 * `@mariozechner/pi-tui` `Key` export verbatim so plugins built against any
 * scope alias (`@mariozechner`, `@earendil-works`, `@sayknow-cli`) keep working
 * once the specifier shim remaps them to this package.
 */
export const Key = {
	escape: "escape",
	esc: "esc",
	enter: "enter",
	return: "return",
	tab: "tab",
	space: "space",
	backspace: "backspace",
	delete: "delete",
	insert: "insert",
	clear: "clear",
	home: "home",
	end: "end",
	pageUp: "pageUp",
	pageDown: "pageDown",
	up: "up",
	down: "down",
	left: "left",
	right: "right",
	f1: "f1",
	f2: "f2",
	f3: "f3",
	f4: "f4",
	f5: "f5",
	f6: "f6",
	f7: "f7",
	f8: "f8",
	f9: "f9",
	f10: "f10",
	f11: "f11",
	f12: "f12",
	backtick: "`",
	hyphen: "-",
	equals: "=",
	leftbracket: "[",
	rightbracket: "]",
	backslash: "\\",
	semicolon: ";",
	quote: "'",
	comma: ",",
	period: ".",
	slash: "/",
	exclamation: "!",
	at: "@",
	hash: "#",
	dollar: "$",
	percent: "%",
	caret: "^",
	ampersand: "&",
	asterisk: "*",
	leftparen: "(",
	rightparen: ")",
	underscore: "_",
	plus: "+",
	pipe: "|",
	tilde: "~",
	leftbrace: "{",
	rightbrace: "}",
	colon: ":",
	lessthan: "<",
	greaterthan: ">",
	question: "?",
	ctrl: <K extends BaseKey>(key: K) => `ctrl+${key}` as const,
	shift: <K extends BaseKey>(key: K) => `shift+${key}` as const,
	alt: <K extends BaseKey>(key: K) => `alt+${key}` as const,
	super: <K extends BaseKey>(key: K) => `super+${key}` as const,
	ctrlShift: <K extends BaseKey>(key: K) => `ctrl+shift+${key}` as const,
	shiftCtrl: <K extends BaseKey>(key: K) => `shift+ctrl+${key}` as const,
	ctrlAlt: <K extends BaseKey>(key: K) => `ctrl+alt+${key}` as const,
	altCtrl: <K extends BaseKey>(key: K) => `alt+ctrl+${key}` as const,
	shiftAlt: <K extends BaseKey>(key: K) => `shift+alt+${key}` as const,
	altShift: <K extends BaseKey>(key: K) => `alt+shift+${key}` as const,
	ctrlSuper: <K extends BaseKey>(key: K) => `ctrl+super+${key}` as const,
	superCtrl: <K extends BaseKey>(key: K) => `super+ctrl+${key}` as const,
	shiftSuper: <K extends BaseKey>(key: K) => `shift+super+${key}` as const,
	superShift: <K extends BaseKey>(key: K) => `super+shift+${key}` as const,
	altSuper: <K extends BaseKey>(key: K) => `alt+super+${key}` as const,
	superAlt: <K extends BaseKey>(key: K) => `super+alt+${key}` as const,
	ctrlShiftAlt: <K extends BaseKey>(key: K) => `ctrl+shift+alt+${key}` as const,
	ctrlShiftSuper: <K extends BaseKey>(key: K) => `ctrl+shift+super+${key}` as const,
} as const;

// =============================================================================
// Kitty Protocol Parsing
// =============================================================================

interface ParsedKittySequence {
	codepoint: number;
	shiftedKey?: number; // Shifted version of the key (when shift is pressed)
	baseLayoutKey?: number; // Key in standard PC-101 layout (for non-Latin layouts)
	modifier: number;
	eventType?: KeyEventType;
}

// Regex for Kitty protocol event type detection
// Matches CSI sequences with :2 (repeat) or :3 (release) event type
// Format: \x1b[...;modifier:event_type<terminator> where terminator is u, ~, or A-F/H
const KITTY_RELEASE_PATTERN = /^\x1b\[[\d:;]*:3[u~ABCDHF]$/;
const KITTY_REPEAT_PATTERN = /^\x1b\[[\d:;]*:2[u~ABCDHF]$/;
const KITTY_CSI_U_PATTERN = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?(?:;([\d:]*))?u$/;
const KITTY_MOD_SHIFT = 1;
const KITTY_MOD_ALT = 2;
const KITTY_MOD_CTRL = 4;
const KITTY_MOD_SUPER = 8;
const KITTY_MOD_NUM_LOCK = 128;
const KITTY_LOCK_MASK = 64 + 128; // Caps Lock + Num Lock
const MODIFY_OTHER_KEYS_PATTERN = /^\x1b\[27;(\d+);(\d+)~$/;
const PSMUX_MODIFIED_ENTER_PATTERN = /^\x1b\[13;(2|6)~$/;
const KITTY_KEYPAD_OPERATOR_TEXT: Record<number, string> = {
	57410: "/",
	57411: "*",
	57412: "-",
	57413: "+",
	57415: "=",
};
const KITTY_NUMPAD_TEXT: Record<number, string> = {
	57399: "0",
	57400: "1",
	57401: "2",
	57402: "3",
	57403: "4",
	57404: "5",
	57405: "6",
	57406: "7",
	57407: "8",
	57408: "9",
	57409: ".",
};

const SINGLE_BYTE_PARSE_KEY: ReadonlyArray<string | undefined> = Array.from({ length: 128 }, (_, code) => {
	if (code === 0x1b) return "escape";
	if (code === 0x09) return "tab";
	if (code === 0x0d || code === 0x0a) return "enter";
	if (code === 0x00) return "ctrl+space";
	if (code === 0x20) return "space";
	if (code === 0x7f || code === 0x08) return "backspace";
	if (code === 28) return "ctrl+\\";
	if (code === 29) return "ctrl+]";
	if (code === 30) return "ctrl+^";
	if (code === 31) return "ctrl+_";
	if (code >= 1 && code <= 26) return `ctrl+${String.fromCharCode(code + 96)}`;
	if (code >= 33 && code <= 126) return String.fromCharCode(code);
	return undefined;
});

const SINGLE_BYTE_CANONICAL_MATCH_KEY: ReadonlyArray<string | undefined> = Array.from({ length: 128 }, (_, code) => {
	if (code >= 0x41 && code <= 0x5a) return `shift+${String.fromCharCode(code + 32)}`;
	return SINGLE_BYTE_PARSE_KEY[code];
});

const CANONICAL_NAMED_BASE_KEYS = new Set<string>([
	"escape",
	"space",
	"tab",
	"enter",
	"backspace",
	"insert",
	"delete",
	"clear",
	"home",
	"end",
	"up",
	"down",
	"left",
	"right",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);

const CANONICAL_KEY_ID_CACHE = new Map<string, string | null>();
const MAX_CANONICAL_KEY_ID_CACHE_SIZE = 512;

function formatWithModifiers(modifier: number, keyName: string): string {
	if (modifier === 0) return keyName;
	let result = "";
	if ((modifier & KITTY_MOD_SHIFT) !== 0) {
		result += "shift+";
	}
	if ((modifier & KITTY_MOD_CTRL) !== 0) {
		result += "ctrl+";
	}
	if ((modifier & KITTY_MOD_ALT) !== 0) {
		result += "alt+";
	}
	if ((modifier & KITTY_MOD_SUPER) !== 0) {
		result += "super+";
	}
	return result + keyName;
}

function normalizeCanonicalBaseKey(rawKey: string, modifier: number): string | undefined {
	if (rawKey.length === 1) {
		const code = rawKey.charCodeAt(0);
		if (code < 0x21 || code > 0x7e) return undefined;
		return code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : rawKey;
	}
	for (let i = 0; i < rawKey.length; i++) {
		if (rawKey.charCodeAt(i) > 0x7f) return undefined;
	}
	const lower = rawKey.toLowerCase();
	switch (lower) {
		case "plus":
			return "+";
		case "esc":
			return "escape";
		case "return":
			return "enter";
		case "pageup":
			return "pageUp";
		case "pagedown":
			return "pageDown";
		default:
			if (!CANONICAL_NAMED_BASE_KEYS.has(lower)) return undefined;
			// Native matches_legacy_key checks function keys ("f1".."f12") case-sensitively when unmodified.
			if (modifier === 0 && lower.charCodeAt(0) === 0x66 /* 'f' */ && rawKey !== lower) {
				return undefined;
			}
			return lower;
	}
}

function computeCanonicalKeyId(keyId: string): string | undefined {
	const s = keyId.trim();
	if (s.length === 0) return undefined;

	let prefix: string;
	let forcedKeyPlus = false;
	if (s === "+") {
		prefix = "";
		forcedKeyPlus = true;
	} else if (s.endsWith("++")) {
		prefix = s.slice(0, -2);
		forcedKeyPlus = true;
	} else {
		prefix = s;
	}

	let modifier = 0;
	let key: string | undefined = forcedKeyPlus ? "+" : undefined;
	for (const part of prefix.split("+")) {
		const trimmed = part.trim();
		if (trimmed.length === 0) continue;
		const lower = trimmed.toLowerCase();
		if (lower === "ctrl") {
			modifier |= KITTY_MOD_CTRL;
		} else if (lower === "shift") {
			modifier |= KITTY_MOD_SHIFT;
		} else if (lower === "alt") {
			modifier |= KITTY_MOD_ALT;
		} else if (lower === "super") {
			modifier |= KITTY_MOD_SUPER;
		} else {
			key = trimmed;
		}
	}

	if (key === undefined) return undefined;
	const canonicalBase = normalizeCanonicalBaseKey(key, modifier);
	if (canonicalBase === undefined) return undefined;
	return formatWithModifiers(modifier, canonicalBase);
}

/**
 * Normalize a key identifier into the canonical `parseKey()` output format
 * (memoized for hot dispatch loops). Returns undefined for invalid key IDs.
 */
export function canonicalizeKeyId(keyId: string): string | undefined {
	const cached = CANONICAL_KEY_ID_CACHE.get(keyId);
	if (cached !== undefined) {
		return cached ?? undefined;
	}
	const computed = computeCanonicalKeyId(keyId);
	if (CANONICAL_KEY_ID_CACHE.size >= MAX_CANONICAL_KEY_ID_CACHE_SIZE) {
		CANONICAL_KEY_ID_CACHE.clear();
	}
	CANONICAL_KEY_ID_CACHE.set(keyId, computed ?? null);
	return computed;
}

let lastEscData: string | undefined;
let lastEscKittyActive = false;
let lastEscParsedChecked = false;
let lastEscParsedKey: string | undefined;

function resetEscCacheIfNeeded(data: string): void {
	if (lastEscData !== data || lastEscKittyActive !== kittyProtocolActive) {
		lastEscData = data;
		lastEscKittyActive = kittyProtocolActive;
		lastEscParsedChecked = false;
		lastEscParsedKey = undefined;
	}
}

function isEscapeEdgeCaseRequiringNativeMatch(data: string): boolean {
	// Unwrapped double-ESC (e.g. "\x1b\x1b" or "\x1b\x1ba") differs between parseKey and matchesKey.
	if (
		data.charCodeAt(1) === 0x1b &&
		(data.length < 3 || (data.charCodeAt(2) !== 0x5b && data.charCodeAt(2) !== 0x4f))
	) {
		return true;
	}
	// Legacy ESC+letter sequences that also alias alt+arrow keys in skc-natives.
	if (data.length === 2) {
		const c = data.charCodeAt(1);
		if (c === 0x70 || c === 0x6e || c === 0x62 || c === 0x66 || c === 0x42 || c === 0x46) {
			return true;
		}
	}
	if (data.length >= 6 && data.charCodeAt(1) === 0x5b) {
		const last = data.charCodeAt(data.length - 1);
		if (last === 0x75 /* 'u' */) {
			const firstSemi = data.indexOf(";", 2);
			if (firstSemi !== -1 && data.indexOf(";", firstSemi + 1) !== -1) {
				return true;
			}
			if (!kittyProtocolActive) return true;
		} else if (last === 0x7e /* '~' */ && data.startsWith("\x1b[27;")) {
			return true;
		} else if (data.includes(";1")) {
			return true;
		}
	}
	return false;
}

/**
 * Resolve a single non-ESC or cached ESC sequence to its primary and optional secondary
 * canonical key names without calling native `matchesKey` per binding.
 */
export function resolveKeyMatchCandidates(data: string): {
	primary: string | undefined;
	secondary: string | undefined;
	useFallback: boolean;
} {
	const len = data.length;
	if (len === 1) {
		const code = data.charCodeAt(0);
		if (code > 0x7f) return { primary: undefined, secondary: undefined, useFallback: false };
		if (code === 0x08) {
			return {
				primary: isWindowsTerminalSession() ? "ctrl+backspace" : "backspace",
				secondary: undefined,
				useFallback: false,
			};
		}
		return {
			primary: SINGLE_BYTE_CANONICAL_MATCH_KEY[code],
			secondary: code === 0x00 ? "ctrl+@" : code === 0x1f ? "ctrl+-" : undefined,
			useFallback: false,
		};
	}
	if (len === 0 || data.charCodeAt(0) !== 0x1b) {
		return { primary: undefined, secondary: undefined, useFallback: false };
	}
	if (isEscapeEdgeCaseRequiringNativeMatch(data)) {
		return { primary: undefined, secondary: undefined, useFallback: true };
	}
	const parsed = parseKey(data);
	if (parsed !== undefined) {
		const canonicalParsed = parsed.startsWith("alt+shift+")
			? `shift+alt+${parsed.slice("alt+shift+".length)}`
			: parsed;
		return {
			primary: canonicalParsed,
			secondary: !kittyProtocolActive && data === "\x1b\x1f" ? "ctrl+alt+-" : undefined,
			useFallback: false,
		};
	}
	return { primary: undefined, secondary: undefined, useFallback: false };
}

/**
 * Check if the input is a key release event.
 * Only meaningful when Kitty keyboard protocol with flag 2 is active.
 * Returns false if Kitty protocol is not active.
 */
export function isKeyRelease(data: string): boolean {
	// Only detect release events when Kitty protocol is active
	if (
		!kittyProtocolActive ||
		data.length < 6 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(data.length - 3) !== 0x3a ||
		data.charCodeAt(data.length - 2) !== 0x33
	) {
		return false;
	}

	// Match the full CSI sequence pattern for release events
	return KITTY_RELEASE_PATTERN.test(data);
}

/**
 * Check if the input is a key repeat event.
 * Only meaningful when Kitty keyboard protocol with flag 2 is active.
 * Returns false if Kitty protocol is not active.
 */
export function isKeyRepeat(data: string): boolean {
	// Only detect repeat events when Kitty protocol is active
	if (
		!kittyProtocolActive ||
		data.length < 6 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(data.length - 3) !== 0x3a ||
		data.charCodeAt(data.length - 2) !== 0x32
	) {
		return false;
	}

	// Match the full CSI sequence pattern for repeat events
	return KITTY_REPEAT_PATTERN.test(data);
}

export function parseKittySequence(data: string): ParsedKittySequence | null {
	const result = nativeKeys.parseKittySequence(data);
	if (!result) return null;
	return {
		codepoint: result.codepoint,
		shiftedKey: result.shiftedKey ?? undefined,
		baseLayoutKey: result.baseLayoutKey ?? undefined,
		modifier: result.modifier,
		eventType: result.eventType,
	};
}

function parsePsmuxModifiedEnter(data: string): string | undefined {
	if (data.length !== 7 || data.charCodeAt(0) !== 0x1b || data.charCodeAt(1) !== 0x5b) return undefined;
	const match = PSMUX_MODIFIED_ENTER_PATTERN.exec(data);
	if (!match) return undefined;
	return match[1] === "6" ? "shift+ctrl+enter" : "shift+enter";
}

function matchesPsmuxModifiedEnter(data: string, keyId: KeyId): boolean {
	const parsed = parsePsmuxModifiedEnter(data);
	if (!parsed) return false;
	const expected = String(keyId);
	if (parsed === expected) return true;
	return parsed === "shift+ctrl+enter" && expected === "ctrl+shift+enter";
}

function hasControlChars(data: string): boolean {
	const len = data.length;
	if (len === 1) {
		const code = data.charCodeAt(0);
		return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
	}
	for (let i = 0; i < len; i++) {
		const code = data.charCodeAt(i);
		if (code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
			return true;
		}
	}
	return false;
}

function decodeKittyPrintable(data: string): string | undefined {
	if (
		data.length < 4 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(data.length - 1) !== 0x75
	) {
		return undefined;
	}
	const match = KITTY_CSI_U_PATTERN.exec(data);
	if (!match) return undefined;

	const codepoint = Number.parseInt(match[1] ?? "", 10);
	if (!Number.isFinite(codepoint)) return undefined;

	if (match[5] === "3") return undefined;

	const shiftedKey = match[2] && match[2].length > 0 ? Number.parseInt(match[2], 10) : undefined;
	const modValue = match[4] ? Number.parseInt(match[4], 10) : 1;
	const modifier = Number.isFinite(modValue) ? modValue - 1 : 0;
	const effectiveMod = modifier & ~KITTY_LOCK_MASK;
	const supportedModifierMask = KITTY_MOD_SHIFT | KITTY_MOD_ALT | KITTY_MOD_CTRL | KITTY_MOD_SUPER;

	if (effectiveMod & ~supportedModifierMask) return undefined;
	if (effectiveMod & (KITTY_MOD_ALT | KITTY_MOD_CTRL | KITTY_MOD_SUPER)) return undefined;

	const textField = match[6];
	if (textField && textField.length > 0) {
		const codepoints = textField
			.split(":")
			.filter(Boolean)
			.map(value => Number.parseInt(value, 10))
			.filter(value => Number.isFinite(value) && value >= 32);
		if (codepoints.length > 0) {
			try {
				return String.fromCodePoint(...codepoints);
			} catch {
				return undefined;
			}
		}
	}
	const keypadOperatorText = KITTY_KEYPAD_OPERATOR_TEXT[codepoint];
	if (keypadOperatorText) return keypadOperatorText;

	if (effectiveMod === 0 && modifier & KITTY_MOD_NUM_LOCK) {
		const numpadText = KITTY_NUMPAD_TEXT[codepoint];
		if (numpadText) return numpadText;
	}

	let effectiveCodepoint = codepoint;
	if (effectiveMod & KITTY_MOD_SHIFT && typeof shiftedKey === "number") {
		effectiveCodepoint = shiftedKey;
	}

	if (effectiveCodepoint >= 0xe000 && effectiveCodepoint <= 0xf8ff) {
		return undefined;
	}

	if (!Number.isFinite(effectiveCodepoint) || effectiveCodepoint < 32) return undefined;

	try {
		return String.fromCodePoint(effectiveCodepoint);
	} catch {
		return undefined;
	}
}

/**
 * Extract printable text from raw terminal input.
 *
 * Handles Kitty CSI-u text-producing keys so text-entry components can treat
 * keypad digits, keypad operators, and shifted symbols the same as direct character input.
 */
export function extractPrintableText(data: string): string | undefined {
	const len = data.length;
	if (len === 0) return undefined;
	if (len === 1) {
		const code = data.charCodeAt(0);
		if ((code >= 0x20 && code <= 0x7e) || code > 0x9f) {
			return data;
		}
		return undefined;
	}
	if (data.charCodeAt(0) === 0x1b) {
		const printable = decodePrintableKey(data);
		if (printable !== undefined && !hasControlChars(printable)) return printable;
	}
	if (hasControlChars(data)) return undefined;
	return data;
}

interface ParsedModifyOtherKeysSequence {
	codepoint: number;
	modifier: number;
}

/**
 * Parse an xterm `modifyOtherKeys` format sequence: `CSI 27 ; modifiers ; keycode ~`.
 * Modifier values are 1-indexed in the wire format; we normalize to a 0-based bitmask.
 */
function parseModifyOtherKeysSequence(data: string): ParsedModifyOtherKeysSequence | null {
	if (
		data.length < 9 ||
		data.charCodeAt(0) !== 0x1b ||
		data.charCodeAt(1) !== 0x5b ||
		data.charCodeAt(2) !== 0x32 ||
		data.charCodeAt(3) !== 0x37 ||
		data.charCodeAt(4) !== 0x3b ||
		data.charCodeAt(data.length - 1) !== 0x7e
	) {
		return null;
	}
	const match = MODIFY_OTHER_KEYS_PATTERN.exec(data);
	if (!match) return null;
	const modValue = Number.parseInt(match[1] ?? "", 10);
	const codepoint = Number.parseInt(match[2] ?? "", 10);
	if (!Number.isFinite(modValue) || !Number.isFinite(codepoint)) return null;
	return { codepoint, modifier: modValue - 1 };
}

/**
 * Decode an xterm modifyOtherKeys sequence into the printable character it represents.
 *
 * Only sequences with no modifiers or Shift alone produce text; Ctrl/Alt/Super combos
 * are treated as bindings, not text input.
 */
function decodeModifyOtherKeysPrintable(data: string): string | undefined {
	const parsed = parseModifyOtherKeysSequence(data);
	if (!parsed) return undefined;
	const modifier = parsed.modifier & ~KITTY_LOCK_MASK;
	if ((modifier & ~KITTY_MOD_SHIFT) !== 0) return undefined;
	if (!Number.isFinite(parsed.codepoint) || parsed.codepoint < 32) return undefined;
	try {
		return String.fromCodePoint(parsed.codepoint);
	} catch {
		return undefined;
	}
}

/**
 * Decode terminal input into the printable character it represents.
 *
 * Tries Kitty CSI-u first, then falls back to xterm modifyOtherKeys. Returns
 * undefined for control sequences and modifier-only events.
 */
export function decodePrintableKey(data: string): string | undefined {
	if (data.length < 3 || data.charCodeAt(0) !== 0x1b) return undefined;
	const input = normalizeKeypadText(data);
	if (input !== data && input.length === 1) return input;
	return decodeKittyPrintable(input) ?? decodeModifyOtherKeysPrintable(input);
}

/** Legacy terminals can encode Alt+digit as ESC followed by the digit. */
function parseLegacyAltDigit(data: string): string | undefined {
	if (data.length !== 2 || data.charCodeAt(0) !== 0x1b) return undefined;
	const code = data.charCodeAt(1);
	return code >= 0x30 && code <= 0x39 ? `alt+${data[1]}` : undefined;
}

const KITTY_KEYPAD_TEXT_PATTERN = /^\x1b\[(\d+)(?::\d*)?(?::\d+)?(?:;(\d+)(?::(\d+))?)?(?:;[\d:]*)?u$/;
const SS3_KEYPAD_TEXT: Record<string, string> = {
	j: "*",
	k: "+",
	m: "-",
	n: ".",
	o: "/",
	p: "0",
	q: "1",
	r: "2",
	s: "3",
	t: "4",
	u: "5",
	v: "6",
	w: "7",
	x: "8",
	y: "9",
	X: "=",
};

/**
 * Normalize unmodified text-producing keypad keys to the character they type.
 *
 * Kitty-protocol terminals send keypad digits with their own codepoints and omit
 * the Num Lock bit for text-producing keys; navigation uses separate KP_* codes.
 * Application-keypad mode sends the same keys as SS3 sequences.
 */
function normalizeKeypadText(data: string): string {
	if (data.length < 3 || data.charCodeAt(0) !== 0x1b) return data;
	if (data.length === 3 && data.charCodeAt(1) === 0x4f) {
		return SS3_KEYPAD_TEXT[data[2]!] ?? data;
	}
	if (data.length < 4 || data.charCodeAt(1) !== 0x5b || data.charCodeAt(data.length - 1) !== 0x75) {
		return data;
	}
	const match = KITTY_KEYPAD_TEXT_PATTERN.exec(data);
	if (!match || match[3] === "3") return data;
	const codepoint = Number.parseInt(match[1] ?? "", 10);
	const text = KITTY_NUMPAD_TEXT[codepoint] ?? KITTY_KEYPAD_OPERATOR_TEXT[codepoint];
	const modifier = Number.parseInt(match[2] ?? "1", 10) - 1;
	return text && (modifier & ~KITTY_LOCK_MASK) === 0 ? text : data;
}

/**
 * Match input data against a key identifier string.
 *
 * Supported key identifiers:
 * - Single keys: "escape", "tab", "enter", "backspace", "delete", "home", "end", "space"
 * - Arrow keys: "up", "down", "left", "right"
 * - Ctrl combinations: "ctrl+c", "ctrl+z", etc.
 * - Shift combinations: "shift+tab", "shift+enter"
 * - Alt combinations: "alt+enter", "alt+backspace"
 * - Combined modifiers: "shift+ctrl+p", "ctrl+alt+x"
 *
 * Use the Key helper for autocomplete: Key.ctrl("c"), Key.escape, Key.ctrlShift("p")
 *
 * @param data - Raw input data from terminal
 * @param keyId - Key identifier (e.g., "ctrl+c", "escape", Key.ctrl("c"))
 */
export function matchesKey(data: string, keyId: KeyId): boolean {
	if (data === "\x08") {
		if (keyId === "ctrl+backspace") return matchesRawBackspace(data, 4);
		if (keyId === "backspace") return matchesRawBackspace(data, 0);
		return canonicalizeKeyId(keyId) === "backspace";
	}
	const len = data.length;
	if (len === 1) {
		const code = data.charCodeAt(0);
		if (code > 0x7f) return false;
		const canonicalKeyId = canonicalizeKeyId(keyId);
		if (canonicalKeyId === undefined) return false;
		if (canonicalKeyId === SINGLE_BYTE_CANONICAL_MATCH_KEY[code]) return true;
		if (code === 0x00) return canonicalKeyId === "ctrl+@";
		if (code === 0x1f) return canonicalKeyId === "ctrl+-";
		return false;
	}
	if (len === 0 || data.charCodeAt(0) !== 0x1b) {
		return false;
	}
	if (!isEscapeEdgeCaseRequiringNativeMatch(data)) {
		const canonicalKeyId = canonicalizeKeyId(keyId);
		if (canonicalKeyId === undefined) return false;
		const parsed = parseKey(data);
		if (parsed !== undefined) {
			const canonicalParsed = parsed.startsWith("alt+shift+")
				? `shift+alt+${parsed.slice("alt+shift+".length)}`
				: parsed;
			if (canonicalKeyId === canonicalParsed) return true;
			if (!kittyProtocolActive && data === "\x1b\x1f" && canonicalKeyId === "ctrl+alt+-") return true;
			return false;
		}
		return false;
	}
	const input = normalizeKeypadText(data);
	return (
		matchesPsmuxModifiedEnter(input, keyId) ||
		parseLegacyAltDigit(input) === keyId.trim().toLowerCase() ||
		nativeKeys.matchesKey(input, keyId, kittyProtocolActive)
	);
}

/**
 * Parse terminal input and return a normalized key identifier.
 *
 * Returns key names like "escape", "ctrl+c", "shift+tab", "alt+enter".
 * Returns undefined if the input is not a recognized key sequence.
 *
 * @param data - Raw input data from terminal
 */
export function parseKey(data: string): string | undefined {
	const len = data.length;
	if (len === 1) {
		const code = data.charCodeAt(0);
		return code <= 0x7f ? SINGLE_BYTE_PARSE_KEY[code] : undefined;
	}
	if (len === 0 || data.charCodeAt(0) !== 0x1b) {
		return undefined;
	}
	resetEscCacheIfNeeded(data);
	if (!lastEscParsedChecked) {
		const input = normalizeKeypadText(data);
		if (input !== data && input.length === 1) {
			const code = input.charCodeAt(0);
			lastEscParsedKey = code <= 0x7f ? SINGLE_BYTE_PARSE_KEY[code] : undefined;
		} else {
			lastEscParsedKey =
				parsePsmuxModifiedEnter(input) ??
				parseLegacyAltDigit(input) ??
				nativeKeys.parseKey(input, kittyProtocolActive) ??
				undefined;
		}
		lastEscParsedChecked = true;
	}
	return lastEscParsedKey;
}
