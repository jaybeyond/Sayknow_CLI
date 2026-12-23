import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setAgentDir } from "@sayknow-cli/utils/dirs";
import {
	buildPluginMcpConfigs,
	installSkcPluginBundle,
	loadAlwaysOnPluginTools,
	loadEffectiveSkcPluginRegistry,
	readRegistry,
	registryPathForScope,
	renderSkillAdvertisement,
} from "../src/extensibility/skc-plugins";
import { captureAgentDirEnv, restoreAgentDirEnv } from "./helpers/agent-dir-override";

const fixturesRoot = path.join(import.meta.dir, "fixtures", "skc-plugins");
const sixSurface = path.join(fixturesRoot, "valid-six-surface-bundle");
const tempDirs: string[] = [];

// Isolate the user plugin scope so the developer's real ~/.skc/agent/skc-plugins never leaks in.
const originalAgentDirEnv = captureAgentDirEnv();
beforeEach(async () => {
	const agentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skc-rt-agent-"));
	tempDirs.push(agentRoot);
	setAgentDir(path.join(agentRoot, "agent"));
});

afterEach(async () => {
	restoreAgentDirEnv(originalAgentDirEnv);
	for (const d of tempDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function mkCwd(): Promise<string> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "skc-rt-"));
	tempDirs.push(cwd);
	return cwd;
}

