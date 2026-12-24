/**
 * Where `skc serve` daemons listen, and which of them are still running.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent } from "@sayknow-cli/utils";
import { probeOwnerLiveness } from "../skc-runtime/tmux-owner-isolation";
import { SESSION_DAEMON_SOCKET_ENV } from "./protocol";

export function defaultSessionDaemonSocketPath(agentDir: string): string {
	return path.join(agentDir, "run", "session-daemon.sock");
}

export function resolveSessionDaemonSocketPath(explicit?: string): string {
	if (explicit && explicit.trim().length > 0) return path.resolve(explicit.trim());
	const fromEnv = process.env[SESSION_DAEMON_SOCKET_ENV];
	if (fromEnv && fromEnv.trim().length > 0) return path.resolve(fromEnv.trim());
	return defaultSessionDaemonSocketPath(getAgentDir());
}

/**
 * What a daemon writes about itself in the agent folder whose sessions it serves. A socket path cannot
 * stand in for this: `--socket` can put it anywhere, and a second daemon on the same path takes it over.
 */
export interface SessionDaemonRecord {
	readonly file: string;
	readonly pid: number;
	/** Start time of that process, so another process that reused the pid is not taken for the daemon. */
	readonly incarnation?: string;
	readonly socketPath: string;
}

/** Returns the path of the new record. The rename keeps readers from ever seeing half of one. */
export async function writeSessionDaemonRecord(content: string): Promise<string> {
	const runDir = path.join(getAgentDir(), "run");
	await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
	const file = path.join(runDir, `session-daemon-${crypto.randomUUID()}.json`);
	await Bun.write(`${file}.tmp`, content);
	await fs.rename(`${file}.tmp`, file);
	return file;
}

export async function readSessionDaemonRecords(agentDir: string): Promise<SessionDaemonRecord[]> {
	const runDir = path.join(agentDir, "run");
	let names: string[] = [];
	try {
		names = await fs.readdir(runDir);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const records: SessionDaemonRecord[] = [];
	for (const name of names) {
		if (!name.startsWith("session-daemon-") || !name.endsWith(".json")) continue;
		const file = path.join(runDir, name);
		try {
			records.push({ ...((await Bun.file(file).json()) as Omit<SessionDaemonRecord, "file">), file });
		} catch (error) {
			// The daemon may have closed since the listing.
			if (!isEnoent(error)) throw new Error(`Cannot read ${file}`, { cause: error });
		}
	}
	return records;
}

/** Only proof counts: the process is gone, or its pid now belongs to another process. */
export function isSessionDaemonGone({ pid, incarnation }: SessionDaemonRecord): boolean {
	// Without a recorded start time, a pid in use proves nothing.
	const deps = incarnation === undefined ? { readIncarnation: () => undefined } : undefined;
	return probeOwnerLiveness(pid, incarnation ?? "", deps) === "dead";
}
