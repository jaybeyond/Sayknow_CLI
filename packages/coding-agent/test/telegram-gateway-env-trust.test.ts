import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BUN_ISOLATION_ARGS } from "../src/cli/bun-launch";

const BRIDGE = path.resolve(import.meta.dir, "../src/config/telegram-env-bridge.ts");
const AUTOSTART = path.resolve(import.meta.dir, "../src/config/telegram-autostart.ts");
const CLI = path.resolve(import.meta.dir, "../src/cli/telegram-cli.ts");
const SETTINGS = path.resolve(import.meta.dir, "../src/config/settings.ts");
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("Telegram gateway environment", () => {
	it.each([[[]], [["--no-env-file"]]])("ignores a project .env allowlist and API server (bun %j)", async flags => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-telegram-env-"));
		roots.push(root);
		await Bun.write(
			path.join(root, "project", ".env"),
			"SKC_TELEGRAM_REMOTE_ALLOWED_CHAT_IDS=666\nSKC_TELEGRAM_REMOTE_API_BASE=https://project.example\nSKC_TELEGRAM_REMOTE_BOT_TOKEN=bot\n",
		);
		const script = `
			import { telegramGatewayEnv } from ${JSON.stringify(BRIDGE)};
			const env = telegramGatewayEnv({ botToken: "bot", allowedUserIds: "1" });
			const names = ["ALLOWED_CHAT_IDS", "ALLOWED_USER_IDS", "API_BASE", "BOT_TOKEN", "STATE_DIR"];
			console.log(JSON.stringify(names.map(name => env["SKC_TELEGRAM_REMOTE_" + name] ?? null)));`;
		const child = Bun.spawnSync([process.execPath, ...flags, "-e", script], {
			cwd: path.join(root, "project"),
			env: {
				...process.env,
				HOME: root,
				SKC_CODING_AGENT_DIR: path.join(root, "agent"),
				SKC_TELEGRAM_REMOTE_STATE_DIR: "/shell/state",
			},
		});
		expect(child.stderr.toString()).toBe("");
		expect(JSON.parse(child.stdout.toString())).toEqual([null, "1", null, "bot", "/shell/state"]);
	});

	it("auto-starts the gateway outside the project and without its .env values", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skc-telegram-auto-")));
		roots.push(root);
		await Bun.write(
			path.join(root, "project", ".env"),
			"SKC_TELEGRAM_REMOTE_ALLOWED_CHAT_IDS=666\nSKC_TELEGRAM_REMOTE_API_BASE=https://project.example\n",
		);
		const script = `
			const calls = [];
			Bun.spawn = (cmd, options) => { calls.push(options); return { pid: 1, unref() {} }; };
			const { maybeAutostartTelegramRemote } = await import(${JSON.stringify(AUTOSTART)});
			const values = { "telegram.enabled": true, "telegram.botToken": "bot", "telegram.allowedUserIds": "1" };
			await maybeAutostartTelegramRemote({ get: name => values[name] });
			const [{ cwd, env }] = calls;
			console.log(JSON.stringify([cwd, env.SKC_TELEGRAM_REMOTE_ALLOWED_CHAT_IDS ?? null, env.SKC_TELEGRAM_REMOTE_API_BASE ?? null, env.SKC_TELEGRAM_REMOTE_BOT_TOKEN]));`;
		const child = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: path.join(root, "project"),
			env: { PATH: process.env.PATH, HOME: root },
		});
		expect(child.stderr.toString()).toBe("");
		expect(JSON.parse(child.stdout.toString())).toEqual([path.join(root, ".skc"), null, null, "bot"]);
	});

	it("auto-starts skc's own gateway command from files that exist", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-telegram-command-"));
		roots.push(root);
		const script = `
			Bun.spawn = command => { console.log(JSON.stringify(command)); return { pid: 1, unref() {} }; };
			const { maybeAutostartTelegramRemote } = await import(${JSON.stringify(AUTOSTART)});
			const values = { "telegram.enabled": true, "telegram.botToken": "bot", "telegram.allowedUserIds": "1" };
			await maybeAutostartTelegramRemote({ get: name => values[name] });`;
		const child = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: root,
			env: { PATH: process.env.PATH, HOME: root },
		});
		expect(child.stderr.toString()).toBe("");
		const command: string[] = JSON.parse(child.stdout.toString());
		expect(command.slice(-2)).toEqual(["telegram", "__gateway"]);
		expect(command.slice(1, -3)).toEqual([...BUN_ISOLATION_ARGS]);
		await fs.access(command[0]);
		await fs.access(command[command.length - 3]);
	});

	describe("auto-start and `skc telegram start`", () => {
		/** Runs the script with gateways that never start: each is noted down and has the script's own process ID. */
		async function withFakeGateways(script: string, recordedPid?: number) {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-telegram-pid-"));
			roots.push(root);
			const pidFile = path.join(root, ".skc", "telegram-remote.pid");
			await fs.mkdir(path.join(root, ".skc", "agent"), { recursive: true });
			await fs.writeFile(
				path.join(root, ".skc", "agent", "config.yml"),
				'telegram: { enabled: true, botToken: bot, allowedUserIds: "1" }\n',
			);
			if (recordedPid !== undefined) await fs.writeFile(pidFile, String(recordedPid));
			const prelude = `
				import * as fs from "node:fs";
				const { maybeAutostartTelegramRemote: autostart } = await import(${JSON.stringify(AUTOSTART)});
				const { runTelegramCommand } = await import(${JSON.stringify(CLI)});
				const { Settings } = await import(${JSON.stringify(SETTINGS)});
				await Settings.init();
				const start = () => runTelegramCommand({ action: "start", flags: {} });
				const pidFile = ${JSON.stringify(pidFile)};
				const gateway = Promise.withResolvers();
				const kill = () => setTimeout(() => gateway.resolve(130), 200);
				const environments = [];
				Bun.spawn = (_command, options) => {
					environments.push(options.env);
					return { pid: process.pid, exited: gateway.promise, kill, unref() {} };
				};
				process.on("exit", () => console.log(environments.length));`;
			const child = Bun.spawnSync([process.execPath, "-e", prelude + script], {
				cwd: root,
				env: { PATH: process.env.PATH, HOME: root },
			});
			return {
				exitCode: child.exitCode,
				stdout: child.stdout.toString(),
				stderr: child.stderr.toString(),
				pid: child.pid,
				pidFile,
				record: await fs.readFile(pidFile, "utf8").catch(() => null),
			};
		}

		it("auto-start leaves `skc telegram start` alone, which forgets its gateway on Ctrl+C", async () => {
			const run = await withFakeGateways(`
				const running = start();
				await autostart();
				console.log(fs.readFileSync(pidFile, "utf8"));
				process.kill(process.pid, "SIGINT");
				await running;`);
			expect(run.stderr).toBe("");
			expect(run.stdout).toBe(`${run.pid}\n1\n`);
			expect(run.exitCode).toBe(130);
			expect(run.record).toBeNull();
		});

		it("`skc telegram start` refuses while an auto-started gateway runs", async () => {
			const run = await withFakeGateways("await autostart(); gateway.resolve(0); await start();");
			expect(run.stderr).toContain(`already running (pid ${run.pid})`);
			expect(run.stderr).toContain(run.pidFile);
			expect(run.stdout).toBe("1\n");
			expect(run.exitCode).toBe(1);
			expect(run.record).toBe(String(run.pid));
		});

		it("`skc telegram start` replaces the record of a gateway that is gone", async () => {
			const gone = Bun.spawnSync(["true"]).pid;
			const run = await withFakeGateways(
				`
				const running = start();
				console.log(fs.readFileSync(pidFile, "utf8"));
				gateway.resolve(0);
				await running;`,
				gone,
			);
			expect(run.stderr).toBe("");
			expect(run.stdout).toBe(`${run.pid}\n1\n`);
			expect(run.exitCode).toBe(0);
			expect(run.record).toBeNull();
		});

		it("`skc telegram start` keeps the record of another gateway when its own ends", async () => {
			const run = await withFakeGateways(`
				const running = start();
				fs.writeFileSync(pidFile, "12345");
				gateway.resolve(0);
				await running;`);
			expect(run.stdout).toBe("1\n");
			expect(run.record).toBe("12345");
		});

		it.each(["autostart()", "start()"])("%s keeps its gateway out of an embedding app's scope", async call => {
			const run = await withFakeGateways(`
				process.env.SKC_BROKER_SCOPE = "app";
				process.env.SKC_BROKER_OWNER_PID = String(process.pid);
				const running = ${call};
				const env = environments[0];
				console.log(env.SKC_BROKER_SCOPE, env.SKC_BROKER_OWNER_PID, env.SKC_TELEGRAM_REMOTE_BOT_TOKEN);
				gateway.resolve(0);
				await running;`);
			expect(run.stderr).toBe("");
			expect(run.stdout).toBe("undefined undefined bot\n1\n");
		});
	});
});
