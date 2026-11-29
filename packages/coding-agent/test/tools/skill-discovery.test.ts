import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { getEmbeddedDefaultSkcSkills } from "@sayknow-cli/coding-agent/defaults/skc-defaults";
import { getSessionSlashCommands } from "@sayknow-cli/coding-agent/extensibility/extensions/get-commands-handler";
import type { Skill } from "@sayknow-cli/coding-agent/extensibility/skills";
import { buildSystemPrompt } from "@sayknow-cli/coding-agent/system-prompt";
import type { ToolSession } from "@sayknow-cli/coding-agent/tools";
import { SkillTool } from "@sayknow-cli/coding-agent/tools/skill";
import { SkillDiscoveryTool } from "@sayknow-cli/coding-agent/tools/skill-discovery";
import { RETIRED_WORKFLOW_IDS } from "../fixtures/retired-workflow-ids";

async function makeSkill(
	root: string,
	name: string,
	description: string,
	body = "Skill body",
	hide = false,
): Promise<string> {
	const dir = path.join(root, name);
	await fs.mkdir(dir, { recursive: true });
	const filePath = path.join(dir, "SKILL.md");
	await fs.writeFile(
		filePath,
		`---
name: ${name}
description: ${description}
${hide ? "hide: true\n" : ""}

globs:
  - "**/*.ts"
---

# ${name}

${body}
`,
		"utf8",
	);
	return filePath;
}

function createSession(cwd: string, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "skill.enabled": true }),
		...overrides,
	};
}
function runtimeSkillSettings(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"skill.enabled": true,
		"skills.enabled": true,
		"skills.enablePiProject": true,
		"skills.enablePiUser": true,
		...overrides,
	});
}

