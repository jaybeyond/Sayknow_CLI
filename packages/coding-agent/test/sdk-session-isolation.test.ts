import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@sayknow-cli/agent-core";
import { type AssistantMessage, getBundledModel } from "@sayknow-cli/ai";
import type { Rule } from "@sayknow-cli/coding-agent/capability/rule";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import type { ExtensionFactory } from "@sayknow-cli/coding-agent/extensibility/extensions";
import { LocalProtocolHandler, resolveLocalRoot, resolveLocalUrlToPath } from "@sayknow-cli/coding-agent/internal-urls";
import { MemoryProtocolHandler } from "@sayknow-cli/coding-agent/internal-urls/memory-protocol";
import { parseInternalUrl } from "@sayknow-cli/coding-agent/internal-urls/parse";
import { getMemoryRoot } from "@sayknow-cli/coding-agent/memories";
import { AgentRegistry } from "@sayknow-cli/coding-agent/registry/agent-registry";
import { createAgentSession } from "@sayknow-cli/coding-agent/sdk";
import { createSecretObfuscator } from "@sayknow-cli/coding-agent/secrets";
import type { AgentSession } from "@sayknow-cli/coding-agent/session/agent-session";
import { SessionManager } from "@sayknow-cli/coding-agent/session/session-manager";
import { getSessionsDir, Snowflake } from "@sayknow-cli/utils";
import { discoverAuthStorage } from "../src/sdk/session";
import { AgentStorage } from "../src/session/agent-storage";

function createStreamRuleRule(name: string): Rule {
	return {
		name,
		path: `/tmp/${name}.md`,
		content: "Avoid forbidden output",
		condition: ["forbidden"],
		scope: ["text"],
		_source: {
			provider: "test",
			providerName: "test",
			path: `/tmp/${name}.md`,
			level: "project",
		},
	};
}

const SECRET_ENV_PATTERNS = /(?:KEY|SECRET|TOKEN|PASSWORD|PASS|AUTH|CREDENTIAL|PRIVATE|OAUTH)(?:_|$)/i;
async function withClearedSecretEnv<T>(run: () => Promise<T>): Promise<T> {
	const removed: Array<[string, string]> = [];
	for (const [name, value] of Object.entries(process.env)) {
		if (!value || value.length < 8) continue;
		if (!SECRET_ENV_PATTERNS.test(name)) continue;
		removed.push([name, value]);
		delete process.env[name];
	}
	try {
		return await run();
	} finally {
		for (const [name, value] of removed) {
			process.env[name] = value;
		}
	}
}

function getAssistantText(message: AssistantMessage | undefined): string {
	if (!message) throw new Error("Expected assistant message");
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join(" ");
}

