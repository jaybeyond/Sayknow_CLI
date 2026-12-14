import { logger } from "@sayknow-cli/utils";

export interface WakeLockHandle {
	readonly active: boolean;
	readonly method: "caffeinate" | "systemd-inhibit" | "none";
	release(): void;
}

/**
 * Prevent OS idle/system sleep during an overnight `skc night` run.
 * - macOS: `caffeinate -di -w <pid>` (automatically exits if parent dies)
 * - Linux: `systemd-inhibit` when installed
 * Falls back cleanly to a no-op handle if unavailable.
 */
export function acquireWakeLock(enabled = true): WakeLockHandle {
	if (!enabled) {
		return { active: false, method: "none", release: () => {} };
	}

	let child: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
	let method: WakeLockHandle["method"] = "none";

	try {
		if (process.platform === "darwin" && Bun.which("caffeinate")) {
			child = Bun.spawn(["caffeinate", "-di", "-w", String(process.pid)], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			});
			method = "caffeinate";
		} else if (process.platform === "linux" && Bun.which("systemd-inhibit")) {
			child = Bun.spawn(
				[
					"systemd-inhibit",
					"--what=idle:sleep",
					"--who=skc-night",
					"--why=SKC Night autonomous run",
					"sleep",
					"86400",
				],
				{
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				},
			);
			method = "systemd-inhibit";
		}
	} catch (error) {
		logger.debug("skc night: wake lock unavailable", {
			error: error instanceof Error ? error.message : String(error),
		});
		return { active: false, method: "none", release: () => {} };
	}

	if (!child) {
		return { active: false, method: "none", release: () => {} };
	}

	let released = false;
	return {
		active: true,
		method,
		release: () => {
			if (released) return;
			released = true;
			try {
				if (child.exitCode === null) child.kill();
			} catch {
				// Ignore already exited wake-lock helper.
			}
		},
	};
}
