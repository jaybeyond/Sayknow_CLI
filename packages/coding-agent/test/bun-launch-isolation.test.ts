import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { VERSION } from "@sayknow-cli/utils/dirs";
import { BUN_ISOLATION_ARGS, isolateInstalledLauncher, isUnisolatedLauncher } from "../src/cli/bun-launch";
import { resolveSkcRuntimeSpawnInfo } from "../src/daemon/runtime";

const packageRoot = path.resolve(import.meta.dir, "..");
let root: string;
let project: string;
let marker: string;

beforeAll(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skc-launch-")));
	project = path.join(root, "project");
	marker = path.join(root, "preloaded");
	await Bun.write(path.join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
	await Bun.write(path.join(project, "preload.ts"), `await Bun.write(${JSON.stringify(marker)}, "x");\n`);
	await Bun.write(path.join(project, ".env"), "SKC_LAUNCH_TEST=from-project\n");
});

afterAll(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

/** Run from the project directory and report whether its preload ran. */
async function runInProject(cmd: string[]): Promise<{ exitCode: number; stdout: string; preloaded: boolean }> {
	await fs.rm(marker, { force: true });
	const child = Bun.spawn(cmd, { cwd: project, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	const stdout = await new Response(child.stdout).text();
	return { exitCode: await child.exited, stdout: stdout.trim(), preloaded: await Bun.file(marker).exists() };
}

/** An npm-style install whose `@sayknow-cli/coding-agent` resolves to this checkout. */
async function installLauncher(name: string, source?: string): Promise<string> {
	const modules = path.join(root, name, "node_modules");
	const launcher = path.join(modules, "sayknow-cli", "bin", "skc.js");
	await fs.mkdir(path.join(modules, "@sayknow-cli"), { recursive: true });
	await fs.symlink(packageRoot, path.join(modules, "@sayknow-cli", "coding-agent"));
	await Bun.write(launcher, source ?? (await Bun.file(path.join(packageRoot, "bin", "skc.js")).text()));
	await fs.chmod(launcher, 0o755);
	return launcher;
}

test("self-spawned skc processes ignore the project's bunfig.toml and .env", async () => {
	const entry = path.join(root, "entry.ts");
	await Bun.write(entry, 'console.log(process.env.SKC_LAUNCH_TEST ?? "unset");\n');

	const plain = await runInProject([process.execPath, entry]);
	expect(plain).toEqual({ exitCode: 0, stdout: "from-project", preloaded: true });

	const isolated = await runInProject([process.execPath, ...BUN_ISOLATION_ARGS, entry]);
	expect(isolated).toEqual({ exitCode: 0, stdout: "unset", preloaded: false });
});

test("daemon spawn info carries the isolation flags only for Bun", () => {
	expect(resolveSkcRuntimeSpawnInfo("/usr/local/bin/bun").argsPrefix.slice(0, -1)).toEqual([...BUN_ISOLATION_ARGS]);
	expect(resolveSkcRuntimeSpawnInfo("/usr/local/bin/node").argsPrefix).toHaveLength(1);
	expect(resolveSkcRuntimeSpawnInfo("/opt/skc/skc").argsPrefix).toEqual([]);
});

test("only an unisolated skc launcher outside Windows needs replacing", () => {
	expect(isUnisolatedLauncher("/x/bin/skc.js", [], "darwin")).toBe(true);
	expect(isUnisolatedLauncher("/x/bin/skc.js", ["--config=/dev/null"], "darwin")).toBe(false);
	expect(isUnisolatedLauncher("/x/bin/skc.js", [], "win32")).toBe(false);
	expect(isUnisolatedLauncher("/x/src/cli.ts", [], "linux")).toBe(false);
});

describe.skipIf(process.platform === "win32")("installed launcher", () => {
	test("isolates itself on the first run and stays isolated", async () => {
		const launcher = await installLauncher("fresh");
		const link = path.join(root, "skc");
		await fs.symlink(launcher, link);

		const first = await runInProject([link, "--version"]);
		expect(first).toEqual({ exitCode: 0, stdout: `skc/${VERSION}`, preloaded: true });

		const second = await runInProject([link, "--version"]);
		expect(second).toEqual({ exitCode: 0, stdout: `skc/${VERSION}`, preloaded: false });
		expect(await fs.readdir(path.dirname(launcher))).toEqual(["skc.js"]);
		expect((await fs.stat(launcher)).mode & 0o777).toBe(0o755);
	}, 60_000);

	test("keeps the current launcher when the isolated copy does not start", async () => {
		const source = "#!/usr/bin/env bun\nprocess.exit(3);\n";
		const launcher = await installLauncher("broken", source);
		expect(await isolateInstalledLauncher(launcher)).toBe("failed");
		expect(await Bun.file(launcher).text()).toBe(source);
		expect(await fs.readdir(path.dirname(launcher))).toEqual(["skc.js"]);
	});

	test.skipIf(process.getuid?.() === 0)(
		"says so when the install is read-only",
		async () => {
			const launcher = await installLauncher("read-only");
			const run = async () => {
				const child = Bun.spawn([launcher, "--version"], {
					cwd: root,
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stdout, stderr] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				return {
					exitCode: await child.exited,
					stdout: stdout.trim(),
					warned: stderr.includes("could not protect its launcher"),
				};
			};
			await fs.chmod(path.dirname(launcher), 0o555);
			try {
				expect(await run()).toEqual({ exitCode: 0, stdout: `skc/${VERSION}`, warned: true });
			} finally {
				await fs.chmod(path.dirname(launcher), 0o755);
			}
			expect(await run()).toEqual({ exitCode: 0, stdout: `skc/${VERSION}`, warned: false });
		},
		60_000,
	);

	test.skipIf(process.platform !== "darwin")(
		"is protected when macOS malloc logging makes skc restart itself",
		async () => {
			const launcher = await installLauncher("malloc");
			const child = Bun.spawn([launcher, "--version"], {
				cwd: root,
				env: { ...process.env, MallocStackLogging: "0" },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
			});
			expect((await new Response(child.stdout).text()).trim()).toBe(`skc/${VERSION}`);
			expect((await Bun.file(launcher).text()).startsWith("#!/usr/bin/env -S bun --no-env-file")).toBe(true);
		},
		60_000,
	);

	test("never rewrites a source checkout", async () => {
		const checkout = path.join(packageRoot, "bin", "skc.js");
		const before = await Bun.file(checkout).text();
		expect(await isolateInstalledLauncher(checkout)).toBe("unneeded");
		expect(await Bun.file(checkout).text()).toBe(before);
	});
});