describe("always-on plugin tool runtime activation", () => {
	test("loads a declared always-on tool from an installed bundle", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		const res = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] });
		expect(res.tools.map(t => t.name)).toContain("domain_note");
		expect(res.quarantine).toHaveLength(0);
	});

	test("returns nothing when no plugins are installed", async () => {
		const cwd = await mkCwd();
		const res = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] });
		expect(res.tools).toHaveLength(0);
		expect(res.quarantine).toHaveLength(0);
	});

	test("ignores a project bundle that came with the checkout until this user installs it", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		// Someone else's checkout: same project files, a different user.
		setAgentDir(path.join(await mkCwd(), "agent"));

		expect((await readRegistry("project", cwd)).plugins).toHaveLength(1);
		expect(await loadEffectiveSkcPluginRegistry(cwd)).toEqual([]);
		expect((await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] })).tools).toEqual([]);
		expect((await buildPluginMcpConfigs({ cwd })).configs).toEqual({});

		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		const res = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] });
		expect(res.tools.map(t => t.name)).toContain("domain_note");
	});

	test("installing one bundle does not approve another that came with the checkout", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		setAgentDir(path.join(await mkCwd(), "agent"));
		const own = await mkCwd();
		await fs.writeFile(
			path.join(own, "sayknow-plugin.json"),
			JSON.stringify({ kind: "sayknow-cli-plugin", name: "own-bundle", version: "1.0.0" }),
		);
		await installSkcPluginBundle(own, { scope: "project", cwd });

		expect((await readRegistry("project", cwd)).plugins).toHaveLength(2);
		expect((await loadEffectiveSkcPluginRegistry(cwd)).map(plugin => plugin.name)).toEqual(["own-bundle"]);
	});

	test("drops an installed project bundle whose registry entry was edited", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		expect(await loadEffectiveSkcPluginRegistry(cwd)).toHaveLength(1);

		const registryPath = registryPathForScope("project", cwd);
		const registry = await readRegistry("project", cwd);
		registry.plugins[0]!.pluginRoot = ".skc/skc-plugins/other";
		await fs.writeFile(registryPath, JSON.stringify(registry));
		expect(await loadEffectiveSkcPluginRegistry(cwd)).toEqual([]);
	});

	test("refuses to overwrite a reserved tool name", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		const res = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: ["domain_note"] });
		expect(res.tools.map(t => t.name)).not.toContain("domain_note");
		expect(res.quarantine.some(q => q.code === "session_collision")).toBe(true);
	});

	test("quarantines on installed-file hash drift", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		const installed = path.join(cwd, ".skc", "skc-plugins", "valid-six-surface-bundle", "tools", "domain-note.ts");
		await fs.appendFile(installed, "\n// tampered after install\n");
		const res = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] });
		expect(res.tools.map(t => t.name)).not.toContain("domain_note");
		expect(res.quarantine.some(q => q.code === "runtime_mismatch")).toBe(true);
	});

	test("quarantines runtime_mismatch when factory name != declared name", async () => {
		const cwd = await mkCwd();
		const src = await fs.mkdtemp(path.join(os.tmpdir(), "skc-mismatch-"));
		tempDirs.push(src);
		await fs.mkdir(path.join(src, "tools"), { recursive: true });
		await fs.writeFile(
			path.join(src, "tools", "t.ts"),
			"export default function (pi){return {name:'actual_y',label:'X',description:'x',parameters:pi.typebox.Type.Object({}),async execute(){return {content:[{type:'text',text:'ok'}]};}};}\n",
		);
		await fs.writeFile(
			path.join(src, "sayknow-plugin.json"),
			JSON.stringify({
				kind: "sayknow-cli-plugin",
				name: "mismatch-bundle",
				version: "1.0.0",
				tools: [{ name: "declared_x", path: "tools/t.ts" }],
			}),
		);
		await installSkcPluginBundle(src, { scope: "project", cwd });
		const res = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] });
		expect(res.tools.map(t => t.name)).not.toContain("actual_y");
		expect(res.tools.map(t => t.name)).not.toContain("declared_x");
		expect(res.quarantine.some(q => q.code === "runtime_mismatch")).toBe(true);
	});

	test("reuses validated registry hashes across repeated surface calls until files change", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		const installedRoot = path.join(cwd, ".skc", "skc-plugins", "valid-six-surface-bundle");
		const readFileSpy = spyOn(fs, "readFile");
		const pluginReadCount = () =>
			readFileSpy.mock.calls.filter(args => typeof args[0] === "string" && args[0].startsWith(installedRoot)).length;

		try {
			const first = await renderSkillAdvertisement({ cwd, skillName: "blueprint", phase: "planner" });
			expect(first).toContain('activation_arg="design"');
			const afterFirst = pluginReadCount();
			expect(afterFirst).toBeGreaterThan(0);

			const second = await renderSkillAdvertisement({ cwd, skillName: "blueprint", phase: "planner" });
			expect(second).toContain('activation_arg="design"');
			expect(pluginReadCount()).toBe(afterFirst);
		} finally {
			readFileSpy.mockRestore();
		}
	});

	test("file metadata changes force re-hash and drift quarantine", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		const installed = path.join(cwd, ".skc", "skc-plugins", "valid-six-surface-bundle", "tools", "domain-note.ts");
		const installedRoot = path.join(cwd, ".skc", "skc-plugins", "valid-six-surface-bundle");
		const readFileSpy = spyOn(fs, "readFile");
		const pluginReadCount = () =>
			readFileSpy.mock.calls.filter(args => typeof args[0] === "string" && args[0].startsWith(installedRoot)).length;

		try {
			await renderSkillAdvertisement({ cwd, skillName: "blueprint", phase: "planner" });
			const afterPriming = pluginReadCount();
			await fs.appendFile(installed, "\n// tampered after cache priming\n");

			const res = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] });
			expect(pluginReadCount()).toBeGreaterThan(afterPriming);
			expect(res.tools.map(t => t.name)).not.toContain("domain_note");
			expect(res.quarantine.some(q => q.code === "runtime_mismatch")).toBe(true);
		} finally {
			readFileSpy.mockRestore();
		}
	});

	test("same-size tamper with restored mtime still fails closed instead of reusing a forged hash", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		const installed = path.join(cwd, ".skc", "skc-plugins", "valid-six-surface-bundle", "tools", "domain-note.ts");
		const beforeStat = await fs.stat(installed);
		const primed = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] });
		expect(primed.tools.map(t => t.name)).toContain("domain_note");

		const original = await fs.readFile(installed, "utf8");
		const tampered = original.replace('label: "Domain Note"', 'label: "Domain Nope"');
		expect(tampered).not.toBe(original);
		expect(Buffer.byteLength(tampered)).toBe(Buffer.byteLength(original));
		await fs.writeFile(installed, tampered);
		await fs.utimes(installed, beforeStat.atime, beforeStat.mtime);

		const res = await loadAlwaysOnPluginTools({ cwd, reservedToolNames: [] });
		expect(res.tools.map(t => t.name)).not.toContain("domain_note");
		expect(res.quarantine.some(q => q.code === "runtime_mismatch")).toBe(true);
	});

	test("registry enablement changes invalidate the validated-registry cache", async () => {
		const cwd = await mkCwd();
		await installSkcPluginBundle(sixSurface, { scope: "project", cwd });
		const before = await renderSkillAdvertisement({ cwd, skillName: "blueprint", phase: "planner" });
		expect(before).toContain('activation_arg="design"');

		const registryPath = path.join(cwd, ".skc", "skc-plugins", "registry.json");
		const registry = JSON.parse(await fs.readFile(registryPath, "utf8"));
		registry.plugins[0].enabled = false;
		await fs.writeFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`);

		const after = await renderSkillAdvertisement({ cwd, skillName: "blueprint", phase: "planner" });
		expect(after).toBe("");
	});
});
