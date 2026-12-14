import * as crypto from "node:crypto";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@sayknow-cli/utils/dirs";
import type { NightIdea, NightIdeaSource } from "./types";

const MAX_HISTORY_ITEMS = 100;
const MAX_SOURCE_FILES_SCANNED = 250;
const MAX_SOURCE_FILE_BYTES = 128 * 1024;
const IGNORED_DIRS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"target",
	".next",
	".nuxt",
	".skc",
	".skc-night",
	"coverage",
	".turbo",
	".cache",
]);

const IDEA_MARKDOWN_FILES = ["TODO.md", "IDEAS.md", "ROADMAP.md", "BACKLOG.md", "NOTES.md", "PLAN.md"] as const;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".rs", ".py", ".go", ".dart", ".swift", ".kt"]);

const DEFERRED_SESSION_PATTERN =
	/\b(todo|later|next time|follow[- ]?up|idea|backlog|should also|we should|eventually|refactor|improve|add support for)\b|나중에|다음에|추후|개선할|추가할|해야\s*할|아이디어/i;

export function getDefaultNightHome(): string {
	const envOverride = process.env.SKC_NIGHT_HOME?.trim();
	if (envOverride) return path.resolve(envOverride);
	return path.join(os.homedir(), ".skc", "night");
}

/**
 * Redact likely secrets, tokens, keys, passwords, and email addresses from mined
 * local text before storing or sending snippets to any model.
 */
export function redactNightSecrets(text: string): string {
	return text
		.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
		.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted]")
		.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted]")
		.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted]")
		.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/gi, "Bearer [redacted]")
		.replace(/\b(api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["']?[^\s"'`]{6,}["']?/gi, "$1=[redacted]")
		.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted-email]");
}

function normalizeIdeaKey(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9가-힣]+/g, " ")
		.trim()
		.slice(0, 96);
}

export function slugifyNightTask(title: string): string {
	const ascii = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 36);
	if (ascii.length >= 3) return ascii;
	const hash = crypto.createHash("sha256").update(title).digest("hex").slice(0, 8);
	return `task-${hash}`;
}

export async function readPinnedQueue(nightHome: string = getDefaultNightHome()): Promise<string[]> {
	const queuePath = path.join(nightHome, "queue.md");
	const file = Bun.file(queuePath);
	if (!(await file.exists())) return [];
	const text = await file.text();
	return text
		.split("\n")
		.map(line => line.replace(/^\s*(?:[-*]\s*(?:\[\s*\]\s*)?)?/, "").trim())
		.filter(line => line.length > 0 && !line.startsWith("#"));
}

export async function appendPinnedIdea(text: string, nightHome: string = getDefaultNightHome()): Promise<string> {
	const trimmed = text.trim();
	if (!trimmed) throw new Error("Pin text cannot be empty.");
	const queuePath = path.join(nightHome, "queue.md");
	const existing = await readPinnedQueue(nightHome);
	existing.push(trimmed);
	await fs.mkdir(nightHome, { recursive: true, mode: 0o700 });
	await Bun.write(queuePath, `${existing.map(item => `- [ ] ${item}`).join("\n")}\n`);
	return queuePath;
}

export async function consumePinnedQueue(count: number, nightHome: string = getDefaultNightHome()): Promise<string[]> {
	const existing = await readPinnedQueue(nightHome);
	if (existing.length === 0 || count <= 0) return [];
	const taken = existing.slice(0, count);
	const remaining = existing.slice(count);
	const queuePath = path.join(nightHome, "queue.md");
	if (remaining.length === 0) {
		await fs.rm(queuePath, { force: true }).catch(() => {});
	} else {
		await Bun.write(queuePath, `${remaining.map(item => `- [ ] ${item}`).join("\n")}\n`);
	}
	return taken;
}

interface NightHistoryEntry {
	key: string;
	title: string;
	finishedAt: number;
}

