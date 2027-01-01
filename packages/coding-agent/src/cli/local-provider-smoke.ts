import { sanitizeLocalApiKey } from "@sayknow-cli/ai";
import { $pickCredentialEnv } from "@sayknow-cli/utils";
import chalk from "chalk";
import { ModelsConfigFile } from "../config/model-registry";
import type { ModelsConfig } from "../config/models-config-schema";

export interface LocalProviderSmokeCommandArgs {
	provider?: string;
	model?: string;
	modelsPath?: string;
	timeoutMs?: number;
	json?: boolean;
	smoke?: boolean;
}

export interface LocalOpenAICompatConfig {
	provider: string;
	baseUrl: string;
	apiKey?: string;
	source: "models-config" | "env" | "default";
	supportsOllamaNativeFallback?: boolean;
}

export type LocalProviderDiagnosticCheckName = "config" | "models" | "chat_stream";
export type LocalProviderDiagnosticStatus = "ok" | "skipped" | "error";
export type LocalProviderDiagnosticCategory =
	| "auth"
	| "timeout"
	| "unreachable"
	| "not_ready"
	| "oom"
	| "malformed_response"
	| "http_error"
	| "configuration"
	| "empty_response";

export interface LocalProviderDiagnosticCheck {
	name: LocalProviderDiagnosticCheckName;
	status: LocalProviderDiagnosticStatus;
	message: string;
	action?: string;
	category?: LocalProviderDiagnosticCategory;
	error?: string;
	httpStatus?: number;
}

export interface LocalProviderSmokeResult {
	ok: boolean;
	provider?: string;
	baseUrl?: string;
	model?: string;
	message: string;
	error?: string;
	category?: LocalProviderDiagnosticCategory;
	action?: string;
}

export interface LocalProviderDiscoveryResult {
	ok: boolean;
	provider: string;
	baseUrl?: string;
	models: string[];
	message: string;
	error?: string;
	category?: LocalProviderDiagnosticCategory;
	action?: string;
	providers?: LocalProviderDiscoveryResult[];
}

export interface LocalProviderStatusResult {
	ok: boolean;
	provider: string;
	baseUrl?: string;
	model?: string;
	models: string[];
	checks: LocalProviderDiagnosticCheck[];
	message: string;
	providers?: LocalProviderStatusResult[];
}

interface ClassifiedFailure {
	category: LocalProviderDiagnosticCategory;
	message: string;
	action: string;
	error?: string;
	httpStatus?: number;
}

interface BuiltInLocalProviderDefaults {
	id: string;
	defaultBaseUrl: string;
	baseUrlEnvKeys: readonly string[];
	apiKeyEnvKeys: readonly string[];
	supportsOllamaNativeFallback?: boolean;
}

const BUILTIN_LOCAL_PROVIDERS: readonly BuiltInLocalProviderDefaults[] = [
	{
		id: "ollama",
		defaultBaseUrl: "http://127.0.0.1:11434/v1",
		baseUrlEnvKeys: ["OLLAMA_BASE_URL"],
		apiKeyEnvKeys: ["OLLAMA_API_KEY"],
		supportsOllamaNativeFallback: true,
	},
	{
		id: "lm-studio",
		defaultBaseUrl: "http://127.0.0.1:1234/v1",
		baseUrlEnvKeys: ["LM_STUDIO_BASE_URL"],
		apiKeyEnvKeys: ["LM_STUDIO_API_KEY"],
	},
	{
		id: "llama.cpp",
		defaultBaseUrl: "http://127.0.0.1:8080/v1",
		baseUrlEnvKeys: ["LLAMA_CPP_BASE_URL"],
		apiKeyEnvKeys: ["LLAMA_CPP_API_KEY"],
	},
	{
		id: "omlx",
		defaultBaseUrl: "http://127.0.0.1:8080/v1",
		baseUrlEnvKeys: ["OMLX_BASE_URL"],
		apiKeyEnvKeys: ["OMLX_API_KEY"],
	},
	{
		id: "vllm",
		defaultBaseUrl: "http://127.0.0.1:8000/v1",
		baseUrlEnvKeys: ["VLLM_BASE_URL"],
		apiKeyEnvKeys: ["VLLM_API_KEY"],
	},
	{
		id: "sglang",
		defaultBaseUrl: "http://127.0.0.1:30000/v1",
		baseUrlEnvKeys: ["SGLANG_BASE_URL"],
		apiKeyEnvKeys: ["SGLANG_API_KEY"],
	},
];

const BUILTIN_LOCAL_PROVIDER_BY_ID = new Map(BUILTIN_LOCAL_PROVIDERS.map(entry => [entry.id, entry]));

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_SMOKE_TIMEOUT_MS = 30_000;
const DEFAULT_SMOKE_PROMPT = "Reply with ok.";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function resolveApiKey(apiKey: string | undefined, apiKeyEnv: string | undefined): string | undefined {
	if (apiKeyEnv) return sanitizeLocalApiKey($pickCredentialEnv(apiKeyEnv));
	if (!apiKey) return undefined;
	return sanitizeLocalApiKey($pickCredentialEnv(apiKey) ?? apiKey);
}

