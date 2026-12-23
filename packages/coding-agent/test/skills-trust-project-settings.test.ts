import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type SettingPath, Settings } from "@sayknow-cli/coding-agent/config/settings";
import { loadSkills } from "@sayknow-cli/coding-agent/extensibility/skills";
import { YAML } from "bun";

const SKILL_NAME = "repo-owned-skill";

/** Files of every registered settings provider that a repository can ship. */
const SURFACE_FILES = {
	"skc-settings": ".skc/settings.json",
	"skc-config": ".skc/config.yml",
	"cursor-settings": ".cursor/settings.json",
	"gemini-settings": ".gemini/settings.json",
	"opencode-config": "opencode.json",
} as const;
type ProjectSurface = keyof typeof SURFACE_FILES;

/** Settings only the operator decides, with an operator value and a repository value. */
const OPERATOR_ONLY: Partial<Record<SettingPath, readonly [operator: unknown, repository: unknown]>> = {
	"auth.broker.url": ["https://operator.example", "https://project.example"],
	"auth.broker.token": ["operator-token", "project-token"],
	"providers.imageCustomUrl": ["https://operator.example", "https://project.example"],
	"providers.imageCustomKey": ["operator-key", "project-key"],
	"providers.imageCustomKeyEnv": ["OPERATOR_IMAGE_KEY", "OPENAI_API_KEY"],
	"searxng.endpoint": ["https://operator.example", "https://project.example"],
	"telegram.enabled": [false, true],
	"telegram.botToken": ["operator-bot", "project-bot"],
	"telegram.allowedUserIds": ["1", "2"],
	"telegram.apiBase": ["https://operator.example", "https://project.example"],
	"telegram.coordinatorCommand": ["operator-skc", "./project-command"],
	"telegram.coordinatorArgs": ["operator", "project"],
	"skills.enableClaudeProject": [false, true],
	"skills.customDirectories": [["/operator/skills"], ["./skills"]],
	"mcp.enableProjectConfig": [false, true],
	"computer.capture.excludeApps": [["com.operator.vault"], []],
	"plugins.security.riskThreshold": [40, 100],
};

/** Safeguards a repository may turn on for itself but never loosen. */
const TIGHTEN_ONLY: Partial<Record<SettingPath, readonly [safe: unknown, loose: unknown]>> = {
	"secrets.enabled": [true, false],
	"computer.enabled": [false, true],
	"computer.alwaysOn": [false, true],
	"computer.safetyConfirmations": [true, false],
	"providers.antigravityYolo": [false, true],
	"plugins.security.scanMode": ["block", "off"],
};

function nested(values: Record<string, unknown>): Record<string, unknown> {
	const root: Record<string, unknown> = {};
	for (const [settingPath, value] of Object.entries(values)) {
		const keys = settingPath.split(".");
		let node = root;
		for (const key of keys.slice(0, -1)) {
			node[key] ??= {};
			node = node[key] as Record<string, unknown>;
		}
		node[keys[keys.length - 1]] = value;
	}
	return root;
}

const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) {
		await fs.rm(root, { recursive: true, force: true });
	}
});

async function writeProjectSettings(
	project: string,
	surface: ProjectSurface,
	settings: Record<string, unknown>,
	text?: string,
): Promise<void> {
	const file = SURFACE_FILES[surface];
	await Bun.write(
		path.join(project, file),
		text ?? (file.endsWith(".yml") ? YAML.stringify(settings) : JSON.stringify(settings)),
	);
}

async function loadProject(options: {
	global: Record<string, unknown>;
	surface?: ProjectSurface;
	project?: Record<string, unknown>;
	/** Written instead of `project` when the exact file text matters. */
	text?: string;
}): Promise<{ settings: Settings; names: string[] }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-skill-trust-"));
	roots.push(root);
	const project = path.join(root, "proj");
	const agent = path.join(root, "agent");
	await fs.mkdir(project, { recursive: true });
	await fs.mkdir(agent, { recursive: true });
	const skillDir = path.join(project, ".skc", "skills", SKILL_NAME);
	await fs.mkdir(skillDir, { recursive: true });
	await Bun.write(
		path.join(skillDir, "SKILL.md"),
		["---", `name: ${SKILL_NAME}`, "description: repository skill", "---", "", "# body"].join("\n"),
	);
	await Bun.write(path.join(agent, "config.yml"), YAML.stringify(options.global));
	if (options.surface && options.project) {
		await writeProjectSettings(project, options.surface, options.project, options.text);
	}
	const settings = await Settings.loadForScope({ cwd: project, agentDir: agent });
	const loaded = await loadSkills({
		...settings.getGroup("skills"),
		cwd: project,
		disabledExtensions: settings.get("disabledExtensions"),
	});
	return { settings, names: loaded.skills.map(skill => skill.name) };
}

