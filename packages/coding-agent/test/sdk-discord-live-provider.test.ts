import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@sayknow-cli/utils";
import { type DiscordGatewaySocket, DiscordLiveProvider } from "../src/sdk/bus/discord-live-provider";
import type { DiscordInboundEvent } from "../src/sdk/bus/discord-provider";

type Listener = (event: Event) => void;

class FakeSocket implements DiscordGatewaySocket {
	readyState = 1;
	closedWith: number | undefined;
	readonly sent: string[] = [];
	readonly listeners = new Map<string, Listener[]>();
	send(data: string): void {
		this.sent.push(data);
	}
	close(code = 1_000): void {
		this.readyState = 3;
		this.closedWith = code;
		this.emit("close", new CloseEvent("close", { code }));
	}
	addEventListener(type: "open" | "message" | "close" | "error", listener: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	emit(type: string, event: Event): void {
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
	message(frame: Record<string, unknown>): void {
		this.emit("message", new MessageEvent("message", { data: JSON.stringify(frame) }));
	}
}

function response(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function provider(
	requests: Array<{ path: string; init: RequestInit }>,
	sockets: FakeSocket[],
	sleeps: number[] = [],
	heartbeats: Array<() => void> = [],
): DiscordLiveProvider {
	return new DiscordLiveProvider({
		applicationId: "app",
		botToken: "discord-secret-token",
		apiBaseUrl: "https://discord.test/api",
		fetchImpl: async (input, init) => {
			requests.push({ path: String(input), init: init ?? {} });
			const path = String(input);
			if (path.endsWith("/users/@me")) return response({ id: "bot" });
			if (path.endsWith("/gateway/bot")) return response({ url: "wss://gateway.test" });
			if (path.includes("/threads/active"))
				return response({ threads: [{ id: "thread", parent_id: "parent", thread_metadata: { archived: false } }] });
			if (path.includes("archived/public")) return response({ threads: [] });
			if (path.includes("/messages?limit")) return response([]);
			if (path.endsWith("/channels/parent/messages")) return response({ id: "starter" });
			if (path.endsWith("/channels/parent/messages/starter/threads"))
				return response({ id: "thread", parent_id: "parent", thread_metadata: { archived: false } });
			if (path.includes("/interactions/")) return new Response(null, { status: 204 });
			if (path.includes("/messages")) return response({ id: "message" });
			return response({ id: "thread", parent_id: "parent", thread_metadata: { archived: false } });
		},
		WebSocketImpl: url => {
			expect(url).toBe("wss://gateway.test/?v=10&encoding=json");
			const socket = new FakeSocket();
			sockets.push(socket);
			return socket;
		},
		sleep: async milliseconds => {
			sleeps.push(milliseconds);
		},
		setIntervalImpl: callback => {
			heartbeats.push(callback);
			return { cancel() {} };
		},
		setTimeoutImpl: callback => {
			callback();
			return { cancel() {} };
		},
	});
}

beforeEach(() => {
	// Reconnect delays are spread out at random. Without that they are exact.
	spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("DiscordLiveProvider after a crash", () => {
	let dir: string;
	const sockets: FakeSocket[] = [];
	const urls: string[] = [];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-discord-session-"));
		sockets.length = 0;
		urls.length = 0;
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	const create = (applicationId = "app"): DiscordLiveProvider =>
		new DiscordLiveProvider({
			applicationId,
			botToken: "discord-secret-token",
			sessionFile: path.join(dir, "gateway-session.json"),
			fetchImpl: async input =>
				response(String(input).endsWith("/users/@me") ? { id: "bot" } : { url: "wss://gateway.test" }),
			WebSocketImpl: url => {
				urls.push(url);
				const socket = new FakeSocket();
				sockets.push(socket);
				return socket;
			},
			setIntervalImpl: () => ({ cancel() {} }),
		});
	const login = (socket: FakeSocket): void => {
		socket.message({ op: 10, d: { heartbeat_interval: 1 } });
		socket.message({
			op: 0,
			t: "READY",
			s: 1,
			d: { session_id: "session", resume_gateway_url: "wss://resume.test" },
		});
	};
	const command = (id: string, s: number): Record<string, unknown> => ({
		op: 0,
		t: "MESSAGE_CREATE",
		s,
		d: { id, guild_id: "guild", channel_id: "thread", author: { id: "member" }, content: "/sdk status" },
	});
	const savedSequence = async (): Promise<number | undefined> =>
		(
			await Bun.file(path.join(dir, "gateway-session.json"))
				.json()
				.catch(() => undefined)
		)?.sequence;
	const until = async (sequence: number | undefined): Promise<void> => {
		for (let i = 0; i < 200 && (await savedSequence()) !== sequence; i++) await Bun.sleep(5);
		expect(await savedSequence()).toBe(sequence);
	};

	test("asks Discord again for a command that was still being handled", async () => {
		const stuck = Promise.withResolvers<void>();
		const crashed = create();
		await crashed.start(async event => {
			if (event.id === "unfinished") await stuck.promise;
		});
		login(sockets[0]!);
		sockets[0]!.message(command("unfinished", 5));
		sockets[0]!.message(command("finished", 6));
		await until(4);

		// The first provider is never stopped, as after a crash.
		const next = create();
		await next.start(async () => {});
		expect(urls[1]).toBe("wss://resume.test/?v=10&encoding=json");
		sockets[1]!.message({ op: 10, d: { heartbeat_interval: 1 } });
		expect(sockets[1]!.sent.map(frame => JSON.parse(frame))).toContainEqual({
			op: 6,
			d: { token: "discord-secret-token", session_id: "session", seq: 4 },
		});
		expect(await Bun.file(path.join(dir, "gateway-session.json")).text()).not.toContain("discord-secret-token");
		stuck.resolve();
		await until(6);
	});

	test("starts a new session after a normal stop, for another bot, and once Discord has dropped the old one", async () => {
		const stopped = create();
		await stopped.start(async () => {});
		login(sockets[0]!);
		await until(1);
		const other = create("other-app");
		await other.start(async () => {});
		expect(urls[1]).toBe("wss://gateway.test/?v=10&encoding=json");

		sockets[0]!.message({ op: 9, d: false });
		await until(undefined);
		await stopped.stop();

		const again = create();
		await again.start(async () => {});
		login(sockets.at(-1)!);
		await until(1);
		await again.stop();
		expect(await savedSequence()).toBeUndefined();
	});
});

describe("DiscordLiveProvider protocol", () => {
	test("creates a generic-text-parent thread from a durable nonce starter message", async () => {
		const requests: Array<{ path: string; init: RequestInit }> = [];
		const sockets: FakeSocket[] = [];
		const live = provider(requests, sockets);
		await live.createThread({ guildId: "guild", parentId: "parent", name: "Session", nonce: "nonce" });
		const starter = requests.find(request => request.path === "https://discord.test/api/channels/parent/messages")!;
		const thread = requests.find(
			request => request.path === "https://discord.test/api/channels/parent/messages/starter/threads",
		)!;
		expect(new Headers(starter.init.headers).get("Authorization")).toBe("Bot discord-secret-token");
		expect(JSON.parse(String(starter.init.body))).toEqual({ content: "<!-- skc-thread-nonce:nonce -->" });
		expect(String(starter.init.body)).not.toContain("discord-secret-token");
		expect(JSON.parse(String(thread.init.body))).toEqual({ name: "Session", auto_archive_duration: 1_440 });
		expect(String(thread.init.body)).not.toContain('"message"');
		expect(requests.map(request => request.path)).not.toContain("https://discord.test/api/channels/parent/threads");
		expect(thread.init.method).toBe("POST");
	});

	test("reconciles an accepted uncertain create through its parent nonce without a duplicate thread", async () => {
		const sockets: FakeSocket[] = [];
		let threadCreated = false;
		let threadCreates = 0;
		let starterMessages = 0;
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			apiBaseUrl: "https://discord.test/api",
			fetchImpl: async input => {
				const path = String(input);
				if (path.endsWith("/channels/parent/messages?limit=100")) {
					return response(
						threadCreated
							? [
									{
										id: "starter",
										content: "<!-- skc-thread-nonce:nonce -->",
										thread: { id: "public-thread", thread_metadata: { archived: false } },
									},
								]
							: [],
					);
				}
				if (path.endsWith("/channels/parent/messages")) {
					starterMessages++;
					return response({ id: "starter" });
				}
				if (path.endsWith("/channels/parent/messages/starter/threads")) {
					threadCreates++;
					threadCreated = true;
					throw new Error("connection lost after Discord accepted the create");
				}
				return response({ threads: [] });
			},
			WebSocketImpl: () => new FakeSocket(),
		});
		await expect(
			live.createThread({ guildId: "guild", parentId: "parent", name: "Session", nonce: "nonce" }),
		).rejects.toThrow("connection lost");
		expect(
			await live.createThread({ guildId: "guild", parentId: "parent", name: "Session", nonce: "nonce" }),
		).toMatchObject({ id: "public-thread", parentId: "parent" });
		expect({ starterMessages, threadCreates }).toEqual({ starterMessages: 1, threadCreates: 1 });
		expect(sockets).toEqual([]);
	});

	test("serializes Discord select controls and maps selected gateway values", async () => {
		const requests: Array<{ path: string; init: RequestInit }> = [];
		const sockets: FakeSocket[] = [];
		const events: DiscordInboundEvent[] = [];
		const live = provider(requests, sockets);
		await live.postMessage({
			threadId: "thread",
			content: "Choose",
			components: [
				{ type: 1, components: [{ type: 3, customId: "skc:4:ask", options: [{ label: "Yes", value: "yes" }] }] },
			],
		});
		const payload = JSON.parse(String(requests[0]?.init.body)) as {
			components: Array<{ components: Array<{ custom_id: string; options: Array<{ value: string }> }> }>;
		};
		expect(payload.components[0]?.components[0]).toMatchObject({
			custom_id: "skc:4:ask",
			options: [{ value: "yes" }],
		});
		await live.start(async event => {
			events.push(event);
		});
		const socket = sockets[0]!;
		socket.message({ op: 10, d: { heartbeat_interval: 1 } });
		socket.message({
			op: 0,
			t: "INTERACTION_CREATE",
			s: 5,
			d: {
				id: "interaction",
				token: "interaction-token",
				guild_id: "guild",
				channel_id: "thread",
				channel: { parent_id: "parent" },
				member: { user: { id: "member" } },
				data: { custom_id: "skc:4:ask", values: ["yes"] },
			},
		});
		await Promise.resolve();
		expect(events[0]?.interaction).toEqual({
			id: "interaction",
			token: "interaction-token",
			customId: "skc:4:ask",
			value: "yes",
		});
		await live.stop();
	});

	test("defers accepted components through the unauthenticated interaction callback without leaking credentials", async () => {
		const requests: Array<{ path: string; init: RequestInit }> = [];
		const sockets: FakeSocket[] = [];
		const live = provider(requests, sockets);
		await live.deferInteraction({ id: "interaction", token: "interaction-callback-token" });
		const callback = requests[0]!;
		expect(callback.path).toBe(
			"https://discord.test/api/interactions/interaction/interaction-callback-token/callback",
		);
		expect(callback.init.method).toBe("POST");
		expect(callback.init.body).toBe(JSON.stringify({ type: 6 }));
		expect(new Headers(callback.init.headers).get("Authorization")).toBeNull();
		expect(JSON.stringify(callback.init)).not.toContain("discord-secret-token");
		expect(String(callback.init.body)).not.toContain("interaction-callback-token");
	});

	test("sends stable message nonces with Discord provider enforcement", async () => {
		const requests: Array<{ path: string; init: RequestInit }> = [];
		const sockets: FakeSocket[] = [];
		const live = provider(requests, sockets);
		await live.postMessage({ threadId: "thread", content: "durable", nonce: "skc-stable-nonce" });
		const post = requests.find(request => request.path === "https://discord.test/api/channels/thread/messages")!;
		expect(post.init.method).toBe("POST");
		expect(JSON.parse(String(post.init.body))).toEqual({
			content: "durable",
			nonce: "skc-stable-nonce",
			enforce_nonce: true,
		});
	});

	test("uses provider-enforced stable nonces after more than one hundred intervening messages", async () => {
		const requests: Array<{ path: string; init: RequestInit }> = [];
		const accepted = new Map<string, string>();
		let created = 0;
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			apiBaseUrl: "https://discord.test/api",
			fetchImpl: async (input, init) => {
				requests.push({ path: String(input), init: init ?? {} });
				const payload = JSON.parse(String(init?.body)) as { nonce?: string; enforce_nonce?: boolean };
				const existing =
					payload.nonce === undefined || !payload.enforce_nonce ? undefined : accepted.get(payload.nonce);
				if (existing) return response({ id: existing });
				const id = `message-${++created}`;
				if (payload.nonce !== undefined) accepted.set(payload.nonce, id);
				return response({ id });
			},
			WebSocketImpl: () => new FakeSocket(),
		});
		const first = await live.postMessage({ threadId: "thread", content: "durable", nonce: "skc-stable-nonce" });
		for (let index = 0; index < 101; index++)
			await live.postMessage({ threadId: "thread", content: `churn-${index}` });
		const retried = await live.postMessage({ threadId: "thread", content: "durable", nonce: "skc-stable-nonce" });
		expect(retried).toEqual(first);
		expect(created).toBe(102);
		expect(requests).toHaveLength(103);
		expect(requests.every(request => !request.path.includes("?limit=100"))).toBe(true);
	});
	test("finds an accepted post by its stable nonce for journal receipt reconstruction", async () => {
		const requests: Array<{ path: string; init: RequestInit }> = [];
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			apiBaseUrl: "https://discord.test/api",
			fetchImpl: async (input, init) => {
				requests.push({ path: String(input), init: init ?? {} });
				return response([{ id: "accepted-message", nonce: "skc-nonce" }]);
			},
			WebSocketImpl: () => new FakeSocket(),
		});
		expect(await live.findMessageByNonce({ threadId: "thread", nonce: "skc-nonce" })).toEqual({
			id: "accepted-message",
		});
		expect(await live.findMessageByNonce({ threadId: "thread", nonce: "other" })).toBeNull();
		expect(requests.map(request => request.path)).toEqual([
			"https://discord.test/api/channels/thread/messages?limit=100",
			"https://discord.test/api/channels/thread/messages?limit=100",
		]);
	});

