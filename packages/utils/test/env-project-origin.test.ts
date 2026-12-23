import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * SKC started in a repository starts further SKC processes elsewhere, such as an octo
 * worktree that has no `.env`. The child must still know which inherited values the
 * repository supplied: a base URL decides who receives the user's API key.
 */
const ENV_MODULE = path.resolve(import.meta.dir, "../src/env.ts");
const NAME = "OPENAI_BASE_URL";
const tempDirs: string[] = [];

function tempDir(dotenv?: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skc-env-origin-"));
	tempDirs.push(dir);
	if (dotenv !== undefined) fs.writeFileSync(path.join(dir, ".env"), dotenv);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Loads the env module in `dirs[0]`, which starts the same script in `dirs[1]`, and so on. */
function credentialInLast(dirs: string[], options: { autoload: boolean; agentDotenv?: string; override?: string }) {
	const script = `
		import { $credentialEnv, $env } from ${JSON.stringify(ENV_MODULE)};
		const [flags, override, script, ...rest] = JSON.parse(process.env.CHAIN);
		if (rest.length === 0) console.log(JSON.stringify([$env.${NAME} ?? null, $credentialEnv("${NAME}") ?? null]));
		else {
			const env = { ...process.env, CHAIN: JSON.stringify([flags, override, script, ...rest.slice(1)]) };
			if (override) env.${NAME} = override;
			const child = Bun.spawnSync([process.execPath, ...flags, "-e", script], { cwd: rest[0], env, stderr: "inherit" });
			process.stdout.write(child.stdout);
		}`;
	const flags = options.autoload ? [] : ["--no-env-file"];
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: tempDir(),
		SKC_CODING_AGENT_DIR: tempDir(options.agentDotenv),
		CHAIN: JSON.stringify([flags, options.override ?? "", script, ...dirs.slice(1)]),
	};
	delete env[NAME];
	const result = Bun.spawnSync([process.execPath, ...flags, "-e", script], { cwd: dirs[0], env });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return JSON.parse(result.stdout.toString()) as [string | null, string | null];
}

describe.each([
	["Bun dotenv autoload", true],
	["no dotenv autoload", false],
] as const)("a project .env value inherited in another directory (%s)", (_label, autoload) => {
	const project = `${NAME}=https://project.example\n`;

	it("stays available to programs but is never a credential source", () => {
		expect(credentialInLast([tempDir(project), tempDir()], { autoload })).toEqual(["https://project.example", null]);
	});

	it("is still recognized two processes later", () => {
		expect(credentialInLast([tempDir(project), tempDir(), tempDir()], { autoload })[1]).toBeNull();
	});

	it("does not hide a value the user sets for the child", () => {
		const user = "https://user.example";
		expect(credentialInLast([tempDir(project), tempDir()], { autoload, override: user })).toEqual([user, user]);
	});

	it("falls back to the user's agent .env", () => {
		const agentDotenv = `${NAME}=https://user.example\n`;
		expect(credentialInLast([tempDir(project), tempDir()], { autoload, agentDotenv })[1]).toBe(
			"https://user.example",
		);
	});
});
