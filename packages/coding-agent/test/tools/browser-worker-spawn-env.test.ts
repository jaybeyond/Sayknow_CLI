import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@sayknow-cli/utils";

const PROBE = path.join(import.meta.dir, "..", "fixtures", "browser-worker-spawn-env-probe.ts");
const tempDirs: TempDir[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) dir.removeSync();
});

describe("children started by code in the browser tab worker", () => {
	it("get no name the project .env may not set, and keep the shell's", async () => {
		const project = TempDir.createSync("@skc-browser-worker-env-");
		tempDirs.push(project);
		await Bun.write(path.join(project.path(), ".env"), "GIT_PROBE_MARK=project\n");
		const env: Record<string, string> = {};
		for (const [name, value] of Object.entries(process.env)) {
			if (value !== undefined && !name.startsWith("GIT_")) env[name] = value;
		}
		const child = Bun.spawn([process.execPath, PROBE], {
			cwd: project.path(),
			env: {
				...env,
				HOME: project.path(),
				SKC_CODING_AGENT_DIR: path.join(project.path(), "agent"),
				GIT_SHELL_MARK: "shell",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect(JSON.parse(stdout)).toEqual({
			spawn: [null, "shell"],
			spawnSync: [null, "shell"],
			execSync: [null, "shell"],
			explicit: ["explicit", null],
		});
	}, 30_000);
});