describe("createAgentSession session storage isolation", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		LocalProtocolHandler.resetOverrideForTests();
		AgentRegistry.resetGlobalForTests();
		if (process.platform === "win32") {
			Bun.gc(true);
			await Bun.sleep(50);
		}
		for (const tempDir of tempDirs.splice(0)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("discovers an account-only Codex default before warning on first launch", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "skc-first-codex-"));
		tempDirs.push(cwd);
		const registry = new ModelRegistry(await discoverAuthStorage(cwd));
		const id = "account-only-codex-fixture";
		const refresh = spyOn(registry, "refreshProvider").mockImplementation(async provider => {
			registry.registerProvider(provider, {
				baseUrl: "https://example.invalid/v1",
				apiKey: "fixture",
				api: "openai-responses",
				models: [
					{
						id,
						name: id,
						reasoning: true,
						input: ["text"],
						contextWindow: 16000,
						maxTokens: 4000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				],
			});
		});
		try {
			const { session, modelFallbackMessage } = await createAgentSession({
				cwd,
				agentDir: cwd,
				modelRegistry: registry,
				sessionManager: SessionManager.inMemory(cwd),
				settings: Settings.isolated({ modelRoles: { default: `openai-codex/${id}:high` } }),
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
			});
			try {
				expect(refresh).toHaveBeenCalledWith("openai-codex", "online-if-uncached");
				expect(session.model?.id).toBe(id);
				expect(session.thinkingLevel).toBe(ThinkingLevel.High);
				expect(modelFallbackMessage).toBeUndefined();
			} finally {
				await session.dispose();
			}
		} finally {
			refresh.mockRestore();
		}
	});

	for (const restore of [false, true]) {
		it(`leaves an unavailable Codex primary for manual selection (${restore ? "restored" : "configured"})`, async () => {
			const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "skc-manual-model-"));
			tempDirs.push(cwd);
			const configured = "openai-codex/gpt-6.2-sol:medium";
			const alternate = "openai/gpt-4o-mini";
			const settings = Settings.isolated({ enabledModels: [alternate] });
			settings.setModelRole("default", [configured, alternate]);
			const manager = SessionManager.inMemory(cwd);
			const options = {
				cwd,
				agentDir: path.join(cwd, "agent"),
				settings,
				sessionManager: manager,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
			};
			if (restore) {
				manager.appendConfiguredModelChain({
					role: "default",
					entries: ["openai-codex/unavailable:medium", alternate],
					origin: "modelRoles",
					explicitHead: true,
				});
			}
			const { session, modelFallbackMessage } = await createAgentSession(options);
			try {
				expect(session.model).toBeUndefined();
				expect(modelFallbackMessage).toContain(restore ? "openai-codex/unavailable:medium" : configured);
				expect(modelFallbackMessage).toContain("/model or --model");
			} finally {
				await session.dispose();
			}
		});
	}

	for (const allowed of [true, false]) {
		it(`restores a late-registered saved Codex primary only when allowed (${allowed})`, async () => {
			const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "skc-resume-primary-"));
			tempDirs.push(cwd);
			const manager = SessionManager.inMemory(cwd);
			const id = "resume-codex-fixture";
			const selector = `openai-codex/${id}:high`;
			manager.appendMessage({ role: "user", content: "Previous turn", timestamp: Date.now() });
			manager.appendConfiguredModelChain({
				role: "default",
				entries: [selector, "openai/gpt-4o-mini"],
				origin: "modelRoles",
				explicitHead: true,
			});
			const { session, modelFallbackMessage } = await createAgentSession({
				cwd,
				agentDir: path.join(cwd, "agent"),
				sessionManager: manager,
				settings: Settings.isolated({ enabledModels: [allowed ? `openai-codex/${id}` : "openai/gpt-4o-mini"] }),
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				extensions: [
					api => {
						api.registerProvider("openai-codex", {
							baseUrl: "https://example.invalid/v1",
							apiKey: "fixture-key",
							api: "openai-responses",
							models: [
								{
									id,
									name: "Resume fixture",
									reasoning: true,
									input: ["text"],
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
									contextWindow: 16000,
									maxTokens: 4000,
								},
							],
						});
					},
				],
			});
			try {
				if (allowed) {
					expect(session.model?.provider).toBe("openai-codex");
					expect(session.model?.id).toBe(id);
					expect(session.thinkingLevel).toBe(ThinkingLevel.High);
					expect(modelFallbackMessage).toBeUndefined();
				} else {
					expect(session.model).toBeUndefined();
					expect(modelFallbackMessage).toContain(`${selector}; automatic model fallback was not attempted`);
				}
			} finally {
				await session.dispose();
			}
		});
	}

	it("injects only the host-selected memory namespace with ambient memory off", async () => {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skc-sdk-memory-scope-")));
		tempDirs.push(cwd);
		const agentDir = path.join(cwd, "agent");
		const keys = ["a".repeat(64), "b".repeat(64)];
		for (const [index, key] of [...keys, undefined].entries()) {
			const root = getMemoryRoot(agentDir, cwd, key);
			fs.mkdirSync(root, { recursive: true });
			fs.writeFileSync(path.join(root, "memory_summary.md"), `scope-fixture-${index}`);
			if (key) fs.writeFileSync(path.join(root, "scoped-sdk-test-only.md"), `scope-fixture-${index}`);
		}
		for (const [index, memoryNamespaceKey] of [...keys, undefined].entries()) {
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				memoryNamespaceKey,
				settings: Settings.isolated({ "memory.backend": "off" }),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const prompt = session.systemPrompt.join("\n");
				for (const other of [0, 1, 2]) {
					expect(prompt.includes(`scope-fixture-${other}`)).toBe(index < 2 && index === other);
				}
				await expect(
					new MemoryProtocolHandler().resolve(parseInternalUrl("memory://root/scoped-sdk-test-only.md")),
				).rejects.toThrow(/Memory (file not found|artifacts are not available)/);
			} finally {
				await session.dispose();
			}
		}
	});

	it("uses the provided agentDir for the default persistent session root", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-session-isolation-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, `project-${Snowflake.next()}`);
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const sessionFile = session.sessionFile;
			if (!sessionFile) {
				throw new Error("Expected session file path");
			}

			expect(sessionFile.startsWith(path.join(fs.realpathSync.native(agentDir), "sessions"))).toBe(true);
			expect(sessionFile.startsWith(getSessionsDir())).toBe(false);
		} finally {
			await session.dispose();
		}
	});
	it("records cleanup_pending when managed legacy-local retirement is durably retained", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `skc-sdk-local-resume-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const destination = SessionManager.managedDestination(cwd, agentDir);
		const initialManager = SessionManager.create(cwd, destination);
		initialManager.appendMessage({ role: "user", content: "legacy local migration", timestamp: Date.now() });
		await initialManager.ensureOnDisk();
		const sessionFile = initialManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted managed session path");
		await initialManager.close();

		const resumedManager = await SessionManager.open(sessionFile, destination);
		const artifactsDir = resumedManager.getArtifactsDir();
		if (!artifactsDir) throw new Error("Expected resumed managed artifacts path");
		const legacyLocalRoot = path.join(artifactsDir, "local");
		fs.mkdirSync(legacyLocalRoot, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(legacyLocalRoot, "resume.md"), "preserved", { mode: 0o600 });
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: resumedManager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const localOptions = {
				getArtifactsDir: () => resumedManager.getArtifactsDir(),
				isManagedDestination: () => resumedManager.isManagedDestination(),
				getManagedLegacyLocalMigrationSource: () => resumedManager.getManagedLegacyLocalMigrationSource(),
				getSessionId: () => resumedManager.getSessionId(),
			};
			const resumedPath = resolveLocalUrlToPath("local://resume.md", localOptions);
			expect(resumedPath).toBe(path.join(resolveLocalRoot(localOptions), "resume.md"));
			expect(fs.readFileSync(resumedPath, "utf8")).toBe("preserved");
			expect(
				fs.readFileSync(path.join(resolveLocalRoot(localOptions), ".skc-local-legacy-migrated-v1"), "utf8"),
			).toBe("cleanup_pending\n");
		} finally {
			await session.dispose();
		}
	}, 20_000);

	it("migrates a switched managed session's legacy local:// root before resolution (#2925)", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `skc-sdk-local-switch-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const destination = SessionManager.managedDestination(cwd, agentDir);

		// Session A — start here so createAgentSession initializes A's local root only.
		const sessionA = SessionManager.create(cwd, destination);
		sessionA.appendMessage({ role: "user", content: "session A", timestamp: Date.now() });
		await sessionA.ensureOnDisk();
		const sessionAFile = sessionA.getSessionFile();
		if (!sessionAFile) throw new Error("Expected session A path");
		await sessionA.close();

		// Session B — carry a legacy artifacts/local tree that needs verified migration.
		const sessionB = SessionManager.create(cwd, destination);
		sessionB.appendMessage({ role: "user", content: "session B", timestamp: Date.now() });
		await sessionB.ensureOnDisk();
		const sessionBFile = sessionB.getSessionFile();
		if (!sessionBFile) throw new Error("Expected session B path");
		const sessionBArtifacts = sessionB.getArtifactsDir();
		if (!sessionBArtifacts) throw new Error("Expected session B artifacts path");
		const legacyLocalRoot = path.join(sessionBArtifacts, "local");
		fs.mkdirSync(legacyLocalRoot, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(legacyLocalRoot, "switched.md"), "switched-bytes", { mode: 0o600 });
		await sessionB.close();

		const managerA = await SessionManager.open(sessionAFile, destination);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: managerA,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			expect(await session.switchSession(sessionBFile)).toBe(true);

			const localOptions = {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				isManagedDestination: () => session.sessionManager.isManagedDestination(),
				getManagedLegacyLocalMigrationSource: () => session.sessionManager.getManagedLegacyLocalMigrationSource(),
				getSessionId: () => session.sessionManager.getSessionId(),
			};
			const resolved = resolveLocalUrlToPath("local://switched.md", localOptions);
			expect(resolved).toBe(path.join(resolveLocalRoot(localOptions), "switched.md"));
			expect(fs.readFileSync(resolved, "utf8")).toBe("switched-bytes");
			// Legacy source retired after verified migration (marker may be verified or cleanup_pending).
			expect(fs.existsSync(path.join(legacyLocalRoot, "switched.md"))).toBe(false);
			const marker = fs.readFileSync(
				path.join(resolveLocalRoot(localOptions), ".skc-local-legacy-migrated-v1"),
				"utf8",
			);
			expect(marker === "verified\n" || marker === "cleanup_pending\n").toBe(true);
		} finally {
			await session.dispose();
		}
	}, 30_000);
	it("initializes the successor local:// root after newSession before resolution (#2925 follow-up)", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `skc-sdk-local-new-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const destination = SessionManager.managedDestination(cwd, agentDir);
		const manager = SessionManager.create(cwd, destination);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: manager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			expect(await session.newSession()).toBe(true);

			// The successor is a managed session with a session file, so the
			// synchronous resolver fails closed until verified legacy migration
			// ran for the *new* session identity — /new must await it like
			// cold start (#2797) and /resume (#2925).
			const localOptions = {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				isManagedDestination: () => session.sessionManager.isManagedDestination(),
				getManagedLegacyLocalMigrationSource: () => session.sessionManager.getManagedLegacyLocalMigrationSource(),
				getSessionId: () => session.sessionManager.getSessionId(),
			};
			const resolved = resolveLocalUrlToPath("local://fresh.md", localOptions);
			expect(resolved).toBe(path.join(resolveLocalRoot(localOptions), "fresh.md"));
			const marker = fs.readFileSync(
				path.join(resolveLocalRoot(localOptions), ".skc-local-legacy-migrated-v1"),
				"utf8",
			);
			expect(marker === "verified\n" || marker === "absent\n" || marker === "cleanup_pending\n").toBe(true);

			// Identity is only public after readiness: public getters resolve immediately
			// against the gated successor (A11). Repeated /new + fork are covered in
			// session-manager prepare/commit unit tests without extension session_switch
			// startup (which can retain identity-rotation work across rotations).
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("gates the successor local:// root before publishing the new session identity", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `skc-sdk-local-order-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const destination = SessionManager.managedDestination(cwd, agentDir);
		const manager = SessionManager.create(cwd, destination);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: manager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const predecessorSessionId = manager.getSessionId();
			// Intercept agent-identity publication and assert the successor's marker
			// already exists at each publication, so the agent, workflow-gate emitter,
			// and hooks never observe an ungated root.
			//
			// Scope: agent-identity publication after readiness. With #3138, the
			// manager keeps public getters on the predecessor until commit after
			// initializeLocalRoot(prepared), so agent publish cannot observe an
			// ungated root.
			const observations: Array<{ sessionId: string; markerExists: boolean }> = [];
			const agentState = session.agent as unknown as { sessionId: string | undefined };
			let publishedSessionId = agentState.sessionId;
			Object.defineProperty(session.agent, "sessionId", {
				configurable: true,
				get: () => publishedSessionId,
				set: (value: string | undefined) => {
					publishedSessionId = value;
					if (value && value !== predecessorSessionId) {
						observations.push({
							sessionId: value,
							markerExists: fs.existsSync(
								path.join(
									resolveLocalRoot({
										getArtifactsDir: () => manager.getArtifactsDir(),
										isManagedDestination: () => manager.isManagedDestination(),
										getSessionId: () => value,
									}),
									".skc-local-legacy-migrated-v1",
								),
							),
						});
					}
				},
			});

			expect(await session.newSession()).toBe(true);
			const successorSessionId = manager.getSessionId();
			expect(successorSessionId).not.toBe(predecessorSessionId);
			expect(observations.length).toBeGreaterThan(0);
			expect(observations.filter(o => !o.markerExists)).toEqual([]);
			expect(observations.at(0)?.sessionId).toBe(successorSessionId);
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("initializes a default local root without shadowing an explicit owner", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `skc-sdk-local-owner-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		const owned = {
			getArtifactsDir: () => path.join(tempDir, "owned-artifacts"),
			getSessionId: () => "owned-local-session",
		};
		const disposeOwned = LocalProtocolHandler.installOverride(owned);

		let session: AgentSession | undefined;
		try {
			session = (
				await createAgentSession({
					cwd,
					agentDir,
					settings: Settings.isolated(),
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
				})
			).session;
			expect(LocalProtocolHandler.resolveOptions()).toBe(owned);
			await session.dispose();
			session = undefined;
			expect(LocalProtocolHandler.resolveOptions()).toBe(owned);
		} finally {
			await session?.dispose();
			disposeOwned();
		}
	});
	it("keeps settings storage usable while default sessions dispose independently", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-shared-storage-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(cwd, { recursive: true });

		const settingsStorage = await AgentStorage.open(path.join(agentDir, "agent.db"));
		const options = {
			cwd,
			agentDir,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		};
		const first = await createAgentSession(options);
		const second = await createAgentSession(options);
		try {
			await first.session.dispose();
			await first.session.dispose();

			settingsStorage.recordModelUsage("test/shared");
			expect(settingsStorage.getModelUsageOrder()).toContain("test/shared");
			await second.session.modelRegistry.authStorage.reload();

			const laterStorage = await discoverAuthStorage(agentDir);
			try {
				await laterStorage.reload();
			} finally {
				laterStorage.close();
			}
		} finally {
			await first.session.dispose();
			await second.session.dispose();
			settingsStorage.close();
		}
	}, 20_000);

	it("releases each session's owned local:// override on dispose", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-protocol-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		const firstArtifactsDir = path.join(tempDir, "first-artifacts");
		const secondArtifactsDir = path.join(tempDir, "second-artifacts");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionOptions = {
			cwd,
			agentDir,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		};
		let firstSession: AgentSession | undefined;
		let secondSession: AgentSession | undefined;
		try {
			firstSession = (
				await createAgentSession({
					...sessionOptions,
					localProtocolOptions: {
						getArtifactsDir: () => firstArtifactsDir,
						getSessionId: () => "first-local-session",
					},
				})
			).session;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(firstArtifactsDir, "local", "note.md"),
			);

			secondSession = (
				await createAgentSession({
					...sessionOptions,
					localProtocolOptions: {
						getArtifactsDir: () => secondArtifactsDir,
						getSessionId: () => "second-local-session",
					},
				})
			).session;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(secondArtifactsDir, "local", "note.md"),
			);

			// Dispose the first (bottom-of-stack) override while the second remains installed;
			// only the first session's override may be removed and the second must still resolve.
			await firstSession.dispose();
			firstSession = undefined;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(secondArtifactsDir, "local", "note.md"),
			);

			// Disposing the remaining second override restores the default/fallback resolution.
			await secondSession.dispose();
			secondSession = undefined;
			expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();

			// Managed-destination sessions retain their owner-only external skc-local root.
			expect(
				resolveLocalRoot({
					getArtifactsDir: () => firstArtifactsDir,
					isManagedDestination: () => true,
					getSessionId: () => "managed-owner-session",
				}),
			).toBe(path.join(os.tmpdir(), "skc-local", "managed-owner-session"));
		} finally {
			await secondSession?.dispose();
			await firstSession?.dispose();
		}
	});

	it("restores the previous session's local:// override when the top override is disposed (LIFO)", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-protocol-lifo-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		const firstArtifactsDir = path.join(tempDir, "first-artifacts");
		const secondArtifactsDir = path.join(tempDir, "second-artifacts");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionOptions = {
			cwd,
			agentDir,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		};
		let firstSession: AgentSession | undefined;
		let secondSession: AgentSession | undefined;
		try {
			firstSession = (
				await createAgentSession({
					...sessionOptions,
					localProtocolOptions: {
						getArtifactsDir: () => firstArtifactsDir,
						getSessionId: () => "first-local-session",
					},
				})
			).session;
			secondSession = (
				await createAgentSession({
					...sessionOptions,
					localProtocolOptions: {
						getArtifactsDir: () => secondArtifactsDir,
						getSessionId: () => "second-local-session",
					},
				})
			).session;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(secondArtifactsDir, "local", "note.md"),
			);

			// Dispose the top-of-stack (second) override; the previous (first) override must be restored.
			await secondSession.dispose();
			secondSession = undefined;
			expect(resolveLocalUrlToPath("local://note.md", LocalProtocolHandler.resolveOptions()!)).toBe(
				path.join(firstArtifactsDir, "local", "note.md"),
			);

			// Disposing the last remaining override restores the default/fallback resolution.
			await firstSession.dispose();
			firstSession = undefined;
			expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();
		} finally {
			await secondSession?.dispose();
			await firstSession?.dispose();
		}
	});

	it("releases an owned local:// override when startup fails", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-protocol-failure-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		const artifactsDir = path.join(tempDir, "artifacts");
		fs.mkdirSync(cwd, { recursive: true });
		const throwingExtension: ExtensionFactory = () => {
			throw new Error("simulated local protocol startup failure");
		};

		await expect(
			createAgentSession({
				cwd,
				agentDir,
				settings: Settings.isolated(),
				disableExtensionDiscovery: true,
				extensions: [throwingExtension],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				localProtocolOptions: {
					getArtifactsDir: () => artifactsDir,
					getSessionId: () => "failed-local-session",
				},
			}),
		).rejects.toThrow("simulated local protocol startup failure");

		expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();
	});
	it("wires the discovered Stream Rules manager into the created session", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-streamRules-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, `project-${Snowflake.next()}`);
		const agentDir = path.join(tempDir, "agent");
		const rule = createStreamRuleRule("sdk-streamRules-rule");
		fs.mkdirSync(cwd, { recursive: true });

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			settings: Settings.isolated(),
			rules: [rule],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			expect(session.streamRulesManager).toBeDefined();
			expect(
				session.streamRulesManager?.checkDelta("forbidden", { source: "text" }).map(match => match.name),
			).toEqual([rule.name]);
		} finally {
			await session.dispose();
		}
	});
	it("shows redaction guidance only when secrets are actually loaded", async () => {
		await withClearedSecretEnv(async () => {
			const redactionGuidance = "redacted as versioned `#SKC1_…#` tokens";
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-secrets-${Snowflake.next()}-`));
			tempDirs.push(tempDir);
			const cwd = path.join(tempDir, "project");
			const agentDir = path.join(tempDir, "agent");
			fs.mkdirSync(cwd, { recursive: true });

			const commonOptions = {
				cwd,
				agentDir,
				settings: Settings.isolated({ "secrets.enabled": true }),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			};

			const withoutSecrets = await createAgentSession(commonOptions);
			try {
				expect(withoutSecrets.session.systemPrompt.join("\n")).not.toContain(redactionGuidance);
			} finally {
				await withoutSecrets.session.dispose();
			}

			fs.mkdirSync(path.join(cwd, ".skc"), { recursive: true });
			fs.writeFileSync(path.join(cwd, ".skc", "secrets.yml"), "- type: plain\n  content: sdk-secret-token-123456\n");

			const withSecrets = await createAgentSession(commonOptions);
			try {
				expect(withSecrets.session.systemPrompt.join("\n")).toContain(redactionGuidance);
			} finally {
				await withSecrets.session.dispose();
			}
		});
	});

	it("keeps restored assistant messages deobfuscated across reloads", async () => {
		await withClearedSecretEnv(async () => {
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-session-secrets-${Snowflake.next()}-`));
			tempDirs.push(tempDir);
			const cwd = path.join(tempDir, "project");
			const agentDir = path.join(tempDir, "agent");
			fs.mkdirSync(path.join(cwd, ".skc"), { recursive: true });
			fs.writeFileSync(path.join(cwd, ".skc", "secrets.yml"), "- type: plain\n  content: sdk-secret-token-123456\n");

			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected anthropic model");

			const obfuscator = createSecretObfuscator([{ type: "plain", content: "sdk-secret-token-123456" }]);
			const initialManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
			initialManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: obfuscator.obfuscate("token sdk-secret-token-123456") }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await initialManager.flush();
			const sessionFile = initialManager.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await initialManager.close();
			const transcript = fs.readFileSync(sessionFile, "utf8");
			expect(transcript).not.toContain("sdk-secret-token-123456");

			const resumedManager = await SessionManager.open(sessionFile, path.dirname(sessionFile));
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				sessionManager: resumedManager,
				model,
				settings: Settings.isolated({ "secrets.enabled": true }),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				expect(getAssistantText(session.messages.at(-1) as AssistantMessage | undefined)).toContain(
					"sdk-secret-token-123456",
				);
				await session.reload();
				expect(getAssistantText(session.messages.at(-1) as AssistantMessage | undefined)).toContain(
					"sdk-secret-token-123456",
				);
			} finally {
				await session.dispose();
			}
		});
	});
});
