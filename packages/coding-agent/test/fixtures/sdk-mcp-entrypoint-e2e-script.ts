// Entrypoint-level proof: `skc mcp-serve sdk` speaks JSON-RPC over stdio and its
// session control reaches a recorded SDK WebSocket (no coordinator paths).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// fixtures/ -> test/ -> package root (packages/coding-agent)
const packageRoot = path.resolve(import.meta.dir, "..", "..");
const cliEntry = path.join(packageRoot, "src", "cli.ts");

const repo = await mkdtemp(path.join(tmpdir(), "mcp-sdk-e2e-"));
const received: string[] = [];
let server: Bun.Server<{ t: string }> | undefined;
let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;

// The child exits ~1s after stdin EOF on an idle machine; the budget absorbs a
// loaded CI runner while staying well inside the outer test's 60s limit.
const CHILD_EXIT_BUDGET_MS = 30_000;

// Resolve with "timeout" after `ms`, clearing the timer either way. A bare
// `Bun.sleep` in a race keeps this script alive until it fires even when the
// other side already won.
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
	const timeout = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => timeout.resolve("timeout"), ms);
	try {
		return await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

// Accumulate a pipe as it streams, so a hung child still yields what it wrote.
async function drain(stream: ReadableStream<Uint8Array>, sink: { text: string }): Promise<void> {
	const decoder = new TextDecoder();
	for await (const chunk of stream) sink.text += decoder.decode(chunk, { stream: true });
	sink.text += decoder.decode();
}

const cleanup = async () => {
	if (child) {
		try {
			child.kill("SIGKILL");
		} catch {
			// already exited
		}
		await settleWithin(child.exited, 2_000);
		child = undefined;
	}
	if (server) {
		try {
			server.stop(true);
		} catch {
			// ignore
		}
		server = undefined;
	}
	await rm(repo, { recursive: true, force: true });
};

try {
	server = Bun.serve<{ t: string }>({
		port: 0,
		fetch(req, srv) {
			if (srv.upgrade(req, { data: { t: "x" } })) return undefined;
			return new Response("nf", { status: 404 });
		},
		websocket: {
			open(ws) {
				ws.send(JSON.stringify({ type: "server_hello", protocolVersion: 3, connectionId: "e2e" }));
			},
			message(ws, raw) {
				const frame = JSON.parse(String(raw)) as Record<string, unknown>;
				received.push(String(frame.type));
				if (frame.type === "query_request")
					ws.send(
						JSON.stringify({
							type: "query_response",
							id: frame.id,
							ok: true,
							page: { items: [{ sessionId: "s1" }], complete: true, revision: "1" },
						}),
					);
			},
		},
	});
	await mkdir(path.join(repo, ".skc", "state", "sdk"), { recursive: true });
	await writeFile(
		path.join(repo, ".skc", "state", "sdk", "s1.json"),
		JSON.stringify({ url: `ws://127.0.0.1:${server.port}`, token: "tok" }),
	);

	// Default: package source under test (CI monorepo with natives).
	// Override with SKC_MCP_E2E_BIN for local machines lacking matching natives.
	const explicitBin = process.env.SKC_MCP_E2E_BIN?.trim();
	const spawnCmd =
		explicitBin && explicitBin.length > 0
			? [explicitBin, "mcp-serve", "sdk"]
			: ["bun", "run", cliEntry, "mcp-serve", "sdk"];
	const proc = Bun.spawn(spawnCmd, {
		cwd: repo,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	child = proc;
	proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
	proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
	proc.stdin.write(
		`${JSON.stringify({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: "search", arguments: { query: "skc_session_query" } },
		})}\n`,
	);
	proc.stdin.write(
		`${JSON.stringify({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "execute",
				arguments: {
					code: `const r = await skc.tools.skc_session_query({ sessionId: "s1", query: "session.metadata" }); return r.text;`,
				},
			},
		})}\n`,
	);
	proc.stdin.write(
		`${JSON.stringify({
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: {
				name: "execute",
				arguments: {
					code: `const r = await skc.tools.skc_session_global({ operation: "session.get_endpoint" }); return r.text;`,
				},
			},
		})}\n`,
	);
	await proc.stdin.end();

	// Bound every wait. A child that ignores stdin EOF is SIGKILLed, and pipe
	// reads are bounded too: a SIGTERMed child that kept running, or a
	// descendant still holding the pipe, previously parked this script on an
	// unbounded read until the outer test's 60s timeout swallowed all output.
	const stdout = { text: "" };
	const stderr = { text: "" };
	const drained = Promise.all([drain(proc.stdout, stdout), drain(proc.stderr, stderr)]);
	const exitCode = await settleWithin(proc.exited, CHILD_EXIT_BUDGET_MS);
	if (exitCode === "timeout") {
		proc.kill("SIGKILL");
		await settleWithin(drained, 2_000);
		throw new Error(
			`mcp-serve sdk did not exit within ${CHILD_EXIT_BUDGET_MS / 1000}s after stdin EOF; killed\nstdout:\n${stdout.text}\nstderr:\n${stderr.text}`,
		);
	}
	if ((await settleWithin(drained, 5_000)) === "timeout") {
		throw new Error(
			`mcp-serve sdk exited ${exitCode} but its pipes stayed open (a descendant holds them)\nstdout:\n${stdout.text}\nstderr:\n${stderr.text}`,
		);
	}
	const out = stdout.text;
	if (exitCode !== 0) {
		throw new Error(`mcp-serve sdk exited ${exitCode}\nstdout:\n${out}\nstderr:\n${stderr.text}`);
	}

	const lines = out
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(l => JSON.parse(l));
	const byId = Object.fromEntries(lines.map(l => [l.id, l]));
	if (byId[1]?.result?.serverInfo?.name !== "skc-sdk-mcp") throw new Error(`initialize failed: ${out}`);
	const toolNames = (byId[2]?.result?.tools ?? []).map((t: { name: string }) => t.name);
	if (JSON.stringify(toolNames) !== JSON.stringify(["search", "execute"]))
		throw new Error(`tools/list failed: ${JSON.stringify(toolNames)}`);
	const searchResult = JSON.parse(byId[5].result.content[0].text);
	if (!searchResult.tools?.some((t: { name: string }) => t.name === "skc_session_query"))
		throw new Error("search did not surface skc_session_query");
	const queryText = JSON.parse(byId[3].result.content[0].text);
	if (queryText.page?.items?.[0]?.sessionId !== "s1")
		throw new Error(`query did not reach the SDK socket: ${JSON.stringify(queryText)}`);
	if (!received.includes("query_request")) throw new Error("no frame reached the recorded WS");
	const g02 = JSON.parse(byId[4].result.content[0].text);
	if (g02.ok !== false || !String(g02.error?.code ?? "").includes("endpoint_credential"))
		throw new Error(`G02 not rejected: ${JSON.stringify(g02)}`);
	console.log("MCP-SDK-E2E-OK frames:", received.join(","));
} catch (error) {
	await cleanup();
	throw error;
}
await cleanup();
