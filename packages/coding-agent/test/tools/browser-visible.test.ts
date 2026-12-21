import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { BrowserTool } from "../../src/tools/browser";
import { type BrowserComputerAdapter, setBrowserComputerAdapterForTests } from "../../src/tools/computer/runtime";

function createSession(overrides: Record<string, unknown> = {}): ToolSession {
	const settings = Settings.isolated({
		"computer.enabled": true,
		"browser.headless": true,
		...overrides,
	});
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
}

describe("browser headed PID registration, connected gate, and source invariants (R7-R10)", () => {
	afterEach(() => {
		setBrowserComputerAdapterForTests(undefined);
	});

	it("criterion 43 (connected): browserGate(undefined) runs before acquireBrowser and blocks open when out of scope or suspended", async () => {
		const gateCalls: Array<string | undefined> = [];
		const adapter: BrowserComputerAdapter = {
			registerBrowserPid: () => "breg-1",
			unregisterBrowserPid: () => true,
			browserGate: id => {
				gateCalls.push(id);
				throw new Error("COMPUTER_OUT_OF_SCOPE: Target is outside the active display scope.");
			},
			isSuspended: () => false,
			activeScopedDisplay: () => ({
				index: 1,
				uuid: "uuid-left",
				displayId: 10,
				originX: -1920,
				originY: 0,
				widthPt: 1920,
				heightPt: 1080,
				widthPx: 1920,
				heightPx: 1080,
				scaleX: 1,
				scaleY: 1,
				main: false,
				builtin: false,
				mirrored: false,
				position: "left",
			}),
		};
		setBrowserComputerAdapterForTests(adapter);

		const tool = new BrowserTool(createSession());
		// Non-existent localhost port proves acquireBrowser / waitForCdp is NEVER reached.
		await expect(
			tool.execute("b1", {
				action: "open",
				name: "conn-test",
				app: { cdp_url: "http://127.0.0.1:1" },
			}),
		).rejects.toThrow(/COMPUTER_OUT_OF_SCOPE/);
		expect(gateCalls).toEqual([undefined]);

		// close never calls browserGate.
		const closeRes = await tool.execute("b2", { action: "close", name: "conn-test" });
		expect(closeRes.isError).not.toBe(true);
		expect(gateCalls).toEqual([undefined]);
	});

	it("criterion 46: registerBrowserPid, unregisterBrowserPid, and browserGate appear ONLY in runtime.ts, browser/registry.ts, and browser.ts", () => {
		const srcRoot = path.resolve(import.meta.dir, "../../src");
		const allowed = new Set([
			path.join(srcRoot, "tools/computer/runtime.ts"),
			path.join(srcRoot, "tools/browser/registry.ts"),
			path.join(srcRoot, "tools/browser.ts"),
		]);
		const forbiddenTokens = ["registerBrowserPid", "unregisterBrowserPid", "browserGate"];
		const violations: string[] = [];

		function walk(dir: string): void {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					walk(full);
				} else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
					const content = fs.readFileSync(full, "utf8");
					for (const token of forbiddenTokens) {
						if (content.includes(token) && !allowed.has(full)) {
							violations.push(`${path.relative(srcRoot, full)} references ${token}`);
						}
					}
				}
			}
		}

		walk(srcRoot);
		expect(violations).toEqual([]);

		// Existing holdBrowser / releaseBrowser remain intact in registry.ts.
		const registrySrc = fs.readFileSync(path.join(srcRoot, "tools/browser/registry.ts"), "utf8");
		expect(registrySrc).toContain("export function holdBrowser(handle: BrowserHandle): void");
		expect(registrySrc).toContain("export async function releaseBrowser(handle: BrowserHandle");
	});
});
