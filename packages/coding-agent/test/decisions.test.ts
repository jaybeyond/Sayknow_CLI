import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import { createDecisionService } from "../src/decisions";
import type { DecisionBackend, DecisionRequest, DecisionResult } from "../src/decisions/types";
import { MAX_OPTIONS, validateQuestions } from "../src/decisions/types";
import { AuthStorage } from "../src/session/auth-storage";

function backend(name: string, impl: DecisionBackend["decide"]): DecisionBackend {
	return { name, decide: impl };
}

const answered: DecisionResult = {
	answers: { route: { type: "choice", choice: "blueprint" } },
	backend: "stub",
	model: "stub/model",
	calibrated: false,
	durationMs: 1,
};

const request: DecisionRequest = {
	state: "실행 전에 합의된 계획부터 세워줘",
	questions: { route: { type: "choice", instructions: "어디로", criteria: { blueprint: "계획", none: "그냥" } } },
};

test("disabled service never calls a backend", async () => {
	let calls = 0;
	const service = createDecisionService({
		registry: {} as never,
		settings: {} as never,
		backends: [
			backend("stub", async () => {
				calls += 1;
				return answered;
			}),
		],
	});
	expect(service.enabled).toBe(false);
	expect(await service.decide(request)).toBeNull();
	expect(calls).toBe(0);
});

test("a throwing backend fails open to the next one instead of rejecting", async () => {
	const service = createDecisionService({
		registry: {} as never,
		settings: {} as never,
		enabled: true,
		backends: [
			backend("boom", async () => {
				throw new Error("network down");
			}),
			backend("stub", async () => answered),
		],
	});
	const result = await service.decide(request);
	expect(result?.answers.route).toEqual({ type: "choice", choice: "blueprint" });
});

test("resolves null rather than throwing when every backend is unavailable", async () => {
	const service = createDecisionService({
		registry: {} as never,
		settings: {} as never,
		enabled: true,
		backends: [
			backend("absent", async () => null),
			backend("boom", async () => {
				throw new Error("offline");
			}),
		],
	});
	expect(await service.decide(request)).toBeNull();
});

test("a hung backend is abandoned at the timeout and reports null", async () => {
	const service = createDecisionService({
		registry: {} as never,
		settings: {} as never,
		enabled: true,
		timeoutMs: 30,
		backends: [
			backend(
				"hang",
				req =>
					new Promise(resolve => {
						req.signal?.addEventListener("abort", () => resolve(null), { once: true });
					}),
			),
		],
	});
	const started = Date.now();
	expect(await service.decide(request)).toBeNull();
	expect(Date.now() - started).toBeLessThan(2000);
});

test("caller abort propagates into the backend", async () => {
	const controller = new AbortController();
	const service = createDecisionService({
		registry: {} as never,
		settings: {} as never,
		enabled: true,
		backends: [
			backend(
				"watch",
				req =>
					new Promise(resolve => {
						req.signal?.addEventListener("abort", () => resolve(null), { once: true });
					}),
			),
		],
	});
	const pending = service.decide({ ...request, signal: controller.signal });
	controller.abort();
	expect(await pending).toBeNull();
});

test("rejects question sets an enum-constrained backend could not express", () => {
	expect(() => validateQuestions({})).toThrow(/must not be empty/);
	expect(() => validateQuestions({ q: { type: "choice", instructions: "x", criteria: { only: "one" } } })).toThrow(
		/2-16 options/,
	);
	expect(() => validateQuestions({ q: { type: "score", instructions: "x", criteria: ["a"] } })).toThrow(
		/2-16 options/,
	);
	const tooMany = Object.fromEntries(Array.from({ length: MAX_OPTIONS + 1 }, (_, i) => [`o${i}`, "x"]));
	expect(() => validateQuestions({ q: { type: "choice", instructions: "x", criteria: tooMany } })).toThrow(
		/2-16 options/,
	);
	expect(() => validateQuestions({ q: { type: "noul", instructions: "  " } })).toThrow(/needs instructions/);
});

