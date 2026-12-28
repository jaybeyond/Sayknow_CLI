import { afterEach, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "../../src/async";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import * as taskRoutingModule from "../../src/decisions/task-routing";
import { TaskTool } from "../../src/task";
import * as discoveryModule from "../../src/task/discovery";
import * as executorModule from "../../src/task/executor";
import type { ToolSession } from "../../src/tools";

const FAST = "anthropic/claude-haiku-4-5";
const DEEP = "anthropic/claude-opus-5";

afterEach(() => {
	AsyncJobManager.resetForTests();
	vi.restoreAllMocks();
});

async function requestedModel(roleModel: string, specialty?: "testing"): Promise<string | string[] | undefined> {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [
			{ name: "task", description: "Task agent", systemPrompt: "Work.", source: "bundled", model: [roleModel] },
		],
		projectAgentsDir: null,
	});
	vi.spyOn(taskRoutingModule, "routeTaskModel").mockResolvedValue({
		candidates: [{ selector: DEEP, source: "tier" }],
	} as unknown as taskRoutingModule.TaskRoutingResult);
	let requested: string | string[] | undefined;
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		requested = options.modelOverride;
		throw new Error("captured");
	});
	const tool = await TaskTool.create({
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({
			"async.enabled": false,
			"task.isolation.mode": "none",
			"task.modelRouting.enabled": true,
			"task.modelRouting.fastModel": FAST,
			"task.modelRouting.deepModel": DEEP,
			"task.modelRouting.specialtyModels": { testing: FAST },
		} as never),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getPlanModeState: () => undefined,
		modelRegistry: {
			authStorage: undefined,
			refresh: async () => {},
			getAvailable: () => [],
			getApiKey: async () => null,
		} as unknown as ModelRegistry,
	} as unknown as ToolSession);
	const manager = new AsyncJobManager({ onJobComplete: async () => {} });
	AsyncJobManager.setInstance(manager);
	await tool.execute("tool-call", {
		agent: "task",
		tasks: [
			{
				id: "Route",
				description: "Route",
				assignment: "Update the two call sites in src/net/client.ts.",
				specialty,
			},
		],
	});
	await manager.waitForAll();
	await manager.dispose({ timeoutMs: 100 });
	return requested;
}

it("never guesses a replacement for a role whose model is retired", async () => {
	expect(await requestedModel("google/gemini-2.5-pro")).toEqual(["google/gemini-2.5-pro"]);
});

it("still routes a role whose model is live", async () => {
	expect(await requestedModel("anthropic/claude-sonnet-5")).toEqual([DEEP]);
});

it("honours the model the user assigned to a declared specialty", async () => {
	expect(await requestedModel("google/gemini-2.5-pro", "testing")).toEqual([FAST, "google/gemini-2.5-pro"]);
});
