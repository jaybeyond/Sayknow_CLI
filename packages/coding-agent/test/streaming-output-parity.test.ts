import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { sanitizeText } from "@sayknow-cli/utils";
import {
	BoundedChunkAccumulator,
	OutputSink,
	runWithOutputRedaction,
	TailBuffer,
	truncateTailBytes,
} from "../src/session/streaming-output";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "streaming-output-parity-"));
	tempDirs.push(dir);
	return dir;
}

function byteLen(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("TailBuffer amortized chunk-queue parity", () => {
	test("matches whole-string truncateTailBytes oracle across multi-byte UTF-8 and 2x high-water crossings", () => {
		const pattern = ["a", "é", "界", "한", "😀", "🚀", "\n", "xyz"];
		const chunks: string[] = [];
		for (let i = 0; i < 600; i++) {
			chunks.push(pattern[i % pattern.length]! + pattern[(i * 3 + 1) % pattern.length]!);
		}
		// Mix in a dominant chunk and an oversized chunk (> 2x budget) mid-stream.
		chunks.splice(250, 0, "界".repeat(40));
		chunks.splice(420, 0, "🚀".repeat(60));

		for (const budget of [0, 1, 3, 4, 7, 16, 48, 99, 256]) {
			const tail = new TailBuffer(budget);
			let oracleStream = "";
			for (let i = 0; i < chunks.length; i++) {
				const chunk = chunks[i]!;
				tail.append(chunk);
				oracleStream += chunk;
				if (i % 37 === 0) {
					const expected = truncateTailBytes(oracleStream, budget);
					expect(tail.text()).toBe(expected.text);
					expect(tail.bytes()).toBe(expected.bytes);
				}
			}
			const finalExpected = truncateTailBytes(oracleStream, budget);
			expect(tail.text()).toBe(finalExpected.text);
			expect(tail.bytes()).toBe(finalExpected.bytes);
		}
	});

	test("handles split UTF-16 surrogates across append boundaries with accurate UTF-8 byte counts", () => {
		for (const budget of [0, 1, 3, 4, 5, 6, 12]) {
			const tail = new TailBuffer(budget);
			tail.append("a");
			tail.append("\uD83D");
			tail.append("\uDE00");
			tail.append("界");
			const expected = truncateTailBytes("a😀界", budget);
			expect(tail.text()).toBe(expected.text);
			expect(tail.bytes()).toBe(expected.bytes);
			expect(byteLen(tail.text())).toBe(tail.bytes());
		}
	});
});

describe("OutputSink amortized sink differential parity", () => {
	test("multi-chunk multi-byte UTF-8 stream matches single-push baseline across spill and head+tail elision", async () => {
		const rawUnits = ["alpha-", "é", "界", "한", "😀", "\n", "beta-", "🚀", "\r\n", "gamma\n"];
		const chunks: string[] = [];
		for (let i = 0; i < 450; i++) {
			chunks.push(rawUnits[i % rawUnits.length]! + String(i % 10));
		}
		const fullRaw = chunks.join("");

		const configs = [
			{ spillThreshold: 64, headBytes: 0 },
			{ spillThreshold: 65, headBytes: 0 },
			{ spillThreshold: 64, headBytes: 31 },
			{ spillThreshold: 128, headBytes: 63 },
			{ spillThreshold: 512, headBytes: 127 },
		];

		for (const cfg of configs) {
			const chunkedSink = new OutputSink(cfg);
			for (const chunk of chunks) {
				chunkedSink.push(chunk);
			}
			const chunkedSummary = await chunkedSink.dump("done");

			const singleSink = new OutputSink(cfg);
			singleSink.push(fullRaw);
			const singleSummary = await singleSink.dump("done");

			expect(chunkedSummary).toEqual(singleSummary);
			expect(chunkedSummary.totalBytes).toBe(byteLen(fullRaw));
			expect(chunkedSummary.output).not.toContain("\uFFFD");
		}
	});

	test("preserves raw \\r\\n and \\r in artifact while visible summary matches sanitized stream", async () => {
		const dir = await makeTempDir();
		const chunkedPath = path.join(dir, "chunked.log");
		const singlePath = path.join(dir, "single.log");
		const chunks = [
			"step 1\r\n",
			"progress 10%\rprogress 20%\rprogress 100%\r\n",
			"\x1b[32mok\x1b[0m\r\n",
			...Array.from({ length: 120 }, (_, i) => `row-${i}-é界\r\n`),
		];
		const fullRaw = chunks.join("");
		const fullSanitized = sanitizeText(fullRaw);

		const chunkedSink = new OutputSink({
			artifactPath: chunkedPath,
			artifactId: "art-parity",
			spillThreshold: 128,
			headBytes: 32,
			artifactMaxBytes: 1024 * 1024,
		});
		for (const chunk of chunks) {
			chunkedSink.push(chunk);
		}
		const chunkedSummary = await chunkedSink.dump();

		const singleSink = new OutputSink({
			artifactPath: singlePath,
			artifactId: "art-parity",
			spillThreshold: 128,
			headBytes: 32,
			artifactMaxBytes: 1024 * 1024,
		});
		singleSink.push(fullRaw);
		const singleSummary = await singleSink.dump();

		expect(chunkedSummary).toEqual(singleSummary);
		expect(await fs.readFile(chunkedPath, "utf8")).toBe(fullRaw);
		expect(await fs.readFile(singlePath, "utf8")).toBe(fullRaw);
		expect(chunkedSummary.totalBytes).toBe(byteLen(fullRaw));
		expect(chunkedSummary.totalBytes).toBeGreaterThan(byteLen(fullSanitized));
		expect(chunkedSummary.output).not.toContain("\r");
	});

	test("handles 20,000 small chunks and UTF-8 artifact cap boundary cleanly", async () => {
		const dir = await makeTempDir();
		const artifactPath = path.join(dir, "20k.log");
		const unit = `${"a".repeat(240)}0123456789\n`; // 251 bytes
		const chunkCount = 20_000;

		const sink = new OutputSink({
			artifactPath,
			artifactId: "art-20k",
			spillThreshold: 50 * 1024,
			artifactMaxBytes: 10 * 1024 * 1024,
		});
		for (let i = 0; i < chunkCount; i++) {
			sink.push(unit);
		}
		const summary = await sink.dump();

		expect(summary.truncated).toBe(true);
		expect(summary.totalBytes).toBe(chunkCount * 251);
		expect(summary.totalLines).toBe(chunkCount + 1);
		expect(summary.outputBytes).toBe(byteLen(summary.output));
		expect(summary.output).toBe(truncateTailBytes(unit.repeat(chunkCount), 50 * 1024).text);
		expect(summary.artifactId).toBe("art-20k");
		expect((await fs.readFile(artifactPath, "utf8")).length).toBe(chunkCount * 251);

		const cappedPath = path.join(dir, "capped.log");
		const cappedSink = new OutputSink({
			artifactPath: cappedPath,
			artifactId: "art-cap",
			spillThreshold: 8,
			artifactMaxBytes: 10, // "abcd" (4B) + "😀" (4B) = 8B; "🚀xy" (6B) cannot fit leading 4B emoji -> omitted 6B
		});
		for (const part of ["ab", "cd", "😀", "🚀xy"]) {
			cappedSink.push(part);
		}
		const cappedSummary = await cappedSink.dump();

		expect(await fs.readFile(cappedPath, "utf8")).toContain("abcd😀");
		expect(cappedSummary.artifactId).toBe("art-cap");
		expect(cappedSummary.artifactTruncatedBytes).toBe(6);
		expect(cappedSummary.output).toBe(truncateTailBytes("abcd😀🚀xy", 8).text);
		expect(cappedSummary.outputBytes).toBe(6);
		expect(cappedSummary.truncated).toBe(true);
	});

	test("non-terminal dump before spill followed by post-dump overflow retains cumulative artifact content", async () => {
		const dir = await makeTempDir();
		const artifactPath = path.join(dir, "cumulative.log");
		const sink = new OutputSink({
			artifactPath,
			artifactId: "cumulative-pub",
			spillThreshold: 16,
		});
		sink.push("first-");
		const first = await sink.dump();
		expect(first.artifactId).toBeUndefined();
		expect(first.truncated).toBe(false);

		for (let i = 0; i < 10; i++) {
			sink.push(`chunk-${i}-`);
		}
		const second = await sink.dump();
		expect(second.truncated).toBe(true);
		expect(second.artifactId).toBe("cumulative-pub");
		expect(await fs.readFile(artifactPath, "utf8")).toBe(
			`first-${Array.from({ length: 10 }, (_, i) => `chunk-${i}-`).join("")}`,
		);
	});

	test("#retractColumnSuffix matches monolithic baseline when tail queue exceeded spillThreshold before retraction", async () => {
		const secret = `secret_prefix\n${"S".repeat(60)}`;
		const chunks = [
			`${"A".repeat(40)}\n`,
			`${"B".repeat(40)}\n`,
			`${"C".repeat(20)}secret_prefix\n`,
			`${"S".repeat(60)}${"Z".repeat(40)}`,
		];
		const whole = chunks.join("");

		for (const cfg of [
			{ maxColumns: 70, spillThreshold: 50, headBytes: 0 },
			{ maxColumns: 70, spillThreshold: 50, headBytes: 20 },
			{ maxColumns: 70, spillThreshold: 30, headBytes: 15 },
		]) {
			const chunkedSummary = await runWithOutputRedaction([secret], async () => {
				const sink = new OutputSink(cfg);
				for (const chunk of chunks) {
					sink.push(chunk);
				}
				return sink.dump();
			});
			const singleSummary = await runWithOutputRedaction([secret], async () => {
				const sink = new OutputSink(cfg);
				sink.push(whole);
				return sink.dump();
			});

			expect(chunkedSummary).toEqual(singleSummary);
			expect(chunkedSummary.output).not.toContain("secret_prefix");
		}
	});

	test("replace() resets amortized oversized tail cleanly with and without headBytes", async () => {
		const sink = new OutputSink({ spillThreshold: 12, headBytes: 6 });
		for (let i = 0; i < 20; i++) {
			sink.push(`noise-${i}-😀\n`);
		}
		// Tail queue may currently exceed spillThreshold (< 2x); replace must discard and re-trim accurately.
		sink.replace("HEAD界界界MIDDLE🚀TAIL");
		const afterReplace = await sink.dump();
		const expectedReplace = new OutputSink({ spillThreshold: 12, headBytes: 6 });
		expectedReplace.replace("HEAD界界界MIDDLE🚀TAIL");
		expect(afterReplace).toEqual(await expectedReplace.dump());

		// Subsequent pushes append to tail without stale counters or truncated state carrying over.
		const shortSink = new OutputSink({ spillThreshold: 20, headBytes: 8 });
		for (let i = 0; i < 30; i++) {
			shortSink.push(`overflow-${i}\n`);
		}
		shortSink.replace("ok");
		shortSink.push("-tail");
		const shortDump = await shortSink.dump();
		expect(shortDump.output).toBe("ok-tail");
		expect(shortDump.truncated).toBe(false);
		expect(shortDump.totalBytes).toBe(7);
		expect(shortDump.outputBytes).toBe(7);
		expect(shortDump.totalLines).toBe(1);
	});

	test("file-backed artifactPath preserves raw \\r\\n and exact cap truncation across amortized tail", async () => {
		const dir = await makeTempDir();
		const artifactPath = path.join(dir, "parity.log");
		const chunks = Array.from({ length: 50 }, (_, i) => `line-${i}-é\r\n`);
		const sink = new OutputSink({
			artifactPath,
			artifactId: "file-parity",
			spillThreshold: 32,
			headBytes: 16,
			artifactMaxBytes: 120,
		});
		for (const chunk of chunks) {
			sink.push(chunk);
		}
		const summary = await sink.dump();
		const artifactContent = await fs.readFile(artifactPath, "utf8");

		const rawJoined = chunks.join("");
		expect(summary.artifactId).toBe("file-parity");
		expect(summary.truncated).toBe(true);
		expect(summary.totalBytes).toBe(byteLen(rawJoined));
		expect(summary.totalLines).toBe(chunks.length + 1);
		expect(summary.artifactTruncatedBytes).toBeGreaterThan(0);
		expect(artifactContent).toContain("[artifact truncated after");
		expect(artifactContent).toContain("\r\n");
		expect(summary.output).not.toContain("\r");
	});
});

describe("BoundedChunkAccumulator", () => {
	test("caps retained fragment references across 100,000 tiny chunks while preserving exact content", () => {
		const acc = new BoundedChunkAccumulator();
		expect(acc.retainedChunkCount).toBe(0);
		expect(acc.consume()).toBe("");

		const single = new BoundedChunkAccumulator();
		single.push("solo");
		expect(single.retainedChunkCount).toBe(1);
		expect(single.consume()).toBe("solo");
		expect(single.retainedChunkCount).toBe(0);

		const units = ["a", "b", "c", "가", "😀", "\n"];
		let expected = "";
		let maxRetained = 0;
		for (let i = 0; i < 100_000; i++) {
			const unit = units[i % units.length]!;
			acc.push("");
			acc.push(unit);
			expected += unit;
			maxRetained = Math.max(maxRetained, acc.retainedChunkCount);
		}
		expect(maxRetained).toBeLessThanOrEqual(80);
		expect(acc.consume()).toBe(expected);
		expect(acc.retainedChunkCount).toBe(0);
	});
});
