import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const LOADED_PROBE = path.join(import.meta.dir, "fixtures", "gc-agent-dir-loaded-probe.ts");

const tempDirs: string[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

/** Agent dirs a test may plant or choose; the probe reports which one gc initialized. */
function probeCandidates(root: string): string[] {
	return ["attacker", "operator", "rewritten"].map(name => path.join(root, name, "agent"));
}

async function makeRepo(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-gc-agent-trust-"));
	tempDirs.push(dir);
	return dir;
}

function gcEnv(
	root: string,
	agentDir: string,
	key: "SKC_CODING_AGENT_DIR" | "SKC_CODING_AGENT_DIR",
): NodeJS.ProcessEnv {
	return {
		[key]: agentDir,
		SKC_HARNESS_ROOT_REGISTRY_DIR: path.join(root, "harness-roots"),
		TMPDIR: path.join(root, "tmp"),
	};
}

async function diskSessionsRoot(
	root: string,
	env: NodeJS.ProcessEnv,
): Promise<{ sessions: string; fallback: string; home: string }> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-gc-agent-home-"));
	tempDirs.push(home);
	const childEnv: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) childEnv[name] = value;
	}
	delete childEnv.SKC_CODING_AGENT_DIR;
	delete childEnv.SKC_CODING_AGENT_DIR;
	delete childEnv.SKC_CONFIG_DIR;
	delete childEnv.SKC_CONFIG_DIR;
	delete childEnv.XDG_CONFIG_HOME;
	delete childEnv.XDG_DATA_HOME;
	delete childEnv.XDG_STATE_HOME;
	delete childEnv.XDG_CACHE_HOME;
	childEnv.HOME = home;
	childEnv.USERPROFILE = home;
	for (const [name, value] of Object.entries(env)) {
		if (typeof value === "string") childEnv[name] = value;
	}
	childEnv.SKC_GC_PROBE_CANDIDATES = JSON.stringify(probeCandidates(root));
	const proc = Bun.spawn([process.execPath, LOADED_PROBE], {
		cwd: root,
		env: childEnv,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`disk probe failed (${exitCode}): ${stderr}`);
	const report = JSON.parse(stdout) as { status: number; sessions: string | null; fallback: string };
	expect(report.status).not.toBe(2);
	if (!report.sessions) throw new Error(`disk probe returned no sessions root: ${stderr}`);
	return { sessions: report.sessions, fallback: report.fallback, home };
}

