import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { JSON_SCHEMA_OUTPUTS, stableJson } from "./generate-json-schemas";
import { RETIRED_WORKFLOW_IDS } from "./rebrand-inventory";
import { Settings } from "../packages/coding-agent/src/config/settings";
import { SETTINGS_SCHEMA } from "../packages/coding-agent/src/config/settings-schema";

function acceptsJsonSchemaFixture(schema: unknown, value: unknown): boolean {
	if (schema === true) return true;
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
	const definition = schema as {
		type?: string;
		properties?: Record<string, unknown>;
		additionalProperties?: boolean | unknown;
	};
	if (definition.type === "string") return typeof value === "string";
	if (definition.type === "boolean") return typeof value === "boolean";
	if (definition.type === "number") return typeof value === "number";
	if (definition.type !== "object" || !value || typeof value !== "object" || Array.isArray(value)) return false;
	for (const [key, nestedValue] of Object.entries(value)) {
		const nestedSchema = definition.properties?.[key];
		if (nestedSchema === undefined) {
			if (definition.additionalProperties === false) return false;
			if (definition.additionalProperties !== true && !acceptsJsonSchemaFixture(definition.additionalProperties, nestedValue)) return false;
		} else if (!acceptsJsonSchemaFixture(nestedSchema, nestedValue)) return false;
	}
	return true;
}

function configSchema(): unknown {
	return JSON_SCHEMA_OUTPUTS.find(output => output.path === "schemas/config.schema.json")?.schema;
}

