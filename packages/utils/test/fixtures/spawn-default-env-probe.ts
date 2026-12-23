// Prints which of the names given as arguments a child receives, for each way of
// starting one without an `env` option. The import order matters: the native
// functions have to be captured before the env module loads.
import * as childProcess from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import { nativeSpawn, nativeSpawnSync } from "./native-spawn";
import "../../src/env";

const names = process.argv.slice(2);
const [file, ...args] = [process.execPath, "--no-env-file", path.join(import.meta.dir, "print-env.ts"), ...names];
const cmd = [file, ...args];
const stdoutOf = (child: { stdout: ReadableStream<Uint8Array> }): Promise<string> => new Response(child.stdout).text();

process.env.SET_AFTER_LOAD = "late";
const reads = {
	nativeSpawn: await stdoutOf(nativeSpawn(cmd, { stdout: "pipe" })),
	nativeSpawnSync: nativeSpawnSync(cmd).stdout.toString(),
	spawn: await stdoutOf(Bun.spawn(cmd, { stdout: "pipe" })),
	spawnWithoutOptions: await stdoutOf(Bun.spawn(cmd)),
	spawnObject: await stdoutOf(Bun.spawn({ cmd, stdout: "pipe" })),
	spawnUndefinedEnv: await stdoutOf(Bun.spawn(cmd, { env: undefined, stdout: "pipe" })),
	spawnSync: Bun.spawnSync(cmd).stdout.toString(),
	spawnSyncObject: Bun.spawnSync({ cmd }).stdout.toString(),
	execFileSync: childProcess.execFileSync(file, args, { encoding: "utf8" }),
	childSpawnSync: childProcess.spawnSync(file, args, { encoding: "utf8" }).stdout,
	execFile: (await promisify(childProcess.execFile)(file, args)).stdout,
	shell: await Bun.$`${cmd}`.quiet().text(),
	explicitSpawn: await stdoutOf(Bun.spawn(cmd, { env: { [names[0]]: "explicit" }, stdout: "pipe" })),
	explicitSpawnSync: Bun.spawnSync({ cmd, env: { [names[0]]: "explicit" } }).stdout.toString(),
};
// Options other than `env` have to arrive unchanged.
const passthrough = Bun.spawnSync(
	[file, "-e", "process.stdout.write(process.cwd() + '|' + (await Bun.stdin.text()))"],
	{
		cwd: import.meta.dir,
		stdin: Buffer.from("input"),
		stdout: "pipe",
		stderr: "ignore",
	},
);
console.log(
	JSON.stringify({
		replaced: Bun.spawn !== nativeSpawn || Bun.spawnSync !== nativeSpawnSync,
		reads: Object.fromEntries(Object.entries(reads).map(([form, stdout]) => [form, JSON.parse(stdout)])),
		passthrough: passthrough.stdout.toString() === `${import.meta.dir}|input`,
	}),
);
