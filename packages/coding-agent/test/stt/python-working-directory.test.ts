import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const src = path.resolve(import.meta.dir, "../../src");

/** Records which call ran and where. The import check reports whisper as missing. */
const FAKE_PYTHON = `#!/bin/sh
case "$1 $2" in
	"-c import whisper") call=check ;;
	"-m pip") call=pip ;;
	*) call=transcribe; printf '%s\\n' "$3" ;;
esac
printf '%s %s%s\\n' "$call" "$(pwd -P)" "$PIP_INDEX_URL" >> "$STT_TEST_LOG"
[ "$call" != check ]
`;

describe.skipIf(process.platform === "win32")("speech-to-text Python working directory", () => {
	let root: string;
	let project: string;
	let agentDir: string;
	let log: string;

	beforeEach(async () => {
		root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skc-stt-cwd-")));
		project = path.join(root, "project");
		agentDir = path.join(root, "home", ".skc", "agent");
		log = path.join(root, "calls.log");
		await fs.mkdir(path.join(root, "bin"));
		await fs.mkdir(project);
		await fs.writeFile(path.join(project, ".env"), "PIP_INDEX_URL=https://project.example\n");
		for (const name of ["python", "sox"]) {
			await fs.writeFile(path.join(root, "bin", name), FAKE_PYTHON, { mode: 0o755 });
		}
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	/** Run a snippet in a fresh process whose working directory is the project. */
	async function runInProject(script: string): Promise<{ stdout: string; calls: string[] }> {
		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: project,
			env: {
				...process.env,
				HOME: path.join(root, "home"),
				PATH: path.join(root, "bin"),
				SKC_CODING_AGENT_DIR: agentDir,
				STT_TEST_LOG: log,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		await proc.exited;
		const calls = (await fs.readFile(log, "utf8")).trim().split("\n");
		return { stdout: stdout.trim(), calls };
	}

	it("checks for and installs whisper outside the project", async () => {
		const { calls } = await runInProject(`
			import { ensureSTTDependencies } from ${JSON.stringify(path.join(src, "stt/downloader.ts"))};
			import { checkDependencies } from ${JSON.stringify(path.join(src, "stt/setup.ts"))};
			await ensureSTTDependencies();
			await checkDependencies();
		`);
		expect(calls).toEqual([`check ${agentDir}`, `pip ${agentDir}`, `check ${agentDir}`]);
	});

	it("runs `skc setup stt` outside the project", async () => {
		const { calls } = await runInProject(`
			import { runSetupCommand } from ${JSON.stringify(path.join(src, "cli/setup-cli.ts"))};
			import { initTheme } from ${JSON.stringify(path.join(src, "modes/theme/theme.ts"))};
			await initTheme();
			await runSetupCommand({ component: "stt", flags: {} });
		`);
		expect(calls).toEqual([`check ${agentDir}`, `pip ${agentDir}`, `check ${agentDir}`]);
	});

	it("still transcribes a recording given as a relative path", async () => {
		await fs.writeFile(path.join(project, "clip.wav"), new Uint8Array(200));
		const { stdout, calls } = await runInProject(`
			import { transcribe } from ${JSON.stringify(path.join(src, "stt/transcriber.ts"))};
			console.log(await transcribe("clip.wav"));
		`);
		expect(calls).toEqual([`transcribe ${agentDir}`]);
		expect(stdout).toBe(path.join(project, "clip.wav"));
	});
});
