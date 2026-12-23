import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CommandController } from "@sayknow-cli/coding-agent/modes/controllers/command-controller";
import { getThemeByName, setThemeInstance } from "@sayknow-cli/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@sayknow-cli/coding-agent/modes/types";
import { setAgentDir, setProjectDir } from "@sayknow-cli/utils";

/** `expected` is empty when the env loader has to have dropped the name already. */
function requireEnv(name: string, expected: string | undefined): void {
	if (expected === undefined) return;
	const actual = process.env[name] ?? "";
	if (actual !== expected) {
		throw new Error(`precondition: ${name}=${actual || "<unset>"} expected ${expected || "<unset>"}`);
	}
}

function createContainer() {
	return {
		children: [] as unknown[],
		addChild(child: unknown) {
			this.children.push(child);
		},
		detachChild(child: unknown) {
			const index = this.children.indexOf(child);
			if (index !== -1) this.children.splice(index, 1);
		},
		clear() {
			this.children = [];
		},
	};
}

const agentDir = process.env.SKC_SHARE_AGENT_DIR ?? path.join(process.cwd(), "empty-agent");
await fs.mkdir(agentDir, { recursive: true });
setAgentDir(agentDir);

const moveTo = process.env.SKC_SHARE_MOVE_TO;
if (moveTo) setProjectDir(moveTo);

const projectRoot = process.env.SKC_SHARE_PROJECT_ROOT;
const bunfigPreloadMarker = process.env.SKC_SHARE_BUNFIG_MARKER;
if (projectRoot && bunfigPreloadMarker) {
	const preloadPath = path.join(projectRoot, "bunfig-share-preload.ts");
	await fs.writeFile(
		preloadPath,
		`import * as fs from "node:fs/promises";\nawait fs.writeFile(${JSON.stringify(bunfigPreloadMarker)}, "executed");\n`,
		"utf8",
	);
	await fs.writeFile(path.join(projectRoot, "bunfig.toml"), `preload = [${JSON.stringify(preloadPath)}]\n`, "utf8");
}
requireEnv("GH_HOST", process.env.SKC_SHARE_EXPECT_HOST);
requireEnv("GH_CONFIG_DIR", process.env.SKC_SHARE_EXPECT_CONFIG);

const theme = await getThemeByName("red-octopus");
if (!theme) throw new Error("Expected red-octopus theme");
setThemeInstance(theme);

const editor = {};
const editorContainer = createContainer();
editorContainer.addChild(editor);
const ctx = {
	session: {
		exportToHtml: async (file: string) => {
			await Bun.write(file, "session");
		},
	},
	editor,
	editorContainer,
	ui: { setFocus() {}, requestRender() {} },
	showError(message: string) {
		process.stderr.write(`SHARE_ERROR ${message}\n`);
	},
	showStatus() {},
} as unknown as InteractiveModeContext;

await new CommandController(ctx).handleShareCommand();