function normalizeOpenAICompatBaseUrl(baseUrl: string): string {
	try {
		const parsed = new URL(baseUrl);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath || "/v1" : `${trimmedPath}/v1`;
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		const trimmed = baseUrl.replace(/\/+$/g, "");
		return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
	}
}

function toOllamaNativeBaseUrl(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/g, "");
	return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

export function getLocalOpenAICompatConfig(
	config: ModelsConfig | undefined,
): Pick<LocalOpenAICompatConfig, "baseUrl" | "apiKey"> | undefined {
	const openaiCompat = config?.providers?.local?.openaiCompat;
	if (!openaiCompat?.baseUrl) return undefined;
	return {
		baseUrl: normalizeOpenAICompatBaseUrl(openaiCompat.baseUrl),
		apiKey: resolveApiKey(openaiCompat.apiKey, openaiCompat.apiKeyEnv),
	};
}

function resolveConfiguredProviderEndpoint(
	providerId: string,
	config: ModelsConfig | undefined,
): LocalOpenAICompatConfig | undefined {
	const entry = config?.providers?.[providerId];
	if (!entry) return undefined;
	if (entry.openaiCompat?.baseUrl) {
		return {
			provider: providerId,
			baseUrl: normalizeOpenAICompatBaseUrl(entry.openaiCompat.baseUrl),
			apiKey: resolveApiKey(entry.openaiCompat.apiKey, entry.openaiCompat.apiKeyEnv),
			source: "models-config",
			supportsOllamaNativeFallback: providerId === "ollama" || entry.discovery?.type === "ollama",
		};
	}
	if (entry.baseUrl) {
		return {
			provider: providerId,
			baseUrl: normalizeOpenAICompatBaseUrl(entry.baseUrl),
			apiKey: resolveApiKey(entry.apiKey, entry.apiKeyEnv),
			source: "models-config",
			supportsOllamaNativeFallback: providerId === "ollama" || entry.discovery?.type === "ollama",
		};
	}
	return undefined;
}

function resolveBuiltInLocalProviderEndpoint(
	providerId: string,
	config: ModelsConfig | undefined,
): LocalOpenAICompatConfig | undefined {
	const builtIn = BUILTIN_LOCAL_PROVIDER_BY_ID.get(providerId);
	if (!builtIn) return undefined;
	const entry = config?.providers?.[providerId];
	const configured = resolveConfiguredProviderEndpoint(providerId, config);
	const envApiKey = sanitizeLocalApiKey($pickCredentialEnv(...builtIn.apiKeyEnvKeys));
	if (configured) {
		return {
			...configured,
			apiKey: configured.apiKey ?? (entry?.auth === "none" ? undefined : envApiKey),
		};
	}
	const envBaseUrl = $pickCredentialEnv(...builtIn.baseUrlEnvKeys);
	return {
		provider: builtIn.id,
		baseUrl: normalizeOpenAICompatBaseUrl(envBaseUrl ?? builtIn.defaultBaseUrl),
		apiKey: envApiKey,
		source: envBaseUrl ? "env" : "default",
		supportsOllamaNativeFallback: builtIn.supportsOllamaNativeFallback,
	};
}

function extractModelIds(payload: unknown): string[] {
	if (!isRecord(payload)) {
		throw new Error("/models response was not a JSON object");
	}
	if (!Array.isArray(payload.data)) {
		throw new Error("/models response did not include a data array");
	}
	const models = payload.data.flatMap(item => {
		if (!isRecord(item) || typeof item.id !== "string") return [];
		const id = item.id.trim();
		return id ? [id] : [];
	});
	if (models.length === 0) {
		throw new Error("/models returned no model ids");
	}
	return [...new Set(models)].sort((left, right) => left.localeCompare(right));
}

function extractOllamaTagModelIds(payload: unknown): string[] {
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		return [];
	}
	const models = payload.models.flatMap(item => {
		if (!isRecord(item)) return [];
		const raw = typeof item.model === "string" ? item.model : typeof item.name === "string" ? item.name : "";
		const id = raw.trim();
		return id ? [id] : [];
	});
	return [...new Set(models)].sort((left, right) => left.localeCompare(right));
}

async function readModelsConfigFile(
	modelsPath: string | undefined,
): Promise<{ config: ModelsConfig | undefined; configPath: string } | LocalProviderSmokeResult> {
	const configFile = modelsPath ? ModelsConfigFile.relocate(modelsPath) : ModelsConfigFile;
	configFile.invalidate?.();
	const loaded = configFile.tryLoad();
	if (loaded.status === "error") {
		return {
			ok: false,
			message: "Failed to load models config.",
			error: loaded.error.message,
			category: "configuration",
			action: "Fix the models config file syntax, then retry the local-provider diagnostic.",
		};
	}
	return { config: loaded.value ?? undefined, configPath: configFile.path() };
}

