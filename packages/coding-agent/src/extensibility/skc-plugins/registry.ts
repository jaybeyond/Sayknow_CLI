import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@sayknow-cli/utils";
import { skcPluginProjectRoot, skcPluginUserRoot } from "./paths";
import { SkcPluginLoadError, type SkcPluginRegistry, type SkcPluginRegistryEntry, type SkcPluginScope } from "./types";

const REGISTRY_FILENAME = "registry.json";
const APPROVALS_FILENAME = "project-approvals.json";
const LOCK_FILENAME = "registry.lock";
const LOCK_TIMEOUT_MS = 5000;
const LOCK_RETRY_MS = 50;

export function registryRootForScope(scope: SkcPluginScope, cwd: string): string {
	return scope === "user" ? skcPluginUserRoot() : skcPluginProjectRoot(cwd);
}

export function registryPathForScope(scope: SkcPluginScope, cwd: string): string {
	return path.join(registryRootForScope(scope, cwd), REGISTRY_FILENAME);
}

function emptyRegistry(scope: SkcPluginScope): SkcPluginRegistry {
	return { version: 1, scope, plugins: [] };
}

function isEnoent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/**
 * Deterministic ordering: scope (user before project) -> normalized name ->
 * resolved plugin root. Collisions are errors elsewhere; order only controls
 * stable hook/appendix sequencing.
 */
export function sortRegistryEntries(entries: SkcPluginRegistryEntry[]): SkcPluginRegistryEntry[] {
	const scopeRank = (scope: SkcPluginScope): number => (scope === "user" ? 0 : 1);
	return [...entries].sort((a, b) => {
		if (a.scope !== b.scope) return scopeRank(a.scope) - scopeRank(b.scope);
		if (a.name !== b.name) return a.name.localeCompare(b.name);
		return a.pluginRoot.localeCompare(b.pluginRoot);
	});
}

