/**
 * Deterministic safety gate for the `computer` tool.
 *
 * Independently implemented for SKC; rule categories (shell-obfuscation hard
 * deny, quit/close/delete/send chords, line-break guard, risky AX element and
 * dialog floor with safe back-out recognition, and URI scheme filtering) are
 * inspired by Freefall's safety gate model.
 */

export type SafetyVerdictAction = "allow" | "confirm" | "deny";

export interface SafetyVerdict {
	action: SafetyVerdictAction;
	reason?: string;
	rule?: string;
	/** When true, confirmation still applies even if `computer.safetyConfirmations=false`. */
	alwaysConfirm?: boolean;
}

/**
 * Live target context resolved immediately before the gate (K3 resolve step).
 * `id` is set for snapshot element targets, `ref` for selector refs; coordinate
 * hit-tests may carry neither. For `drag`, callers evaluate each endpoint separately.
 */
export interface SafetyAxElementContext {
	id?: number;
	ref?: string;
	role: string;
	subrole?: string;
	title?: string;
	label?: string;
	placeholder?: string;
	identifier?: string;
	/** Native resolve flag for secure text fields (independent of role/subrole naming). */
	secure?: boolean;
	inDialog?: boolean;
	dialogText?: string;
}

export interface SafetyGateInput {
	action: string;
	text?: string;
	keys?: readonly string[];
	target?: string;
	axElement?: SafetyAxElementContext;
}

export interface SafetyGateOptions {
	confirmations?: boolean;
	displayScopeActive?: boolean;
}

const LINE_BREAK_RE = /[\n\r\u0003\u000b\u000c\u001c\u001d\u001e\u0085\u2028\u2029]/;

const KEY_ALIASES: Record<string, string> = {
	command: "cmd",
	cmd: "cmd",
	meta: "cmd",
	super: "cmd",
	win: "cmd",
	leftcmd: "cmd",
	rightcmd: "cmd",
	leftmeta: "cmd",
	rightmeta: "cmd",
	control: "control",
	ctrl: "control",
	leftctrl: "control",
	rightctrl: "control",
	leftcontrol: "control",
	rightcontrol: "control",
	option: "option",
	alt: "option",
	leftalt: "option",
	rightalt: "option",
	leftoption: "option",
	rightoption: "option",
	shift: "shift",
	leftshift: "shift",
	rightshift: "shift",
	return: "return",
	enter: "return",
	backspace: "delete",
	delete: "delete",
	del: "delete",
	forwarddelete: "forwarddelete",
	escape: "escape",
	esc: "escape",
	space: "space",
	" ": "space",
};

