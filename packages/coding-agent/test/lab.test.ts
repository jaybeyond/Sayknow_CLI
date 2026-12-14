import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@sayknow-cli/ai/models";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { createEmptyNotebook, readNotebookDocument } from "@sayknow-cli/coding-agent/edit/notebook";
import type { CustomTool } from "@sayknow-cli/coding-agent/extensibility/custom-tools/types";
import {
	ensureLabSessionDir,
	generateLabSessionId,
	isValidLabSessionId,
	resolveLabArtifactPaths,
} from "@sayknow-cli/coding-agent/lab/artifacts";
import { loadLabDataContext } from "@sayknow-cli/coding-agent/lab/data-context";
import { buildLabMissionObjective, createLabPreset, ensureLabSkcSessionId } from "@sayknow-cli/coding-agent/lab/index";
import { LabNotebookWriter } from "@sayknow-cli/coding-agent/lab/notebook";
import {
	assertLabToolAllowlist,
	buildLabSystemPrompt,
	isLabToolAllowed,
	LAB_READ_ONLY_BASH_PREFIXES,
	LAB_RESEARCH_PROMPT,
	LAB_TOOL_ALLOWLIST,
} from "@sayknow-cli/coding-agent/lab/preset";
import { synthesizeLabReport } from "@sayknow-cli/coding-agent/lab/report";
import type { LabCellResult } from "@sayknow-cli/coding-agent/lab/types";
import { type CreateAgentSessionOptions, createAgentSession } from "@sayknow-cli/coding-agent/sdk";
import { SessionManager } from "@sayknow-cli/coding-agent/session/session-manager";
import { labArtifactRoot } from "@sayknow-cli/coding-agent/skc-runtime/session-layout";
import {
	checkBashAllowedPrefixes,
	normalizeReadOnlyBashCommand,
} from "@sayknow-cli/coding-agent/tools/bash-allowed-prefixes";
import * as z from "zod/v4";
import { createAssistantMessage } from "./helpers/agent-session-setup";

let tmp: string;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rlm-test-"));
});

afterEach(async () => {
	await fs.rm(tmp, { recursive: true, force: true });
});

const okCell = (output: string): LabCellResult => ({
	output,
	exitCode: 0,
	cancelled: false,
	truncated: false,
	displayOutputs: [],
});

describe("rlm artifacts", () => {
	test("validates session ids", () => {
		expect(isValidLabSessionId("2026-06-16-abc")).toBe(true);
		expect(isValidLabSessionId("../escape")).toBe(false);
		expect(isValidLabSessionId("has space")).toBe(false);
		expect(isValidLabSessionId("")).toBe(false);
	});

	test("generated ids are valid and unique", () => {
		const a = generateLabSessionId();
		const b = generateLabSessionId();
		expect(isValidLabSessionId(a)).toBe(true);
		expect(a).not.toBe(b);
	});

	test("resolves artifact paths under the session-scoped rlm dir and creates the dir", async () => {
		const prior = process.env.SKC_SESSION_ID;
		process.env.SKC_SESSION_ID = "test-session";
		try {
			const paths = resolveLabArtifactPaths(tmp, "sess1");
			expect(paths.dir).toBe(labArtifactRoot(tmp, "test-session", "sess1"));
			expect(paths.notebookPath.endsWith(path.join("sess1", "notebook.ipynb"))).toBe(true);
			expect(paths.reportPath.endsWith("report.md")).toBe(true);
			await ensureLabSessionDir(paths);
			expect((await fs.stat(paths.dir)).isDirectory()).toBe(true);
		} finally {
			if (prior !== undefined) process.env.SKC_SESSION_ID = prior;
			else delete process.env.SKC_SESSION_ID;
		}
	});
	test("rejects invalid session ids when resolving paths", () => {
		expect(() => resolveLabArtifactPaths(tmp, "../escape")).toThrow();
	});
});

