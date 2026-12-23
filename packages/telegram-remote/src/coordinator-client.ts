/**
 * MCP stdio client for the Coordinator MCP. Spawns `skc mcp-serve coordinator`
 * and speaks newline-delimited JSON-RPC. This is the only place the gateway
 * touches the session backend, and it introduces no second control protocol —
 * it reuses the existing Coordinator MCP contract (docs/telegram-remote.md).
 *
 * The coordinator only takes Code Mode scripts, so a tool call is a fixed script
 * sent to its `execute` tool.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type {
	CoordinationStatus,
	CoordinatorClient,
	CoordinatorRoutingEvent,
	RawRecord,
	ReportStatusResult,
	StartSessionResult,
	WatchEventsInput,
	WatchEventsResult,
} from "./types";

const COORDINATOR_MCP_PROTOCOL_VERSION = "2024-11-05";
/** A cold start of the CLI on a busy machine takes more than ten seconds. */
const START_TIMEOUT_MS = 60_000;
/** Time the coordinator gives one call, on top of the wait the call itself asks for. */
const CALL_LIMIT_MS = 60_000;
/** Creating a session waits for a whole new CLI process to come up. */
const START_SESSION_LIMIT_MS = 120_000;
/** The coordinator reports its own limit, so one that is still silent this much later is stuck. */
const REPLY_GRACE_MS = 10_000;
const RESTART_DELAY_MS = 1_000;
const MAX_RESTART_DELAY_MS = 30_000;

/**
 * What each tool's script returns; `payload` is the tool's answer. `execute` cuts its output at
 * 100,000 characters and a status holds every past prompt and answer, so only the fields the
 * gateway reads come back. Of a session's turns it needs the newest one per status.
 */
const RESULT_SCRIPTS = {
	skc_coordinator_read_coordination_status: `
const listed = new Set(payload.sessions.map(session => session.session_id));
const turns = new Map();
for (const turn of payload.turns) {
	const key = JSON.stringify([turn.session_id, turn.status]);
	if (listed.has(turn.session_id) && (turns.get(key)?.updated_at ?? "") <= (turn.updated_at ?? "")) turns.set(key, turn);
}
result.sessions = pick(payload.sessions, "session_id", "live", "repo", "branch", "created_at", "updated_at");
result.session_states = pick(
	payload.session_states.filter(state => listed.has(state.session_id)),
	"session_id", "state", "live", "blocked", "reason", "branch", "updated_at",
);
result.turns = pick([...turns.values()], "session_id", "turn_id", "status", "updated_at");`,
	skc_coordinator_start_session: `
result.session_id = payload.session?.session_id;`,
	skc_coordinator_report_status: "",
	skc_coordinator_watch_events: `
result.events = pick(payload.events, "seq", "kind", "session_id");
result.latest_seq = payload.latest_seq;
result.timed_out = payload.timed_out;`,
};

type CoordinatorTool = keyof typeof RESULT_SCRIPTS;

/** Chat text gets into the script only as part of a JSON literal, so it can never run as code. */
function toolScript(tool: CoordinatorTool, args: Record<string, unknown>): string {
	return `const { details: payload } = await skc.call(${JSON.stringify(tool)}, ${JSON.stringify(args)});
if (payload.ok === false) return JSON.stringify({ ok: false, reason: payload.reason ?? payload.error?.code });
const pick = (records, ...keys) => records.map(record => Object.fromEntries(keys.map(key => [key, record[key]])));
const result = { ok: true };${RESULT_SCRIPTS[tool]}
return JSON.stringify(result);`;
}

/** Spawn configuration for the coordinator subprocess. */
export interface McpStdioOptions {
	command: string;
	args: string[];
	env: Record<string, string>;
	cwd?: string;
}

interface JsonRpcResponse {
	id?: number | string | null;
	result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
	error?: { code: number; message: string };
}

interface PendingRequest {
	resolve: (response: JsonRpcResponse) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

function asArray(value: unknown): RawRecord[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is RawRecord => typeof item === "object" && item !== null);
}

function asRecord(value: unknown): RawRecord | null {
	return typeof value === "object" && value !== null ? (value as RawRecord) : null;
}

function reasonOf(payload: RawRecord): string | undefined {
	return typeof payload.reason === "string" ? payload.reason : undefined;
}

function asPositiveFiniteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** The JSON object a script returned. */
function parseResult(text: string): RawRecord {
	try {
		const payload = asRecord(JSON.parse(text));
		if (payload) return payload;
	} catch {
		// Reported below like any other answer that is not a JSON object.
	}
	return { ok: false, reason: "coordinator_malformed_result" };
}

function parseRoutingEvent(value: unknown): CoordinatorRoutingEvent | null {
	const event = asRecord(value);
	if (!event) return null;
	const seq = asPositiveFiniteNumber(event.seq);
	const kind = typeof event.kind === "string" && event.kind.length > 0 ? event.kind : null;
	if (seq === null || kind === null) return null;
	const sessionId = typeof event.session_id === "string" && event.session_id.length > 0 ? event.session_id : null;
	return { seq, kind, sessionId };
}

/** One coordinator process and the requests sent to it. Once ended it stays ended. */
class CoordinatorProcess {
	readonly #child: ChildProcessByStdio<Writable, Readable, null>;
	readonly #onEnd: () => void;
	readonly #pending = new Map<number, PendingRequest>();
	#nextId = 1;
	#buffer = "";
	#ended = false;

	constructor(options: McpStdioOptions, onEnd: () => void) {
		this.#onEnd = onEnd;
		this.#child = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			stdio: ["pipe", "pipe", "inherit"],
		});
		this.#child.stdout.setEncoding("utf8");
		this.#child.stdout.on("data", (chunk: string) => this.#onData(chunk));
		this.#child.on("exit", () => this.end());
		this.#child.on("error", () => this.end());
		this.#child.stdin.on("error", () => this.end());
	}

	/** Rejects with `coordinator_unreachable` only when the request was never sent. */
	request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<JsonRpcResponse> {
		if (this.#ended) return Promise.reject(new Error("coordinator_unreachable"));
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<JsonRpcResponse>();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error("coordinator_timeout"));
			this.end("SIGKILL");
		}, timeoutMs);
		this.#pending.set(id, { resolve, reject, timer });
		this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		return promise;
	}

	/** Stops the process and rejects every request that still waits for an answer. */
	end(signal?: NodeJS.Signals): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#child.kill(signal);
		for (const { reject, timer } of this.#pending.values()) {
			clearTimeout(timer);
			reject(new Error("coordinator_process_exited"));
		}
		this.#pending.clear();
		this.#onEnd();
	}

	#onData(chunk: string): void {
		this.#buffer += chunk;
		let newline = this.#buffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.#buffer.slice(0, newline).trim();
			this.#buffer = this.#buffer.slice(newline + 1);
			if (line.length > 0) this.#handleLine(line);
			newline = this.#buffer.indexOf("\n");
		}
	}

	#handleLine(line: string): void {
		let response: JsonRpcResponse;
		try {
			response = JSON.parse(line) as JsonRpcResponse;
		} catch {
			return;
		}
		if (typeof response.id !== "number") return;
		const entry = this.#pending.get(response.id);
		if (!entry) return;
		this.#pending.delete(response.id);
		clearTimeout(entry.timer);
		entry.resolve(response);
	}
}

export class McpStdioCoordinatorClient implements CoordinatorClient {
	readonly #options: McpStdioOptions;
	#coordinator: CoordinatorProcess | null = null;
	#ready: Promise<CoordinatorProcess> | null = null;
	#closed = false;
	/** Processes in a row that ended without answering a call. */
	#failures = 0;
	#restartAt = 0;

	constructor(options: McpStdioOptions) {
		this.#options = options;
	}

	async getCoordinationStatus(): Promise<CoordinationStatus> {
		const payload = await this.#callTool("skc_coordinator_read_coordination_status", {});
		return {
			ok: payload.ok === true,
			reason: reasonOf(payload),
			sessions: asArray(payload.sessions),
			sessionStates: asArray(payload.session_states),
			turns: asArray(payload.turns),
		};
	}