export async function readNightHistory(nightHome: string = getDefaultNightHome()): Promise<NightHistoryEntry[]> {
	const historyPath = path.join(nightHome, "history.json");
	const file = Bun.file(historyPath);
	if (!(await file.exists())) return [];
	try {
		const parsed = JSON.parse(await file.text());
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is NightHistoryEntry =>
				Boolean(item) && typeof item === "object" && typeof item.key === "string" && typeof item.title === "string",
		);
	} catch {
		return [];
	}
}

export async function recordNightHistory(
	titles: readonly string[],
	nightHome: string = getDefaultNightHome(),
): Promise<void> {
	if (titles.length === 0) return;
	const existing = await readNightHistory(nightHome);
	const byKey = new Map<string, NightHistoryEntry>(existing.map(entry => [entry.key, entry]));
	const now = Date.now();
	for (const title of titles) {
		const key = normalizeIdeaKey(title);
		if (!key) continue;
		byKey.set(key, { key, title, finishedAt: now });
	}
	const pruned = [...byKey.values()].sort((a, b) => b.finishedAt - a.finishedAt).slice(0, MAX_HISTORY_ITEMS);
	await fs.mkdir(nightHome, { recursive: true, mode: 0o700 });
	await Bun.write(path.join(nightHome, "history.json"), `${JSON.stringify(pruned, null, 2)}\n`);
}

interface RawCandidate {
	title: string;
	source: NightIdeaSource;
	evidence: string;
	timestamp: number;
	baseWeight: number;
}

async function mineMarkdownFiles(cwd: string): Promise<RawCandidate[]> {
	const found: RawCandidate[] = [];
	for (const fileName of IDEA_MARKDOWN_FILES) {
		const filePath = path.join(cwd, fileName);
		try {
			const stat = await fs.stat(filePath);
			if (!stat.isFile() || stat.size > MAX_SOURCE_FILE_BYTES) continue;
			const content = await Bun.file(filePath).text();
			const lines = content.split("\n");
			for (let i = 0; i < lines.length; i += 1) {
				const line = lines[i]!;
				const checkbox = line.match(/^\s*[-*]\s*\[\s\]\s+(.+)$/);
				const tagged = !checkbox ? line.match(/^\s*(?:[-*]\s*)?(?:Idea|TODO|Next|FIXME):\s*(.+)$/i) : null;
				const rawText = (checkbox?.[1] ?? tagged?.[1] ?? "").trim();
				if (rawText.length < 6) continue;
				const clean = redactNightSecrets(rawText).slice(0, 180);
				found.push({
					title: clean,
					source: "markdown",
					evidence: `${fileName}:${i + 1}: ${clean}`,
					timestamp: stat.mtimeMs,
					baseWeight: 25,
				});
			}
		} catch {
			// File absent or unreadable.
		}
	}
	return found;
}

