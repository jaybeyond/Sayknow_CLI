import { expect, test } from "bun:test";
import path from "node:path";

const packageRoot = path.resolve(import.meta.dir, "..");
const script = path.join(packageRoot, "test", "fixtures", "sdk-mcp-entrypoint-e2e-script.ts");

// Below the 60s test timeout, so a hung script fails with its own output
// instead of a bare timeout that hides everything the child printed.
const SCRIPT_BUDGET_MS = 50_000;

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
	const timeout = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => timeout.resolve("timeout"), ms);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

async function drain(stream: ReadableStream<Uint8Array>, sink: { text: string }): Promise<void> {
	const decoder = new TextDecoder();
	for await (const chunk of stream) sink.text += decoder.decode(chunk, { stream: true });
	sink.text += decoder.decode();
}

// The fixture script runs the SHIPPED `skc mcp-serve sdk` entrypoint as a
// subprocess, feeds it JSON-RPC over stdio, and proves that session queries
// reach a recorded SDK WebSocket while G02 endpoint-credential requests are
// rejected before any send. It exits nonzero with a thrown error otherwise.
test("skc mcp-serve sdk serves the SDK MCP adapter end-to-end", async () => {
	const child = Bun.spawn(["bun", script], { cwd: packageRoot, stdout: "pipe", stderr: "pipe" });
	const stdout = { text: "" };
	const stderr = { text: "" };
	const drained = Promise.all([drain(child.stdout, stdout), drain(child.stderr, stderr)]);
	try {
		const exitCode = await settleWithin(child.exited, SCRIPT_BUDGET_MS);
		if (exitCode === "timeout") child.kill("SIGKILL");
		await settleWithin(drained, 2_000);
		expect(exitCode, `${stdout.text}\n${stderr.text}`).toBe(0);
		expect(stdout.text).toContain("MCP-SDK-E2E-OK");
		expect(stdout.text).toContain("query_request");
	} finally {
		try {
			child.kill("SIGKILL");
		} catch {
			// already exited
		}
	}
}, 60000);
