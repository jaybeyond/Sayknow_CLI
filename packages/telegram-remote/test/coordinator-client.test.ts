import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { McpStdioCoordinatorClient } from "../src/coordinator-client";

const FAKE = path.join(import.meta.dir, "fixtures", "fake-coordinator.ts");
const SKC_CLI = path.resolve(import.meta.dir, "../../coding-agent/src/cli.ts");
/** Would run as code, or arrive changed, if it reached the script as anything but a JSON literal. */
const HOSTILE_TEXT = `"double" 'single' \`tick\` \${process.exit(1)} \\ back\\n\nnewline\r\ttab \u2028\u2029 */ // </script> import('x') 한국어 😀`;

interface LogEntry {
	started?: number;
	call?: string;
	args?: Record<string, unknown>;
}

let dir: string;
let client: McpStdioCoordinatorClient | null = null;

function makeClient(env: Record<string, string> = {}): McpStdioCoordinatorClient {
	client = new McpStdioCoordinatorClient({
		command: "bun",
		args: [FAKE],
		env: { FAKE_COORDINATOR_LOG: path.join(dir, "log.jsonl"), ...env },
	});
	return client;
}

/** What the fake coordinator processes did so far. */
async function readLog(): Promise<LogEntry[]> {
	const file = Bun.file(path.join(dir, "log.jsonl"));
	return (await file.exists()) ? (Bun.JSONL.parse(await file.text()) as LogEntry[]) : [];
}

async function startedProcesses(): Promise<number[]> {
	return (await readLog()).flatMap(entry => entry.started ?? []);
}

async function calls(tool: string): Promise<LogEntry[]> {
	return (await readLog()).filter(entry => entry.call === tool);
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-coordinator-client-"));
});

// No `vi.useFakeTimers()` in this file: it can stall the event loop, and these processes need that.
afterEach(async () => {
	vi.restoreAllMocks();
	await client?.close();
	client = null;
	await fs.rm(dir, { recursive: true, force: true });
});

