/**
 * Per-app operational notes for the `computer` tool.
 *
 * Stored in `<agentDir>/computer/app-notes.json` (user overrides merged over a
 * small built-in table of known macOS Accessibility quirks) and attached to
 * `inspect_elements` responses for non-excluded apps.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, sanitizeDisplayLine } from "@sayknow-cli/utils";
import { replaceTabs } from "../render-utils";

export const COMPUTER_APP_NOTES_FILENAME = "app-notes.json";
export const MAX_APP_NOTE_CHARS = 240;
export const MAX_APP_NOTES = 200;

export const BUILTIN_APP_NOTES: Readonly<Record<string, string>> = {
	"com.microsoft.vscode":
		"Electron app: custom editor inputs may ignore AXValue; if ax_type fails verification, click the target field and use Drive type.",
	"com.todesktop.230313mzl4w4u92":
		"Electron app: custom editor inputs may ignore AXValue; if ax_type fails verification, click the target field and use Drive type.",
	"com.tinyspeck.slackmacgap":
		"Electron app: message composer may ignore AXValue; if ax_type fails verification, click the composer and use Drive type.",
	"com.hnc.discord":
		"Electron app: message composer may ignore AXValue; if ax_type fails verification, click the composer and use Drive type.",
	"notion.id":
		"Electron app: block editors may ignore AXValue; prefer clicking the block and using Drive type when ax_type fails verification.",
	"com.google.chrome":
		"Browser: prefer the browser tool for web page tasks; for native dialogs/toolbars use AX refs, and use Drive click+type for canvas or web inputs.",
	"com.apple.safari":
		"Browser: prefer the browser tool for web page tasks; for native dialogs/toolbars use AX refs, and use Drive click+type for canvas or web inputs.",
	"company.thebrowser.browser":
		"Browser: prefer the browser tool for web page tasks; for native dialogs/toolbars use AX refs, and use Drive click+type for canvas or web inputs.",
	"com.apple.terminal":
		"Terminal emulator: prefer the bash tool over GUI typing; Accessibility does not reliably expose terminal buffer text.",
	"com.googlecode.iterm2":
		"Terminal emulator: prefer the bash tool over GUI typing; Accessibility does not reliably expose terminal buffer text.",
	"com.mitchellh.ghostty":
		"Terminal emulator: prefer the bash tool over GUI typing; Accessibility does not reliably expose terminal buffer text.",
};

export function resolveAppNotesPath(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, "computer", COMPUTER_APP_NOTES_FILENAME);
}

export function normalizeAppNoteKey(appId: string): string {
	return appId.trim().toLowerCase();
}

export function sanitizeAppNote(note: string): string {
	const cleaned = replaceTabs(sanitizeDisplayLine(note)).replace(/\s+/g, " ").trim();
	if (cleaned.length <= MAX_APP_NOTE_CHARS) return cleaned;
	return `${cleaned.slice(0, MAX_APP_NOTE_CHARS - 1)}…`;
}

export async function loadUserAppNotes(agentDir: string = getAgentDir()): Promise<Record<string, string | null>> {
	const filePath = resolveAppNotesPath(agentDir);
	try {
		const raw = await Bun.file(filePath).text();
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string | null> = {};
		let count = 0;
		for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
			if (count >= MAX_APP_NOTES) break;
			const key = normalizeAppNoteKey(rawKey);
			if (!key) continue;
			if (rawVal === null || rawVal === "") {
				out[key] = null;
				count += 1;
			} else if (typeof rawVal === "string") {
				const clean = sanitizeAppNote(rawVal);
				out[key] = clean.length > 0 ? clean : null;
				count += 1;
			}
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * Look up the effective operational note for a non-excluded app.
 * User entries in `<agentDir>/computer/app-notes.json` override built-ins;
 * setting a user entry to `""` or `null` suppresses a built-in note.
 */
export async function getAppNote(
	bundleId: string | undefined,
	appId?: string,
	agentDir: string = getAgentDir(),
): Promise<{ key: string; note: string } | undefined> {
	const candidates = [bundleId, appId]
		.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
		.map(normalizeAppNoteKey);
	if (candidates.length === 0) return undefined;

	const userNotes = await loadUserAppNotes(agentDir);
	for (const key of candidates) {
		if (Object.hasOwn(userNotes, key)) {
			const val = userNotes[key];
			return val ? { key, note: val } : undefined;
		}
	}
	for (const key of candidates) {
		const builtin = BUILTIN_APP_NOTES[key];
		if (builtin) return { key, note: builtin };
	}
	return undefined;
}

export async function setUserAppNote(
	appId: string,
	note: string,
	agentDir: string = getAgentDir(),
): Promise<{ path: string; key: string; note: string }> {
	const key = normalizeAppNoteKey(appId);
	if (!key) throw new Error("App bundle ID cannot be empty.");
	const clean = sanitizeAppNote(note);
	if (!clean) throw new Error("App note cannot be empty. Use delete to remove a note.");

	const existing = await loadUserAppNotes(agentDir);
	if (!Object.hasOwn(existing, key) && Object.keys(existing).length >= MAX_APP_NOTES) {
		throw new Error(`Maximum of ${MAX_APP_NOTES} custom app notes reached.`);
	}
	existing[key] = clean;
	const filePath = resolveAppNotesPath(agentDir);
	await Bun.write(filePath, `${JSON.stringify(existing, null, 2)}\n`);
	return { path: filePath, key, note: clean };
}

export async function deleteUserAppNote(appId: string, agentDir: string = getAgentDir()): Promise<boolean> {
	const key = normalizeAppNoteKey(appId);
	if (!key) return false;
	const existing = await loadUserAppNotes(agentDir);
	if (!Object.hasOwn(existing, key)) return false;
	delete existing[key];
	const filePath = resolveAppNotesPath(agentDir);
	if (Object.keys(existing).length === 0) {
		await fs.rm(filePath, { force: true });
	} else {
		await Bun.write(filePath, `${JSON.stringify(existing, null, 2)}\n`);
	}
	return true;
}

export async function listEffectiveAppNotes(
	agentDir: string = getAgentDir(),
): Promise<Array<{ key: string; note: string; source: "user" | "builtin" }>> {
	const userNotes = await loadUserAppNotes(agentDir);
	const merged = new Map<string, { note: string; source: "user" | "builtin" }>();
	for (const [key, note] of Object.entries(BUILTIN_APP_NOTES)) {
		merged.set(key, { note, source: "builtin" });
	}
	for (const [key, note] of Object.entries(userNotes)) {
		if (note === null) merged.delete(key);
		else merged.set(key, { note, source: "user" });
	}
	return [...merged.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, value]) => ({ key, note: value.note, source: value.source }));
}