test("accepts the boundary sizes an enum can carry", () => {
	const exactly = Object.fromEntries(Array.from({ length: MAX_OPTIONS }, (_, i) => [`o${i}`, "x"]));
	expect(() => validateQuestions({ q: { type: "choice", instructions: "x", criteria: exactly } })).not.toThrow();
	expect(() =>
		validateQuestions({ q: { type: "score", instructions: "x", criteria: ["low", "high"] } }),
	).not.toThrow();
});

test("a backend that ignores its abort signal cannot hang the turn", async () => {
	const service = createDecisionService({
		registry: {} as never,
		settings: {} as never,
		enabled: true,
		timeoutMs: 40,
		// Deliberately uncooperative: never resolves, never watches the signal.
		backends: [backend("stuck", () => new Promise<never>(() => {}))],
	});
	const started = Date.now();
	expect(await service.decide(request)).toBeNull();
	expect(Date.now() - started).toBeLessThan(2000);
});

// --- TypeSafe backend -------------------------------------------------------

import type { Question } from "../src/decisions/types";
import { createTypeSafeDecisionBackend } from "../src/decisions/typesafe-backend";

function registryWithKey(key: string | undefined) {
	return {
		async getApiKeyForProvider() {
			return key;
		},
	} as never;
}

const tsQuestions: Record<string, Question> = {
	dept: { type: "choice", instructions: "which octo", criteria: { billing: "money", technical: "bugs" } },
	urgent: { type: "noul", instructions: "is it urgent" },
	sev: { type: "score", instructions: "severity", criteria: ["low", "mid", "high"] },
};

