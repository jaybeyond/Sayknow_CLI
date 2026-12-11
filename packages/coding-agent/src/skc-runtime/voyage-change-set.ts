import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SKC_SESSION_ACTIVITY_FILE } from "./session-layout";
import {
	categorizeComputerChangePath,
	isSettingsSchemaPath,
	normalizeRepoPath,
	type VoyageChangeCategory,
	type VoyageChangeSet,
	type VoyageChangeSetPath,
	type VoyageChangeStatus,
} from "./voyage-runtime";

export async function spawnText(
	command: string[],
	options: { cwd: string; timeoutMs?: number },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	try {
		const proc = Bun.spawn(command, { cwd: options.cwd, stdout: "pipe", stderr: "pipe" });
		const timeout = setTimeout(() => proc.kill(), options.timeoutMs ?? 5000);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		clearTimeout(timeout);
		return { ok: exitCode === 0, stdout, stderr };
	} catch (error) {
		return { ok: false, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
	}
}

export async function resolveGitBase(cwd: string, branch?: string): Promise<string> {
	if (branch) {
		const exists = await spawnText(["git", "rev-parse", "--verify", branch], { cwd, timeoutMs: 3000 });
		if (exists.ok) return branch;
	} else {
		// Prefer the NEAREST integration base (the branch this work actually forks
		// from) rather than always `main`. A branch opened against `dev` must be
		// scoped to `dev`; using a stale `main` sweeps in unrelated trunk history
		// and mis-attributes other people's changes to this story (e.g. falsely
		// tripping change-scoped gates). Among existing candidates, pick the one
		// whose merge-base with HEAD is closest to HEAD (fewest commits ahead).
		const candidates = [
			"origin/dev",
			"dev",
			"origin/develop",
			"develop",
			"origin/main",
			"origin/master",
			"main",
			"master",
		];
		const currentBranch = await spawnText(["git", "symbolic-ref", "--quiet", "HEAD"], { cwd, timeoutMs: 3000 });
		let best: { ref: string; ahead: number } | undefined;
		for (const candidate of candidates) {
			const exists = await spawnText(["git", "rev-parse", "--symbolic-full-name", "--verify", candidate], {
				cwd,
				timeoutMs: 3000,
			});
			if (!exists.ok) continue;
			// Exclude only the checked-out local ref, not distinct refs at the same
			// commit or remote-tracking refs with the same branch name.
			if (currentBranch.ok && exists.stdout.trim() === currentBranch.stdout.trim()) continue;
			const mergeBase = await spawnText(["git", "merge-base", "HEAD", candidate], { cwd, timeoutMs: 3000 });
			if (!mergeBase.ok || !mergeBase.stdout.trim()) continue;
			const count = await spawnText(["git", "rev-list", "--count", `${mergeBase.stdout.trim()}..HEAD`], {
				cwd,
				timeoutMs: 3000,
			});
			const ahead = Number.parseInt(count.stdout.trim(), 10);
			if (!Number.isFinite(ahead)) continue;
			if (!best || ahead < best.ahead) best = { ref: candidate, ahead };
		}
		if (best) return best.ref;
	}
	const mergeBase = await spawnText(["git", "merge-base", "HEAD", "origin/main"], { cwd, timeoutMs: 3000 });
	if (mergeBase.ok && mergeBase.stdout.trim()) return mergeBase.stdout.trim();
	return "HEAD~1";
}

export function parseGitNameStatus(output: string): VoyageChangeSetPath[] {
	const rows: VoyageChangeSetPath[] = [];
	for (const line of output.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const parts = trimmed.split(/\s+/);
		const statusCode = parts[0] ?? "";
		let status: VoyageChangeStatus = "unknown";
		if (statusCode.startsWith("A")) status = "added";
		else if (statusCode.startsWith("M")) status = "modified";
		else if (statusCode.startsWith("D")) status = "deleted";
		else if (statusCode.startsWith("R")) status = "renamed";
		else if (statusCode.startsWith("C")) status = "copied";
		const pathValue = status === "renamed" || status === "copied" ? parts[2] : parts[1];
		if (!pathValue) continue;
		const oldPath = status === "renamed" || status === "copied" ? parts[1] : undefined;
		rows.push({
			path: normalizeRepoPath(pathValue),
			oldPath: oldPath ? normalizeRepoPath(oldPath) : undefined,
			status,
			category: categorizeComputerChangePath(pathValue),
		});
	}
	return rows;
}

function categorizeCiChangedPath(value: string): VoyageChangeCategory {
	// CI_DEV_CHANGED_PATHS intentionally carries path names only. Mixed registries
	// such as settings-schema.ts require diff-level narrowing; without the diff,
	// treating the whole registry as computer-control source forces the mandatory
	// computer red-team suite on unrelated settings changes.
	if (isSettingsSchemaPath(value)) return "other";
	return categorizeComputerChangePath(value);
}

function ciDevChangedPathRows(): VoyageChangeSetPath[] {
	const raw = process.env.CI_DEV_CHANGED_PATHS;
	if (!raw) return [];
	return raw
		.split(/\r?\n/)
		.map(row => row.trim())
		.filter(Boolean)
		.map(pathValue => ({
			path: normalizeRepoPath(pathValue),
			status: "unknown" as VoyageChangeStatus,
			category: categorizeCiChangedPath(pathValue),
		}));
}

function mergeChangeSetPaths(groups: VoyageChangeSetPath[][]): VoyageChangeSetPath[] {
	const byKey = new Map<string, VoyageChangeSetPath>();
	for (const row of groups.flat()) byKey.set(`${row.oldPath ?? ""}\u0000${row.path}`, row);
	return [...byKey.values()];
}

export async function computeCheckpointChangeSet(cwd: string): Promise<VoyageChangeSet | undefined> {
	const ciChangedPaths = ciDevChangedPathRows();
	const inGit = await spawnText(["git", "rev-parse", "--is-inside-work-tree"], { cwd, timeoutMs: 3000 });
	if (!inGit.ok || inGit.stdout.trim() !== "true") {
		if (ciChangedPaths.length === 0) return undefined;
		return { source: "checkpoint-git", paths: ciChangedPaths, trusted: true };
	}
	const baseRef = await resolveGitBase(cwd);
	const base = baseRef;
	const mergeBase = await spawnText(["git", "merge-base", "HEAD", baseRef], { cwd, timeoutMs: 3000 });
	const [committed, unstaged, staged, stat, committedDiff, unstagedDiff, stagedDiff] = await Promise.all([
		spawnText(["git", "diff", "--name-status", `${base}...HEAD`], { cwd, timeoutMs: 5000 }),
		spawnText(["git", "diff", "--name-status"], { cwd, timeoutMs: 5000 }),
		spawnText(["git", "diff", "--cached", "--name-status"], { cwd, timeoutMs: 5000 }),
		spawnText(["git", "diff", "--stat", `${base}...HEAD`], { cwd, timeoutMs: 5000 }),
		spawnText(["git", "diff", `${base}...HEAD`], { cwd, timeoutMs: 5000 }),
		spawnText(["git", "diff"], { cwd, timeoutMs: 5000 }),
		spawnText(["git", "diff", "--cached"], { cwd, timeoutMs: 5000 }),
	]);
	if (!committed.ok && !unstaged.ok && !staged.ok && ciChangedPaths.length === 0) return undefined;
	const gitPaths = mergeChangeSetPaths([
		parseGitNameStatus(committed.stdout),
		parseGitNameStatus(unstaged.stdout),
		parseGitNameStatus(staged.stdout),
	]);
	const paths = gitPaths.length > 0 ? gitPaths : ciChangedPaths;
	return {
		source: "checkpoint-git",
		baseRef,
		mergeBase: mergeBase.ok && mergeBase.stdout.trim() ? mergeBase.stdout.trim() : undefined,
		headRef: "HEAD",
		paths,
		rawDiffStat: stat.stdout,
		rawDiff: [committedDiff.stdout, unstagedDiff.stdout, stagedDiff.stdout].filter(Boolean).join("\n"),
		trusted: true,
	};
}

export function parseUnifiedDiffPaths(diff: string): VoyageChangeSetPath[] {
	const paths: VoyageChangeSetPath[] = [];
	for (const line of diff.split("\n")) {
		if (!line.startsWith("diff --git ")) continue;
		const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
		if (!match) continue;
		const oldPath = normalizeRepoPath(match[1]!);
		const newPath = normalizeRepoPath(match[2]!);
		paths.push({
			path: newPath,
			oldPath: oldPath === newPath ? undefined : oldPath,
			status: oldPath === newPath ? "modified" : "renamed",
			category: categorizeComputerChangePath(newPath),
		});
	}
	return paths;
}

export type VoyageBoundaryObjectFormat = "sha1" | "sha256";

export interface VoyageBoundarySnapshotRecord {
	path: string;
	kind: "tracked" | "untracked";
	indexOid?: string;
	indexMode?: string;
	worktreeDigest?: string;
}

export interface VoyageBoundarySnapshot {
	protocolVersion: 1;
	objectFormat: VoyageBoundaryObjectFormat;
	baseOid: string;
	runStartHeadOid: string;
	headOid: string;
	headTreeOid: string;
	indexDigest: string;
	records: VoyageBoundarySnapshotRecord[];
	changedPaths: string[];
	committedPaths: string[];
	sourceHash: string;
}

export class VoyageBoundaryCaptureError extends Error {
	constructor(
		readonly code: "context_unavailable",
		message: string,
	) {
		super(message);
		this.name = "VoyageBoundaryCaptureError";
	}
}

function digestBoundaryValue(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function hashVoyageBoundarySnapshot(snapshot: Omit<VoyageBoundarySnapshot, "sourceHash">): string {
	const {
		protocolVersion,
		objectFormat,
		baseOid,
		runStartHeadOid,
		headOid,
		headTreeOid,
		indexDigest,
		records,
		changedPaths,
		committedPaths,
	} = snapshot;
	return digestBoundaryValue(
		JSON.stringify({
			protocolVersion,
			objectFormat,
			baseOid,
			runStartHeadOid,
			headOid,
			headTreeOid,
			indexDigest,
			records,
			changedPaths,
			committedPaths,
		}),
	);
}

function expectedOidLength(objectFormat: VoyageBoundaryObjectFormat): number {
	return objectFormat === "sha1" ? 40 : 64;
}

function assertFullBoundaryOid(value: string, objectFormat: VoyageBoundaryObjectFormat, label: string): void {
	if (!new RegExp(`^[0-9a-f]{${expectedOidLength(objectFormat)}}$`, "i").test(value)) {
		throw new VoyageBoundaryCaptureError("context_unavailable", `${label} must be a full ${objectFormat} object id`);
	}
}

async function requiredGitText(cwd: string, command: string[], label: string): Promise<string> {
	const result = await spawnText(["git", "--no-optional-locks", ...command], { cwd, timeoutMs: 5000 });
	const value = result.stdout.trim();
	if (!result.ok || !value) {
		throw new VoyageBoundaryCaptureError("context_unavailable", `Unable to capture ${label}`);
	}
	return value;
}

async function readBoundaryListing(cwd: string, command: string[], label: string): Promise<string> {
	const result = await spawnText(["git", "--no-optional-locks", ...command], { cwd, timeoutMs: 5000 });
	if (!result.ok || result.stdout.includes("\ufffd")) {
		throw new VoyageBoundaryCaptureError("context_unavailable", `Unable to capture ${label}`);
	}
	return result.stdout;
}

function boundaryPath(value: string): string {
	if (!value || value.includes("\\") || value.split("/").some(part => !part || part === "." || part === "..")) {
		throw new VoyageBoundaryCaptureError("context_unavailable", "Unsupported Git path in boundary snapshot");
	}
	return value;
}

/**
 * Files below a session-owned voyage runtime directory are generated by SKC
 * while a boundary is being recorded. They are not user source inputs, even
 * when a project does not ignore `.skc/`. Keep this deliberately narrow:
 * plans, settings, user-authored `.skc` files, and any tracked entry remain
 * observable.
 */
function isRuntimeOwnedUntrackedBoundaryPath(value: string): boolean {
	return (
		/^\.skc\/_session-[^/]+\/(?:voyage|state|locks)(?:\/|$)/.test(value) ||
		/^\.skc\/_session-[^/]+\/(?:runtime\/runtime-state\.json|token-logs\/token-log\.jsonl)$/.test(value) ||
		(/^\.skc\/_session-[^/]+\/[^/]+$/.test(value) && path.posix.basename(value) === SKC_SESSION_ACTIVITY_FILE)
	);
}

function boundaryUntrackedPaths(output: string): string[] {
	const paths = output.split("\0").filter(Boolean).map(boundaryPath);
	return paths.filter(pathValue => !isRuntimeOwnedUntrackedBoundaryPath(pathValue));
}

function boundaryUntrackedInventory(output: string): string {
	return boundaryUntrackedPaths(output).sort().join("\0");
}

function parseIndexRecords(output: string): Map<string, Pick<VoyageBoundarySnapshotRecord, "indexOid" | "indexMode">> {
	const records = new Map<string, Pick<VoyageBoundarySnapshotRecord, "indexOid" | "indexMode">>();
	for (const row of output.split("\0")) {
		if (!row) continue;
		const match = /^(\d+) ([0-9a-f]+) 0\t([\s\S]+)$/i.exec(row);
		if (!match) throw new VoyageBoundaryCaptureError("context_unavailable", "Unable to parse Git index record");
		const [, indexMode, indexOid, rawPath] = match;
		const pathValue = boundaryPath(rawPath);
		if (!pathValue || records.has(pathValue)) {
			throw new VoyageBoundaryCaptureError("context_unavailable", "Ambiguous Git index path");
		}
		records.set(pathValue, { indexMode, indexOid });
	}
	return records;
}

async function hashWorktreePath(cwd: string, pathValue: string): Promise<string | undefined> {
	const absolute = path.join(cwd, pathValue);
	try {
		const stat = await fs.lstat(absolute);
		if (stat.isSymbolicLink()) return digestBoundaryValue(`link:${await fs.readlink(absolute)}`);
		if (!stat.isFile() || (await fs.realpath(absolute)) !== absolute) {
			throw new Error("Unsupported worktree entry");
		}
		const hash = createHash("sha256").update(`file:${stat.mode & 0o111}:`);
		for await (const chunk of Bun.file(absolute).stream()) hash.update(chunk);
		const after = await fs.lstat(absolute);
		if (
			stat.ino !== after.ino ||
			stat.size !== after.size ||
			stat.ctimeMs !== after.ctimeMs ||
			stat.mtimeMs !== after.mtimeMs
		) {
			throw new Error("Worktree entry changed during capture");
		}
		return hash.digest("hex");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			try {
				await fs.lstat(absolute);
			} catch (missing) {
				if ((missing as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			}
		}
		throw new VoyageBoundaryCaptureError("context_unavailable", `Unable to hash worktree path: ${pathValue}`);
	}
}

export async function admitVoyageBoundaryGitContext(
	cwd: string,
	input: {
		integrationBase: { ref: string; oid: string };
		runStartHeadOid: string;
		objectFormat: VoyageBoundaryObjectFormat;
	},
): Promise<{ baseOid: string; runStartHeadOid: string }> {
	if (!input.integrationBase.ref.trim()) {
		throw new VoyageBoundaryCaptureError("context_unavailable", "integrationBase.ref is required");
	}
	assertFullBoundaryOid(input.integrationBase.oid, input.objectFormat, "integrationBase.oid");
	assertFullBoundaryOid(input.runStartHeadOid, input.objectFormat, "runStartHeadOid");
	const format = await requiredGitText(cwd, ["rev-parse", "--show-object-format"], "Git object format");
	if (format !== input.objectFormat)
		throw new VoyageBoundaryCaptureError("context_unavailable", "Unexpected Git object format");
	const ref = input.integrationBase.ref;
	const symbolic = await spawnText(["git", "rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", ref], {
		cwd,
	});
	const isRef =
		ref === "HEAD" || (symbolic.ok && symbolic.stderr.trim() === "" && symbolic.stdout.trim().startsWith("refs/"));
	if (!isRef)
		throw new VoyageBoundaryCaptureError(
			"context_unavailable",
			"Integration base must be HEAD or an unambiguous Git ref",
		);
	const [resolvedRef, resolvedBase, resolvedHead] = await Promise.all([
		requiredGitText(
			cwd,
			["rev-parse", "--verify", "--end-of-options", `${input.integrationBase.ref}^{commit}`],
			"integration base ref",
		),
		requiredGitText(
			cwd,
			["rev-parse", "--verify", `${input.integrationBase.oid}^{commit}`],
			"integration base commit",
		),
		requiredGitText(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], "HEAD commit"),
	]);
	for (const [label, oid] of [
		["integrationBase.ref", resolvedRef],
		["integrationBase.oid", resolvedBase],
		["HEAD", resolvedHead],
	] as const) {
		assertFullBoundaryOid(oid, input.objectFormat, label);
	}
	if (
		resolvedRef !== input.integrationBase.oid ||
		resolvedBase !== input.integrationBase.oid ||
		resolvedHead !== input.runStartHeadOid
	) {
		throw new VoyageBoundaryCaptureError(
			"context_unavailable",
			"Integration base or run-start HEAD changed during admission",
		);
	}
	const ancestor = await spawnText(["git", "merge-base", "--is-ancestor", resolvedBase, resolvedHead], {
		cwd,
		timeoutMs: 5000,
	});
	if (!ancestor.ok)
		throw new VoyageBoundaryCaptureError(
			"context_unavailable",
			"Integration base is not an ancestor of run-start HEAD",
		);
	return { baseOid: resolvedBase, runStartHeadOid: resolvedHead };
}
/**
 * Capture the immutable, content-digest-only source view for a verification
 * boundary. This intentionally does not call resolveGitBase: the caller must
 * supply the already admitted base and run-start HEAD identities.
 */
export async function captureVoyageBoundarySnapshot(
	cwd: string,
	input: {
		baseOid: string;
		runStartHeadOid: string;
		objectFormat: VoyageBoundaryObjectFormat;
	},
): Promise<VoyageBoundarySnapshot> {
	assertFullBoundaryOid(input.baseOid, input.objectFormat, "baseOid");
	assertFullBoundaryOid(input.runStartHeadOid, input.objectFormat, "runStartHeadOid");
	const inside = await requiredGitText(cwd, ["rev-parse", "--is-inside-work-tree"], "Git worktree");
	if (inside !== "true")
		throw new VoyageBoundaryCaptureError("context_unavailable", "Boundary capture requires a Git worktree");

	const diffArgs = ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z"];
	const [baseOid, runStartHeadOid, headOid, headTreeOid, indexOutput, untrackedOutput] = await Promise.all([
		requiredGitText(cwd, ["rev-parse", "--verify", `${input.baseOid}^{commit}`], "base commit"),
		requiredGitText(cwd, ["rev-parse", "--verify", `${input.runStartHeadOid}^{commit}`], "run-start commit"),
		requiredGitText(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], "HEAD commit"),
		requiredGitText(cwd, ["rev-parse", "--verify", "HEAD^{tree}"], "HEAD tree"),
		readBoundaryListing(cwd, ["ls-files", "-s", "-z"], "index records"),
		readBoundaryListing(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], "untracked files"),
	]);
	for (const [label, oid] of [
		["baseOid", baseOid],
		["runStartHeadOid", runStartHeadOid],
		["headOid", headOid],
		["headTreeOid", headTreeOid],
	] as const) {
		assertFullBoundaryOid(oid, input.objectFormat, label);
	}
	if (baseOid !== input.baseOid || runStartHeadOid !== input.runStartHeadOid) {
		throw new VoyageBoundaryCaptureError("context_unavailable", "Boundary capture moved after its admitted base");
	}
	if (headOid !== runStartHeadOid) {
		const ancestor = await spawnText(
			["git", "--no-optional-locks", "merge-base", "--is-ancestor", baseOid, headOid],
			{
				cwd,
				timeoutMs: 5000,
			},
		);
		if (!ancestor.ok) {
			throw new VoyageBoundaryCaptureError(
				"context_unavailable",
				"Boundary capture moved off its admitted integration base",
			);
		}
	}
	const [committedPaths, stagedPaths, worktreePaths] = await Promise.all([
		readBoundaryListing(cwd, [...diffArgs, baseOid, headOid, "--"], "committed paths"),
		readBoundaryListing(cwd, [...diffArgs, "--cached", headOid, "--"], "staged paths"),
		readBoundaryListing(cwd, [...diffArgs, "--"], "unstaged paths"),
	]);

	const index = parseIndexRecords(indexOutput);
	const untracked = boundaryUntrackedPaths(untrackedOutput);
	const files = new Map<string, VoyageBoundarySnapshotRecord>();
	for (const [pathValue, record] of index) files.set(pathValue, { path: pathValue, kind: "tracked", ...record });
	for (const pathValue of untracked) {
		if (files.has(pathValue)) throw new VoyageBoundaryCaptureError("context_unavailable", "Ambiguous untracked path");
		files.set(pathValue, { path: pathValue, kind: "untracked" });
	}
	const records = [...files.values()];
	const root = await fs.realpath(cwd);
	for (let offset = 0; offset < records.length; offset += 32) {
		await Promise.all(
			records.slice(offset, offset + 32).map(async record => {
				record.worktreeDigest = await hashWorktreePath(root, record.path);
				if (record.kind === "untracked" && record.worktreeDigest === undefined) {
					throw new VoyageBoundaryCaptureError(
						"context_unavailable",
						"Untracked inventory changed during capture",
					);
				}
			}),
		);
	}
	const [indexAfter, untrackedAfter, headAfter, stagedAfter, worktreeAfter] = await Promise.all([
		readBoundaryListing(cwd, ["ls-files", "-s", "-z"], "index records"),
		readBoundaryListing(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], "untracked files"),
		requiredGitText(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], "HEAD commit"),
		readBoundaryListing(cwd, [...diffArgs, "--cached", headOid, "--"], "staged paths"),
		readBoundaryListing(cwd, [...diffArgs, "--"], "unstaged paths"),
	]);
	if (
		indexAfter !== indexOutput ||
		boundaryUntrackedInventory(untrackedAfter) !== boundaryUntrackedInventory(untrackedOutput) ||
		headAfter !== headOid ||
		stagedAfter !== stagedPaths ||
		worktreeAfter !== worktreePaths
	) {
		throw new VoyageBoundaryCaptureError("context_unavailable", "Git inventory changed during capture");
	}
	const indexDigest = digestBoundaryValue(indexOutput);
	records.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
	const changedPaths = [
		...new Set(
			[...committedPaths.split("\0"), ...stagedPaths.split("\0"), ...worktreePaths.split("\0"), ...untracked]
				.filter(Boolean)
				.map(boundaryPath),
		),
	].sort();
	const committed = committedPaths.split("\0").filter(Boolean).map(boundaryPath).sort();
	const snapshot = {
		protocolVersion: 1 as const,
		objectFormat: input.objectFormat,
		baseOid,
		runStartHeadOid,
		headOid,
		headTreeOid,
		indexDigest,
		records,
		changedPaths,
		committedPaths: committed,
	};
	return { ...snapshot, sourceHash: hashVoyageBoundarySnapshot(snapshot) };
}
