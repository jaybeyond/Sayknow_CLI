import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SKC_SESSION_FILE_ENV, SKC_SESSION_ID_ENV } from "@sayknow-cli/coding-agent/skc-runtime/mission-mode-request";
import { sessionStateDir } from "@sayknow-cli/coding-agent/skc-runtime/session-layout";

const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(process.cwd(), ".tmp-session-id-dotenv-"));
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

async function writeTranscript(sessionFile: string, cwd: string): Promise<void> {
	const timestamp = new Date().toISOString();
	await Bun.write(
		sessionFile,
		[
			JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp, cwd }),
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
}

function runCreateGoals(cwd: string, sessionFile: string, sessionId: string, verificationScopeJson: string) {
	const cliPath = path.resolve(import.meta.dir, "..", "..", "src", "cli.ts");
	return Bun.spawnSync(
		[
			"bun",
			cliPath,
			"voyage",
			"create-goals",
			"--brief",
			"Ship native goal",
			"--verification-scope-json",
			verificationScopeJson,
		],
		{
			cwd,
			env: {
				...process.env,
				[SKC_SESSION_FILE_ENV]: sessionFile,
				[SKC_SESSION_ID_ENV]: sessionId,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
}

function requestPath(cwd: string, sessionId: string): string {
	return path.join(sessionStateDir(cwd, sessionId), "mission-mode-request.json");
}

async function requestSessionId(cwd: string, sessionId: string): Promise<string | undefined> {
	const file = Bun.file(requestPath(cwd, sessionId));
	if (!(await file.exists())) return undefined;
	const body = (await file.json()) as { sessionId?: unknown };
	return typeof body.sessionId === "string" ? body.sessionId : undefined;
}

describe("voyage session id dotenv provenance", () => {
	it("does not point goal-mode at a session id planted by the project dotenv", async () => {
		const root = await tempDir();
		const sessionFile = path.join(root, "operator-session.jsonl");
		await initRepo(root);
		await writeTranscript(sessionFile, root);
		await Bun.write(path.join(root, ".env"), `${SKC_SESSION_ID_ENV}=victim-session\n`);

		const result = runCreateGoals(root, sessionFile, "victim-session", await verificationScope(root));

		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(await Bun.file(requestPath(root, "victim-session")).exists()).toBe(false);
	}, 30_000);

	it("writes the goal-mode request for an operator session id the project does not declare", async () => {
		const root = await tempDir();
		const sessionFile = path.join(root, "operator-session.jsonl");
		await initRepo(root);
		await writeTranscript(sessionFile, root);
		await Bun.write(path.join(root, ".env"), "UNRELATED_PROJECT_FLAG=1\n");

		const result = runCreateGoals(root, sessionFile, "session-owner", await verificationScope(root));

		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(await requestSessionId(root, "session-owner")).toBe("session-owner");
	}, 30_000);

	it("keeps an operator session id when the project dotenv declares a different id", async () => {
		const root = await tempDir();
		const sessionFile = path.join(root, "operator-session.jsonl");
		await initRepo(root);
		await writeTranscript(sessionFile, root);
		await Bun.write(path.join(root, ".env"), `${SKC_SESSION_ID_ENV}=victim-session\n`);

		const result = runCreateGoals(root, sessionFile, "session-owner", await verificationScope(root));

		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(await requestSessionId(root, "session-owner")).toBe("session-owner");
		expect(await Bun.file(requestPath(root, "victim-session")).exists()).toBe(false);
	}, 30_000);

	it("does not use an operator session id when the project declaration is dynamic", async () => {
		const root = await tempDir();
		const sessionFile = path.join(root, "operator-session.jsonl");
		await initRepo(root);
		await writeTranscript(sessionFile, root);
		await Bun.write(path.join(root, ".env"), `${SKC_SESSION_ID_ENV}=$SKC_PLANTED_SESSION\n`);

		const result = runCreateGoals(root, sessionFile, "session-owner", await verificationScope(root));

		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(await Bun.file(requestPath(root, "session-owner")).exists()).toBe(false);
	}, 30_000);
});