function jsonResponse(body: unknown, status = 200) {
	return async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("no stored key means the backend steps aside silently", async () => {
	let called = false;
	const backend = createTypeSafeDecisionBackend({
		registry: registryWithKey(undefined),
		fetchImpl: (async () => {
			called = true;
			return new Response("{}");
		}) as never,
	});
	expect(await backend.decide({ state: "x", questions: tsQuestions })).toBeNull();
	expect(called).toBe(false);
});

test("maps every answer type and is the only backend allowed to claim calibration", async () => {
	const backend = createTypeSafeDecisionBackend({
		registry: registryWithKey("sk-test"),
		fetchImpl: jsonResponse({
			model: "jev-1.13.0",
			answers: {
				dept: {
					type: "choice",
					choice: "technical",
					probabilities: { billing: 0.1, technical: 0.9 },
					confidence: 0.8,
				},
				urgent: { type: "noul", noul: 0.93 },
				sev: { type: "score", score: 1.7, legend: { "0": "low", "1": "mid", "2": "high" } },
			},
		}) as never,
	});
	const result = await backend.decide({ state: "payouts failing", questions: tsQuestions });
	expect(result?.calibrated).toBe(true);
	expect(result?.model).toBe("jev-1.13.0");
	expect(result?.answers.dept).toMatchObject({ type: "choice", choice: "technical" });
	expect(result?.answers.urgent).toMatchObject({ type: "noul", noul: 0.93 });
	// score keeps the fractional value and derives the discrete level from it
	expect(result?.answers.sev).toMatchObject({ type: "score", score: 1.7, level: 2 });
});

test("an option outside the declared set is dropped, not coerced", async () => {
	const backend = createTypeSafeDecisionBackend({
		registry: registryWithKey("sk-test"),
		fetchImpl: jsonResponse({ answers: { dept: { type: "choice", choice: "legal" } } }) as never,
	});
	const only = { dept: tsQuestions.dept as Question };
	expect(await backend.decide({ state: "x", questions: only })).toBeNull();
});

test("a key replaced by another process after startup is picked up on 401", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-typesafe-reload-"));
	const dbPath = path.join(dir, "agent.db");
	// This session opened the store before the key was replaced elsewhere.
	const sessionStorage = await AuthStorage.create(dbPath);
	const otherProcess = await AuthStorage.create(dbPath);
	try {
		await sessionStorage.set("typesafe", { type: "api_key", key: "old-key" });
		await otherProcess.reload();
		const registry = new ModelRegistry(sessionStorage);
		expect(await registry.getApiKeyForProvider("typesafe", "s1")).toBe("old-key");
		await otherProcess.set("typesafe", { type: "api_key", key: "new-key" });

		const sent: string[] = [];
		const backend = createTypeSafeDecisionBackend({
			registry,
			sessionId: "s1",
			fetchImpl: (async (_input: string, init: RequestInit) => {
				const key = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
				sent.push(key);
				return key === "new-key"
					? new Response(JSON.stringify({ answers: { urgent: { type: "noul", noul: 0.9 } } }))
					: new Response("{}", { status: 401 });
			}) as never,
		});
		const result = await backend.decide({ state: "x", questions: { urgent: tsQuestions.urgent as Question } });
		expect(sent).toEqual(["old-key", "new-key"]);
		expect(result?.answers.urgent).toMatchObject({ type: "noul", noul: 0.9 });
	} finally {
		sessionStorage.close();
		otherProcess.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("a rejected key that did not change is not retried", async () => {
	let calls = 0;
	let reloads = 0;
	const backend = createTypeSafeDecisionBackend({
		registry: {
			authStorage: {
				async reload() {
					reloads += 1;
				},
			},
			async getApiKeyForProvider() {
				return "bad-key";
			},
		} as never,
		fetchImpl: (async () => {
			calls += 1;
			return new Response("{}", { status: 401 });
		}) as never,
	});
	expect(await backend.decide({ state: "x", questions: tsQuestions })).toBeNull();
	expect(calls).toBe(1);
	expect(reloads).toBe(1);
});

test("an HTTP failure resolves null so the next backend can answer", async () => {
	const backend = createTypeSafeDecisionBackend({
		registry: registryWithKey("sk-test"),
		fetchImpl: jsonResponse({ error: "rate limited" }, 429) as never,
	});
	expect(await backend.decide({ state: "x", questions: tsQuestions })).toBeNull();
});

test("sends the System One wire shape the hosted API documents", async () => {
	let sent: Record<string, unknown> | undefined;
	let url: string | undefined;
	let auth: string | null | undefined;
	const backend = createTypeSafeDecisionBackend({
		registry: registryWithKey("sk-test"),
		fetchImpl: (async (input: string, init: RequestInit) => {
			url = input;
			auth = new Headers(init.headers).get("Authorization");
			sent = JSON.parse(String(init.body));
			return new Response(JSON.stringify({ answers: { urgent: { type: "noul", noul: 1 } } }));
		}) as never,
	});
	await backend.decide({ state: "s", questions: { urgent: tsQuestions.urgent as Question } });
	expect(url).toBe("https://api.typesafe.ai/v1/systemone");
	expect(auth).toBe("Bearer sk-test");
	expect(sent).toMatchObject({ state: "s", model: "jev-latest" });
	// noul carries no criteria on the wire
	expect(sent?.questions).toEqual({ urgent: { type: "noul", instructions: "is it urgent" } });
});

// --- cost guard --------------------------------------------------------------

import { createLlmDecisionBackend } from "../src/decisions/llm-backend";

/** Minimal Settings stub: role resolution reads usage order and the role mapping. */
function settingsStub(role = "test-model") {
	return {
		getStorage: () => undefined,
		getModelRole: () => role,
	} as never;
}

function registryWithModel(inputCostPerMTok: number, onGetApiKey?: () => void) {
	const model = {
		provider: "anthropic",
		id: "test-model",
		cost: { input: inputCostPerMTok, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
	};
	const registry = {
		getAvailable: () => [model],
		async getApiKey() {
			onGetApiKey?.();
			// Stop before the network: these tests only assert whether the guard was passed.
			return undefined;
		},
	};
	return { model, registry: registry as never };
}

test("declines a frontier model: a decision must never cost more than what it replaces", async () => {
	let reached = false;
	const { registry } = registryWithModel(15, () => {
		reached = true;
	});
	const backend = createLlmDecisionBackend({ registry, settings: settingsStub() });
	expect(await backend.decide({ state: "라우팅 대상", questions: tsQuestions })).toBeNull();
	// Declined before touching credentials, so no request is ever prepared.
	expect(reached).toBe(false);
});

test("an explicit model override is the caller's call and bypasses the ceiling", async () => {
	let reached = false;
	const { registry, model } = registryWithModel(15, () => {
		reached = true;
	});
	const backend = createLlmDecisionBackend({ registry, settings: settingsStub(), model: model as never });
	await backend.decide({ state: "x", questions: tsQuestions });
	expect(reached).toBe(true);
});

test("the ceiling is configurable for callers that accept the cost", async () => {
	let reached = false;
	const { registry } = registryWithModel(15, () => {
		reached = true;
	});
	const backend = createLlmDecisionBackend({ registry, settings: settingsStub(), maxInputCostPerMTok: 100 });
	await backend.decide({ state: "x", questions: tsQuestions });
	expect(reached).toBe(true);
});

// --- antigravity-acp exclusion -----------------------------------------------

/**
 * An `antigravity-acp` model is a live ACP session: a forced `emit_decisions` call would
 * hijack it. It is cheap, flash-named and from the preferred provider, so without the
 * exclusion it would win every selection path below.
 */
function registryWithAcp() {
	const acp = {
		api: "antigravity-acp",
		provider: "antigravity-acp",
		id: "gemini-4-flash",
		baseUrl: "antigravity-acp://local",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
	};
	const hosted = {
		api: "anthropic-messages",
		provider: "anthropic",
		id: "claude-haiku-4-5",
		baseUrl: "https://api.anthropic.com",
		cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
	};
	const picked: string[] = [];
	const registry = {
		getAvailable: () => [acp, hosted],
		async getApiKey(model: { provider: string; id: string }) {
			picked.push(`${model.provider}/${model.id}`);
			return undefined; // stop before the network
		},
	};
	return { acp, registry: registry as never, picked };
}

test("auto ranking never routes a decision through an antigravity-acp session", async () => {
	clearDeadModelCache();
	const { registry, picked } = registryWithAcp();
	const backend = createLlmDecisionBackend({
		registry,
		settings: settingsStub(),
		preferredProvider: "antigravity-acp",
	});
	await backend.decide({ state: "x", questions: tsQuestions });
	expect(picked).toEqual(["anthropic/claude-haiku-4-5"]);
});

test("an explicit antigravity-acp override falls back to the ranked hosted model", async () => {
	clearDeadModelCache();
	const { registry, acp, picked } = registryWithAcp();
	const backend = createLlmDecisionBackend({ registry, settings: settingsStub(), model: acp as never });
	await backend.decide({ state: "x", questions: tsQuestions });
	expect(picked).toEqual(["anthropic/claude-haiku-4-5"]);
});

test("a smol role pointing at antigravity-acp falls back to the ranked hosted model", async () => {
	clearDeadModelCache();
	const { registry, picked } = registryWithAcp();
	const backend = createLlmDecisionBackend({
		registry,
		settings: settingsStub("antigravity-acp/gemini-4-flash"),
	});
	await backend.decide({ state: "x", questions: tsQuestions });
	expect(picked).toEqual(["anthropic/claude-haiku-4-5"]);
});

test("an ignored antigravity-acp override does not lift the cost ceiling", async () => {
	clearDeadModelCache();
	const { registry, acp, picked } = registryWithAcp();
	// Ceiling below the hosted model: the override must not smuggle in the bypass.
	const backend = createLlmDecisionBackend({
		registry,
		settings: settingsStub(),
		model: acp as never,
		maxInputCostPerMTok: 0.5,
	});
	expect(await backend.decide({ state: "x", questions: tsQuestions })).toBeNull();
	expect(picked).toEqual([]);
});

// --- local runtime preference ------------------------------------------------

import { clearLocalRuntimeLivenessCache } from "../src/decisions/llm-backend";

function registryWithLocal(localAlive: boolean) {
	const local = {
		provider: "lm-studio",
		id: "qwen3-4b-local",
		baseUrl: "http://127.0.0.1:1234/v1",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
	};
	const hosted = {
		provider: "anthropic",
		id: "claude-haiku-4-5",
		baseUrl: "https://api.anthropic.com",
		cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
	};
	let picked: string | undefined;
	const registry = {
		getAvailable: () => [hosted, local],
		async getApiKey(model: { provider: string; id: string }) {
			picked = `${model.provider}/${model.id}`;
			return undefined; // stop before the network
		},
	};
	const fetchImpl = (async (url: string) => {
		if (!url.startsWith("http://127.0.0.1:1234")) throw new Error(`unexpected probe: ${url}`);
		if (!localAlive) throw new Error("ECONNREFUSED");
		return new Response("{}", { status: 200 });
	}) as never;
	return { registry: registry as never, fetchImpl, picked: () => picked };
}

test("a live local runtime wins: zero tokens and nothing leaves the machine", async () => {
	clearLocalRuntimeLivenessCache();
	const { registry, fetchImpl, picked } = registryWithLocal(true);
	const backend = createLlmDecisionBackend({ registry, settings: settingsStub(), fetchImpl });
	await backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions });
	expect(picked()).toBe("lm-studio/qwen3-4b-local");
});

test("a dead local runtime is skipped rather than hung on", async () => {
	clearLocalRuntimeLivenessCache();
	const { registry, fetchImpl, picked } = registryWithLocal(false);
	const backend = createLlmDecisionBackend({ registry, settings: settingsStub(), fetchImpl });
	await backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions });
	// The registry lists local models whether or not the runtime is up, so the probe is
	// the only thing standing between a decision and a dead endpoint.
	expect(picked()).toBe("anthropic/claude-haiku-4-5");
});

