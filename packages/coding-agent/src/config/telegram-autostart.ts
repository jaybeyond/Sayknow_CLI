/**
 * Auto-start the Telegram Remote gateway when `telegram.enabled` is on.
 *
 * Called once during skc startup (interactive / persistent modes only — not
 * `-p` print or auto-print). Spawns the gateway as a detached background
 * process, tracks its PID so repeated skc invocations don't double-spawn,
 * and redirects output to a log file under the config root.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getConfigRootDir, logger } from "@sayknow-cli/utils";
import { resolveSkcRuntimeSpawnInfo } from "../daemon/runtime";
import { unscopedEnvironment } from "../sdk/broker/scope";
import { settings as globalSettings, type Settings } from "./settings";
import type { TelegramSettings } from "./settings-schema";
import { telegramGatewayEnv, validateTelegramSettings } from "./telegram-env-bridge";

/**
 * The startup command runs against an explicit Settings instance (tests and
 * embedders inject one), so read through it instead of the global proxy —
 * which may not be initialized at all on those paths.
 */
type TelegramSettingsSource = Pick<Settings, "get">;

function readTelegramSettings(settings: TelegramSettingsSource): TelegramSettings {
	return {
		enabled: settings.get("telegram.enabled"),
		botToken: settings.get("telegram.botToken"),
		allowedUserIds: settings.get("telegram.allowedUserIds"),
		allowedChatIds: settings.get("telegram.allowedChatIds"),
		backend: settings.get("telegram.backend"),
		enableStop: settings.get("telegram.enableStop"),
		enableRich: settings.get("telegram.enableRich"),
		enablePush: settings.get("telegram.enablePush"),
		registerCommands: settings.get("telegram.registerCommands"),
		presets: settings.get("telegram.presets"),
		rpcSocket: settings.get("telegram.rpcSocket"),
		stateDir: settings.get("telegram.stateDir"),
		pollTimeoutSec: settings.get("telegram.pollTimeoutSec"),
		apiBase: settings.get("telegram.apiBase"),
		coordinatorCommand: settings.get("telegram.coordinatorCommand") ?? "skc",
		coordinatorArgs: settings.get("telegram.coordinatorArgs") ?? "mcp-serve,coordinator",
		enableEditMessageText: settings.get("telegram.enableEditMessageText"),
		richCallbackTtlMs: settings.get("telegram.richCallbackTtlMs"),
		richCallbackMaxTokens: settings.get("telegram.richCallbackMaxTokens"),
		defaultTaskMaxLen: settings.get("telegram.defaultTaskMaxLen"),
		livenessMs: settings.get("telegram.livenessMs"),
		followTtlMs: settings.get("telegram.followTtlMs"),
		subscriptionsMax: settings.get("telegram.subscriptionsMax"),
		longPollMs: settings.get("telegram.longPollMs"),
		digestThreshold: settings.get("telegram.digestThreshold"),
		allowAttachSocketArg: settings.get("telegram.allowAttachSocketArg"),
	};
}

/** Resolve the gateway spawn command by re-invoking skc's own hidden
 *  `telegram __gateway` subcommand: a compiled binary self-spawns the bundled
 *  gateway entrypoint, and a source run re-executes cli.ts under bun. */
export function resolveGatewayCommand(): { cmd: string; args: string[] } {
	const rt = resolveSkcRuntimeSpawnInfo();
	return { cmd: rt.execPath, args: [...rt.argsPrefix, "telegram", "__gateway"] };
}

/** Holds the running gateway's process ID, so that auto-start and `skc telegram start` do not run one each. */
export function gatewayPidFile(): string {
	return path.join(getConfigRootDir(), "telegram-remote.pid");
}

/** The recorded process ID, or undefined when that process is gone. */
export function runningGatewayPid(): number | undefined {
	try {
		const pid = Number.parseInt(fs.readFileSync(gatewayPidFile(), "utf8").trim(), 10);
		if (!Number.isInteger(pid)) return undefined;
		process.kill(pid, 0); // signal 0 — throws if the process is gone
		return pid;
	} catch {
		return undefined;
	}
}

/** Never throws, because the gateway also works without its record. */
export function recordGatewayPid(pid: number): void {
	const pidFile = gatewayPidFile();
	try {
		fs.mkdirSync(path.dirname(pidFile), { recursive: true });
		fs.writeFileSync(pidFile, String(pid));
	} catch (err) {
		logger.warn("Failed to record the running Telegram Remote gateway", { error: String(err) });
	}
}

/** Removes the record of a gateway that ended, unless it names another one by now. */
export function forgetGatewayPid(pid: number): void {
	const pidFile = gatewayPidFile();
	try {
		if (fs.readFileSync(pidFile, "utf8") === String(pid)) fs.rmSync(pidFile);
	} catch {
		// Already gone, or not removable. The ID of a process that ended blocks nothing.
	}
}

/**
 * If `telegram.enabled` is true and the gateway is not already running, spawn
 * it in the background. Never throws — failures are logged as warnings so the
 * main skc session is unaffected.
 */
export async function maybeAutostartTelegramRemote(settings: TelegramSettingsSource = globalSettings): Promise<void> {
	if (!settings.get("telegram.enabled")) return;

	const config = readTelegramSettings(settings);
	const errors = validateTelegramSettings(config);
	if (errors.length > 0) {
		logger.warn("Telegram Remote enabled but misconfigured, skipping autostart", { errors });
		return;
	}

	if (runningGatewayPid() !== undefined) {
		logger.info("Telegram Remote already running, skipping autostart");
		return;
	}

	const { cmd, args } = resolveGatewayCommand();
	const configRoot = getConfigRootDir();
	const logDir = path.join(configRoot, "logs");
	fs.mkdirSync(logDir, { recursive: true });
	const logFd = fs.openSync(path.join(logDir, "telegram-remote.log"), "a");

	try {
		const proc = Bun.spawn([cmd, ...args], {
			// Started in the project, skc would read that project's `.env` into the gateway.
			cwd: configRoot,
			env: unscopedEnvironment(telegramGatewayEnv(config)),
			stdio: ["ignore", logFd, logFd],
			detached: true,
		});
		proc.unref();
		recordGatewayPid(proc.pid);
		logger.info("Telegram Remote gateway auto-started", { pid: proc.pid });
	} catch (err) {
		logger.warn("Failed to auto-start Telegram Remote gateway", { error: String(err) });
	}
}
