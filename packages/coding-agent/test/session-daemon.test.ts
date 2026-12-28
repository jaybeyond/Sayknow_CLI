import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RETIRED_CHAT_PROVIDER_MESSAGE } from "@sayknow-cli/ai";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import {
	connectSessionDaemon,
	isSessionDaemonGone,
	type SessionDaemonHandle,
	startSessionDaemon,
} from "../src/session-daemon";

const cleanupHandles: SessionDaemonHandle[] = [];
const cleanupDirs: string[] = [];

afterEach(async () => {
	for (const handle of cleanupHandles.splice(0)) {
		await handle.close().catch(() => {});
	}
	for (const dir of cleanupDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

describe("Shared multi-session daemon (skc serve)", () => {
	test("counts a recorded daemon as gone only when its process is, or its pid was reused", async () => {
		const ended = Bun.spawn([process.execPath, "--version"], { stdio: ["ignore", "ignore", "ignore"] });
		await ended.exited;
		const gone = (pid: number, incarnation?: string) =>
			isSessionDaemonGone({ file: "", socketPath: "", pid, incarnation });
		const incarnation = processIncarnation(process.pid);
		expect(incarnation).toBeDefined();

		expect(gone(process.pid, incarnation)).toBe(false);
		expect(gone(process.pid, `${incarnation}0`)).toBe(true);
		// The daemon could not read its own start time, so a pid in use proves nothing.
		expect(gone(process.pid)).toBe(false);
		expect(gone(ended.pid)).toBe(true);
	});

	test("refuses a retired model instead of opening the session on the default", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-sdaemon-"));
		cleanupDirs.push(dir);
		const socketPath = path.join(dir, "daemon.sock");
		const handle = await startSessionDaemon({ socketPath, defaultCwd: dir });
		cleanupHandles.push(handle);
		const client = await connectSessionDaemon(socketPath);
		try {
			const base = { cwd: dir, noSession: true, noTools: true, noSkills: true, noLsp: true };
			const refused = { ev: "error", code: "model_not_found", message: RETIRED_CHAT_PROVIDER_MESSAGE };
			const model = "google/gemini-2.5-pro";
			expect(await client.request({ op: "create_session", ...base, model })).toMatchObject(refused);
			expect(handle.sessionCount()).toBe(0);
			const live = await client.request({ op: "create_session", ...base });
			if (live.ev !== "session_created") throw new Error(`Expected a session, got ${live.ev}`);
			expect(await client.request({ op: "set_model", sessionId: live.sessionId, model })).toMatchObject(refused);
		} finally {
			client.close();
		}
	}, 30_000);

	test("multiplexes multiple concurrent sessions in one process over Unix socket with low marginal RAM", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-sdaemon-"));
		cleanupDirs.push(dir);
		const socketPath = path.join(dir, "daemon.sock");

		const handle = await startSessionDaemon({ socketPath, defaultCwd: dir });
		cleanupHandles.push(handle);

		const client = await connectSessionDaemon(socketPath);
		try {
			const pong = await client.request({ op: "ping" });
			expect(pong.ev).toBe("pong");

			const s1 = await client.request({
				op: "create_session",
				cwd: dir,
				noSession: true,
				noTools: true,
				noSkills: true,
				noLsp: true,
			});
			expect(s1.ev).toBe("session_created");
			const sid1 = s1.ev === "session_created" ? s1.sessionId : "";
			expect(sid1.length).toBeGreaterThan(0);

			const statsAfter1 = await client.request({ op: "stats" });
			expect(statsAfter1.ev).toBe("stats");
			const rss1 = statsAfter1.ev === "stats" ? statsAfter1.rssMb : 0;

			// Create 4 more concurrent sessions inside the same daemon process.
			const extraIds: string[] = [];
			for (let i = 0; i < 4; i++) {
				const created = await client.request({
					op: "create_session",
					cwd: dir,
					noSession: true,
					noTools: true,
					noSkills: true,
					noLsp: true,
				});
				expect(created.ev).toBe("session_created");
				if (created.ev === "session_created") extraIds.push(created.sessionId);
			}

			const listed = await client.request({ op: "list_sessions" });
			expect(listed.ev).toBe("sessions");
			if (listed.ev === "sessions") {
				expect(listed.sessions.length).toBe(5);
			}

			const statsAfter5 = await client.request({ op: "stats" });
			expect(statsAfter5.ev).toBe("stats");
			const rss5 = statsAfter5.ev === "stats" ? statsAfter5.rssMb : 0;
			const marginalPerSessionMb = Math.max(0, (rss5 - rss1) / 4);
			// Marginal RAM per additional session must be vastly lower than spawning a 400MB process.
			expect(marginalPerSessionMb).toBeLessThan(30);

			// Close all sessions cleanly
			for (const id of [sid1, ...extraIds]) {
				const closed = await client.request({ op: "close_session", sessionId: id });
				expect(closed.ev).toBe("session_closed");
			}
			expect(handle.sessionCount()).toBe(0);

			// Unknown session fails with typed error
			const missing = await client.request({ op: "close_session", sessionId: "does-not-exist" });
			expect(missing).toMatchObject({ ev: "error", code: "session_not_found" });
		} finally {
			client.close();
		}
	}, 30_000);
});