test("liveness is probed once, not on every decision", async () => {
	clearLocalRuntimeLivenessCache();
	let probes = 0;
	const { registry } = registryWithLocal(true);
	const counting = (async (url: string) => {
		probes += 1;
		if (!url.startsWith("http://127.0.0.1:1234")) throw new Error("unexpected");
		return new Response("{}", { status: 200 });
	}) as never;
	const backend = createLlmDecisionBackend({ registry, settings: settingsStub(), fetchImpl: counting });
	await backend.decide({ state: "첫 번째 판단", questions: tsQuestions });
	await backend.decide({ state: "두 번째 판단", questions: tsQuestions });
	expect(probes).toBe(1);
});

// --- candidate iteration ------------------------------------------------------

import { clearDeadModelCache } from "../src/decisions/llm-backend";

type Scripted = "ok" | "404" | "hang" | "no-tool";

/**
 * Two hosted small models per provider; `script` decides how each one answers. The
 * completion is scripted, not fetched, so the only thing under test is which model the
 * backend tries, in what order, and what it does with the answer.
 */
function scriptedRegistry(script: Record<string, Scripted>, preferredProvider?: string) {
	const models = [
		{
			provider: "anthropic",
			id: "claude-3-haiku-20240307",
			cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: false,
		},
		{
			provider: "anthropic",
			id: "claude-haiku-4-5",
			cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: true,
		},
		{
			provider: "zai",
			id: "glm-4.5-flash",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: true,
		},
	];
	const tried: string[] = [];
	const registry = {
		getAvailable: () => models,
		async getApiKey() {
			return "k";
		},
	};
	const completeImpl = (async (
		model: { provider: string; id: string },
		_ctx: unknown,
		opts: { signal?: AbortSignal },
	) => {
		const key = `${model.provider}/${model.id}`;
		tried.push(key);
		switch (script[key] ?? "ok") {
			case "404":
				return {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorStatus: 404,
					errorMessage: "not_found_error",
				};
			case "hang":
				return await new Promise(resolve =>
					opts.signal?.addEventListener(
						"abort",
						() => resolve({ role: "assistant", content: [], stopReason: "aborted" }),
						{ once: true },
					),
				);
			case "no-tool":
				return { role: "assistant", content: [{ type: "text", text: "blueprint" }], stopReason: "stop" };
			default:
				return {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "t",
							name: "emit_decisions",
							arguments: { dept: "billing", urgent: "probably_yes", sev: "mid" },
						},
					],
					stopReason: "toolUse",
				};
		}
	}) as never;
	const backend = createLlmDecisionBackend({
		registry: registry as never,
		settings: settingsStub("unset-role"),
		completeImpl,
		preferredProvider,
		attemptTimeoutMs: 20,
	});
	return { backend, tried };
}

