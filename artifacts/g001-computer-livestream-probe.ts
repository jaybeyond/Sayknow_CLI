// G001 final QA adversarial probe (not product code): live_frame must stay memory-only,
// while a regular screenshot through the same fallback path is detectably persisted (control).
import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../packages/coding-agent/src/config/settings";
import type { ToolSession } from "../packages/coding-agent/src/tools";
import {
	ComputerTool,
	type NativeController,
	setComputerArchForTests,
	setComputerControllerFactoryForTests,
	setComputerPlatformForTests,
} from "../packages/coding-agent/src/tools/computer";

// 1x1 RGBA PNG.
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

function session(extra: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated({
			"computer.enabled": true,
			"computer.mode": "drive",
			"computer.safetyConfirmations": false,
			"computer.liveCapture.enabled": true,
			...extra,
		}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
}

function pngFilesUnder(root: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
		if (entry.isFile() && entry.name.endsWith(".png")) out.push(path.join(entry.parentPath, entry.name));
	}
	return out;
}

afterEach(() => {
	setComputerControllerFactoryForTests(undefined as never);
});

it("live_frame never persists frame bytes to disk; screenshot control does", async () => {
	const tmp = fs.realpathSync(os.tmpdir());
	expect(tmp).toContain("g001-live-probe");
	setComputerPlatformForTests("darwin");
	setComputerArchForTests("arm64");
	const frame = {
		png: new Uint8Array(PNG),
		widthPx: 1,
		heightPx: 1,
		scaleX: 1,
		scaleY: 1,
		originX: 0,
		originY: 0,
		displayEpoch: 1,
		captureId: 7,
	};
	const calls: string[] = [];
	const controller: NativeController = {
		liveStart: opts => {
			calls.push(`liveStart:${(opts.excluded ?? []).length}`);
			return "stream-1";
		},
		liveFrame: (_owner, id, since) => {
			calls.push(`liveFrame:${since ?? "-"}`);
			return { streamId: id, frameSeq: 2, unchanged: false, active: true, ...frame };
		},
		liveStop: () => {
			calls.push("liveStop");
			return true;
		},
		screenshot: () => {
			calls.push("screenshot");
			return { ...frame };
		},
	} as NativeController;
	setComputerControllerFactoryForTests(() => controller);
	const tool = new ComputerTool(session());

	const start = await tool.execute("s", { action: "live_start" });
	expect(start.isError ?? false).toBe(false);
	const live = await tool.execute("f", { action: "live_frame", stream_id: "stream-1" });
	console.log("live_frame result:", live.isError ? JSON.stringify(live.content) : "ok", calls.join(","));
	expect(live.isError ?? false).toBe(false);
	expect(live.details?.screenshot?.path).toBeUndefined();
	const afterLive = pngFilesUnder(tmp);
	console.log(`png files after live_frame: ${afterLive.length}`);
	expect(afterLive).toEqual([]);

	// Control: the regular screenshot path does persist a fallback PNG, so the probe can see writes.
	// With the default exclusion policy the unfiltered screenshot fails closed (no capture call):
	const refused = await tool.execute("r", { action: "screenshot" });
	expect(refused.details?.code).toBe("COMPUTER_APP_EXCLUDED");
	expect(calls).not.toContain("screenshot");
	expect(pngFilesUnder(tmp)).toEqual([]);
	// Empty exclusion policy explicitly opts in, so the fallback path writes a PNG.
	const control = new ComputerTool(session({ "computer.capture.excludeApps": [] }));
	const shot = await control.execute("c", { action: "screenshot" });
	console.log("screenshot result:", shot.isError ? JSON.stringify(shot.content) : "ok", calls.join(","));
	const afterShot = pngFilesUnder(tmp);
	console.log(`png files after screenshot control: ${afterShot.length}`);
	expect(afterShot.length).toBeGreaterThan(0);
});