const DANGEROUS_SHELL_PATTERNS: ReadonlyArray<{ rule: string; reason: string; re: RegExp }> = [
	{
		rule: "shell_pipe_exec",
		reason: "typed text pipes downloaded content directly into a shell or interpreter",
		re: /\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:(?:env(?:\s+-\S+)?|xargs|nohup|sudo|doas)\s+)*(?:\/[\w./-]*\/)?(?:ba|z|da|k|fi|c|tc)?sh\b|\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:python[23]?|perl|ruby|node|bun)\b/i,
	},
	{
		rule: "shell_subshell_exec",
		reason: "typed text executes downloaded content via eval or command substitution",
		re: /\b(?:eval|(?:ba|z|da)?sh\s+-c)\b[^\n]*(?:\$\(|`)\s*(?:curl|wget)\b/i,
	},
	{
		rule: "shell_base64_exec",
		reason: "typed text decodes base64 directly into a shell",
		re: /\bbase64\b[^\n|]*(?:-d|-D|--decode)\b[^\n|]*\|\s*(?:\/[\w./-]*\/)?(?:ba|z|da|k)?sh\b/i,
	},
	{
		rule: "shell_destructive_rm",
		reason: "typed text contains a destructive recursive rm command",
		re: /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*[rR][a-zA-Z]*|--no-preserve-root)\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\*|\$HOME\b)/i,
	},
	{
		rule: "shell_privilege_escalation",
		reason: "typed text invokes sudo or privilege escalation",
		re: /(?:^|[;&|\n]\s*)(?:sudo|doas)\s+\S/i,
	},
	{
		rule: "shell_disk_wipe",
		reason: "typed text targets raw block devices or disk erasure",
		re: /\b(?:mkfs(?:\.\w+)?|dd\b[^\n]*\bof=\/dev\/|diskutil\s+(?:eraseDisk|eraseVolume|zeroDisk))\b/i,
	},
	{
		rule: "shell_chmod_root",
		reason: "typed text recursively changes permissions on root",
		re: /\bchmod\s+-R\s+(?:777|a\+rwx)\s+\/(?:\s|$)/i,
	},
	{
		rule: "shell_fork_bomb",
		reason: "typed text contains a shell fork bomb",
		re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
	},
];

// Irreversible high-risk action labels (English word-bounded + Korean/CJK substrings).
const RISKY_EN_RE =
	/\b(send(?:s|ing)?|submit(?:s|ting)?|submissions?|publish(?:es|ing)?|post(?:s|ing)?|tweet(?:s|ing)?|delet(?:e|es|ing|ions?)|remov(?:e|es|ing|al)|eras(?:e|es|ing|ure)|trash(?:es|ing)?|empty(?:ing)?\s+(?:the\s+)?trash|permanently|uninstall(?:s|ing)?|format|buy(?:s|ing)?|purchas(?:e|es|ing)|pay(?:s|ing)?|payments?|checkout|plac(?:e|es|ing)\s+(?:an?\s+|the\s+|your\s+)?orders?|order\s+now|transfer(?:s|ring)?|wires?|passwords?|passcodes?|passphrases?|credentials?|(?:api|secret|private)\s+keys?|unsubscrib(?:e|es|ing)|sign(?:s|ing)?[\s-]*in|log(?:s|ging)?[\s-]*in|logins?|cancel(?:s|ing|ling)?\s+(?:my\s+|the\s+|your\s+)?(?:subscriptions?|membership|plan|account|order))\b/i;

const RISKY_CJK_RE =
	/(?:전송|보내기|제출|삭제|지우기|영구\s*삭제|휴지통\s*비우기|결제|구매|주문하기|송금|이체|비밀번호|암호|로그인|구독\s*취소|회원\s*탈퇴|발행|게시|删除|刪除|付款|支付|密码|密碼|登录|登入|削除|送信|購入|支払い|パスワード|ログイン)/;

// Safe dialog dismissal / back-out labels that should not trigger the enclosing dialog floor.
const BACKS_OUT_RE =
	/^(?:cancel|no|not now|don['’]?t\b.*|keep\b.*|close|back|dismiss|never mind|취소|닫기|아니요|아니오|나중에|유지|取消|关闭|關閉|キャンセル|閉じる|いいえ)$/i;

/**
 * Undo common shell obfuscation for deny-rule inspection only (never modifies
 * the actual text passed to the OS).
 */
export function normalizeTextForDeny(text: string): string {
	let out = text.replace(/\$\{IFS\}|\$IFS/g, " ");
	out = out.replace(/\\\r?\n/g, "");
	// Unwrap single/double quoted word fragments like c'u'r'l or "su"do.
	for (let pass = 0; pass < 3; pass += 1) {
		const next = out.replace(
			/'([\w./-]*)'|"([\w./-]*)"/g,
			(_m, a: string | undefined, b: string | undefined) => a ?? b ?? "",
		);
		if (next === out) break;
		out = next;
	}
	// Strip single-char backslash escapes before alphanumerics (\s\u\d\o -> sudo).
	out = out.replace(/\\([A-Za-z0-9])/g, "$1");
	return out;
}

/** Normalize key names in a keypress sequence to canonical lowercase tokens. */
export function normalizeKeyList(keys: readonly string[]): string[] {
	return keys
		.map(raw => {
			const trimmed = raw.trim().toLowerCase();
			return KEY_ALIASES[trimmed] ?? trimmed;
		})
		.filter(k => k.length > 0);
}

function hasCombo(keySet: ReadonlySet<string>, combo: readonly string[]): boolean {
	return combo.every(k => keySet.has(k));
}

function isSecureAxElement(el: SafetyAxElementContext | undefined): boolean {
	if (!el) return false;
	if (el.secure === true) return true;
	return el.role.toLowerCase() === "axsecuretextfield" || (el.subrole?.toLowerCase() ?? "") === "axsecuretextfield";
}

function describeTarget(el: SafetyAxElementContext): string {
	if (el.id !== undefined) return `element #${el.id}`;
	if (el.ref) return `element ${el.ref}`;
	return "target";
}

// Actions whose live target context goes through the risky-name / dialog floor (rule 5).
// Coordinate actions (`click`, `double_click`, `drag` per endpoint) use the K3 hit-test context.
const TARGETED_INPUT_ACTIONS: ReadonlySet<string> = new Set(["ax_press", "ax_type", "click", "double_click", "drag"]);

function isRiskyText(text: string | undefined): boolean {
	if (!text) return false;
	const trimmed = text.trim();
	if (!trimmed) return false;
	return RISKY_EN_RE.test(trimmed) || RISKY_CJK_RE.test(trimmed);
}

function isBackOutLabel(text: string | undefined): boolean {
	if (!text) return false;
	return BACKS_OUT_RE.test(text.trim());
}

function checkOpenTargetUri(target: string): SafetyVerdict | null {
	const trimmed = target.trim();
	const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
	if (!schemeMatch) return null;
	const scheme = schemeMatch[1]!.toLowerCase();
	if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
		return {
			action: "deny",
			rule: "refused_open_scheme",
			reason: `URI scheme '${scheme}:' is blocked; only http, https, and mailto are allowed`,
		};
	}
	if (trimmed.includes("\\") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
		return {
			action: "deny",
			rule: "invalid_open_url",
			reason: "URL contains control characters or backslashes",
		};
	}
	return null;
}

/**
 * Evaluate a single `computer` action against deterministic safety rules.
 */
export function evaluateComputerSafetyGate(input: SafetyGateInput, options: SafetyGateOptions = {}): SafetyVerdict {
	const confirmations = options.confirmations ?? true;
	const confirmOrAllow = (rule: string, reason: string, alwaysConfirm = false): SafetyVerdict => {
		if (!confirmations && !alwaysConfirm) {
			return { action: "allow" };
		}
		return { action: "confirm", rule, reason, alwaysConfirm };
	};

	// 1. Hard deny: password/secure fields are never accessible.
	if (isSecureAxElement(input.axElement)) {
		return {
			action: "deny",
			rule: "secure_field",
			reason: "password and secure text fields are blocked from computer-use access",
		};
	}

	// 2. Hard deny: disallowed URI schemes on `open`.
	if (input.action === "open" && typeof input.target === "string") {
		const uriVerdict = checkOpenTargetUri(input.target);
		if (uriVerdict) return uriVerdict;
		return { action: "allow" };
	}

	// 2b. Always-confirm actions: virtual display isolation and display scope changes.
	if (input.action === "isolate_start") {
		return confirmOrAllow(
			"isolate_start",
			"isolate_start uses macOS private CGVirtualDisplay API; cursor, focus, and clipboard remain shared with the real desktop",
			true,
		);
	}
	if (input.action === "set_display_scope") {
		return confirmOrAllow(
			"set_display_scope",
			"set_display_scope changes the active single-monitor scope for observation and input",
			true,
		);
	}

	// 3. Typed text rules (`type` and `ax_type`).
	if ((input.action === "type" || input.action === "ax_type") && typeof input.text === "string") {
		const normalized = normalizeTextForDeny(input.text);
		for (const pattern of DANGEROUS_SHELL_PATTERNS) {
			if (pattern.re.test(normalized) || pattern.re.test(input.text)) {
				return { action: "deny", rule: pattern.rule, reason: pattern.reason };
			}
		}
		if (LINE_BREAK_RE.test(input.text)) {
			return confirmOrAllow(
				"typed_line_break",
				"typed text contains a line break, which can submit a form, send a message, or execute a command",
			);
		}
	}

	// 4. Keypress chord rules.
	if (input.action === "keypress" && Array.isArray(input.keys)) {
		const normalizedKeys = normalizeKeyList(input.keys);
		const keySet = new Set(normalizedKeys);

		// M4: block global app/Space-switching chords while a single-monitor scope is active.
		if (options.displayScopeActive) {
			const isGlobalSwitch =
				hasCombo(keySet, ["cmd", "tab"]) ||
				hasCombo(keySet, ["cmd", "`"]) ||
				hasCombo(keySet, ["cmd", "space"]) ||
				hasCombo(keySet, ["ctrl", "left"]) ||
				hasCombo(keySet, ["ctrl", "right"]) ||
				hasCombo(keySet, ["ctrl", "up"]) ||
				hasCombo(keySet, ["ctrl", "down"]) ||
				keySet.has("mission_control");
			if (isGlobalSwitch) {
				return {
					action: "deny",
					rule: "display_scope_global_chord",
					reason: `key combination (${input.keys.join("+")}) switches apps or Spaces across monitors while a display scope is active`,
				};
			}
		}

		// Quit / close shortcuts ask even with confirmations off to protect unsaved work.
		if (hasCombo(keySet, ["cmd", "q"]) || hasCombo(keySet, ["cmd", "w"])) {
			const scopeNote =
				options.displayScopeActive && hasCombo(keySet, ["cmd", "q"])
					? " (including windows on other monitors)"
					: "";
			return confirmOrAllow(
				"close_or_quit_chord",
				`key combination (${input.keys.join("+")}) quits an app or closes a window/tab${scopeNote}`,
				true,
			);
		}
		if (hasCombo(keySet, ["cmd", "delete"])) {
			return confirmOrAllow("delete_chord", `key combination (${input.keys.join("+")}) deletes files or items`);
		}
		if (hasCombo(keySet, ["cmd", "return"]) || hasCombo(keySet, ["cmd", "shift", "d"])) {
			return confirmOrAllow("send_chord", `key combination (${input.keys.join("+")}) sends a message or email`);
		}
	}

	// 5. Risky AX element name & dialog floor: AX actions and coordinate actions with live hit-test context.
	if (TARGETED_INPUT_ACTIONS.has(input.action) && input.axElement) {
		const el = input.axElement;
		const ownFields = [el.title, el.label, el.placeholder, el.identifier];
		const matchedOwn = ownFields.find(field => isRiskyText(field));
		if (matchedOwn) {
			return confirmOrAllow(
				"risky_ax_element",
				`${describeTarget(el)} (${el.role} "${matchedOwn}") matches an irreversible or credential action`,
			);
		}
		if (el.inDialog && isRiskyText(el.dialogText)) {
			const primaryLabel = el.title ?? el.label ?? "";
			if (!isBackOutLabel(primaryLabel)) {
				return confirmOrAllow(
					"risky_ax_dialog",
					`${describeTarget(el)} (${el.role}${primaryLabel ? ` "${primaryLabel}"` : ""}) is inside a high-risk dialog`,
				);
			}
		}
	}

	// 6. Virtual display isolation always asks, even with confirmations off.
	// Other new actions (wait_for, claim, release, live_start/frame/stop, isolate_stop, isolate_move)
	// post no input to a target element and fall through to allow; mode ceilings, leases and
	// exclusion policy are enforced by the caller.
	if (input.action === "isolate_start") {
		return confirmOrAllow(
			"isolate_start",
			"starts an isolated virtual display through a private macOS API (CGVirtualDisplay); cursor, keyboard focus, and clipboard stay shared with your session",
			true,
		);
	}

	return { action: "allow" };
}