test("a model the provider no longer serves is skipped for the next candidate, and remembered", async () => {
	clearDeadModelCache();
	const { backend, tried } = scriptedRegistry({ "anthropic/claude-3-haiku-20240307": "404" }, "anthropic");
	const first = await backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions });
	expect(first?.model).toBe("anthropic/claude-haiku-4-5");
	expect(tried).toEqual(["anthropic/claude-3-haiku-20240307", "anthropic/claude-haiku-4-5"]);

	tried.length = 0;
	const second = await backend.decide({ state: "두 번째 문장", questions: tsQuestions });
	expect(second?.model).toBe("anthropic/claude-haiku-4-5");
	// The 404 is not paid for again on the next turn.
	expect(tried).toEqual(["anthropic/claude-haiku-4-5"]);
});

test("a model that blows the attempt budget is abandoned for the next candidate", async () => {
	clearDeadModelCache();
	const { backend, tried } = scriptedRegistry({ "anthropic/claude-3-haiku-20240307": "hang" }, "anthropic");
	const result = await backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions });
	expect(result?.model).toBe("anthropic/claude-haiku-4-5");
	expect(tried).toEqual(["anthropic/claude-3-haiku-20240307", "anthropic/claude-haiku-4-5"]);
});

test("the provider the user is already chatting with is tried before cheaper ones elsewhere", async () => {
	clearDeadModelCache();
	// Price order would put the free zai tier first; the session is on anthropic.
	const { tried } = await (async () => {
		const r = scriptedRegistry({ "anthropic/claude-3-haiku-20240307": "404" }, "anthropic");
		await r.backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions });
		return r;
	})();
	expect(tried[0]).toBe("anthropic/claude-3-haiku-20240307");
	expect(tried).not.toContain("zai/glm-4.5-flash");

	clearDeadModelCache();
	const other = scriptedRegistry({}, "zai");
	await other.backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions });
	expect(other.tried).toEqual(["zai/glm-4.5-flash"]);
});

