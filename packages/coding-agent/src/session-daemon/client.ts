/**
 * Lightweight Unix-socket client for the shared multi-session SKC daemon.
 */
import * as net from "node:net";
import { resolveSkcRuntimeSpawnInfo } from "../daemon/runtime";
import type { DaemonEvent, DaemonRequest } from "./protocol";
import { resolveSessionDaemonSocketPath } from "./server";

export interface SessionDaemonClient {
	request(
		req: Omit<DaemonRequest, "id"> & Record<string, unknown>,
		onStream?: (ev: DaemonEvent) => void,
	): Promise<DaemonEvent>;
	close(): void;
}

const TERMINAL_EVENTS = new Set<DaemonEvent["ev"]>([
	"pong",
	"stats",
	"sessions",
	"session_created",
	"turn_done",
	"aborted",
	"model_changed",
	"compacted",
	"session_closed",
	"shutting_down",
	"error",
]);

export async function connectSessionDaemon(
	socketPath = resolveSessionDaemonSocketPath(),
): Promise<SessionDaemonClient> {
	const socket = net.createConnection(socketPath);
	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error) => {
			socket.off("connect", onConnect);
			reject(err);
		};
		const onConnect = () => {
			socket.off("error", onError);
			resolve();
		};
		socket.once("error", onError);
		socket.once("connect", onConnect);
	});

	socket.setEncoding("utf8");
	let nextId = 1;
	let buffer = "";
	const pending = new Map<
		string | number,
		{
			resolve: (ev: DaemonEvent) => void;
			reject: (err: Error) => void;
			onStream?: (ev: DaemonEvent) => void;
		}
	>();

	socket.on("data", (chunk: string) => {
		buffer += chunk;
		let idx = buffer.indexOf("\n");
		while (idx >= 0) {
			const line = buffer.slice(0, idx).trim();
			buffer = buffer.slice(idx + 1);
			idx = buffer.indexOf("\n");
			if (!line) continue;
			let ev: DaemonEvent;
			try {
				ev = JSON.parse(line) as DaemonEvent;
			} catch {
				continue;
			}
			const key = ev.id;
			if (key === undefined) continue;
			const waiter = pending.get(key);
			if (!waiter) continue;
			if (TERMINAL_EVENTS.has(ev.ev)) {
				pending.delete(key);
				waiter.resolve(ev);
			} else {
				waiter.onStream?.(ev);
			}
		}
	});

	socket.on("close", () => {
		for (const waiter of pending.values()) {
			waiter.reject(new Error("Session daemon connection closed"));
		}
		pending.clear();
	});

	return {
		request(req, onStream) {
			const id = nextId++;
			const { promise, resolve, reject } = Promise.withResolvers<DaemonEvent>();
			pending.set(id, { resolve, reject, onStream });
			socket.write(`${JSON.stringify({ ...req, id })}\n`);
			return promise;
		},
		close() {
			socket.end();
			socket.destroy();
		},
	};
}

export async function pingSessionDaemon(socketPath = resolveSessionDaemonSocketPath()): Promise<DaemonEvent | null> {
	let client: SessionDaemonClient | undefined;
	try {
		client = await connectSessionDaemon(socketPath);
		return await client.request({ op: "ping" });
	} catch {
		return null;
	} finally {
		client?.close();
	}
}

export async function ensureSessionDaemon(
	options: { socketPath?: string; waitTimeoutMs?: number; idleTimeoutMs?: number } = {},
): Promise<string> {
	const socketPath = resolveSessionDaemonSocketPath(options.socketPath);
	const alive = await pingSessionDaemon(socketPath);
	if (alive && alive.ev === "pong") return socketPath;

	const spawnInfo = resolveSkcRuntimeSpawnInfo();
	const args = [...spawnInfo.argsPrefix, "serve", "--socket", socketPath];
	if (options.idleTimeoutMs !== undefined) {
		args.push("--idle-timeout-ms", String(options.idleTimeoutMs));
	}
	const proc = Bun.spawn([spawnInfo.execPath, ...args], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	});
	proc.unref();

	const deadline = Date.now() + (options.waitTimeoutMs ?? 10_000);
	while (Date.now() < deadline) {
		const probe = await pingSessionDaemon(socketPath);
		if (probe && probe.ev === "pong") return socketPath;
		await Bun.sleep(50);
	}
	throw new Error(`Timed out waiting for SKC session daemon at ${socketPath}`);
}
