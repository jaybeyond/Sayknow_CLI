import process from "node:process";

import { $pickenv } from "@sayknow-cli/utils";
import { BUN_ISOLATION_ARGS } from "../cli/bun-launch";

interface SkcCommand {
	cmd: string;
	args: string[];
	shell: boolean;
}

const DEFAULT_CMD = process.platform === "win32" ? "skc.cmd" : "skc";
const DEFAULT_SHELL = process.platform === "win32";

export function resolveSkcCommand(): SkcCommand {
	const envCmd = $pickenv("SKC_SUBPROCESS_CMD");
	if (envCmd?.trim()) {
		return { cmd: envCmd, args: [], shell: DEFAULT_SHELL };
	}

	const entry = process.argv[1];
	if (entry && (entry.endsWith(".ts") || entry.endsWith(".js"))) {
		return { cmd: process.execPath, args: [...BUN_ISOLATION_ARGS, entry], shell: false };
	}

	return { cmd: DEFAULT_CMD, args: [], shell: DEFAULT_SHELL };
}