describe("rlm skc session resolution (regression: standalone `skc lab`)", () => {
	let priorSessionId: string | undefined;

	beforeEach(() => {
		priorSessionId = process.env.SKC_SESSION_ID;
	});

	afterEach(() => {
		if (priorSessionId !== undefined) process.env.SKC_SESSION_ID = priorSessionId;
		else delete process.env.SKC_SESSION_ID;
	});

	// Regression for `skc lab "..."` crashing with
	// `SessionResolutionError: a session id is required to write state` when no
	// SKC session is established (no parent agent / SKC_SESSION_ID unset).
	test("resolveLabArtifactPaths throws missing_for_write when no session is set", () => {
		delete process.env.SKC_SESSION_ID;
		expect(() => resolveLabArtifactPaths(tmp, "sess1")).toThrow(/session id is required to write state/);
	});

	test("ensureLabSkcSessionId generates and pins a session id when none is set", () => {
		delete process.env.SKC_SESSION_ID;
		const resolved = ensureLabSkcSessionId();
		expect(resolved.startsWith("lab-")).toBe(true);
		expect(isValidLabSessionId(resolved)).toBe(true);
		expect(String(process.env.SKC_SESSION_ID)).toBe(resolved);
		// After establishing the session, artifact-path resolution no longer throws.
		const paths = resolveLabArtifactPaths(tmp, "sess1");
		expect(paths.dir).toBe(labArtifactRoot(tmp, resolved, "sess1"));
	});

	test("ensureLabSkcSessionId treats a blank session id as unset", () => {
		process.env.SKC_SESSION_ID = "   ";
		const resolved = ensureLabSkcSessionId();
		expect(resolved.startsWith("lab-")).toBe(true);
		expect(process.env.SKC_SESSION_ID).toBe(resolved);
	});

	test("ensureLabSkcSessionId preserves an existing session id", () => {
		process.env.SKC_SESSION_ID = "parent-session";
		const resolved = ensureLabSkcSessionId();
		expect(resolved).toBe("parent-session");
		expect(process.env.SKC_SESSION_ID).toBe("parent-session");
		expect(resolveLabArtifactPaths(tmp, "sess1").dir).toBe(labArtifactRoot(tmp, "parent-session", "sess1"));
	});
});

describe("rlm notebook writer", () => {
	test("appends code cells live with valid, re-readable .ipynb", async () => {
		const nbPath = path.join(tmp, "notebook.ipynb");
		const writer = new LabNotebookWriter(nbPath);
		await writer.appendMarkdown("# Investigation");
		await writer.appendCode("x = 1\nprint(x)", okCell("1\n"));
		await writer.flush();

		const doc = await readNotebookDocument(nbPath, nbPath);
		expect(doc.cells.length).toBe(2);
		expect(doc.cells[0].cell_type).toBe("markdown");
		expect(doc.cells[1].cell_type).toBe("code");
		expect(doc.cells[1].execution_count).toBe(1);
		const outputs = doc.cells[1].outputs as Array<Record<string, unknown>>;
		expect(outputs[0].output_type).toBe("stream");
		expect(outputs[0].name).toBe("stdout");
	});

	test("error cells route to stderr stream and do not corrupt the notebook", async () => {
		const nbPath = path.join(tmp, "notebook.ipynb");
		const writer = new LabNotebookWriter(nbPath);
		await writer.appendCode("boom()", {
			output: "NameError\n",
			exitCode: 1,
			cancelled: false,
			truncated: false,
			displayOutputs: [],
		});
		await writer.flush();
		const doc = await readNotebookDocument(nbPath, nbPath);
		const outputs = doc.cells[0].outputs as Array<Record<string, unknown>>;
		expect(outputs[0].name).toBe("stderr");
	});

	test("concurrent appends serialize without corrupting the file", async () => {
		const nbPath = path.join(tmp, "notebook.ipynb");
		const writer = new LabNotebookWriter(nbPath);
		await Promise.all([
			writer.appendCode("a=1", okCell("a\n")),
			writer.appendCode("b=2", okCell("b\n")),
			writer.appendCode("c=3", okCell("c\n")),
		]);
		await writer.flush();
		const doc = await readNotebookDocument(nbPath, nbPath);
		expect(doc.cells.length).toBe(3);
		const counts = doc.cells.map(cell => cell.execution_count);
		expect(new Set(counts).size).toBe(3);
	});
});