test("a model that answers but ignores the forced tool is neither retried nor remembered as dead", async () => {
	clearDeadModelCache();
	const { backend, tried } = scriptedRegistry({ "anthropic/claude-3-haiku-20240307": "no-tool" });
	expect(await backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions })).toBeNull();
	expect(tried).toEqual(["anthropic/claude-3-haiku-20240307"]);
	tried.length = 0;
	await backend.decide({ state: "다시", questions: tsQuestions });
	expect(tried).toEqual(["anthropic/claude-3-haiku-20240307"]);
});

test("every candidate dead resolves null, not an exception, so the next backend can answer", async () => {
	clearDeadModelCache();
	const { backend } = scriptedRegistry({
		"anthropic/claude-3-haiku-20240307": "404",
		"anthropic/claude-haiku-4-5": "404",
		"zai/glm-4.5-flash": "404",
	});
	expect(await backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions })).toBeNull();
});

test("a local runtime contributes one candidate, the smallest chat model, never an embedding model", async () => {
	clearDeadModelCache();
	clearLocalRuntimeLivenessCache();
	const mk = (id: string) => ({
		provider: "ollama",
		id,
		baseUrl: "http://127.0.0.1:11434/v1",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
	});
	const hosted = {
		provider: "anthropic",
		id: "claude-haiku-4-5",
		cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: true,
	};
	const models = [hosted, mk("qwen3.5:9b"), mk("nomic-embed-text:latest"), mk("gemma4:e4b"), mk("qwen3:1.7b")];
	const tried: string[] = [];
	const registry = {
		getAvailable: () => models,
		async getApiKey() {
			return "k";
		},
	};
	const completeImpl = (async (
		model: { provider: string; id: string },
		_ctx: unknown,
		opts: { signal?: AbortSignal },
	) => {
		tried.push(`${model.provider}/${model.id}`);
		if (model.provider === "ollama") {
			// Cold start: never answers inside the attempt budget.
			return await new Promise(resolve =>
				opts.signal?.addEventListener(
					"abort",
					() => resolve({ role: "assistant", content: [], stopReason: "aborted" }),
					{ once: true },
				),
			);
		}
		return {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "t",
					name: "emit_decisions",
					arguments: { dept: "billing", urgent: "probably_yes", sev: "mid" },
				},
			],
			stopReason: "toolUse",
		};
	}) as never;
	const fetchImpl = (async () => new Response("{}", { status: 200 })) as never;
	const backend = createLlmDecisionBackend({
		registry: registry as never,
		settings: settingsStub("unset-role"),
		completeImpl,
		fetchImpl,
		preferredProvider: "anthropic",
		attemptTimeoutMs: 20,
	});

	const first = await backend.decide({ state: "라우팅 대상 문장", questions: tsQuestions });
	expect(first?.model).toBe("anthropic/claude-haiku-4-5");
	// Smallest chat model once, then straight to hosted: no 9b, no e4b, no embedder.
	expect(tried).toEqual(["ollama/qwen3:1.7b", "anthropic/claude-haiku-4-5"]);

	tried.length = 0;
	await backend.decide({ state: "다음 턴", questions: tsQuestions });
	// The miss parks the runtime: the next size up is not tried on the next turn.
	expect(tried).toEqual(["anthropic/claude-haiku-4-5"]);
});

