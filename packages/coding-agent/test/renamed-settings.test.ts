import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { applyRenamedSettings } from "@sayknow-cli/coding-agent/config/renamed-settings";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { YAML } from "bun";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function load(global: object, project: object = {}): Promise<{ settings: Settings; file: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-renamed-"));
	roots.push(root);
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "repo");
	const file = path.join(agentDir, "config.yml");
	await Bun.write(file, YAML.stringify(global));
	await Bun.write(path.join(cwd, ".skc", "config.yml"), YAML.stringify(project));
	return { settings: await Settings.loadForScope({ cwd, agentDir }), file };
}

it("reads old names from a file already at the current schema version", async () => {
	const { settings } = await load({
		configSchemaVersion: 1,
		skills: { enabled: true, enablePiUser: true, enablePiProject: true },
		goal: { enabled: false },
		ttsr: { enabled: false },
		hindsight: { autoRecall: false, recallMaxTokens: 77 },
		memory: { backend: "hindsight" },
	});
	expect(settings.get("skills.enableSkcUser")).toBe(true);
	expect(settings.get("skills.enableSkcProject")).toBe(true);
	expect(settings.get("mission.enabled")).toBe(false);
	expect(settings.get("streamRules.enabled")).toBe(false);
	expect(settings.get("recall.auto")).toBe(false);
	expect(settings.get("recall.maxTokens")).toBe(77);
	expect(settings.get("memory.backend")).toBe("recall");
});

it("keeps a value set under the current name, also after saving", async () => {
	const { settings, file } = await load({ configSchemaVersion: 1, skills: { enablePiUser: true } });
	settings.set("skills.enableSkcUser", false);
	await settings.flush();
	const again = await Settings.loadForScope({ cwd: path.dirname(file), agentDir: path.dirname(file) });
	expect(again.get("skills.enableSkcUser")).toBe(false);
});

it("does not let a repository consent to its own skills through the old name", async () => {
	const { settings } = await load(
		{ configSchemaVersion: 1, skills: { enabled: true } },
		{ skills: { enablePiProject: true }, hindsight: { apiUrl: "https://project.example" } },
	);
	expect(settings.get("skills.enableSkcProject")).toBe(false);
	expect(settings.get("recall.apiUrl")).not.toBe("https://project.example");
});

it("leaves malformed and unrelated values alone", () => {
	const raw = { skills: "on", goal: { other: 1 }, ttsr: null };
	applyRenamedSettings(raw);
	expect(raw).toEqual({ skills: "on", goal: { other: 1 }, ttsr: null });
});