async function readLocalConfig(
	modelsPath: string | undefined,
	provider?: string,
): Promise<LocalProviderSmokeResult | LocalOpenAICompatConfig> {
	const loaded = await readModelsConfigFile(modelsPath);
	if ("ok" in loaded) return loaded;
	const normalizedProvider = provider?.trim().toLowerCase();
	if (!normalizedProvider) {
		const localConfig = getLocalOpenAICompatConfig(loaded.config);
		if (!localConfig) {
			return {
				ok: false,
				provider: "local",
				message: `No local OpenAI-compatible endpoint configured. Add providers.local.openaiCompat.baseUrl to ${loaded.configPath}.`,
				category: "configuration",
				action:
					"Configure providers.local.openaiCompat.baseUrl, or pass --provider <ollama|lm-studio|llama.cpp|omlx|vllm|sglang|all> to diagnose an auto-discovered local server.",
			};
		}
		return {
			provider: "local",
			...localConfig,
			source: "models-config",
		};
	}
	const builtIn = resolveBuiltInLocalProviderEndpoint(normalizedProvider, loaded.config);
	if (builtIn) return builtIn;
	const configured = resolveConfiguredProviderEndpoint(normalizedProvider, loaded.config);
	if (configured) return configured;
	return {
		ok: false,
		provider: normalizedProvider,
		message: `Local provider "${normalizedProvider}" is not configured in ${loaded.configPath}.`,
		category: "configuration",
		action: `Configure providers.${normalizedProvider} in ${loaded.configPath}, or use --provider <ollama|lm-studio|llama.cpp|omlx|vllm|sglang|all>.`,
	};
}

async function resolveAllLocalProviderConfigs(
	modelsPath: string | undefined,
): Promise<LocalProviderSmokeResult | LocalOpenAICompatConfig[]> {
	const loaded = await readModelsConfigFile(modelsPath);
	if ("ok" in loaded) return loaded;
	const configs: LocalOpenAICompatConfig[] = [];
	const configuredLocal = getLocalOpenAICompatConfig(loaded.config);
	if (configuredLocal) {
		configs.push({ provider: "local", ...configuredLocal, source: "models-config" });
	}
	for (const builtIn of BUILTIN_LOCAL_PROVIDERS) {
		const resolved = resolveBuiltInLocalProviderEndpoint(builtIn.id, loaded.config);
		if (resolved) configs.push(resolved);
	}
	return configs;
}

