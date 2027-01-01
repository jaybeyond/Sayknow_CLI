import * as net from "node:net";
import { $env } from "@sayknow-cli/utils";
import type { FetchImpl } from "../types";

export const LOCAL_PROVIDER_IDS = new Set(["ollama", "lm-studio", "llama.cpp", "omlx", "vllm", "sglang"]);
export const ALWAYS_LOCAL_PROVIDER_IDS = new Set(["ollama", "lm-studio", "llama.cpp", "omlx"]);
export const LOCAL_SENTINEL_TOKENS = new Set(["lm-studio-local", "vllm-local", "sglang-local"]);

const DEFAULT_LOOPBACK_DISCOVERY_TIMEOUT_MS = 1_500;
const DEFAULT_REMOTE_LOCAL_DISCOVERY_TIMEOUT_MS = 3_000;
const MIN_DISCOVERY_TIMEOUT_MS = 100;
const MAX_DISCOVERY_TIMEOUT_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function parsePositiveInteger(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
		return value;
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value.trim());
		if (Number.isSafeInteger(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return undefined;
}

function parseIpv6Hextets(host: string): number[] | undefined {
	if (net.isIP(host) !== 6) return undefined;
	// Normalize dotted-quad IPv4-mapped tails (e.g. `::ffff:127.0.0.1`) to two 16-bit hextets.
	let normalized = host;
	const lastColon = host.lastIndexOf(":");
	if (lastColon >= 0) {
		const tail = host.slice(lastColon + 1);
		if (net.isIP(tail) === 4) {
			const octets = tail.split(".").map(part => Number.parseInt(part, 10));
			const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
			const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
			normalized = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
		}
	}
	const doubleColon = normalized.indexOf("::");
	if (doubleColon !== normalized.lastIndexOf("::")) return undefined;
	const parseSide = (value: string): number[] | undefined => {
		if (!value) return [];
		const parts = value.split(":");
		if (parts.some(part => !/^[0-9a-f]{1,4}$/i.test(part))) return undefined;
		return parts.map(part => Number.parseInt(part, 16));
	};
	if (doubleColon < 0) {
		const hextets = parseSide(normalized);
		return hextets?.length === 8 ? hextets : undefined;
	}
	const left = parseSide(normalized.slice(0, doubleColon));
	const right = parseSide(normalized.slice(doubleColon + 2));
	if (!left || !right) return undefined;
	const missing = 8 - left.length - right.length;
	if (missing < 1) return undefined;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function normalizeHost(hostname: string): string {
	return hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
}

function isIpv4PrivateLan(host: string): boolean {
	if (net.isIP(host) !== 4) return false;
	const octets = host.split(".").map(part => Number.parseInt(part, 10));
	if (octets.length !== 4 || octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
		return false;
	}
	const [first, second] = octets;
	if (first === 10) return true;
	if (first === 192 && second === 168) return true;
	if (first === 172 && second! >= 16 && second! <= 31) return true;
	return false;
}

/** True only for strict loopback hostnames (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, `::ffff:127.*`). */
export function isStrictLoopbackHost(hostname: string): boolean {
	const host = normalizeHost(hostname);
	if (!host) return false;
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (net.isIP(host) === 4) return host.split(".", 1)[0] === "127";
	const hextets = parseIpv6Hextets(host);
	if (!hextets) return false;
	const isIpv6Loopback = hextets.slice(0, 7).every(part => part === 0) && hextets[7] === 1;
	const isIpv4MappedLoopback =
		hextets.slice(0, 5).every(part => part === 0) && hextets[5] === 0xffff && hextets[6]! >> 8 === 0x7f;
	return isIpv6Loopback || isIpv4MappedLoopback;
}

/** True for loopback, RFC1918 LAN, link-local, ULA IPv6, `0.0.0.0`, and `.local` hosts. */
export function isLocalOrLanHost(hostname: string): boolean {
	const host = normalizeHost(hostname);
	if (!host) return false;
	if (isStrictLoopbackHost(host)) return true;
	if (host === "0.0.0.0" || host.endsWith(".local")) return true;
	if (isIpv4PrivateLan(host)) return true;
	const hextets = parseIpv6Hextets(host);
	if (!hextets) return false;
	const first = hextets[0]!;
	// Unique local IPv6 (fc00::/7) or link-local (fe80::/10)
	if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return true;
	// IPv4-mapped private IPv4
	if (hextets.slice(0, 5).every(part => part === 0) && hextets[5] === 0xffff) {
		const ipv4 = `${hextets[6]! >> 8}.${hextets[6]! & 0xff}.${hextets[7]! >> 8}.${hextets[7]! & 0xff}`;
		return isIpv4PrivateLan(ipv4);
	}
	return false;
}

export function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		const parsed = new URL(baseUrl.trim());
		if (
			(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
			parsed.username !== "" ||
			parsed.password !== "" ||
			parsed.search !== "" ||
			parsed.hash !== ""
		) {
			return false;
		}
		return isStrictLoopbackHost(parsed.hostname);
	} catch {
		return false;
	}
}

export function isLocalBaseUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		return isLocalOrLanHost(new URL(baseUrl).hostname);
	} catch {
		return false;
	}
}