describe("McpStdioCoordinatorClient (real subprocess JSON-RPC)", () => {
	test("reads bounded coordination status although finished turns alone exceed the output limit", async () => {
		const status = await makeClient().getCoordinationStatus();
		expect(status.ok).toBe(true);
		expect(status.sessions).toEqual([{ session_id: "sess-1", branch: "main" }]);
		expect(status.sessionStates).toEqual([
			{ session_id: "sess-1", state: "running", live: true, updated_at: "2026-06-15T00:00:00.000Z" },
		]);
		expect(status.turns).toEqual([
			{ session_id: "sess-1", turn_id: "turn-1", status: "active", updated_at: "2026-06-15T00:00:00.000Z" },
			{ session_id: "sess-1", turn_id: "turn-old-49", status: "completed", updated_at: "2026-06-14T00:00:49.000Z" },
		]);
	});

	test("starts a session with the exact chat text and a fresh idempotency key", async () => {
		const coordinator = makeClient();
		for (const cwd of ["/home/bot/src/project", `/home/bot/${HOSTILE_TEXT}`]) {
			expect(await coordinator.startSession({ cwd, prompt: HOSTILE_TEXT })).toEqual({
				ok: true,
				sessionId: "sess-new",
			});
		}
		const [first, second] = await calls("skc_coordinator_start_session");
		expect(first?.args).toEqual({
			cwd: "/home/bot/src/project",
			prompt: HOSTILE_TEXT,
			allow_mutation: true,
			idempotency_key: expect.any(String),
		});
		expect(second?.args?.cwd).toBe(`/home/bot/${HOSTILE_TEXT}`);
		expect(second?.args?.idempotency_key).not.toBe(first?.args?.idempotency_key);
	});

	test("keeps the coordinator's own reason when it refuses a call", async () => {
		const result = await makeClient().reportStatus({ sessionId: "sess-1", turnId: "turn-1", status: "cancelled" });
		expect(result).toEqual({ ok: false, reason: "coordinator_mutation_class_disabled:reports" });
	});

	test("watches hostile raw events with clamped snake_case args and routing-only output", async () => {
		const result = await makeClient().watchEvents({
			afterSeq: 7,
			sessionId: "sess-1",
			eventTypes: ["turn.completed"],
			timeoutMs: 45000,
			limit: 500,
		});
		expect(result).toEqual({
			ok: true,
			events: [
				{ seq: 8, kind: "turn.completed", sessionId: "sess-1" },
				{ seq: 9, kind: "session.state_changed", sessionId: null },
			],
			latestSeq: 10,
			timedOut: true,
		});
		const serialized = JSON.stringify(result.events);
		expect(serialized).not.toContain("summary");
		expect(serialized).not.toContain("metadata");
		expect(serialized).not.toContain("payload_ref");
		expect(serialized).not.toContain("HOSTILE");
	});

	test("an exit fails every waiting call, is never replayed, and the next call gets a new process", async () => {
		const coordinator = makeClient();
		const [crashed, waiting] = await Promise.all([
			coordinator.startSession({ cwd: "/home/bot/src/project", prompt: "crash" }),
			coordinator.getCoordinationStatus(),
		]);
		expect(crashed).toEqual({ ok: false, reason: "coordinator_process_exited" });
		expect(waiting).toMatchObject({ ok: false, reason: "coordinator_process_exited" });

		expect((await coordinator.getCoordinationStatus()).ok).toBe(true);
		expect(await startedProcesses()).toHaveLength(2);
		expect(await calls("skc_coordinator_start_session")).toHaveLength(1);
	});

	test("a coordinator that stops answering is reported and replaced after a bounded time", async () => {
		const coordinator = makeClient();
		expect((await coordinator.getCoordinationStatus()).ok).toBe(true);
		const limits: Array<{ expire: () => void; ms: number }> = [];
		const setTimer = spyOn(globalThis, "setTimeout").mockImplementation(((expire: () => void, ms: number) => {
			limits.push({ expire, ms });
			return 0;
		}) as unknown as typeof setTimeout);
		const frozen = coordinator.startSession({ cwd: "/home/bot/src/project", prompt: "freeze" });
		while ((await calls("skc_coordinator_start_session")).length === 0);
		setTimer.mockRestore();
		expect(limits).toHaveLength(1);
		expect(limits[0]!.ms).toBeLessThanOrEqual(130_000);
		limits[0]!.expire();
		expect(await frozen).toEqual({ ok: false, reason: "coordinator_timeout" });

		expect((await coordinator.getCoordinationStatus()).ok).toBe(true);
		const [stuck, replacement] = await startedProcesses();
		expect(replacement).toBeNumber();
		expect(() => process.kill(stuck as number, 0)).toThrow();
		expect(await calls("skc_coordinator_start_session")).toHaveLength(1);
	});

	test("a coordinator that keeps dying is restarted at growing, bounded intervals", async () => {
		let now = performance.now();
		spyOn(performance, "now").mockImplementation(() => now);
		const coordinator = makeClient({ FAKE_COORDINATOR_BROKEN: "1" });
		const startsAfter = async (delayMs: number): Promise<number> => {
			now += delayMs;
			expect(await coordinator.getCoordinationStatus()).toMatchObject({
				ok: false,
				reason: "coordinator_unreachable",
			});
			return (await startedProcesses()).length;
		};
		expect(await startsAfter(0)).toBe(1);
		// The first restart is immediate, then the wait doubles.
		expect(await startsAfter(0)).toBe(2);
		expect(await startsAfter(999)).toBe(2);
		expect(await startsAfter(1)).toBe(3);
		expect(await startsAfter(1_999)).toBe(3);
		expect(await startsAfter(1)).toBe(4);
		for (let starts = 5; starts <= 10; starts++) expect(await startsAfter(30_000)).toBe(starts);
	});

	test("returns coordinator_unreachable when the subprocess cannot be spawned", async () => {
		client = new McpStdioCoordinatorClient({ command: "skc-telegram-remote-no-such-binary", args: [], env: {} });
		const status = await client.getCoordinationStatus();
		expect(status.ok).toBe(false);
		expect(status.reason).toBe("coordinator_unreachable");
		expect(await client.watchEvents({ afterSeq: 42 })).toEqual({
			ok: false,
			reason: "coordinator_unreachable",
			events: [],
			latestSeq: 42,
			timedOut: false,
		});
	});

	test("the real coordinator accepts the calls and still refuses a mutation that is not enabled", async () => {
		client = new McpStdioCoordinatorClient({
			command: "bun",
			args: [SKC_CLI, "mcp-serve", "coordinator"],
			env: {
				HOME: dir,
				SKC_CODING_AGENT_DIR: path.join(dir, "agent"),
				SKC_COORDINATOR_MCP_STATE_ROOT: path.join(dir, "state"),
				SKC_COORDINATOR_MCP_WORKDIR_ROOTS: "",
				SKC_COORDINATOR_MCP_MUTATIONS: "",
			},
		});
		expect(await client.getCoordinationStatus()).toMatchObject({
			ok: true,
			sessions: [],
			sessionStates: [],
			turns: [],
		});
		expect(await client.watchEvents({ afterSeq: 0, timeoutMs: 1 })).toMatchObject({
			ok: true,
			events: [],
			latestSeq: 0,
		});
		expect(await client.startSession({ cwd: dir, prompt: "hi" })).toEqual({
			ok: false,
			reason: "coordinator_mutation_class_disabled:sessions",
		});
	}, 90_000);
});