describe("rlm report synthesis", () => {
	test("produces deterministic markdown with cells, outputs, and summary", () => {
		const notebook = createEmptyNotebook();
		notebook.cells.push({ cell_type: "markdown", source: "intro" });
		notebook.cells.push({
			cell_type: "code",
			source: "print('hi')",
			execution_count: 1,
			outputs: [{ output_type: "stream", name: "stdout", text: ["hi\n"] }],
		});
		const report = synthesizeLabReport({
			title: "My Research",
			summary: "Found something.",
			notebook,
			dataPath: "/tmp/DATA.md",
			generatedAt: "2026-01-01T00:00:00Z",
		});
		expect(report).toContain("# My Research");
		expect(report).toContain("Cells executed: 1");
		expect(report).toContain("Data context: /tmp/DATA.md");
		expect(report).toContain("## Summary");
		expect(report).toContain("Found something.");
		expect(report).toContain("### Cell 1");
		expect(report).toContain("print('hi')");
		expect(report).toContain("hi");
		// Deterministic: same input → same output.
		expect(
			synthesizeLabReport({
				title: "My Research",
				summary: "Found something.",
				notebook,
				dataPath: "/tmp/DATA.md",
				generatedAt: "2026-01-01T00:00:00Z",
			}),
		).toBe(report);
	});
});

describe("rlm data context", () => {
	test("auto-loads project-root DATA.md when present", async () => {
		await Bun.write(path.join(tmp, "DATA.md"), "rows: 100");
		const ctx = await loadLabDataContext(tmp, undefined);
		expect(ctx?.content).toBe("rows: 100");
		expect(ctx?.path).toBe(path.join(tmp, "DATA.md"));
	});

	test("returns null when no DATA.md and no flag", async () => {
		expect(await loadLabDataContext(tmp, undefined)).toBeNull();
	});

	test("--data overrides and is required to exist", async () => {
		await Bun.write(path.join(tmp, "custom.md"), "custom data");
		const ctx = await loadLabDataContext(tmp, "custom.md");
		expect(ctx?.content).toBe("custom data");
		await expect(loadLabDataContext(tmp, "missing.md")).rejects.toThrow(/not found/);
	});
});

