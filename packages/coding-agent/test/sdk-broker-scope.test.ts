import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withFileLock } from "../src/config/file-lock";
import { Settings } from "../src/config/settings";
import { Broker } from "../src/sdk/broker/broker";
import {
	brokerOwnerGone,
	brokerRoot,
	removeAbandonedScope,
	unscopedEnvironment,
	watchBrokerOwner,
} from "../src/sdk/broker/scope";
import { ChatDaemonController } from "../src/sdk/bus/chat-daemon-control";
import { spawnTelegramDaemonOwner } from "../src/sdk/bus/telegram-daemon";
import { SdkClient } from "../src/sdk/client";
import { readSdkBrokerDiscovery } from "../src/sdk/client/discovery";

const roots: string[] = [];
const useScope = (scope?: string, owner?: string) => {
	for (const [name, value] of [
		["SKC_BROKER_SCOPE", scope],
		["SKC_BROKER_OWNER_PID", owner],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
};
afterEach(async () => {
	useScope();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

/** An agent directory holding a login and one scope's broker file. */
async function agentDirWithScope(): Promise<{ agentDir: string; login: string; scopeFile: string }> {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-broker-scope-"));
	roots.push(agentDir);
	const login = path.join(agentDir, "auth.json");
	const scopeFile = path.join(agentDir, "sdk", "scopes", "app-1", "sdk", "broker.json");
	await fs.mkdir(path.dirname(scopeFile), { recursive: true });
	await fs.writeFile(login, "{}");
	await fs.writeFile(scopeFile, "{}");
	return { agentDir, login, scopeFile };
}

const exists = (file: string) =>
	fs.stat(file).then(
		() => true,
		() => false,
	);

async function exitedPid(): Promise<string> {
	const child = Bun.spawn(["true"]);
	await child.exited;
	return String(child.pid);
}

describe("broker scope", () => {
	it("keeps the shared location without a scope and rejects names that could escape it", () => {
		expect(brokerRoot("/a", {})).toBe("/a");
		expect(brokerRoot("/a", { SKC_BROKER_SCOPE: "app-1" })).toBe(path.join("/a", "sdk", "scopes", "app-1"));
		for (const scope of ["..", "../x", "a/b", "/abs", "A", "."])
			expect(() => brokerRoot("/a", { SKC_BROKER_SCOPE: scope })).toThrow();
	});

	it("never deletes the agent directory when an owner is set without a scope", async () => {
		const { agentDir, login, scopeFile } = await agentDirWithScope();
		await removeAbandonedScope(agentDir, { SKC_BROKER_OWNER_PID: await exitedPid() });
		expect(await exists(login)).toBe(true);
		expect(await exists(scopeFile)).toBe(true);
	});

	it("deletes only its own scope, and only after the owner exited", async () => {
		const { agentDir, login, scopeFile } = await agentDirWithScope();
		await removeAbandonedScope(agentDir, { SKC_BROKER_SCOPE: "app-1" });
		await removeAbandonedScope(agentDir, { SKC_BROKER_SCOPE: "app-1", SKC_BROKER_OWNER_PID: String(process.pid) });
		expect(await exists(scopeFile)).toBe(true);
		await removeAbandonedScope(agentDir, { SKC_BROKER_SCOPE: "app-1", SKC_BROKER_OWNER_PID: await exitedPid() });
		expect(await exists(scopeFile)).toBe(false);
		expect(await exists(login)).toBe(true);
	});

	it("takes its scope along when it stops after its app, unless another broker holds it by then", async () => {
		const { agentDir, login, scopeFile } = await agentDirWithScope();
		useScope("app-1", await exitedPid());
		const scopes = path.join(agentDir, "sdk", "scopes");
		const broker = new Broker({ agentDir });
		await broker.start();
		await broker.stop();
		expect(await fs.readdir(scopes)).toEqual([]);
		expect(await exists(login)).toBe(true);

		const replaced = new Broker({ agentDir });
		await replaced.start();
		const record = path.join(path.dirname(scopeFile), "broker.lock", "owner.json");
		await fs.writeFile(record, JSON.stringify({ version: 1, ownerId: "successor", pid: process.pid }));
		await replaced.stop();
		expect(await exists(record)).toBe(true);
	});

	it("leaves a successor its lock even when deleting the retired files fails", async () => {
		const { agentDir, scopeFile } = await agentDirWithScope();
		useScope("app-1", await exitedPid());
		const broker = new Broker({ agentDir });
		await broker.start();
		const record = path.join(path.dirname(scopeFile), "broker.lock", "owner.json");
		const rm = spyOn(fs, "rm").mockImplementationOnce(async () => {
			await fs.mkdir(path.dirname(record), { recursive: true });
			await fs.writeFile(record, JSON.stringify({ version: 1, ownerId: "successor", pid: process.pid }));
			throw new Error("EACCES");
		});
		try {
			await broker.stop();
			expect(rm).toHaveBeenCalledTimes(1);
			expect(await exists(record)).toBe(true);
		} finally {
			rm.mockRestore();
		}
	});

	it("starts even if the directory vanishes again while it is being made", async () => {
		const { agentDir } = await agentDirWithScope();
		useScope("app-3");
		const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
		const mkdir = spyOn(fs, "mkdir").mockRejectedValueOnce(gone).mockRejectedValueOnce(gone);
		const broker = new Broker({ agentDir });
		try {
			await broker.start();
			expect(broker.ownsDiscovery).toBe(true);
		} finally {
			mkdir.mockRestore();
			await broker.stop();
		}
	});

	it("leaves a successor its files however closely it follows", async () => {
		const { agentDir, scopeFile } = await agentDirWithScope();
		useScope("app-1", await exitedPid());
		let broker = new Broker({ agentDir });
		await broker.start();
		try {
			for (let round = 0; round < 5; round++) {
				const stopped = broker.stop();
				broker = new Broker({ agentDir });
				await Bun.sleep(round);
				let found = await broker.start();
				await stopped;
				// It may have joined the old broker just before that one unpublished itself.
				if (!broker.ownsDiscovery) found = await broker.start();
				expect(broker.ownsDiscovery).toBe(true);
				expect(JSON.parse(await fs.readFile(scopeFile, "utf8")).url).toBe(found.url);
				expect(await exists(path.join(path.dirname(scopeFile), "broker.lock", "owner.json"))).toBe(true);
			}
		} finally {
			await broker.stop();
		}
	});

	it("reports the owner's exit once, and only its exit", async () => {
		let gone = 0;
		useScope("app-1", String(process.pid));
		watchBrokerOwner(() => gone++, 5);
		await Bun.sleep(50);
		expect(gone).toBe(0);
		useScope("app-1", await exitedPid());
		await Bun.sleep(100);
		expect(gone).toBe(1);
	});

	it("runs a broker per scope, each with its own files", async () => {
		const { agentDir } = await agentDirWithScope();
		const brokers: Array<{ scope: string | undefined; broker: Broker }> = [];
		try {
			for (const scope of [undefined, "app-1", "app-2"]) {
				useScope(scope);
				const broker = new Broker({ agentDir });
				await broker.start();
				brokers.push({ scope, broker });
				await broker.handleRequest("session.close", { sessionId: "shared" }, "close-shared");
			}
			for (const { scope, broker } of brokers) {
				useScope(scope);
				expect(broker.ownsDiscovery).toBe(true);
				expect((await readSdkBrokerDiscovery(agentDir))?.url).toBe(broker.discovery!.url);
				const files = path.join(brokerRoot(agentDir), "sdk");
				for (const file of ["broker.json", "broker.lock", "lifecycle-ledger.jsonl"])
					expect(await exists(path.join(files, file))).toBe(true);
			}
			expect(new Set(brokers.map(({ broker }) => broker.discovery?.url)).size).toBe(3);
		} finally {
			for (const { scope, broker } of brokers) {
				useScope(scope);
				await broker.stop();
			}
		}
	});

	it("does not tie the shared notification daemons to one app", async () => {
		const { agentDir } = await agentDirWithScope();
		const settings = Settings.isolated({
			"notifications.enabled": true,

			"notifications.discord.botToken": "discord-token",
			"notifications.discord.applicationId": "app",
			"notifications.discord.guildId": "guild",
			"notifications.discord.parentChannelId": "parent",
			"notifications.telegram.botToken": "123456:secret-token",
			"notifications.telegram.chatId": "42",
		});
		settings.getAgentDir = () => agentDir;
		useScope("app-1", String(process.pid));
		const environments: NodeJS.ProcessEnv[] = [];
		const spawn = (_command: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
			environments.push(opts.env);
			return { unref() {} };
		};
		await new ChatDaemonController(settings, "discord", { spawn, spawnReadyTimeoutMs: 1 }).ensure().catch(() => {});
		await spawnTelegramDaemonOwner({ settings, tokenFingerprint: "token", chatId: "42" }, { spawn });
		expect(environments).toHaveLength(2);
		for (const env of environments) {
			expect(env.PATH).toBe(process.env.PATH);
			expect(env.SKC_BROKER_SCOPE).toBeUndefined();
			expect(env.SKC_BROKER_OWNER_PID).toBeUndefined();
		}
	});

	it("does not treat a malformed owner as gone", () => {
		for (const pid of ["", "0", "-1", "abc", "1.5"])
			expect(brokerOwnerGone({ SKC_BROKER_OWNER_PID: pid })).toBe(false);
	});

	it("drops both variables for daemons every scope shares", () => {
		expect(unscopedEnvironment({ PATH: "/bin", SKC_BROKER_SCOPE: "a", SKC_BROKER_OWNER_PID: "1" })).toEqual({
			PATH: "/bin",
		});
	});

	// The code is what the operation itself answers when given nothing but an unknown id: proof that it ran.
	describe.each([
		["session.close", "not_found"],
		["session.resume", "invalid_input"],
		["session.delete", "invalid_input"],
	])("%s of a session another scope is busy with", (operation, ran) => {
		/** Holds the session's lock as another scope's broker would, until `release`. */
		async function busySession(sessionLockWaitMs?: number) {
			const { agentDir } = await agentDirWithScope();
			const target = createHash("sha256")
				.update(JSON.stringify({ sessionId: "shared" }))
				.digest("hex");
			const broker = new Broker({ agentDir, sessionLockWaitMs });
			await broker.start();
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const other = withFileLock(path.join(agentDir, "sdk", "session-locks", target), async () => {
				held.resolve();
				await release.promise;
			});
			await held.promise;
			const request = broker.handleRequest(operation, { sessionId: "shared" }, "same-session");
			return { broker, request, release: release.resolve, other };
		}

		it("waits its turn", async () => {
			const { broker, request, release, other } = await busySession();
			try {
				expect(await Promise.race([request.then(() => "ran"), Bun.sleep(300).then(() => "waiting")])).toBe(
					"waiting",
				);
				release();
				await other;
				expect(await request).toMatchObject({ ok: false, error: { code: ran } });
			} finally {
				release();
				await other;
				await broker.stop();
			}
		});

		it("gives up with an answer instead of running beside it", async () => {
			const { broker, request, release, other } = await busySession(200);
			try {
				expect(await request).toMatchObject({ ok: false, error: { code: "live_session" } });
				release();
				await other;
				// ACP reuses one key per session, so the refusal must not be what every retry gets.
				const retried = await broker.handleRequest(operation, { sessionId: "shared" }, "same-session");
				expect(retried).toMatchObject({ ok: false, error: { code: ran } });
			} finally {
				release();
				await other;
				await broker.stop();
			}
		});

		it("answers a client before that client gives up", async () => {
			const { broker, request, release, other } = await busySession();
			const { url, token } = broker.discovery!;
			const client = await SdkClient.connect(url, token, { reconnectAttempts: 0 });
			try {
				await expect(
					client.global(operation, { sessionId: "shared" }, { idempotencyKey: "from-client" }),
				).rejects.toMatchObject({ code: "live_session" });
			} finally {
				await client.close();
				release();
				await Promise.all([other, request]);
				await broker.stop();
			}
		}, 20_000);

		it("does not start once the broker is stopping, and stops soon", async () => {
			const { broker, request, release, other } = await busySession();
			const queued = broker.handleRequest(operation, { sessionId: "shared" }, "queued-session");
			// Let the first request reach the lock.
			await Bun.sleep(150);
			const started = Date.now();
			const stopped = broker.stop();
			release();
			await other;
			expect(await request).toMatchObject({ ok: false, error: { code: "broker_restarting" } });
			expect(await queued).toMatchObject({ ok: false, error: { code: "broker_restarting" } });
			await stopped;
			expect(Date.now() - started).toBeLessThan(3_000);
		});

		it("still tries once when told not to wait", async () => {
			const { agentDir } = await agentDirWithScope();
			const broker = new Broker({ agentDir, sessionLockWaitMs: 0 });
			await broker.start();
			try {
				const response = await broker.handleRequest(operation, { sessionId: "shared" }, "free-session");
				expect(response).toMatchObject({ ok: false, error: { code: ran } });
			} finally {
				await broker.stop();
			}
		});
	});
});