export function isLocalProvider(provider: string | undefined): boolean {
	return Boolean(provider && LOCAL_PROVIDER_IDS.has(provider));
}

export function isLocalModelEndpoint(model: { provider?: string; baseUrl?: string } | undefined): boolean {
	if (!model) return false;
	if (model.provider && ALWAYS_LOCAL_PROVIDER_IDS.has(model.provider)) return true;
	return isLocalBaseUrl(model.baseUrl);
}

export function isLocalSentinelToken(token: string | undefined | null): boolean {
	return Boolean(token && LOCAL_SENTINEL_TOKENS.has(token));
}

/**
 * Normalize an optional API key for local providers by trimming whitespace and
 * stripping keyless/local sentinel placeholders (`"N/A"`, `lm-studio-local`,
 * `vllm-local`, `sglang-local`).
 */
export function sanitizeLocalApiKey(token: string | undefined | null): string | undefined {
	if (typeof token !== "string") return undefined;
	const trimmed = token.trim();
	if (!trimmed || trimmed === "N/A" || isLocalSentinelToken(trimmed)) {
		return undefined;
	}
	return trimmed;
}

/**
 * Discovery timeout for local / LAN model endpoints.
 * Honors `SKC_LOCAL_DISCOVERY_TIMEOUT_MS` when set to a positive integer.
 */
export function getLocalDiscoveryTimeoutMs(baseUrl?: string): number {
	const raw = $env.SKC_LOCAL_DISCOVERY_TIMEOUT_MS;
	if (raw !== undefined) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) {
			return Math.min(MAX_DISCOVERY_TIMEOUT_MS, Math.max(MIN_DISCOVERY_TIMEOUT_MS, Math.trunc(parsed)));
		}
	}
	if (!baseUrl || isLoopbackBaseUrl(baseUrl)) {
		return DEFAULT_LOOPBACK_DISCOVERY_TIMEOUT_MS;
	}
	return DEFAULT_REMOTE_LOCAL_DISCOVERY_TIMEOUT_MS;
}

export function isQwenModelId(modelId: string): boolean {
	return /qwen|qwq/i.test(modelId);
}

const QWEN_THINKING_MODEL_ID_PATTERN =
	/(?:^|[-_./:])qwq(?:$|[-_./:])|(?:^|[-_./:])qwen[-_.]?3(?:\.\d+)?(?![-_.]?vl(?:$|[-_./:]))(?!.*(?:^|[-_./:])instruct(?:$|[-_./:]))/i;

export function isQwenThinkingModelId(modelId: string): boolean {
	return QWEN_THINKING_MODEL_ID_PATTERN.test(modelId);
}

const REASONING_MODEL_ID_PATTERN =
	/deepseek[-_./]?(?:r1|reasoner|v4)|(?:^|[-_./:])qwq(?:$|[-_./:])|(?:^|[-_./:])qwen[-_.]?3(?:\.\d+)?(?![-_.]?vl(?:$|[-_./:]))(?!.*(?:^|[-_./:])instruct(?:$|[-_./:]))|(?:^|[-_./:])gpt[-_.]?oss(?:$|[-_./:])|(?:^|[-_./:])(?:o1|o3|o4)(?:[-_./:]|$)|[-_./:]thinking(?:$|[-_./:])|[-_./:]reasoning(?:$|[-_./:])/i;

const VISION_MODEL_ID_PATTERN =
	/(?:^|[-_./:])(?:vl|vlm|vision)(?:$|[-_./:\d])|qwen[\d.]*[-_.]?vl|llava|pixtral|internvl|minicpm[-_.]?v/i;

export interface LocalModelCapabilityHints {
	reasoning: boolean;
	input: ("text" | "image")[];
}

