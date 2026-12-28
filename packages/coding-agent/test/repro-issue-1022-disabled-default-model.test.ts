import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel, RETIRED_CHAT_PROVIDER_MESSAGE } from "@sayknow-cli/ai";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@sayknow-cli/coding-agent/config/settings";
import { createAgentSession } from "@sayknow-cli/coding-agent/sdk";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";
import { SessionManager } from "@sayknow-cli/coding-agent/session/session-manager";
import { Snowflake } from "@sayknow-cli/utils";
import { YAML } from "bun";

/**
 * Issue #1022: when path-scoped `enabledModels`/`disabledProviders` are
 * configured, the default-model fallback ignores the path-scoped allow-list and
 * picks any provider with stored credentials. In the user's report a Haiku
 * model (anthropic) is selected even though the path enables only
 * `OpenAI code provider`.
 */
describe("issue #1022 — path-scoped enabledModels respected by default fallback", () => {
	let testDir: string;
	let agentDir: string;
	let cwd: string;

	beforeEach(() => {
		resetSettingsForTest();
		testDir = path.join(os.tmpdir(), `pi-issue-1022-${Snowflake.next()}`);
		agentDir = path.join(testDir, "agent");
		cwd = path.join(testDir, "private", "sub");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		resetSettingsForTest();
		if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
	});

	test("does not pick a disallowed provider when enabledModels excludes it", async () => {
		const privatePath = path.join(testDir, "private");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({
				enabledModels: [{ path: privatePath, models: ["openai-codex"] }],
				disabledProviders: [{ path: privatePath, providers: ["github-copilot"] }],
				modelRoles: { default: "github-copilot/gpt-5.5" },
			}),
		);

		const settings = await Settings.init({ cwd, agentDir });
		// Sanity-check the path-scoped values resolved correctly for this cwd.
		expect(settings.get("enabledModels")).toEqual(["openai-codex"]);
		expect(settings.get("disabledProviders")).toEqual(["github-copilot"]);

		const authStorage = await AuthStorage.create(path.join(testDir, "auth.db"));
		// Only anthropic has credentials. Per `enabledModels` the path allows
		// only OpenAI code provider, so no anthropic model should be selected.
		authStorage.setRuntimeApiKey("anthropic", "test-anthropic-key");

		const modelRegistry = new ModelRegistry(authStorage, path.join(testDir, "models.yml"));

		try {
			const { session, modelFallbackMessage } = await createAgentSession({
				cwd,
				agentDir,
				authStorage,
				modelRegistry,
				settings,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});

			try {
				// Bug: skc falls back to anthropic Haiku here, ignoring the
				// path-scoped enabledModels allow-list.
				expect(session.model?.provider).not.toBe("anthropic");
				expect(session.model?.provider).not.toBe("github-copilot");
				// No OpenAI code provider creds set → nothing in the allow-list is
				// usable. Expect no model and a fallback message.
				expect(session.model).toBeUndefined();
				expect(modelFallbackMessage).toBeDefined();
			} finally {
				await session.dispose();
			}
		} finally {
			authStorage.close();
		}
	});
});

describe("retired default model is never substituted", () => {
	const RETIRED = "google/gemini-2.5-pro";
	const USABLE = "anthropic/claude-sonnet-4-5";
	let testDir: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		resetSettingsForTest();
		testDir = path.join(os.tmpdir(), `pi-retired-default-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(testDir, "auth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-anthropic-key");
	});

	afterEach(() => {
		authStorage.close();
		resetSettingsForTest();
		fs.rmSync(testDir, { recursive: true, force: true });
	});

	async function start(
		defaultRole: string | string[],
		options: Parameters<typeof createAgentSession>[0] = {},
	): Promise<Awaited<ReturnType<typeof createAgentSession>>> {
		await Bun.write(path.join(testDir, "config.yml"), YAML.stringify({ modelRoles: { default: defaultRole } }));
		return createAgentSession({
			cwd: testDir,
			agentDir: testDir,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(testDir, "models.yml")),
			settings: await Settings.init({ cwd: testDir, agentDir: testDir }),
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			...options,
		});
	}

	test.each<[string, string | string[]]>([
		["a single default", RETIRED],
		["a chain that reaches it", ["missing-provider/model", RETIRED, USABLE]],
	])("leaves the session without a model for %s", async (_name, defaultRole) => {
		const { session, modelFallbackMessage } = await start(defaultRole);
		try {
			expect(session.model).toBeUndefined();
			expect(modelFallbackMessage).toBe(RETIRED_CHAT_PROVIDER_MESSAGE);
		} finally {
			await session.dispose();
		}
	});

	test("does not replace a retired model saved in a resumed session", async () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendModelChange(RETIRED, "default");
		const { session, modelFallbackMessage } = await start(USABLE, { sessionManager });
		try {
			expect(session.model).toBeUndefined();
			expect(modelFallbackMessage).toBe(RETIRED_CHAT_PROVIDER_MESSAGE);
		} finally {
			await session.dispose();
		}
	});

	test("keeps a usable default and lets an explicit model override a retired one", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		for (const [defaultRole, options] of [
			[USABLE, {}],
			[RETIRED, { model }],
		] as const) {
			resetSettingsForTest();
			const { session, modelFallbackMessage } = await start(defaultRole, options);
			try {
				expect(`${session.model?.provider}/${session.model?.id}`).toBe(USABLE);
				expect(modelFallbackMessage).toBeUndefined();
				expect(session.getDefaultFallbackChain().entries[0]).toBe(USABLE);
			} finally {
				await session.dispose();
			}
		}
	});
});
