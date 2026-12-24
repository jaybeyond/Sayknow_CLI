/**
 * Lightweight Unix-socket client for the shared multi-session SKC daemon.
 */
import * as net from "node:net";
import { withTimeout } from "@sayknow-cli/utils";
import { resolveSkcRuntimeSpawnInfo } from "../daemon/runtime";
import {
	defaultSessionDaemonSocketPath,
	isSessionDaemonGone,
	readSessionDaemonRecords,
	resolveSessionDaemonSocketPath,
} from "./discovery";
import type { DaemonEvent, DaemonRequest } from "./protocol";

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

/**
 * Every saved session that running `skc serve` daemons hold open for this agent folder. Throws when a
 * running daemon cannot say, so a caller about to delete sessions never takes silence for "closed".
 */
export async function readDaemonOpenSessionIds(agentDir: string): Promise<Set<string>> {
	const records = await readSessionDaemonRecords(agentDir);
	const open = new Set<string>();
	const answered = new Set<number>();
	// Older daemons wrote no record, so they can only be found on the usual socket.
	const sockets = new Set([
		resolveSessionDaemonSocketPath(),
		defaultSessionDaemonSocketPath(agentDir),
		...records.map(record => record.socketPath),
	]);
	for (const socketPath of sockets) {
		// Bun reports every failed connection as ENOENT, so a failure proves nothing. The records decide below.
		const client = await connectSessionDaemon(socketPath).catch(() => undefined);
		if (!client) continue;
		const stats = await withTimeout(client.request({ op: "stats" }), 5_000, "timed out")
			.catch(() => undefined)
			.finally(() => client.close());
		if (stats?.ev !== "stats" || !stats.openSessionIds) {
			const problem = stats ? "runs an older SKC version that cannot report its open sessions" : "did not answer";
			throw new Error(`The skc serve daemon at ${socketPath} ${problem}. Stop it, then try again.`);
		}
		answered.add(stats.pid);
		for (const id of stats.openSessionIds) open.add(id);
	}
	const unreachable = records.find(record => !answered.has(record.pid) && !isSessionDaemonGone(record));
	if (unreachable)
		throw new Error(
			`skc serve (pid ${unreachable.pid}) is running, but ${unreachable.socketPath} does not reach it, so its open sessions are unknown. Stop that process, then try again. If it is not skc serve, delete ${unreachable.file}.`,
		);
	return open;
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
