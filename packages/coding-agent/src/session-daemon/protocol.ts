/**
 * Framed NDJSON protocol for the shared multi-session SKC daemon (`skc serve`).
 *
 * Designed to be spoken identically by both TypeScript clients and the thin
 * native Rust CLI frontend (`crates/skc-cli`) over a local Unix Domain Socket.
 */

export type DaemonRequest =
	| { id?: string | number; op: "ping" }
	| { id?: string | number; op: "stats" }
	| { id?: string | number; op: "list_sessions" }
	| {
			id?: string | number;
			op: "create_session";
			cwd?: string;
			model?: string;
			thinking?: string;
			noSession?: boolean;
			noTools?: boolean;
			noSkills?: boolean;
			noLsp?: boolean;
			systemPrompt?: string;
	  }
	| {
			id?: string | number;
			op: "prompt";
			sessionId: string;
			text: string;
	  }
	| { id?: string | number; op: "abort"; sessionId: string }
	| { id?: string | number; op: "set_model"; sessionId: string; model: string }
	| { id?: string | number; op: "compact"; sessionId: string }
	| { id?: string | number; op: "close_session"; sessionId: string }
	| { id?: string | number; op: "shutdown" };

export interface DaemonSessionSummary {
	readonly sessionId: string;
	readonly cwd: string;
	readonly model: string | null;
	readonly thinkingLevel: string | null;
	readonly busy: boolean;
	readonly createdAt: number;
	readonly lastActiveAt: number;
}

export type DaemonEvent =
	| { id?: string | number; ev: "pong"; pid: number; version: string; uptimeMs: number }
	| {
			id?: string | number;
			ev: "stats";
			pid: number;
			version: string;
			uptimeMs: number;
			sessionCount: number;
			clientCount: number;
			rssBytes: number;
			heapUsedBytes: number;
			rssMb: number;
			heapUsedMb: number;
			/**
			 * Every saved session the daemon holds open: each session's own id and, once a handoff has moved
			 * it to a new session file, that file's id too. Missing from daemons that predate the field.
			 */
			openSessionIds?: readonly string[];
	  }
	| { id?: string | number; ev: "sessions"; sessions: readonly DaemonSessionSummary[] }
	| {
			id?: string | number;
			ev: "session_created";
			sessionId: string;
			cwd: string;
			model: string | null;
			thinkingLevel: string | null;
			rssMb: number;
	  }
	| { id?: string | number; ev: "delta"; sessionId: string; text: string }
	| { id?: string | number; ev: "thinking_delta"; sessionId: string; text: string }
	| { id?: string | number; ev: "tool_start"; sessionId: string; toolCallId: string; toolName: string }
	| {
			id?: string | number;
			ev: "tool_end";
			sessionId: string;
			toolCallId: string;
			toolName: string;
			isError: boolean;
	  }
	| {
			id?: string | number;
			ev: "turn_done";
			sessionId: string;
			ok: boolean;
			stopReason?: string;
			error?: string;
	  }
	| { id?: string | number; ev: "aborted"; sessionId: string }
	| { id?: string | number; ev: "model_changed"; sessionId: string; model: string | null }
	| { id?: string | number; ev: "compacted"; sessionId: string; ok: boolean; error?: string }
	| { id?: string | number; ev: "session_closed"; sessionId: string }
	| { id?: string | number; ev: "shutting_down" }
	| { id?: string | number; ev: "error"; code: string; message: string };

export const SESSION_DAEMON_SOCKET_ENV = "SKC_SESSION_DAEMON_SOCKET";
