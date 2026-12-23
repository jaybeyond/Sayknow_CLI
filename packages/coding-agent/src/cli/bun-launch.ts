/**
 * Keeps the working directory from choosing code that runs inside skc.
 *
 * Bun reads `bunfig.toml` (including `preload`) and `.env` from the working
 * directory before the first line of a script runs, so skc cannot defend itself
 * from JavaScript: the flags must be on the command line. Compiled binaries are
 * built with the matching `--no-compile-autoload-*` flags.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { APP_NAME, VERSION } from "@sayknow-cli/utils/dirs";

/** Bun flags for running an skc source entry from an untrusted working directory. */
export const BUN_ISOLATION_ARGS: readonly string[] = [
	"--no-env-file",
	`--config=${path.resolve(import.meta.dir, "../sdk/broker/internal-source.bunfig.toml")}`,
];

const PUBLISHED_SHEBANG = "#!/usr/bin/env bun\n";
const ISOLATED_SHEBANG = "#!/usr/bin/env -S bun --no-env-file --config=/dev/null\n";

/**
 * - `isolated`: the launcher now carries the isolation flags
 * - `unneeded`: this is not an installed launcher that lacks them
 * - `failed`: it lacks them and could not be replaced, so the working directory can still run code
 */
export type LauncherIsolation = "isolated" | "unneeded" | "failed";

/** True when Bun may have loaded the working directory's configuration into this process. */
export function isUnisolatedLauncher(
	entry: string | undefined = process.argv[1],
	execArgv: readonly string[] = process.execArgv,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return (
		platform !== "win32" &&
		entry !== undefined &&
		path.basename(entry).startsWith("skc") &&
		!execArgv.some(arg => arg.startsWith("--config="))
	);
}

/**
 * Give the installed `skc` launcher the isolation flags.
 *
 * They cannot ship in the package: Bun's Windows shim does not understand
 * `env -S` in the Bun versions we support, and one file serves every platform.
 * The replacement is started once and must report this version before it takes
 * over, so a system without `env -S` keeps the launcher that works there.
 */
export async function isolateInstalledLauncher(entry: string): Promise<LauncherIsolation> {
	let candidate: string | undefined;
	let installed = false;
	try {
		const launcher = await fs.realpath(entry);
		// A source checkout is the maintainer's tree; only installed copies are changed.
		if (!launcher.split(path.sep).includes("node_modules")) return "unneeded";
		const source = await Bun.file(launcher).text();
		if (!source.startsWith(PUBLISHED_SHEBANG)) return "unneeded";
		installed = true;
		const { mode } = await fs.stat(launcher);
		// Same directory, so the package import resolves and the rename is atomic.
		candidate = path.join(path.dirname(launcher), `.skc-${process.pid}.js`);
		await fs.writeFile(candidate, ISOLATED_SHEBANG + source.slice(PUBLISHED_SHEBANG.length), { flag: "wx" });
		await fs.chmod(candidate, mode);
		const probe = Bun.spawn([candidate, "--version"], {
			cwd: path.parse(launcher).root,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: 15_000,
		});
		const output = await new Response(probe.stdout).text();
		if ((await probe.exited) !== 0 || output.trim() !== `${APP_NAME}/${VERSION}`) return "failed";
		await fs.rename(candidate, launcher);
		candidate = undefined;
		return "isolated";
	} catch {
		// Read-only installs and systems without `env -S` keep their current launcher.
		return installed ? "failed" : "unneeded";
	} finally {
		if (candidate) await fs.rm(candidate, { force: true });
	}
}
