import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";

function describeBash(restriction: Pick<ToolSession, "bashAllowedPrefixes" | "bashRestrictionProfile"> = {}): string {
	const session = {
		cwd: process.cwd(),
		...restriction,
		settings: { get: () => undefined },
	} as unknown as ToolSession;
	return new BashTool(session).description;
}

/** Compiles only; nothing runs and no app is addressed. */
function compiles(source: string): boolean {
	const output = path.join(os.tmpdir(), `skc-applescript-${process.pid}.scpt`);
	try {
		return Bun.spawnSync(["/usr/bin/osacompile", "-o", output, "-"], { stdin: Buffer.from(source) }).exitCode === 0;
	} finally {
		fs.rmSync(output, { force: true });
	}
}

describe("bash AppleScript guidance", () => {
	it("is shown on macOS only, and never to a restricted bash", () => {
		expect(describeBash().includes("<applescript>")).toBe(process.platform === "darwin");
		expect(describeBash({ bashAllowedPrefixes: ["skc state"] })).not.toContain("<applescript>");
		expect(describeBash({ bashRestrictionProfile: "read-only" })).not.toContain("<applescript>");
	});

	it.if(process.platform === "darwin")("names words that really are reserved and variables that really work", () => {
		const rule = describeBash()
			.split("\n")
			.find(line => line.startsWith("- Name variables"));
		const [good, reserved] = (rule ?? "").split("Many single words");
		const words = (part = "") => [...part.matchAll(/`(\w+)`/g)].map(match => match[1]);
		expect(words(good).length).toBeGreaterThan(0);
		expect(words(reserved).length).toBeGreaterThan(0);
		expect(words(good).filter(word => !compiles(`set ${word} to 1\n`))).toEqual([]);
		expect(words(reserved).filter(word => compiles(`set ${word} to 1\n`))).toEqual([]);
	});
});
