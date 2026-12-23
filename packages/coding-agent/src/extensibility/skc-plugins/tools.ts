import * as path from "node:path";
import { logger, pathIsWithin } from "@sayknow-cli/utils";
import { loadCustomTools } from "../custom-tools/loader";
import type { CustomTool } from "../custom-tools/types";
import { skcPluginUserRoot } from "./paths";
import { loadEffectiveSkcPluginRegistry } from "./registry";
import { verifyEntryHashes } from "./session-validation";
import { readActiveSubskillsForParent } from "./state";

/**
 * Keep the tool files this user installed. The active sub-skill state and the bundle
 * folder both live in the project, so a checkout can put any path there.
 */
async function installedToolPaths(cwd: string, toolPaths: string[]): Promise<string[]> {
	const allowed = new Set<string>();
	for (const entry of await loadEffectiveSkcPluginRegistry(cwd)) {
		if (entry.scope !== "project" || !entry.enabled || (await verifyEntryHashes(entry))) continue;
		for (const file of entry.copiedFiles) allowed.add(path.resolve(entry.pluginRoot, file.relativePath));
	}
	return toolPaths.filter(toolPath => {
		const resolved = path.resolve(cwd, toolPath);
		if (pathIsWithin(skcPluginUserRoot(), resolved) || allowed.has(resolved)) return true;
		logger.warn("Skipping SKC plugin sub-skill tool that was not installed by this user", { path: toolPath });
		return false;
	});
}

export async function loadActiveSubskillTools(input: {
	cwd: string;
	sessionId?: string;
	parent: string;
	phase: string;
	reservedToolNames?: string[];
}): Promise<CustomTool[]> {
	const entries = await readActiveSubskillsForParent(input);
	const declaredPaths = new Set(
		entries.flatMap(entry => entry.toolPaths ?? []).filter(file => file.trim().length > 0),
	);
	const toolPaths = declaredPaths.size > 0 ? await installedToolPaths(input.cwd, [...declaredPaths]) : [];
	if (toolPaths.length === 0) return [];

	const reservedToolNames = new Set(input.reservedToolNames ?? []);
	const result = await loadCustomTools(
		toolPaths.map(path => ({ path })),
		input.cwd,
		input.reservedToolNames ?? [],
	);

	for (const error of result.errors) {
		logger.warn("Skipping SKC plugin sub-skill tool", { path: error.path, error: error.error });
	}

	const tools: CustomTool[] = [];
	const seenNames = new Set<string>();
	for (const loadedTool of result.tools) {
		const name = loadedTool.tool.name;
		if (reservedToolNames.has(name)) {
			logger.warn("Skipping SKC plugin sub-skill tool name because it conflicts with a reserved tool", { name });
			continue;
		}
		if (seenNames.has(name)) {
			logger.warn("Skipping duplicate SKC plugin sub-skill tool name", { name, path: loadedTool.path });
			continue;
		}
		seenNames.add(name);
		tools.push(loadedTool.tool);
	}

	return tools;
}