describe("generated JSON Schemas", () => {
	it("matches checked-in schema artifacts", async () => {
		for (const output of JSON_SCHEMA_OUTPUTS) {
			const target = path.join(import.meta.dir, "..", output.path);
			const existing = await Bun.file(target).text();
			expect(existing).toBe(stableJson(output.schema));
		}
	});

	it("registers the blueprint per-lane review budget without loosening the object", () => {
		const setting = SETTINGS_SCHEMA["skc.blueprint.maxReviewPassesPerLane"];
		expect(setting.default).toBe(1);
		expect(setting.validate?.(0)).toBe(false);
		expect(setting.validate?.(11)).toBe(false);
		expect(setting.validate?.(1.5)).toBe(false);

		const schema = configSchema() as any;
		const blueprint = schema.properties.skc.properties.blueprint;
		expect(blueprint.properties.maxReviewPassesPerLane).toMatchObject({ type: "number", default: 1 });
		expect(blueprint.additionalProperties).toBe(false);
	});

	it("drops every retired workflow settings path from SETTINGS_SCHEMA and the config schema", () => {
		const retiredPaths = Object.values(RETIRED_WORKFLOW_IDS).flatMap(retired =>
			["maxIterations", "ambiguityThreshold", "maxReviewPassesPerLane"].map(leaf => `skc.${retired}.${leaf}`),
		);
		const settingsPaths = Object.keys(SETTINGS_SCHEMA);
		for (const retiredPath of retiredPaths) expect(settingsPaths).not.toContain(retiredPath);
		expect(settingsPaths.filter(key => key.startsWith("skc.")).sort()).toEqual([
			"skc.blueprint.maxIterations",
			"skc.blueprint.maxReviewPassesPerLane",
			"skc.sonar.ambiguityThreshold",
		]);

		const schema = configSchema() as { properties: { skc: { properties: Record<string, unknown> } } };
		const skcKeys = Object.keys(schema.properties.skc.properties);
		for (const retired of Object.values(RETIRED_WORKFLOW_IDS)) expect(skcKeys).not.toContain(retired);
		expect(acceptsJsonSchemaFixture(configSchema(), { skc: { blueprint: { maxIterations: 9 } } })).toBe(true);
		expect(
			acceptsJsonSchemaFixture(configSchema(), { skc: { [RETIRED_WORKFLOW_IDS.blueprint]: { maxIterations: 9 } } }),
		).toBe(false);
	});

	it("ignores a retired blueprint settings key in config.yml instead of resolving it", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-retired-settings-"));
		try {
			const retiredKey = RETIRED_WORKFLOW_IDS.blueprint;
			await Bun.write(
				path.join(agentDir, "config.yml"),
				`skc:\n  ${retiredKey}:\n    maxIterations: 9\n  blueprint:\n    maxReviewPassesPerLane: 2\n`,
			);
			const settings = await Settings.loadForScope({ cwd: agentDir, agentDir });
			// Observed unknown-key behavior: the retired block is neither migrated nor merged; the
			// canonical path keeps its default while sibling canonical keys still load.
			expect(settings.get("skc.blueprint.maxIterations")).toBe(SETTINGS_SCHEMA["skc.blueprint.maxIterations"].default);
			expect(settings.get("skc.blueprint.maxReviewPassesPerLane")).toBe(2);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("accepts documented Discord and Slack config while rejecting unknown chat properties", () => {
		const schema = configSchema();
		const completeConfig = {
			notifications: {
				enabled: true,
				discord: {
					botToken: "discord-bot-token",
					applicationId: "discord-application-id",
					guildId: "discord-guild-id",
					parentChannelId: "discord-parent-channel-id",
				},
				slack: {
					botToken: "slack-bot-token",
					appToken: "slack-app-token",
					workspaceId: "slack-workspace-id",
					channelId: "slack-channel-id",
				},
			},
		};

		expect(acceptsJsonSchemaFixture(schema, completeConfig)).toBe(true);
		expect(acceptsJsonSchemaFixture(schema, {
			...completeConfig,
			notifications: { ...completeConfig.notifications, discord: { ...completeConfig.notifications.discord, unknown: "value" } },
		})).toBe(false);
		expect(acceptsJsonSchemaFixture(schema, {
			...completeConfig,
			notifications: { ...completeConfig.notifications, slack: { ...completeConfig.notifications.slack, unknown: "value" } },
		})).toBe(false);
	});

	it("emits web search fallback item enum and provider webSearch enum", () => {
		const configSchema = JSON_SCHEMA_OUTPUTS.find(output => output.path === "schemas/config.schema.json")?.schema as any;
		const fallbackItems = configSchema.properties.web_search.properties.fallback.items;
		expect(fallbackItems.enum).toContain("exa");
		expect(fallbackItems.enum).not.toContain("openai-compatible");

		const modelsSchema = JSON_SCHEMA_OUTPUTS.find(output => output.path === "schemas/models.schema.json")?.schema as any;
		const providerSchema = modelsSchema.properties.providers.additionalProperties;
		expect(providerSchema.properties.webSearch.enum).toEqual(["on", "off", "auto"]);
	});

	it("emits model selector string-or-chain unions", () => {
		const modelsSchema = JSON_SCHEMA_OUTPUTS.find(output => output.path === "schemas/models.schema.json")?.schema as any;
		const bindingSelector = modelsSchema.properties.modelBindings.properties.modelRoles.additionalProperties;
		const presetSelector = modelsSchema.properties.profiles.additionalProperties.properties.model_mapping.additionalProperties;

		expect(bindingSelector.anyOf.map((branch: any) => branch.type)).toEqual(["string", "array"]);
		expect(bindingSelector.anyOf[1].minItems).toBe(1);
		for (const branch of presetSelector.anyOf) {
			const selector = branch.type === "array" ? branch.items : branch;
			expect(selector.pattern).toBe("^[^,/]+\\/[^,:]+(?::(?:minimal|low|medium|high|xhigh|max))?$");
		}
	});

	it("emits constrained selector records for settings model assignments", () => {
		const configSchema = JSON_SCHEMA_OUTPUTS.find(output => output.path === "schemas/config.schema.json")?.schema as any;
		const selectors = [
			configSchema.properties.modelRoles.additionalProperties,
			configSchema.properties.task.properties.agentModelOverrides.additionalProperties,
		];

		for (const selector of selectors) {
			expect(selector).toEqual({
				anyOf: [
					{ type: "string", minLength: 1, pattern: "\\S" },
					{ type: "array", minItems: 1, items: { type: "string", minLength: 1, pattern: "\\S" } },
				],
			});
		}
	});
});