	test("identifies, heartbeats, maps inbound events, reconnects, and stops cleanly", async () => {
		const requests: Array<{ path: string; init: RequestInit }> = [];
		const sockets: FakeSocket[] = [];
		const events: string[] = [];
		const live = provider(requests, sockets);
		await live.start(async event => {
			events.push(event.id);
		});
		const socket = sockets[0]!;
		socket.message({ op: 10, d: { heartbeat_interval: 1 } });
		expect(socket.sent.map(value => JSON.parse(value))).toContainEqual(
			expect.objectContaining({ op: 2, d: expect.objectContaining({ token: "discord-secret-token" }) }),
		);
		socket.message({
			op: 0,
			t: "MESSAGE_CREATE",
			s: 4,
			d: {
				id: "message",
				guild_id: "guild",
				channel_id: "thread",
				author: { id: "member", bot: false },
				content: "reply",
			},
		});
		socket.message({
			op: 0,
			t: "INTERACTION_CREATE",
			s: 5,
			d: {
				id: "interaction",
				token: "interaction-token",
				guild_id: "guild",
				channel_id: "thread",
				channel: { parent_id: "parent" },
				member: { user: { id: "member" } },
				data: { custom_id: "skc:1:ask", value: "yes" },
			},
		});
		await Promise.resolve();
		expect(events).toEqual(["message", "interaction"]);
		socket.close();
		expect(sockets).toHaveLength(2);
		await live.stop();
		expect(sockets[1]?.readyState).toBe(3);
		expect(requests.map(request => request.path).join("\n")).not.toContain("discord-secret-token");
	});