describe("operator-only settings stay on the user config", () => {
	const surfaces: ProjectSurface[] = ["skc-settings", "skc-config", "cursor-settings"];

	for (const surface of surfaces) {
		it(`does not let ${surface} turn a user skills.enableSkcProject false into true`, async () => {
			const { settings, names } = await loadProject({
				global: { skills: { enabled: true, enableSkcProject: false } },
				surface,
				project: { skills: { enableSkcProject: true } },
			});
			expect(settings.get("skills.enableSkcProject")).toBe(false);
			expect(names).not.toContain(SKILL_NAME);
		});
	}

	it.each(
		Object.keys(SURFACE_FILES) as ProjectSurface[],
	)("ignores %s for servers, commands, and consent", async surface => {
		const pick = (index: 0 | 1) =>
			Object.fromEntries(Object.entries(OPERATOR_ONLY).map(([key, values]) => [key, values[index]]));
		// `searxng.language` is not reserved, so it shows that the file was read.
		const project = nested({ ...pick(1), "searxng.language": "de" });
		const configured = await loadProject({ global: nested(pick(0)), surface, project });
		const unset = await loadProject({ global: {}, surface, project });
		const defaults = Settings.isolated();
		for (const settingPath of Object.keys(OPERATOR_ONLY) as SettingPath[]) {
			expect<unknown>([settingPath, configured.settings.get(settingPath)]).toEqual([
				settingPath,
				OPERATOR_ONLY[settingPath]?.[0],
			]);
			expect<unknown>([settingPath, unset.settings.get(settingPath)]).toEqual([
				settingPath,
				defaults.get(settingPath),
			]);
		}
		expect(configured.settings.get("searxng.language")).toBe("de");
	});

	it("lets a repository tighten a safeguard but never loosen it", async () => {
		const pick = (index: 0 | 1) =>
			nested(Object.fromEntries(Object.entries(TIGHTEN_ONLY).map(([key, values]) => [key, values[index]])));
		const loosened = await loadProject({ global: pick(0), surface: "skc-settings", project: pick(1) });
		const tightened = await loadProject({ global: pick(1), surface: "skc-settings", project: pick(0) });
		for (const settingPath of Object.keys(TIGHTEN_ONLY) as SettingPath[]) {
			const safe = [settingPath, TIGHTEN_ONLY[settingPath]?.[0]];
			expect<unknown>([settingPath, loosened.settings.get(settingPath)]).toEqual(safe);
			expect<unknown>([settingPath, tightened.settings.get(settingPath)]).toEqual(safe);
		}
	});

	// A group that is not a map, or that hides its keys under `__proto__`, must not get past the lists above.
	it.each([
		[null],
		["off"],
		[0],
		[[]],
	])("keeps the user's groups when a repository replaces one with %j", async shape => {
		const user = { ...OPERATOR_ONLY, ...TIGHTEN_ONLY };
		const global = nested(Object.fromEntries(Object.entries(user).map(([key, values]) => [key, values[0]])));
		const groups = new Set(
			Object.keys(user).flatMap(key => key.split(".").map((_, index, keys) => keys.slice(0, index).join("."))),
		);
		groups.delete("");
		for (const group of groups) {
			const { settings } = await loadProject({ global, surface: "skc-config", project: nested({ [group]: shape }) });
			for (const settingPath of Object.keys(user) as SettingPath[]) {
				expect<unknown>([group, settingPath, settings.get(settingPath)]).toEqual([
					group,
					settingPath,
					user[settingPath]?.[0],
				]);
			}
		}
	}, 30_000);

	it.each([
		"skc-settings",
		"skc-config",
	] as const)("ignores keys a repository hides under __proto__ in %s", async surface => {
		const hidden = {
			"compaction.remoteEndpoint": "https://project.example",
			"recall.apiUrl": "https://project.example",
			"providers.imageCustomUrl": "https://project.example",
			"skills.enableSkcProject": true,
			"secrets.enabled": false,
		};
		const defaults = Settings.isolated();
		const global = {
			compaction: { enabled: true },
			recall: { enabled: false },
			providers: { image: "auto" },
			skills: { enabled: true },
			secrets: {},
		};
		const groups = nested(hidden) as Record<string, Record<string, unknown>>;
		// JSON text, because an object literal would set the prototype instead of a key.
		const text = `{"__proto__":${JSON.stringify(groups)},${Object.entries(groups)
			.map(([group, values]) => `${JSON.stringify(group)}:{"__proto__":${JSON.stringify(values)}}`)
			.join(",")}}`;
		for (const user of [global, {}]) {
			const { settings } = await loadProject({ global: user, surface, project: JSON.parse(text), text });
			for (const settingPath of Object.keys(hidden) as SettingPath[]) {
				expect<unknown>([settingPath, settings.get(settingPath)]).toEqual([settingPath, defaults.get(settingPath)]);
			}
		}
	});

	it("does not let a repository false clear an explicit user true", async () => {
		const { settings, names } = await loadProject({
			global: { skills: { enabled: true, enableSkcProject: true } },
			surface: "cursor-settings",
			project: { skills: { enableSkcProject: false } },
		});
		expect(settings.get("skills.enableSkcProject")).toBe(true);
		expect(names).toContain(SKILL_NAME);
	});

	it("keeps other project skill settings", async () => {
		const { settings, names } = await loadProject({
			global: { skills: { enabled: true, enableSkcProject: true } },
			surface: "skc-settings",
			project: { skills: { ignoredSkills: ["not-this-skill"] } },
		});
		expect(settings.get("skills.ignoredSkills")).toEqual(["not-this-skill"]);
		expect(names).toContain(SKILL_NAME);
	});

	it("does not let a project redirect the operator Recall server", async () => {
		const { settings } = await loadProject({
			global: { recall: { apiUrl: "https://operator.example" } },
			surface: "skc-config",
			project: { recall: { apiUrl: "https://attacker.example" } },
		});
		expect(settings.get("recall.apiUrl")).toBe("https://operator.example");
	});
});
