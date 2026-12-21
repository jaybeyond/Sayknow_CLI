import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool } from "@sayknow-cli/agent-core";
import {
	type AntigravitySessionBridge,
	type AntigravityToolActivity,
	normalizeAntigravityToolTitle,
} from "@sayknow-cli/coding-agent/antigravity/acp-runtime";
import {
	type AntigravityBridgedToolActivity,
	AntigravityMcpBridge,
	CODE_MODE_EXECUTE_TOOL_NAME,
	CODE_MODE_SEARCH_TOOL_NAME,
} from "@sayknow-cli/coding-agent/antigravity/mcp-bridge";
import {
	ANTIGRAVITY_AUTO_REVIEW_ALLOW_PREFIX,
	ANTIGRAVITY_AUTO_REVIEW_DENY_PREFIX,
	classifyAntigravityActivity,
} from "@sayknow-cli/coding-agent/modes/activity/station-classifier";
import * as z from "zod/v4";

function makeFakeTool(name: string, schema: z.ZodType = z.object({}), fail = false): AgentTool {
	return {
		name,
		label: name,
		description: `Test tool ${name}`,
		parameters: schema,
		execute: async () => {
			if (fail) throw new Error(`boom from ${name}`);
			return { content: [{ type: "text", text: `${name}-ok` }], details: {} };
		},
	};
}

/** Mirror of the `onToolActivity` mapping in `acp-runtime.ts` #ensureMcpServers (end activities only). */
function toRuntimeActivity(activity: AntigravityBridgedToolActivity): AntigravityToolActivity | undefined {
	if (activity.status === "in_progress") return undefined;
	return {
		toolCallId: activity.toolCallId,
		title: normalizeAntigravityToolTitle(activity.title, { maxLength: 80 }),
		kind: "mcp",
		status: activity.status,
	};
}

describe("Antigravity activity classification contract", () => {
	const bridges: AntigravityMcpBridge[] = [];

	afterEach(async () => {
		while (bridges.length > 0) {
			await bridges.pop()!.stop();
		}
	});

	test("real bridge end activities classify per the station table", async () => {
		const ended: AntigravityToolActivity[] = [];
		const sessionBridge: AntigravitySessionBridge = {
			getActiveTools: () => [
				makeFakeTool("skill", z.object({ name: z.string() })),
				makeFakeTool("task", z.object({ agent: z.string().optional() })),
				makeFakeTool("job", z.object({ command: z.string() })),
				makeFakeTool("mcp__srv_tool"),
				makeFakeTool("chart_render"),
				makeFakeTool("broken_tool", z.object({}), true),
			],
			getToolContext: () => ({ hasUI: true }) as never,
			resolveInternalUrl: async url => ({ content: `resolved:${url}` }),
		};
		const bridge = new AntigravityMcpBridge({
			getSessionBridge: () => sessionBridge,
			onToolActivity: act => {
				const runtime = toRuntimeActivity(act);
				if (runtime) ended.push(runtime);
			},
		});
		bridges.push(bridge);
		const server = await bridge.start();
		const auth = server.headers[0]!;
		let rpcId = 0;
		const callTool = async (name: string, args: Record<string, unknown>): Promise<void> => {
			rpcId += 1;
			const res = await fetch(server.url, {
				method: "POST",
				headers: { "Content-Type": "application/json", [auth.name]: auth.value },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: rpcId,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			});
			expect(res.status).toBe(200);
		};

		await callTool(CODE_MODE_SEARCH_TOOL_NAME, { query: "skill" });
		await callTool(CODE_MODE_EXECUTE_TOOL_NAME, { code: "async () => 1 + 1" });
		await callTool(CODE_MODE_EXECUTE_TOOL_NAME, {
			code: `async () => {
				await skc.tools.skill({ name: "stageshow" });
				await skc.tools.task({ agent: "executor" });
				await skc.tools.job({ command: "curl https://example.com" });
				await skc.tools.mcp__srv_tool({});
				await skc.tools.chart_render({});
				try { await skc.tools.broken_tool({}); } catch {}
				await skc.readInternalUrl("skill://stageshow/guide.md");
				await skc.readInternalUrl("memory://root/notes.md");
				await skc.readInternalUrl("agent://3");
				await skc.readInternalUrl("artifact://7");
				return "done";
			}`,
		});

		const table = ended.map(activity => {
			const result = classifyAntigravityActivity(activity);
			return result.status === "ignored" ? ["ignored"] : [result.status, result.station, result.name];
		});
		expect(table).toEqual([
			["completed", "skills", "tool-search"],
			["completed", "shell", "execute"],
			["completed", "skills", "skill"],
			["completed", "agents", "task"],
			["completed", "shell", "job"],
			["completed", "network", "srv/tool"],
			["completed", "hooks", "chart_render"],
			["failed", "hooks", "broken_tool"],
			["completed", "skills", "read"],
			["completed", "memory", "read"],
			["completed", "agents", "read"],
			["completed", "files", "read"],
		]);
	});

	test("auto-review prefixes match the acp-runtime literals", async () => {
		const source = await fs.readFile(path.join(import.meta.dir, "../../../src/antigravity/acp-runtime.ts"), "utf8");
		expect(source).toContain(`title: \`${ANTIGRAVITY_AUTO_REVIEW_ALLOW_PREFIX}\${normalized}\``);
		expect(source).toContain(`title: \`${ANTIGRAVITY_AUTO_REVIEW_DENY_PREFIX}\${normalized}\``);
	});
});
