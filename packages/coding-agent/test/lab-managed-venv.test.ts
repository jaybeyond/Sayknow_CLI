/**
 * G004: managed per-workspace venv resolution.
 *
 * Verifies BYO (VIRTUAL_ENV / .venv) precedence and, absent a BYO env, that skc
 * auto-creates and uses a per-workspace venv in the user's SKC directory, with a
 * sys.executable assertion proving the kernel interpreter is the managed one. The
 * repository never supplies that interpreter or the code that creates it.
 * Uses no network: the managed env is created with `python -m venv` and seeded
 * with an empty package set.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	ensurePythonRuntime,
	type PythonRuntime,
	resolvePythonRuntime,
} from "@sayknow-cli/coding-agent/eval/py/runtime";
import { getPythonEnvDir, pathIsWithin, resetAgentDirFromEnvironment } from "@sayknow-cli/utils";

const PYTHON = Bun.which("python3") ?? Bun.which("python");
const NO_AMBIENT_VENV = !process.env.VIRTUAL_ENV && !process.env.CONDA_PREFIX;
const RUN = Boolean(PYTHON) && NO_AMBIENT_VENV;

let root: string;
let cwd: string;

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rlm-venv-")));
	cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	// Changing process.env.HOME does not move the SKC directory; the resolver asks os.homedir().
	vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
	resetAgentDirFromEnvironment();
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetAgentDirFromEnvironment();
	await fs.rm(root, { recursive: true, force: true });
});

const baseEnv = (): Record<string, string | undefined> => ({
	PATH: process.env.PATH,
	HOME: path.join(root, "home"),
});

/** Where managed venvs go. Throws unless that is inside this test's directory. */
function managedRoot(): string {
	const managed = path.join(path.dirname(getPythonEnvDir()), "lab-python-env");
	if (!pathIsWithin(root, managed)) throw new Error(`test home is not isolated: ${managed}`);
	return managed;
}

/** Creates the managed venv, but never in the real home: the check runs first. */
async function provision(): Promise<PythonRuntime> {
	managedRoot();
	return await ensurePythonRuntime(cwd, baseEnv(), { managedWorkspaceVenv: true, seedPackages: [] });
}

async function createVenv(target: string): Promise<void> {
	const proc = Bun.spawn([PYTHON as string, "-m", "venv", target], { stdout: "pipe", stderr: "pipe" });
	const code = await proc.exited;
	if (code !== 0) throw new Error(`venv create failed (${code}): ${await new Response(proc.stderr).text()}`);
}

describe.skipIf(!RUN)("Lab managed per-workspace venv", () => {
	test("creates the venv outside the workspace and the kernel interpreter is that venv", async () => {
		// `python -m venv` would import this file if it ran in the workspace.
		await Bun.write(path.join(cwd, "venv.py"), 'raise SystemExit("workspace module was imported")\n');

		const runtime = await provision();
		const managedDir = runtime.venvPath as string;

		expect(path.dirname(managedDir)).toBe(managedRoot());
		expect(pathIsWithin(cwd, managedDir)).toBe(false);
		expect(runtime.pythonPath.startsWith(managedDir)).toBe(true);
		expect(await Bun.file(runtime.pythonPath).exists()).toBe(true);
		expect(runtime.env.VIRTUAL_ENV).toBe(managedDir);

		// sys.executable/prefix assertion: the resolved interpreter is rooted in the managed venv.
		const probe = Bun.spawnSync([runtime.pythonPath, "-c", "import sys; print(sys.prefix)"]);
		expect(probe.exitCode).toBe(0);
		const reportedPrefix = await fs.realpath(probe.stdout.toString().trim());
		const realManaged = await fs.realpath(managedDir);
		expect(reportedPrefix).toBe(realManaged);

		// One venv per real workspace: another path to it shares the venv, another workspace does not.
		const alias = path.join(root, "alias");
		const other = path.join(root, "other");
		await fs.symlink(cwd, alias);
		await fs.mkdir(other);
		expect(resolvePythonRuntime(alias, baseEnv(), { managedWorkspaceVenv: true }).venvPath).toBe(managedDir);
		expect(resolvePythonRuntime(other, baseEnv(), { managedWorkspaceVenv: true }).venvPath).toBeUndefined();
	}, 120_000);

	test("ignores a repository's .skc/python-env and leaves it in place", async () => {
		const shipped = path.join(cwd, ".skc", "python-env");
		await createVenv(shipped);

		const runtime = resolvePythonRuntime(cwd, baseEnv(), { managedWorkspaceVenv: true });
		expect(pathIsWithin(cwd, runtime.pythonPath)).toBe(false);
		expect(runtime.venvPath).toBeUndefined();
		expect(await Bun.file(path.join(shipped, "pyvenv.cfg")).exists()).toBe(true);
	}, 120_000);

	test("honors a BYO .venv and does not create the managed env", async () => {
		const byo = path.join(cwd, ".venv");
		await createVenv(byo);

		const runtime = await provision();
		expect(runtime.venvPath).toBe(byo);
		expect(runtime.pythonPath.startsWith(byo)).toBe(true);
		// The managed env was never provisioned because a BYO venv took precedence.
		expect(await fs.exists(managedRoot())).toBe(false);
	}, 120_000);
});