describe("SkillDiscoveryTool", () => {
	it("discovers project runtime skills from .skc/skills", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-project-skills-"));
		await makeSkill(path.join(cwd, ".skc", "skills"), "project-helper", "Project helper skill");
		const settings = runtimeSkillSettings();

		const tool = new SkillDiscoveryTool(createSession(cwd, { settings }));
		const result = await tool.execute("call", { query: "project helper" });
		const details = result.details;
		expect(details).toBeDefined();

		expect(details!.candidates).toEqual([
			expect.objectContaining({ name: "project-helper", description: "Project helper skill", source: "project" }),
		]);
		expect(details!.candidates[0]?.useWhen).toContain("**/*.ts");
	});

	it("discovers user runtime skills from ~/.skc/skills", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-user-skills-cwd-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-user-skills-home-"));
		const originalHome = process.env.HOME;
		process.env.HOME = home;
		try {
			await makeSkill(path.join(home, ".skc", "skills"), "user-helper", "User helper skill");
			const settings = runtimeSkillSettings();

			const tool = new SkillDiscoveryTool(createSession(cwd, { settings }));
			const result = await tool.execute("call", { source: "user" });
			const details = result.details;
			expect(details).toBeDefined();

			expect(details!.candidates.map(candidate => candidate.name)).toContain("user-helper");
			expect(details!.candidates.find(candidate => candidate.name === "user-helper")?.source).toBe("user");
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
		}
	});

	it("does not classify home .skc skills as project skills while walking up", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-home-skill-boundary-"));
		const cwd = path.join(home, "work", "project", "nested");
		await fs.mkdir(cwd, { recursive: true });
		await makeSkill(path.join(home, ".skc", "skills"), "home-helper", "Home helper skill", "Home body.");
		const originalHome = process.env.HOME;
		process.env.HOME = home;
		try {
			const projectOnly = runtimeSkillSettings({ "skills.enablePiUser": false });
			const discovery = await new SkillDiscoveryTool(createSession(cwd, { settings: projectOnly })).execute("call", {
				source: "project",
			});
			expect(discovery.details?.candidates).toEqual([]);

			const sent: Array<{ content: string; details?: unknown }> = [];
			const tool = new SkillTool(
				createSession(cwd, {
					skills: [],
					settings: projectOnly,
					sendCustomMessage: async message => {
						sent.push({ content: String(message.content), details: message.details });
					},
				}),
			);
			await expect(tool.execute("call", { name: "home-helper" })).rejects.toThrow(/unknown skill/);
			expect(sent).toHaveLength(0);

			const userEnabled = runtimeSkillSettings({ "skills.enablePiProject": false });
			const userDiscovery = await new SkillDiscoveryTool(createSession(cwd, { settings: userEnabled })).execute(
				"call",
				{ source: "user" },
			);
			expect(userDiscovery.details?.candidates).toEqual([
				expect.objectContaining({ name: "home-helper", source: "user" }),
			]);
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
		}
	});

	it("does not return bundled built-in skills or grow the core prompt catalog", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-builtins-suppressed-"));
		await makeSkill(path.join(cwd, ".skc", "skills"), "project-helper", "Project helper skill");
		await makeSkill(
			path.join(cwd, ".skc", "skills"),
			"blueprint",
			"On-disk built-in impostor",
			"Should be suppressed.",
		);
		const settings = runtimeSkillSettings();
		const builtInSkill: Skill = {
			name: "blueprint",
			description: "Built-in planning workflow",
			filePath: "embedded:skc/skills/blueprint/SKILL.md",
			baseDir: "embedded:skc/skills/blueprint",
			source: "embedded",
		};

		const tool = new SkillDiscoveryTool(createSession(cwd, { skills: [builtInSkill], settings }));
		const result = await tool.execute("call", {});
		const details = result.details;
		expect(details).toBeDefined();
		const names = details!.candidates.map(candidate => candidate.name);
		expect(names).toContain("project-helper");
		expect(names).not.toContain("blueprint");
		expect(result.details?.candidates.find(candidate => candidate.name === "blueprint")).toBeUndefined();

		const prompt = await buildSystemPrompt({
			cwd,
			customPrompt: "base instructions",
			skills: [
				builtInSkill,
				{
					name: "project-helper",
					description: "Project helper skill",
					filePath: path.join(cwd, ".skc", "skills", "project-helper", "SKILL.md"),
					baseDir: path.join(cwd, ".skc", "skills", "project-helper"),
					source: "runtime:project",
				},
			],
			contextFiles: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		const joined = prompt.systemPrompt.join("\n");
		expect(joined).not.toContain("Project helper skill");
		expect(joined).not.toContain('<skill name="project-helper">');
	});

	it("loads selected discovered skill content through the skill invocation path", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-selected-skill-"));
		await makeSkill(path.join(cwd, ".skc", "skills"), "project-helper", "Project helper skill", "Loaded narrowly.");
		const settings = runtimeSkillSettings();
		const sent: Array<{ content: string; details?: unknown }> = [];
		const tool = new SkillTool(
			createSession(cwd, {
				skills: [],
				settings,
				sendCustomMessage: async message => {
					sent.push({ content: String(message.content), details: message.details });
				},
			}),
		);

		await tool.execute("call", { name: "project-helper" });

		expect(sent).toHaveLength(1);
		expect(sent[0]?.content).toContain("Loaded narrowly.");
		expect(sent[0]?.details).toEqual(expect.objectContaining({ name: "project-helper" }));
	});

	it("does not discover or invoke runtime skills when skills.enabled is false", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skills-disabled-"));
		await makeSkill(path.join(cwd, ".skc", "skills"), "project-helper", "Project helper skill", "Blocked body.");
		const settings = runtimeSkillSettings({ "skills.enabled": false });

		const discovery = await new SkillDiscoveryTool(createSession(cwd, { settings })).execute("call", {});
		expect(discovery.details?.candidates).toEqual([]);
		expect(discovery.details?.notice).toContain("`skills.enabled` is false");

		const sent: Array<{ content: string; details?: unknown }> = [];
		const tool = new SkillTool(
			createSession(cwd, {
				skills: [],
				settings,
				sendCustomMessage: async message => {
					sent.push({ content: String(message.content), details: message.details });
				},
			}),
		);
		await expect(tool.execute("call", { name: "project-helper" })).rejects.toThrow(/unknown skill/);
		expect(sent).toHaveLength(0);
	});

	it("discovers and invokes skills from skills.customDirectories without the default user scan", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-custom-dir-cwd-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-custom-dir-home-"));
		await makeSkill(path.join(home, "vendor-skills"), "rust-testing", "Rust testing patterns", "Custom body.");
		await makeSkill(path.join(home, "vendor-skills"), "vendor-ignored", "Ignored vendor skill");
		const originalHome = process.env.HOME;
		process.env.HOME = home;
		try {
			const settings = runtimeSkillSettings({
				"skills.enablePiUser": false,
				"skills.customDirectories": ["~/vendor-skills"],
				"skills.ignoredSkills": ["vendor-ignored"],
			});
			const discovery = await new SkillDiscoveryTool(createSession(cwd, { settings })).execute("call", {
				query: "rust testing",
			});
			expect(discovery.details?.candidates).toEqual([
				expect.objectContaining({ name: "rust-testing", description: "Rust testing patterns", source: "user" }),
			]);
			const all = await new SkillDiscoveryTool(createSession(cwd, { settings })).execute("call", {});
			expect(all.details?.candidates.map(candidate => candidate.name)).not.toContain("vendor-ignored");

			const sent: Array<{ content: string; details?: unknown }> = [];
			const tool = new SkillTool(
				createSession(cwd, {
					skills: [],
					settings,
					sendCustomMessage: async message => {
						sent.push({ content: String(message.content), details: message.details });
					},
				}),
			);
			await tool.execute("call", { name: "rust-testing" });
			expect(sent).toHaveLength(1);
			expect(sent[0]?.content).toContain("Custom body.");

			const disabled = runtimeSkillSettings({
				"skills.enabled": false,
				"skills.customDirectories": ["~/vendor-skills"],
			});
			const blocked = await new SkillDiscoveryTool(createSession(cwd, { settings: disabled })).execute("call", {});
			expect(blocked.details?.candidates).toEqual([]);
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
		}
	});

	it("keeps a default user skill ahead of a custom-directory skill with the same name", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-custom-dir-precedence-cwd-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-custom-dir-precedence-home-"));
		await makeSkill(path.join(home, ".skc", "agent", "skills"), "shared-helper", "User copy");
		await makeSkill(path.join(home, "vendor-skills"), "shared-helper", "Vendor copy");
		const originalHome = process.env.HOME;
		process.env.HOME = home;
		try {
			const settings = runtimeSkillSettings({ "skills.customDirectories": [path.join(home, "vendor-skills")] });
			const discovery = await new SkillDiscoveryTool(createSession(cwd, { settings })).execute("call", {
				query: "shared",
			});
			expect(discovery.details?.candidates).toEqual([
				expect.objectContaining({ name: "shared-helper", description: "User copy" }),
			]);
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
		}
	});

	it("tells the model to consult skill_discovery only when runtime skills are installed", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-runtime-hint-"));
		const workspaceTree = { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] };
		const bundled: Skill = {
			name: "security-review",
			description: "Bundled security review",
			filePath: "embedded:skc/security-skills/security-review/SKILL.md",
			baseDir: "embedded:skc/security-skills/security-review",
			source: "bundled:security",
		};
		const runtime: Skill = {
			name: "rust-testing",
			description: "Rust testing patterns",
			filePath: path.join(cwd, "vendor", "rust-testing", "SKILL.md"),
			baseDir: path.join(cwd, "vendor", "rust-testing"),
			source: "custom:user",
		};
		const render = async (skills: Skill[], toolNames: string[]) =>
			(await buildSystemPrompt({ cwd, skills, toolNames, contextFiles: [], workspaceTree })).systemPrompt.join("\n");
		const hint = "call `skill_discovery` once with one or two domain words";

		expect(await render([bundled, runtime], ["read", "skill", "skill_discovery"])).toContain(hint);
		expect(await render([bundled], ["read", "skill", "skill_discovery"])).not.toContain(hint);
		expect(await render([{ ...runtime, hide: true }], ["read", "skill", "skill_discovery"])).not.toContain(hint);
		expect(await render([bundled, runtime], ["read", "skill"])).not.toContain(hint);
	});

	it("explains empty results caused by disabled discovery scopes, and stays silent for genuine emptiness", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skills-notice-"));
		await makeSkill(path.join(cwd, ".skc", "skills"), "project-helper", "Project helper skill");

		// Requested scope is fully disabled: empty result carries a scope notice.
		const userOff = runtimeSkillSettings({ "skills.enablePiUser": false });
		const userScope = await new SkillDiscoveryTool(createSession(cwd, { settings: userOff })).execute("call", {
			source: "user",
		});
		expect(userScope.details?.candidates).toEqual([]);
		expect(userScope.details?.notice).toContain("`skills.enablePiUser` is false");

		// A disabled scope is mentioned even under source "all" when nothing was found.
		const projectOff = runtimeSkillSettings({ "skills.enablePiProject": false });
		const allScope = await new SkillDiscoveryTool(createSession(cwd, { settings: projectOff })).execute("call", {
			query: "no-such-skill-anywhere",
		});
		expect(allScope.details?.candidates).toEqual([]);
		expect(allScope.details?.notice).toContain("`skills.enablePiProject` is false");

		// Fully enabled policy with a non-matching query: genuinely empty, no notice.
		const enabled = runtimeSkillSettings();
		const genuine = await new SkillDiscoveryTool(createSession(cwd, { settings: enabled })).execute("call", {
			query: "no-such-skill-anywhere",
		});
		expect(genuine.details?.candidates).toEqual([]);
		expect(genuine.details?.notice).toBeUndefined();

		// Found results never carry a notice.
		const found = await new SkillDiscoveryTool(createSession(cwd, { settings: enabled })).execute("call", {
			query: "project helper",
		});
		expect(found.details?.count).toBe(1);
		expect(found.details?.notice).toBeUndefined();
	});

	it("discovers canonical and legacy user roots in native precedence order", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-user-root-cwd-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-user-root-home-"));
		const originalHome = process.env.HOME;
		const originalSkcConfigDir = process.env.SKC_CONFIG_DIR;
		const originalPiConfigDir = process.env.PI_CONFIG_DIR;
		const originalCodingAgentDir = process.env.SKC_CODING_AGENT_DIR;
		const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;
		const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;

		try {
			process.env.HOME = home;
			process.env.SKC_CONFIG_DIR = "/absolute-looking-skc";
			process.env.PI_CONFIG_DIR = ".decoy-pi";
			process.env.SKC_CODING_AGENT_DIR = path.join(home, ".decoy-agent");
			process.env.PI_CODING_AGENT_DIR = path.join(home, ".decoy-pi-agent");
			process.env.XDG_CONFIG_HOME = path.join(home, ".xdg-decoy");

			await makeSkill(
				path.join(home, "/absolute-looking-skc", "agent", "skills"),
				"shared",
				"Canonical user skill",
				"Canonical body.",
			);
			await makeSkill(
				path.join(home, "/absolute-looking-skc", "skills"),
				"shared",
				"Configured legacy user skill",
				"Legacy body.",
			);
			await makeSkill(path.join(home, ".skc", "skills"), "historical", "Historical legacy user skill");
			await makeSkill(path.join(cwd, ".skc", "skills"), "shared", "Project user skill", "Project body.");

			await makeSkill(path.join(home, ".decoy-agent", "skills"), "decoy", "Decoy user skill");
			await makeSkill(path.join(home, ".decoy-pi-agent", "skills"), "pi-decoy", "PI decoy user skill");
			await makeSkill(path.join(home, ".xdg-decoy", "skc", "agent", "skills"), "xdg-decoy", "XDG decoy user skill");

			const result = await new SkillDiscoveryTool(createSession(cwd, { settings: runtimeSkillSettings() })).execute(
				"call",
				{
					source: "user",
				},
			);
			expect(result.details?.candidates).toEqual([
				expect.objectContaining({
					name: "historical",
					description: "Historical legacy user skill",
					source: "user",
				}),
				expect.objectContaining({ name: "shared", description: "Canonical user skill", source: "user" }),
			]);

			const allSources = await new SkillDiscoveryTool(
				createSession(cwd, { settings: runtimeSkillSettings() }),
			).execute("call", {});
			expect(allSources.details?.candidates).toEqual([
				expect.objectContaining({ name: "shared", description: "Project user skill", source: "project" }),
				expect.objectContaining({ name: "historical", source: "user" }),
			]);
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			if (originalSkcConfigDir === undefined) delete process.env.SKC_CONFIG_DIR;
			else process.env.SKC_CONFIG_DIR = originalSkcConfigDir;
			if (originalPiConfigDir === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalPiConfigDir;
			if (originalCodingAgentDir === undefined) delete process.env.SKC_CODING_AGENT_DIR;
			else process.env.SKC_CODING_AGENT_DIR = originalCodingAgentDir;
			if (originalPiCodingAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = originalPiCodingAgentDir;
			if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
			await fs.rm(cwd, { recursive: true, force: true });
			await fs.rm(home, { recursive: true, force: true });
		}
	});

	it("uses the default and PI_CONFIG_DIR canonical user roots", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-user-canonical-cwd-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-user-canonical-home-"));
		const originalHome = process.env.HOME;
		const originalSkcConfigDir = process.env.SKC_CONFIG_DIR;
		const originalPiConfigDir = process.env.PI_CONFIG_DIR;
		try {
			process.env.HOME = home;
			delete process.env.SKC_CONFIG_DIR;
			delete process.env.PI_CONFIG_DIR;
			await makeSkill(
				path.join(home, ".skc", "agent", "skills"),
				"default-canonical",
				"Default canonical user skill",
			);
			await makeSkill(path.join(home, ".skc", "skills"), "default-canonical", "Default legacy user skill");
			let result = await new SkillDiscoveryTool(createSession(cwd, { settings: runtimeSkillSettings() })).execute(
				"call",
				{
					source: "user",
				},
			);
			expect(result.details?.candidates).toEqual([
				expect.objectContaining({ name: "default-canonical", description: "Default canonical user skill" }),
			]);

			process.env.PI_CONFIG_DIR = ".pi-config";
			await makeSkill(path.join(home, ".pi-config", "agent", "skills"), "pi-canonical", "PI canonical user skill");
			result = await new SkillDiscoveryTool(createSession(cwd, { settings: runtimeSkillSettings() })).execute(
				"call",
				{
					source: "user",
				},
			);
			expect(result.details?.candidates.map(candidate => candidate.name)).toEqual([
				"default-canonical",
				"pi-canonical",
			]);
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			if (originalSkcConfigDir === undefined) delete process.env.SKC_CONFIG_DIR;
			else process.env.SKC_CONFIG_DIR = originalSkcConfigDir;
			if (originalPiConfigDir === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalPiConfigDir;
			await fs.rm(cwd, { recursive: true, force: true });
			await fs.rm(home, { recursive: true, force: true });
		}
	});

	it("keeps hidden runtime skills discoverable and exactly invocable", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-hidden-runtime-skill-"));
		try {
			await makeSkill(
				path.join(cwd, ".skc", "skills"),
				"hidden-helper",
				"Hidden helper skill",
				"Hidden body.",
				true,
			);
			const settings = runtimeSkillSettings();
			const discovery = await new SkillDiscoveryTool(createSession(cwd, { settings })).execute("call", {
				query: "hidden-helper",
			});
			expect(discovery.details?.candidates).toEqual([
				expect.objectContaining({ name: "hidden-helper", description: "Hidden helper skill", source: "project" }),
			]);

			const sent: Array<{ content: string; details?: unknown }> = [];
			await new SkillTool(
				createSession(cwd, {
					skills: [],
					settings,
					sendCustomMessage: async message => {
						sent.push({ content: String(message.content), details: message.details });
					},
				}),
			).execute("call", { name: "hidden-helper" });
			expect(sent[0]?.content).toContain("Hidden body.");
			const hiddenSkill: Skill = {
				name: "hidden-helper",
				description: "Hidden helper skill",
				filePath: path.join(cwd, ".skc", "skills", "hidden-helper", "SKILL.md"),
				baseDir: path.join(cwd, ".skc", "skills", "hidden-helper"),
				source: "runtime:project",
				hide: true,
			};
			expect(
				getSessionSlashCommands({
					customCommands: [],
					skills: [hiddenSkill],
					skillsSettings: runtimeSkillSettings().getGroup("skills"),
				}).map(command => command.name),
			).not.toContain("skill:hidden-helper");
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("applies policy before realpath/name dedup, then query, sort, and limit", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skill-discovery-pipeline-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skill-discovery-pipeline-home-"));
		const originalHome = process.env.HOME;
		try {
			process.env.HOME = home;
			const skillsDir = path.join(cwd, ".skc", "skills");
			const alphaPath = await makeSkill(skillsDir, "alpha", "Sort alpha", "Alpha body.");
			await fs.symlink(path.dirname(alphaPath), path.join(skillsDir, "zz-alias-alpha"), "dir");
			await makeSkill(skillsDir, "blueprint", "Sort built-in", "Suppressed body.");
			const userAlphaPath = await makeSkill(
				path.join(home, ".skc", "skills"),
				"alpha",
				"Lower-only user alpha",
				"User body.",
			);
			await makeSkill(skillsDir, "zulu", "Sort zulu", "Zulu body.");

			const userOnly = await new SkillDiscoveryTool(
				createSession(cwd, { settings: runtimeSkillSettings({ "skills.enablePiProject": false }) }),
			).execute("call", { query: "lower-only" });
			expect(userOnly.details?.candidates).toEqual([
				expect.objectContaining({ name: "alpha", path: userAlphaPath, source: "user" }),
			]);

			const dedupBeforeQuery = await new SkillDiscoveryTool(
				createSession(cwd, { settings: runtimeSkillSettings() }),
			).execute("call", { query: "lower-only" });
			expect(dedupBeforeQuery.details?.candidates).toEqual([]);

			const result = await new SkillDiscoveryTool(createSession(cwd, { settings: runtimeSkillSettings() })).execute(
				"call",
				{ query: "sort", limit: 1 },
			);
			expect(result.details?.candidates).toEqual([
				expect.objectContaining({ name: "alpha", description: "Sort alpha", path: alphaPath, source: "project" }),
			]);
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			await fs.rm(cwd, { recursive: true, force: true });
			await fs.rm(home, { recursive: true, force: true });
		}
	});

	it("reports project runtime skills before a populated user-home catalog", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skill-budget-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skill-budget-home-"));
		const originalHome = process.env.HOME;
		try {
			process.env.HOME = home;
			await makeSkill(path.join(cwd, ".skc", "skills"), "zz-project-helper", "Project helper skill");
			// A real operator home routinely holds far more runtime skills than the
			// bounded result budget; they must not hide the project's own skill.
			for (let i = 0; i < 30; i++) {
				await makeSkill(
					path.join(home, ".skc", "skills"),
					`aa-home-helper-${String(i).padStart(2, "0")}`,
					`Home helper ${i}`,
				);
			}

			const result = await new SkillDiscoveryTool(createSession(cwd, { settings: runtimeSkillSettings() })).execute(
				"call",
				{ limit: 10 },
			);
			const names = result.details?.candidates.map(candidate => candidate.name) ?? [];
			expect(names).toContain("zz-project-helper");
			expect(result.details?.candidates.find(candidate => candidate.name === "zz-project-helper")?.source).toBe(
				"project",
			);
			expect(names[0]).toBe("zz-project-helper");
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			await fs.rm(cwd, { recursive: true, force: true });
			await fs.rm(home, { recursive: true, force: true });
		}
	});

	it("applies source enable flags and skill filters to discovery and invocation", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skills-policy-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skills-policy-home-"));
		await makeSkill(path.join(cwd, ".skc", "skills"), "project-helper", "Project helper skill", "Project body.");
		await makeSkill(path.join(home, ".skc", "skills"), "user-helper", "User helper skill", "User body.");
		const originalHome = process.env.HOME;
		process.env.HOME = home;
		try {
			const projectDisabled = runtimeSkillSettings({ "skills.enablePiProject": false });
			let result = await new SkillDiscoveryTool(createSession(cwd, { settings: projectDisabled })).execute(
				"call",
				{},
			);
			expect(result.details?.candidates.map(candidate => candidate.name)).toEqual(["user-helper"]);
			await expect(
				new SkillTool(
					createSession(cwd, { skills: [], settings: projectDisabled, sendCustomMessage: async () => {} }),
				).execute("call", { name: "project-helper" }),
			).rejects.toThrow(/unknown skill/);

			const userDisabled = runtimeSkillSettings({ "skills.enablePiUser": false });
			result = await new SkillDiscoveryTool(createSession(cwd, { settings: userDisabled })).execute("call", {});
			expect(result.details?.candidates.map(candidate => candidate.name)).toEqual(["project-helper"]);
			await expect(
				new SkillTool(
					createSession(cwd, { skills: [], settings: userDisabled, sendCustomMessage: async () => {} }),
				).execute("call", { name: "user-helper" }),
			).rejects.toThrow(/unknown skill/);

			for (const settings of [
				runtimeSkillSettings({ "skills.ignoredSkills": ["project-*"] }),
				runtimeSkillSettings({ "skills.includeSkills": ["user-*"] }),
				runtimeSkillSettings({ disabledExtensions: ["skill:project-helper"] }),
			]) {
				result = await new SkillDiscoveryTool(createSession(cwd, { settings })).execute("call", {
					source: "project",
				});
				expect(result.details?.candidates).toEqual([]);
				await expect(
					new SkillTool(createSession(cwd, { skills: [], settings, sendCustomMessage: async () => {} })).execute(
						"call",
						{ name: "project-helper" },
					),
				).rejects.toThrow(/unknown skill/);
			}
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
		}
	});

	it("loads retired workflow names as ordinary user skills and does not list a user copy of a built-in name", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-retired-user-skills-cwd-"));
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "skc-retired-user-skills-home-"));
		const originalHome = process.env.HOME;
		const originalSkcConfigDir = process.env.SKC_CONFIG_DIR;
		const originalPiConfigDir = process.env.PI_CONFIG_DIR;
		try {
			process.env.HOME = home;
			process.env.SKC_CONFIG_DIR = ".skc";
			delete process.env.PI_CONFIG_DIR;
			const userRoot = path.join(home, ".skc", "agent", "skills");
			const retiredNames = Object.values(RETIRED_WORKFLOW_IDS);
			const retiredPaths = new Map<string, string>();
			for (const retired of retiredNames) {
				retiredPaths.set(
					retired,
					await makeSkill(userRoot, retired, `User ${retired} skill`, `User body ${retired}.`),
				);
			}
			await makeSkill(userRoot, "blueprint", "User blueprint copy", "User blueprint copy body.");
			const settings = runtimeSkillSettings();
			const builtIns = getEmbeddedDefaultSkcSkills();

			const discovery = await new SkillDiscoveryTool(createSession(cwd, { skills: builtIns, settings })).execute(
				"call",
				{ source: "user" },
			);
			const candidates = discovery.details?.candidates ?? [];
			expect(candidates.map(candidate => candidate.name).sort()).toEqual([...retiredNames].sort());
			expect(candidates.every(candidate => candidate.source === "user")).toBe(true);

			const sent: Array<{ content: string; details?: unknown }> = [];
			const tool = new SkillTool(
				createSession(cwd, {
					skills: builtIns,
					settings,
					sendCustomMessage: async message => {
						sent.push({ content: String(message.content), details: message.details });
					},
				}),
			);
			for (const retired of retiredNames) {
				const result = await tool.execute("call", { name: retired });
				expect(result.details?.path).toBe(retiredPaths.get(retired));
				expect(sent.at(-1)?.content).toContain(`User body ${retired}.`);
			}
			const blueprint = await tool.execute("call", { name: "blueprint" });
			expect(blueprint.details?.path).toBe("embedded:skc/skills/blueprint/SKILL.md");
			expect(sent.at(-1)?.content).not.toContain("User blueprint copy body.");
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			if (originalSkcConfigDir === undefined) delete process.env.SKC_CONFIG_DIR;
			else process.env.SKC_CONFIG_DIR = originalSkcConfigDir;
			if (originalPiConfigDir === undefined) delete process.env.PI_CONFIG_DIR;
			else process.env.PI_CONFIG_DIR = originalPiConfigDir;
			await fs.rm(cwd, { recursive: true, force: true });
			await fs.rm(home, { recursive: true, force: true });
		}
	});
});
