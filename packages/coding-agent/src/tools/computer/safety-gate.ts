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
	/** Currently focused AX element for keyboard actions (`type`, `keypress`), when known. */
	focusedElement?: SafetyAxElementContext;
	/** True when this action would re-send text already sent moments ago in the same session. */
	duplicateOfRecentSend?: boolean;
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
	opt: "option",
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
	eject: "eject",
	power: "power",
	arrowleft: "left",
	arrow_left: "left",
	arrowright: "right",
	arrow_right: "right",
	arrowup: "up",
	arrow_up: "up",
	arrowdown: "down",
	arrow_down: "down",
};

const TEXT_INPUT_ROLES: ReadonlySet<string> = new Set([
	"axtextfield",
	"axtextarea",
	"axsearchfield",
	"axcombobox",
	"axwebarea",
]);

const ACTIONABLE_RETURN_ROLES: ReadonlySet<string> = new Set([
	"axbutton",
	"axlink",
	"axmenuitem",
	"axmenubutton",
	"axpopupbutton",
]);

// Well-known API key, token, and private-key formats typed into a non-secure field.
const SECRET_TEXT_PATTERNS: ReadonlyArray<RegExp> = [
	/\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
	/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/,
	/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
	/\bglpat-[A-Za-z0-9_-]{16,}\b/,
	/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bAIza[0-9A-Za-z_-]{30,}\b/,
	/\bnpm_[A-Za-z0-9]{24,}\b/,
	/\bhf_[A-Za-z0-9]{20,}\b/,
	/-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/,
	/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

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

// High-severity targets that always ask confirmation even when `computer.safetyConfirmations=false`:
// payments/transfers, sign-in/credentials, signing/approval, empty trash, and system lock/power/logout.
const ALWAYS_CONFIRM_EN_RE =
	/\b(buy(?:s|ing)?|purchas(?:e|es|ing)|pay(?:s|ing)?|payments?|checkout|plac(?:e|es|ing)\s+(?:an?\s+|the\s+|your\s+)?orders?|order\s+now|transfer(?:s|ring)?|wires?|passwords?|passcodes?|passphrases?|credentials?|(?:api|secret|private)\s+keys?|sign(?:s|ing)?[\s-]*in|log(?:s|ging)?[\s-]*in|logins?|sign\s+(?:document|contract|agreement|transaction)|authoriz(?:e|es|ing)\s+(?:payment|transfer|access)|empty(?:ing)?\s+(?:the\s+)?trash|lock\s+screen|shut\s*down|restart(?:\s+(?:mac|computer|system|now))?|log\s*out|sign\s*out)\b/i;

const ALWAYS_CONFIRM_CJK_RE =
	/(?:결제|구매|주문하기|송금|이체|비밀번호|암호|로그인|전자\s*서명|서명하기|휴지통\s*비우기|화면\s*잠금|잠금\s*화면|시스템\s*종료|재시동|재시작|로그아웃|付款|支付|密码|密碼|登录|登入|清空废纸篓|清空廢紙簍|重新启动|關機|关机|購入|支払い|パスワード|ログイン|ゴミ箱を空にする|再起動|システム終了)/;

const ALWAYS_CONFIRM_LATIN_RE =
	/\b(payer|acheter|commander|pagar|comprar|bezahlen|kaufen|bestellen|überweisen|betalen|acquista(?:re)?|paga(?:re)?|connexion|mot\s+de\s+passe|iniciar\s+sesi[oó]n|contrase[nñ]a|anmelden|passwort|kennwort|senha|accedi|inloggen|wachtwoord|unterschreiben|red[eé]marrer|[eé]teindre|verrouiller|reiniciar|bloquear|neustarten|herunterfahren|sperren|abmelden|vider\s+la\s+corbeille|vaciar\s+papelera|papierkorb\s+leeren)\b/i;

// Standard confirmation targets (obey `computer.safetyConfirmations`): irreversible sends, deletes, and cancellations.
const RISKY_EN_RE =
	/\b(send(?:s|ing)?|submit(?:s|ting)?|submissions?|publish(?:es|ing)?|post(?:s|ing)?|tweet(?:s|ing)?|delet(?:e|es|ing|ions?)|remov(?:e|es|ing|al)|eras(?:e|es|ing|ure)|trash(?:es|ing)?|permanently|uninstall(?:s|ing)?|format|unsubscrib(?:e|es|ing)|cancel(?:s|ing|ling)?\s+(?:my\s+|the\s+|your\s+)?(?:subscriptions?|membership|plan|account|order))\b/i;

const RISKY_CJK_RE =
	/(?:전송|보내기|제출|삭제|지우기|영구\s*삭제|구독\s*취소|회원\s*탈퇴|발행|게시|删除|刪除|削除|送信)/;

const RISKY_LATIN_RE =
	/\b(envoyer|enviar|senden|absenden|versturen|invia(?:re)?|publier|publicar|ver[oö]ffentlichen|supprimer|effacer|eliminar|borrar|l[oö]schen|entfernen|excluir|apagar|elimina(?:re)?|verwijderen|d[eé]sinstaller|desinstalar|deinstallieren)\b/i;

// Action/launch labels that require confirmation when triggered via plain `Return` on a focused button/link.
const RETURN_LAUNCH_EN_RE =
	/\b(join|start|run|launch|call|dial|allow|grant|install|confirm|continue|accept|approve|proceed|share)\b/i;
const RETURN_LAUNCH_CJK_RE = /(?:참여|입장|시작|실행|통화|허용|설치|확인|계속|수락|승인|공유|参加|開始|実行|許可|確認)/;

// Safe dialog dismissal / back-out labels that should not trigger the enclosing dialog floor.
const BACKS_OUT_RE =
	/^(?:cancel|no|not now|don['’]?t\b.*|keep\b.*|close|back|dismiss|never mind|취소|닫기|아니요|아니오|나중에|유지|取消|关闭|關閉|キャンセル|閉じる|いいえ|annuler|fermer|non|cancelar|cerrar|abbrechen|schlie(?:ß|ss)en|nein|annulla|chiudi|annuleren|sluiten)$/i;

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

function isAlwaysConfirmRiskyText(text: string | undefined): boolean {
	if (!text) return false;
	const trimmed = text.trim();
	if (!trimmed) return false;
	return (
		ALWAYS_CONFIRM_EN_RE.test(trimmed) || ALWAYS_CONFIRM_CJK_RE.test(trimmed) || ALWAYS_CONFIRM_LATIN_RE.test(trimmed)
	);
}

function isRiskyText(text: string | undefined): boolean {
	if (!text) return false;
	const trimmed = text.trim();
	if (!trimmed) return false;
	return (
		isAlwaysConfirmRiskyText(trimmed) ||
		RISKY_EN_RE.test(trimmed) ||
		RISKY_CJK_RE.test(trimmed) ||
		RISKY_LATIN_RE.test(trimmed)
	);
}

function isReturnLaunchLabel(text: string | undefined): boolean {
	if (!text) return false;
	const trimmed = text.trim();
	if (!trimmed) return false;
	return RETURN_LAUNCH_EN_RE.test(trimmed) || RETURN_LAUNCH_CJK_RE.test(trimmed);
}

function isSecretLikeText(text: string): boolean {
	return SECRET_TEXT_PATTERNS.some(pattern => pattern.test(text));
}

function isTextInputRole(role: string | undefined): boolean {
	if (!role) return false;
	return TEXT_INPUT_ROLES.has(role.trim().toLowerCase());
}

function isActionableReturnRole(role: string | undefined): boolean {
	if (!role) return false;
	return ACTIONABLE_RETURN_ROLES.has(role.trim().toLowerCase());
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

	// 1. Hard deny: password/secure fields are never accessible (targeted or focused).
	if (isSecureAxElement(input.axElement) || isSecureAxElement(input.focusedElement)) {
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
		if (isSecretLikeText(input.text)) {
			return confirmOrAllow(
				"secret_text_entry",
				"typed text matches an API key, token, or private key pattern; confirm before entering it into a field",
				true,
			);
		}
		if (input.duplicateOfRecentSend) {
			return confirmOrAllow(
				"duplicate_send",
				"this exact message was already sent moments ago in this session; confirm before sending a duplicate",
			);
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
				hasCombo(keySet, ["control", "left"]) ||
				hasCombo(keySet, ["control", "right"]) ||
				hasCombo(keySet, ["control", "up"]) ||
				hasCombo(keySet, ["control", "down"]) ||
				keySet.has("mission_control");
			if (isGlobalSwitch) {
				return {
					action: "deny",
					rule: "display_scope_global_chord",
					reason: `key combination (${input.keys.join("+")}) switches apps or Spaces across monitors while a display scope is active`,
				};
			}
		}

		// Quit / close / lock-screen / log-out shortcuts ask even with confirmations off.
		if (hasCombo(keySet, ["cmd", "q"]) || hasCombo(keySet, ["cmd", "w"])) {
			const scopeNote =
				options.displayScopeActive && hasCombo(keySet, ["cmd", "q"])
					? " (including windows on other monitors)"
					: "";
			return confirmOrAllow(
				"close_or_quit_chord",
				`key combination (${input.keys.join("+")}) quits an app, locks/logs out, or closes a window/tab${scopeNote}`,
				true,
			);
		}
		if (hasCombo(keySet, ["control", "eject"]) || hasCombo(keySet, ["control", "power"])) {
			return confirmOrAllow(
				"system_power_or_lock_chord",
				`key combination (${input.keys.join("+")}) triggers a macOS sleep, restart, or shutdown action`,
				true,
			);
		}
		if (hasCombo(keySet, ["cmd", "shift", "delete"])) {
			return confirmOrAllow(
				"empty_trash_chord",
				`key combination (${input.keys.join("+")}) permanently empties the Trash`,
				true,
			);
		}
		if (hasCombo(keySet, ["cmd", "delete"])) {
			return confirmOrAllow("delete_chord", `key combination (${input.keys.join("+")}) deletes files or items`);
		}
		if (
			input.duplicateOfRecentSend &&
			(hasCombo(keySet, ["cmd", "return"]) ||
				hasCombo(keySet, ["cmd", "shift", "d"]) ||
				(normalizedKeys.length === 1 && normalizedKeys[0] === "return"))
		) {
			return confirmOrAllow(
				"duplicate_send",
				"this exact message was already sent moments ago in this session; confirm before sending a duplicate",
			);
		}
		if (hasCombo(keySet, ["cmd", "return"]) || hasCombo(keySet, ["cmd", "shift", "d"])) {
			return confirmOrAllow("send_chord", `key combination (${input.keys.join("+")}) sends a message or email`);
		}

		// Context-aware single-key rules when the focused AX element is known.
		if (input.focusedElement) {
			const focused = input.focusedElement;
			const isPlainDelete =
				normalizedKeys.length === 1 && (normalizedKeys[0] === "delete" || normalizedKeys[0] === "forwarddelete");
			if (isPlainDelete && !isTextInputRole(focused.role)) {
				return confirmOrAllow(
					"delete_outside_text_field",
					`plain ${input.keys[0]} while focus is on ${focused.role} (outside a text field) can delete selected items`,
				);
			}
			const isPlainReturn = normalizedKeys.length === 1 && normalizedKeys[0] === "return";
			if (isPlainReturn) {
				const ownFields = [focused.title, focused.label, focused.placeholder, focused.identifier];
				const primaryLabel = focused.title ?? focused.label ?? "";
				const alwaysOwn = ownFields.find(field => isAlwaysConfirmRiskyText(field));
				if (alwaysOwn) {
					return confirmOrAllow(
						"return_on_action_target",
						`Return activates focused ${focused.role} "${alwaysOwn}" (high-risk payment/login/system action)`,
						true,
					);
				}
				const riskyOwn = ownFields.find(field => isRiskyText(field));
				if (riskyOwn) {
					return confirmOrAllow(
						"return_on_action_target",
						`Return activates focused ${focused.role} "${riskyOwn}"`,
					);
				}
				if (focused.inDialog && isRiskyText(focused.dialogText) && !isBackOutLabel(primaryLabel)) {
					return confirmOrAllow(
						"return_on_action_target",
						`Return confirms focused ${focused.role}${primaryLabel ? ` "${primaryLabel}"` : ""} inside a high-risk dialog`,
						isAlwaysConfirmRiskyText(focused.dialogText),
					);
				}
				if (isActionableReturnRole(focused.role)) {
					const launchField = ownFields.find(field => isReturnLaunchLabel(field));
					if (launchField) {
						return confirmOrAllow(
							"return_on_action_target",
							`Return activates focused ${focused.role} "${launchField}"`,
						);
					}
				}
			}
		}
	}

	// 5. Risky AX element name & dialog floor: AX actions and coordinate actions with live hit-test context.
	if (TARGETED_INPUT_ACTIONS.has(input.action) && input.axElement) {
		const el = input.axElement;
		const ownFields = [el.title, el.label, el.placeholder, el.identifier];
		const matchedAlwaysOwn = ownFields.find(field => isAlwaysConfirmRiskyText(field));
		if (matchedAlwaysOwn) {
			return confirmOrAllow(
				"risky_ax_element",
				`${describeTarget(el)} (${el.role} "${matchedAlwaysOwn}") matches a payment, credential, signing, or system-power action`,
				true,
			);
		}
		if (input.duplicateOfRecentSend) {
			return confirmOrAllow(
				"duplicate_send",
				`${describeTarget(el)} would re-send the same message sent moments ago in this session`,
			);
		}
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
				const alwaysDialog = isAlwaysConfirmRiskyText(el.dialogText);
				return confirmOrAllow(
					"risky_ax_dialog",
					`${describeTarget(el)} (${el.role}${primaryLabel ? ` "${primaryLabel}"` : ""}) is inside a high-risk dialog`,
					alwaysDialog,
				);
			}
		}
	}

	// 6. Duplicate send check when no axElement metadata was attached.
	if (input.duplicateOfRecentSend) {
		return confirmOrAllow(
			"duplicate_send",
			"this exact message was already sent moments ago in this session; confirm before sending a duplicate",
		);
	}

	// Other non-input actions (wait_for, claim, release, live_start/frame/stop, isolate_stop,
	// isolate_move) post no input to a target element and fall through to allow; mode ceilings,
	// leases, and exclusion policy are enforced by the caller.
	return { action: "allow" };
}
