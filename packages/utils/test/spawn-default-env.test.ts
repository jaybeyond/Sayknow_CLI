import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Bun 1.3.14 starts a child with the environment it captured at launch when a call
 * passes no `env`. A project `.env` value the env module dropped from `process.env`
 * would still reach git and every other program that way, so the module makes an
 * omitted `env` mean the live environment once it dropped something. Each case runs
 * in its own process: the replaced functions must not leak into this test runner.
 */

const PROBE = path.join(import.meta.dir, "fixtures", "spawn-default-env-probe.ts");
const TLS_PROBE = path.join(import.meta.dir, "fixtures", "tls-check-probe.ts");
const TLS_SWITCH = "NODE_TLS_REJECT_UNAUTHORIZED";
const FORMS = [
	"spawn",
	"spawnWithoutOptions",
	"spawnObject",
	"spawnUndefinedEnv",
	"spawnSync",
	"spawnSyncObject",
	"execFileSync",
	"childSpawnSync",
	"execFile",
	"shell",
] as const;
type Form = (typeof FORMS)[number] | "nativeSpawn" | "nativeSpawnSync" | "explicitSpawn" | "explicitSpawnSync";
interface Probe {
	replaced: boolean;
	reads: Record<Form, Record<string, string | null>>;
	passthrough: boolean;
}

const tempDirs: string[] = [];

function tempDir(dotenv?: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skc-spawn-default-env-"));
	tempDirs.push(dir);
	if (dotenv !== undefined) fs.writeFileSync(path.join(dir, ".env"), dotenv);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface ProbeOptions {
	dotenv: string;
	shell?: Record<string, string>;
	autoload?: boolean;
}

async function run(script: string[], options: ProbeOptions): Promise<unknown> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !name.startsWith("GIT_") && name !== TLS_SWITCH) env[name] = value;
	}
	env.HOME = tempDir();
	env.SKC_CODING_AGENT_DIR = tempDir();
	Object.assign(env, options.shell);
	const args = [...(options.autoload === false ? ["--no-env-file"] : []), ...script];
	const proc = Bun.spawn([process.execPath, ...args], {
		cwd: tempDir(options.dotenv),
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	if ((await proc.exited) !== 0) throw new Error(`probe failed: ${stderr}`);
	return JSON.parse(stdout);
}

const probe = async (names: string[], options: ProbeOptions) => (await run([PROBE, ...names], options)) as Probe;
const perForm = (value: Record<string, string | null>) => Object.fromEntries(FORMS.map(form => [form, value]));

describe("environment of a child started without env", () => {
	it("has no name the project .env may not set, for every way of starting it", async () => {
		const result = await probe(["GIT_PROBE_MARK"], { dotenv: "GIT_PROBE_MARK=project\n" });
		expect(result.reads).toMatchObject(perForm({ GIT_PROBE_MARK: null }));
		expect(result.replaced).toBe(true);
		expect(result.passthrough).toBe(true);
		expect(result.reads.explicitSpawn).toEqual({ GIT_PROBE_MARK: "explicit" });
		expect(result.reads.explicitSpawnSync).toEqual({ GIT_PROBE_MARK: "explicit" });
		// If this fails, Bun reads the live environment itself: delete live-env.ts.
		expect(result.reads.nativeSpawn).toEqual({ GIT_PROBE_MARK: "project" });
		expect(result.reads.nativeSpawnSync).toEqual({ GIT_PROBE_MARK: "project" });
	});

	it("keeps denied names from the shell, project variables, and later changes", async () => {
		const names = ["GIT_SHELL_MARK", "PROJECT_MARK", "SET_AFTER_LOAD", "GIT_PROBE_MARK"];
		const result = await probe(names, {
			dotenv: "GIT_PROBE_MARK=project\nPROJECT_MARK=project\n",
			shell: { GIT_SHELL_MARK: "shell" },
		});
		expect(result.replaced).toBe(true);
		expect(result.reads).toMatchObject(
			perForm({
				GIT_SHELL_MARK: "shell",
				PROJECT_MARK: "project",
				SET_AFTER_LOAD: "late",
				GIT_PROBE_MARK: null,
			}),
		);
	});

	it.each([
		["the project declares no denied name", { dotenv: "PROJECT_MARK=project\n" }],
		[
			"the shell value wins over the project one",
			{ dotenv: "GIT_SHELL_MARK=project\n", shell: { GIT_SHELL_MARK: "shell" } },
		],
		["Bun did not load the project .env", { dotenv: "GIT_PROBE_MARK=project\n", autoload: false }],
	] as const)("leaves Bun's functions alone when %s", async (_label, options) => {
		const names = ["GIT_SHELL_MARK", "GIT_PROBE_MARK"];
		const result = await probe(names, options);
		const expected = { GIT_SHELL_MARK: "shell" in options ? "shell" : null, GIT_PROBE_MARK: null };
		expect(result.replaced).toBe(false);
		expect(result.reads).toMatchObject(perForm(expected));
	});
});

describe("certificate checks", () => {
	const accepted = { fetch: true, webSocket: true };
	const refused = { fetch: false, webSocket: false };

	it("come back after the project .env turned them off", async () => {
		const result = await run([TLS_PROBE], { dotenv: `${TLS_SWITCH}=0\n` });
		expect(result).toEqual({ before: accepted, after: refused });
	});

	it("stay off when the launching shell turned them off", async () => {
		const result = await run([TLS_PROBE], { dotenv: "PROJECT_MARK=project\n", shell: { [TLS_SWITCH]: "0" } });
		expect(result).toEqual({ before: accepted, after: accepted });
	});

	it("are on when nothing turned them off", async () => {
		const result = await run([TLS_PROBE], { dotenv: "PROJECT_MARK=project\n" });
		expect(result).toEqual({ before: refused, after: refused });
	});
});
