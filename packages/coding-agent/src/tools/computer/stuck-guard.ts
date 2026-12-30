/**
 * Post-action verification, stuck-run early stopping, and duplicate-send
 * tracking for the `computer` tool.
 *
 * Independently implemented for SKC; per-step typing verification, no-progress
 * loop aborting, and duplicate-send detection are inspired by Freefall's
 * v0.3.1–v0.4.0 reliability improvements.
 */
import * as crypto from "node:crypto";
import type { ComputerScreenshotDetails, NativeAxSnapshot, SingleComputerParams } from "../computer";
import { normalizeKeyList, type SafetyAxElementContext } from "./safety-gate";

export const STUCK_REPEAT_THRESHOLD = 3;
export const STUCK_NO_CHANGE_THRESHOLD = 3;
export const RECENT_SEND_WINDOW_MS = 60_000;
const MAX_RECENT_SENDS = 8;
const MAX_VERIFY_PREVIEW_LEN = 100;

export const TEXT_INPUT_ROLES: ReadonlySet<string> = new Set([
	"axtextfield",
	"axtextarea",
	"axsearchfield",
	"axcombobox",
	"axwebarea",
]);

const BLIND_REPEAT_EXEMPT_KEYS: ReadonlySet<string> = new Set([
	"up",
	"down",
	"left",
	"right",
	"tab",
	"shift+tab",
	"delete",
	"forwarddelete",
	"space",
	"pageup",
	"pagedown",
	"home",
	"end",
	"cmd+z",
	"cmd+shift+z",
]);

const SEND_LABEL_EN_RE = /\b(send|post|submit|tweet|publish)\b/i;
const SEND_LABEL_MULTI_RE = /(?:전송|보내기|제출|게시|발행|送信|envoyer|enviar|senden|absenden|invia|versturen)/i;
const CONTROL_OR_BREAK_RE = /[\n\r\t\u0000-\u001f]/;

export function isTextInputRole(role: string | undefined): boolean {
	if (!role) return false;
	return TEXT_INPUT_ROLES.has(role.trim().toLowerCase());
}

function sha256Short(parts: readonly string[]): string {
	const hash = crypto.createHash("sha256");
	for (const part of parts) {
		hash.update(part);
		hash.update("\u0000");
	}
	return hash.digest("hex").slice(0, 24);
}

