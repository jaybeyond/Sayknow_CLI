import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	runLocalProviderDiscover,
	runLocalProviderSmoke,
	runLocalProviderStatus,
} from "@sayknow-cli/coding-agent/cli/local-provider-smoke";
import { kNoAuth, ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import {
	addApiCompatibleProvider,
	formatProviderSetupResult,
} from "@sayknow-cli/coding-agent/setup/provider-onboarding";
import { hookFetch, Snowflake } from "@sayknow-cli/utils";
import { YAML } from "bun";

describe("local provider registry, CLI diagnostics, and onboarding improvements", () => {
	let tempDir: string;
	let modelsPath: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `skc-local-improvements-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.yml");
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
	});

	afterEach(() => {
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test("marks implicitly discovered oMLX, SGLang, and vLLM models as keyless and available", async () => {
		using _hook = hookFetch(input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/v1/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "Qwen3.6-35B-A3B-8bit", max_model_len: 131072 },
							{ id: "Llama-3.3-70B-Instruct-4bit", max_model_len: 65536 },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:30000/v1/models") {
				return new Response(JSON.stringify({ data: [{ id: "sglang-qwen3-32b", max_model_len: 131072 }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:8000/v1/models") {
				return new Response(JSON.stringify({ data: [{ id: "vllm-deepseek-r1", max_model_len: 65536 }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(null, { status: 404 });
		});

		const registry = new ModelRegistry(authStorage, modelsPath);
		await registry.refresh("online");

		const available = registry.getAvailable();
		const omlxQwen = available.find(m => m.provider === "omlx" && m.id === "Qwen3.6-35B-A3B-8bit");
		const omlxLlama = available.find(m => m.provider === "omlx" && m.id === "Llama-3.3-70B-Instruct-4bit");
		const sglangModel = available.find(m => m.provider === "sglang" && m.id === "sglang-qwen3-32b");
		const vllmModel = available.find(m => m.provider === "vllm" && m.id === "vllm-deepseek-r1");

		expect(omlxQwen).toBeDefined();
		expect(omlxLlama).toBeDefined();
		expect(omlxLlama?.reasoning).toBe(false);
		expect(
			omlxLlama?.compat && "thinkingFormat" in omlxLlama.compat ? omlxLlama.compat.thinkingFormat : undefined,
		).toBeUndefined();
		expect(sglangModel).toBeDefined();
		expect(vllmModel).toBeDefined();
		expect(vllmModel?.reasoning).toBe(true);

		expect(await registry.getApiKey(omlxQwen!)).toBe(kNoAuth);
		expect(await registry.getApiKey(sglangModel!)).toBe(kNoAuth);
		expect(await registry.getApiKey(vllmModel!)).toBe(kNoAuth);
		expect(await registry.getApiKeyForProvider("omlx")).toBe(kNoAuth);
		expect(await registry.getApiKeyForProvider("sglang")).toBe(kNoAuth);
		expect(await registry.getApiKeyForProvider("vllm")).toBe(kNoAuth);
	});

	test("prefers Ollama /api/ps runtime context_length and Modelfile num_ctx over model_info context_length", async () => {
		using _hook = hookFetch((input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/api/tags") {
				return new Response(JSON.stringify({ models: [{ name: "qwen3:8b" }, { name: "coder-custom:latest" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:11434/api/ps") {
				return new Response(
					JSON.stringify({ models: [{ name: "qwen3:8b", model: "qwen3:8b", context_length: 16384 }] }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				if (body.model === "qwen3:8b") {
					return new Response(
						JSON.stringify({
							capabilities: ["completion", "thinking"],
							parameters: "num_ctx 32768",
							model_info: { "qwen3.context_length": 131072 },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						capabilities: ["completion"],
						parameters: "num_ctx 24576",
						model_info: { "llama.context_length": 131072 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(null, { status: 404 });
		});

		const registry = new ModelRegistry(authStorage, modelsPath);
		await registry.refresh("online");

		expect(registry.find("ollama", "qwen3:8b")?.contextWindow).toBe(16384);
		expect(registry.find("ollama", "coder-custom:latest")?.contextWindow).toBe(24576);
	});

	test("uses LM Studio /api/v0/models metadata and llama.cpp reasoning inference in ModelRegistry", async () => {
		using _hook = hookFetch(input => {
			const url = String(input);
			if (url === "http://127.0.0.1:1234/v1/models") {
				return new Response(JSON.stringify({ data: [{ id: "qwen2.5-vl-7b" }, { id: "nomic-embed" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:1234/api/v0/models") {
				return new Response(
					JSON.stringify({
						data: [
							{ id: "qwen2.5-vl-7b", type: "vlm", loaded_context_length: 20480, capabilities: ["vision"] },
							{ id: "nomic-embed", type: "embeddings" },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/models") {
				return new Response(
					JSON.stringify({ data: [{ id: "deepseek-r1-distill-qwen-32b" }, { id: "llama-3.2:3b" }] }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:8080/props") {
				return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 32768 } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(null, { status: 404 });
		});

		const registry = new ModelRegistry(authStorage, modelsPath);
		await registry.refresh("online");

		const lmVlm = registry.find("lm-studio", "qwen2.5-vl-7b");
		expect(lmVlm).toMatchObject({ contextWindow: 20480, input: ["text", "image"] });
		expect(registry.find("lm-studio", "nomic-embed")).toBeUndefined();

		expect(registry.find("llama.cpp", "deepseek-r1-distill-qwen-32b")?.reasoning).toBe(true);
		expect(registry.find("llama.cpp", "llama-3.2:3b")?.reasoning).toBe(false);
	});

	test("diagnoses named built-in local providers and --provider all in local-provider CLI", async () => {
		using _hook = hookFetch((input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/v1/models") {
				return new Response("not found", { status: 404 });
			}
			if (url === "http://127.0.0.1:11434/api/tags") {
				return new Response(JSON.stringify({ models: [{ model: "qwen3:8b" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:11434/v1/chat/completions") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				expect(body.model).toBe("qwen3:8b");
				return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
					status: 200,
				});
			}
			if (url === "http://127.0.0.1:8000/v1/models") {
				return new Response(JSON.stringify({ data: [{ id: "vllm-model" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			throw new Error("connection refused");
		});

		const ollamaDiscover = await runLocalProviderDiscover({ provider: "ollama", modelsPath });
		expect(ollamaDiscover.ok).toBe(true);
		expect(ollamaDiscover.provider).toBe("ollama");
		expect(ollamaDiscover.models).toEqual(["qwen3:8b"]);

		const allStatus = await runLocalProviderStatus({ provider: "all", modelsPath, timeoutMs: 200 });
		expect(allStatus.ok).toBe(true);
		expect(allStatus.provider).toBe("all");
		expect(allStatus.models).toEqual(["ollama/qwen3:8b", "vllm/vllm-model"]);

		const smoke = await runLocalProviderSmoke({ provider: "ollama", modelsPath });
		expect(smoke.ok).toBe(true);
		expect(smoke.provider).toBe("ollama");
		expect(smoke.model).toBe("qwen3:8b");
	});

	test("configures keyless auto-discovery local presets with optional LAN base URL", async () => {
		const result = await addApiCompatibleProvider({
			preset: "ollama",
			baseUrl: "http://192.168.1.50:11434/v1",
			modelsPath,
		});
		expect(result.providerId).toBe("ollama");
		expect(result.credentialSource).toBe("none");
		expect(result.discoveryType).toBe("ollama");
		expect(result.baseUrl).toBe("http://192.168.1.50:11434/v1");
		expect(formatProviderSetupResult(result)).toContain("auto-discovered (ollama)");
		expect(formatProviderSetupResult(result)).toContain("none (keyless local)");

		const parsed = YAML.parse(fs.readFileSync(modelsPath, "utf8")) as {
			providers: Record<string, { auth: string; baseUrl: string; discovery?: { type: string } }>;
		};
		expect(parsed.providers.ollama).toMatchObject({
			auth: "none",
			baseUrl: "http://192.168.1.50:11434/v1",
			discovery: { type: "ollama" },
		});

		const registry = new ModelRegistry(authStorage, modelsPath);
		expect(registry.getError()).toBeUndefined();
		expect(registry.getDiscoverableProviders()).toContain("ollama");
	});

	test("keeps explicit auth:none LAN presets keyless even when ambient auth exists and preserves supportsReasoningEffort on discovery", async () => {
		authStorage.setRuntimeApiKey("vllm", "secret-ambient-vllm-key");
		await addApiCompatibleProvider({
			preset: "vllm",
			baseUrl: "http://192.168.1.50:8000/v1",
			modelsPath,
		});

		using _hook = hookFetch((input, init) => {
			if (String(input) !== "http://192.168.1.50:8000/v1/models") return new Response(null, { status: 404 });
			expect(new Headers(init?.headers).get("authorization")).toBeNull();
			return new Response(JSON.stringify({ data: [{ id: "deepseek-r1-32b", max_model_len: 65536 }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});

		const registry = new ModelRegistry(authStorage, modelsPath);
		await registry.refreshProvider("vllm", "online");

		const model = registry.find("vllm", "deepseek-r1-32b");
		expect(model?.reasoning).toBe(true);
		expect(
			model?.compat && "supportsReasoningEffort" in model.compat ? model.compat.supportsReasoningEffort : undefined,
		).toBe(true);
		expect(await registry.getApiKey(model!)).toBe(kNoAuth);
		expect(await registry.getApiKeyForProvider("vllm")).toBe(kNoAuth);
	});
});
