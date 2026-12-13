import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	ClientSideConnection,
	type ContentBlock,
	type InitializeResponse,
	ndJsonStream,
	PROTOCOL_VERSION,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionNotification,
} from "@agentclientprotocol/sdk";
import {
	type Api,
	type AssistantMessage,
	type Context,
	Effort,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingConfig,
	type ThinkingContent,
	type Usage,
} from "@sayknow-cli/ai";
import { AssistantMessageEventStream } from "@sayknow-cli/ai/utils/event-stream";
import { logger, postmortem, sanitizeText } from "@sayknow-cli/utils";
import { APP_NAME, getAgentDir, VERSION } from "@sayknow-cli/utils/dirs";
import type { ModelRegistry } from "../config/model-registry";

export const ANTIGRAVITY_ACP_PROVIDER_ID = "antigravity-acp";
export const ANTIGRAVITY_ACP_API = "antigravity-acp";
export const ANTIGRAVITY_ACP_API_KEY = "antigravity-acp-session";
export const ANTIGRAVITY_ACP_BASE_URL = "antigravity-acp://local";

const AUTH_METHOD = "oauth-personal";
const REQUEST_TIMEOUT_MS = 30_000;
const SIGN_IN_TIMEOUT_MS = 300_000;
const CANCEL_GRACE_MS = 500;
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const DEFAULT_MAX_TOKENS = 65_536;
const MAX_SYSTEM_PROMPT_APPEND_CHARS = 16_000;
const MAX_HANDOFF_TRANSCRIPT_CHARS = 24_000;
const STATE_FILE_NAME = "skc-provider-state.json";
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
}

export type AntigravityToolActivityHandler = (activity: AntigravityToolActivity) => void;
export type AntigravitySessionTitleHandler = (title: string) => void;
export type AntigravityDesiredModeProvider = () => "default" | "plan";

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
	cleanup: () => Promise<void>;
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
	readonly toolCalls: Map<string, { title: string; kind?: string }>;
	thinkingIndex: number | undefined;
	textIndex: number | undefined;
	ttft: number | undefined;
	cancelled: boolean;
}

