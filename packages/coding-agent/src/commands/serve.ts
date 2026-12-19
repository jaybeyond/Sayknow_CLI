/**
 * `skc serve` — shared multi-session SKC daemon.
 *
 * Hosts multiple concurrent AgentSessions inside one resident process over a
 * local Unix Domain Socket so additional sessions cost only a few MB of RAM
 * and thin clients (including `crates/skc-cli`) connect in milliseconds.
 */
import { Command, Flags } from "@sayknow-cli/utils/cli";
import {
	connectSessionDaemon,
	resolveSessionDaemonSocketPath,
	type SessionDaemonClient,
	startSessionDaemon,
} from "../session-daemon";

export default class Serve extends Command {
	static description = "Run or inspect the shared multi-session SKC daemon over a local Unix socket";

	static flags = {
		socket: Flags.string({ description: "Unix socket path (default: ~/.skc/agent/run/session-daemon.sock)" }),
		"idle-timeout-ms": Flags.string({ description: "Auto-exit after being idle with 0 sessions for N ms" }),
		status: Flags.boolean({ description: "Print live daemon stats and exit" }),
		stop: Flags.boolean({ description: "Gracefully stop the running daemon and exit" }),
		json: Flags.boolean({ char: "j", description: "Emit JSON output for --status / --stop" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Serve);
		const socketPath = resolveSessionDaemonSocketPath(flags.socket);

		if (flags.status || flags.stop) {
			let client: SessionDaemonClient | undefined;
			try {
				client = await connectSessionDaemon(socketPath);
				const res = await client.request({ op: flags.stop ? "shutdown" : "stats" });
				if (flags.json) {
					process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
				} else if (res.ev === "stats") {
					process.stdout.write(
						`running pid=${res.pid} sessions=${res.sessionCount} clients=${res.clientCount} rss=${res.rssMb}MB heap=${res.heapUsedMb}MB uptime=${Math.round(res.uptimeMs / 1000)}s socket=${socketPath}\n`,
					);
				} else {
					process.stdout.write(`${res.ev}\n`);
				}
			} catch {
				if (flags.json) {
					process.stdout.write(`${JSON.stringify({ running: false, socketPath })}\n`);
				} else {
					process.stdout.write(`stopped (${socketPath})\n`);
				}
				process.exitCode = flags.stop ? 0 : 1;
			} finally {
				client?.close();
			}
			return;
		}

		const rawIdle = (flags as Record<string, unknown>)["idle-timeout-ms"];
		const idleTimeoutMs = typeof rawIdle === "string" && /^\d+$/.test(rawIdle) ? Number(rawIdle) : undefined;

		const handle = await startSessionDaemon({ socketPath, idleTimeoutMs });
		const onSignal = () => {
			void handle.close();
		};
		process.once("SIGINT", onSignal);
		process.once("SIGTERM", onSignal);
		try {
			await handle.closed;
		} finally {
			process.removeListener("SIGINT", onSignal);
			process.removeListener("SIGTERM", onSignal);
		}
	}
}
