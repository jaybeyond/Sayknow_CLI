import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	buildSessionContext,
	loadEntriesFromFile,
	type SessionEntry,
} from "@sayknow-cli/coding-agent/session/session-manager";
import {
	consumePendingMissionModeRequest,
	isVoyageCreateGoalsInvocation,
	readVoyageSkcObjective,
	SKC_SESSION_FILE_ENV,
	SKC_SESSION_ID_ENV,
	writeCurrentSessionMissionModeState,
	writePendingMissionModeRequest,
} from "@sayknow-cli/coding-agent/skc-runtime/mission-mode-request";
import { sessionStateDir, sessionVoyageDir } from "@sayknow-cli/coding-agent/skc-runtime/session-layout";

const TEST_SESSION_ID = "test-session";
const tempRoots: string[] = [];
let priorSessionId: string | undefined;

beforeAll(() => {
	priorSessionId = process.env.SKC_SESSION_ID;
	process.env.SKC_SESSION_ID = TEST_SESSION_ID;
});

afterAll(() => {
	if (priorSessionId !== undefined) process.env.SKC_SESSION_ID = priorSessionId;
	else delete process.env.SKC_SESSION_ID;
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".tmp-goal-mode-"));
	tempRoots.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});
async function runGit(cwd: string, args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stdout}${stderr}`);
	return stdout.trim();
}

async function initRepo(root: string): Promise<void> {
	await runGit(root, ["init"]);
	await runGit(root, ["config", "user.email", "test@example.com"]);
	await runGit(root, ["config", "user.name", "Test User"]);
	await Bun.write(path.join(root, "README.md"), "base\n");
	await runGit(root, ["add", "README.md"]);
	await runGit(root, ["commit", "-m", "base"]);
	await runGit(root, ["branch", "-M", "main"]);
}

async function verificationScope(root: string): Promise<string> {
	const oid = await runGit(root, ["rev-parse", "HEAD"]);
	return JSON.stringify({
		schemaVersion: 1,
		objectFormat: await runGit(root, ["rev-parse", "--show-object-format"]),
		integrationBase: { ref: "main", oid },
		entries: [{ role: "goal_owned", goalId: "G001", paths: ["README.md"], surfaces: ["runtime"] }],
	});
}

describe("SKC voyage mission mode request", () => {
	it("detects create-goals invocations without matching flags", () => {
		expect(isVoyageCreateGoalsInvocation(["create-goals", "--brief", "ship it"])).toBe(true);
		expect(isVoyageCreateGoalsInvocation(["create", "--brief", "ship it"])).toBe(true);
		expect(isVoyageCreateGoalsInvocation(["create-goals", "--help"])).toBe(false);
		expect(isVoyageCreateGoalsInvocation(["-h", "create"])).toBe(false);
		expect(isVoyageCreateGoalsInvocation(["--json", "status"])).toBe(false);
		expect(isVoyageCreateGoalsInvocation(["--create-goals"])).toBe(false);
		expect(isVoyageCreateGoalsInvocation(["status", "--filter", "create-goals"])).toBe(false);
	});

	it("reads skcObjective from the generated voyage plan", async () => {
		const root = await tempDir();
		const goalsPath = path.join(sessionVoyageDir(root, TEST_SESSION_ID), "goals.json");
		await fs.mkdir(path.dirname(goalsPath), { recursive: true });
		await Bun.write(goalsPath, JSON.stringify({ skcObjective: "Complete .skc/voyage/goals.json" }));

		const result = await readVoyageSkcObjective(root);

		expect(result.objective).toBe("Complete .skc/voyage/goals.json");
		expect(result.goalsPath).toBe(goalsPath);
	});

	it("writes and consumes a pending runtime mission mode request", async () => {
		const root = await tempDir();
		await writePendingMissionModeRequest({ cwd: root, objective: "Complete voyage", goalsPath: "goals.json" });

		const request = await consumePendingMissionModeRequest(root, TEST_SESSION_ID);
		const consumedAgain = await consumePendingMissionModeRequest(root, TEST_SESSION_ID);

		expect(request?.objective).toBe("Complete voyage");
		expect(request?.source).toBe("voyage");
		expect(consumedAgain).toBeNull();
		expect(request?.provenance).toEqual({ source: "voyage", runId: TEST_SESSION_ID, goalId: "aggregate" });
	});

	it("does not let a concurrent session consume another session's pending request", async () => {
		const root = await tempDir();
		await writePendingMissionModeRequest({
			cwd: root,
			objective: "Complete voyage",
			goalsPath: "goals.json",
			sessionId: "session-A",
		});

		// A different, independent session must not pick up session-A's request.
		const leaked = await consumePendingMissionModeRequest(root, "session-B");
		expect(leaked).toBeNull();

		// The request is left intact for its rightful owner to consume.
		const owned = await consumePendingMissionModeRequest(root, "session-A");
		expect(owned?.objective).toBe("Complete voyage");
		expect(owned?.sessionId).toBe("session-A");

		// Once consumed by the owner it is gone for everyone.
		expect(await consumePendingMissionModeRequest(root, "session-A")).toBeNull();
	});

	it("lets the owning session consume its own session-scoped request", async () => {
		const root = await tempDir();
		await writePendingMissionModeRequest({
			cwd: root,
			objective: "Complete voyage",
			sessionId: "session-A",
		});

		const owned = await consumePendingMissionModeRequest(root, "session-A");
		expect(owned?.sessionId).toBe("session-A");
	});

	it("consumes pending requests from the owning session", async () => {
		const root = await tempDir();
		await writePendingMissionModeRequest({ cwd: root, objective: "Complete voyage", sessionId: "session-X" });

		const request = await consumePendingMissionModeRequest(root, "session-X");
		expect(request?.objective).toBe("Complete voyage");
		expect(request?.sessionId).toBe("session-X");
	});

	it("compares pending request ownership with the resolved session id", async () => {
		const root = await tempDir();
		await writePendingMissionModeRequest({ cwd: root, objective: "Complete voyage", sessionId: TEST_SESSION_ID });
		expect((await consumePendingMissionModeRequest(root))?.sessionId).toBe(TEST_SESSION_ID);
	});

	it("writes mission mode state into the current session file", async () => {
		const root = await tempDir();
		const sessionFile = path.join(root, "session.jsonl");
		const timestamp = new Date().toISOString();
		await Bun.write(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp, cwd: root }),
				JSON.stringify({
					type: "message",
					id: "user-1",
					parentId: null,
					timestamp,
					message: { role: "user", content: [{ type: "text", text: "start voyage" }] },
				}),
				"",
			].join("\n"),
		);

		const result = await writeCurrentSessionMissionModeState({
			sessionFile,
			objective: "Complete generated voyage plan",
		});
		const entries = (await loadEntriesFromFile(sessionFile)).filter(
			(entry): entry is SessionEntry => entry.type !== "session",
		);
		const context = buildSessionContext(entries);

		expect(result.status).toBe("updated");
		expect(context.mode).toBe("mission");
		expect(context.modeData?.goal).toMatchObject({
			objective: "Complete generated voyage plan",
			status: "active",
			tokensUsed: 0,
		});
		expect(context.modeData?.goal).not.toHaveProperty("provenance");
	});

	it("does not overwrite an existing active session goal", async () => {
		const root = await tempDir();
		const sessionFile = path.join(root, "session.jsonl");
		const timestamp = new Date().toISOString();
		const existingMission = {
			id: "goal-1",
			objective: "Existing goal",
			status: "active" as const,
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
		await Bun.write(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp, cwd: root }),
				JSON.stringify({
					type: "mode_change",
					id: "mode-1",
					parentId: null,
					timestamp,
					mode: "mission",
					data: { goal: existingMission },
				}),
				"",
			].join("\n"),
		);

		const before = await Bun.file(sessionFile).text();
		const result = await writeCurrentSessionMissionModeState({
			sessionFile,
			objective: "New voyage objective",
		});
		const after = await Bun.file(sessionFile).text();

		expect(result).toEqual({ status: "existing_goal", goal: existingMission });
		expect(after).toBe(before);
	});

	it("normalizes legacy budget-limited session goals", async () => {
		const root = await tempDir();
		const sessionFile = path.join(root, "session.jsonl");
		const timestamp = new Date().toISOString();
		const existingMission = {
			id: "goal-1",
			objective: "Existing goal",
			status: "budget-limited",
			tokenBudget: 10,
			tokensUsed: 12,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
		await Bun.write(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp, cwd: root }),
				JSON.stringify({
					type: "mode_change",
					id: "mode-1",
					parentId: null,
					timestamp,
					mode: "mission",
					data: { goal: existingMission },
				}),
				"",
			].join("\n"),
		);

		const result = await writeCurrentSessionMissionModeState({
			sessionFile,
			objective: "New voyage objective",
		});

		expect(result.status).toBe("existing_goal");
		if (result.status !== "existing_goal") throw new Error("expected existing goal");
		expect(result.goal).toMatchObject({ status: "active", tokensUsed: 12 });
		expect("tokenBudget" in result.goal).toBe(false);
	});

	it("queues a pending activation request even when the session file already has an active goal", async () => {
		const root = await tempDir();
		await initRepo(root);
		const sessionFile = path.join(root, "session.jsonl");
		const timestamp = new Date().toISOString();
		const existingMission = {
			id: "goal-1",
			objective: "Existing goal",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
		await Bun.write(
			sessionFile,
			[
				JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp, cwd: root }),
				JSON.stringify({
					type: "mode_change",
					id: "mode-1",
					parentId: null,
					timestamp,
					mode: "mission",
					data: { goal: existingMission },
				}),
				"",
			].join("\n"),
		);

		const cliPath = path.resolve(import.meta.dir, "..", "..", "src", "cli.ts");

		const result = Bun.spawnSync(
			[
				"bun",
				cliPath,
				"voyage",
				"create-goals",
				"--brief",
				"Ship native goal",
				"--verification-scope-json",
				await verificationScope(root),
			],
			{
				cwd: root,
				env: { ...process.env, [SKC_SESSION_FILE_ENV]: sessionFile, [SKC_SESSION_ID_ENV]: "session-owner" },
				stdout: "pipe",
				stderr: "pipe",
			},
		);

		expect(result.exitCode, result.stderr.toString()).toBe(0);
		// The pending request is stamped with the producing session and must not
		// leak into a concurrent independent session sharing the same cwd.
		expect(await consumePendingMissionModeRequest(root, "other-session")).toBeNull();
		const pending = await consumePendingMissionModeRequest(root, "session-owner");
		expect(pending?.objective).toContain(".skc/voyage/goals.json");
		expect(pending?.sessionId).toBe("session-owner");
		const entries = (await loadEntriesFromFile(sessionFile)).filter(
			(entry): entry is SessionEntry => entry.type !== "session",
		);
		const context = buildSessionContext(entries);
		expect(context.modeData?.goal).toMatchObject(existingMission);
	}, 15_000);

	it("surfaces corrupt pending request json", async () => {
		const root = await tempDir();
		const requestPath = path.join(sessionStateDir(root, TEST_SESSION_ID), "mission-mode-request.json");
		await fs.mkdir(path.dirname(requestPath), { recursive: true });
		await Bun.write(requestPath, "{");

		await expect(consumePendingMissionModeRequest(root)).rejects.toThrow(SyntaxError);
	});

	it("surfaces corrupt voyage goals json", async () => {
		const root = await tempDir();
		const goalsPath = path.join(sessionVoyageDir(root, TEST_SESSION_ID), "goals.json");
		await fs.mkdir(path.dirname(goalsPath), { recursive: true });
		await Bun.write(goalsPath, "{");

		await expect(readVoyageSkcObjective(root)).rejects.toThrow(SyntaxError);
	});
});