function readCapabilitySet(capabilities: unknown): {
	hasStructured: boolean;
	reasoning?: boolean;
	vision?: boolean;
} {
	if (Array.isArray(capabilities)) {
		const normalized = new Set(
			capabilities.flatMap(item => (typeof item === "string" ? [item.trim().toLowerCase()] : [])),
		);
		// OpenAI-compatible / LM Studio v0 `capabilities` arrays often only enumerate
		// tags like `["tool_use"]` and omit `"reasoning"` or `"vision"` even for
		// thinking/VLM models. Treat present tags as positive signals and leave
		// absent tags `undefined` so model-id heuristics or bundled metadata survive.
		const hasReasoning = normalized.has("thinking") || normalized.has("reasoning");
		const hasVision = normalized.has("vision") || normalized.has("image") || normalized.has("multimodal");
		return {
			hasStructured: hasReasoning || hasVision,
			reasoning: hasReasoning ? true : undefined,
			vision: hasVision ? true : undefined,
		};
	}
	if (isRecord(capabilities)) {
		const hasReasoning = typeof capabilities.thinking === "boolean" || typeof capabilities.reasoning === "boolean";
		const hasVision = typeof capabilities.vision === "boolean" || typeof capabilities.image === "boolean";
		return {
			hasStructured: hasReasoning || hasVision,
			reasoning: hasReasoning ? capabilities.thinking === true || capabilities.reasoning === true : undefined,
			vision: hasVision ? capabilities.vision === true || capabilities.image === true : undefined,
		};
	}
	return { hasStructured: false };
}

/**
 * Infer reasoning and vision capabilities for a discovered local model entry.
 * Prefers structured metadata (`capabilities`, `modalities`, `type`, `reasoning`, `input`)
 * and falls back to conservative model-id heuristics when structured metadata is absent.
 */
export function inferLocalModelCapabilities(
	modelId: string,
	entry?: Record<string, unknown>,
	overrides?: { reasoning?: boolean; vision?: boolean },
): LocalModelCapabilityHints {
	const caps = readCapabilitySet(entry?.capabilities);
	const modalities = isRecord(entry?.modalities) ? entry.modalities : undefined;
	const entryType = typeof entry?.type === "string" ? entry.type.trim().toLowerCase() : undefined;
	const explicitReasoning =
		overrides?.reasoning ?? (typeof entry?.reasoning === "boolean" ? entry.reasoning : undefined) ?? caps.reasoning;
	const explicitVision =
		overrides?.vision ??
		(entryType === "vlm" ? true : undefined) ??
		(typeof modalities?.vision === "boolean" ? modalities.vision : undefined) ??
		(Array.isArray(entry?.input) ? entry.input.includes("image") : undefined) ??
		caps.vision;

	const reasoning = explicitReasoning ?? REASONING_MODEL_ID_PATTERN.test(modelId);
	const vision = explicitVision ?? VISION_MODEL_ID_PATTERN.test(modelId);
	return {
		reasoning,
		input: vision ? ["text", "image"] : ["text"],
	};
}

/**
 * Extract `num_ctx` configured in an Ollama Modelfile's `parameters` string.
 */
export function extractOllamaParametersNumCtx(parameters: unknown): number | undefined {
	if (typeof parameters !== "string") {
		return undefined;
	}
	const match = parameters.match(/(?:^|\n)\s*num_ctx\s+(\d+)\s*(?:$|\n)/m);
	return match ? parsePositiveInteger(match[1]) : undefined;
}

/**
 * Extract effective context window from an Ollama `/api/show` payload.
 * Explicit Modelfile `parameters` (`num_ctx`) takes precedence over the model
 * architecture maximum in `model_info.*.context_length`.
 */
export function extractOllamaContextWindowFromShow(payload: Record<string, unknown>): number | undefined {
	const parameterNumCtx = extractOllamaParametersNumCtx(payload.parameters);
	if (parameterNumCtx !== undefined) {
		return parameterNumCtx;
	}
	const modelInfo = payload.model_info;
	if (!isRecord(modelInfo)) {
		return undefined;
	}
	for (const [key, value] of Object.entries(modelInfo)) {
		if (
			key === "context_length" ||
			key.endsWith(".context_length") ||
			key.endsWith(".num_ctx") ||
			key.endsWith(".context_window")
		) {
			const contextWindow = parsePositiveInteger(value);
			if (contextWindow !== undefined) {
				return contextWindow;
			}
		}
	}
	return undefined;
}

/**
 * Parse Ollama `/api/ps` response into a map of model id/name -> loaded runtime `context_length`.
 */
