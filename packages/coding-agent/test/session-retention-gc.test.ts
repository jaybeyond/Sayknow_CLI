import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@sayknow-cli/natives";
import { getAgentDir, getSessionsDir, resetAgentDirFromEnvironment, setAgentDir } from "@sayknow-cli/utils";
import { resetSettingsForTest } from "../src/config/settings";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { SessionManager } from "../src/session/session-manager";
import { sessionRetentionGcAdapter } from "../src/session/session-retention-gc";
import { getSessionStarIndexPath, setSessionIdStarred } from "../src/session/session-stars";
import {
	connectSessionDaemon,
	pingSessionDaemon,
	type SessionDaemonHandle,
	startSessionDaemon,
} from "../src/session-daemon";
import { type GcReport, gcPidProbe, runSkcGcCommand } from "../src/skc-runtime/gc-runtime";

let originalAgentDir: string;
let originalEnv: NodeJS.ProcessEnv;
let root: string;
let agentDir: string;
let project: string;
let daemon: SessionDaemonHandle | undefined;

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	originalEnv = { ...process.env };
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skc-session-gc-")));
	agentDir = path.join(root, "agent");
	project = path.join(root, "project");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(project, { recursive: true });
	setAgentDir(agentDir);
});

afterEach(async () => {
	await daemon?.close();
	daemon = undefined;
	resetSettingsForTest();
	vi.restoreAllMocks();
	Object.assign(process.env, originalEnv);
	setAgentDir(originalAgentDir);
	await fs.rm(root, { recursive: true, force: true });
});

/** A saved session with one artifact, last touched `daysAgo`. */
async function savedSession(
	daysAgo: number,
	artifactDaysAgo = daysAgo,
	manager = SessionManager.create(project),
): Promise<{ id: string; file: string }> {
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	if (!file) throw new Error("session was not saved");
	await manager.close();
	const artifact = path.join(file.slice(0, -".jsonl".length), "0.bash.log");
	await fs.mkdir(path.dirname(artifact), { recursive: true });
	await fs.writeFile(artifact, "output");
	const at = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	await fs.utimes(artifact, at(artifactDaysAgo), at(artifactDaysAgo));
	await fs.utimes(file, at(daysAgo), at(daysAgo));
	return { id: manager.getSessionId(), file };
}

const exists = (file: string) =>
	fs.stat(file).then(
		() => true,
		() => false,
	);

async function gc(...args: string[]): Promise<{ status: number; report: GcReport }> {
	const result = await runSkcGcCommand([...args, "--json"], project, { SKC_CODING_AGENT_DIR: agentDir }, []);
	return { status: result.status, report: JSON.parse(result.stdout) as GcReport };
}

/** Make `project` the home folder, with SKC's default agent folder inside its `.skc`. */
function useProjectAsHome(): void {
	vi.spyOn(os, "homedir").mockReturnValue(project);
	// Any of these could point `--prune` at the developer's real sessions.
	for (const name of ["SKC_CODING_AGENT_DIR", "SKC_CONFIG_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"])
		delete process.env[name];
	resetAgentDirFromEnvironment();
	agentDir = getAgentDir();
	expect(getSessionsDir()).toBe(path.join(project, ".skc", "agent", "sessions"));
}

async function expectPruned(session: { id: string; file: string }): Promise<void> {
	const { status, report } = await gc("--sessions-older-than", "90", "--prune");
	expect(report.stores.sessions).toMatchObject([{ id: session.id, action: "removed" }]);
	expect(status).toBe(0);
	expect(await exists(session.file)).toBe(false);
	expect(await exists(session.file.slice(0, -".jsonl".length))).toBe(false);
}

/** Start a daemon on a socket of its own, open one session in it, and return what that session saves through. */
async function openDaemonSession(): Promise<SessionManager> {
	const create = vi.spyOn(SessionManager, "create");
	daemon = await startSessionDaemon({ socketPath: path.join(root, "daemon.sock"), defaultCwd: project });
	const client = await connectSessionDaemon(daemon.socketPath);
	const created = await client.request({ op: "create_session", noTools: true, noSkills: true, noLsp: true });
	client.close();
	const manager = create.mock.results[0]?.value as SessionManager;
	expect(created).toMatchObject({ ev: "session_created", sessionId: manager.getSessionId() });
	return manager;
}

