/**
 * Lab session artifact layout under <cwd>/.skc/_session-{skcSessionId}/rlm/<labSessionId>/.
 *
 * The SKC session id (process boundary) scopes the directory; the Lab session id
 * names the individual research run within it. The two ids are kept distinct.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { readNotebookDocument } from "../edit/notebook";
import { labArtifactRoot } from "../skc-runtime/session-layout";
import { resolveSkcSessionForWrite } from "../skc-runtime/session-resolution";
import type { LabArtifactPaths } from "./types";

export const LAB_DIR_SEGMENT = "lab";

const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;

export function isValidLabSessionId(sessionId: string): boolean {
	return sessionId.length > 0 && sessionId.length <= 128 && SESSION_ID_RE.test(sessionId);
}

/** Generate a filesystem-safe, sortable session id (timestamp + random suffix). */
export function generateLabSessionId(now: Date = new Date()): string {
	const stamp = now.toISOString().replace(/[:.]/g, "").replace("T", "-").replace("Z", "");
	const suffix = Math.random().toString(36).slice(2, 8);
	return `${stamp}-${suffix}`;
}

export function resolveLabArtifactPaths(cwd: string, sessionId: string): LabArtifactPaths {
	if (!isValidLabSessionId(sessionId)) {
		throw new Error(`Invalid Lab session id: ${JSON.stringify(sessionId)}`);
	}
	const dir = labArtifactRoot(
		cwd,
		resolveSkcSessionForWrite(cwd, { envSessionId: process.env.SKC_SESSION_ID }).skcSessionId,
		sessionId,
	);
	return {
		dir,
		notebookPath: path.join(dir, "notebook.ipynb"),
		reportPath: path.join(dir, "report.md"),
		metadataPath: path.join(dir, "metadata.json"),
		agentSessionDir: path.join(dir, "agent-session"),
	};
}

export async function ensureLabSessionDir(paths: LabArtifactPaths): Promise<void> {
	await fs.mkdir(paths.dir, { recursive: true });
}

export async function labSessionExists(cwd: string, sessionId: string): Promise<boolean> {
	const paths = resolveLabArtifactPaths(cwd, sessionId);
	try {
		const stat = await fs.stat(paths.dir);
		return stat.isDirectory();
	} catch {
		return false;
	}
}

export async function readLabNotebookIfPresent(cwd: string, sessionId: string) {
	const paths = resolveLabArtifactPaths(cwd, sessionId);
	try {
		return await readNotebookDocument(paths.notebookPath, paths.notebookPath);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("File not found:")) return undefined;
		throw error;
	}
}
