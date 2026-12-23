import { describe, expect, it } from "bun:test";
import { Command, renderCommandHelp } from "@sayknow-cli/utils/cli";
import { dispatchSdkCommand, SdkHelp } from "../src/commands/sdk-help";

function captureStdout(fn: () => void | Promise<void>): Promise<string> {
	let output = "";
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		output += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	}) as typeof process.stdout.write;
	return Promise.resolve()
		.then(fn)
		.then(() => output)
		.finally(() => {
			process.stdout.write = original;
		});
}

describe("sdk command fast-help dispatch", () => {
	it("answers `sdk --help` and `sdk -h` from metadata without loading commands/sdk.ts", async () => {
		let loadCalls = 0;
		const loadCommand = async () => {
			loadCalls++;
			throw new Error("commands/sdk.ts must not be loaded for top-level sdk help");
		};
		const expected = await captureStdout(() => {
			renderCommandHelp("skc", "sdk", SdkHelp);
		});

		for (const flag of ["--help", "-h"]) {
			const actual = await captureStdout(async () => {
				await dispatchSdkCommand([flag], { bin: "skc", version: "0.0.0", command: "sdk" }, loadCommand);
			});
			expect(actual).toBe(expected);
		}
		expect(loadCalls).toBe(0);
	});

	it("delegates subcommand argv (including `serve --help` and internal actions) to commands/sdk.ts unchanged", async () => {
		const seenArgvs: string[][] = [];
		class StubSdk extends Command {
			async run(): Promise<void> {
				seenArgvs.push([...this.argv]);
			}
		}
		let loadCalls = 0;
		const loadCommand = async () => {
			loadCalls++;
			return StubSdk;
		};

		const forwarded = [
			["serve", "--help"],
			["serve", "--stdio"],
			["broker-internal", "--agent-dir", "/tmp/agent"],
			["broker-trampoline-internal", "--agent-dir", "/tmp/agent"],
			["session-host-internal"],
		];
		for (const argv of forwarded) {
			await dispatchSdkCommand(argv, { bin: "skc", version: "0.0.0", command: "sdk" }, loadCommand);
		}
		expect(loadCalls).toBe(forwarded.length);
		expect(seenArgvs).toEqual(forwarded);
	});
});