describe("skc gc --sessions-older-than", () => {
	it("deletes only old, unstarred, closed sessions, and only with --prune", async () => {
		const old = await savedSession(100);
		const recent = await savedSession(3);
		const recentArtifact = await savedSession(100, 3);
		const starred = await savedSession(100);
		const live = await savedSession(100);
		await setSessionIdStarred(starred.id, true, agentDir);
		const index = await new SessionIndex(agentDir).open();
		await index.append({
			type: "host_registered",
			sessionId: live.id,
			locator: { repo: project, stateRoot: path.join(project, "state") },
			endpointGeneration: 1,
			pid: process.pid,
			endpointMtimeMs: Date.now(),
		});

		const dryRun = await gc("--sessions-older-than", "90");
		expect(dryRun.status).toBe(0);
		expect(Object.fromEntries(dryRun.report.stores.sessions.map(record => [record.id, record.status]))).toEqual({
			[old.id]: "expired",
			[starred.id]: "starred",
			[live.id]: "live",
		});
		expect(await exists(old.file)).toBe(true);

		const pruned = await gc("--sessions-older-than=90", "--prune");
		expect(pruned.status).toBe(0);
		expect(pruned.report.counts.removed).toBe(1);
		expect(await exists(old.file)).toBe(false);
		expect(await exists(old.file.slice(0, -".jsonl".length))).toBe(false);
		for (const kept of [recent, recentArtifact, starred, live]) expect(await exists(kept.file)).toBe(true);
	});

	it("never looks at saved sessions without the flag", async () => {
		const old = await savedSession(1000);
		const { report } = await gc("--prune");
		expect(report.stores.sessions).toEqual([]);
		expect(await exists(old.file)).toBe(true);
	});

	it("deletes nothing when stars cannot be read", async () => {
		const old = await savedSession(100);
		await fs.writeFile(getSessionStarIndexPath(agentDir), "{ broken");
		const { status, report } = await gc("--sessions-older-than", "90", "--prune");
		expect(status).toBe(1);
		expect(report.counts.removed).toBe(0);
		expect(await exists(old.file)).toBe(true);
	});

	it("keeps a session a running skc serve daemon holds open, until the daemon closes", async () => {
		const held = await savedSession(100, 100, await openDaemonSession());

		const { status, report } = await gc("--sessions-older-than", "90", "--prune");
		expect(report.stores.sessions).toMatchObject([{ id: held.id, status: "live", action: "none" }]);
		expect(status).toBe(0);
		expect(await exists(held.file)).toBe(true);

		await daemon?.close();
		await expectPruned(held);
	}, 30_000);

	it("keeps both session files of a daemon session that a handoff moved, until the daemon closes it", async () => {
		const manager = await openDaemonSession();
		const original = await savedSession(100, 100, manager);
		// What a handoff does: the session goes on in a new file with a new id, but clients keep using the first id.
		await manager.newSession();
		const current = await savedSession(100, 100, manager);
		expect(current.id).not.toBe(original.id);

		const open = await gc("--sessions-older-than", "90", "--prune");
		expect(Object.fromEntries(open.report.stores.sessions.map(record => [record.id, record.status]))).toEqual({
			[original.id]: "live",
			[current.id]: "live",
		});
		for (const kept of [original, current]) expect(await exists(kept.file)).toBe(true);

		const client = await connectSessionDaemon(daemon?.socketPath);
		await client.request({ op: "close_session", sessionId: original.id });
		client.close();
		const closed = await gc("--sessions-older-than", "90", "--prune");
		expect(closed.report.counts.removed).toBe(2);
		for (const pruned of [original, current]) expect(await exists(pruned.file)).toBe(false);
	}, 30_000);

	it("keeps a session a daemon opened after the sessions were listed", async () => {
		const manager = await openDaemonSession();
		const old = await savedSession(100);
		const adapter = sessionRetentionGcAdapter({ agentDir, olderThanDays: 90 });
		const context = { probe: gcPidProbe, force: true, env: {}, cwd: project };
		const { records } = await adapter.collect(context);
		expect(records).toMatchObject([{ id: old.id, removable: true }]);

		await manager.setSessionFile(old.file);
		expect(await adapter.prune(records[0], context)).toEqual({ removed: false, skipped: "Session is now live" });
		expect(await exists(old.file)).toBe(true);
	}, 30_000);

	it("deletes nothing while a daemon it cannot reach is running, and goes ahead once it is dead", async () => {
		const old = await savedSession(100);
		const socketPath = path.join(root, "daemon.sock");
		const serve = [path.join(import.meta.dir, "../src/cli.ts"), "serve", "--socket", socketPath];
		const child = Bun.spawn([process.execPath, "--no-env-file", ...serve], {
			cwd: project,
			env: { ...process.env, HOME: root },
			stdio: ["ignore", "ignore", "ignore"],
		});
		try {
			while (child.exitCode === null && !(await pingSessionDaemon(socketPath))) await Bun.sleep(20);
			await fs.rm(socketPath);
			const { status, report } = await gc("--sessions-older-than", "90", "--prune");
			expect(status).toBe(1);
			expect(report.errors).toMatchObject([
				{ store: "sessions", message: expect.stringContaining(`skc serve (pid ${child.pid}) is running`) },
			]);
			expect(await exists(old.file)).toBe(true);
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
		await expectPruned(old);

		// The next daemon clears away the record the killed one left behind.
		await openDaemonSession();
		expect(await fs.readdir(path.join(agentDir, "run"))).toHaveLength(1);
	}, 60_000);

	it("deletes nothing while a daemon too old to report its open sessions is running", async () => {
		const old = await savedSession(100);
		const socketPath = path.join(agentDir, "run", "session-daemon.sock");
		await fs.mkdir(path.dirname(socketPath), { recursive: true });
		const olderDaemon = Bun.listen({
			unix: socketPath,
			socket: {
				data(socket, request) {
					const { id } = JSON.parse(request.toString()) as { id: number };
					socket.write(`${JSON.stringify({ id, ev: "stats", pid: 1, version: "0.9.17", sessionCount: 1 })}\n`);
				},
			},
		});
		try {
			const { status, report } = await gc("--sessions-older-than", "90", "--prune");
			expect(status).toBe(1);
			expect(report.errors).toMatchObject([
				{ store: "sessions", message: expect.stringContaining("runs an older SKC version") },
			]);
			expect(await exists(old.file)).toBe(true);
		} finally {
			olderDaemon.stop(true);
		}
	});

	it("deletes sessions started in the home folder", async () => {
		useProjectAsHome();
		await expectPruned(await savedSession(100));
	});

	it("deletes sessions in the agent folder it was given, even inside the session's own .skc", async () => {
		agentDir = path.join(project, ".skc", "agent");
		setAgentDir(agentDir);
		const old = await savedSession(100);
		setAgentDir(path.join(root, "agent"));
		await expectPruned(old);
	});

	it("keeps project-local sessions on their own deletion route in the home folder", async () => {
		useProjectAsHome();
		const managed = await savedSession(100);
		const projectSkcDir = path.join(project, ".skc");
		const local = path.join(projectSkcDir, "_session-1", "agent-session", "local.jsonl");
		await fs.mkdir(path.dirname(local), { recursive: true });
		await fs.copyFile(managed.file, local);
		const openRoot = vi.spyOn(native, "openRecoveryFsRoot");

		// Native project-local removal is Linux-only, so this checks the route, not the outcome.
		await SessionManager.deleteManagedCandidate(local).catch(() => {});
		expect(openRoot).toHaveBeenCalledWith(projectSkcDir);

		openRoot.mockClear();
		await SessionManager.deleteManagedCandidate(managed.file);
		expect(openRoot).not.toHaveBeenCalledWith(projectSkcDir);
		expect(await exists(managed.file)).toBe(false);
	});

	it.each([[], ["6"], ["-90"], ["9x"], ["--prune"]])("rejects a missing or unsafe age (%p)", async (...value) => {
		const result = await runSkcGcCommand(["--sessions-older-than", ...value], project, {}, []);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("sessions_older_than_requires_days");
	});
});
