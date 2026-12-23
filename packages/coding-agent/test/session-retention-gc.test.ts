import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@sayknow-cli/utils";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { SessionManager } from "../src/session/session-manager";
import { getSessionStarIndexPath, setSessionIdStarred } from "../src/session/session-stars";
import { type GcReport, runSkcGcCommand } from "../src/skc-runtime/gc-runtime";

let originalAgentDir: string;
let root: string;
let agentDir: string;
let project: string;

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skc-session-gc-")));
	agentDir = path.join(root, "agent");
	project = path.join(root, "project");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(project, { recursive: true });
	setAgentDir(agentDir);
});

afterEach(async () => {
	setAgentDir(originalAgentDir);
	await fs.rm(root, { recursive: true, force: true });
});

/** A saved session with one artifact, last touched `daysAgo`. */
async function savedSession(daysAgo: number, artifactDaysAgo = daysAgo): Promise<{ id: string; file: string }> {
	const manager = SessionManager.create(project);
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

	it.each([[], ["6"], ["-90"], ["9x"], ["--prune"]])("rejects a missing or unsafe age (%p)", async (...value) => {
		const result = await runSkcGcCommand(["--sessions-older-than", ...value], project, {}, []);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("sessions_older_than_requires_days");
	});
});