	async startSession(input: { cwd: string; prompt?: string }): Promise<StartSessionResult> {
		const payload = await this.#callTool(
			"skc_coordinator_start_session",
			{
				cwd: input.cwd,
				...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
				allow_mutation: true,
				idempotency_key: crypto.randomUUID(),
			},
			START_SESSION_LIMIT_MS,
		);
		if (payload.ok !== true) return { ok: false, reason: reasonOf(payload) };
		return { ok: true, sessionId: typeof payload.session_id === "string" ? payload.session_id : undefined };
	}

	async reportStatus(input: {
		sessionId: string;
		turnId?: string;
		status: "cancelled";
		summary?: string;
	}): Promise<ReportStatusResult> {
		const payload = await this.#callTool("skc_coordinator_report_status", {
			session_id: input.sessionId,
			...(input.turnId ? { turn_id: input.turnId } : {}),
			status: input.status,
			...(input.summary ? { summary: input.summary } : {}),
			allow_mutation: true,
			idempotency_key: crypto.randomUUID(),
		});
		return payload.ok === true ? { ok: true } : { ok: false, reason: reasonOf(payload) };
	}

	async watchEvents(input: WatchEventsInput): Promise<WatchEventsResult> {
		const timeoutMs = Math.min(input.timeoutMs ?? 25000, 30000);
		const payload = await this.#callTool(
			"skc_coordinator_watch_events",
			{
				after_seq: input.afterSeq,
				...(input.sessionId !== undefined ? { session_id: input.sessionId } : {}),
				...(input.eventTypes !== undefined ? { event_types: input.eventTypes } : {}),
				timeout_ms: timeoutMs,
				limit: Math.min(input.limit ?? 100, 100),
			},
			timeoutMs + CALL_LIMIT_MS,
		);
		if (payload.ok !== true) {
			return { ok: false, reason: reasonOf(payload), events: [], latestSeq: input.afterSeq, timedOut: false };
		}
		return {
			ok: true,
			events: asArray(payload.events).flatMap(event => parseRoutingEvent(event) ?? []),
			latestSeq:
				typeof payload.latest_seq === "number" && Number.isFinite(payload.latest_seq)
					? payload.latest_seq
					: input.afterSeq,
			timedOut: payload.timed_out === true,
		};
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#coordinator?.end();
	}

	/** The running coordinator, or a new one. Never waits for the delay between restarts. */
	#connect(): Promise<CoordinatorProcess> {
		if (this.#ready) return this.#ready;
		if (this.#closed || performance.now() < this.#restartAt) {
			return Promise.reject(new Error("coordinator_unreachable"));
		}
		const coordinator = new CoordinatorProcess(this.#options, () => {
			this.#ready = null;
			// One crash restarts at once. Only a coordinator that keeps dying has to wait.
			if (this.#failures > 0) {
				const delayMs = Math.min(MAX_RESTART_DELAY_MS, RESTART_DELAY_MS * 2 ** (this.#failures - 1));
				this.#restartAt = performance.now() + delayMs;
			}
			this.#failures++;
		});
		this.#coordinator = coordinator;
		this.#ready = coordinator
			.request(
				"initialize",
				{
					protocolVersion: COORDINATOR_MCP_PROTOCOL_VERSION,
					capabilities: {},
					clientInfo: { name: "skc-telegram-remote", version: "0.0.1" },
				},
				START_TIMEOUT_MS,
			)
			.then(
				() => coordinator,
				() => {
					throw new Error("coordinator_unreachable");
				},
			);
		return this.#ready;
	}

	/**
	 * Runs one tool. A refusal and a failed call both come back as `ok: false` with a reason.
	 * `coordinator_process_exited` and `coordinator_timeout` mean the tool may have run, so nothing
	 * here sends a call again.
	 */
	async #callTool(tool: CoordinatorTool, args: Record<string, unknown>, limitMs = CALL_LIMIT_MS): Promise<RawRecord> {
		try {
			const coordinator = await this.#connect();
			const response = await coordinator.request(
				"tools/call",
				{ name: "execute", arguments: { code: toolScript(tool, args), timeoutMs: limitMs } },
				limitMs + REPLY_GRACE_MS,
			);
			this.#failures = 0;
			if (response.error) return { ok: false, reason: response.error.message };
			const text = response.result?.content?.[0]?.text ?? "";
			if (response.result?.isError) {
				return {
					ok: false,
					reason: text.includes("timed out") ? "coordinator_timeout" : "coordinator_call_failed",
				};
			}
			return parseResult(text);
		} catch (error) {
			return { ok: false, reason: error instanceof Error ? error.message : String(error) };
		}
	}
}