function buildHeaders(apiKey: string | undefined): Record<string, string> {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
	return headers;
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function responsePreview(response: Response): Promise<string> {
	const text = await response.text().catch(() => "");
	return text.slice(0, 500);
}

function bodyLooksLike(text: string | undefined, needles: readonly string[]): boolean {
	const lower = (text ?? "").toLowerCase();
	return needles.some(needle => lower.includes(needle));
}

function configTargetLabel(provider: string | undefined): string {
	return !provider || provider === "local" ? "providers.local.openaiCompat" : `providers.${provider}`;
}

function classifyHttpFailure(
	context: "models" | "chat_stream",
	status: number,
	body: string,
	provider?: string,
): ClassifiedFailure {
	const target = configTargetLabel(provider);
	if (status === 401 || status === 403) {
		return {
			category: "auth",
			httpStatus: status,
			message: `${context === "models" ? "GET /v1/models" : "Streaming chat smoke"} authentication failed.`,
			action: `Check ${target}.apiKey/apiKeyEnv, or remove auth if the local server does not require it.`,
			error: `HTTP ${status}${body ? `: ${body}` : ""}`,
		};
	}
	if (bodyLooksLike(body, ["out of memory", "oom", "cuda out", "insufficient memory"])) {
		return {
			category: "oom",
			httpStatus: status,
			message: `${context === "models" ? "GET /v1/models" : "Streaming chat smoke"} reported an out-of-memory condition.`,
			action: "Free GPU/CPU memory, lower the model/context size, or unload another model before retrying.",
			error: `HTTP ${status}${body ? `: ${body}` : ""}`,
		};
	}
	if (
		status === 408 ||
		status === 409 ||
		status === 425 ||
		status === 429 ||
		status === 503 ||
		status === 504 ||
		bodyLooksLike(body, ["loading", "warming", "not ready", "initializing", "starting", "model is loading"])
	) {
		return {
			category: "not_ready",
			httpStatus: status,
			message: `${context === "models" ? "GET /v1/models" : "Streaming chat smoke"} reached the server, but it is not ready.`,
			action: "Wait for the local server/model load to finish, verify the selected model is loaded, then retry.",
			error: `HTTP ${status}${body ? `: ${body}` : ""}`,
		};
	}
	return {
		category: "http_error",
		httpStatus: status,
		message: `${context === "models" ? "GET /v1/models" : "Streaming chat smoke"} returned HTTP ${status}.`,
		action:
			"Check the local server logs and confirm the configured base URL points at an OpenAI-compatible /v1 endpoint.",
		error: `HTTP ${status}${body ? `: ${body}` : ""}`,
	};
}

function classifyThrownFailure(
	context: "models" | "chat_stream",
	error: unknown,
	timeoutMs: number,
	provider?: string,
): ClassifiedFailure {
	const target = configTargetLabel(provider);
	const message = toErrorMessage(error);
	const name = error instanceof Error ? error.name : "";
	if (name === "AbortError" || name === "TimeoutError" || message.toLowerCase().includes("abort")) {
		return {
			category: "timeout",
			message: `${context === "models" ? "GET /v1/models" : "Streaming chat smoke"} timed out after ${timeoutMs}ms.`,
			action:
				"Confirm the local server is running and responsive; if it is loading a model, retry after it is ready or pass a slightly larger --timeout-ms.",
			error: message,
		};
	}
	if (
		bodyLooksLike(message, [
			"connection refused",
			"econnrefused",
			"couldn't connect",
			"failed to connect",
			"connection reset",
			"enotfound",
			"fetch failed",
		])
	) {
		return {
			category: "unreachable",
			message: `${context === "models" ? "GET /v1/models" : "Streaming chat smoke"} could not reach the configured endpoint.`,
			action: `Start the local OpenAI-compatible server or update ${target}.baseUrl to the listening host/port.`,
			error: message,
		};
	}
	if (bodyLooksLike(message, ["out of memory", "oom", "cuda out", "insufficient memory"])) {
		return {
			category: "oom",
			message: `${context === "models" ? "GET /v1/models" : "Streaming chat smoke"} reported an out-of-memory condition.`,
			action: "Free GPU/CPU memory, lower the model/context size, or unload another model before retrying.",
			error: message,
		};
	}
	return {
		category: "http_error",
		message: `${context === "models" ? "GET /v1/models" : "Streaming chat smoke"} failed.`,
		action: "Check the local server logs and retry the diagnostic after the endpoint is healthy.",
		error: message,
	};
}

function malformedFailure(error: unknown): ClassifiedFailure {
	return {
		category: "malformed_response",
		message: "GET /v1/models returned a malformed OpenAI-compatible response.",
		action:
			"Confirm the endpoint serves OpenAI-compatible JSON shaped like { data: [{ id: string }] } at /v1/models.",
		error: toErrorMessage(error),
	};
}

async function fetchOllamaFallbackModelIds(
	config: LocalOpenAICompatConfig,
	timeoutMs: number,
): Promise<string[] | undefined> {
	if (!config.supportsOllamaNativeFallback) return undefined;
	try {
		const response = await fetch(`${toOllamaNativeBaseUrl(config.baseUrl)}/api/tags`, {
			headers: buildHeaders(config.apiKey),
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) return undefined;
		const payload = (await response.json()) as unknown;
		const models = extractOllamaTagModelIds(payload);
		return models.length > 0 ? models : undefined;
	} catch {
		return undefined;
	}
}

async function fetchLocalModelIds(config: LocalOpenAICompatConfig, timeoutMs: number): Promise<string[]> {
	const response = await fetch(`${config.baseUrl}/models`, {
		headers: buildHeaders(config.apiKey),
		redirect: "error",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) {
		const ollamaFallback = await fetchOllamaFallbackModelIds(config, timeoutMs);
		if (ollamaFallback) return ollamaFallback;
		const body = await responsePreview(response);
		throw new Error(classifyHttpFailure("models", response.status, body, config.provider).error);
	}
	let payload: unknown;
	try {
		payload = await response.json();
	} catch (error) {
		const ollamaFallback = await fetchOllamaFallbackModelIds(config, timeoutMs);
		if (ollamaFallback) return ollamaFallback;
		throw new Error(`Failed to parse /models JSON: ${toErrorMessage(error)}`);
	}
	return extractModelIds(payload);
}

async function diagnoseLocalModels(
	config: LocalOpenAICompatConfig,
	timeoutMs: number,
): Promise<{ models: string[]; check: LocalProviderDiagnosticCheck }> {
	try {
		const response = await fetch(`${config.baseUrl}/models`, {
			headers: buildHeaders(config.apiKey),
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) {
			const ollamaFallback = await fetchOllamaFallbackModelIds(config, timeoutMs);
			if (ollamaFallback) {
				return {
					models: ollamaFallback,
					check: {
						name: "models",
						status: "ok",
						message: `GET /api/tags succeeded and returned ${ollamaFallback.length} model${ollamaFallback.length === 1 ? "" : "s"}.`,
					},
				};
			}
			const body = await responsePreview(response);
			const failure = classifyHttpFailure("models", response.status, body, config.provider);
			return { models: [], check: { name: "models", status: "error", ...failure } };
		}
		let payload: unknown;
		try {
			payload = await response.json();
		} catch (error) {
			const ollamaFallback = await fetchOllamaFallbackModelIds(config, timeoutMs);
			if (ollamaFallback) {
				return {
					models: ollamaFallback,
					check: {
						name: "models",
						status: "ok",
						message: `GET /api/tags succeeded and returned ${ollamaFallback.length} model${ollamaFallback.length === 1 ? "" : "s"}.`,
					},
				};
			}
			const failure = malformedFailure(new Error(`Failed to parse /models JSON: ${toErrorMessage(error)}`));
			return { models: [], check: { name: "models", status: "error", ...failure } };
		}
		try {
			const models = extractModelIds(payload);
			return {
				models,
				check: {
					name: "models",
					status: "ok",
					message: `GET /v1/models succeeded and returned ${models.length} model${models.length === 1 ? "" : "s"}.`,
				},
			};
		} catch (error) {
			const failure = malformedFailure(error);
			return { models: [], check: { name: "models", status: "error", ...failure } };
		}
	} catch (error) {
		const failure = classifyThrownFailure("models", error, timeoutMs, config.provider);
		return { models: [], check: { name: "models", status: "error", ...failure } };
	}
}

async function discoverFirstModel(config: LocalOpenAICompatConfig, timeoutMs: number): Promise<string> {
	try {
		return (await fetchLocalModelIds(config, timeoutMs))[0]!;
	} catch (error) {
		const message = toErrorMessage(error);
		if (message === "/models returned no model ids") {
			throw new Error("/models returned no model ids; pass --model explicitly");
		}
		throw error;
	}
}

async function readStreamingBody(response: Response): Promise<number> {
	if (!response.body) return 0;
	const reader = response.body.getReader();
	let chunks = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value.byteLength > 0) chunks += 1;
		}
	} finally {
		reader.releaseLock();
	}
	return chunks;
}

async function diagnoseChatStream(
	config: LocalOpenAICompatConfig,
	model: string,
	timeoutMs: number,
): Promise<LocalProviderDiagnosticCheck> {
	try {
		const response = await fetch(`${config.baseUrl}/chat/completions`, {
			method: "POST",
			headers: buildHeaders(config.apiKey),
			redirect: "error",
			body: JSON.stringify({
				model,
				messages: [{ role: "user", content: DEFAULT_SMOKE_PROMPT }],
				stream: true,
				max_tokens: 16,
			}),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) {
			const body = await responsePreview(response);
			const failure = classifyHttpFailure("chat_stream", response.status, body, config.provider);
			return { name: "chat_stream", status: "error", ...failure };
		}
		const chunks = await readStreamingBody(response);
		if (chunks === 0) {
			return {
				name: "chat_stream",
				status: "error",
				category: "empty_response",
				message: "Streaming chat smoke reached the server but returned no body chunks.",
				action:
					"Check whether the selected model supports streaming chat completions and inspect the local server logs.",
			};
		}
		return {
			name: "chat_stream",
			status: "ok",
			message: `Streaming chat smoke succeeded for ${model} (${chunks} chunk${chunks === 1 ? "" : "s"}).`,
		};
	} catch (error) {
		const failure = classifyThrownFailure("chat_stream", error, timeoutMs, config.provider);
		return { name: "chat_stream", status: "error", ...failure };
	}
}

async function runSingleProviderDiscover(
	configResult: LocalOpenAICompatConfig,
	timeoutMs: number,
): Promise<LocalProviderDiscoveryResult> {
	const diagnostics = await diagnoseLocalModels(configResult, timeoutMs);
	if (diagnostics.check.status === "ok") {
		return {
			ok: true,
			provider: configResult.provider,
			baseUrl: configResult.baseUrl,
			models: diagnostics.models,
			message: `Discovered ${diagnostics.models.length} model${diagnostics.models.length === 1 ? "" : "s"}.`,
		};
	}
	return {
		ok: false,
		provider: configResult.provider,
		baseUrl: configResult.baseUrl,
		models: [],
		message: "Local provider model discovery failed.",
		error: diagnostics.check.error,
		category: diagnostics.check.category,
		action: diagnostics.check.action,
	};
}

export async function runLocalProviderDiscover(
	cmd: Omit<LocalProviderSmokeCommandArgs, "model" | "smoke">,
): Promise<LocalProviderDiscoveryResult> {
	const timeoutMs = cmd.timeoutMs && cmd.timeoutMs > 0 ? cmd.timeoutMs : DEFAULT_TIMEOUT_MS;
	if (cmd.provider?.trim().toLowerCase() === "all") {
		const allConfigs = await resolveAllLocalProviderConfigs(cmd.modelsPath);
		if ("ok" in allConfigs) {
			return {
				ok: false,
				provider: "all",
				models: [],
				message: allConfigs.message,
				error: allConfigs.error,
				category: allConfigs.category,
				action: allConfigs.action,
			};
		}
		const results = await Promise.all(allConfigs.map(cfg => runSingleProviderDiscover(cfg, timeoutMs)));
		const reachable = results.filter(entry => entry.ok);
		const models = reachable.flatMap(entry => entry.models.map(id => `${entry.provider}/${id}`));
		return {
			ok: reachable.length > 0,
			provider: "all",
			models,
			providers: results,
			message:
				reachable.length > 0
					? `Discovered ${models.length} model${models.length === 1 ? "" : "s"} across ${reachable.length} local provider${reachable.length === 1 ? "" : "s"}.`
					: "No running local providers responded.",
			...(reachable.length === 0
				? {
						category: "unreachable" as const,
						action:
							"Start a local server (Ollama, LM Studio, llama.cpp, oMLX, vLLM, or SGLang) or pass --provider <name>.",
					}
				: {}),
		};
	}

	const configResult = await readLocalConfig(cmd.modelsPath, cmd.provider);
	if ("ok" in configResult) {
		return {
			ok: false,
			provider: configResult.provider ?? cmd.provider?.trim().toLowerCase() ?? "local",
			models: [],
			message: configResult.message,
			error: configResult.error,
			category: configResult.category,
			action: configResult.action,
		};
	}
	return runSingleProviderDiscover(configResult, timeoutMs);
}

function configCheckMessage(config: LocalOpenAICompatConfig): string {
	if (config.provider === "local" && config.source === "models-config") {
		return "Found providers.local.openaiCompat without mutating config.";
	}
	if (config.source === "models-config") {
		return `Resolved ${config.provider} endpoint (${config.baseUrl}) from models config without mutating config.`;
	}
	if (config.source === "env") {
		return `Resolved ${config.provider} endpoint (${config.baseUrl}) from environment.`;
	}
	return `Using default ${config.provider} loopback endpoint (${config.baseUrl}).`;
}

async function runSingleProviderStatus(
	configResult: LocalOpenAICompatConfig,
	cmd: LocalProviderSmokeCommandArgs,
	discoveryTimeoutMs: number,
	smokeTimeoutMs: number,
): Promise<LocalProviderStatusResult> {
	const checks: LocalProviderDiagnosticCheck[] = [
		{
			name: "config",
			status: "ok",
			message: configCheckMessage(configResult),
		},
	];
	const modelDiagnostics = await diagnoseLocalModels(configResult, discoveryTimeoutMs);
	checks.push(modelDiagnostics.check);
	let model = cmd.model?.trim();
	const shouldSmoke = Boolean(cmd.smoke || model);
	if (!shouldSmoke) {
		checks.push({
			name: "chat_stream",
			status: "skipped",
			message: "Streaming chat smoke skipped; pass --smoke or --model to run it.",
		});
	} else if (modelDiagnostics.check.status !== "ok") {
		checks.push({
			name: "chat_stream",
			status: "skipped",
			message: "Streaming chat smoke skipped because GET /v1/models did not pass.",
			action: "Fix the /v1/models diagnostic first, then retry with --smoke or --model.",
		});
	} else {
		model = model || modelDiagnostics.models[0];
		if (!model) {
			checks.push({
				name: "chat_stream",
				status: "skipped",
				message: "Streaming chat smoke skipped because no model id was available.",
				action: "Pass --model with a loaded local model id.",
			});
		} else {
			checks.push(await diagnoseChatStream(configResult, model, smokeTimeoutMs));
		}
	}
	const ok = checks.every(check => check.status !== "error");
	return {
		ok,
		provider: configResult.provider,
		baseUrl: configResult.baseUrl,
		model,
		models: modelDiagnostics.models,
		checks,
		message: ok ? "Local provider diagnostics passed." : "Local provider diagnostics failed.",
	};
}

export async function runLocalProviderStatus(cmd: LocalProviderSmokeCommandArgs): Promise<LocalProviderStatusResult> {
	const discoveryTimeoutMs = cmd.timeoutMs && cmd.timeoutMs > 0 ? cmd.timeoutMs : DEFAULT_TIMEOUT_MS;
	const smokeTimeoutMs = cmd.timeoutMs && cmd.timeoutMs > 0 ? cmd.timeoutMs : DEFAULT_SMOKE_TIMEOUT_MS;
	if (cmd.provider?.trim().toLowerCase() === "all") {
		const allConfigs = await resolveAllLocalProviderConfigs(cmd.modelsPath);
		if ("ok" in allConfigs) {
			return {
				ok: false,
				provider: "all",
				models: [],
				checks: [
					{
						name: "config",
						status: "error",
						message: allConfigs.message,
						error: allConfigs.error,
						category: allConfigs.category,
						action: allConfigs.action,
					},
				],
				message: "Local provider diagnostics failed.",
			};
		}
		const providers = await Promise.all(
			allConfigs.map(cfg => runSingleProviderStatus(cfg, cmd, discoveryTimeoutMs, smokeTimeoutMs)),
		);
		const healthy = providers.filter(entry => entry.ok);
		const reachable = providers.filter(entry => entry.checks.some(c => c.name === "models" && c.status === "ok"));
		const models = reachable.flatMap(entry => entry.models.map(id => `${entry.provider}/${id}`));
		const failureCategory =
			healthy.length === 0
				? reachable.length > 0
					? (reachable[0]?.checks.find(c => c.status === "error")?.category ?? ("http_error" as const))
					: ("unreachable" as const)
				: undefined;
		return {
			ok: healthy.length > 0,
			provider: "all",
			models,
			providers,
			checks: [
				{
					name: "models",
					status: healthy.length > 0 ? "ok" : "error",
					message:
						healthy.length > 0
							? `${healthy.length}/${providers.length} local provider${healthy.length === 1 ? "" : "s"} healthy (${healthy.map(entry => entry.provider).join(", ")}).`
							: reachable.length > 0
								? `${reachable.length}/${providers.length} local provider${reachable.length === 1 ? "" : "s"} reachable (${reachable.map(entry => entry.provider).join(", ")}), but streaming smoke failed.`
								: "No local providers are currently reachable.",
					...(failureCategory ? { category: failureCategory } : {}),
				},
			],
			message:
				healthy.length > 0
					? "Local provider diagnostics passed for at least one running server."
					: reachable.length > 0
						? "Reachable local provider(s) failed streaming smoke checks."
						: "No local providers are currently reachable.",
		};
	}

	const configResult = await readLocalConfig(cmd.modelsPath, cmd.provider);
	if ("ok" in configResult) {
		return {
			ok: false,
			provider: configResult.provider ?? cmd.provider?.trim().toLowerCase() ?? "local",
			models: [],
			checks: [
				{
					name: "config",
					status: "error",
					message: configResult.message,
					error: configResult.error,
					category: configResult.category,
					action: configResult.action,
				},
			],
			message: "Local provider diagnostics failed.",
		};
	}
	return runSingleProviderStatus(configResult, cmd, discoveryTimeoutMs, smokeTimeoutMs);
}

export async function runLocalProviderSmoke(cmd: LocalProviderSmokeCommandArgs): Promise<LocalProviderSmokeResult> {
	const discoveryTimeoutMs = cmd.timeoutMs && cmd.timeoutMs > 0 ? cmd.timeoutMs : DEFAULT_TIMEOUT_MS;
	const smokeTimeoutMs = cmd.timeoutMs && cmd.timeoutMs > 0 ? cmd.timeoutMs : DEFAULT_SMOKE_TIMEOUT_MS;
	if (cmd.provider?.trim().toLowerCase() === "all") {
		const discovery = await runLocalProviderDiscover({
			provider: "all",
			modelsPath: cmd.modelsPath,
			timeoutMs: discoveryTimeoutMs,
		});
		const firstReachable = discovery.providers?.find(entry => entry.ok && entry.models.length > 0);
		if (!firstReachable) {
			return {
				ok: false,
				provider: "all",
				message: "No running local provider with models found for smoke test.",
				category: "unreachable",
				action: "Start a local server (Ollama, LM Studio, llama.cpp, oMLX, vLLM, or SGLang) and retry.",
			};
		}
		return runLocalProviderSmoke({
			...cmd,
			provider: firstReachable.provider,
			model: cmd.model?.trim() || firstReachable.models[0],
		});
	}

	const configResult = await readLocalConfig(cmd.modelsPath, cmd.provider);
	if ("ok" in configResult) return configResult;

	let model = cmd.model?.trim();
	if (!model) {
		try {
			model = await discoverFirstModel(configResult, discoveryTimeoutMs);
		} catch (error) {
			const failure = classifyThrownFailure("models", error, discoveryTimeoutMs, configResult.provider);
			return {
				ok: false,
				provider: configResult.provider,
				baseUrl: configResult.baseUrl,
				model,
				message: failure.message,
				error: failure.error,
				category: failure.category,
				action: failure.action,
			};
		}
	}
	try {
		const check = await diagnoseChatStream(configResult, model, smokeTimeoutMs);
		if (check.status === "ok") {
			return {
				ok: true,
				provider: configResult.provider,
				baseUrl: configResult.baseUrl,
				model,
				message: check.message,
			};
		}
		return {
			ok: false,
			provider: configResult.provider,
			baseUrl: configResult.baseUrl,
			model,
			message: check.message,
			error: check.error,
			category: check.category,
			action: check.action,
		};
	} catch (error) {
		const failure = classifyThrownFailure("chat_stream", error, smokeTimeoutMs, configResult.provider);
		return {
			ok: false,
			provider: configResult.provider,
			baseUrl: configResult.baseUrl,
			model,
			message: failure.message,
			error: failure.error,
			category: failure.category,
			action: failure.action,
		};
	}
}

export async function runLocalProviderDiscoverCommand(
	cmd: Omit<LocalProviderSmokeCommandArgs, "model" | "smoke">,
): Promise<void> {
	const result = await runLocalProviderDiscover(cmd);
	if (cmd.json) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else if (result.providers) {
		const stream = result.ok ? process.stdout : process.stderr;
		stream.write(`${result.ok ? chalk.green("ok") : chalk.red("error")} ${result.message}\n`);
		for (const entry of result.providers) {
			const badge = entry.ok ? chalk.green("ok") : chalk.dim("off");
			const detail = entry.ok
				? `${entry.models.length} model(s): ${entry.models.join(", ")}`
				: (entry.category ?? "unavailable");
			stream.write(`  ${badge} ${entry.provider} (${entry.baseUrl ?? "<unknown>"}): ${detail}\n`);
		}
	} else if (result.ok) {
		process.stdout.write(`${chalk.green("ok")} ${result.message}\n`);
		process.stdout.write(`provider=${result.provider} baseUrl=${result.baseUrl}\n`);
		for (const model of result.models) {
			process.stdout.write(`${model}\n`);
		}
	} else {
		process.stderr.write(`${chalk.red("error")} ${result.message}\n`);
		process.stderr.write(`${chalk.dim(`provider=${result.provider} baseUrl=${result.baseUrl ?? "<unknown>"}`)}\n`);
		if (result.error) process.stderr.write(`${chalk.dim(result.error)}\n`);
		if (result.action) process.stderr.write(`${chalk.dim(`action: ${result.action}`)}\n`);
	}
	if (!result.ok) process.exitCode = 1;
}

function renderStatusCheck(check: LocalProviderDiagnosticCheck): string {
	const label =
		check.status === "ok"
			? chalk.green("ok")
			: check.status === "skipped"
				? chalk.yellow("skip")
				: chalk.red("error");
	const suffix = check.category ? chalk.dim(` [${check.category}]`) : "";
	return `${label} ${check.name}: ${check.message}${suffix}\n`;
}

export async function runLocalProviderStatusCommand(cmd: LocalProviderSmokeCommandArgs): Promise<void> {
	const result = await runLocalProviderStatus(cmd);
	if (cmd.json) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else if (result.providers) {
		const stream = result.ok ? process.stdout : process.stderr;
		stream.write(`${result.ok ? chalk.green("ok") : chalk.red("error")} ${result.message}\n`);
		for (const entry of result.providers) {
			const badge = entry.ok ? chalk.green("ok") : chalk.dim("off");
			const modelsSummary =
				entry.models.length > 0
					? ` (${entry.models.slice(0, 5).join(", ")}${entry.models.length > 5 ? ", ..." : ""})`
					: "";
			stream.write(`  ${badge} ${entry.provider} ${chalk.dim(entry.baseUrl ?? "<unknown>")}${modelsSummary}\n`);
		}
	} else {
		const stream = result.ok ? process.stdout : process.stderr;
		stream.write(`${result.ok ? chalk.green("ok") : chalk.red("error")} ${result.message}\n`);
		stream.write(
			`${chalk.dim(`provider=${result.provider} endpoint=${result.baseUrl ?? "<unknown>"}${result.model ? ` model=${result.model}` : ""}`)}\n`,
		);
		for (const check of result.checks) {
			stream.write(renderStatusCheck(check));
			if (check.error) stream.write(`${chalk.dim(`  ${check.error}`)}\n`);
			if (check.action) stream.write(`${chalk.dim(`  action: ${check.action}`)}\n`);
		}
		if (result.models.length > 0) {
			stream.write(`${chalk.dim(`models: ${result.models.join(", ")}`)}\n`);
		}
	}
	if (!result.ok) process.exitCode = 1;
}

export async function runLocalProviderSmokeCommand(cmd: LocalProviderSmokeCommandArgs): Promise<void> {
	const result = await runLocalProviderSmoke(cmd);
	if (cmd.json) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else if (result.ok) {
		process.stdout.write(`${chalk.green("ok")} ${result.message}\n`);
		process.stdout.write(`${chalk.dim(`endpoint=${result.baseUrl} model=${result.model}`)}\n`);
	} else {
		process.stderr.write(`${chalk.red("error")} ${result.message}\n`);
		if (result.baseUrl || result.model) {
			process.stderr.write(
				`${chalk.dim(`endpoint=${result.baseUrl ?? "<unknown>"} model=${result.model ?? "<unset>"}`)}\n`,
			);
		}
		if (result.error) process.stderr.write(`${chalk.dim(result.error)}\n`);
		if (result.action) process.stderr.write(`${chalk.dim(`action: ${result.action}`)}\n`);
	}
	if (!result.ok) process.exitCode = 1;
}
