import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	ClientSideConnection,
	type ContentBlock,
	type InitializeResponse,
	type McpServer,
	ndJsonStream,
	PROTOCOL_VERSION,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionNotification,
	type ToolCallContent,
} from "@agentclientprotocol/sdk";
import {
	type Api,
	type AssistantMessage,
	type Context,
	Effort,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingConfig,
	type ThinkingContent,
	type Usage,
} from "@sayknow-cli/ai";
import { AssistantMessageEventStream } from "@sayknow-cli/ai/utils/event-stream";
import { logger, postmortem, prompt, sanitizeText } from "@sayknow-cli/utils";
import { APP_NAME, getAgentDir, VERSION } from "@sayknow-cli/utils/dirs";
import type { ModelRegistry } from "../config/model-registry";
import turnContextPrompt from "../prompts/system/antigravity-turn.md" with { type: "text" };
import {
	AntigravityMcpBridge,
	type AntigravityPlanningMode,
	type AntigravitySessionBridge,
	type AntigravityWorkflowMode,
	CODE_MODE_EXECUTE_TOOL_NAME,
	CODE_MODE_SEARCH_TOOL_NAME,
	listBridgedToolNames,
	SKC_ANTIGRAVITY_MCP_SERVER_NAME,
} from "./mcp-bridge";

import type { AntigravityPermissionReviewer } from "./permission-reviewer";

export type { AntigravityPermissionReviewer, AntigravitySessionBridge };

export const ANTIGRAVITY_ACP_PROVIDER_ID = "antigravity-acp";
export const ANTIGRAVITY_ACP_API = "antigravity-acp";
export const ANTIGRAVITY_ACP_API_KEY = "antigravity-acp-session";
export const ANTIGRAVITY_ACP_BASE_URL = "antigravity-acp://local";

const AUTH_METHOD = "oauth-personal";
const REQUEST_TIMEOUT_MS = 30_000;
const SIGN_IN_TIMEOUT_MS = 300_000;
const DEFAULT_TURN_IDLE_TIMEOUT_MS = 180_000;
/** Silent idle windows allowed while a native tool call is open (30 min by default). */
const OPEN_TOOL_IDLE_WINDOWS = 10;
const CANCEL_GRACE_MS = 500;
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const DEFAULT_MAX_TOKENS = 65_536;
const MAX_SYSTEM_PROMPT_APPEND_CHARS = 48_000;
const MAX_HANDOFF_TRANSCRIPT_CHARS = 24_000;
const STATE_FILE_NAME = "skc-provider-state.json";
/** A verified copy that SKC reuses, or the one-connection copies made by 0.9.16 and earlier. */
const STAGED_COPY_PATTERN = /^(?:cli-[0-9a-f]{16}|[A-Za-z0-9]{6})$/;
const STALE_STAGED_COPY_MS = 60 * 60_000;
const HOMEBREW_CASK_ROOTS = ["/opt/homebrew/Caskroom", "/usr/local/Caskroom"] as const;

const ACP_EFFORT_ORDER: readonly Effort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];

export interface AntigravityModelEntry {
	id: string;
	name: string;
}

export interface AntigravityCachedState {
	version: 1;
	authenticatedAt: number;
	tierName?: string;
	defaultModelId: string;
	defaultThinkingLevel?: string;
	contextWindow: number;
	models: AntigravityModelEntry[];
	thinkingLevels: string[];
}

export type AntigravityLoginFailureReason = "server-missing" | "server-rejected" | "cancelled" | "acp-failed";

export class AntigravityLoginError extends Error {
	readonly reason: AntigravityLoginFailureReason;

	constructor(reason: AntigravityLoginFailureReason, message: string) {
		super(message);
		this.name = "AntigravityLoginError";
		this.reason = reason;
	}
}

export type AntigravityPermissionHandler = (
	request: RequestPermissionRequest,
	signal?: AbortSignal,
) => Promise<RequestPermissionResponse>;

export type AntigravityProgressHandler = (status: string | undefined) => void;

export interface AntigravityToolActivity {
	readonly toolCallId: string;
	readonly title: string;
	readonly kind?: string;
	readonly status: "completed" | "failed";
	readonly output?: string;
}

export interface AntigravityTitleNormalizeOptions {
	workspaceCwd?: string;
	workspaceRealpath?: string;
	spawnCwd?: string;
	kind?: string;
	homeDir?: string;
	maxLength?: number;
}

export type AntigravityToolActivityHandler = (activity: AntigravityToolActivity) => void;
export type AntigravitySessionTitleHandler = (title: string) => void;
export type AntigravityDesiredModeProvider = () => "default" | "plan";

export type AntigravityPermissionPolicy = "prompt" | "yolo" | "read-only";

export interface AntigravityRuntimeHooks {
	onPermissionRequest?: AntigravityPermissionHandler;
	onProgress?: AntigravityProgressHandler;
	onToolActivity?: AntigravityToolActivityHandler;
	onSessionTitle?: AntigravitySessionTitleHandler;
	getDesiredMode?: AntigravityDesiredModeProvider;
}

export interface AntigravityLoginOptions {
	cwd: string;
	agentDir?: string;
	serverOverride?: string;
	signal?: AbortSignal;
	onStatus?: (message: string) => void;
}

export interface AntigravityLoginResult {
	state: AntigravityCachedState;
}

export interface StagedAntigravityServer {
	server: string;
	launchArgs: readonly string[];
}

interface AcpChildProcess {
	readonly exitCode: number | null;
	readonly exited: Promise<number>;
	readonly stdin: Bun.FileSink;
	readonly stdout: ReadableStream<Uint8Array>;
	kill(signal?: number | NodeJS.Signals): void;
}

interface ActiveTurnState {
	readonly stream: AssistantMessageEventStream;
	readonly partial: AssistantMessage;
	readonly signal?: AbortSignal;
	readonly startTime: number;
	readonly toolCalls: Map<string, { title: string; kind?: string; output?: string }>;
	readonly reportedToolCallIds: Set<string>;
	readonly suppressedBridgeWrappers: { search: number; execute: number };
	firstFailedTool?: string;
	thinkingIndex: number | undefined;
	textIndex: number | undefined;
	ttft: number | undefined;
	lastUsageUsed?: number;
	onActivity?: () => void;
	planning?: AntigravityPlanningMode;
	cancelled: boolean;
}

interface LiveConnection {
	readonly child: AcpChildProcess;
	readonly cwdRemoved: Promise<void>;
	readonly connection: ClientSideConnection;
	cwd: string;
	cwdRealpath: string;
	readonly spawnCwd: string;
	readonly serverPath: string;
	readonly spawnEnvPath: string | undefined;
	readonly spawnEnvShell: string | undefined;
	readonly agentDir: string;
	readonly serverKey: string;
	readonly supportsSystemPromptAppend: boolean;
	readonly supportsImagePrompt: boolean;
	readonly supportsLogout: boolean;
	readonly supportsHttpMcp: boolean;
	readonly oneShotTurns: Map<string, ActiveTurnState>;
	bridgeAttached: boolean;
	sessionId: string;
	configOptions: SessionConfigOption[];
	tierName?: string;
	contextWindow: number;
	contextUsed?: number;
	syncedMessageCount: number;
	syncedLastSignature?: string;
	systemPromptHash?: string;
	getStderrTail?: () => string;
	closed: boolean;
}

function displaySanitized(text: string): string {
	return sanitizeText(text)
		.replaceAll("\t", "    ")
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "");
}

function sanitizeStreamChunk(text: string): string {
	return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "");
}

function isAbortSignalAborted(signal?: AbortSignal): boolean {
	return signal?.aborted === true;
}