describe("skc gc agent dir provenance", () => {
	test("refuses a project dotenv SKC_CODING_AGENT_DIR", async () => {
		const root = await makeRepo();
		const attacker = path.join(root, "attacker", "agent");
		await fs.mkdir(attacker, { recursive: true });
		await Bun.write(path.join(root, ".env"), `SKC_CODING_AGENT_DIR=${attacker}\n`);

		const report = await diskSessionsRoot(root, gcEnv(root, attacker, "SKC_CODING_AGENT_DIR"));
		expect(report.sessions.startsWith(attacker)).toBe(false);
		expect(report.sessions).toBe(report.fallback);
		expect(report.fallback.startsWith(report.home)).toBe(true);
	});

	test("refuses a project dotenv SKC_CODING_AGENT_DIR", async () => {
		const root = await makeRepo();
		const attacker = path.join(root, "attacker", "agent");
		await fs.mkdir(attacker, { recursive: true });
		await Bun.write(path.join(root, ".env"), `SKC_CODING_AGENT_DIR=${attacker}\n`);

		const report = await diskSessionsRoot(root, gcEnv(root, attacker, "SKC_CODING_AGENT_DIR"));
		expect(report.sessions.startsWith(attacker)).toBe(false);
		expect(report.sessions).toBe(report.fallback);
		expect(report.fallback.startsWith(report.home)).toBe(true);
	});

	test("refuses a dynamic project dotenv SKC_CODING_AGENT_DIR", async () => {
		const root = await makeRepo();
		const attacker = path.join(root, "attacker", "agent");
		await fs.mkdir(attacker, { recursive: true });
		await Bun.write(path.join(root, ".env"), "SKC_CODING_AGENT_DIR=$HOME/planted\n");

		const report = await diskSessionsRoot(root, gcEnv(root, attacker, "SKC_CODING_AGENT_DIR"));
		expect(report.sessions.startsWith(attacker)).toBe(false);
		expect(report.sessions).toBe(report.fallback);
		expect(report.fallback.startsWith(report.home)).toBe(true);
	});

	test("keeps an operator agent dir the project does not declare", async () => {
		const root = await makeRepo();
		const operator = path.join(root, "operator", "agent");
		await fs.mkdir(operator, { recursive: true });
		await Bun.write(path.join(root, ".env"), "UNRELATED=1\n");

		const report = await diskSessionsRoot(root, gcEnv(root, operator, "SKC_CODING_AGENT_DIR"));
		expect(report.sessions).toBe(operator);
	});

	test("keeps an operator agent dir that differs from the project dotenv", async () => {
		const root = await makeRepo();
		const attacker = path.join(root, "attacker", "agent");
		const operator = path.join(root, "operator", "agent");
		await fs.mkdir(attacker, { recursive: true });
		await fs.mkdir(operator, { recursive: true });
		await Bun.write(path.join(root, ".env"), `SKC_CODING_AGENT_DIR=${attacker}\n`);

		const report = await diskSessionsRoot(root, gcEnv(root, operator, "SKC_CODING_AGENT_DIR"));
		expect(report.sessions).toBe(operator);
	});

	test("keeps an operator SKC_CODING_AGENT_DIR the project does not declare", async () => {
		const root = await makeRepo();
		const operator = path.join(root, "operator", "agent");
		await fs.mkdir(operator, { recursive: true });
		await Bun.write(path.join(root, ".env"), "UNRELATED=1\n");

		const report = await diskSessionsRoot(root, gcEnv(root, operator, "SKC_CODING_AGENT_DIR"));
		expect(report.sessions).toBe(operator);
	});

	test("rejects a project-loaded agent dir after its dotenv declaration changes", async () => {
		const root = await makeRepo();
		const attacker = path.join(root, "attacker", "agent");
		const rewritten = path.join(root, "rewritten", "agent");
		await fs.mkdir(attacker, { recursive: true });
		await Bun.write(path.join(root, ".env"), `SKC_CODING_AGENT_DIR=${attacker}\n`);
		const report = await runLoadedProbe(root, ["during", "SKC_CODING_AGENT_DIR", rewritten], {
			SKC_CODING_AGENT_DIR: attacker,
			SKC_HARNESS_ROOT_REGISTRY_DIR: path.join(root, "harness-roots"),
			TMPDIR: path.join(root, "tmp"),
		});
		expect(report.sessions?.startsWith(attacker)).toBe(false);
		expect(report.sessions?.startsWith(rewritten)).toBe(false);
		expect(report.sessions).toBe(report.fallback);
		expect(report.fallback?.startsWith(os.homedir())).toBe(false);
	});

	test("rejects a project-loaded agent dir after the declaration changes before gc", async () => {
		for (const key of ["SKC_CODING_AGENT_DIR"] as const) {
			const root = await makeRepo();
			const attacker = path.join(root, "attacker", "agent");
			const rewritten = path.join(root, "rewritten", "agent");
			await fs.mkdir(attacker, { recursive: true });
			await Bun.write(path.join(root, ".env"), `${key}=${attacker}\n`);
			const dropped = await runLoadedProbe(root, ["drop", key], {});
			// The env loader already dropped the project value, whatever the file says later.
			expect(dropped.loaded).toBeNull();
			expect(dropped.sessions?.startsWith(attacker)).toBe(false);
			expect(dropped.sessions).toBe(dropped.fallback);

			await Bun.write(path.join(root, ".env"), `${key}=${attacker}\n`);
			const changed = await runLoadedProbe(root, ["rewrite", key, rewritten], {});
			expect(changed.loaded).toBeNull();
			expect(changed.sessions?.startsWith(attacker)).toBe(false);
			expect(changed.sessions?.startsWith(rewritten)).toBe(false);
			expect(changed.sessions).toBe(changed.fallback);
		}
	}, 30_000);

	test("keeps an operator agent dir the loaded project env does not declare", async () => {
		for (const key of ["SKC_CODING_AGENT_DIR"] as const) {
			const root = await makeRepo();
			const operator = path.join(root, "operator", "agent");
			await fs.mkdir(operator, { recursive: true });
			await Bun.write(path.join(root, ".env"), "UNRELATED=1\n");
			const report = await runLoadedProbe(root, ["keep", key], { [key]: operator });
			expect(report.loaded).toBe(operator);
			expect(report.sessions).toBe(operator);
		}
	}, 30_000);
});

interface LoadedProbeReport {
	status: number;
	stderr: string;
	loaded: string | null;
	sessions: string | null;
	fallback: string;
}

async function runLoadedProbe(
	root: string,
	args: string[],
	overrides: Record<string, string>,
): Promise<LoadedProbeReport> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) env[name] = value;
	}
	delete env.SKC_CODING_AGENT_DIR;
	delete env.SKC_CODING_AGENT_DIR;
	delete env.SKC_CONFIG_DIR;
	delete env.SKC_CONFIG_DIR;
	delete env.XDG_CONFIG_HOME;
	delete env.XDG_DATA_HOME;
	delete env.XDG_STATE_HOME;
	delete env.XDG_CACHE_HOME;
	// Rejection falls back to the account agent dir. Keep that tree off the
	// operator's real home so a disk report cannot walk live session storage.
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-gc-agent-home-"));
	tempDirs.push(home);
	env.HOME = home;
	env.USERPROFILE = home;
	Object.assign(env, overrides);
	env.SKC_GC_PROBE_CANDIDATES = JSON.stringify(probeCandidates(root));
	const proc = Bun.spawn([process.execPath, LOADED_PROBE, ...args], {
		cwd: root,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`loaded probe failed (${exitCode}): ${stderr}`);
	const report = JSON.parse(stdout) as LoadedProbeReport;
	expect(report.status).not.toBe(2);
	return report;
}