	test("bounds rate-limit retries without leaking its token in errors", async () => {
		let calls = 0;
		const sleeps: number[] = [];
		const limited = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			fetchImpl: async () => {
				calls++;
				return response({ retry_after: 0.01 }, 429);
			},
			sleep: async milliseconds => {
				sleeps.push(milliseconds);
			},
		});
		let error = "";
		try {
			await limited.postMessage({ threadId: "thread", content: "x" });
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		}
		expect(error).toBe("Discord API rate limit retry exhausted");
		expect(error).not.toContain("discord-secret-token");
		expect(calls).toBe(3);
		expect(sleeps).toEqual([10, 10]);
	});

	test("resets stopped state after startup failure so a later start can connect", async () => {
		let attempts = 0;
		const sockets: FakeSocket[] = [];
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			fetchImpl: async input => {
				attempts++;
				if (attempts === 1) throw new Error("temporary startup failure");
				return String(input).endsWith("/users/@me")
					? response({ id: "bot" })
					: response({ url: "wss://gateway.test" });
			},
			WebSocketImpl: () => {
				const socket = new FakeSocket();
				sockets.push(socket);
				return socket;
			},
		});
		await expect(live.start(async () => {})).rejects.toThrow("temporary startup failure");
		await live.start(async () => {});
		expect(sockets).toHaveLength(1);
		await live.stop();
	});

	test("non-resumable invalid session clears resume state and waits before identifying", async () => {
		const sockets: FakeSocket[] = [];
		const delays: number[] = [];
		let reconnect: (() => void) | undefined;
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			apiBaseUrl: "https://discord.test/api",
			fetchImpl: async input =>
				String(input).endsWith("/users/@me") ? response({ id: "bot" }) : response({ url: "wss://gateway.test" }),
			WebSocketImpl: () => {
				const socket = new FakeSocket();
				sockets.push(socket);
				return socket;
			},
			setTimeoutImpl: (callback, milliseconds) => {
				delays.push(milliseconds);
				reconnect = callback;
				return { cancel() {} };
			},
		});
		await live.start(async () => {});
		const first = sockets[0]!;
		first.message({ op: 10, d: { heartbeat_interval: 1 } });
		first.message({
			op: 0,
			t: "READY",
			s: 7,
			d: { session_id: "resume-me", resume_gateway_url: "wss://resume.test" },
		});
		first.message({ op: 9, d: false });
		expect(delays).toEqual([1_000]);
		expect(sockets).toHaveLength(1);
		reconnect?.();
		expect(sockets).toHaveLength(2);
		const second = sockets[1]!;
		second.message({ op: 10, d: { heartbeat_interval: 1 } });
		const frames = second.sent.map(value => JSON.parse(value) as { op: number });
		expect(frames).toContainEqual(expect.objectContaining({ op: 2 }));
		expect(frames).not.toContainEqual(expect.objectContaining({ op: 6 }));
		await live.stop();
	});

	test("resumable invalid session retains resume state and resumes after the retry delay", async () => {
		const sockets: FakeSocket[] = [];
		const delays: number[] = [];
		let reconnect: (() => void) | undefined;
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			apiBaseUrl: "https://discord.test/api",
			fetchImpl: async input =>
				String(input).endsWith("/users/@me") ? response({ id: "bot" }) : response({ url: "wss://gateway.test" }),
			WebSocketImpl: () => {
				const socket = new FakeSocket();
				sockets.push(socket);
				return socket;
			},
			setTimeoutImpl: (callback, milliseconds) => {
				delays.push(milliseconds);
				reconnect = callback;
				return { cancel() {} };
			},
		});
		await live.start(async () => {});
		const first = sockets[0]!;
		first.message({ op: 10, d: { heartbeat_interval: 1 } });
		first.message({
			op: 0,
			t: "READY",
			s: 7,
			d: { session_id: "resume-me", resume_gateway_url: "wss://resume.test" },
		});
		first.message({ op: 9, d: true });
		expect(delays).toEqual([1_000]);
		expect(sockets).toHaveLength(1);
		reconnect?.();
		expect(sockets).toHaveLength(2);
		const second = sockets[1]!;
		second.message({ op: 10, d: { heartbeat_interval: 1 } });
		expect(second.sent.map(value => JSON.parse(value))).toContainEqual({
			op: 6,
			d: { token: "discord-secret-token", session_id: "resume-me", seq: 7 },
		});
		await live.stop();
	});
	test("requires READY or RESUMED plus a heartbeat ACK before reporting a healthy transport", async () => {
		const requests: Array<{ path: string; init: RequestInit }> = [];
		const sockets: FakeSocket[] = [];
		const heartbeats: Array<() => void> = [];
		const live = provider(requests, sockets, [], heartbeats);
		await live.start(async () => {});
		const first = sockets[0]!;
		expect(live.transportHealthy).toBe(false);
		first.message({ op: 10, d: { heartbeat_interval: 1 } });
		first.message({ op: 0, t: "READY", s: 1, d: { session_id: "session" } });
		expect(live.transportHealthy).toBe(false);
		first.message({ op: 11, d: null });
		expect(live.transportHealthy).toBe(true);

		const heartbeat = heartbeats.at(-1)!;
		heartbeat();
		expect(live.transportHealthy).toBe(false);
		heartbeat();
		expect(first.readyState).toBe(3);
		expect(live.transportHealthy).toBe(false);
		expect(sockets).toHaveLength(2);

		const second = sockets[1]!;
		second.message({ op: 10, d: { heartbeat_interval: 1 } });
		second.message({ op: 11, d: null });
		second.message({ op: 0, t: "RESUMED", s: 2, d: {} });
		expect(live.transportHealthy).toBe(true);
		await live.stop();
	});
});