interface LiveConnection {
	readonly child: AcpChildProcess;
	readonly connection: ClientSideConnection;
	readonly cleanupStage: () => Promise<void>;
	readonly cwd: string;
	readonly agentDir: string;
	readonly serverKey: string;
	readonly supportsSystemPromptAppend: boolean;
	readonly supportsImagePrompt: boolean;
	readonly supportsLogout: boolean;
	sessionId: string;
	configOptions: SessionConfigOption[];
	tierName?: string;
	contextWindow: number;
	syncedMessageCount: number;
	syncedLastSignature?: string;
	systemPromptHash?: string;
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

export async function validateAntigravityLoginServer(server: string, workspace: string): Promise<string> {
	const reject = () => new Error("Antigravity ACP requires a trusted absolute server path outside the workspace.");
	if (!path.isAbsolute(server) || typeof process.getuid !== "function") throw reject();
	const executable = path.resolve(server);
	const uid = process.getuid();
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

async function findHomebrewAntigravityCli(caskRoots: readonly string[]): Promise<string | undefined> {
	for (const caskRoot of caskRoots) {
		const caskDirectory = path.join(caskRoot, "antigravity-cli");
		let versions: string[];
		try {
			versions = await fs.readdir(caskDirectory);
		} catch {
			continue;
		}
		for (const version of versions.sort().reverse()) {
			const executable = path.join(caskDirectory, version, "antigravity");
			try {
				const stats = await fs.lstat(executable);
				if (stats.isFile() && !stats.isSymbolicLink()) return executable;
			} catch {
				// Try the next installed version.
			}
		}
	}
	return undefined;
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

/**
 * Finds the Homebrew cask executable on macOS, stages a verified copy in a private
 * SKC-owned directory, and returns a handle whose `cleanup()` removes the staging dir.
 */
export async function stageInstalledAntigravityCli(
	workspace: string,
	caskRoots: readonly string[] = HOMEBREW_CASK_ROOTS,
	agentDir: string = getAgentDir(),
): Promise<StagedAntigravityServer | undefined> {
	if (process.platform !== "darwin") return undefined;
	const source = await findHomebrewAntigravityCli(caskRoots);
	if (!source) return undefined;

	let staging: string | undefined;
	try {
		const stagingRoot = path.join(agentDir, "antigravity-cli");
		await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
		await fs.chmod(stagingRoot, 0o700);
		staging = await fs.mkdtemp(`${await fs.realpath(stagingRoot)}${path.sep}`);
		await fs.chmod(staging, 0o700);
		const executable = path.join(staging, "cli");
		await fs.copyFile(source, executable);
		await fs.chmod(executable, 0o700);
		if (!(await verifyStagedAntigravityCli(executable))) {
			await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
			return undefined;
		}
		const trusted = await validateAntigravityLoginServer(executable, workspace);
		const stagingDir = staging;
		let cleaned = false;
		return {
			server: trusted,
			launchArgs: ["acp"],
			cleanup: async () => {
				if (cleaned) return;
				cleaned = true;
				await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
			},
		};
	} catch {
		if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
		return undefined;
	}
}

/**
 * Finds the Homebrew cask executable, stages it in a private SKC-owned directory,
 * and removes that directory after `use` settles.
 */
export async function withInstalledAntigravityCli<T>(
	workspace: string,
	use: (server: string) => Promise<T>,
	caskRoots: readonly string[] = HOMEBREW_CASK_ROOTS,
): Promise<T | undefined> {
	const staged = await stageInstalledAntigravityCli(workspace, caskRoots);
	if (!staged) return undefined;
	try {
		return await use(staged.server);
	} finally {
		await staged.cleanup();
	}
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
	const env: Record<string, string> = { GEMINI_HOME: geminiHome };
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
	includePriorHandoff: boolean,
	supportsImagePrompt: boolean,
): ContentBlock[] {
	const messages = context.messages;
	let lastUserIndex = -1;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (messages[index]?.role === "user") {
			lastUserIndex = index;
			break;
		}
	}
	const priorMessages = includePriorHandoff && lastUserIndex > 0 ? messages.slice(0, lastUserIndex) : [];
	const handoffPrefix = buildHandoffTranscript(priorMessages);
	const blocks: ContentBlock[] = [];
	if (lastUserIndex >= 0) {
		const userMessage = messages[lastUserIndex]!;
		if (typeof userMessage.content === "string") {
			const combined = `${handoffPrefix ?? ""}${userMessage.content}`;
			if (combined.length > 0) blocks.push({ type: "text", text: combined });
		} else if (Array.isArray(userMessage.content)) {
			let prepended = false;
			for (const item of userMessage.content) {
				if (item.type === "text") {
					const text = !prepended && handoffPrefix ? `${handoffPrefix}${item.text}` : item.text;
					prepended = true;
					blocks.push({ type: "text", text });
				} else if (item.type === "image" && supportsImagePrompt) {
					const img = item as ImageContent;
					blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
				}
			}
			if (!prepended && handoffPrefix) {
				blocks.unshift({ type: "text", text: handoffPrefix.trimEnd() });
			}
		}
	}
	if (blocks.length === 0) {
		const fallbackText = handoffPrefix ? `${handoffPrefix}Continue the conversation.` : "Continue the conversation.";
		blocks.push({ type: "text", text: fallbackText });
	}
	return blocks;
}

function buildCompactSystemPromptAppend(
	systemPrompt: string | readonly string[] | undefined,
	cwd: string,
): string | undefined {
	const header = `You are serving as the active model inside Sayknow-CLI (skc) for workspace ${cwd}. Follow user instructions directly and concisely.`;
	const combined =
		typeof systemPrompt === "string"
			? systemPrompt
			: Array.isArray(systemPrompt)
				? systemPrompt.join("\n\n")
				: undefined;
	if (!combined || combined.trim().length === 0) return header;
	const trimmed = combined.trim();
	const budget = MAX_SYSTEM_PROMPT_APPEND_CHARS - header.length - 2;
	if (budget <= 0) return header;
	const body = trimmed.length <= budget ? trimmed : `${trimmed.slice(0, budget)}\n…(truncated)`;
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

function usageFromPromptResponse(response: PromptResponse): Usage {
	const usage = response.usage;
	if (!usage) return emptyUsage();
	const input = Math.max(0, usage.inputTokens ?? 0);
	const output = Math.max(0, usage.outputTokens ?? 0);
	const cacheRead = Math.max(0, usage.cachedReadTokens ?? 0);
	const cacheWrite = Math.max(0, usage.cachedWriteTokens ?? 0);
	const totalTokens = Math.max(input + output, usage.totalTokens ?? 0);
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function extractToolDisplayTitle(
	update: Extract<SessionNotification["update"], { sessionUpdate: "tool_call" | "tool_call_update" }>,
	fallback?: string,
): string {
	const title = update.title?.trim();
	const name = "name" in update && typeof update.name === "string" ? update.name.trim() : undefined;
	const label = title || name || fallback || update.kind || "tool";
	return displaySanitized(label).slice(0, 120);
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

export class AntigravityAcpRuntime {
	#connection: LiveConnection | undefined;
	#activeTurn: ActiveTurnState | undefined;
	#hooks: AntigravityRuntimeHooks | undefined;
	#turnQueue: Promise<void> = Promise.resolve();
	#activeServerOverride: string | undefined;
	#activeCwd: string | undefined;
	#activeAgentDir: string | undefined;
	#cachedState: AntigravityCachedState | undefined;

	setUiHooks(hooks: AntigravityRuntimeHooks | undefined): void {
		this.#hooks = hooks;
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

		await this.disposeConnection();

		const live = await this.#openConnection({
			cwd: options.cwd,
			agentDir,
			serverOverride,
			signal: options.signal,
			onStatus: options.onStatus,
			signInTimeoutMs: SIGN_IN_TIMEOUT_MS,
		});
		this.#connection = live;
		const state = extractCachedStateFromSession(live.configOptions, live.tierName, live.contextWindow);
		this.#cachedState = state;
		await writeAntigravityCachedState(state, agentDir);
		return { state };
	}

	async logout(agentDir: string = this.#activeAgentDir ?? getAgentDir()): Promise<void> {
		const live = this.#connection;
		if (live && !live.closed && live.supportsLogout) {
			try {
				await withDeadline(live.connection.logout({}), 5_000);
			} catch {
				// Best-effort protocol logout; local state cleanup always runs.
			}
		}
		await this.disposeConnection();
		this.#cachedState = undefined;
		await clearAntigravityCachedState(agentDir);
		await fs.rm(getAntigravityPersonalDir(agentDir), { recursive: true, force: true }).catch(() => {});
	}

	async disposeConnection(): Promise<void> {
		const live = this.#connection;
		this.#connection = undefined;
		if (!live) return;
		live.closed = true;
		await terminateChild(live.child);
		await live.cleanupStage();
	}

	async dispose(): Promise<void> {
		this.#hooks = undefined;
		await this.disposeConnection();
	}

	streamTurn(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
		const stream = new AssistantMessageEventStream();
		const prev = this.#turnQueue;
		const nextTurn = Promise.withResolvers<void>();
		this.#turnQueue = nextTurn.promise;

		void (async () => {
			await prev.catch(() => {});
			try {
				await this.#executeTurn(model, context, options, stream);
			} finally {
				nextTurn.resolve();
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
				cleanup: async () => {},
			};
		}
		const staged = await stageInstalledAntigravityCli(cwd, HOMEBREW_CASK_ROOTS, agentDir);
		if (!staged) {
			throw new AntigravityLoginError(
				"server-missing",
				process.platform === "darwin"
					? "Install the official Antigravity CLI with `brew install --cask antigravity-cli`, then retry /login."
					: "Antigravity CLI auto-discovery is available on macOS. Set SKC_ANTIGRAVITY_ACP_SERVER to a trusted server path.",
			);
		}
		return staged;
	}

	async #openConnection(params: {
		cwd: string;
		agentDir: string;
		serverOverride?: string;
		signal?: AbortSignal;
		onStatus?: (message: string) => void;
		signInTimeoutMs: number;
		systemPromptAppend?: string;
	}): Promise<LiveConnection> {
		const resolved = await this.#resolveServer(params.cwd, params.agentDir, params.serverOverride);
		const geminiHome = getAntigravityPersonalDir(params.agentDir);
		await fs.mkdir(geminiHome, { recursive: true, mode: 0o700 });
		await fs.chmod(geminiHome, 0o700).catch(() => {});

		const excludedPathRoots = await resolveWorkspaceBoundaryRoots(params.cwd);
		const env = buildAntigravitySpawnEnv(geminiHome, {
			includeShellEnv: true,
			excludedPathRoots,
		});
		const child = Bun.spawn(
			[resolved.server, ...resolved.launchArgs, ...(process.platform === "linux" ? ["--uid="] : [])],
			{
				cwd: path.dirname(resolved.server),
				env,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
			},
		);

		let liveRef: LiveConnection | undefined;
		const connection = new ClientSideConnection(
			() => ({
				requestPermission: async (request: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
					const turn = this.#activeTurn;
					if (!turn || turn.cancelled || isAbortSignalAborted(turn.signal)) {
						return { outcome: { outcome: "cancelled" } };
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
				},
				sessionUpdate: (notification: SessionNotification) => {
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

				stage = "open session";
				const supportsSystemPromptAppend = readSupportsSystemPromptAppend(hello);
				const newSessionParams =
					supportsSystemPromptAppend && params.systemPromptAppend
						? {
								cwd: params.cwd,
								mcpServers: [],
								_meta: { antigravity: { systemPrompt: { append: params.systemPromptAppend } } },
							}
						: { cwd: params.cwd, mcpServers: [] };
				const session = await withDeadline(
					connection.newSession(newSessionParams),
					REQUEST_TIMEOUT_MS,
					params.signal,
				);
				const live: LiveConnection = {
					child,
					connection,
					cleanupStage: resolved.cleanup,
					cwd: params.cwd,
					agentDir: params.agentDir,
					serverKey: params.serverOverride ?? "homebrew-cask",
					supportsSystemPromptAppend,
					supportsImagePrompt: hello.agentCapabilities?.promptCapabilities?.image === true,
					supportsLogout: readSupportsLogout(hello),
					sessionId: session.sessionId,
					configOptions: session.configOptions ?? [],
					tierName,
					contextWindow: DEFAULT_CONTEXT_WINDOW,
					syncedMessageCount: 0,
					systemPromptHash: params.systemPromptAppend,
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
				void live.cleanupStage();
			});
			return live;
		} catch (error) {
			await terminateChild(child);
			await resolved.cleanup();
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
		const newSessionParams =
			live.supportsSystemPromptAppend && systemPromptAppend
				? {
						cwd: live.cwd,
						mcpServers: [],
						_meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } },
					}
				: { cwd: live.cwd, mcpServers: [] };
		const session = await withDeadline(live.connection.newSession(newSessionParams), REQUEST_TIMEOUT_MS);
		live.sessionId = session.sessionId;
		live.configOptions = session.configOptions ?? [];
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
		if (update.sessionUpdate === "config_option_update") {
			live.configOptions = update.configOptions;
			return;
		}
		if (update.sessionUpdate === "usage_update") {
			if (typeof update.size === "number" && update.size > 0) {
				live.contextWindow = update.size;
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
			const title = extractToolDisplayTitle(update, existing?.title);
			const kind = update.kind ?? existing?.kind ?? undefined;
			if (update.status === "completed" || update.status === "failed") {
				turn.toolCalls.delete(update.toolCallId);
				this.#hooks?.onToolActivity?.({
					toolCallId: update.toolCallId,
					title,
					kind,
					status: update.status,
				});
				const remaining = [...turn.toolCalls.values()].at(-1);
				this.#hooks?.onProgress?.(remaining ? `Antigravity: ${remaining.title.slice(0, 100)}` : undefined);
			} else {
				turn.toolCalls.set(update.toolCallId, { title, kind });
				this.#hooks?.onProgress?.(`Antigravity: ${title.slice(0, 100)}`);
			}
			return;
		}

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

	async #syncModelAndThinking(
		live: LiveConnection,
		modelId: string,
		requestedReasoning: Effort | undefined,
		signal?: AbortSignal,
	): Promise<void> {
		const modelConfig = selectAntigravityConfigByCategory(live.configOptions, "model");
		if (modelConfig && modelConfig.selector.currentValue !== modelId) {
			const offered = modelConfig.entries.some(entry => entry.value === modelId);
			if (!offered) {
				throw new Error(`Antigravity model "${displaySanitized(modelId)}" is not available for this account.`);
			}
			const response = await withDeadline(
				live.connection.setSessionConfigOption({
					sessionId: live.sessionId,
					configId: modelConfig.selector.id,
					value: modelId,
				}),
				REQUEST_TIMEOUT_MS,
				signal,
			);
			live.configOptions = response.configOptions;
			if (selectAntigravityConfigByCategory(live.configOptions, "model")?.selector.currentValue !== modelId) {
				throw new Error("Antigravity did not confirm model selection.");
			}
		}

		const thinkingConfig = selectAntigravityConfigByCategory(live.configOptions, "thought_level");
		if (thinkingConfig && requestedReasoning) {
			const offered = thinkingConfig.entries.map(entry => entry.value);
			const mapped = mapEffortToAcpThinkingValue(requestedReasoning, offered);
			if (mapped && thinkingConfig.selector.currentValue !== mapped) {
				const response = await withDeadline(
					live.connection.setSessionConfigOption({
						sessionId: live.sessionId,
						configId: thinkingConfig.selector.id,
						value: mapped,
					}),
					REQUEST_TIMEOUT_MS,
					signal,
				);
				live.configOptions = response.configOptions;
			}
		}

		const modeConfig = selectAntigravityConfigByCategory(live.configOptions, "mode");
		const desiredMode = this.#hooks?.getDesiredMode?.();
		if (
			modeConfig &&
			desiredMode &&
			modeConfig.selector.currentValue !== desiredMode &&
			modeConfig.entries.some(entry => entry.value === desiredMode)
		) {
			const response = await withDeadline(
				live.connection.setSessionConfigOption({
					sessionId: live.sessionId,
					configId: modeConfig.selector.id,
					value: desiredMode,
				}),
				REQUEST_TIMEOUT_MS,
				signal,
			);
			live.configOptions = response.configOptions;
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
		const systemPromptAppend = buildCompactSystemPromptAppend(context.systemPrompt, cwd);

		let live = this.#connection;
		let abortHandler: (() => void) | undefined;
		try {
			if (!live || live.closed || live.cwd !== cwd || live.agentDir !== agentDir) {
				await this.disposeConnection();
				live = await this.#openConnection({
					cwd,
					agentDir,
					serverOverride,
					signal: options?.signal,
					signInTimeoutMs: SIGN_IN_TIMEOUT_MS,
					systemPromptAppend,
				});
				this.#connection = live;
			}

			// Determine whether our live ACP session matches SKC's conversation prefix.
			const priorIndex = live.syncedMessageCount - 1;
			const prefixMatches =
				live.syncedMessageCount > 0 &&
				context.messages.length > live.syncedMessageCount &&
				priorIndex >= 0 &&
				messageSignature(context.messages[priorIndex]) === live.syncedLastSignature;
			const hasPriorAssistantMessage = context.messages.some(message => message.role === "assistant");
			const isFreshEmptySession = live.syncedMessageCount === 0 && !hasPriorAssistantMessage;

			let includePriorHandoff = false;
			if (!prefixMatches && !isFreshEmptySession) {
				if (live.syncedMessageCount > 0) {
					await this.#openFreshAcpSession(live, systemPromptAppend);
				}
				includePriorHandoff = hasPriorAssistantMessage;
			}

			await this.#syncModelAndThinking(live, model.id, options?.reasoning, options?.signal);

			const promptBlocks = buildPromptBlocksFromContext(context, includePriorHandoff, live.supportsImagePrompt);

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

			const childExited = activeLive.child.exited.then(() => {
				throw new Error("Antigravity ACP server exited unexpectedly.");
			});

			const response = await Promise.race([promptPromise, abortDeferred.promise, childExited]);
			this.#closeOpenContentBlocks(turn);
			partial.usage = usageFromPromptResponse(response);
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

			if (response.stopReason === "refusal") {
				partial.stopReason = "error";
				partial.errorMessage = "Antigravity refused the request.";
				stream.push({ type: "error", reason: "error", error: partial });
				stream.end(partial);
				return;
			}

			const doneReason = response.stopReason === "max_tokens" ? "length" : "stop";
			partial.stopReason = doneReason;
			stream.push({ type: "done", reason: doneReason, message: partial });
			stream.end(partial);
		} catch (error) {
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
			const safeMessage =
				error instanceof AntigravityLoginError
					? error.message
					: error instanceof Error &&
							(error.message.startsWith("Antigravity ") || error.message.startsWith("Install the official"))
						? error.message
						: "Antigravity ACP turn failed. Run /login google to reconnect.";
			partial.stopReason = "error";
			partial.errorMessage = safeMessage;
			stream.push({ type: "error", reason: "error", error: partial });
			stream.end(partial);
		} finally {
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
		streamSimple: (model, context, options) => runtime.streamTurn(model, context, options),
		models,
	});
}

export async function hydrateAntigravityAcpProvider(
	modelRegistry: ModelRegistry,
	options?: { cwd?: string; agentDir?: string; serverOverride?: string },
): Promise<boolean> {
	if (isAntigravityWorkerSession()) return false;
	const agentDir = options?.agentDir ?? getAgentDir();
	const state = await readAntigravityCachedState(agentDir);
	if (!state) return false;
	const runtime = getAntigravityAcpRuntime();
	runtime.configureContext({
		cwd: options?.cwd,
		agentDir,
		serverOverride: options?.serverOverride,
	});
	registerAntigravityAcpProvider(modelRegistry, state, runtime);
	return true;
}

export function formatAntigravityPermissionTitle(request: RequestPermissionRequest): string {
	const rawTitle = request.toolCall.title?.trim() || request.toolCall.kind || "tool action";
	const cleanTitle = displaySanitized(rawTitle).slice(0, 140);
	return `Antigravity permission: ${cleanTitle}`;
}