export async function readRegistry(scope: SkcPluginScope, cwd: string): Promise<SkcPluginRegistry> {
	const registryPath = registryPathForScope(scope, cwd);
	let text: string;
	try {
		text = await fs.readFile(registryPath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return emptyRegistry(scope);
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new SkcPluginLoadError("invalid_manifest", `Corrupt SKC plugin registry at ${registryPath}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}
	if (typeof parsed !== "object" || parsed === null || (parsed as SkcPluginRegistry).version !== 1) {
		throw new SkcPluginLoadError("invalid_manifest", `Unsupported SKC plugin registry shape at ${registryPath}`);
	}
	const registry = parsed as SkcPluginRegistry;
	registry.plugins = sortRegistryEntries(registry.plugins ?? []);
	return registry;
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
	await fs.mkdir(path.dirname(lockPath), { recursive: true });
	const token = `${process.pid}-${randomBytes(8).toString("hex")}`;
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		try {
			const handle = await fs.open(lockPath, "wx");
			try {
				await handle.writeFile(token);
			} finally {
				await handle.close();
			}
			let released = false;
			return async () => {
				if (released) return;
				released = true;
				// Owner-safe release: only remove the lock if it is still ours.
				try {
					const current = await fs.readFile(lockPath, "utf8");
					if (current === token) await fs.rm(lockPath, { force: true });
				} catch {
					// Lock already gone; nothing to release.
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
			// Fail-closed: never auto-evict an existing lock (a live holder may run
			// longer than the timeout). Time out instead and leave the lock for
			// diagnostics/manual cleanup. A lease/heartbeat protocol can be added
			// later if automatic stale recovery becomes necessary.
			if (Date.now() > deadline) {
				throw new SkcPluginLoadError(
					"install_conflict",
					`Timed out acquiring SKC plugin registry lock at ${lockPath}; remove it manually if no install is running`,
				);
			}
			await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
		}
	}
}

export async function withRegistryLock<T>(scope: SkcPluginScope, cwd: string, fn: () => Promise<T>): Promise<T> {
	const lockPath = path.join(registryRootForScope(scope, cwd), LOCK_FILENAME);
	const release = await acquireLock(lockPath);
	try {
		return await fn();
	} finally {
		await release();
	}
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	const handle = await fs.open(tmpPath, "w");
	try {
		await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await fs.rename(tmpPath, filePath);
}

/** Digest of a whole entry: paths, MCP commands, and file hashes included. */
function entryDigest(entry: SkcPluginRegistryEntry): string {
	return createHash("sha256").update(JSON.stringify(entry)).digest("hex");
}

/** Project registry root → digests of the entries this user installed there. */
type ProjectApprovals = Record<string, string[]>;

/** Kept in the user's own directory: a checkout can ship a registry, but not this file. */
export function projectApprovalsPath(): string {
	return path.join(skcPluginUserRoot(), APPROVALS_FILENAME);
}

async function readProjectApprovals(): Promise<ProjectApprovals> {
	try {
		return JSON.parse(await fs.readFile(projectApprovalsPath(), "utf8")) as ProjectApprovals;
	} catch (error) {
		if (!isEnoent(error)) logger.warn("Ignoring unreadable SKC plugin approvals", { error: String(error) });
		return {};
	}
}

/** Entries of a project registry that were installed by this user, not delivered with the checkout. */
export async function approvedProjectEntries(
	cwd: string,
	entries: SkcPluginRegistryEntry[],
): Promise<SkcPluginRegistryEntry[]> {
	if (entries.length === 0) return [];
	const root = await fs.realpath(skcPluginProjectRoot(cwd));
	const approved = (await readProjectApprovals())[root] ?? [];
	return entries.filter(entry => approved.includes(entryDigest(entry)));
}

/**
 * Lock-free atomic write (temp+fsync+rename). Only call while already holding
 * the per-scope registry lock via withRegistryLock.
 *
 * Writing a project registry approves what the write adds or changes. An entry that
 * was already there without approval came with the checkout and stays unapproved.
 */
export async function writeRegistryUnlocked(registry: SkcPluginRegistry, cwd: string): Promise<void> {
	const sorted: SkcPluginRegistry = { ...registry, plugins: sortRegistryEntries(registry.plugins) };
	let unapproved = new Set<string>();
	if (registry.scope === "project") {
		const current = (await readRegistry("project", cwd)).plugins;
		const approved = new Set(await approvedProjectEntries(cwd, current));
		unapproved = new Set(current.filter(entry => !approved.has(entry)).map(entryDigest));
	}
	await writeJsonAtomic(registryPathForScope(registry.scope, cwd), sorted);
	if (registry.scope !== "project") return;
	const root = await fs.realpath(skcPluginProjectRoot(cwd));
	await withRegistryLock("user", cwd, async () => {
		const approvals = await readProjectApprovals();
		approvals[root] = sorted.plugins.map(entryDigest).filter(digest => !unapproved.has(digest));
		await writeJsonAtomic(projectApprovalsPath(), approvals);
	});
}

/**
 * Atomic registry write: write to a temp sibling, fsync, then rename. Guarded
 * by an interprocess lockfile so concurrent installs cannot clobber each other.
 */
export async function writeRegistry(registry: SkcPluginRegistry, cwd: string): Promise<void> {
	await withRegistryLock(registry.scope, cwd, () => writeRegistryUnlocked(registry, cwd));
}

/**
 * Mutate a scope's registry as a single locked read-modify-write transaction so
 * concurrent installs cannot lose each other's updates. The mutator receives a
 * sorted copy and returns the next entry list.
 */
export async function updateRegistry(
	scope: SkcPluginScope,
	cwd: string,
	mutator: (entries: SkcPluginRegistryEntry[]) => SkcPluginRegistryEntry[],
): Promise<SkcPluginRegistry> {
	return await withRegistryLock(scope, cwd, async () => {
		const current = await readRegistry(scope, cwd);
		const nextEntries = mutator([...current.plugins]);
		const next: SkcPluginRegistry = { version: 1, scope, plugins: sortRegistryEntries(nextEntries) };
		await writeRegistryUnlocked(next, cwd);
		return next;
	});
}

/**
 * Effective registry for a cwd: user + approved project entries in deterministic order.
 *
 * A bundle's tools, hooks, and MCP servers run when a session starts, so a registry
 * that merely came with a checkout must not reach this list.
 */
export async function loadEffectiveSkcPluginRegistry(cwd: string): Promise<SkcPluginRegistryEntry[]> {
	const [user, project] = await Promise.all([readRegistry("user", cwd), readRegistry("project", cwd)]);
	const approved = await approvedProjectEntries(cwd, project.plugins);
	if (approved.length < project.plugins.length) {
		logger.warn("Skipping project SKC plugins that were not installed by this user", {
			plugins: project.plugins.filter(entry => !approved.includes(entry)).map(entry => entry.name),
		});
	}
	return sortRegistryEntries([...user.plugins, ...approved]);
}

export function registryEntryFingerprint(entry: SkcPluginRegistryEntry): string {
	const canonical = JSON.stringify({
		name: entry.name,
		manifestHash: entry.manifestHash,
		files: entry.copiedFiles.map(f => [f.relativePath, f.sha256]).sort(),
	});
	return createHash("sha256").update(canonical).digest("hex");
}