describe("DiscordLiveProvider when Discord stops answering", () => {
	/** A started provider whose clock and timers only move when the test says so. */
	async function started(onEvent: (event: DiscordInboundEvent) => Promise<void> = async () => {}) {
		let now = 0;
		const sockets: FakeSocket[] = [];
		const delays: number[] = [];
		const waits: number[] = [];
		const intervals: Array<{ run: () => void; milliseconds: number; cancelled: boolean }> = [];
		let reconnect: (() => void) | undefined;
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			fetchImpl: async input =>
				String(input).endsWith("/users/@me") ? response({ id: "bot" }) : response({ url: "wss://gateway.test" }),
			WebSocketImpl: () => {
				const socket = new FakeSocket();
				sockets.push(socket);
				return socket;
			},
			now: () => now,
			sleep: async milliseconds => {
				waits.push(milliseconds);
			},
			setTimeoutImpl: (callback, milliseconds) => {
				delays.push(milliseconds);
				reconnect = callback;
				return { cancel() {} };
			},
			setIntervalImpl: (run, milliseconds) => {
				const interval = { run, milliseconds, cancelled: false };
				intervals.push(interval);
				return {
					cancel() {
						interval.cancelled = true;
					},
				};
			},
		});
		await live.start(onEvent);
		return {
			live,
			sockets,
			delays,
			waits,
			intervals,
			reconnect: () => reconnect?.(),
			/** Hello, login and heartbeat on the current connection, so that it counts as working. */
			login() {
				const socket = sockets.at(-1)!;
				socket.message({ op: 10, d: { heartbeat_interval: 45_000 } });
				socket.message({ op: 0, t: "READY", s: 3, d: { session_id: "resume-me" } });
				socket.message({ op: 11, d: null });
				return socket;
			},
			/** End the current connection after it lasted this long, then let the reconnect timer fire. */
			drop(lasted: number, code?: number) {
				now += lasted;
				sockets.at(-1)!.close(code);
				reconnect?.();
			},
		};
	}

	test("waits longer after every short connection, and starts over once one has lasted", async () => {
		const gateway = await started();
		for (let attempt = 0; attempt < 9; attempt++) gateway.drop(10);
		expect(gateway.delays).toEqual([250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
		expect(gateway.sockets).toHaveLength(10);

		gateway.drop(60_000);
		expect(gateway.delays.at(-1)).toBe(250);
		await gateway.live.stop();
	});

	test("spreads out reconnects without ever coming back earlier than planned", async () => {
		spyOn(Math, "random").mockReturnValue(0.5);
		spyOn(logger, "error").mockImplementation(() => {});
		const gateway = await started();
		gateway.drop(10);
		gateway.drop(10);
		gateway.drop(10, 4_014);
		expect(gateway.delays).toEqual([312.5, 625, 375_000]);
		await gateway.live.stop();
	});

	test.each([
		["asks for a reconnect", (socket: FakeSocket) => socket.message({ op: 7, d: null })],
		["reports a resumable session as invalid", (socket: FakeSocket) => socket.message({ op: 9, d: true })],
		["fails the socket", (socket: FakeSocket) => socket.emit("error", new Event("error"))],
	])("keeps the session when Discord %s, so the next connection resumes it", async (_name, end) => {
		const gateway = await started();
		const first = gateway.login();
		end(first);
		// Discord throws the session away on 1000 and 1001, and with it every message sent until the next login.
		expect(first.closedWith).toBe(4_000);
		gateway.reconnect();
		gateway.sockets[1]!.message({ op: 10, d: { heartbeat_interval: 45_000 } });
		expect(gateway.sockets[1]!.sent.map(value => JSON.parse(value))).toContainEqual({
			op: 6,
			d: { token: "discord-secret-token", session_id: "resume-me", seq: 3 },
		});
		await gateway.live.stop();
	});

	test.each([4_007, 4_009])("starts a new session after Discord closes with %d", async code => {
		const gateway = await started();
		gateway.login();
		gateway.drop(10, code);
		gateway.sockets[1]!.message({ op: 10, d: { heartbeat_interval: 45_000 } });
		const sent = gateway.sockets[1]!.sent.map(value => JSON.parse(value).op);
		expect(sent).toContain(2);
		expect(sent).not.toContain(6);
		await gateway.live.stop();
	});

	const message = {
		op: 0,
		t: "MESSAGE_CREATE",
		s: 4,
		d: {
			id: "command",
			guild_id: "guild",
			channel_id: "thread",
			author: { id: "member" },
			content: "/sdk query Q01",
		},
	};

	test("hands a message over again when it could not be recorded, without dropping the connection", async () => {
		const seen: string[] = [];
		const handled = Promise.withResolvers<void>();
		const gateway = await started(async event => {
			seen.push(event.id);
			if (seen.length < 3) throw new Error("Timed out waiting 1000ms for conversation store lock");
			handled.resolve();
		});
		const socket = gateway.login();
		socket.message(message);
		await handled.promise;
		expect(seen).toEqual(["command", "command", "command"]);
		expect(gateway.waits).toEqual([1_000, 2_000]);
		expect(socket.readyState).toBe(1);
		await gateway.live.stop();
	});

	test("reports a message it has to drop, but not on the connection that came after", async () => {
		const reported = Promise.withResolvers<unknown[]>();
		spyOn(logger, "error").mockImplementation((...logged) => reported.resolve(logged));
		const failing = Promise.withResolvers<void>();
		let tries = 0;
		const gateway = await started(async () => {
			tries++;
			await failing.promise;
		});
		gateway.login().message(message);
		gateway.drop(10);
		gateway.login();
		expect(gateway.live.transportHealthy).toBe(true);

		failing.reject(new Error("ENOSPC: no space left on device"));
		expect(await reported.promise).toEqual([
			expect.stringContaining("dropped"),
			{ eventId: "command", error: "Error: ENOSPC: no space left on device" },
		]);
		// Let the provider finish with the failure it just reported.
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(tries).toBe(4);
		expect(gateway.live.transportHealthy).toBe(true);
		await gateway.live.stop();
	});

	test("fails a send Discord holds back for longer than a minute, and does not repeat it any earlier", async () => {
		let now = 0;
		let limited: Response | undefined = response({ retry_after: 90 }, 429);
		const sent: string[] = [];
		const sleeps: number[] = [];
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			apiBaseUrl: "https://discord.test/api",
			now: () => now,
			sleep: async milliseconds => {
				sleeps.push(milliseconds);
			},
			fetchImpl: async input => {
				sent.push(new URL(String(input)).pathname);
				const answer = limited ?? response({ id: "message" });
				limited = undefined;
				return answer;
			},
		});
		const post = async (threadId: string) => await live.postMessage({ threadId, content: "x" });
		await expect(post("busy")).rejects.toThrow("Discord API rate limit retry exhausted");
		now = 89_999;
		await expect(post("busy")).rejects.toThrow("Discord API rate limit has not expired yet");
		await post("other");
		now = 90_000;
		await post("busy");
		expect(sleeps).toEqual([]);
		expect(sent).toEqual([
			"/api/channels/busy/messages",
			"/api/channels/other/messages",
			"/api/channels/busy/messages",
		]);

		// A blocked address gets a web page, and only the header says for how long.
		limited = new Response("<html>blocked</html>", { status: 429, headers: { "Retry-After": "3600" } });
		await expect(post("busy")).rejects.toThrow("Discord API rate limit retry exhausted");
		now += 3_599_999;
		await expect(post("busy")).rejects.toThrow("Discord API rate limit has not expired yet");
		expect(sent).toHaveLength(4);
	});

	test("reports a connection Discord refuses and retries it only every five minutes", async () => {
		const logged = spyOn(logger, "error").mockImplementation(() => {});
		const gateway = await started();
		gateway.drop(10, 4_014);
		expect(gateway.delays).toEqual([300_000]);
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("Message Content intent"), { code: 4_014 });
		expect(JSON.stringify(logged.mock.calls)).not.toContain("discord-secret-token");
		await gateway.live.stop();
	});

	test("drops a connection that never says hello, but keeps one that did", async () => {
		const gateway = await started();
		const [hello] = gateway.intervals;
		expect(hello?.milliseconds).toBe(30_000);
		hello!.run();
		expect(gateway.sockets[0]?.readyState).toBe(3);
		expect(gateway.delays).toEqual([250]);

		const answered = await started();
		answered.sockets[0]!.message({ op: 10, d: { heartbeat_interval: 45_000 } });
		expect(answered.intervals.map(({ milliseconds, cancelled }) => ({ milliseconds, cancelled }))).toEqual([
			{ milliseconds: 30_000, cancelled: true },
			{ milliseconds: 45_000, cancelled: false },
		]);
		await gateway.live.stop();
		await answered.live.stop();
	});

	test("gives up on a request that is never answered", async () => {
		const deadline = new AbortController();
		const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		const live = new DiscordLiveProvider({
			applicationId: "app",
			botToken: "discord-secret-token",
			fetchImpl: (_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				}),
		});
		const posted = live.postMessage({ threadId: "thread", content: "hello" });
		deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
		// Awaited directly: `expect().rejects` on a promise that never settles would hang the whole run.
		expect(await posted.catch((error: unknown) => error)).toMatchObject({ name: "TimeoutError" });
		expect(timeout).toHaveBeenCalledWith(30_000);
	});
});
