/**
 * Shared source-vs-compiled runtime detection for daemon spawning.
 *
 * Centralizes the logic previously embedded in `ensureTelegramDaemonRunning`
 * so session autostart, reload, and status reporting agree on how a daemon
 * process is launched and whether a reload can pick up amended source.
 */

import * as path from "node:path";
import { BUN_ISOLATION_ARGS } from "../cli/bun-launch";

export interface SkcRuntimeSpawnInfo {
	execPath: string;
	mode: "source" | "compiled";
	/** Prefix prepended before the skc subcommand args; Bun isolation flags and the entry script in source mode, otherwise `[]`. */
	argsPrefix: string[];
	/** True only when respawn loads edited TypeScript directly (source/dev mode). */
	reloadPicksUpSourceEdits: boolean;
	/** Set in compiled mode to explain that a rebuild is required before reload picks up source edits. */
	warning?: string;
}

const COMPILED_RELOAD_WARNING =
	"Compiled binary: reload respawns the same binary. Rebuild the binary first for amended source to take effect.";

/**
 * Resolve how to spawn a detached skc subcommand for the current runtime.
 *
 * Source/dev mode (bun/node) prepends the entry script (`Bun.main`) so the
 * respawn loads edited source. A compiled single-file binary self-spawns its
 * own subcommand directly and cannot pick up workspace source edits.
 */
export function resolveSkcRuntimeSpawnInfo(execPath: string = process.execPath): SkcRuntimeSpawnInfo {
	const base = path.basename(execPath).toLowerCase();
	const fromSource = base === "bun" || base === "node" || base.startsWith("bun") || base.startsWith("node");
	const sourceEntry = fromSource ? path.resolve(import.meta.dir, "../../bin/skc.js") : undefined;
	if (fromSource) {
		return {
			execPath,
			mode: "source",
			argsPrefix: sourceEntry ? [...(base.startsWith("bun") ? BUN_ISOLATION_ARGS : []), sourceEntry] : [],
			reloadPicksUpSourceEdits: true,
		};
	}
	return {
		execPath,
		mode: "compiled",
		argsPrefix: [],
		reloadPicksUpSourceEdits: false,
		warning: COMPILED_RELOAD_WARNING,
	};
}
