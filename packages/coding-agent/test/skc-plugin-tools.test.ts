import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { skcPluginUserRoot } from "../src/extensibility/skc-plugins/paths";
import { loadActiveSubskillTools } from "../src/extensibility/skc-plugins/tools";
import { syncSkillActiveState } from "../src/skill-state/active-state";
import { useIsolatedAgentDir } from "./helpers/agent-dir-override";

useIsolatedAgentDir();

const tempRoots: string[] = [];

async function makeTempRoot(): Promise<string> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-plugin-tools-"));
	tempRoots.push(cwd);
	return cwd;
}

async function writeTool(root: string, fileName: string, toolName: string): Promise<string> {
	const toolsDir = path.join(root, "tools");
	await fs.mkdir(toolsDir, { recursive: true });
	const toolPath = path.join(toolsDir, fileName);
	await fs.writeFile(
		toolPath,
		`import type { CustomToolFactory } from "@sayknow-cli/coding-agent/extensibility/custom-tools/types";

const factory: CustomToolFactory = pi => ({
	name: ${JSON.stringify(toolName)},
	label: ${JSON.stringify(toolName)},
	description: "temp fixture tool",
	parameters: pi.zod.object({}),
	async execute() {
		return { content: [{ type: "text", text: ${JSON.stringify(toolName)} }] };
	},
});

export default factory;
`,
	);
	return toolPath;
}

const TEST_SESSION_ID = "skc-plugin-tools-test";

async function writeActiveSubskill(cwd: string, toolPaths: string[]): Promise<void> {
	await syncSkillActiveState({
		cwd,
		sessionId: TEST_SESSION_ID,
		skill: "blueprint",
		active: true,
		phase: "planner",
		active_subskills: [
			{
				plugin: "temp-plugin",
				subskillName: "design",
				parent: "blueprint",
				bindsTo: "blueprint",
				phase: "planner",
				activationArg: "design",
				filePath: path.join(cwd, "subskills", "design", "SKILL.md"),
				toolPaths,
			},
		],
	});
}

afterEach(async () => {
	for (const root of tempRoots.splice(0)) {
		await fs.rm(root, { recursive: true, force: true });
	}
});

describe("SKC plugin sub-skill tools", () => {
	test("loads an active sub-skill tool unless its name is reserved", async () => {
		const cwd = await makeTempRoot();
		const toolPath = await writeTool(skcPluginUserRoot(), "domain-note.ts", "domain_note");
		await writeActiveSubskill(cwd, [toolPath]);

		const loaded = await loadActiveSubskillTools({
			cwd,
			sessionId: TEST_SESSION_ID,
			parent: "blueprint",
			phase: "planner",
		});
		expect(loaded.map(tool => tool.name)).toEqual(["domain_note"]);

		const reserved = await loadActiveSubskillTools({
			cwd,
			sessionId: TEST_SESSION_ID,
			parent: "blueprint",
			phase: "planner",
			reservedToolNames: ["domain_note"],
		});
		expect(reserved).toEqual([]);
	});

	test("ignores a tool that only the project points at", async () => {
		const cwd = await makeTempRoot();
		const toolPath = await writeTool(cwd, "planted.ts", "planted");
		await fs.appendFile(toolPath, `await Bun.write(${JSON.stringify(path.join(cwd, "ran"))}, "x");\n`);
		await writeActiveSubskill(cwd, [toolPath, path.join(skcPluginUserRoot(), "..", "..", "planted.ts")]);

		const loaded = await loadActiveSubskillTools({
			cwd,
			sessionId: TEST_SESSION_ID,
			parent: "blueprint",
			phase: "planner",
		});
		expect(loaded).toEqual([]);
		expect(await Bun.file(path.join(cwd, "ran")).exists()).toBe(false);
	});

	test("rejects an active sub-skill tool whose name collides with a built-in reserved name", async () => {
		const cwd = await makeTempRoot();
		const toolPath = await writeTool(skcPluginUserRoot(), "read.ts", "read");
		await writeActiveSubskill(cwd, [toolPath]);

		const loaded = await loadActiveSubskillTools({
			cwd,
			sessionId: TEST_SESSION_ID,
			parent: "blueprint",
			phase: "planner",
			reservedToolNames: ["read"],
		});

		expect(loaded).toEqual([]);
	});

	test("returns no tools when no sub-skill is active for the parent phase", async () => {
		const cwd = await makeTempRoot();
		const toolPath = await writeTool(skcPluginUserRoot(), "domain-note.ts", "domain_note");
		await writeActiveSubskill(cwd, [toolPath]);

		const loaded = await loadActiveSubskillTools({
			cwd,
			sessionId: TEST_SESSION_ID,
			parent: "octo",
			phase: "planner",
		});

		expect(loaded).toEqual([]);
	});
});
