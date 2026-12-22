import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@sayknow-cli/coding-agent/session/session-manager";

let sessionCwd: string | undefined;

/**
 * In-memory `SessionManager` rooted at a per-process temp dir.
 *
 * `SessionManager.inMemory()` defaults its cwd to the project dir, and
 * AgentSession persists its runtime-state sidecar under
 * `<cwd>/.skc/_session-<id>/`, so a bare `inMemory()` leaks session dirs into
 * the repository `.skc` on every turn. The temp dir is removed on process exit,
 * after any background sidecar writes have settled.
 */
export function inMemorySessionManager(): SessionManager {
	if (!sessionCwd) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skc-test-session-cwd-"));
		sessionCwd = dir;
		process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
	}
	return SessionManager.inMemory(sessionCwd);
}
