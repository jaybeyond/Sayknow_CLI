/**
 * Fake Coordinator MCP stdio server for exercising the real McpStdioCoordinatorClient
 * subprocess + JSON-RPC framing. The tools are fake; the protocol in front of them is
 * the coordinator's own Code Mode handler, so a call the real server refuses is refused here.
 *
 * Every start and every tool call is appended to `FAKE_COORDINATOR_LOG`. The prompts `crash`
 * and `freeze` make the process die or stop answering after the call has been logged.
 */
import { appendFileSync } from "node:fs";
import {
	buildCodeModeCatalogEntries,
	type CodeModeJsonRpcRequest,
	createCodeModeMcpHandler,
} from "@sayknow-cli/coding-agent/code-mode-mcp/index";

const LONG_ANSWER = "x".repeat(8_000);

function log(entry: Record<string, unknown>): void {
	const file = process.env.FAKE_COORDINATOR_LOG;
	if (file) appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

function toolPayload(name: string, args: Record<string, unknown>): Record<string, unknown> {
	switch (name) {
		case "skc_coordinator_read_coordination_status":
			return {
				ok: true,
				sessions: [{ session_id: "sess-1", branch: "main" }],
				session_states: [
					{ session_id: "sess-1", state: "running", live: true, updated_at: "2026-06-15T00:00:00.000Z" },
					{ session_id: "sess-closed", state: "completed", updated_at: "2026-06-14T00:00:00.000Z" },
				],
				// Finished turns are never removed and carry their whole answer.
				turns: [
					{ session_id: "sess-1", status: "active", turn_id: "turn-1", updated_at: "2026-06-15T00:00:00.000Z" },
					...Array.from({ length: 50 }, (_, index) => ({
						session_id: index % 2 ? "sess-1" : "sess-closed",
						status: "completed",
						turn_id: `turn-old-${index}`,
						updated_at: `2026-06-14T00:00:${String(index).padStart(2, "0")}.000Z`,
						final_response: { text: LONG_ANSWER },
					})),
				],
			};
		case "skc_coordinator_start_session":
			if (args.allow_mutation !== true) {
				return { ok: false, reason: "coordinator_mutation_call_not_allowed:sessions" };
			}
			if (typeof args.idempotency_key !== "string") {
				return { ok: false, error: { code: "invalid_request", message: "idempotency_key is required." } };
			}
			if (args.prompt === "crash") process.exit(1);
			if (args.prompt === "freeze") while (true) Bun.sleepSync(1_000);
			return { ok: true, session: { session_id: "sess-new" } };
		case "skc_coordinator_report_status":
			return { ok: false, reason: "coordinator_mutation_class_disabled:reports" };
		case "skc_coordinator_watch_events":
			if (
				args.after_seq !== 7 ||
				args.session_id !== "sess-1" ||
				!Array.isArray(args.event_types) ||
				args.event_types[0] !== "turn.completed" ||
				args.timeout_ms !== 30000 ||
				args.limit !== 100
			) {
				return { ok: false, reason: "bad_watch_args", args };
			}
			return {
				ok: true,
				events: [
					{
						seq: 8,
						kind: "turn.completed",
						session_id: "sess-1",
						summary: "HOSTILE SUMMARY MUST NOT ESCAPE",
						metadata: { secret: "HOSTILE METADATA MUST NOT ESCAPE" },
						payload_ref: "HOSTILE_PAYLOAD_REF",
					},
					{ seq: 9, kind: "session.state_changed", session_id: "" },
					{ seq: 10, session_id: "sess-2", summary: "missing kind" },
					{ seq: -1, kind: "turn.failed", session_id: "sess-3" },
				],
				latest_seq: 10,
				timed_out: true,
			};
		default:
			return { ok: false, reason: "unknown_tool", tool: name };
	}
}

const handler = createCodeModeMcpHandler({
	serverName: "fake-coordinator",
	getCatalog: () => ({ tools: buildCodeModeCatalogEntries([]), internalUrlSchemes: [], hasInternalUrls: false }),
	callTool: async (name, args) => {
		log({ call: name, args });
		const payload = toolPayload(name, args);
		return { text: JSON.stringify(payload), details: payload, isError: payload.ok === false };
	},
});

log({ started: process.pid });
if (process.env.FAKE_COORDINATOR_BROKEN) process.exit(1);
for await (const line of console) {
	const request = JSON.parse(line) as CodeModeJsonRpcRequest;
	process.stdout.write(`${JSON.stringify(await handler.handleJsonRpc(request))}\n`);
}