async function mineSourceTodoComments(cwd: string): Promise<RawCandidate[]> {
	const found: RawCandidate[] = [];
	let filesScanned = 0;

	const walk = async (dir: string, depth: number): Promise<void> => {
		if (depth > 5 || filesScanned >= MAX_SOURCE_FILES_SCANNED) return;
		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (filesScanned >= MAX_SOURCE_FILES_SCANNED) break;
			if (IGNORED_DIRS.has(entry.name)) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				await walk(full, depth + 1);
				continue;
			}
			if (!entry.isFile() || !SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue;
			filesScanned += 1;
			try {
				const stat = await fs.stat(full);
				if (stat.size > MAX_SOURCE_FILE_BYTES) continue;
				const text = await Bun.file(full).text();
				if (!text.includes("TODO") && !text.includes("FIXME")) continue;
				const rel = path.relative(cwd, full);
				const lines = text.split("\n");
				for (let i = 0; i < lines.length; i += 1) {
					const match = lines[i]!.match(/(?:\/\/|#|\/\*)\s*(TODO|FIXME)\b[:\s-]*(.+)$/i);
					if (!match) continue;
					const body = redactNightSecrets(match[2]!.replace(/\*\/\s*$/, "").trim()).slice(0, 160);
					if (body.length < 8) continue;
					found.push({
						title: `${match[1]!.toUpperCase()} (${rel}): ${body}`,
						source: "todo-comment",
						evidence: `${rel}:${i + 1}: ${body}`,
						timestamp: stat.mtimeMs,
						baseWeight: 18,
					});
					if (found.length >= 40) return;
				}
			} catch {
				// Ignore unreadable file.
			}
		}
	};

	await walk(cwd, 0);
	return found;
}

async function mineSkcSessions(agentDir: string, cutoffMs: number): Promise<RawCandidate[]> {
	const sessionsRoot = path.join(agentDir, "sessions");
	const found: RawCandidate[] = [];
	const sessionFiles: Array<{ file: string; mtimeMs: number }> = [];

	const collect = async (dir: string, depth: number): Promise<void> => {
		if (depth > 3) return;
		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				await collect(full, depth + 1);
			} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				try {
					const stat = await fs.stat(full);
					if (stat.mtimeMs >= cutoffMs) {
						sessionFiles.push({ file: full, mtimeMs: stat.mtimeMs });
					}
				} catch {
					// Ignore.
				}
			}
		}
	};

	await collect(sessionsRoot, 0);
	sessionFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

	for (const { file, mtimeMs } of sessionFiles.slice(0, 30)) {
		try {
			const text = await Bun.file(file).text();
			const lines = text.split("\n");
			for (const line of lines) {
				if (!line.trim()) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch {
					continue;
				}
				if (!parsed || typeof parsed !== "object") continue;
				const rec = parsed as { type?: string; message?: { role?: string; content?: unknown } };
				if (rec.type !== "message" || rec.message?.role !== "user") continue;
				const content = rec.message.content;
				const rawText =
					typeof content === "string"
						? content
						: Array.isArray(content)
							? content
									.filter(
										(item): item is { type: string; text: string } =>
											Boolean(item) &&
											typeof item === "object" &&
											(item as { type?: string }).type === "text" &&
											typeof (item as { text?: string }).text === "string",
									)
									.map(item => item.text)
									.join(" ")
							: "";
				const singleLine = rawText.replace(/\s+/g, " ").trim();
				if (singleLine.length < 12 || singleLine.length > 400 || singleLine.startsWith("/")) continue;
				if (!DEFERRED_SESSION_PATTERN.test(singleLine)) continue;
				const clean = redactNightSecrets(singleLine).slice(0, 160);
				found.push({
					title: clean,
					source: "session",
					evidence: `session ${path.basename(file)}: ${clean}`,
					timestamp: mtimeMs,
					baseWeight: 22,
				});
				if (found.length >= 40) return found;
			}
		} catch {
			// Ignore unreadable session file.
		}
	}

	return found;
}

async function mineGithubIssues(cwd: string): Promise<RawCandidate[]> {
	if (!Bun.which("gh")) return [];
	try {
		const proc = Bun.spawn(
			["gh", "issue", "list", "--state", "open", "--limit", "15", "--json", "number,title,url"],
			{
				cwd,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
			},
		);
		const timer = setTimeout(() => {
			try {
				proc.kill();
			} catch {
				// Ignore.
			}
		}, 4_000);
		timer.unref();
		try {
			const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			if (exitCode !== 0) return [];
			const issues = JSON.parse(stdout);
			if (!Array.isArray(issues)) return [];
			const now = Date.now();
			const out: RawCandidate[] = [];
			for (const issue of issues) {
				if (!issue || typeof issue !== "object") continue;
				const num = (issue as { number?: unknown }).number;
				const title = (issue as { title?: unknown }).title;
				const url = (issue as { url?: unknown }).url;
				if (typeof title !== "string" || !title.trim()) continue;
				const clean = redactNightSecrets(title.trim()).slice(0, 160);
				out.push({
					title: typeof num === "number" ? `Issue #${num}: ${clean}` : clean,
					source: "github-issue",
					evidence: typeof url === "string" ? `${clean} (${url})` : clean,
					timestamp: now,
					baseWeight: 24,
				});
			}
			return out;
		} finally {
			clearTimeout(timer);
		}
	} catch {
		return [];
	}
}

