// Prints what children receive when code in the browser tab worker starts them without
// `env`. Spawned with a controlled cwd so the caller can plant a project `.env`.
import { execSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort } from "node:worker_threads";

const PRINT = "console.log(JSON.stringify([process.env.GIT_PROBE_MARK ?? null, process.env.GIT_SHELL_MARK ?? null]))";

if (isMainThread) {
	await import("@sayknow-cli/utils/env");
	const worker = new Worker(pathToFileURL(import.meta.path).href, { type: "module" });
	const { promise, resolve, reject } = Promise.withResolvers<unknown>();
	worker.onmessage = event => resolve(event.data);
	worker.onerror = event => reject(new Error(event.message));
	console.log(JSON.stringify(await promise));
	process.exit(0);
} else {
	await import("../../src/tools/browser/tab-worker-entry");
	const cmd = [process.execPath, "--no-env-file", "-e", PRINT];
	parentPort?.postMessage({
		spawn: JSON.parse(await new Response(Bun.spawn(cmd).stdout).text()),
		spawnSync: JSON.parse(Bun.spawnSync(cmd).stdout.toString()),
		execSync: JSON.parse(execSync(cmd.map(part => `"${part}"`).join(" "), { encoding: "utf8" })),
		explicit: JSON.parse(Bun.spawnSync(cmd, { env: { GIT_PROBE_MARK: "explicit" } }).stdout.toString()),
	});
}
