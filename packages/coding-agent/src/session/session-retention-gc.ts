import * as fs from "node:fs/promises";
import * as path from "node:path";
import { formatBytes, isEnoent } from "@sayknow-cli/utils";
import { SessionIndex } from "../sdk/broker/session-index";
import { readDaemonOpenSessionIds } from "../session-daemon/client";
import type { GcCollectResult, GcRecord, GcStoreAdapter } from "../skc-runtime/gc-runtime";
import { SessionManager } from "./session-manager";
import { readStarredSessionIdsStrict } from "./session-stars";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Newest modification time and total size of a transcript and its artifacts directory. */
async function measure(transcript: string): Promise<{ lastUsedMs: number; bytes: number }> {
	const stat = await fs.stat(transcript);
	let lastUsedMs = stat.mtimeMs;
	let bytes = stat.size;
	const artifacts = transcript.slice(0, -".jsonl".length);
	let entries: string[] = [];
	try {
		entries = await fs.readdir(artifacts, { recursive: true });
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	for (const entry of entries) {
		const child = await fs.lstat(path.join(artifacts, entry));
		if (!child.isFile()) continue;
		lastUsedMs = Math.max(lastUsedMs, child.mtimeMs);
		bytes += child.size;
	}
	return { lastUsedMs, bytes };
}

/**
 * Saved conversations nobody has used for `olderThanDays`. Unlike every other
 * `skc gc` store these are user data, so the store runs only when the operator
 * names an age (`--sessions-older-than`). Starred sessions and sessions a running
 * process still serves are kept, and unreadable star or session state deletes nothing.
 * `skc serve` daemons keep their sessions out of the session index, so they are asked directly.
 * Sessions opened with `SKC_SDK_DISABLE=1` leave no owner record at all, so they look closed
 * here; the help text and docs say so.
 */
export function sessionRetentionGcAdapter(options: { agentDir: string; olderThanDays: number }): GcStoreAdapter {
	const index = new SessionIndex(options.agentDir);
	const keepReason = async (sessionId: string, daemonSessionIds: Set<string>): Promise<string | undefined> => {
		if ((await readStarredSessionIdsStrict(options.agentDir)).has(sessionId)) return "starred";
		if (daemonSessionIds.has(sessionId)) return "live";
		return index.listSessions().sessions.some(session => session.live && session.sessionId === sessionId)
			? "live"
			: undefined;
	};
	const isOld = (lastUsedMs: number): boolean => Date.now() - lastUsedMs > options.olderThanDays * DAY_MS;

	return {
		store: "sessions",
		async collect(): Promise<GcCollectResult> {
			const { status } = await index.diagnose();
			if (status !== "healthy") throw new Error(`Session index is ${status}, so open sessions cannot be ruled out.`);
			await index.open();
			const daemonSessionIds = await readDaemonOpenSessionIds(options.agentDir);
			const result: GcCollectResult = { records: [], errors: [] };
			for (const session of await SessionManager.listAll(undefined, options.agentDir)) {
				try {
					const { lastUsedMs, bytes } = await measure(session.path);
					if (!isOld(lastUsedMs)) continue;
					const kept = await keepReason(session.id, daemonSessionIds);
					const record: GcRecord = {
						store: "sessions",
						id: session.id,
						path: session.path,
						bytes,
						status: kept ?? "expired",
						stale: true,
						removable: !kept,
						action: "none",
						reason: `last used ${new Date(lastUsedMs).toISOString().slice(0, 10)}, ${formatBytes(bytes)}`,
					};
					result.records.push(record);
				} catch (error) {
					result.errors.push({ store: "sessions", scope: session.path, message: String(error) });
				}
			}
			return result;
		},
		async prune(record) {
			if (!record.path) return { removed: false, error: "Missing session path" };
			await index.refresh();
			const kept = await keepReason(record.id, await readDaemonOpenSessionIds(options.agentDir));
			if (kept) return { removed: false, skipped: `Session is now ${kept}` };
			if (!isOld((await measure(record.path)).lastUsedMs))
				return { removed: false, skipped: "Session was used again" };
			await SessionManager.deleteManagedCandidate(record.path, options.agentDir);
			return { removed: true };
		},
	};
}