export interface MineNightIdeasOptions {
	cwd: string;
	agentDir?: string;
	nightHome?: string;
	days?: number;
	limit?: number;
	includeGithub?: boolean;
}

/**
 * Mine local ideas from pinned queue, recent SKC sessions, repository markdown
 * TODO/ROADMAP lists, source TODO/FIXME comments, and (best-effort) open GitHub
 * issues. Redacts secrets, deduplicates against completed history, and ranks
 * pinned + repeated + recent ideas highest.
 */
export async function mineNightIdeas(options: MineNightIdeasOptions): Promise<NightIdea[]> {
	const nightHome = options.nightHome ?? getDefaultNightHome();
	const agentDir = options.agentDir ?? getAgentDir();
	const days = Math.max(1, options.days ?? 21);
	const limit = Math.max(1, options.limit ?? 20);
	const now = Date.now();
	const cutoffMs = now - days * 24 * 60 * 60 * 1000;

	const [pinned, history, markdown, todos, sessions, issues] = await Promise.all([
		readPinnedQueue(nightHome),
		readNightHistory(nightHome),
		mineMarkdownFiles(options.cwd),
		mineSourceTodoComments(options.cwd),
		mineSkcSessions(agentDir, cutoffMs),
		options.includeGithub === false ? Promise.resolve([]) : mineGithubIssues(options.cwd),
	]);

	const completedKeys = new Set(history.map(item => item.key));
	const candidates: RawCandidate[] = [
		...pinned.map((text, index) => ({
			title: redactNightSecrets(text).slice(0, 200),
			source: "pinned" as const,
			evidence: `pinned queue #${index + 1}: ${redactNightSecrets(text)}`,
			timestamp: now - index,
			baseWeight: 1000 - index,
		})),
		...markdown,
		...todos,
		...sessions,
		...issues,
	];

	const grouped = new Map<
		string,
		{
			title: string;
			primarySource: NightIdeaSource;
			sources: Set<NightIdeaSource>;
			evidence: string[];
			score: number;
			timestamp: number;
		}
	>();

	for (const candidate of candidates) {
		const key = normalizeIdeaKey(candidate.title);
		if (!key) continue;
		// Pinned tasks always run even if a similar title ran before.
		if (candidate.source !== "pinned" && completedKeys.has(key)) continue;

		const ageDays = Math.max(0, (now - candidate.timestamp) / (24 * 60 * 60 * 1000));
		const recencyBoost = Math.max(0, 10 - ageDays * 0.4);
		const existing = grouped.get(key);
		if (existing) {
			existing.sources.add(candidate.source);
			if (existing.evidence.length < 5) existing.evidence.push(candidate.evidence);
			existing.score += 15 + (candidate.source === "pinned" ? candidate.baseWeight : 0);
			if (candidate.source === "pinned") {
				existing.primarySource = "pinned";
				existing.title = candidate.title;
			}
			existing.timestamp = Math.max(existing.timestamp, candidate.timestamp);
		} else {
			grouped.set(key, {
				title: candidate.title,
				primarySource: candidate.source,
				sources: new Set([candidate.source]),
				evidence: [candidate.evidence],
				score: candidate.baseWeight + recencyBoost,
				timestamp: candidate.timestamp,
			});
		}
	}

	return [...grouped.entries()]
		.map(([key, item]) => ({
			id: crypto.createHash("sha256").update(key).digest("hex").slice(0, 10),
			title: item.title,
			summary: item.evidence[0] ?? item.title,
			source: item.primarySource,
			sources: [...item.sources],
			evidence: item.evidence,
			score: Math.round(item.score * 10) / 10,
			timestamp: item.timestamp,
		}))
		.sort((a, b) => b.score - a.score || b.timestamp - a.timestamp)
		.slice(0, limit);
}