describe("rlm preset tool boundary", () => {
	test("allowlist membership is exact, case-insensitive, and excludes mutation tools", () => {
		expect(LAB_TOOL_ALLOWLIST).toEqual([
			"python",
			"read",
			"web_search",
			"search_tool_bm25",
			"bash",
			"mission",
			"complete_research",
		]);
		expect(isLabToolAllowed("python")).toBe(true);
		expect(isLabToolAllowed("READ")).toBe(true);
		expect(isLabToolAllowed("web_search")).toBe(true);
		expect(isLabToolAllowed("search_tool_bm25")).toBe(true);
		expect(isLabToolAllowed("bash")).toBe(true);
		expect(isLabToolAllowed("mission")).toBe(true);
		expect(isLabToolAllowed("complete_research")).toBe(true);
		expect(isLabToolAllowed("edit")).toBe(false);
		expect(isLabToolAllowed("write")).toBe(false);
	});

	test("assertLabToolAllowlist passes for the Lab surface", () => {
		expect(() =>
			assertLabToolAllowlist([
				"python",
				"read",
				"web_search",
				"search_tool_bm25",
				"bash",
				"mission",
				"complete_research",
			]),
		).not.toThrow();
	});

	test("assertLabToolAllowlist throws naming leaked mutation tools", () => {
		expect(() => assertLabToolAllowlist(["python", "bash", "edit"])).toThrow(/edit/);
		expect(() => assertLabToolAllowlist(["write"])).toThrow(/write/);
	});

	test("Lab preset wires read-only bash and required mission mode into session options", async () => {
		const pythonTool = {
			name: "python",
			label: "Python",
			description: "Execute Python",
			parameters: z.object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		} satisfies CustomTool;
		const dataContext = { path: "/tmp/DATA.md", content: "schema: x" };
		const preset = createLabPreset({ dataContext, pythonTool, objective: "Analyze the schema" });
		const options: CreateAgentSessionOptions = {
			customTools: [{ ...pythonTool, name: "bash" }],
			extensions: [(() => undefined) as never],
		};
		const settings = Settings.isolated({ "mission.enabled": false, "recipe.enabled": true });

		preset.applyOptions(options, settings);

		expect(options.toolNames).toEqual(["read", "web_search", "search_tool_bm25", "bash", "mission"]);
		expect(options.customTools).toEqual([pythonTool]);
		expect(options.skills).toEqual([]);
		expect(options.extensions).toEqual([]);
		expect(options.additionalExtensionPaths).toEqual([]);
		expect(options.preloadedExtensions).toBeUndefined();
		expect(options.rules).toEqual([]);
		expect(options.disableExtensionDiscovery).toBe(true);
		expect(options.bashAllowedPrefixes).toEqual([...LAB_READ_ONLY_BASH_PREFIXES]);
		expect(options.bashRestrictionProfile).toBe("read-only");
		expect(options.missionToolAllowedOps).toEqual(["get", "complete"]);
		expect(options.discoverableToolAllowedNames).toEqual([]);
		expect(settings.get("mission.enabled")).toBe(true);
		expect(settings.get("mission.continuationModes")).toEqual(["interactive"]);
		expect(settings.get("tools.discoveryMode")).toBe("all");
		expect(settings.get("recipe.enabled")).toBe(false);
		if (typeof options.systemPrompt !== "function")
			throw new Error("Lab preset must install a system prompt builder");
		expect(options.systemPrompt(["base"]).join("\n")).toContain("schema: x");

		let activeToolNames = ["python", "read", "web_search", "search_tool_bm25", "bash"];
		let createdObjective: string | undefined;
		let goalState: unknown;
		await preset.onSessionCreated?.({
			getActiveToolNames: () => activeToolNames,
			setActiveToolsByName: async (toolNames: string[]) => {
				activeToolNames = toolNames;
			},
			getMissionModeState: () => goalState,
			missionRuntime: {
				createGoal: async ({ objective }: { objective: string }) => {
					createdObjective = objective;
					goalState = {
						enabled: true,
						mode: "active",
						goal: {
							id: "goal-1",
							objective,
							status: "active",
							tokensUsed: 0,
							timeUsedSeconds: 0,
							createdAt: 0,
							updatedAt: 0,
						},
					};
					return goalState;
				},
				resumeGoal: async () => goalState,
			},
		} as never);
		expect(createdObjective).toBe("Analyze the schema");
		expect(activeToolNames).toEqual(["python", "read", "web_search", "search_tool_bm25", "bash", "mission"]);

		await expect(
			preset.onSessionCreated?.({
				getActiveToolNames: () => ["python", "read", "bash", "mission", "edit"],
				setActiveToolsByName: async () => {},
				getMissionModeState: () => goalState,
				missionRuntime: { createGoal: async () => goalState, resumeGoal: async () => goalState },
			} as never),
		).rejects.toThrow(/edit/);
	});

	test("Lab goal objective is derived from the user prompt before data fallback", () => {
		expect(
			buildLabMissionObjective({
				messages: ["", "Analyze DATA.md", "Find outliers"],
				dataContext: { path: "/tmp/DATA.md", content: "schema" },
			}),
		).toBe("Analyze DATA.md\n\nFind outliers");
		expect(
			buildLabMissionObjective({ messages: [], dataContext: { path: "/tmp/DATA.md", content: "schema" } }),
		).toContain("/tmp/DATA.md");
		expect(buildLabMissionObjective({ messages: [], dataContext: null })).toContain("Lab research session");
	});

	test("Lab sessions start with an active goal and cannot stop cleanly before goal completion", async () => {
		const pythonTool = {
			name: "python",
			label: "Python",
			description: "Execute Python",
			parameters: z.object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		} satisfies CustomTool;
		const settings = Settings.isolated({ "mission.enabled": false, "recipe.enabled": true, "todo.reminders": false });
		const preset = createLabPreset({ dataContext: null, pythonTool, objective: "Compute the Lab result" });
		const options: CreateAgentSessionOptions = {
			cwd: tmp,
			agentDir: tmp,
			sessionManager: SessionManager.inMemory(),
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		};
		preset.applyOptions(options, settings);
		const { session } = await createAgentSession(options);
		try {
			await preset.onSessionCreated?.(session);
			expect(session.getMissionModeState()?.goal).toMatchObject({
				objective: "Compute the Lab result",
				status: "active",
			});
			expect(session.getActiveToolNames().sort()).toEqual([
				"bash",
				"mission",
				"python",
				"read",
				"search_tool_bm25",
				"web_search",
			]);

			const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
			const assistantMessage = { ...createAssistantMessage("Done without the goal tool."), timestamp: 101 };
			session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
			for (let i = 0; i < 20; i++) await Promise.resolve();
			await session.waitForIdle();
			expect(continueSpy).toHaveBeenCalledTimes(1);
			expect(
				session.agent.state.messages.some(
					message =>
						message.role === "developer" && JSON.stringify(message.content).includes("active and uncleared"),
				),
			).toBe(true);

			const missionTool = session.getToolByName("mission");
			if (!missionTool) throw new Error("Lab session must register the mission tool");
			await expect(missionTool.execute("call-drop", { op: "drop" } as never)).rejects.toThrow(
				"only allows goal operations: get, complete",
			);
			await missionTool.execute("call-complete", { op: "complete" } as never);
			expect(session.getMissionModeState()?.goal.status).toBe("complete");

			const completedMessage = { ...createAssistantMessage("Done after the goal tool."), timestamp: 102 };
			session.agent.emitExternalEvent({ type: "message_end", message: completedMessage });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [completedMessage] });
			for (let i = 0; i < 20; i++) await Promise.resolve();
			await session.waitForIdle();
			expect(continueSpy).toHaveBeenCalledTimes(1);
		} finally {
			await session.dispose();
		}
	});

	test("Lab read-only bash allows simple inspections and blocks unsafe shell shapes", () => {
		expect(
			checkBashAllowedPrefixes("rg sales DATA.md", LAB_READ_ONLY_BASH_PREFIXES, { profile: "read-only" }),
		).toEqual({
			allowed: true,
		});
		expect(checkBashAllowedPrefixes("ls -la .skc", LAB_READ_ONLY_BASH_PREFIXES, { profile: "read-only" })).toEqual({
			allowed: true,
		});
		expect(
			checkBashAllowedPrefixes("rg foo | head", LAB_READ_ONLY_BASH_PREFIXES, { profile: "read-only" }).allowed,
		).toBe(false);
		expect(
			checkBashAllowedPrefixes("rg --pre ./script foo", LAB_READ_ONLY_BASH_PREFIXES, { profile: "read-only" })
				.allowed,
		).toBe(false);
		expect(
			checkBashAllowedPrefixes("tree -o out.txt", LAB_READ_ONLY_BASH_PREFIXES, { profile: "read-only" }).allowed,
		).toBe(false);
		expect(
			checkBashAllowedPrefixes("cat DATA.md", LAB_READ_ONLY_BASH_PREFIXES, { profile: "read-only" }).allowed,
		).toBe(false);
	});

	test("Lab read-only bash normalizes through absolute binaries and quoted args", () => {
		const normalized = normalizeReadOnlyBashCommand("ls 'dir name'");
		expect(normalized).toContain("/ls'");
		expect(normalized).toContain("'dir name'");
		expect(normalizeReadOnlyBashCommand("rg foo | head")).toBeUndefined();
	});

	test("system prompt builder appends the research prompt and data context", () => {
		const noData = buildLabSystemPrompt(null)(["base"]);
		expect(noData[0]).toBe("base");
		expect(noData).toContain(LAB_RESEARCH_PROMPT);

		const withData = buildLabSystemPrompt({ path: "/tmp/DATA.md", content: "schema: x" })(["base"]);
		expect(withData.some(block => block.includes("schema: x") && block.includes("/tmp/DATA.md"))).toBe(true);
	});
});