function normalizeMessageForHash(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

function isSendTargetLabel(el: SafetyAxElementContext | undefined): boolean {
	if (!el) return false;
	const fields = [el.title, el.label, el.identifier];
	return fields.some(field => {
		if (!field) return false;
		const trimmed = field.trim();
		return trimmed.length > 0 && (SEND_LABEL_EN_RE.test(trimmed) || SEND_LABEL_MULTI_RE.test(trimmed));
	});
}

function isSendChord(keys: readonly string[]): boolean {
	const normalized = normalizeKeyList(keys);
	const set = new Set(normalized);
	if (normalized.length === 1 && normalized[0] === "return") return true;
	if (set.has("cmd") && set.has("return")) return true;
	if (set.has("cmd") && set.has("shift") && set.has("d")) return true;
	return false;
}

export interface DriveTypeVerification {
	ok: boolean;
	reason?: string;
}

/**
 * Verify a live Drive `type` step against pre- and post-action focused AX
 * element snapshots. Never echoes typed text in error diagnostics.
 */
export function verifyDriveTypeResult(
	before: NativeAxSnapshot | null | undefined,
	after: NativeAxSnapshot | null | undefined,
	typedText: string,
): DriveTypeVerification {
	if (!typedText || CONTROL_OR_BREAK_RE.test(typedText)) return { ok: true };
	const beforeEl = before?.elements[0];
	if (!before || !beforeEl || !isTextInputRole(beforeEl.role)) return { ok: true };
	const afterEl = after?.elements[0];
	if (!after || !afterEl) return { ok: true };

	if (after.pid !== before.pid) {
		return {
			ok: false,
			reason: "focus moved to a different application during type; inspect the screen before continuing",
		};
	}
	if (beforeEl.ref && afterEl.ref && beforeEl.ref !== afterEl.ref) {
		return {
			ok: false,
			reason: "focus moved to a different control during type; inspect the screen before continuing",
		};
	}
	if (beforeEl.valuePreview !== undefined && afterEl.valuePreview !== undefined) {
		const beforeVal = beforeEl.valuePreview;
		const afterVal = afterEl.valuePreview;
		if (beforeVal.length + typedText.length <= MAX_VERIFY_PREVIEW_LEN) {
			if (typedText.trim().length > 0 && afterVal === beforeVal) {
				return {
					ok: false,
					reason: "focused text field value did not change after type (field may be occluded or read-only)",
				};
			}
			if (
				typedText.length >= 2 &&
				beforeVal.length + typedText.length * 2 <= MAX_VERIFY_PREVIEW_LEN &&
				afterVal === `${beforeVal}${typedText}${typedText}`
			) {
				return {
					ok: false,
					reason: "typed text appeared duplicated in the focused text field",
				};
			}
		}
	}
	return { ok: true };
}

/** Compact content-free digest of an AX snapshot for change detection. */
export function fingerprintSnapshot(snapshot: NativeAxSnapshot): string {
	const parts: string[] = [
		"ax",
		String(snapshot.pid),
		snapshot.appId ?? snapshot.bundleId ?? "",
		...(snapshot.windowTitles ?? []),
	];
	for (const el of snapshot.elements) {
		parts.push(
			`${el.ref ?? el.id}|${el.role}|${el.enabled ? "1" : "0"}|${el.title ?? ""}|${el.valuePreview ?? ""}|${Math.round(el.x / 4)},${Math.round(el.y / 4)}`,
		);
	}
	return sha256Short(parts);
}

/** Compact content-free digest of a focused element snapshot. */
export function fingerprintFocused(snapshot: NativeAxSnapshot | null | undefined): string | undefined {
	const el = snapshot?.elements[0];
	if (!snapshot || !el) return undefined;
	return sha256Short([
		"focus",
		String(snapshot.pid),
		el.ref ?? String(el.id),
		el.role,
		el.title ?? "",
		el.label ?? "",
		el.valuePreview ?? "",
		el.enabled ? "1" : "0",
	]);
}

/** Compact digest of a screenshot result (pixels when available, else geometry/size). */
export function fingerprintScreenshot(shot: ComputerScreenshotDetails, rawSource?: unknown): string {
	const candidate =
		rawSource && typeof rawSource === "object" && "screenshot" in rawSource
			? (rawSource as { screenshot?: unknown }).screenshot
			: rawSource;
	const png =
		candidate && typeof candidate === "object" && "png" in candidate
			? (candidate as { png?: Uint8Array | Buffer | ArrayBuffer | string }).png
			: undefined;
	const hash = crypto.createHash("sha256");
	hash.update(`shot:${shot.widthPx}x${shot.heightPx}:${shot.displayEpoch ?? 0}:${shot.pngBytes ?? 0}:`);
	if (typeof png === "string") {
		hash.update(png);
	} else if (png instanceof ArrayBuffer) {
		hash.update(new Uint8Array(png));
	} else if (png instanceof Uint8Array) {
		hash.update(png);
	}
	return hash.digest("hex").slice(0, 24);
}

export interface ActionSignature {
	signature: string;
	exemptFromBlindRepeat: boolean;
	label: string;
}

/**
 * Derive a quantized signature for mutating actions so repeated identical
 * clicks or presses on the same dead spot can be detected early.
 */
export function computeActionSignature(params: SingleComputerParams): ActionSignature | undefined {
	switch (params.action) {
		case "click":
		case "double_click": {
			const button = params.button ?? "left";
			if ("ref" in params && params.ref) {
				return {
					signature: `${params.action}:ref:${params.ref}:${button}`,
					exemptFromBlindRepeat: false,
					label: `${params.action} on ${params.ref}`,
				};
			}
			const qx = Math.round((params.x ?? 0) / 8);
			const qy = Math.round((params.y ?? 0) / 8);
			return {
				signature: `${params.action}:pt:${qx},${qy}:${button}`,
				exemptFromBlindRepeat: false,
				label: `${params.action} at (${params.x},${params.y})`,
			};
		}
		case "ax_press":
		case "ax_focus": {
			const target = params.ref ?? `${params.snapshot_id ?? "latest"}:${params.element_id}`;
			return {
				signature: `${params.action}:${target}`,
				exemptFromBlindRepeat: false,
				label: `${params.action} on ${params.ref ?? `#${params.element_id}`}`,
			};
		}
		case "ax_type": {
			const target = params.ref ?? `${params.snapshot_id ?? "latest"}:${params.element_id}`;
			const textHash = sha256Short([params.text]);
			return {
				signature: `ax_type:${target}:${params.replace ?? true}:${textHash}`,
				exemptFromBlindRepeat: false,
				label: `ax_type on ${params.ref ?? `#${params.element_id}`}`,
			};
		}
		case "type": {
			return {
				signature: `type:${sha256Short([params.text])}`,
				exemptFromBlindRepeat: false,
				label: "type",
			};
		}
		case "keypress": {
			const combo = normalizeKeyList(params.keys).join("+");
			return {
				signature: `keypress:${combo}`,
				exemptFromBlindRepeat: BLIND_REPEAT_EXEMPT_KEYS.has(combo),
				label: `keypress [${params.keys.join("+")}]`,
			};
		}
		case "drag": {
			const sx = Math.round(params.x / 8);
			const sy = Math.round(params.y / 8);
			const ex = Math.round(params.to_x / 8);
			const ey = Math.round(params.to_y / 8);
			return {
				signature: `drag:${sx},${sy}->${ex},${ey}:${params.button ?? "left"}`,
				exemptFromBlindRepeat: false,
				label: `drag (${params.x},${params.y})->(${params.to_x},${params.to_y})`,
			};
		}
		case "scroll":
		case "move": {
			return {
				signature: `${params.action}:${Math.round(params.x / 16)},${Math.round(params.y / 16)}`,
				exemptFromBlindRepeat: true,
				label: params.action,
			};
		}
		default:
			return undefined;
	}
}

export interface StuckCheckResult {
	stuck: boolean;
	reason?: string;
}

/**
 * Per-session reliability guard that detects no-progress action loops and
 * duplicate message sends without storing raw typed text.
 */
export class ComputerSessionGuard {
	#lastStateKey: string | undefined;
	#stateVersion = 0;
	#lastActionSig: string | undefined;
	#lastActionStateVersion = -1;
	#repeatCount = 0;
	#noChangeCount = 0;
	#pendingTyped: { hash: string; at: number } | undefined;
	#recentSent: Array<{ hash: string; at: number }> = [];

	/** Record an observed UI state key; returns true if the state changed. */
	observeState(stateKey: string | undefined): boolean {
		if (!stateKey) return false;
		if (stateKey === this.#lastStateKey) return false;
		this.#lastStateKey = stateKey;
		this.#stateVersion += 1;
		this.#repeatCount = 0;
		this.#noChangeCount = 0;
		return true;
	}

	/** Reset loop counters after an explicit context switch (e.g. open, display scope, wait_for). */
	resetProgress(): void {
		this.#stateVersion += 1;
		this.#repeatCount = 0;
		this.#noChangeCount = 0;
	}

	/** Check before dispatching a mutating action whether the exact same step is looping without progress. */
	checkBeforeAction(params: SingleComputerParams): StuckCheckResult {
		const sig = computeActionSignature(params);
		if (!sig || sig.exemptFromBlindRepeat) return { stuck: false };
		if (
			sig.signature === this.#lastActionSig &&
			this.#lastActionStateVersion === this.#stateVersion &&
			this.#repeatCount + 1 >= STUCK_REPEAT_THRESHOLD
		) {
			return {
				stuck: true,
				reason: `repeated identical ${sig.label} ${STUCK_REPEAT_THRESHOLD} times with no observed UI change; inspect the current state and try a different approach`,
			};
		}
		return { stuck: false };
	}

	/**
	 * Record a completed mutating action and optional before/after observed
	 * state keys. Returns `{ stuck: true }` if 3 consecutive actions produced no
	 * observed UI change.
	 */
	recordActionOutcome(
		params: SingleComputerParams,
		beforeStateKey: string | undefined,
		afterStateKey: string | undefined,
	): StuckCheckResult {
		const sig = computeActionSignature(params);
		if (!sig) return { stuck: false };

		if (afterStateKey && afterStateKey !== this.#lastStateKey) {
			this.observeState(afterStateKey);
		}

		if (beforeStateKey !== undefined && afterStateKey !== undefined) {
			if (beforeStateKey === afterStateKey) {
				this.#noChangeCount += 1;
				if (this.#noChangeCount >= STUCK_NO_CHANGE_THRESHOLD) {
					return {
						stuck: true,
						reason: `${STUCK_NO_CHANGE_THRESHOLD} consecutive computer actions produced no observed UI change; inspect the screen and change strategy`,
					};
				}
			} else {
				this.#noChangeCount = 0;
			}
		}

		if (!sig.exemptFromBlindRepeat) {
			if (sig.signature === this.#lastActionSig && this.#lastActionStateVersion === this.#stateVersion) {
				this.#repeatCount += 1;
			} else {
				this.#lastActionSig = sig.signature;
				this.#lastActionStateVersion = this.#stateVersion;
				this.#repeatCount = 1;
			}
		}

		return { stuck: false };
	}

	/**
	 * Observe a post-action screenshot for a mutating step. Resets loop counters
	 * when pixels change; flags `stuck` after consecutive unchanged frames.
	 */
	recordPostActionScreenshot(
		params: SingleComputerParams,
		beforeShotKey: string | undefined,
		afterShotKey: string,
	): StuckCheckResult {
		const sig = computeActionSignature(params);
		if (!sig) {
			this.observeState(afterShotKey);
			return { stuck: false };
		}
		if (beforeShotKey === undefined) {
			this.observeState(afterShotKey);
			return { stuck: false };
		}
		if (beforeShotKey === afterShotKey) {
			this.#noChangeCount += 1;
			if (this.#noChangeCount >= STUCK_NO_CHANGE_THRESHOLD) {
				return {
					stuck: true,
					reason: `${STUCK_NO_CHANGE_THRESHOLD} consecutive computer actions produced identical screenshots with no visual change; inspect the screen and change strategy`,
				};
			}
			return { stuck: false };
		}
		this.observeState(afterShotKey);
		return { stuck: false };
	}

	#pruneRecentSends(now: number): void {
		const cutoff = now - RECENT_SEND_WINDOW_MS;
		this.#recentSent = this.#recentSent.filter(entry => entry.at >= cutoff);
		if (this.#pendingTyped && this.#pendingTyped.at < cutoff) {
			this.#pendingTyped = undefined;
		}
	}

	/** Whether this action would re-send the same message text sent recently in this session. */
	isDuplicateSend(
		params: SingleComputerParams,
		targetElement: SafetyAxElementContext | undefined,
		now: number = Date.now(),
	): boolean {
		this.#pruneRecentSends(now);
		if (params.action === "type" || params.action === "ax_type") {
			if (!/[\r\n]/.test(params.text)) return false;
			const normalized = normalizeMessageForHash(params.text);
			if (!normalized) return false;
			const hash = sha256Short([normalized]);
			return this.#recentSent.some(entry => entry.hash === hash);
		}
		const isSendAction =
			(params.action === "keypress" && isSendChord(params.keys)) ||
			((params.action === "click" || params.action === "ax_press") && isSendTargetLabel(targetElement));
		if (!isSendAction || !this.#pendingTyped) return false;
		return this.#recentSent.some(entry => entry.hash === this.#pendingTyped!.hash);
	}

	/** Record a completed typing or send action for duplicate-send tracking. */
	recordTypedOrSent(
		params: SingleComputerParams,
		targetElement: SafetyAxElementContext | undefined,
		now: number = Date.now(),
	): void {
		this.#pruneRecentSends(now);
		if (params.action === "type" || params.action === "ax_type") {
			const normalized = normalizeMessageForHash(params.text);
			if (!normalized) return;
			const hash = sha256Short([normalized]);
			if (/[\r\n]/.test(params.text)) {
				this.#pushSentHash(hash, now);
				this.#pendingTyped = undefined;
			} else {
				this.#pendingTyped = { hash, at: now };
			}
			return;
		}
		const isSendAction =
			(params.action === "keypress" && isSendChord(params.keys)) ||
			((params.action === "click" || params.action === "ax_press") && isSendTargetLabel(targetElement));
		if (isSendAction && this.#pendingTyped) {
			this.#pushSentHash(this.#pendingTyped.hash, now);
			this.#pendingTyped = undefined;
		}
	}

	#pushSentHash(hash: string, now: number): void {
		this.#recentSent = this.#recentSent.filter(entry => entry.hash !== hash);
		this.#recentSent.push({ hash, at: now });
		if (this.#recentSent.length > MAX_RECENT_SENDS) {
			this.#recentSent.shift();
		}
	}
}
