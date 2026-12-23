// Prints the names given as arguments as the env module leaves them, and as a child
// started without an `env` option receives them. Spawned with a controlled cwd so the
// caller can plant a project `.env`.
import * as path from "node:path";
import { $env } from "../../src/env";

const names = process.argv.slice(2);
const read = (env: Record<string, string | undefined>) =>
	Object.fromEntries(names.map(name => [name, env[name] ?? null]));
const child = Bun.spawnSync([process.execPath, "--no-env-file", path.join(import.meta.dir, "print-env.ts"), ...names]);
if (child.exitCode !== 0) throw new Error(`child failed: ${child.stderr.toString()}`);
console.log(
	JSON.stringify({
		process: read(process.env),
		bun: read(Bun.env),
		merged: read($env),
		child: JSON.parse(child.stdout.toString()),
	}),
);
