import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import * as logger from "@sayknow-cli/utils/logger";

/**
 * A desktop app that embeds skc sets both variables on the skc it starts:
 *
 * - `SKC_BROKER_SCOPE` gives it a broker of its own. macOS decides whose name a permission
 *   prompt carries, and whose grant applies, by the process that started the tree. A broker
 *   first started by a terminal therefore runs every tool as that terminal, even for the app.
 * - `SKC_BROKER_OWNER_PID` ends that broker and its session hosts with the app, because a
 *   tree whose starter is gone no longer counts as the app either.
 *
 * Only the broker's own files move (discovery, lock, lifecycle ledger). Saved sessions and the
 * session index stay shared, so every scope lists and attaches to the same live sessions and
 * resumes any saved one by id. Sessions whose hosts ended with their app leave `session.list`,
 * like any closed session, until they are resumed.
 */
const SCOPE_ENV = "SKC_BROKER_SCOPE";
const OWNER_ENV = "SKC_BROKER_OWNER_PID";
/** Both names, for hiding them from commands the agent runs: what those start may outlive the app. */
export const BROKER_SCOPE_ENV_NAMES = [SCOPE_ENV, OWNER_ENV] as const;
const SCOPE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Directory whose `sdk/` holds this scope's broker files; `agentDir` itself without a scope. */
export function brokerRoot(agentDir: string, env: NodeJS.ProcessEnv = process.env): string {
	const scope = env[SCOPE_ENV];
	if (!scope) return agentDir;
	if (!SCOPE_NAME.test(scope)) throw new Error(`${SCOPE_ENV} must match ${SCOPE_NAME}.`);
	return path.join(agentDir, "sdk", "scopes", scope);
}

/** Whether the app this scope belongs to has exited. Always false without an owner. */
// ponytail: pid only; a reused pid keeps the scope running until that process exits too.
export function brokerOwnerGone(env: NodeJS.ProcessEnv = process.env): boolean {
	const pid = Number(env[OWNER_ENV]);
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/**
 * Retires a scope's broker files once its app has exited, and says whether it did. Without a
 * scope the broker files sit in `agentDir` beside every session and login, so nothing is ever
 * deleted there. The caller must hold the scope's `broker.lock`: the rename takes the lock and
 * the files away in one step, so a successor using the same scope name either still finds the
 * lock held or starts from nothing. After `true` a lock found there is the successor's.
 */
export async function removeAbandonedScope(agentDir: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	const root = brokerRoot(agentDir, env);
	if (root === agentDir || !brokerOwnerGone(env)) return false;
	// No scope name starts with a dot.
	const retired = path.join(path.dirname(root), `.${path.basename(root)}-${randomUUID()}`);
	const warn = (error: unknown) =>
		logger.warn("sdk: could not delete the files of an abandoned broker scope", { error: String(error) });
	try {
		await fs.rename(root, retired);
	} catch (error) {
		warn(error);
		return false;
	}
	await fs.rm(retired, { recursive: true, force: true }).catch(warn);
	return true;
}

/** Runs `onGone` once when the owning app exits. Does nothing without an owner. */
export function watchBrokerOwner(onGone: () => void, intervalMs = 1_000): void {
	if (!process.env[OWNER_ENV]) return;
	const timer = setInterval(() => {
		if (!brokerOwnerGone()) return;
		clearInterval(timer);
		onGone();
	}, intervalMs);
	timer.unref();
}

/** Environment for a daemon every scope shares, which must not end with one app. */
export function unscopedEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const { [SCOPE_ENV]: _scope, [OWNER_ENV]: _owner, ...rest } = env;
	return rest;
}