test("a caller that already aborted gets null at once, not an attempt budget of silence", async () => {
	clearDeadModelCache();
	let attempts = 0;
	const { backend } = (() => {
		const r = scriptedRegistry({ "anthropic/claude-haiku-4-5": "hang" }, "anthropic");
		return r;
	})();
	const counting: DecisionBackend = {
		name: "llm",
		decide: async request => {
			attempts += 1;
			return backend.decide(request);
		},
	};
	const controller = new AbortController();
	// The first backend aborts the caller while it is running, then steps aside.
	const aborter: DecisionBackend = {
		name: "aborter",
		decide: async () => {
			controller.abort();
			return null;
		},
	};
	const service = createDecisionService({
		registry: {} as never,
		settings: {} as never,
		enabled: true,
		backends: [aborter, counting],
	});
	const started = Date.now();
	expect(await service.decide({ ...request, signal: controller.signal })).toBeNull();
	expect(attempts).toBe(0);
	expect(Date.now() - started).toBeLessThan(100);
});

test("skips image and tts flash models that do not support function calling", async () => {
	clearDeadModelCache();
	const tried: string[] = [];
	const models = [
		{ id: "gemini-3.1-flash-image", provider: "google", cost: { input: 0.1 }, input: ["text"], reasoning: false },
		{
			id: "gemini-3.1-flash-tts-preview",
			provider: "google",
			cost: { input: 0.1 },
			input: ["text"],
			reasoning: false,
		},
		{ id: "gemini-2.5-flash", provider: "google", cost: { input: 0.2 }, input: ["text"], reasoning: false },
	];
	const registry = {
		getAvailable: () => models,
		getApiKey: async () => "key",
	};
	const completeImpl = (async (model: { provider: string; id: string }) => {
		tried.push(`${model.provider}/${model.id}`);
		return {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "t",
					name: "emit_decisions",
					arguments: { dept: "billing", urgent: "probably_yes", sev: "mid" },
				},
			],
			stopReason: "toolUse",
		};
	}) as never;
	const backend = createLlmDecisionBackend({
		registry: registry as never,
		settings: settingsStub("unset-role"),
		completeImpl,
		preferredProvider: "google",
	});
	const result = await backend.decide({ state: "check routing", questions: tsQuestions });
	expect(result?.model).toBe("google/gemini-2.5-flash");
	expect(tried).toEqual(["google/gemini-2.5-flash"]);
});

test("a retired smol role declines instead of ranking another provider's model", async () => {
	clearDeadModelCache();
	const { registry, picked } = registryWithAcp();
	const backend = createLlmDecisionBackend({ registry, settings: settingsStub("google/gemini-2.5-flash") });
	expect(await backend.decide({ state: "x", questions: tsQuestions })).toBeNull();
	expect(picked).toEqual([]);
});