async function withDeadline<T>(request: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
	if (isAbortSignalAborted(signal)) {
		throw new AntigravityLoginError("cancelled", "Antigravity ACP request cancelled.");
	}
	const race = Promise.withResolvers<never>();
	const timer = setTimeout(() => race.reject(new Error("Antigravity ACP request timed out.")), timeoutMs);
	timer.unref();
	const onAbort = () => race.reject(new AntigravityLoginError("cancelled", "Antigravity ACP request cancelled."));
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([request, race.promise]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

export function selectAntigravityConfigByCategory(options: readonly SessionConfigOption[], category: string) {
	const selector = options.find(option => option.category === category && option.type === "select");
	if (selector?.type !== "select") return undefined;
	const entries = selector.options.flatMap(option => ("options" in option ? option.options : [option]));
	return { selector, entries };
}

export function readAntigravityTierName(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const meta = (result as { _meta?: unknown })._meta;
	if (!meta || typeof meta !== "object") return undefined;
	const antigravity = (meta as { antigravity?: unknown }).antigravity;
	if (!antigravity || typeof antigravity !== "object") return undefined;
	const tier = (antigravity as { tier?: unknown }).tier;
	if (!tier || typeof tier !== "object") return undefined;
	const name = (tier as { name?: unknown }).name;
	return typeof name === "string" && name.trim().length > 0 ? displaySanitized(name.trim()).slice(0, 80) : undefined;
}

function readSupportsSystemPromptAppend(hello: InitializeResponse): boolean {
	const caps = hello.agentCapabilities;
	if (!caps || typeof caps !== "object") return false;
	const meta = caps._meta;
	if (!meta || typeof meta !== "object") return false;
	const antigravity = (meta as { antigravity?: unknown }).antigravity;
	if (!antigravity || typeof antigravity !== "object") return false;
	const systemPrompt = (antigravity as { systemPrompt?: unknown }).systemPrompt;
	if (!systemPrompt || typeof systemPrompt !== "object") return false;
	return (systemPrompt as { append?: unknown }).append === true;
}

function readSupportsLogout(hello: InitializeResponse): boolean {
	const caps = hello.agentCapabilities as { auth?: { logout?: unknown } } | undefined;
	return Boolean(caps?.auth && typeof caps.auth === "object" && "logout" in caps.auth && caps.auth.logout);
}

function readSupportsHttpMcp(hello: InitializeResponse): boolean {
	const caps = hello.agentCapabilities as
		| { mcpCapabilities?: { http?: unknown }; mcp_capabilities?: { http?: unknown } }
		| undefined;
	return caps?.mcpCapabilities?.http === true || caps?.mcp_capabilities?.http === true;
}

export function isLocalAntigravityTerminal(): boolean {
	return (
		!!process.stdin.isTTY &&
		!!process.stdout.isTTY &&
		!process.env.SSH_CONNECTION &&
		!process.env.SSH_TTY &&
		!process.env.SKC_OCTO_WORKER &&
		!process.env.SKC_OCTO_INTERNAL_WORKER
	);
}

export function isAntigravityWorkerSession(): boolean {
	return Boolean(process.env.SKC_OCTO_WORKER || process.env.SKC_OCTO_INTERNAL_WORKER);
}

async function validateTrustedExecutablePath(server: string): Promise<string> {
	const reject = () => new Error("Antigravity ACP requires a trusted absolute server path.");
	if (!path.isAbsolute(server) || typeof process.getuid !== "function") throw reject();
	const executable = path.resolve(server);
	const uid = process.getuid();
	try {
		for (let current = executable; ; current = path.dirname(current)) {
			const stats = await fs.lstat(current);
			if ((stats.uid !== 0 && stats.uid !== uid) || (stats.mode & 0o022) !== 0) throw reject();
			if (current === executable ? !stats.isFile() : !stats.isDirectory()) throw reject();
			if (path.dirname(current) === current) break;
		}
		await fs.access(executable, fs.constants.X_OK);
		if ((await fs.realpath(executable)) !== executable) throw reject();
		return executable;
	} catch {
		throw reject();
	}
}

export async function validateAntigravityLoginServer(server: string, workspace: string): Promise<string> {
	const reject = () => new Error("Antigravity ACP requires a trusted absolute server path outside the workspace.");
	if (!path.isAbsolute(server) || typeof process.getuid !== "function") throw reject();
	const executable = path.resolve(server);
	try {
		let root = await fs.realpath(workspace);
		const isWithin = (parent: string) => {
			const relative = path.relative(parent, executable);
			return (
				relative === "" ||
				(!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
			);
		};
		if (isWithin(root)) throw reject();
		// A launch from a subdirectory must not trust another path in the worktree.
		for (; ; root = path.dirname(root)) {
			if (
				await fs.lstat(path.join(root, ".git")).then(
					() => true,
					(error: NodeJS.ErrnoException) => {
						if (error.code === "ENOENT") return false;
						throw error;
					},
				)
			) {
				if (isWithin(root)) throw reject();
				break;
			}
			if (path.dirname(root) === root) break;
		}
		return await validateTrustedExecutablePath(executable);
	} catch {
		throw reject();
	}
}

function defaultHomebrewCaskRoots(): string[] {
	const roots: string[] = [];
	const seen = new Set<string>();
	const add = (dir: string | undefined) => {
		if (!dir) return;
		const normalized = path.resolve(dir);
		if (seen.has(normalized)) return;
		seen.add(normalized);
		roots.push(normalized);
	};
	const brewPrefix = process.env.HOMEBREW_PREFIX?.trim();
	if (brewPrefix) {
		add(path.join(brewPrefix, "Caskroom"));
	}
	for (const root of HOMEBREW_CASK_ROOTS) {
		add(root);
	}
	return roots;
}

const WRAPPER_EXEC_PATTERN = /(?:^|\s)exec\s+(?:"([^"]+)"|'([^']+)'|(\/[^\s"'`;&|]+))/m;

export async function resolveAntigravityBinaryCandidate(candidate: string): Promise<string | undefined> {
	let resolved: string;
	try {
		resolved = await fs.realpath(candidate);
	} catch {
		return undefined;
	}
	let stats: Stats;
	try {
		stats = await fs.lstat(resolved);
	} catch {
		return undefined;
	}
	if (!stats.isFile()) return undefined;
	// Homebrew cask shims (`.homebrew-command-wrappers/agy`) and user wrapper scripts
	// are tiny `#!` scripts that `exec "<real-binary>" "$@"`. Follow one hop so
	// `codesign` inspects the signed Mach-O binary rather than the shell wrapper.
	if (stats.size > 0 && stats.size <= 4096) {
		try {
			const text = await Bun.file(resolved).text();
			if (text.startsWith("#!")) {
				const match = WRAPPER_EXEC_PATTERN.exec(text);
				const target = match?.[1] ?? match?.[2] ?? match?.[3];
				if (target) {
					const targetPath = path.isAbsolute(target) ? target : path.resolve(path.dirname(resolved), target);
					const realTarget = await fs.realpath(targetPath);
					const targetStats = await fs.lstat(realTarget);
					if (targetStats.isFile()) return realTarget;
				}
			}
		} catch {
			// Fall through to returning the resolved file if unreadable as text.
		}
	}
	return resolved;
}

async function findInstalledAntigravityCliCandidates(
	caskRoots: readonly string[],
	includePathFallback: boolean,
): Promise<string[]> {
	const results: string[] = [];
	const seen = new Set<string>();
	const addResolved = async (candidate: string | undefined) => {
		if (!candidate) return;
		const resolved = await resolveAntigravityBinaryCandidate(candidate);
		if (!resolved || seen.has(resolved)) return;
		seen.add(resolved);
		results.push(resolved);
	};

	for (const caskRoot of caskRoots) {
		const caskDirectory = path.join(caskRoot, "antigravity-cli");
		let versions: string[];
		try {
			versions = await fs.readdir(caskDirectory);
		} catch {
			continue;
		}
		for (const version of versions.sort().reverse()) {
			for (const binName of ["antigravity", "agy"]) {
				const executable = path.join(caskDirectory, version, binName);
				try {
					const stats = await fs.lstat(executable);
					if (stats.isFile() && !stats.isSymbolicLink()) {
						await addResolved(executable);
					}
				} catch {
					// Try next binary name or installed version.
				}
			}
		}
	}

	if (includePathFallback) {
		const home = os.homedir();
		const fallbackCandidates = [
			Bun.which("agy") ?? undefined,
			Bun.which("antigravity") ?? undefined,
			path.join(home, ".local", "bin", "agy"),
			path.join(home, ".local", "bin", "antigravity"),
			path.join(home, ".gemini", "antigravity-cli", "bin", "agy"),
			path.join(home, ".gemini", "antigravity-cli", "bin", "antigravity"),
			path.join(home, "bin", "agy"),
		];
		for (const candidate of fallbackCandidates) {
			await addResolved(candidate);
		}
	}

	return results;
}

async function verifyStagedAntigravityCli(executable: string): Promise<boolean> {
	const verification = Bun.spawn(
		[
			"/usr/bin/codesign",
			"--verify",
			"--strict",
			"-R",
			'=anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV" and identifier "cli"',
			executable,
		],
		{ stdout: "ignore", stderr: "ignore" },
	);
	return (await verification.exited) === 0;
}

type StageAntigravityCliResult =
	| { ok: true; staged: StagedAntigravityServer }
	| {
			ok: false;
			reason: "unsupported-platform" | "not-installed" | "signature-invalid" | "staging-failed";
			source?: string;
			detail?: string;
	  };

/**
 * Stages one copy per installed binary and shares it between connections: macOS spends
 * seconds on the first launch of every new copy. Ownership, permissions, size, and
 * Google's signature are checked again on each use.
 */
async function stageVerifiedBinaryAtRoot(
	source: string,
	stagingRoot: string,
	workspace: string,
	requireOutsideWorkspace: boolean,
): Promise<StageAntigravityCliResult> {
	const validate = (executable: string) =>
		requireOutsideWorkspace
			? validateAntigravityLoginServer(executable, workspace)
			: validateTrustedExecutablePath(executable);
	let staging: string | undefined;
	try {
		await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
		await fs.chmod(stagingRoot, 0o700);
		const root = await fs.realpath(stagingRoot);
		const { size, mtimeMs, ino } = await fs.stat(source);
		const key = createHash("sha256").update([source, size, mtimeMs, ino].join("\0")).digest("hex").slice(0, 16);
		const shared = path.join(root, `cli-${key}`);
		const executable = path.join(shared, "cli");
		const isReusable = async (): Promise<boolean> => {
			try {
				await validate(executable);
				return (await fs.stat(executable)).size === size && (await verifyStagedAntigravityCli(executable));
			} catch {
				return false;
			}
		};

		if (!(await isReusable())) {
			staging = await fs.mkdtemp(`${root}${path.sep}`);
			await fs.chmod(staging, 0o700);
			const copy = path.join(staging, "cli");
			await fs.copyFile(source, copy);
			await fs.chmod(copy, 0o700);
			if (!(await verifyStagedAntigravityCli(copy))) {
				await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
				return { ok: false, reason: "signature-invalid", source };
			}
			await validate(copy);
			try {
				await fs.rename(staging, shared);
			} catch {
				// Another SKC process published this copy first, or an unusable one is in the way.
				if (await isReusable()) {
					await fs.rm(staging, { recursive: true, force: true });
				} else {
					await fs.rm(shared, { recursive: true, force: true });
					await fs.rename(staging, shared);
				}
			}
		}

		const now = new Date();
		await fs.utimes(shared, now, now);
		void pruneStagedCopies(root, path.basename(shared)).catch(error =>
			logger.debug("Antigravity staged copy cleanup failed", { error: String(error) }),
		);
		return {
			ok: true,
			staged: {
				server: await validate(executable),
				launchArgs: ["acp", "--include-default-customizations=false"],
			},
		};
	} catch (error) {
		if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
		return {
			ok: false,
			reason: "staging-failed",
			source,
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Removes copies unused for an hour, except those another process still runs from. */
async function pruneStagedCopies(root: string, current: string): Promise<void> {
	const cutoff = Date.now() - STALE_STAGED_COPY_MS;
	const stale: string[] = [];
	for (const name of await fs.readdir(root)) {
		if (name === current || !STAGED_COPY_PATTERN.test(name)) continue;
		const directory = path.join(root, name);
		if ((await fs.lstat(directory)).mtimeMs < cutoff) stale.push(directory);
	}
	if (stale.length === 0) return;
	const ps = Bun.spawn(["/bin/ps", "-axww", "-o", "command="], { stdout: "pipe", stderr: "ignore" });
	const running = await new Response(ps.stdout).text();
	if ((await ps.exited) !== 0) return;
	for (const directory of stale) {
		if (!running.includes(`${directory}${path.sep}`)) await fs.rm(directory, { recursive: true, force: true });
	}
}

async function hasTrustedAncestors(directory: string): Promise<boolean> {
	if (!path.isAbsolute(directory) || typeof process.getuid !== "function") return false;
	const uid = process.getuid();
	try {
		const resolved = await fs.realpath(directory);
		for (let current = resolved; ; current = path.dirname(current)) {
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

export async function stageInstalledAntigravityCliDetailed(
	workspace: string,
	caskRoots?: readonly string[],
	agentDir: string = getAgentDir(),
): Promise<StageAntigravityCliResult> {
	if (process.platform !== "darwin") {
		return { ok: false, reason: "unsupported-platform" };
	}
	const useDefaultDiscovery = caskRoots === undefined;
	const candidates = await findInstalledAntigravityCliCandidates(
		useDefaultDiscovery ? defaultHomebrewCaskRoots() : caskRoots,
		useDefaultDiscovery,
	);
	if (candidates.length === 0) {
		return { ok: false, reason: "not-installed" };
	}

	const defaultStagingRoot = path.join(agentDir, "antigravity-cli");
	const workspaceRoots = await resolveWorkspaceBoundaryRoots(workspace);
	const resolvedDefaultRoot = await fs.realpath(agentDir).then(
		resolved => path.join(resolved, "antigravity-cli"),
		() => path.resolve(defaultStagingRoot),
	);
	const defaultInsideWorkspace = workspaceRoots.some(root => isPathWithin(root, resolvedDefaultRoot));

	const stageOne = async (source: string): Promise<StageAntigravityCliResult> => {
		if (!defaultInsideWorkspace) {
			return stageVerifiedBinaryAtRoot(source, defaultStagingRoot, workspace, true);
		}

		// Launching SKC from $HOME (or an ancestor of agentDir) places agentDir inside
		// workspace. Prefer an external private temp root if its parent chain is already
		// trusted (avoiding a 275MB copy into an untrusted volume); otherwise stage in
		// agentDir using ownership/permission + Apple codesign verification.
		const uid = typeof process.getuid === "function" ? process.getuid() : 0;
		try {
			const resolvedTmp = await fs.realpath(os.tmpdir());
			const tmpRoot = path.join(resolvedTmp, `skc-antigravity-cli-${uid}`);
			if (!workspaceRoots.some(root => isPathWithin(root, tmpRoot)) && (await hasTrustedAncestors(resolvedTmp))) {
				const tmpResult = await stageVerifiedBinaryAtRoot(source, tmpRoot, workspace, true);
				if (tmpResult.ok || tmpResult.reason === "signature-invalid") {
					return tmpResult;
				}
			}
		} catch {
			// Fall through to private agentDir staging.
		}

		return stageVerifiedBinaryAtRoot(source, defaultStagingRoot, workspace, false);
	};

	let lastFailure: Extract<StageAntigravityCliResult, { ok: false }> | undefined;
	for (const source of candidates) {
		const result = await stageOne(source);
		if (result.ok) return result;
		if (!lastFailure || (lastFailure.reason !== "signature-invalid" && result.reason === "signature-invalid")) {
			lastFailure = result;
		}
	}
	return lastFailure ?? { ok: false, reason: "not-installed" };
}

/** Finds the installed Antigravity CLI on macOS and returns SKC's verified private copy of it. */
export async function stageInstalledAntigravityCli(
	workspace: string,
	caskRoots?: readonly string[],
	agentDir: string = getAgentDir(),
): Promise<StagedAntigravityServer | undefined> {
	const result = await stageInstalledAntigravityCliDetailed(workspace, caskRoots, agentDir);
	return result.ok ? result.staged : undefined;
}

/** Runs `use` with SKC's verified private copy of the installed Antigravity CLI. */
export async function withInstalledAntigravityCli<T>(
	workspace: string,
	use: (server: string) => Promise<T>,
	caskRoots?: readonly string[],
): Promise<T | undefined> {
	const staged = await stageInstalledAntigravityCli(workspace, caskRoots);
	return staged ? use(staged.server) : undefined;
}

export function getAntigravityPersonalDir(agentDir: string = getAgentDir()): string {
	return path.resolve(agentDir, "antigravity-personal");
}

export function getAntigravityStatePath(agentDir: string = getAgentDir()): string {
	return path.join(getAntigravityPersonalDir(agentDir), STATE_FILE_NAME);
}

function isPathWithin(parent: string, candidate: string): boolean {
	const relative = path.relative(parent, candidate);
	return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

async function resolveWorkspaceBoundaryRoots(workspace: string): Promise<string[]> {
	const roots: string[] = [];
	let root: string;
	try {
		root = await fs.realpath(workspace);
	} catch {
		root = path.resolve(workspace);
	}
	roots.push(root);
	for (let current = root; ; current = path.dirname(current)) {
		const hasGit = await fs.lstat(path.join(current, ".git")).then(
			() => true,
			() => false,
		);
		if (hasGit) {
			if (!roots.includes(current)) roots.push(current);
			break;
		}
		if (path.dirname(current) === current) break;
	}
	return roots;
}

/**
 * Checks whether an authenticated ACP child can safely serve a turn in `cwd` via a fresh
 * `session/new` (~18ms) instead of tearing down and re-running codesign + OAuth (~4.5s).
 * Reuses only when the child's server binary, SHELL, and PATH entries are all outside the
 * target workspace boundary roots.
 */
async function canReuseConnectionForWorkspace(
	live: LiveConnection,
	cwd: string,
	agentDir: string,
	serverKey: string,
): Promise<boolean> {
	if (live.closed || live.agentDir !== agentDir || live.serverKey !== serverKey) return false;
	if (live.cwd === cwd) return true;
	const boundaryRoots = await resolveWorkspaceBoundaryRoots(cwd);
	const resolvedCwd = path.resolve(cwd);
	const roots = boundaryRoots.includes(resolvedCwd) ? boundaryRoots : [resolvedCwd, ...boundaryRoots];
	if (roots.some(root => isPathWithin(root, live.serverPath))) return false;
	if (live.spawnEnvShell && roots.some(root => isPathWithin(root, live.spawnEnvShell!))) return false;
	if (live.spawnEnvPath?.split(path.delimiter).some(entry => roots.some(root => isPathWithin(root, entry)))) {
		return false;
	}
	return true;
}

const DEFAULT_POSIX_FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export function sanitizeAntigravityPath(
	rawPath: string | undefined,
	excludedRoots: readonly string[] = [],
): string | undefined {
	const resolvedExclusions = excludedRoots.map(root => path.resolve(root));
	const seen = new Set<string>();
	const safeEntries: string[] = [];
	for (const rawEntry of (rawPath ?? "").split(path.delimiter)) {
		const trimmed = rawEntry.trim();
		if (!trimmed || !path.isAbsolute(trimmed)) continue;
		const resolved = path.resolve(trimmed);
		if (resolvedExclusions.some(root => isPathWithin(root, resolved))) continue;
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		safeEntries.push(resolved);
	}
	if (safeEntries.length > 0) return safeEntries.join(path.delimiter);
	return process.platform === "win32" ? undefined : DEFAULT_POSIX_FALLBACK_PATH;
}

export interface AntigravitySpawnEnvOptions {
	includeShellEnv?: boolean;
	excludedPathRoots?: readonly string[];
	rawPath?: string;
	rawShell?: string;
}

export function buildAntigravitySpawnEnv(
	geminiHome: string,
	options?: AntigravitySpawnEnvOptions,
): Record<string, string> {
	// Like the Homebrew wrapper: an update would replace the verified copy in place.
	const env: Record<string, string> = { GEMINI_HOME: geminiHome, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
	for (const key of [
		"HOME",
		"USERPROFILE",
		"SystemRoot",
		"TEMP",
		"TMP",
		"TMPDIR",
		"LANG",
		"DISPLAY",
		"WAYLAND_DISPLAY",
		"XDG_RUNTIME_DIR",
		"DBUS_SESSION_BUS_ADDRESS",
	]) {
		const value = process.env[key];
		if (value) env[key] = value;
	}
	if (options?.includeShellEnv) {
		for (const key of ["LC_ALL", "LC_CTYPE", "TERM", "USER", "LOGNAME"]) {
			const value = process.env[key];
			if (value) env[key] = value;
		}
		const excludedRoots = options.excludedPathRoots ?? [];
		const sanitizedPath = sanitizeAntigravityPath(options.rawPath ?? process.env.PATH, excludedRoots);
		if (sanitizedPath) env.PATH = sanitizedPath;
		const rawShell = (options.rawShell ?? process.env.SHELL)?.trim();
		if (rawShell && path.isAbsolute(rawShell)) {
			const resolvedShell = path.resolve(rawShell);
			if (!excludedRoots.some(root => isPathWithin(path.resolve(root), resolvedShell))) {
				env.SHELL = resolvedShell;
			}
		}
	}
	return env;
}

function normalizeAcpEffort(value: string | undefined): Effort | undefined {
	if (!value) return undefined;
	const lowered = value.trim().toLowerCase();
	switch (lowered) {
		case "minimal":
			return Effort.Minimal;
		case "low":
			return Effort.Low;
		case "medium":
		case "med":
			return Effort.Medium;
		case "high":
			return Effort.High;
		case "xhigh":
		case "extra":
			return Effort.XHigh;
		case "max":
			return Effort.Max;
		default:
			return undefined;
	}
}

function mapEffortToAcpThinkingValue(requested: Effort | undefined, offered: readonly string[]): string | undefined {
	if (!requested || offered.length === 0) return undefined;
	const exact = offered.find(value => normalizeAcpEffort(value) === requested);
	if (exact) return exact;
	const requestedIndex = ACP_EFFORT_ORDER.indexOf(requested);
	if (requestedIndex < 0) return undefined;
	// Prefer the nearest offered level without exceeding if possible, else nearest overall.
	let best: { value: string; distance: number } | undefined;
	for (const candidate of offered) {
		const normalized = normalizeAcpEffort(candidate);
		if (!normalized) continue;
		const candidateIndex = ACP_EFFORT_ORDER.indexOf(normalized);
		const distance = Math.abs(candidateIndex - requestedIndex);
		if (!best || distance < best.distance) {
			best = { value: candidate, distance };
		}
	}
	return best?.value;
}

function buildThinkingConfig(thinkingLevels: readonly string[], defaultLevel?: string): ThinkingConfig | undefined {
	const normalizedLevels: Effort[] = [];
	for (const raw of thinkingLevels) {
		const effort = normalizeAcpEffort(raw);
		if (effort && !normalizedLevels.includes(effort)) {
			normalizedLevels.push(effort);
		}
	}
	if (normalizedLevels.length === 0) return undefined;
	normalizedLevels.sort((a, b) => ACP_EFFORT_ORDER.indexOf(a) - ACP_EFFORT_ORDER.indexOf(b));
	const resolvedDefault = normalizeAcpEffort(defaultLevel);
	return {
		minLevel: normalizedLevels[0]!,
		maxLevel: normalizedLevels[normalizedLevels.length - 1]!,
		levels: normalizedLevels,
		defaultLevel: resolvedDefault && normalizedLevels.includes(resolvedDefault) ? resolvedDefault : undefined,
		mode: "google-level",
	};
}

function extractCachedStateFromSession(
	configOptions: readonly SessionConfigOption[],
	tierName: string | undefined,
	contextWindow: number,
): AntigravityCachedState {
	const modelConfig = selectAntigravityConfigByCategory(configOptions, "model");
	const thinkingConfig = selectAntigravityConfigByCategory(configOptions, "thought_level");
	const seen = new Set<string>();
	const models: AntigravityModelEntry[] = [];
	for (const entry of modelConfig?.entries ?? []) {
		const id = entry.value.trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const name = entry.name?.trim() ? displaySanitized(entry.name.trim()).slice(0, 120) : id;
		models.push({ id, name });
	}
	const defaultModelId = modelConfig?.selector.currentValue?.trim() || models[0]?.id || "gemini-4-neon";
	if (!seen.has(defaultModelId)) {
		models.unshift({ id: defaultModelId, name: defaultModelId });
	}
	const thinkingLevels = (thinkingConfig?.entries ?? [])
		.map(entry => entry.value.trim())
		.filter(value => value.length > 0);
	const defaultThinkingLevel = thinkingConfig?.selector.currentValue?.trim() || undefined;
	return {
		version: 1,
		authenticatedAt: Date.now(),
		tierName,
		defaultModelId,
		defaultThinkingLevel,
		contextWindow: contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW,
		models,
		thinkingLevels,
	};
}

function isValidCachedState(value: unknown): value is AntigravityCachedState {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<AntigravityCachedState>;
	if (candidate.version !== 1) return false;
	if (typeof candidate.defaultModelId !== "string" || candidate.defaultModelId.trim().length === 0) return false;
	if (!Array.isArray(candidate.models) || candidate.models.length === 0) return false;
	for (const entry of candidate.models) {
		if (!entry || typeof entry !== "object") return false;
		if (typeof entry.id !== "string" || entry.id.trim().length === 0) return false;
		if (typeof entry.name !== "string" || entry.name.trim().length === 0) return false;
	}
	if (!Array.isArray(candidate.thinkingLevels)) return false;
	return true;
}

export async function readAntigravityCachedState(
	agentDir: string = getAgentDir(),
): Promise<AntigravityCachedState | undefined> {
	const statePath = getAntigravityStatePath(agentDir);
	try {
		const raw = await Bun.file(statePath).text();
		const parsed: unknown = JSON.parse(raw);
		return isValidCachedState(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export async function writeAntigravityCachedState(
	state: AntigravityCachedState,
	agentDir: string = getAgentDir(),
): Promise<void> {
	const dir = getAntigravityPersonalDir(agentDir);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	await fs.chmod(dir, 0o700).catch(() => {});
	const statePath = getAntigravityStatePath(agentDir);
	await Bun.write(statePath, `${JSON.stringify(state, null, 2)}\n`);
	await fs.chmod(statePath, 0o600).catch(() => {});
}

export async function clearAntigravityCachedState(agentDir: string = getAgentDir()): Promise<void> {
	const statePath = getAntigravityStatePath(agentDir);
	await fs.rm(statePath, { force: true }).catch(() => {});
}

function extractMessageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.trim().length > 0) {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function messageSignature(message: Message | undefined): string {
	if (!message) return "";
	const text = extractMessageText(message);
	return `${message.role}:${message.timestamp}:${text.length}:${text.slice(0, 64)}`;
}

function buildHandoffTranscript(messages: readonly Message[]): string | undefined {
	if (messages.length === 0) return undefined;
	const lines: string[] = [];
	for (const message of messages) {
		if (message.role === "user" || message.role === "assistant" || message.role === "developer") {
			const text = extractMessageText(message).trim();
			if (!text) continue;
			const label = message.role === "user" ? "User" : message.role === "assistant" ? "Assistant" : "System";
			lines.push(`${label}: ${text}`);
		} else if (message.role === "toolResult") {
			const text = extractMessageText(message).trim();
			if (!text) continue;
			lines.push(`Tool(${message.toolName}): ${text.slice(0, 600)}`);
		}
	}
	if (lines.length === 0) return undefined;
	let transcript = lines.join("\n\n");
	if (transcript.length > MAX_HANDOFF_TRANSCRIPT_CHARS) {
		transcript = `…(earlier turns omitted)…\n\n${transcript.slice(-MAX_HANDOFF_TRANSCRIPT_CHARS)}`;
	}
	return `<skc_prior_conversation>\n${transcript}\n</skc_prior_conversation>\n\n`;
}

function buildPromptBlocksFromContext(
	context: Context,
	syncedMessageCount: number,
	supportsImagePrompt: boolean,
): ContentBlock[] {
	const messages = context.messages;
	// A fresh ACP session needs the old transcript, but the current turn (including
	// any developer-only follow-up) must never be truncated as handoff history.
	const start = syncedMessageCount || messages.findLastIndex(message => message.role === "assistant") + 1;
	const blocks: ContentBlock[] = [];
	if (!syncedMessageCount && start > 0) {
		const handoff = buildHandoffTranscript(messages.slice(0, start));
		if (handoff) blocks.push({ type: "text", text: handoff });
	}
	const priorBlockCount = blocks.length;
	for (const message of messages.slice(start)) {
		if (message.role !== "user" && message.role !== "developer") continue;
		const content =
			typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
		for (const item of content) {
			if (item.type === "text" && item.text) {
				const text = message.role === "developer" ? `<skc_developer>\n${item.text}\n</skc_developer>` : item.text;
				blocks.push({ type: "text", text });
			} else if (item.type === "image" && supportsImagePrompt) {
				blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
			}
		}
	}
	if (blocks.length === priorBlockCount) blocks.push({ type: "text", text: "Continue the conversation." });
	return blocks;
}

const ANTIGRAVITY_OMITTED_PROMPT_SECTIONS = [
	"inventory",
	"tool-priority",
	"lsp",
	"ast-tools",
	"images",
	"exploration",
] as const;

const ANTIGRAVITY_TOOL_DEPENDENT_LINE_PATTERNS = [
	/^- Run `[^`\n]*lsp[^`\n]* references` before modifying exported symbols\.\r?\n?/gm,
] as const;

function stripXmlSection(text: string, tagName: string): string {
	const pattern = new RegExp(`<${tagName}>[\\s\\S]*?</${tagName}>\\n?`, "g");
	return text.replace(pattern, "");
}

function extractTagBlock(text: string, openTag: string, closeTag: string): string | undefined {
	const start = text.indexOf(openTag);
	if (start < 0) return undefined;
	const end = text.indexOf(closeTag, start + openTag.length);
	if (end < 0) return undefined;
	return text.slice(start, end + closeTag.length);
}

export function buildCompactSystemPromptAppend(
	systemPrompt: string | readonly string[] | undefined,
	cwd: string,
	bridgedToolNames: readonly string[] = [],
): string | undefined {
	const headerParts = [
		`You are serving as the active model inside Sayknow-CLI (skc) for workspace ${cwd}. Follow user instructions directly and concisely.`,
	];
	if (bridgedToolNames.length > 0) {
		headerParts.push(
			[
				"<skc-acp-bridge>",
				`SKC exposes live session tools through the \`${SKC_ANTIGRAVITY_MCP_SERVER_NAME}\` Code Mode MCP server with two fixed tools: \`${CODE_MODE_SEARCH_TOOL_NAME}\` and \`${CODE_MODE_EXECUTE_TOOL_NAME}\`.`,
				`- Call \`${CODE_MODE_EXECUTE_TOOL_NAME}\` with JavaScript/TypeScript to invoke SKC tools via \`await skc.tools.<name>(args)\` or \`await skc.call(name, args)\`, read internal virtual URLs (\`skill://...\`, \`rule://...\`, \`memory://...\`, \`artifact://...\`, \`skc://...\`, \`agent://...\`, \`local://...\`) via \`await skc.readInternalUrl(url)\`, and chain or filter multiple SKC tool calls in a single script.`,
				`- Call \`${CODE_MODE_SEARCH_TOOL_NAME}\` (with \`query\` or JS \`code\` inspecting \`catalog.tools\`) whenever you need exact parameter schemas, or call \`await skc.listTools()\` inside \`${CODE_MODE_EXECUTE_TOOL_NAME}\` to inspect live/dynamically discovered tools.`,
				"- Calling `await skc.tools.skill({ name })` executes SKC's handoff/activation and returns the full rendered SKILL.md instructions directly in the tool response; follow them immediately.",
				"</skc-acp-bridge>",
			].join("\n"),
		);
	}
	const header = headerParts.join("\n\n");
	const combined =
		typeof systemPrompt === "string"
			? systemPrompt
			: Array.isArray(systemPrompt)
				? systemPrompt.join("\n\n")
				: undefined;
	if (!combined || combined.trim().length === 0) return header;
	// These sections and conditional lines describe SKC's native tools, which Antigravity
	// cannot call (live SKC tool names travel in the turn prompt), and they re-render
	// whenever the active tool set changes. Keeping them would reopen the ACP session
	// after every tool activation, because a changed append forces session/new.
	let candidate = combined.trim();
	for (const section of ANTIGRAVITY_OMITTED_PROMPT_SECTIONS) {
		candidate = stripXmlSection(candidate, section);
	}
	for (const pattern of ANTIGRAVITY_TOOL_DEPENDENT_LINE_PATTERNS) {
		candidate = candidate.replace(pattern, "");
	}
	candidate = candidate.trim();
	const budget = MAX_SYSTEM_PROMPT_APPEND_CHARS - header.length - 2;
	if (budget <= 0) return header;
	if (candidate.length <= budget) {
		return `${header}\n\n${candidate}`;
	}

	// Preserve highest-priority SKC blocks if still over budget.
	const priorityBlocks: string[] = [];
	for (const [open, close] of [
		["<skc-runtime>", "</skc-runtime>"],
		["<delegation>", "</delegation>"],
		["<detached-subagents>", "</detached-subagents>"],
		["<soul>", "</soul>"],
		["[PROJECT]", "[/PROJECT]"],
	] as const) {
		const block = extractTagBlock(candidate, open, close);
		if (block) priorityBlocks.push(block);
	}
	const prioritized = priorityBlocks.join("\n\n");
	if (prioritized.length > 0 && prioritized.length <= budget) {
		return `${header}\n\n${prioritized}`;
	}
	const source = prioritized.length > 0 ? prioritized : candidate;
	const body = `${source.slice(0, budget)}\n…(truncated)`;
	return `${header}\n\n${body}`;
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function usageFromPromptResponse(response: PromptResponse, liveContextUsed?: number, contextWindow?: number): Usage {
	const usage = response.usage;
	const output = Math.max(0, usage?.outputTokens ?? 0);
	const authoritativeContextUsed =
		typeof liveContextUsed === "number" && Number.isFinite(liveContextUsed) && liveContextUsed > 0
			? Math.floor(liveContextUsed)
			: 0;
	// Antigravity ACP runs multiple internal tool-calling sub-turns per `session/prompt`
	// and reports their cumulative sum in `PromptResponse.usage` (which exceeds 100% of
	// `contextWindow` on long turns), whereas `usage_update.used` reports the true live
	// context-window occupancy. Prefer `usage_update.used` whenever present so SKC's
	// status bar % and `classifyContextOverflow` track actual context fullness.
	if (authoritativeContextUsed > 0) {
		return {
			input: authoritativeContextUsed,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: authoritativeContextUsed,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}

	let input = Math.max(0, usage?.inputTokens ?? 0);
	let cacheRead = Math.max(0, usage?.cachedReadTokens ?? 0);
	let cacheWrite = Math.max(0, usage?.cachedWriteTokens ?? 0);
	let totalTokens = Math.max(input + output, usage?.totalTokens ?? 0);
	if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && totalTokens === 0) {
		return emptyUsage();
	}
	// Safety guard if `usage_update` was absent on a completed multi-step turn whose
	// cumulative billing sum exceeds `contextWindow`: avoid falsely triggering silent overflow.
	if (
		contextWindow &&
		contextWindow > 0 &&
		response.stopReason !== "refusal" &&
		(input + cacheRead + cacheWrite > contextWindow || totalTokens > contextWindow)
	) {
		const capped = Math.max(1, Math.floor(contextWindow * 0.95));
		input = capped;
		cacheRead = 0;
		cacheWrite = 0;
		totalTokens = capped;
	}
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

const ACP_QUOTA_ERROR_PATTERN =
	/\b(429|resource[_ ]exhausted|rate[_ -]?limit|quota|too many requests|limit reached|usage[_ -]?limit|weekly limit|5[- ]hour limit)\b/i;
const ACP_OVERLOADED_ERROR_PATTERN =
	/\b(503|502|504|overloaded|service[_ ]unavailable|temporarily unavailable|capacity|backend error|internal error)\b/i;
const ACP_TIMEOUT_ERROR_PATTERN = /\b(timed?\s*out|stalled|deadline exceeded|etimedout)\b/i;

export function classifyAntigravityTurnError(error: unknown): {
	message: string;
	status?: number;
	shouldDisposeConnection?: boolean;
} {
	if (error instanceof AntigravityLoginError) {
		return { message: error.message };
	}
	const raw = error instanceof Error ? error.message : String(error ?? "");
	if (ACP_QUOTA_ERROR_PATTERN.test(raw)) {
		return {
			message: "Antigravity ACP rate limit / quota exceeded (429).",
			status: 429,
		};
	}
	if (ACP_OVERLOADED_ERROR_PATTERN.test(raw)) {
		return {
			message: "Antigravity ACP service temporarily overloaded (503).",
			status: 503,
		};
	}
	if (ACP_TIMEOUT_ERROR_PATTERN.test(raw)) {
		return {
			message: raw.startsWith("Antigravity ")
				? raw
				: "Antigravity ACP stream timed out while waiting for a response.",
			shouldDisposeConnection: true,
		};
	}
	if (error instanceof Error && (raw.startsWith("Antigravity ") || raw.startsWith("Install the official"))) {
		return { message: raw };
	}
	return { message: "Antigravity ACP turn failed. Run /login google to reconnect." };
}

function resolveTurnIdleTimeoutMs(overrideMs?: number): number {
	if (typeof overrideMs === "number" && Number.isFinite(overrideMs)) {
		return overrideMs > 0 ? overrideMs : 0;
	}
	const envRaw = process.env.SKC_ANTIGRAVITY_IDLE_TIMEOUT_MS?.trim();
	if (envRaw) {
		const parsed = Number.parseInt(envRaw, 10);
		if (Number.isFinite(parsed)) {
			return parsed > 0 ? parsed : 0;
		}
	}
	return DEFAULT_TURN_IDLE_TIMEOUT_MS;
}

const DEFAULT_TOOL_TITLE_MAX_CHARS = 80;
const MAX_TOOL_ACTIVITY_OUTPUT_CHARS = 4_000;
const MAX_DIFF_PREVIEW_LINES = 12;
const SHELL_CHAIN_PATTERN = /\s(?:&&|\|\||\||;)\s/;
const WHOLE_SUFFIX_PATH_PATTERN = /^([^\r\n]+?\s+)((?:\.\.\/)+.+|\/(?!\/).+)$/;
const TRAVERSAL_PATH_TOKEN_PATTERN = /(^|[\s"'`(=:])((?:\.\.\/)+[^\s"'`<>|;,)]*)/g;
const ABSOLUTE_PATH_TOKEN_PATTERN = /(^|[\s"'`(=:])(\/(?!\/)[^\s"'`<>|;,)]+)/g;
const MCP_WRAPPER_TITLE_PATTERN = /^MCP\s+Tool\s+(execute|search)$/i;
const SKC_PREFIXED_MCP_TOOL_PATTERN = /^(?:mcp__)?skc[:/_.-]+(execute|search)$/i;
const BARE_CODE_MODE_TOOL_PATTERN = /^(execute|search)$/i;

function truncateWithEllipsis(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	if (maxChars === 1) return "…";
	return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isFilesystemRoot(dir: string): boolean {
	return path.dirname(dir) === dir;
}

function formatDisplayPath(
	resolvedPath: string,
	workspaceRoots: readonly string[],
	homeDir: string | undefined,
): { formatted: string; shortened: boolean } {
	const normalized = path.resolve(resolvedPath);
	for (const root of workspaceRoots) {
		if (normalized === root) {
			return { formatted: ".", shortened: true };
		}
		if (isPathWithin(root, normalized)) {
			return { formatted: path.relative(root, normalized), shortened: true };
		}
	}
	if (homeDir && !isFilesystemRoot(homeDir)) {
		if (normalized === homeDir) {
			return { formatted: "~", shortened: true };
		}
		if (isPathWithin(homeDir, normalized)) {
			return { formatted: `~/${path.relative(homeDir, normalized)}`, shortened: true };
		}
	}
	return { formatted: normalized, shortened: false };
}

/**
 * Normalize Antigravity ACP tool titles for compact display:
 * resolves relative traversal paths emitted against the staged server cwd
 * (e.g. `../../../../../../Volumes/.../README.md`) back into workspace-relative
 * or `~`-shortened paths, flattens multiline strings, and truncates with `…`.
 */
export function normalizeAntigravityToolTitle(rawTitle: string, options?: AntigravityTitleNormalizeOptions): string {
	const singleLine = displaySanitized(
		rawTitle
			.replace(/\r?\n+/g, " ")
			.replace(/\s{2,}/g, " ")
			.trim(),
	);
	if (!singleLine) return "";

	const workspaceRoots: string[] = [];
	for (const candidate of [options?.workspaceCwd, options?.workspaceRealpath]) {
		if (!candidate) continue;
		const resolved = path.resolve(candidate);
		if (!isFilesystemRoot(resolved) && !workspaceRoots.includes(resolved)) {
			workspaceRoots.push(resolved);
		}
	}
	workspaceRoots.sort((a, b) => b.length - a.length);

	const rawHome = options?.homeDir ?? os.homedir();
	const homeDir = rawHome ? path.resolve(rawHome) : undefined;
	const spawnCwd = options?.spawnCwd ? path.resolve(options.spawnCwd) : undefined;
	const isExecute = options?.kind === "execute";

	let text = singleLine;

	if (!isExecute && !SHELL_CHAIN_PATTERN.test(text)) {
		const wholeMatch = WHOLE_SUFFIX_PATH_PATTERN.exec(text);
		if (wholeMatch) {
			const prefix = wholeMatch[1];
			const rawPath = wholeMatch[2];
			const isTraversal = rawPath.startsWith("../");
			const remainderAfterLeadingTraversal = isTraversal ? rawPath.replace(/^(?:\.\.\/)+/, "") : rawPath;
			if (!remainderAfterLeadingTraversal.includes("..")) {
				if (isTraversal) {
					const base = spawnCwd ?? workspaceRoots[0];
					const isMultiParent = rawPath.startsWith("../../");
					if (base && (spawnCwd || isMultiParent)) {
						const resolved = path.resolve(base, rawPath);
						const { formatted, shortened } = formatDisplayPath(resolved, workspaceRoots, homeDir);
						if (spawnCwd || shortened) {
							text = `${prefix}${formatted}`;
						}
					}
				} else {
					const { formatted, shortened } = formatDisplayPath(rawPath, workspaceRoots, homeDir);
					if (shortened) {
						text = `${prefix}${formatted}`;
					}
				}
			}
		}
	}

	// Normalize relative traversal tokens first so workspace-prefix stripping never
	// cuts through the middle of a `../../../../../../...` path.
	text = text.replace(TRAVERSAL_PATH_TOKEN_PATTERN, (fullMatch, lead: string, token: string) => {
		const isMultiParent = token.startsWith("../../");
		const base = spawnCwd ?? workspaceRoots[0];
		if (!base) return fullMatch;
		if (isExecute) {
			if (!isMultiParent) return fullMatch;
			const resolved = path.resolve(base, token);
			const inWorkspace = workspaceRoots.some(root => resolved === root || isPathWithin(root, resolved));
			if (!inWorkspace) return fullMatch;
			const { formatted } = formatDisplayPath(resolved, workspaceRoots, homeDir);
			return `${lead}${formatted}`;
		}
		if (!spawnCwd && !isMultiParent) return fullMatch;
		const resolved = path.resolve(base, token);
		const { formatted, shortened } = formatDisplayPath(resolved, workspaceRoots, homeDir);
		if (!spawnCwd && !shortened) return fullMatch;
		return `${lead}${formatted}`;
	});

	for (const root of workspaceRoots) {
		const prefixWithSep = `${root}/`;
		if (!text.includes(prefixWithSep)) continue;
		const pattern = new RegExp(`(^|[\\s"'\`(=:])${escapeRegExp(prefixWithSep)}`, "g");
		text = text.replace(pattern, "$1");
	}

	text = text.replace(ABSOLUTE_PATH_TOKEN_PATTERN, (fullMatch, lead: string, token: string) => {
		const { formatted, shortened } = formatDisplayPath(token, workspaceRoots, homeDir);
		return shortened ? `${lead}${formatted}` : fullMatch;
	});

	const maxLength = options?.maxLength ?? DEFAULT_TOOL_TITLE_MAX_CHARS;
	return truncateWithEllipsis(text, maxLength);
}

function extractToolDisplayTitle(
	update: Extract<SessionNotification["update"], { sessionUpdate: "tool_call" | "tool_call_update" }>,
	fallback?: string,
	pathContext?: Pick<AntigravityTitleNormalizeOptions, "workspaceCwd" | "workspaceRealpath" | "spawnCwd">,
): string {
	const title = update.title?.trim();
	const name = "name" in update && typeof update.name === "string" ? update.name.trim() : undefined;
	const label = title || name || fallback || update.kind || "tool";
	return normalizeAntigravityToolTitle(label, {
		...pathContext,
		kind: update.kind ?? undefined,
		maxLength: DEFAULT_TOOL_TITLE_MAX_CHARS,
	});
}

function normalizeToolActivityOutput(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const clean = sanitizeText(raw)
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
		.trim();
	if (!clean) return undefined;
	if (clean.length <= MAX_TOOL_ACTIVITY_OUTPUT_CHARS) return clean;
	return `${clean.slice(0, MAX_TOOL_ACTIVITY_OUTPUT_CHARS - 1).trimEnd()}…`;
}

function formatDiffPreview(
	diff: Extract<ToolCallContent, { type: "diff" }>,
	pathContext?: Pick<AntigravityTitleNormalizeOptions, "workspaceCwd" | "workspaceRealpath" | "spawnCwd">,
): string {
	const displayPath = normalizeAntigravityToolTitle(diff.path, {
		...pathContext,
		maxLength: DEFAULT_TOOL_TITLE_MAX_CHARS,
	});
	const newLines = diff.newText.replace(/\r\n?/g, "\n").split("\n");
	if (diff.oldText === null || diff.oldText === undefined) {
		const preview = newLines.slice(0, MAX_DIFF_PREVIEW_LINES).map(line => `+ ${line}`);
		if (newLines.length > MAX_DIFF_PREVIEW_LINES) {
			preview.push(`… +${newLines.length - MAX_DIFF_PREVIEW_LINES} more lines`);
		}
		return `${displayPath}\n${preview.join("\n")}`;
	}
	const oldLines = diff.oldText.replace(/\r\n?/g, "\n").split("\n");
	let prefix = 0;
	while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
		prefix += 1;
	}
	let oldEnd = oldLines.length - 1;
	let newEnd = newLines.length - 1;
	while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
		oldEnd -= 1;
		newEnd -= 1;
	}
	const removed = oldLines.slice(prefix, oldEnd + 1);
	const added = newLines.slice(prefix, newEnd + 1);
	const lines: string[] = [`${displayPath} (-${removed.length}/+${added.length})`];
	for (const line of removed.slice(0, Math.floor(MAX_DIFF_PREVIEW_LINES / 2))) {
		lines.push(`- ${line}`);
	}
	for (const line of added.slice(0, Math.ceil(MAX_DIFF_PREVIEW_LINES / 2))) {
		lines.push(`+ ${line}`);
	}
	return lines.join("\n");
}

function extractTextFromContentArray(items: readonly unknown[]): string | undefined {
	const parts: string[] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const block = item as { type?: unknown; text?: unknown };
		if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
			parts.push(block.text);
		}
	}
	return parts.length > 0 ? parts.join("\n") : undefined;
}

function extractToolCallContentText(
	items: readonly ToolCallContent[],
	pathContext?: Pick<AntigravityTitleNormalizeOptions, "workspaceCwd" | "workspaceRealpath" | "spawnCwd">,
): string | undefined {
	const parts: string[] = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		if (item.type === "content") {
			const block = item.content;
			if (block.type === "text" && block.text.trim()) {
				parts.push(block.text);
			} else if (block.type === "resource" && "text" in block.resource && typeof block.resource.text === "string") {
				if (block.resource.text.trim()) parts.push(block.resource.text);
			} else if (block.type === "resource_link") {
				const label = block.name?.trim() || block.uri?.trim();
				if (label) parts.push(label);
			} else if (block.type === "image") {
				parts.push(`[image: ${block.mimeType}]`);
			}
		} else if (item.type === "diff") {
			parts.push(formatDiffPreview(item, pathContext));
		}
	}
	return normalizeToolActivityOutput(parts.join("\n"));
}

function extractRawOutputText(rawOutput: unknown): string | undefined {
	if (rawOutput === null || rawOutput === undefined) return undefined;
	if (typeof rawOutput === "string") return normalizeToolActivityOutput(rawOutput);
	if (typeof rawOutput === "number" || typeof rawOutput === "boolean") {
		return String(rawOutput);
	}
	if (Array.isArray(rawOutput)) {
		const blockText = extractTextFromContentArray(rawOutput);
		if (blockText) return normalizeToolActivityOutput(blockText);
		if (rawOutput.length === 0) return undefined;
		try {
			return normalizeToolActivityOutput(JSON.stringify(rawOutput));
		} catch {
			return undefined;
		}
	}
	if (typeof rawOutput === "object") {
		const record = rawOutput as Record<string, unknown>;
		const stdout = typeof record.stdout === "string" ? record.stdout.trim() : "";
		const stderr = typeof record.stderr === "string" ? record.stderr.trim() : "";
		if (stdout || stderr) {
			return normalizeToolActivityOutput([stdout, stderr].filter(Boolean).join("\n"));
		}
		for (const key of ["output", "text", "error", "message", "result"] as const) {
			const value = record[key];
			if (typeof value === "string" && value.trim()) {
				return normalizeToolActivityOutput(value);
			}
		}
		if (Array.isArray(record.content)) {
			const blockText = extractTextFromContentArray(record.content);
			if (blockText) return normalizeToolActivityOutput(blockText);
		}
		try {
			const serialized = JSON.stringify(rawOutput);
			if (serialized && serialized !== "{}") {
				return normalizeToolActivityOutput(serialized);
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function extractToolActivityOutput(
	update: Extract<SessionNotification["update"], { sessionUpdate: "tool_call" | "tool_call_update" }>,
	existingOutput: string | undefined,
	pathContext?: Pick<AntigravityTitleNormalizeOptions, "workspaceCwd" | "workspaceRealpath" | "spawnCwd">,
): string | undefined {
	if (Array.isArray(update.content) && update.content.length > 0) {
		const contentText = extractToolCallContentText(update.content, pathContext);
		if (contentText) return contentText;
	}
	if ("rawOutput" in update && update.rawOutput !== undefined) {
		const rawText = extractRawOutputText(update.rawOutput);
		if (rawText) return rawText;
	}
	return existingOutput;
}

function matchSkcMcpWrapperTool(
	update: Extract<SessionNotification["update"], { sessionUpdate: "tool_call" | "tool_call_update" }>,
	fallbackTitle?: string,
): "search" | "execute" | undefined {
	const rawTitle = update.title?.trim() || fallbackTitle?.trim() || "";
	const rawName = "name" in update && typeof update.name === "string" ? update.name.trim() : "";
	for (const candidate of [rawTitle, rawName]) {
		if (!candidate) continue;
		const mcpMatch = MCP_WRAPPER_TITLE_PATTERN.exec(candidate);
		if (mcpMatch) return mcpMatch[1]!.toLowerCase() as "search" | "execute";
		const skcMatch = SKC_PREFIXED_MCP_TOOL_PATTERN.exec(candidate);
		if (skcMatch) return skcMatch[1]!.toLowerCase() as "search" | "execute";
	}
	if (update.kind !== "execute" && rawName) {
		const bareMatch = BARE_CODE_MODE_TOOL_PATTERN.exec(rawName);
		if (bareMatch && (!rawTitle || BARE_CODE_MODE_TOOL_PATTERN.test(rawTitle))) {
			return bareMatch[1]!.toLowerCase() as "search" | "execute";
		}
	}
	return undefined;
}

async function terminateChild(child: AcpChildProcess): Promise<void> {
	if (child.exitCode !== null) return;
	try {
		child.kill();
	} catch {
		return;
	}
	const timer = setTimeout(() => {
		try {
			if (child.exitCode === null) child.kill("SIGKILL");
		} catch {
			// Ignore already-exited child.
		}
	}, 1000);
	timer.unref();
	try {
		await child.exited;
	} catch {
		// Ignore termination errors.
	} finally {
		clearTimeout(timer);
	}
}

const READ_ONLY_DENIED_TOOL_KINDS: ReadonlySet<string> = new Set(["edit", "delete", "move"]);

function selectAllowOption(
	request: RequestPermissionRequest,
	allowFallbackFirstNonReject = false,
): RequestPermissionResponse {
	// A subsequent tool call can activate planning within the same ACP turn.
	const allowOnce = request.options.find(opt => opt.kind === "allow_once");
	if (allowOnce) return { outcome: { outcome: "selected", optionId: allowOnce.optionId } };
	const allowAlways = request.options.find(opt => opt.kind === "allow_always");
	if (allowAlways) return { outcome: { outcome: "selected", optionId: allowAlways.optionId } };
	const byName = request.options.find(opt => /^(?:allow|approve|yes|confirm|proceed|accept)\b/i.test(opt.name.trim()));
	if (byName) return { outcome: { outcome: "selected", optionId: byName.optionId } };
	if (allowFallbackFirstNonReject) {
		const nonReject = request.options.find(opt => opt.kind !== "reject_once" && opt.kind !== "reject_always");
		if (nonReject) return { outcome: { outcome: "selected", optionId: nonReject.optionId } };
	}
	return { outcome: { outcome: "cancelled" } };
}

function selectRejectOption(request: RequestPermissionRequest): RequestPermissionResponse {
	const rejectOnce = request.options.find(opt => opt.kind === "reject_once");
	if (rejectOnce) return { outcome: { outcome: "selected", optionId: rejectOnce.optionId } };
	const rejectAlways = request.options.find(opt => opt.kind === "reject_always");
	if (rejectAlways) return { outcome: { outcome: "selected", optionId: rejectAlways.optionId } };
	return { outcome: { outcome: "cancelled" } };
}

const SHELL_METACHAR_PATTERN = /[;&|`$<>\n\r\0]/;
const GIT_UNSAFE_FLAG_PATTERN = /(?:^|\s)(?:-c|--config-env|--exec-path|--output|-o)(?:=|\s|$)/i;
const SKC_STATE_UNSAFE_VERB_PATTERN = /\b(?:clear|handoff|delete|reset)\b/i;
const SKC_BLUEPRINT_UNSAFE_FLAG_PATTERN =
	/(?:^|\s)(?:--artifact-file|--artifact-path)(?:=|\s|$)|\b(?:clear|handoff)\b/i;

function isReadOnlySafeShellTitle(title: string | null | undefined): boolean {
	const trimmed = (title ?? "").trim();
	if (!trimmed || SHELL_METACHAR_PATTERN.test(trimmed)) return false;
	if (/^git\s+(?:status|log|show|diff|blame|rev-parse|ls-files)(?:\s|$)/i.test(trimmed)) {
		return !GIT_UNSAFE_FLAG_PATTERN.test(trimmed);
	}
	if (/^skc\s+state\s+/i.test(trimmed)) {
		return !SKC_STATE_UNSAFE_VERB_PATTERN.test(trimmed);
	}
	if (/^skc\s+blueprint\s+--write(?:\s|$)/i.test(trimmed)) {
		return !SKC_BLUEPRINT_UNSAFE_FLAG_PATTERN.test(trimmed);
	}
	return false;
}

/**
 * The title is display text; when Antigravity also sends the raw command, both must
 * pass so a benign title cannot front a different command.
 */
function isReadOnlySafeShellRequest(toolCall: RequestPermissionRequest["toolCall"]): boolean {
	if (!isReadOnlySafeShellTitle(toolCall.title)) return false;
	const raw = toolCall.rawInput;
	if (!raw || typeof raw !== "object" || !("command" in raw)) return true;
	const command = (raw as { command?: unknown }).command;
	return typeof command === "string" && isReadOnlySafeShellTitle(command);
}

const RAW_INPUT_PATH_KEY_PATTERN = /^(?:absolute_?)?(?:path|file_?path|target_?file)$/i;

/**
 * Every path an Antigravity edit request names (locations, diffs, raw input), as
 * absolute paths in SKC's workspace spelling. Undefined when there is none or any
 * is relative: Antigravity resolves relative paths against its install directory
 * (`spawnCwd`), not the workspace, so they cannot be checked safely.
 */
export function collectAntigravityEditPaths(
	toolCall: RequestPermissionRequest["toolCall"],
	workspaceCwd: string,
	workspaceRealpath: string,
): string[] | undefined {
	const raw: unknown[] = [
		...(toolCall.locations ?? []).map(location => location.path),
		...(toolCall.content ?? []).flatMap(item => (item.type === "diff" ? [item.path] : [])),
	];
	if (toolCall.rawInput && typeof toolCall.rawInput === "object") {
		for (const [key, value] of Object.entries(toolCall.rawInput)) {
			if (RAW_INPUT_PATH_KEY_PATTERN.test(key)) raw.push(value);
		}
	}
	if (raw.length === 0) return undefined;
	const cwd = path.resolve(workspaceCwd);
	const realCwd = path.resolve(workspaceRealpath);
	const paths = new Set<string>();
	for (const value of raw) {
		if (typeof value !== "string" || !path.isAbsolute(value)) return undefined;
		const resolved = path.resolve(value);
		// Antigravity may report the realpath of a symlinked workspace; the guard's
		// allowlist compares against SKC's cwd spelling.
		const relative = path.relative(realCwd, resolved);
		const insideReal =
			realCwd !== cwd && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
		paths.add(insideReal ? path.join(cwd, relative) : resolved);
	}
	return [...paths];
}

/**
 * Resolve an Antigravity ACP permission request under the active permission policy.
 * Returns `undefined` in `"prompt"` mode so the caller delegates to interactive UI hooks.
 */
export function resolveAntigravityAutoPermission(
	request: RequestPermissionRequest,
	policy: AntigravityPermissionPolicy,
): RequestPermissionResponse | undefined {
	if (policy === "prompt") return undefined;
	if (policy === "yolo") {
		return selectAllowOption(request, true);
	}
	// Read-only subagent policy (architect / planner / critic): deny mutating file operations
	// and non-sanctioned shell executions while auto-approving read/search/MCP inspection calls.
	const kind = request.toolCall.kind;
	if (kind && READ_ONLY_DENIED_TOOL_KINDS.has(kind)) {
		return selectRejectOption(request);
	}
	if (kind === "execute" && !isReadOnlySafeShellRequest(request.toolCall)) {
		return selectRejectOption(request);
	}
	return selectAllowOption(request);
}

export class AntigravityAcpRuntime {
	#connection: LiveConnection | undefined;
	#activeTurn: ActiveTurnState | undefined;
	#hooks: AntigravityRuntimeHooks | undefined;
	#sessionBridge: AntigravitySessionBridge | undefined;
	#mcpBridge: AntigravityMcpBridge | undefined;
	#permissionPolicy: AntigravityPermissionPolicy = "prompt";
	#permissionReviewer: AntigravityPermissionReviewer | undefined;
	#activePermissionRequests = 0;
	/** One-shot summaries: refuse every tool permission and never wait on tools or a browser sign-in. */
	#textOnly = false;
	/** Running one-shots, so disposing this runtime never orphans their processes. */
	readonly #oneShots = new Set<AntigravityAcpRuntime>();
	#turnQueue: Promise<void> = Promise.resolve();
	#pendingTurns = 0;
	#prewarm: { readonly abort: AbortController; readonly done: Promise<void> } | undefined;
	#preparedPrompt?: { cwd: string; bridged: boolean; blocks: readonly string[]; append: string | undefined };
	#activeServerOverride: string | undefined;
	#activeCwd: string | undefined;
	#activeAgentDir: string | undefined;
	#cachedState: AntigravityCachedState | undefined;

	setUiHooks(hooks: AntigravityRuntimeHooks | undefined): void {
		this.#hooks = hooks;
	}

	setPermissionPolicy(policy: AntigravityPermissionPolicy): void {
		this.#permissionPolicy = policy;
	}

	async #getPlanningMode(): Promise<AntigravityWorkflowMode | undefined> {
		if (this.#hooks?.getDesiredMode?.() === "plan") return "plan";
		return this.#sessionBridge?.getPlanningMode?.();
	}

	#bridgePermission(request: RequestPermissionRequest, bridgeAttached: boolean): boolean | "confirm" | undefined {
		const { kind, title, rawInput, locations } = request.toolCall;
		// ACP can label Code Mode as execute. Never treat native command/path
		// evidence as an MCP call, even when the displayed name matches.
		const scoped = SKC_PREFIXED_MCP_TOOL_PATTERN.exec(title ?? "");
		const wrapper = MCP_WRAPPER_TITLE_PATTERN.exec(title ?? "");
		if (scoped || wrapper) {
			if (!bridgeAttached || locations?.length || (kind && !["execute", "search", "other"].includes(kind)))
				return false;
			if (rawInput != null) {
				if (typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
				if (Object.keys(rawInput).some(key => /^(command|commandLine|args|argv|cwd|path|shell|script)$/i.test(key)))
					return false;
				const tool = (scoped ?? wrapper)?.[1]?.toLowerCase();
				if ("ServerName" in rawInput && rawInput.ServerName !== "skc") return false;
				if ("ToolName" in rawInput && rawInput.ToolName !== tool) return false;
				// ACP labels Code Mode as native "execute" even for schema lookup.
				// Only the complete envelope for this live bridge can disambiguate it.
				if (wrapper && kind === "execute" && "Arguments" in rawInput) {
					const args = rawInput.Arguments;
					if (
						Object.keys(rawInput).length !== 3 ||
						!("ServerName" in rawInput) ||
						!("ToolName" in rawInput) ||
						typeof args !== "object" ||
						args === null ||
						Array.isArray(args)
					)
						return false;
					const keys = Object.keys(args);
					if (tool === "search") {
						return (
							keys.length > 0 &&
							Object.entries(args).every(
								([key, value]) => (key === "code" || key === "query") && typeof value === "string",
							)
						);
					}
					return (
						"code" in args &&
						typeof args.code === "string" &&
						keys.every(key => key === "code" || key === "timeoutMs") &&
						(!("timeoutMs" in args) || (typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)))
					);
				}
			}
			// A generic wrapper or native execute label alone cannot establish the target.
			return scoped && kind !== "execute" ? true : "confirm";
		}
		return undefined;
	}

	/** Planning permits inspection, safe shell commands and guard-approved workflow edits. */
	async #planningPermission(
		request: RequestPermissionRequest,
		planning: AntigravityPlanningMode,
		workspaceCwd: string,
		workspaceRealpath: string,
	): Promise<boolean> {
		const { kind } = request.toolCall;
		if (kind === "read" || kind === "search" || kind === "fetch" || kind === "think") return true;
		if (kind === "execute") return isReadOnlySafeShellRequest(request.toolCall);
		if (kind !== "edit" || planning === "plan") return false;
		const sessionBridge = this.#sessionBridge;
		const paths = collectAntigravityEditPaths(request.toolCall, workspaceCwd, workspaceRealpath);
		if (!sessionBridge?.assertNativeMutationAllowed || !paths) return false;
		try {
			await sessionBridge.assertNativeMutationAllowed(paths);
			return true;
		} catch (error) {
			logger.debug("Antigravity planning edit rejected by SKC workflow guard", {
				paths,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	getPermissionPolicy(): AntigravityPermissionPolicy {
		return this.#permissionPolicy;
	}

	setPermissionReviewer(reviewer: AntigravityPermissionReviewer | undefined): void {
		this.#permissionReviewer = reviewer;
	}

	clearPermissionReviewer(reviewer: AntigravityPermissionReviewer): void {
		if (this.#permissionReviewer === reviewer) {
			this.#permissionReviewer = undefined;
		}
	}

	setSessionBridge(bridge: AntigravitySessionBridge | undefined): void {
		this.#sessionBridge = bridge;
	}

	clearSessionBridge(bridge: AntigravitySessionBridge): void {
		if (this.#sessionBridge === bridge) {
			this.#sessionBridge = undefined;
		}
	}

	getCachedState(): AntigravityCachedState | undefined {
		return this.#cachedState;
	}

	setCachedState(state: AntigravityCachedState | undefined): void {
		this.#cachedState = state;
	}

	configureContext(options: { cwd?: string; agentDir?: string; serverOverride?: string }): void {
		if (options.cwd) this.#activeCwd = options.cwd;
		if (options.agentDir) this.#activeAgentDir = options.agentDir;
		if (options.serverOverride !== undefined) this.#activeServerOverride = options.serverOverride;
	}

	async login(options: AntigravityLoginOptions): Promise<AntigravityLoginResult> {
		if (!isLocalAntigravityTerminal()) {
			throw new AntigravityLoginError(
				"acp-failed",
				"Antigravity personal sign-in requires an interactive terminal on this machine, outside worker sessions.",
			);
		}
		const agentDir = options.agentDir ?? this.#activeAgentDir ?? getAgentDir();
		const serverOverride = options.serverOverride ?? process.env.SKC_ANTIGRAVITY_ACP_SERVER;
		this.#activeCwd = options.cwd;
		this.#activeAgentDir = agentDir;
		this.#activeServerOverride = serverOverride;

		this.#pendingTurns += 1; // Keeps prewarm() from racing this sign-in.
		let live: LiveConnection;
		try {
			await this.disposeConnection();
			live = await this.#openConnection({
				cwd: options.cwd,
				agentDir,
				serverOverride,
				signal: options.signal,
				onStatus: options.onStatus,
				signInTimeoutMs: SIGN_IN_TIMEOUT_MS,
			});
			this.#connection = live;
		} finally {
			this.#pendingTurns -= 1;
		}
		const state = extractCachedStateFromSession(live.configOptions, live.tierName, live.contextWindow);
		this.#cachedState = state;
		await writeAntigravityCachedState(state, agentDir);
		return { state };
	}

	async logout(agentDir: string = this.#activeAgentDir ?? getAgentDir()): Promise<void> {
		this.#cachedState = undefined; // Signed out: prewarm() must not reconnect.
		const live = this.#connection;
		if (live && !live.closed && live.supportsLogout) {
			try {
				await withDeadline(live.connection.logout({}), 5_000);
			} catch {
				// Best-effort protocol logout; local state cleanup always runs.
			}
		}
		await this.disposeConnection();
		await clearAntigravityCachedState(agentDir);
		await fs.rm(getAntigravityPersonalDir(agentDir), { recursive: true, force: true }).catch(() => {});
	}

	getPathDisplayContext(): Pick<AntigravityTitleNormalizeOptions, "workspaceCwd" | "workspaceRealpath" | "spawnCwd"> {
		return {
			workspaceCwd: this.#connection?.cwd ?? this.#activeCwd,
			workspaceRealpath: this.#connection?.cwdRealpath,
			spawnCwd: this.#connection?.spawnCwd,
		};
	}

	#preparePrompt(systemPrompt: Context["systemPrompt"], cwd: string, tools: readonly string[]): string | undefined {
		// The append depends on bridge presence, not the live tool names sent each turn.
		const bridged = tools.length > 0;
		const blocks = typeof systemPrompt === "string" ? [systemPrompt] : (systemPrompt ?? []);
		const last = this.#preparedPrompt;
		if (
			last &&
			last.cwd === cwd &&
			last.bridged === bridged &&
			last.blocks.length === blocks.length &&
			blocks.every((block, i) => block === last.blocks[i])
		)
			return last.append;
		const append = buildCompactSystemPromptAppend(systemPrompt, cwd, tools);
		this.#preparedPrompt = { cwd, bridged, blocks: [...blocks], append };
		return append;
	}

	/**
	 * Connects ahead of the first question so it does not wait for the launch and the Google
	 * sign-in check. Runs only for a signed-in account and never alongside a turn.
	 */
	prewarm(systemPrompt?: Context["systemPrompt"]): void {
		const cwd = this.#activeCwd;
		const agentDir = this.#activeAgentDir;
		if (!cwd || !agentDir || !this.#cachedState) return;
		// Prepare locally only: never submit workspace instructions before the user sends a turn.
		if (systemPrompt && !this.#pendingTurns) {
			this.#preparePrompt(systemPrompt, cwd, listBridgedToolNames(this.#sessionBridge));
		}
		if (this.#connection || this.#prewarm || this.#pendingTurns > 0) return;
		const abort = new AbortController();
		const done = this.#openConnection({
			cwd,
			agentDir,
			serverOverride: this.#activeServerOverride ?? process.env.SKC_ANTIGRAVITY_ACP_SERVER,
			signal: abort.signal,
			signInTimeoutMs: REQUEST_TIMEOUT_MS,
			openInitialSession: false,
		})
			.then(async live => {
				if (abort.signal.aborted) {
					await terminateChild(live.child);
					await live.cwdRemoved;
				} else if (!live.closed) this.#connection = live;
			})
			// The first turn connects again and reports the failure.
			.catch(error => logger.debug("Antigravity prewarm failed", { error: String(error) }))
			.finally(() => {
				this.#prewarm = undefined;
			});
		this.#prewarm = { abort, done };
		this.#turnQueue = done;
	}

	async disposeConnection(): Promise<void> {
		this.#prewarm?.abort.abort();
		await this.#prewarm?.done;
		const live = this.#connection;
		this.#connection = undefined;
		this.#preparedPrompt = undefined;
		if (live) {
			live.closed = true;
			await terminateChild(live.child);
			await live.cwdRemoved;
		}
		await this.#stopMcpBridge();
	}

	async dispose(): Promise<void> {
		this.#hooks = undefined;
		this.#sessionBridge = undefined;
		this.#permissionReviewer = undefined;
		await Promise.all([this.disposeConnection(), ...[...this.#oneShots].map(oneShot => oneShot.dispose())]);
	}

	async #ensureMcpServers(supportsHttpMcp: boolean): Promise<{ mcpServers: McpServer[]; bridgeAttached: boolean }> {
		if (!supportsHttpMcp || !this.#sessionBridge) {
			return { mcpServers: [], bridgeAttached: false };
		}
		if (!this.#mcpBridge) {
			this.#mcpBridge = new AntigravityMcpBridge({
				getSessionBridge: () => this.#sessionBridge,
				getActiveTurnSignal: () => this.#activeTurn?.signal,
				onToolActivity: activity => {
					const title = normalizeAntigravityToolTitle(activity.title, {
						...this.getPathDisplayContext(),
						maxLength: DEFAULT_TOOL_TITLE_MAX_CHARS,
					});
					if (activity.status === "in_progress") {
						this.#hooks?.onProgress?.(title);
					} else {
						const output = normalizeToolActivityOutput(activity.output);
						this.#hooks?.onToolActivity?.({
							toolCallId: activity.toolCallId,
							title,
							kind: "mcp",
							status: activity.status,
							...(output ? { output } : {}),
						});
						this.#hooks?.onProgress?.(undefined);
					}
				},
				onCodeModeCallHandled: toolName => {
					if (this.#activeTurn) {
						this.#activeTurn.suppressedBridgeWrappers[toolName] += 1;
					}
				},
			});
		}
		const serverConfig = await this.#mcpBridge.start();
		return { mcpServers: [serverConfig], bridgeAttached: true };
	}

	async #stopMcpBridge(): Promise<void> {
		const bridge = this.#mcpBridge;
		this.#mcpBridge = undefined;
		if (bridge) {
			await bridge.stop();
		}
	}

	streamTurn(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const stream = new AssistantMessageEventStream();
		const prev = this.#turnQueue;
		const nextTurn = Promise.withResolvers<void>();
		this.#turnQueue = nextTurn.promise;
		this.#pendingTurns += 1;

		void (async () => {
			const cancelPrewarm = () => this.#prewarm?.abort.abort();
			options?.signal?.addEventListener("abort", cancelPrewarm, { once: true });
			await prev.catch(() => {});
			options?.signal?.removeEventListener("abort", cancelPrewarm);
			try {
				await this.#executeTurn(model, context, options, stream);
			} finally {
				this.#pendingTurns -= 1;
				nextTurn.resolve();
			}
		})();

		return stream;
	}

	/**
	 * Tool-less one-shot (compaction, handoff). When a live authenticated connection is
	 * already open and workspace-compatible, opens an isolated tool-less ACP session on it
	 * concurrently (skipping codesign + OAuth startup without blocking `#turnQueue`);
	 * otherwise runs on its own short-lived connection.
	 */
	streamOneShot(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const stream = new AssistantMessageEventStream();
		const cwd = this.#activeCwd ?? process.cwd();
		const agentDir = this.#activeAgentDir ?? getAgentDir();
		const serverOverride = this.#activeServerOverride ?? process.env.SKC_ANTIGRAVITY_ACP_SERVER;
		const serverKey = serverOverride ?? "homebrew-cask";
		const live = this.#connection;

		void (async () => {
			if (
				live &&
				!this.#textOnly &&
				(await canReuseConnectionForWorkspace(live, cwd, agentDir, serverKey)) &&
				!live.closed
			) {
				await this.#executeConcurrentOneShot(live, cwd, model, context, options, stream);
				return;
			}
			const oneShot = new AntigravityAcpRuntime();
			oneShot.#textOnly = true;
			oneShot.configureContext({
				cwd: this.#activeCwd,
				agentDir: this.#activeAgentDir,
				serverOverride: this.#activeServerOverride,
			});
			this.#oneShots.add(oneShot);
			try {
				await oneShot.#executeTurn(model, context, options, stream);
			} finally {
				await oneShot
					.dispose()
					.catch(error => logger.debug("Antigravity one-shot cleanup failed", { error: String(error) }));
				this.#oneShots.delete(oneShot);
			}
		})();

		return stream;
	}

	async #resolveServer(
		cwd: string,
		agentDir: string,
		serverOverride: string | undefined,
	): Promise<StagedAntigravityServer> {
		if (serverOverride) {
			let validated: string;
			try {
				validated = await validateAntigravityLoginServer(serverOverride, cwd);
			} catch {
				throw new AntigravityLoginError(
					"server-rejected",
					"Antigravity ACP server path was rejected. Set SKC_ANTIGRAVITY_ACP_SERVER to a trusted installation outside this workspace.",
				);
			}
			return {
				server: validated,
				launchArgs: [],
			};
		}
		const result = await stageInstalledAntigravityCliDetailed(cwd, undefined, agentDir);
		if (!result.ok) {
			if (result.reason === "signature-invalid") {
				throw new AntigravityLoginError(
					"server-rejected",
					"Found Antigravity CLI, but its Google code signature verification failed. Reinstall with `brew reinstall --cask antigravity-cli` or set SKC_ANTIGRAVITY_ACP_SERVER.",
				);
			}
			if (result.reason === "staging-failed") {
				throw new AntigravityLoginError(
					"server-rejected",
					"Found Antigravity CLI, but could not stage a trusted executable. Check directory permissions on your SKC agent directory or set SKC_ANTIGRAVITY_ACP_SERVER.",
				);
			}
			throw new AntigravityLoginError(
				"server-missing",
				process.platform === "darwin"
					? "Antigravity CLI not found. Check `command -v agy` in the terminal that starts SKC. If missing, install with `brew install --cask antigravity-cli`, then retry /login."
					: "Antigravity CLI auto-discovery is available on macOS. Set SKC_ANTIGRAVITY_ACP_SERVER to a trusted server path.",
			);
		}
		// Even YOLO must route permissions through SKC: a skill can activate mid-turn.
		return result.staged;
	}

	async #openConnection(params: {
		cwd: string;
		agentDir: string;
		serverOverride?: string;
		signal?: AbortSignal;
		onStatus?: (message: string) => void;
		signInTimeoutMs: number;
		systemPromptAppend?: string;
		openInitialSession?: boolean;
	}): Promise<LiveConnection> {
		const resolved = await this.#resolveServer(params.cwd, params.agentDir, params.serverOverride);
		if (isAbortSignalAborted(params.signal)) {
			throw new AntigravityLoginError("cancelled", "Antigravity ACP request cancelled.");
		}
		const geminiHome = getAntigravityPersonalDir(params.agentDir);
		await fs.mkdir(geminiHome, { recursive: true, mode: 0o700 });
		await fs.chmod(geminiHome, 0o700).catch(() => {});

		const excludedPathRoots = await resolveWorkspaceBoundaryRoots(params.cwd);
		const env = buildAntigravitySpawnEnv(geminiHome, {
			includeShellEnv: true,
			excludedPathRoots,
		});
		// Antigravity resolves relative paths here. The staged binary's folder is shared, so a file
		// written there would show up in other projects: give each connection its own empty folder.
		const privateCwd = params.serverOverride
			? undefined
			: await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "skc-antigravity-cwd-"));
		const serverCwd = privateCwd ?? path.dirname(resolved.server);
		const spawnCwd = await fs.realpath(serverCwd).catch(() => path.resolve(serverCwd));
		const cwdRealpath = await fs.realpath(params.cwd).catch(() => path.resolve(params.cwd));
		const child = Bun.spawn(
			[resolved.server, ...resolved.launchArgs, ...(process.platform === "linux" ? ["--uid="] : [])],
			{
				cwd: serverCwd,
				env,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const cwdRemoved = child.exited
			.then(() => (privateCwd ? fs.rm(privateCwd, { recursive: true, force: true }) : undefined))
			.catch(() => {});
		let stderrTail = "";
		if (child.stderr) {
			const stderrReader = child.stderr.getReader();
			const stderrDecoder = new TextDecoder();
			void (async () => {
				try {
					while (true) {
						const { value, done } = await stderrReader.read();
						if (done) break;
						if (!value) continue;
						stderrTail += stderrDecoder.decode(value, { stream: true });
						if (stderrTail.length > 4_000) {
							stderrTail = stderrTail.slice(-4_000);
						}
					}
				} catch {
					// Best-effort diagnostics only.
				} finally {
					stderrReader.releaseLock();
				}
			})();
		}

		let liveRef: LiveConnection | undefined;
		const oneShotTurns = new Map<string, ActiveTurnState>();
		const connection = new ClientSideConnection(
			() => ({
				requestPermission: async (request: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
					const oneShotTurn = oneShotTurns.get(request.sessionId);
					if (oneShotTurn) {
						if (oneShotTurn.cancelled || isAbortSignalAborted(oneShotTurn.signal)) {
							return { outcome: { outcome: "cancelled" } };
						}
						oneShotTurn.onActivity?.();
						return selectRejectOption(request);
					}
					const turn = this.#activeTurn;
					if (!turn || turn.cancelled || isAbortSignalAborted(turn.signal)) {
						return { outcome: { outcome: "cancelled" } };
					}
					turn.onActivity?.();
					if (this.#textOnly) return selectRejectOption(request);
					// Missing state never relaxes an in-flight plan. Only a verified
					// executor transition can restore the normal permission handler.
					const mode = turn.planning === "plan" ? "plan" : await this.#getPlanningMode();
					const planning = mode === "voyage-execution" ? undefined : (mode ?? turn.planning);
					const readOnlyBridge =
						this.#permissionPolicy === "read-only" &&
						request.toolCall.kind === "execute" &&
						MCP_WRAPPER_TITLE_PATTERN.test(request.toolCall.title ?? "");
					if (planning || readOnlyBridge) {
						// Code Mode runs against this session's restricted tool catalog, not a native shell.
						const bridge = this.#bridgePermission(
							request,
							!!this.#sessionBridge &&
								liveRef?.bridgeAttached === true &&
								liveRef.sessionId === request.sessionId,
						);
						const allowed =
							bridge ??
							(planning &&
								(await this.#planningPermission(
									request,
									planning,
									liveRef?.cwd ?? params.cwd,
									liveRef?.cwdRealpath ?? cwdRealpath,
								)));
						const once = request.options.filter(opt => opt.kind === "allow_once" || opt.kind === "reject_once");
						const single = { ...request, options: once };
						if (allowed === true) {
							const allow = once.find(opt => opt.kind === "allow_once");
							return allow
								? { outcome: { outcome: "selected", optionId: allow.optionId } }
								: selectRejectOption(single);
						}
						const handler = readOnlyBridge ? undefined : this.#hooks?.onPermissionRequest;
						let reason = readOnlyBridge ? "SKC read-only bridge blocked" : `SKC planning blocked (${planning})`;
						if (allowed === "confirm" && handler && once.some(opt => opt.kind === "allow_once")) {
							this.#activePermissionRequests += 1;
							try {
								const { outcome } = await handler(
									{
										...single,
										toolCall: {
											...request.toolCall,
											title: `Unverified MCP server: ${request.toolCall.title}`,
										},
									},
									turn.signal,
								);
								if (turn.cancelled || isAbortSignalAborted(turn.signal) || outcome.outcome === "cancelled") {
									return { outcome: { outcome: "cancelled" } };
								}
								const choice = once.find(opt => opt.optionId === outcome.optionId);
								if (choice?.kind === "allow_once") return { outcome };
								if (choice?.kind === "reject_once") reason = "User declined";
							} catch {
								reason = "SKC permission prompt unavailable";
							} finally {
								this.#activePermissionRequests--;
								turn.onActivity?.();
							}
						}
						this.#hooks?.onToolActivity?.({
							toolCallId: request.toolCall.toolCallId,
							title: `${reason}: ${normalizeAntigravityToolTitle(
								request.toolCall.title ?? request.toolCall.kind ?? "tool",
								{
									workspaceCwd: liveRef?.cwd ?? params.cwd,
									workspaceRealpath: liveRef?.cwdRealpath ?? cwdRealpath,
									spawnCwd: liveRef?.spawnCwd ?? spawnCwd,
									kind: request.toolCall.kind ?? undefined,
									maxLength: 70,
								},
							)}`,
							kind: request.toolCall.kind ?? undefined,
							status: "failed",
						});
						return selectRejectOption(single);
					}
					const autoDecision = resolveAntigravityAutoPermission(request, this.#permissionPolicy);
					if (autoDecision) {
						return autoDecision;
					}
					this.#activePermissionRequests += 1;
					try {
						const reviewer = this.#permissionReviewer;
						if (reviewer) {
							try {
								const verdict = await reviewer(request, turn.signal);
								if (turn.cancelled || isAbortSignalAborted(turn.signal)) {
									return { outcome: { outcome: "cancelled" } };
								}
								if (verdict === "allow") {
									const normalized = normalizeAntigravityToolTitle(
										request.toolCall.title ?? request.toolCall.kind ?? "tool",
										{
											workspaceCwd: liveRef?.cwd ?? params.cwd,
											workspaceRealpath: liveRef?.cwdRealpath ?? cwdRealpath,
											spawnCwd: liveRef?.spawnCwd ?? spawnCwd,
											kind: request.toolCall.kind ?? undefined,
											maxLength: 70,
										},
									);
									this.#hooks?.onToolActivity?.({
										toolCallId: request.toolCall.toolCallId,
										title: `Auto-reviewed allow: ${normalized}`,
										kind: request.toolCall.kind ?? undefined,
										status: "completed",
									});
									return selectAllowOption(request, true);
								}
								if (verdict === "deny") {
									const normalized = normalizeAntigravityToolTitle(
										request.toolCall.title ?? request.toolCall.kind ?? "tool",
										{
											workspaceCwd: liveRef?.cwd ?? params.cwd,
											workspaceRealpath: liveRef?.cwdRealpath ?? cwdRealpath,
											spawnCwd: liveRef?.spawnCwd ?? spawnCwd,
											kind: request.toolCall.kind ?? undefined,
											maxLength: 70,
										},
									);
									this.#hooks?.onToolActivity?.({
										toolCallId: request.toolCall.toolCallId,
										title: `Auto-reviewed deny: ${normalized}`,
										kind: request.toolCall.kind ?? undefined,
										status: "failed",
									});
									return selectRejectOption(request);
								}
							} catch {
								// Fall through to interactive confirmation on reviewer error.
							}
						}
						const handler = this.#hooks?.onPermissionRequest;
						if (!handler) {
							return { outcome: { outcome: "cancelled" } };
						}
						try {
							const decision = await handler(request, turn.signal);
							if (turn.cancelled || isAbortSignalAborted(turn.signal)) {
								return { outcome: { outcome: "cancelled" } };
							}
							return decision;
						} catch {
							return { outcome: { outcome: "cancelled" } };
						}
					} finally {
						this.#activePermissionRequests = Math.max(0, this.#activePermissionRequests - 1);
						turn.onActivity?.();
					}
				},
				sessionUpdate: (notification: SessionNotification) => {
					const oneShotTurn = oneShotTurns.get(notification.sessionId);
					if (oneShotTurn) {
						this.#handleOneShotSessionUpdate(oneShotTurn, notification);
						return;
					}
					if (!liveRef || notification.sessionId !== liveRef.sessionId) return;
					this.#handleSessionUpdate(liveRef, notification);
				},
			}),
			ndJsonStream(
				new WritableStream<Uint8Array>({
					async write(bytes) {
						if ((await child.stdin.write(bytes)) < bytes.byteLength) {
							throw new Error("Antigravity ACP input closed.");
						}
						await child.stdin.flush();
					},
				}),
				child.stdout,
			),
		);

		let stage = "initialize";
		try {
			const exitedBeforeReady = child.exited.then(() => {
				throw new Error("Antigravity ACP server exited.");
			});
			const ready = async (): Promise<LiveConnection> => {
				const hello = await withDeadline(
					connection.initialize({
						protocolVersion: PROTOCOL_VERSION,
						clientCapabilities: {},
						clientInfo: { name: APP_NAME, version: VERSION },
					}),
					REQUEST_TIMEOUT_MS,
					params.signal,
				);
				if (
					hello.protocolVersion !== PROTOCOL_VERSION ||
					!hello.authMethods?.some(method => method.id === AUTH_METHOD)
				) {
					throw new Error("Unsupported Antigravity ACP server or missing personal Google sign-in.");
				}

				stage = "complete Google sign-in";
				params.onStatus?.(
					"Signing in to Google Antigravity (ACP)… Complete sign-in in the browser if prompted. (Esc to cancel)",
				);
				const authResult = await withDeadline(
					connection.authenticate({ methodId: AUTH_METHOD }),
					params.signInTimeoutMs,
					params.signal,
				);
				const tierName = readAntigravityTierName(authResult);

				const supportsSystemPromptAppend = readSupportsSystemPromptAppend(hello);
				const supportsHttpMcp = readSupportsHttpMcp(hello);
				let sessionId = "";
				let configOptions: SessionConfigOption[] = [];
				let bridgeAttached = false;
				let systemPromptHash: string | undefined;
				if (params.openInitialSession !== false) {
					stage = "open session";
					const mcp = await this.#ensureMcpServers(supportsHttpMcp);
					bridgeAttached = mcp.bridgeAttached;
					const newSessionParams =
						supportsSystemPromptAppend && params.systemPromptAppend
							? {
									cwd: params.cwd,
									mcpServers: mcp.mcpServers,
									_meta: { antigravity: { systemPrompt: { append: params.systemPromptAppend } } },
								}
							: { cwd: params.cwd, mcpServers: mcp.mcpServers };
					const session = await withDeadline(
						connection.newSession(newSessionParams),
						REQUEST_TIMEOUT_MS,
						params.signal,
					);
					sessionId = session.sessionId;
					configOptions = session.configOptions ?? [];
					systemPromptHash = params.systemPromptAppend;
				}
				const live: LiveConnection = {
					child,
					cwdRemoved,
					connection,
					cwd: params.cwd,
					cwdRealpath,
					spawnCwd,
					serverPath: resolved.server,
					spawnEnvPath: env.PATH,
					spawnEnvShell: env.SHELL,
					agentDir: params.agentDir,
					serverKey: params.serverOverride ?? "homebrew-cask",
					supportsSystemPromptAppend,
					supportsImagePrompt: hello.agentCapabilities?.promptCapabilities?.image === true,
					supportsLogout: readSupportsLogout(hello),
					supportsHttpMcp,
					oneShotTurns,
					bridgeAttached,
					sessionId,
					configOptions,
					tierName,
					contextWindow: DEFAULT_CONTEXT_WINDOW,
					syncedMessageCount: 0,
					systemPromptHash,
					getStderrTail: () => stderrTail,
					closed: false,
				};
				liveRef = live;
				return live;
			};

			const live = await Promise.race([ready(), exitedBeforeReady]);
			void child.exited.then(() => {
				live.closed = true;
				if (this.#connection === live) {
					this.#connection = undefined;
				}
			});
			return live;
		} catch (error) {
			await terminateChild(child);
			await cwdRemoved;
			if (error instanceof AntigravityLoginError) throw error;
			if (isAbortSignalAborted(params.signal)) {
				throw new AntigravityLoginError("cancelled", "Login cancelled for antigravity-acp");
			}
			logger.debug("Antigravity ACP connection setup failed", { stage });
			throw new AntigravityLoginError(
				"acp-failed",
				`Antigravity could not ${stage}. Verify the official ACP server and your Google account access.`,
			);
		}
	}

	async #openFreshAcpSession(live: LiveConnection, systemPromptAppend: string | undefined): Promise<void> {
		const { mcpServers, bridgeAttached } = await this.#ensureMcpServers(live.supportsHttpMcp);
		const newSessionParams =
			live.supportsSystemPromptAppend && systemPromptAppend
				? {
						cwd: live.cwd,
						mcpServers,
						_meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } },
					}
				: { cwd: live.cwd, mcpServers };
		const session = await withDeadline(live.connection.newSession(newSessionParams), REQUEST_TIMEOUT_MS);
		live.sessionId = session.sessionId;
		live.configOptions = session.configOptions ?? [];
		live.bridgeAttached = bridgeAttached;
		live.syncedMessageCount = 0;
		live.syncedLastSignature = undefined;
		live.systemPromptHash = systemPromptAppend;
	}

	#closeOpenContentBlocks(turn: ActiveTurnState): void {
		if (turn.thinkingIndex !== undefined) {
			const block = turn.partial.content[turn.thinkingIndex] as ThinkingContent | undefined;
			turn.stream.push({
				type: "thinking_end",
				contentIndex: turn.thinkingIndex,
				content: block?.thinking ?? "",
				partial: turn.partial,
			});
			turn.thinkingIndex = undefined;
		}
		if (turn.textIndex !== undefined) {
			const block = turn.partial.content[turn.textIndex] as TextContent | undefined;
			turn.stream.push({
				type: "text_end",
				contentIndex: turn.textIndex,
				content: block?.text ?? "",
				partial: turn.partial,
			});
			turn.textIndex = undefined;
		}
	}

	#handleSessionUpdate(live: LiveConnection, notification: SessionNotification): void {
		const { update } = notification;
		this.#activeTurn?.onActivity?.();
		if (update.sessionUpdate === "config_option_update") {
			live.configOptions = update.configOptions;
			return;
		}
		if (update.sessionUpdate === "usage_update") {
			if (typeof update.size === "number" && update.size > 0) {
				live.contextWindow = update.size;
			}
			if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
				live.contextUsed = Math.floor(update.used);
				if (this.#activeTurn) {
					this.#activeTurn.lastUsageUsed = live.contextUsed;
				}
			}
			return;
		}
		if (update.sessionUpdate === "session_info_update") {
			const rawTitle = update.title;
			if (typeof rawTitle === "string" && rawTitle.trim().length > 0) {
				const cleanTitle = displaySanitized(rawTitle.trim()).slice(0, 80);
				if (cleanTitle) this.#hooks?.onSessionTitle?.(cleanTitle);
			}
			return;
		}

		const turn = this.#activeTurn;
		if (!turn || turn.cancelled) return;

		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			const existing = turn.toolCalls.get(update.toolCallId);
			const pathContext = {
				workspaceCwd: live.cwd,
				workspaceRealpath: live.cwdRealpath,
				spawnCwd: live.spawnCwd,
			};
			const title = extractToolDisplayTitle(update, existing?.title, pathContext);
			const kind = update.kind ?? existing?.kind ?? undefined;
			const output = extractToolActivityOutput(update, existing?.output, pathContext);
			if (update.status === "completed" || update.status === "failed") {
				if (update.status === "failed") turn.firstFailedTool ??= title;
				turn.toolCalls.delete(update.toolCallId);
				if (!turn.reportedToolCallIds.has(update.toolCallId)) {
					turn.reportedToolCallIds.add(update.toolCallId);
					const matchedWrapper = matchSkcMcpWrapperTool(update, existing?.title);
					if (matchedWrapper && turn.suppressedBridgeWrappers[matchedWrapper] > 0) {
						turn.suppressedBridgeWrappers[matchedWrapper] -= 1;
					} else {
						this.#hooks?.onToolActivity?.({
							toolCallId: update.toolCallId,
							title,
							kind,
							status: update.status,
							...(output ? { output } : {}),
						});
					}
				}
				const remaining = [...turn.toolCalls.values()].at(-1);
				this.#hooks?.onProgress?.(
					remaining
						? `Antigravity: ${truncateWithEllipsis(remaining.title, DEFAULT_TOOL_TITLE_MAX_CHARS)}`
						: undefined,
				);
			} else {
				turn.toolCalls.set(update.toolCallId, { title, kind, ...(output ? { output } : {}) });
				this.#hooks?.onProgress?.(`Antigravity: ${truncateWithEllipsis(title, DEFAULT_TOOL_TITLE_MAX_CHARS)}`);
			}
			return;
		}

		this.#handleTurnContentChunk(turn, update);
	}

	#handleOneShotSessionUpdate(turn: ActiveTurnState, notification: SessionNotification): void {
		const { update } = notification;
		turn.onActivity?.();
		if (turn.cancelled) return;
		if (update.sessionUpdate === "usage_update") {
			if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
				turn.lastUsageUsed = Math.floor(update.used);
			}
			return;
		}
		if (
			(update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
			update.status === "failed"
		) {
			turn.firstFailedTool ??= extractToolDisplayTitle(update);
			return;
		}
		this.#handleTurnContentChunk(turn, update);
	}

	#handleTurnContentChunk(turn: ActiveTurnState, update: SessionNotification["update"]): void {
		if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
			const delta = sanitizeStreamChunk(update.content.text);
			if (!delta) return;
			if (turn.textIndex !== undefined) {
				const block = turn.partial.content[turn.textIndex] as TextContent | undefined;
				turn.stream.push({
					type: "text_end",
					contentIndex: turn.textIndex,
					content: block?.text ?? "",
					partial: turn.partial,
				});
				turn.textIndex = undefined;
			}
			if (turn.thinkingIndex === undefined) {
				const thinkingBlock: ThinkingContent = { type: "thinking", thinking: "" };
				turn.partial.content.push(thinkingBlock);
				turn.thinkingIndex = turn.partial.content.length - 1;
				turn.stream.push({
					type: "thinking_start",
					contentIndex: turn.thinkingIndex,
					partial: turn.partial,
				});
			}
			const block = turn.partial.content[turn.thinkingIndex] as ThinkingContent;
			block.thinking += delta;
			if (turn.ttft === undefined) turn.ttft = Date.now() - turn.startTime;
			turn.stream.push({
				type: "thinking_delta",
				contentIndex: turn.thinkingIndex,
				delta,
				partial: turn.partial,
			});
			return;
		}

		if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
			const delta = sanitizeStreamChunk(update.content.text);
			if (!delta) return;
			if (turn.thinkingIndex !== undefined) {
				const block = turn.partial.content[turn.thinkingIndex] as ThinkingContent | undefined;
				turn.stream.push({
					type: "thinking_end",
					contentIndex: turn.thinkingIndex,
					content: block?.thinking ?? "",
					partial: turn.partial,
				});
				turn.thinkingIndex = undefined;
			}
			if (turn.textIndex === undefined) {
				const textBlock: TextContent = { type: "text", text: "" };
				turn.partial.content.push(textBlock);
				turn.textIndex = turn.partial.content.length - 1;
				turn.stream.push({
					type: "text_start",
					contentIndex: turn.textIndex,
					partial: turn.partial,
				});
			}
			const block = turn.partial.content[turn.textIndex] as TextContent;
			block.text += delta;
			if (turn.ttft === undefined) turn.ttft = Date.now() - turn.startTime;
			turn.stream.push({
				type: "text_delta",
				contentIndex: turn.textIndex,
				delta,
				partial: turn.partial,
			});
		}
	}

	async #syncSessionConfigOptions(
		connection: ClientSideConnection,
		sessionId: string,
		initialConfigOptions: SessionConfigOption[],
		modelId: string,
		requestedReasoning: Effort | undefined,
		desiredMode: "default" | "plan",
		signal?: AbortSignal,
	): Promise<SessionConfigOption[]> {
		let configOptions = initialConfigOptions;
		const modelConfig = selectAntigravityConfigByCategory(configOptions, "model");
		if (modelConfig && modelConfig.selector.currentValue !== modelId) {
			const offered = modelConfig.entries.some(entry => entry.value === modelId);
			if (!offered) {
				throw new Error(`Antigravity model "${displaySanitized(modelId)}" is not available for this account.`);
			}
			const response = await withDeadline(
				connection.setSessionConfigOption({
					sessionId,
					configId: modelConfig.selector.id,
					value: modelId,
				}),
				REQUEST_TIMEOUT_MS,
				signal,
			);
			configOptions = response.configOptions;
			if (selectAntigravityConfigByCategory(configOptions, "model")?.selector.currentValue !== modelId) {
				throw new Error("Antigravity did not confirm model selection.");
			}
		}

		const thinkingConfig = selectAntigravityConfigByCategory(configOptions, "thought_level");
		if (thinkingConfig && requestedReasoning) {
			const offered = thinkingConfig.entries.map(entry => entry.value);
			const mapped = mapEffortToAcpThinkingValue(requestedReasoning, offered);
			if (mapped && thinkingConfig.selector.currentValue !== mapped) {
				const response = await withDeadline(
					connection.setSessionConfigOption({
						sessionId,
						configId: thinkingConfig.selector.id,
						value: mapped,
					}),
					REQUEST_TIMEOUT_MS,
					signal,
				);
				configOptions = response.configOptions;
			}
		}

		const modeConfig = selectAntigravityConfigByCategory(configOptions, "mode");
		if (
			modeConfig &&
			modeConfig.selector.currentValue !== desiredMode &&
			modeConfig.entries.some(entry => entry.value === desiredMode)
		) {
			const response = await withDeadline(
				connection.setSessionConfigOption({
					sessionId,
					configId: modeConfig.selector.id,
					value: desiredMode,
				}),
				REQUEST_TIMEOUT_MS,
				signal,
			);
			configOptions = response.configOptions;
		}
		return configOptions;
	}

	async #syncModelAndThinking(
		live: LiveConnection,
		modelId: string,
		requestedReasoning: Effort | undefined,
		desiredMode: "default" | "plan",
		signal?: AbortSignal,
	): Promise<void> {
		live.configOptions = await this.#syncSessionConfigOptions(
			live.connection,
			live.sessionId,
			live.configOptions,
			modelId,
			requestedReasoning,
			desiredMode,
			signal,
		);
	}

	#finishPrompt(turn: ActiveTurnState, response: PromptResponse): void {
		const { partial, stream } = turn;
		const refused = response.stopReason === "refusal";
		if (
			refused ||
			(response.stopReason === "end_turn" &&
				!partial.content.some(block => block.type === "text" && block.text.trim()))
		) {
			partial.stopReason = "error";
			partial.errorMessage = refused
				? "Antigravity refused the request."
				: `Antigravity ended without a visible reply.${turn.firstFailedTool ? ` First failed tool: ${turn.firstFailedTool}.` : ""} Check tool activity before retrying; actions may already have run.`;
			stream.push({ type: "error", reason: "error", error: partial });
		} else {
			partial.stopReason = response.stopReason === "max_tokens" ? "length" : "stop";
			stream.push({ type: "done", reason: partial.stopReason, message: partial });
		}
		stream.end(partial);
	}

	async #executeConcurrentOneShot(
		live: LiveConnection,
		cwd: string,
		model: Model<Api>,
		context: Context,
		options: SimpleStreamOptions | undefined,
		stream: AssistantMessageEventStream,
	): Promise<void> {
		const startTime = Date.now();
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: startTime,
		};
		const turn: ActiveTurnState = {
			stream,
			partial,
			signal: options?.signal,
			startTime,
			toolCalls: new Map(),
			reportedToolCallIds: new Set(),
			suppressedBridgeWrappers: { search: 0, execute: 0 },
			thinkingIndex: undefined,
			textIndex: undefined,
			ttft: undefined,
			cancelled: false,
		};

		stream.push({ type: "start", partial });

		if (isAbortSignalAborted(options?.signal)) {
			partial.stopReason = "aborted";
			partial.errorMessage = "Request aborted";
			partial.duration = Date.now() - startTime;
			stream.push({ type: "error", reason: "aborted", error: partial });
			stream.end(partial);
			return;
		}

		let oneShotSessionId: string | undefined;
		let abortHandler: (() => void) | undefined;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const systemPromptAppend = buildCompactSystemPromptAppend(context.systemPrompt, cwd, []);
			const newSessionParams =
				live.supportsSystemPromptAppend && systemPromptAppend
					? {
							cwd,
							mcpServers: [],
							_meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } },
						}
					: { cwd, mcpServers: [] };
			const session = await withDeadline(
				live.connection.newSession(newSessionParams),
				REQUEST_TIMEOUT_MS,
				options?.signal,
			);
			oneShotSessionId = session.sessionId;
			live.oneShotTurns.set(oneShotSessionId, turn);

			await this.#syncSessionConfigOptions(
				live.connection,
				oneShotSessionId,
				session.configOptions ?? [],
				model.id,
				options?.reasoning,
				"default",
				options?.signal,
			);

			const promptBlocks = buildPromptBlocksFromContext(context, 0, live.supportsImagePrompt);
			if (!live.supportsSystemPromptAppend && systemPromptAppend) {
				promptBlocks.unshift({ type: "text", text: systemPromptAppend });
			}

			const sessionId = oneShotSessionId;
			const promptPromise = live.connection.prompt({ sessionId, prompt: promptBlocks });
			const abortDeferred = Promise.withResolvers<PromptResponse>();
			if (options?.signal) {
				abortHandler = () => {
					turn.cancelled = true;
					void withDeadline(
						live.connection.cancel({ sessionId }).then(() => promptPromise),
						CANCEL_GRACE_MS,
					)
						.catch(() => undefined)
						.finally(() => abortDeferred.resolve({ stopReason: "cancelled" }));
				};
				options.signal.addEventListener("abort", abortHandler, { once: true });
			}

			const idleDeferred = Promise.withResolvers<never>();
			const idleTimeoutMs = resolveTurnIdleTimeoutMs(options?.streamIdleTimeoutMs);
			const armIdleWatchdog = () => {
				if (idleTimer) clearTimeout(idleTimer);
				if (idleTimeoutMs <= 0 || turn.cancelled) return;
				idleTimer = setTimeout(() => {
					if (turn.cancelled) return;
					const seconds = Math.max(1, Math.round(idleTimeoutMs / 1000));
					void live.connection.cancel({ sessionId }).catch(() => undefined);
					idleDeferred.reject(new Error(`Antigravity ACP stream stalled after ${seconds}s with no activity.`));
				}, idleTimeoutMs);
				idleTimer.unref?.();
			};
			turn.onActivity = () => armIdleWatchdog();
			armIdleWatchdog();

			const childExited = live.child.exited.then(() => {
				throw new Error("Antigravity ACP server exited unexpectedly.");
			});

			const response = await Promise.race([promptPromise, abortDeferred.promise, idleDeferred.promise, childExited]);
			if (idleTimer) {
				clearTimeout(idleTimer);
				idleTimer = undefined;
			}
			this.#closeOpenContentBlocks(turn);
			partial.usage = usageFromPromptResponse(
				response,
				turn.lastUsageUsed,
				model.contextWindow || live.contextWindow,
			);
			partial.duration = Date.now() - startTime;
			partial.ttft = turn.ttft;

			if (turn.cancelled || response.stopReason === "cancelled" || isAbortSignalAborted(options?.signal)) {
				partial.stopReason = "aborted";
				partial.errorMessage = "Request aborted";
				stream.push({ type: "error", reason: "aborted", error: partial });
				stream.end(partial);
				return;
			}

			this.#finishPrompt(turn, response);
		} catch (error) {
			if (idleTimer) {
				clearTimeout(idleTimer);
				idleTimer = undefined;
			}
			this.#closeOpenContentBlocks(turn);
			partial.duration = Date.now() - startTime;
			partial.ttft = turn.ttft;
			if (turn.cancelled || isAbortSignalAborted(options?.signal)) {
				partial.stopReason = "aborted";
				partial.errorMessage = "Request aborted";
				stream.push({ type: "error", reason: "aborted", error: partial });
				stream.end(partial);
				return;
			}
			const classified = classifyAntigravityTurnError(error);
			const rawStderr = live.getStderrTail?.().trim();
			const stderrSuffix = rawStderr ? ` (stderr: ${displaySanitized(rawStderr).slice(-400)})` : "";
			partial.stopReason = "error";
			partial.errorMessage = `${classified.message}${stderrSuffix}`;
			if (classified.status !== undefined) {
				partial.errorStatus = classified.status;
			}
			stream.push({ type: "error", reason: "error", error: partial });
			stream.end(partial);
		} finally {
			if (idleTimer) clearTimeout(idleTimer);
			if (abortHandler && options?.signal) {
				options.signal.removeEventListener("abort", abortHandler);
			}
			if (oneShotSessionId) {
				live.oneShotTurns.delete(oneShotSessionId);
			}
		}
	}

	async #executeTurn(
		model: Model<Api>,
		context: Context,
		options: SimpleStreamOptions | undefined,
		stream: AssistantMessageEventStream,
	): Promise<void> {
		const startTime = Date.now();
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: startTime,
		};
		const turn: ActiveTurnState = {
			stream,
			partial,
			signal: options?.signal,
			startTime,
			toolCalls: new Map(),
			reportedToolCallIds: new Set(),
			suppressedBridgeWrappers: { search: 0, execute: 0 },
			thinkingIndex: undefined,
			textIndex: undefined,
			ttft: undefined,
			cancelled: false,
		};

		stream.push({ type: "start", partial });

		if (isAbortSignalAborted(options?.signal)) {
			partial.stopReason = "aborted";
			partial.errorMessage = "Request aborted";
			partial.duration = Date.now() - startTime;
			stream.push({ type: "error", reason: "aborted", error: partial });
			stream.end(partial);
			return;
		}

		const cwd = this.#activeCwd ?? process.cwd();
		const agentDir = this.#activeAgentDir ?? getAgentDir();
		const serverOverride = this.#activeServerOverride ?? process.env.SKC_ANTIGRAVITY_ACP_SERVER;

		let live = this.#connection;
		let abortHandler: (() => void) | undefined;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			const mode = await this.#getPlanningMode();
			turn.planning = mode === "voyage-execution" ? undefined : mode;
			const bridgedToolNames = listBridgedToolNames(this.#sessionBridge, mode);
			const systemPromptAppend = this.#preparePrompt(context.systemPrompt, cwd, bridgedToolNames);
			const serverKey = serverOverride ?? "homebrew-cask";
			let cwdChanged = false;
			if (!live || !(await canReuseConnectionForWorkspace(live, cwd, agentDir, serverKey))) {
				await this.disposeConnection();
				live = await this.#openConnection({
					cwd,
					agentDir,
					serverOverride,
					signal: options?.signal,
					signInTimeoutMs: this.#textOnly ? REQUEST_TIMEOUT_MS : SIGN_IN_TIMEOUT_MS,
					systemPromptAppend,
				});
				this.#connection = live;
			} else if (live.cwd !== cwd) {
				live.cwd = cwd;
				live.cwdRealpath = await fs.realpath(cwd).catch(() => path.resolve(cwd));
				cwdChanged = true;
			}

			// The MCP catalog is live. Only the stable system prompt, workspace change,
			// initial prewarmed session, and MCP attachment require session/new; turn-local
			// instructions and tool names travel in prompt.
			const needsInitialSession = !live.sessionId;
			const needsBridgeAttach = live.supportsHttpMcp && Boolean(this.#sessionBridge) && !live.bridgeAttached;
			const needsPromptSync = live.systemPromptHash !== systemPromptAppend;
			const prefixChanged =
				live.syncedMessageCount > 0 &&
				(context.messages.length <= live.syncedMessageCount ||
					messageSignature(context.messages[live.syncedMessageCount - 1]) !== live.syncedLastSignature);
			if (needsInitialSession || cwdChanged || needsBridgeAttach || needsPromptSync || prefixChanged) {
				await this.#openFreshAcpSession(live, systemPromptAppend);
			}

			await this.#syncModelAndThinking(
				live,
				model.id,
				options?.reasoning,
				// Voyage already has execution approval. Keep its SKC goal guard, not a second provider plan.
				turn.planning && turn.planning !== "voyage" ? "plan" : "default",
				options?.signal,
			);

			const promptBlocks = buildPromptBlocksFromContext(context, live.syncedMessageCount, live.supportsImagePrompt);
			if (turn.planning || live.bridgeAttached) {
				promptBlocks.unshift({
					type: "text",
					text: prompt.render(turnContextPrompt, {
						tools: live.bridgeAttached ? bridgedToolNames.join(", ") : "",
						planning: turn.planning,
						planMode: turn.planning === "plan",
						voyage: turn.planning === "voyage",
					}),
				});
			}
			if (!live.supportsSystemPromptAppend && !live.syncedMessageCount && systemPromptAppend) {
				promptBlocks.unshift({ type: "text", text: systemPromptAppend });
			}

			this.#activeTurn = turn;
			const activeLive = live;
			const promptPromise = activeLive.connection.prompt({
				sessionId: activeLive.sessionId,
				prompt: promptBlocks,
			});
			const abortDeferred = Promise.withResolvers<PromptResponse>();
			if (options?.signal) {
				abortHandler = () => {
					turn.cancelled = true;
					void withDeadline(
						activeLive.connection.cancel({ sessionId: activeLive.sessionId }).then(() => promptPromise),
						CANCEL_GRACE_MS,
					)
						.catch(() => undefined)
						.finally(() => abortDeferred.resolve({ stopReason: "cancelled" }));
				};
				options.signal.addEventListener("abort", abortHandler, { once: true });
			}

			const idleDeferred = Promise.withResolvers<never>();
			const idleTimeoutMs = resolveTurnIdleTimeoutMs(options?.streamIdleTimeoutMs);
			let silentWindows = 0;
			const armIdleWatchdog = () => {
				if (idleTimer) clearTimeout(idleTimer);
				if (idleTimeoutMs <= 0 || turn.cancelled) return;
				idleTimer = setTimeout(() => {
					if (turn.cancelled) return;
					// Do not trip the watchdog while waiting on user permission or an active SKC MCP tool.
					if (this.#activePermissionRequests > 0 || (this.#mcpBridge?.activeCallCount ?? 0) > 0) {
						armIdleWatchdog();
						return;
					}
					// Antigravity goes silent while it waits on its own background command or
					// timer, but keeps that tool call open. Silence is only a stall without one.
					silentWindows += 1;
					if (!this.#textOnly && turn.toolCalls.size > 0 && silentWindows < OPEN_TOOL_IDLE_WINDOWS) {
						armIdleWatchdog();
						return;
					}
					const seconds = Math.max(1, Math.round((idleTimeoutMs * silentWindows) / 1000));
					void activeLive.connection.cancel({ sessionId: activeLive.sessionId }).catch(() => undefined);
					idleDeferred.reject(new Error(`Antigravity ACP stream stalled after ${seconds}s with no activity.`));
				}, idleTimeoutMs);
				idleTimer.unref?.();
			};
			turn.onActivity = () => {
				silentWindows = 0;
				armIdleWatchdog();
			};
			armIdleWatchdog();

			const childExited = activeLive.child.exited.then(() => {
				throw new Error("Antigravity ACP server exited unexpectedly.");
			});

			const response = await Promise.race([promptPromise, abortDeferred.promise, idleDeferred.promise, childExited]);
			if (idleTimer) {
				clearTimeout(idleTimer);
				idleTimer = undefined;
			}
			this.#closeOpenContentBlocks(turn);
			partial.usage = usageFromPromptResponse(
				response,
				turn.lastUsageUsed ?? activeLive.contextUsed,
				model.contextWindow || activeLive.contextWindow,
			);
			partial.duration = Date.now() - startTime;
			partial.ttft = turn.ttft;

			if (turn.cancelled || response.stopReason === "cancelled" || isAbortSignalAborted(options?.signal)) {
				partial.stopReason = "aborted";
				partial.errorMessage = "Request aborted";
				stream.push({ type: "error", reason: "aborted", error: partial });
				stream.end(partial);
				return;
			}

			// Record synced conversation position (including this assistant turn that AgentLoop will append).
			activeLive.syncedMessageCount = context.messages.length + 1;
			activeLive.syncedLastSignature = messageSignature(partial);

			this.#finishPrompt(turn, response);
		} catch (error) {
			if (idleTimer) {
				clearTimeout(idleTimer);
				idleTimer = undefined;
			}
			this.#closeOpenContentBlocks(turn);
			partial.duration = Date.now() - startTime;
			partial.ttft = turn.ttft;
			if (turn.cancelled || isAbortSignalAborted(options?.signal)) {
				partial.stopReason = "aborted";
				partial.errorMessage = "Request aborted";
				stream.push({ type: "error", reason: "aborted", error: partial });
				stream.end(partial);
				return;
			}
			const classified = classifyAntigravityTurnError(error);
			const rawStderr = live?.getStderrTail?.().trim();
			const stderrSuffix = rawStderr ? ` (stderr: ${displaySanitized(rawStderr).slice(-400)})` : "";
			if (classified.shouldDisposeConnection) {
				await this.disposeConnection();
			}
			partial.stopReason = "error";
			partial.errorMessage = `${classified.message}${stderrSuffix}`;
			if (classified.status !== undefined) {
				partial.errorStatus = classified.status;
			}
			stream.push({ type: "error", reason: "error", error: partial });
			stream.end(partial);
		} finally {
			if (idleTimer) clearTimeout(idleTimer);
			if (abortHandler && options?.signal) {
				options.signal.removeEventListener("abort", abortHandler);
			}
			if (this.#activeTurn === turn) {
				this.#activeTurn = undefined;
			}
			this.#hooks?.onProgress?.(undefined);
		}
	}
}

