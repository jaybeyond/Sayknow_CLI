import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { detectSkillKeywords } from "@sayknow-cli/coding-agent/hooks/skill-state";
import { createAgentSession } from "@sayknow-cli/coding-agent/sdk";
import type { AgentSession } from "@sayknow-cli/coding-agent/session/agent-session";
import { SessionManager } from "@sayknow-cli/coding-agent/session/session-manager";
import {
	CANONICAL_SKC_WORKFLOW_SKILLS,
	type CanonicalSkcWorkflowSkill,
} from "@sayknow-cli/coding-agent/skill-state/canonical-skills";
import { RETIRED_WORKFLOW_IDS } from "./fixtures/retired-workflow-ids";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const CLI_TIMEOUT_MS = 60_000;

const RETIRED_PAIRS = CANONICAL_SKC_WORKFLOW_SKILLS.map(
	(current: CanonicalSkcWorkflowSkill) => [current, RETIRED_WORKFLOW_IDS[current]] as const,
);

interface CliResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

let cwd = "";
let home = "";

async function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		SKC_CODING_AGENT_DIR: path.join(home, ".skc", "agent"),
		NO_COLOR: "1",
		...extraEnv,
	};
	if (!("SKC_SESSION_ID" in extraEnv)) delete env.SKC_SESSION_ID;
	const proc = Bun.spawn(["bun", cliEntry, ...args], {
		cwd,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

beforeAll(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-retired-ids-cwd-"));
	home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-retired-ids-home-"));
});

afterAll(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
	await fs.rm(home, { recursive: true, force: true });
});

describe("retired workflow IDs are not commands on the CLI", () => {
	it.each(RETIRED_PAIRS)(
		"%s: the retired command name falls back to root help instead of the workflow help",
		async (current, retired) => {
			const [rootHelp, workflowHelp, retiredHelp] = await Promise.all([
				runCli(["--help"]),
				runCli([current, "--help"]),
				runCli([retired, "--help"]),
			]);
			const workflowHeadline = workflowHelp.stdout.split("\n")[0] ?? "";
			expect(workflowHelp.exitCode, workflowHelp.stderr).toBe(0);
			expect(workflowHeadline.length).toBeGreaterThan(0);
			// Observed hard-break behavior: the retired word is not a registered command, so the
			// root parser treats it as a launch message and prints the root help unchanged.
			expect(retiredHelp.exitCode, retiredHelp.stderr).toBe(0);
			expect(retiredHelp.stdout).toBe(rootHelp.stdout);
			expect(retiredHelp.stdout).not.toContain(workflowHeadline);
			expect(retiredHelp.stdout).not.toContain(`$ skc ${current}`);
			expect(retiredHelp.stdout).not.toContain(`skc ${retired}`);
		},
		CLI_TIMEOUT_MS,
	);

	it.each(RETIRED_PAIRS)(
		"%s: `skc state <retired> read --json` exits 2 with an unknown-mode error",
		async (_current, retired) => {
			const result = await runCli(["state", retired, "read", "--json"]);
			const output = `${result.stdout}\n${result.stderr}`;
			expect(result.exitCode, output).toBe(2);
			expect(output).toContain(`unknown --mode: ${retired}.`);
			expect(output).toContain(`Expected one of: ${CANONICAL_SKC_WORKFLOW_SKILLS.join(", ")}.`);
		},
		CLI_TIMEOUT_MS,
	);

	it.each(RETIRED_PAIRS)(
		"%s: a retired state file on disk is ignored by `skc state <new> read`",
		async (current, retired) => {
			const sessionId = `retired-${current}`;
			const stateDir = path.join(cwd, ".skc", `_session-${sessionId}`, "state");
			await fs.mkdir(stateDir, { recursive: true });
			await Bun.write(
				path.join(stateDir, `${retired}-state.json`),
				JSON.stringify({ active: true, current_phase: "retired-seeded-phase", iteration: 7 }),
			);
			const result = await runCli(["state", current, "read", "--json"], { SKC_SESSION_ID: sessionId });
			expect(result.exitCode, result.stderr).toBe(0);
			const payload = JSON.parse(result.stdout) as { skill: string; state: unknown; storage_path: string };
			expect(payload.skill).toBe(current);
			expect(payload.state).toEqual({});
			expect(path.basename(payload.storage_path)).toBe(`${current}-state.json`);
			expect(result.stdout).not.toContain("retired-seeded-phase");
		},
		CLI_TIMEOUT_MS,
	);

	it.each(RETIRED_PAIRS)(
		"%s: `skc skills read <retired>` fails",
		async (current, retired) => {
			const [currentRead, retiredRead] = await Promise.all([
				runCli(["skills", "read", current]),
				runCli(["skills", "read", retired]),
			]);
			expect(currentRead.exitCode, currentRead.stderr).toBe(0);
			expect(currentRead.stdout).toContain(`name: ${current}`);
			expect(retiredRead.exitCode).not.toBe(0);
			expect(retiredRead.stderr).toContain(`unknown embedded skill "${retired}"`);
			expect(retiredRead.stdout).not.toContain(`name: ${current}`);
		},
		CLI_TIMEOUT_MS,
	);
});

describe("retired workflow IDs fail closed in-process", () => {
	let sessionCwd = "";
	let session: AgentSession | undefined;
	let originalHome: string | undefined;

	beforeAll(async () => {
		sessionCwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-retired-ids-session-"));
		originalHome = process.env.HOME;
		process.env.HOME = home;
		({ session } = await createAgentSession({
			cwd: sessionCwd,
			agentDir: sessionCwd,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "skills.enabled": true }),
		}));
	}, CLI_TIMEOUT_MS);

	afterAll(async () => {
		await session?.dispose();
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		await fs.rm(sessionCwd, { recursive: true, force: true });
	});

	function requireSession(): AgentSession {
		if (!session) throw new Error("Expected agent session");
		return session;
	}

	it.each(RETIRED_PAIRS)(
		"%s: the skill tool rejects the retired name as unknown",
		async (current, retired) => {
			const tool = requireSession().getToolByName("skill");
			if (!tool) throw new Error("Expected skill tool");
			await expect(tool.execute("retired-skill", { name: retired })).rejects.toThrow("unknown skill");
			const result = await tool.execute("current-skill", { name: current });
			expect(result.details).toMatchObject({ name: current });
		},
		CLI_TIMEOUT_MS,
	);

	it.each(RETIRED_PAIRS)("%s: /skill:<retired> is not a registered slash command", (current, retired) => {
		const active = requireSession();
		expect(active.resolvePromptSkillInvocation(`/skill:${retired}`)).toBeUndefined();
		expect(active.resolvePromptSkillInvocation(`/skill:${current}`)?.skill.name).toBe(current);
	});

	it.each(RETIRED_PAIRS)("%s: the $<retired> keyword activates nothing", (current, retired) => {
		expect(detectSkillKeywords(`$${retired}`)).toEqual([]);
		expect(detectSkillKeywords(`$${current}`).map(match => match.skill)).toEqual([current]);
	});
});
