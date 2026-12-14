import { afterEach, describe, expect, test } from "bun:test";
import { resolveModelRoleOverrides } from "../src/main";

const ENV_KEYS = ["SKC_SMOL_MODEL", "SKC_SLOW_MODEL", "SKC_PLAN_MODEL"] as const;

function clearEnv(): void {
	for (const key of ENV_KEYS) delete Bun.env[key];
}

// Snapshot any ambient values so the suite never mutates the real environment.
const original = new Map(ENV_KEYS.map(key => [key, Bun.env[key]] as const));
afterEach(() => {
	for (const [key, value] of original) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
});

const noFlags = {} as Pick<Parameters<typeof resolveModelRoleOverrides>[0], "smol" | "slow" | "plan">;

describe("resolveModelRoleOverrides", () => {
	test("returns no overrides when neither CLI flags nor env vars are set", () => {
		clearEnv();
		expect(resolveModelRoleOverrides(noFlags)).toEqual({});
	});

	test("reads the documented SKC_*_MODEL names for all three roles", () => {
		clearEnv();
		Bun.env.SKC_SMOL_MODEL = "prov/smol";
		Bun.env.SKC_SLOW_MODEL = "prov/slow";
		Bun.env.SKC_PLAN_MODEL = "prov/plan";
		expect(resolveModelRoleOverrides(noFlags)).toEqual({
			smol: "prov/smol",
			slow: "prov/slow",
			plan: "prov/plan",
		});
	});

	test("honors SKC_SMOL_MODEL", () => {
		clearEnv();
		Bun.env.SKC_SMOL_MODEL = "prov/new";
		expect(resolveModelRoleOverrides(noFlags).smol).toBe("prov/new");
	});

	test("lets the CLI flag win over env", () => {
		clearEnv();
		Bun.env.SKC_PLAN_MODEL = "prov/env";
		expect(resolveModelRoleOverrides({ plan: "prov/cli" }).plan).toBe("prov/cli");
	});

	test("treats empty or whitespace-only env values as unset", () => {
		clearEnv();
		Bun.env.SKC_SMOL_MODEL = "   ";
		expect(resolveModelRoleOverrides(noFlags).smol).toBeUndefined();
		Bun.env.SKC_SMOL_MODEL = "";
		expect(resolveModelRoleOverrides(noFlags).smol).toBeUndefined();
	});

	test("passes an arbitrary model id through unchanged (validation is downstream)", () => {
		clearEnv();
		Bun.env.SKC_SMOL_MODEL = "not-a-real/model-id";
		expect(resolveModelRoleOverrides(noFlags).smol).toBe("not-a-real/model-id");
	});

	test("resolves fresh per call, so a later invocation does not inherit an earlier one", () => {
		clearEnv();
		Bun.env.SKC_SMOL_MODEL = "prov/first";
		expect(resolveModelRoleOverrides(noFlags).smol).toBe("prov/first");
		clearEnv();
		expect(resolveModelRoleOverrides(noFlags).smol).toBeUndefined();
	});
});