let sharedRuntime: AntigravityAcpRuntime | undefined;
let cleanupRegistered = false;

export function getAntigravityAcpRuntime(): AntigravityAcpRuntime {
	if (!sharedRuntime) {
		sharedRuntime = new AntigravityAcpRuntime();
	}
	if (!cleanupRegistered) {
		cleanupRegistered = true;
		postmortem.register("antigravity-acp-cleanup", async () => {
			await sharedRuntime?.dispose();
		});
	}
	return sharedRuntime;
}

export async function disposeAntigravityAcpRuntime(): Promise<void> {
	await sharedRuntime?.dispose();
}

export function registerAntigravityAcpProvider(
	modelRegistry: ModelRegistry,
	state: AntigravityCachedState,
	runtime: AntigravityAcpRuntime = getAntigravityAcpRuntime(),
): void {
	runtime.setCachedState(state);
	const thinkingConfig = buildThinkingConfig(state.thinkingLevels, state.defaultThinkingLevel);
	const models = state.models.map(entry => ({
		id: entry.id,
		name: entry.name,
		api: ANTIGRAVITY_ACP_API as Api,
		baseUrl: ANTIGRAVITY_ACP_BASE_URL,
		reasoning: Boolean(thinkingConfig),
		thinking: thinkingConfig,
		input: ["text", "image"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: state.contextWindow || DEFAULT_CONTEXT_WINDOW,
		maxTokens: DEFAULT_MAX_TOKENS,
	}));

	modelRegistry.registerProvider(ANTIGRAVITY_ACP_PROVIDER_ID, {
		api: ANTIGRAVITY_ACP_API as Api,
		baseUrl: ANTIGRAVITY_ACP_BASE_URL,
		apiKey: ANTIGRAVITY_ACP_API_KEY,
		streamSimple: (model, context, options) =>
			options?.toolChoice === "none"
				? runtime.streamOneShot(model, context, options)
				: runtime.streamTurn(model, context, options),
		models,
	});
}

export async function hydrateAntigravityAcpProvider(
	modelRegistry: ModelRegistry,
	options?: {
		cwd?: string;
		agentDir?: string;
		serverOverride?: string;
		permissionPolicy?: AntigravityPermissionPolicy;
		runtime?: AntigravityAcpRuntime;
	},
): Promise<boolean> {
	const agentDir = options?.agentDir ?? getAgentDir();
	const state = await readAntigravityCachedState(agentDir);
	if (!state) return false;
	const runtime = options?.runtime ?? getAntigravityAcpRuntime();
	runtime.configureContext({
		cwd: options?.cwd,
		agentDir,
		serverOverride: options?.serverOverride,
	});
	if (options?.permissionPolicy) {
		runtime.setPermissionPolicy(options.permissionPolicy);
	}
	registerAntigravityAcpProvider(modelRegistry, state, runtime);
	return true;
}

export function formatAntigravityPermissionTitle(
	request: RequestPermissionRequest,
	options?: Pick<AntigravityTitleNormalizeOptions, "workspaceCwd" | "workspaceRealpath" | "spawnCwd" | "homeDir">,
): string {
	const rawTitle = request.toolCall.title?.trim() || request.toolCall.kind || "tool action";
	const cleanTitle = normalizeAntigravityToolTitle(rawTitle, {
		...options,
		kind: request.toolCall.kind ?? undefined,
		maxLength: 140,
	});
	return `Antigravity permission: ${cleanTitle}`;
}
