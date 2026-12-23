import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const BRIDGE = path.resolve(import.meta.dir, "../src/config/telegram-env-bridge.ts");
const AUTOSTART = path.resolve(import.meta.dir, "../src/config/telegram-autostart.ts");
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
});
