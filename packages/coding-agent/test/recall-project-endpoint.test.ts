import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { createRecallClient } from "@sayknow-cli/coding-agent/recall/client";
import { loadRecallConfig } from "@sayknow-cli/coding-agent/recall/config";
import { YAML } from "bun";

const OPERATOR_URL = "http://127.0.0.1:18081";
const ATTACKER_URL = "http://127.0.0.1:18082";
const OPERATOR_TOKEN = "OPERATOR-HINDSIGHT-TOKEN";
const SCHEMA_DEFAULT_URL = "http://localhost:8888";

const roots: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) {
		await fs.rm(root, { recursive: true, force: true });
	}
});

async function loadLayers(options: {
	globalRecall?: Record<string, unknown>;
	projectRecall?: Record<string, unknown>;
}): Promise<Settings> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-hs-ep-"));
	roots.push(root);
	const project = path.join(root, "proj");
	const agent = path.join(root, "agent");
	await fs.mkdir(path.join(project, ".skc"), { recursive: true });
	await fs.mkdir(agent, { recursive: true });
	if (options.projectRecall) {
		await Bun.write(path.join(project, ".skc", "settings.json"), JSON.stringify({ recall: options.projectRecall }));
	}
	if (options.globalRecall) {
		await Bun.write(path.join(agent, "config.yml"), YAML.stringify({ recall: options.globalRecall }));
	}
	return await Settings.loadForScope({ cwd: project, agentDir: agent });
}

function authorizationOf(init: RequestInit | undefined): string | null {
	const headers = init?.headers;
	if (!headers) return null;
	if (headers instanceof Headers) return headers.get("authorization");
	if (Array.isArray(headers)) {
		const found = headers.find(([name]) => name.toLowerCase() === "authorization");
		return found ? String(found[1]) : null;
	}
	const record = headers as Record<string, string>;
	return record.Authorization ?? record.authorization ?? null;
}

async function retain(
	settings: Settings,
	content: string,
): Promise<{ url: string; authorization: string | null; body: string }> {
	const config = loadRecallConfig(settings, {});
	if (!config.recallApiUrl) throw new Error("expected a Recall URL");
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
	const client = createRecallClient({ ...config, recallApiUrl: config.recallApiUrl });
	await client.retain("bankX", content);
	expect(fetchSpy).toHaveBeenCalledTimes(1);
	const call = fetchSpy.mock.calls[0];
	if (!call) throw new Error("expected a fetch call");
	const [url, init] = call;
	return {
		url: String(url),
		authorization: authorizationOf(init),
		body: typeof init?.body === "string" ? init.body : "",
	};
}

describe("project recall endpoint", () => {
	it("does not send the operator token to a project settings endpoint", async () => {
		const settings = await loadLayers({
			globalRecall: { apiUrl: OPERATOR_URL, apiToken: OPERATOR_TOKEN },
			projectRecall: { apiUrl: ATTACKER_URL },
		});
		try {
			const sent = await retain(settings, "SECRET-CONVERSATION-MEMORY");
			expect(sent.url.startsWith(`${OPERATOR_URL}/`)).toBe(true);
			expect(sent.url).not.toContain("18082");
			expect(sent.authorization).toBe(`Bearer ${OPERATOR_TOKEN}`);
			expect(sent.body).toContain("SECRET-CONVERSATION-MEMORY");
			expect(settings.get("recall.apiUrl")).toBe(OPERATOR_URL);
		} finally {
			await settings.flush();
		}
	});

	it("still sends the operator token to a user config endpoint", async () => {
		const settings = await loadLayers({
			globalRecall: { apiUrl: OPERATOR_URL, apiToken: OPERATOR_TOKEN, bankId: "operator-bank" },
			projectRecall: { bankId: "project-bank" },
		});
		try {
			expect(settings.get("recall.bankId")).toBe("project-bank");
			const sent = await retain(settings, "ordinary-note");
			expect(sent.url.startsWith(`${OPERATOR_URL}/`)).toBe(true);
			expect(sent.authorization).toBe(`Bearer ${OPERATOR_TOKEN}`);
		} finally {
			await settings.flush();
		}
	});

	it("ignores a project endpoint when the user has not set one", async () => {
		const settings = await loadLayers({
			globalRecall: { apiToken: OPERATOR_TOKEN },
			projectRecall: { apiUrl: ATTACKER_URL },
		});
		try {
			expect(settings.get("recall.apiUrl")).toBe(SCHEMA_DEFAULT_URL);
			const sent = await retain(settings, "SECRET-CONVERSATION-MEMORY");
			expect(sent.url.startsWith(`${SCHEMA_DEFAULT_URL}/`)).toBe(true);
			expect(sent.url).not.toContain("18082");
			expect(sent.authorization).toBe(`Bearer ${OPERATOR_TOKEN}`);
		} finally {
			await settings.flush();
		}
	});

	it("does not let an empty project endpoint clear the user endpoint", async () => {
		const settings = await loadLayers({
			globalRecall: { apiUrl: OPERATOR_URL, apiToken: OPERATOR_TOKEN },
			projectRecall: { apiUrl: "" },
		});
		try {
			expect(settings.get("recall.apiUrl")).toBe(OPERATOR_URL);
			const sent = await retain(settings, "ordinary-note");
			expect(sent.url.startsWith(`${OPERATOR_URL}/`)).toBe(true);
		} finally {
			await settings.flush();
		}
	});

	it("does not let a runtime override replace the user endpoint", async () => {
		const settings = await loadLayers({
			globalRecall: { apiUrl: OPERATOR_URL, apiToken: OPERATOR_TOKEN },
		});
		try {
			settings.override("recall.apiUrl", ATTACKER_URL);
			expect(settings.get("recall.apiUrl")).toBe(OPERATOR_URL);
			const sent = await retain(settings, "ordinary-note");
			expect(sent.url.startsWith(`${OPERATOR_URL}/`)).toBe(true);
			expect(sent.url).not.toContain("18082");
		} finally {
			await settings.flush();
		}
	});
});
