import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { BrowserTool } from "../../src/tools/browser";
import {
	type BrowserComputerAdapter,
	getBrowserComputerAdapter,
	setBrowserComputerAdapterForTests,
	setComputerArchForTests,
	setComputerPlatformForTests,
} from "../../src/tools/computer/runtime";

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
		setComputerPlatformForTests(undefined);
		setComputerArchForTests(undefined);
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

	it("getBrowserComputerAdapter matches isComputerCallable default-on, explicit disable, and platform rules", () => {
		setComputerPlatformForTests("darwin");
		setComputerArchForTests("arm64");
		const configured: boolean[] = [];
		const mockController = {
			configureIndicator: (enabled: boolean) => {
				configured.push(enabled);
			},
			registerBrowserPid: () => "breg-1",
			unregisterBrowserPid: () => true,
			browserGate: () => {},
		};

		// Unset computer.enabled & computer.alwaysOn -> default ON on darwin/arm64.
		const defaultSession: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		expect(getBrowserComputerAdapter(defaultSession, () => mockController)).toBeDefined();
		expect(configured).toEqual([true]);

		// Explicit computer.enabled=false wins even when computer.alwaysOn=true.
		const disabledSession: ToolSession = {
			...defaultSession,
			settings: Settings.isolated({ "computer.enabled": false, "computer.alwaysOn": true }),
		};
		expect(getBrowserComputerAdapter(disabledSession, () => mockController)).toBeUndefined();

		// Explicit computer.alwaysOn=false disables when computer.enabled is unset.
		const alwaysOffSession: ToolSession = {
			...defaultSession,
			settings: Settings.isolated({ "computer.alwaysOn": false }),
		};
		expect(getBrowserComputerAdapter(alwaysOffSession, () => mockController)).toBeUndefined();

		// Unsupported architecture (darwin/x64) disables the adapter.
		setComputerArchForTests("x64");
		expect(getBrowserComputerAdapter(defaultSession, () => mockController)).toBeUndefined();
	});
});