export function extractOllamaRuntimeContextWindows(payload: unknown): Map<string, number> {
	const result = new Map<string, number>();
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		return result;
	}
	for (const item of payload.models) {
		if (!isRecord(item)) continue;
		const contextLength = parsePositiveInteger(item.context_length);
		if (contextLength === undefined) continue;
		if (typeof item.model === "string" && item.model.trim()) {
			result.set(item.model.trim(), contextLength);
		}
		if (typeof item.name === "string" && item.name.trim()) {
			result.set(item.name.trim(), contextLength);
		}
	}
	return result;
}

/**
 * Best-effort fetch of Ollama `/api/ps` to read actual loaded `context_length` values.
 * Never throws; returns an empty map when unavailable.
 */
export async function fetchOllamaRunningContextWindows(
	nativeBaseUrl: string,
	options?: {
		headers?: Record<string, string>;
		signal?: AbortSignal;
		timeoutMs?: number;
		fetch?: FetchImpl;
	},
): Promise<Map<string, number>> {
	const fetchImpl = options?.fetch ?? globalThis.fetch;
	const timeoutMs = options?.timeoutMs ?? getLocalDiscoveryTimeoutMs(nativeBaseUrl);
	const signal = options?.signal
		? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
		: AbortSignal.timeout(timeoutMs);
	try {
		const response = await fetchImpl(`${nativeBaseUrl.replace(/\/+$/g, "")}/api/ps`, {
			method: "GET",
			headers: { Accept: "application/json", ...(options?.headers ?? {}) },
			redirect: "error",
			signal,
		});
		if (!response.ok) return new Map();
		const payload = (await response.json()) as unknown;
		return extractOllamaRuntimeContextWindows(payload);
	} catch {
		return new Map();
	}
}

export interface LmStudioV0ModelMetadata {
	id: string;
	type?: string;
	state?: string;
	loadedContextLength?: number;
	maxContextLength?: number;
	reasoning?: boolean;
	vision?: boolean;
}

function toLmStudioRootBaseUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/g, "");
	return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

/**
 * Parse LM Studio `/api/v0/models` metadata response.
 */
export function extractLmStudioV0ModelsMetadata(payload: unknown): Map<string, LmStudioV0ModelMetadata> {
	const result = new Map<string, LmStudioV0ModelMetadata>();
	if (!isRecord(payload) || !Array.isArray(payload.data)) {
		return result;
	}
	for (const item of payload.data) {
		if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
		const id = item.id.trim();
		const type = typeof item.type === "string" ? item.type.trim().toLowerCase() : undefined;
		const state = typeof item.state === "string" ? item.state.trim().toLowerCase() : undefined;
		const loadedContextLength = parsePositiveInteger(item.loaded_context_length);
		const maxContextLength = parsePositiveInteger(item.max_context_length);
		const caps = readCapabilitySet(item.capabilities);
		const vision = type === "vlm" ? true : caps.vision;
		const reasoning = caps.reasoning;
		result.set(id, {
			id,
			type,
			state,
			loadedContextLength,
			maxContextLength,
			reasoning,
			vision,
		});
	}
	return result;
}

/**
 * Best-effort fetch of LM Studio `/api/v0/models` for loaded context length, VLM/vision,
 * reasoning capability, and embeddings filtering. Never throws; returns empty map on failure.
 */
export async function fetchLmStudioV0ModelsMetadata(
	baseUrl: string,
	options?: {
		apiKey?: string;
		headers?: Record<string, string>;
		signal?: AbortSignal;
		timeoutMs?: number;
		fetch?: FetchImpl;
	},
): Promise<Map<string, LmStudioV0ModelMetadata>> {
	const root = toLmStudioRootBaseUrl(baseUrl);
	if (!root) return new Map();
	const fetchImpl = options?.fetch ?? globalThis.fetch;
	const timeoutMs = options?.timeoutMs ?? getLocalDiscoveryTimeoutMs(root);
	const signal = options?.signal
		? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
		: AbortSignal.timeout(timeoutMs);
	const headers: Record<string, string> = {
		Accept: "application/json",
		...(options?.headers ?? {}),
	};
	const sanitizedKey = sanitizeLocalApiKey(options?.apiKey);
	if (sanitizedKey) {
		headers.Authorization = `Bearer ${sanitizedKey}`;
	}
	try {
		const response = await fetchImpl(`${root}/api/v0/models`, {
			method: "GET",
			headers,
			redirect: "error",
			signal,
		});
		if (!response.ok) return new Map();
		const payload = (await response.json()) as unknown;
		return extractLmStudioV0ModelsMetadata(payload);
	} catch {
		return new Map();
	}
}
