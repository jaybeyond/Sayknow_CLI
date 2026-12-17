import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

async function hasTrustedAncestors(directory: string): Promise<boolean> {
	if (!path.isAbsolute(directory) || typeof process.getuid !== "function") return false;
	const uid = process.getuid();
	try {
		for (let current = directory; ; current = path.dirname(current)) {
			const stats = await fs.lstat(current);
			if ((stats.uid !== 0 && stats.uid !== uid) || (stats.mode & 0o022) !== 0 || !stats.isDirectory()) {
				return false;
			}
			if (path.dirname(current) === current) break;
		}
		return true;
	} catch {
		return false;
	}
}

async function hasGitAncestor(directory: string): Promise<boolean> {
	for (let current = directory; ; current = path.dirname(current)) {
		const hasGit = await fs.lstat(path.join(current, ".git")).then(
			() => true,
			() => false,
		);
		if (hasGit) return true;
		if (path.dirname(current) === current) return false;
	}
}

/**
 * Creates a temporary directory whose ancestor chain satisfies
 * `validateAntigravityLoginServer` (root/user-owned, non-group/world-writable,
 * and free of any ancestor `.git` directory such as a dotfiles repo in `$HOME`).
 */
export async function createTrustedAntigravityTempDir(prefix: string): Promise<string> {
	if (process.platform === "win32") {
		return fs.mkdtemp(path.join(os.tmpdir(), prefix));
	}
	const candidates = [os.tmpdir(), process.env.XDG_RUNTIME_DIR, os.homedir()].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	let trustedFallback: string | undefined;
	for (const candidate of candidates) {
		let resolved: string;
		try {
			resolved = await fs.realpath(candidate);
		} catch {
			continue;
		}
		if (!(await hasTrustedAncestors(resolved))) continue;
		if (!(await hasGitAncestor(resolved))) {
			const dir = await fs.mkdtemp(path.join(resolved, prefix));
			await fs.chmod(dir, 0o700);
			return dir;
		}
		trustedFallback ??= resolved;
	}
	const base = trustedFallback ?? (await fs.realpath(os.homedir()));
	const dir = await fs.mkdtemp(path.join(base, prefix));
	await fs.chmod(dir, 0o700);
	return dir;
}
