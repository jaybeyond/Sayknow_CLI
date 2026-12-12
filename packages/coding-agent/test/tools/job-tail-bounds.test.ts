import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools/index";
import { JobTool } from "../../src/tools/job";

function createSession(settings: Settings): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getSessionId: () => "job-tail-bounds-session",
		getAgentId: () => "0-JobTailTest",
		allocateOutputArtifact: async () => ({}),
	} as unknown as ToolSession;
}

describe("JobTool tail cursor and output bounds", () => {
	const previousInstance = AsyncJobManager.instance();
	let manager: AsyncJobManager;
	let settings: Settings;

	beforeEach(() => {
		settings = Settings.isolated({ "async.enabled": true });
		manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
	});

	afterEach(async () => {
		await manager.dispose({ timeoutMs: 500 });
		AsyncJobManager.setInstance(previousInstance);
	});

	it("reads only incremental output when since cursor is supplied and bounds tail via max_chars", async () => {
		const finish = Promise.withResolvers<void>();
		const jobId = manager.register(
			"bash",
			"incremental-tail",
			async () => {
				await finish.promise;
				return "ok";
			},
			{ ownerId: "0-JobTailTest" },
		);
		manager.appendOutput(jobId, "first-chunk\n");

		const tool = JobTool.createIf(createSession(settings))!;
		const first = await tool.execute("call-1", { tail: [jobId] });
		const firstTail = first.details?.output?.[0];
		expect(firstTail?.text).toBe("first-chunk\n");
		const cursor = firstTail?.nextOffset ?? 0;
		expect(cursor).toBeGreaterThan(0);

		manager.appendOutput(jobId, "second-chunk\n");
		const incremental = await tool.execute("call-2", { tail: [jobId], since: cursor });
		expect(incremental.details?.output?.[0]?.text).toBe("second-chunk\n");
		expect(incremental.details?.output?.[0]?.text).not.toContain("first-chunk");

		manager.appendOutput(jobId, `${"x".repeat(500)}END_MARKER\n`);
		const bounded = await tool.execute("call-3", { tail: [jobId], max_chars: 250 });
		const boundedTail = bounded.details?.output?.[0];
		expect(boundedTail?.truncated).toBe(true);
		expect(boundedTail?.text).toContain("END_MARKER");
		expect(boundedTail?.text).toContain("earlier characters omitted");
		expect(boundedTail?.text.length).toBeLessThan(400);

		finish.resolve();
		await manager.waitForAll();
	});

	it("truncates oversized completed job resultText with head and tail", async () => {
		const oversized = `HEAD_MARKER-${"z".repeat(20_000)}-TAIL_MARKER`;
		const jobId = manager.register("bash", "verbose-build", async () => oversized, { ownerId: "0-JobTailTest" });
		await manager.waitForAll();

		const tool = JobTool.createIf(createSession(settings))!;
		const listed = await tool.execute("call-list", { list: true });
		const text = listed.content[0]?.type === "text" ? listed.content[0].text : "";
		expect(text).toContain("HEAD_MARKER");
		expect(text).toContain("TAIL_MARKER");
		expect(text).toContain("characters omitted");
		expect(text.length).toBeLessThan(6_000);
		expect(listed.details?.jobs[0]?.id).toBe(jobId);
	});

	it("does not re-dump completed resultText on incremental tail with since and preserves emoji boundaries and byte startOffset", async () => {
		const emojiBody = `${"🚀".repeat(2_800)}TAIL_END\n`;
		const finish = Promise.withResolvers<void>();
		const jobId = manager.register(
			"bash",
			"emoji-completed",
			async () => {
				await finish.promise;
				return emojiBody;
			},
			{ ownerId: "0-JobTailTest" },
		);
		manager.appendOutput(jobId, emojiBody);
		finish.resolve();
		await manager.waitForAll();

		const tool = JobTool.createIf(createSession(settings))!;
		const bounded = await tool.execute("call-emoji-tail", { tail: [jobId], max_chars: 201 });
		const boundedTail = bounded.details?.output?.[0];
		expect(boundedTail?.truncated).toBe(true);
		expect((boundedTail?.text ?? "").length).toBeLessThanOrEqual(201);
		// Must not split surrogate pairs (round-tripping through UTF-8 must not introduce U+FFFD).
		expect(Buffer.from(boundedTail?.text ?? "", "utf8").toString("utf8")).toBe(boundedTail?.text ?? "");
		expect(boundedTail?.text).not.toContain("\uFFFD");
		expect(boundedTail?.text).toContain("TAIL_END");

		// Strict max_chars: 200 cap must include the omission banner itself.
		const strictBounded = await tool.execute("call-strict-200", { tail: [jobId], max_chars: 200 });
		const strictTail = strictBounded.details?.output?.[0];
		expect(strictTail?.truncated).toBe(true);
		expect((strictTail?.text ?? "").length).toBeLessThanOrEqual(200);
		expect(strictTail?.text).toContain("TAIL_END");

		// startOffset must match the actual byte offset where the kept preview starts.
		const keptAfterBanner = (boundedTail?.text ?? "").split("\n").slice(1).join("\n");
		const totalBytes = Buffer.byteLength(emojiBody, "utf8");
		const keptBytes = Buffer.byteLength(keptAfterBanner, "utf8");
		expect(boundedTail?.startOffset).toBe(totalBytes - keptBytes);
		expect(boundedTail?.nextOffset).toBe(totalBytes);

		// Incremental poll at the final cursor must stay tiny and NOT re-emit the 11KB completed resultText.
		const emptyDelta = await tool.execute("call-empty-delta", {
			tail: [jobId],
			since: boundedTail?.nextOffset,
			max_chars: 200,
		});
		const emptyText = emptyDelta.content[0]?.type === "text" ? emptyDelta.content[0].text : "";
		expect(emptyDelta.details?.output?.[0]?.text).toBe("");
		expect(emptyText).toContain(`no new output since byte ${totalBytes}`);
		expect(emptyText.length).toBeLessThan(400);
	});

	it("keeps automatic completion delivery active when tail omits completed resultText", async () => {
		await manager.dispose({ timeoutMs: 500 });
		const delivered: string[] = [];
		manager = new AsyncJobManager({
			onJobComplete: async jobId => {
				delivered.push(jobId);
			},
		});
		AsyncJobManager.setInstance(manager);

		const finishControl = Promise.withResolvers<void>();
		const finishTailed = Promise.withResolvers<void>();
		const controlId = manager.register(
			"bash",
			"control-job",
			async () => {
				await finishControl.promise;
				return "FINAL_RESULT_PAYLOAD";
			},
			{ ownerId: "0-JobTailTest" },
		);
		const tailedId = manager.register(
			"bash",
			"tailed-job",
			async () => {
				await finishTailed.promise;
				return "FINAL_RESULT_PAYLOAD";
			},
			{ ownerId: "0-JobTailTest" },
		);
		manager.appendOutput(tailedId, "partial-stdout\n");

		// Pause automatic delivery by watching both jobs, settle both, then tail only tailedId
		// before unwatching so we observe whether tail suppressed tailedId's completion delivery.
		manager.watchJobs([controlId, tailedId]);
		finishControl.resolve();
		finishTailed.resolve();
		await manager.waitForAll();

		const tool = JobTool.createIf(createSession(settings))!;
		const tailRes = await tool.execute("call-tail-completed", { tail: [tailedId] });
		const tailText = tailRes.content[0]?.type === "text" ? tailRes.content[0].text : "";
		expect(tailText).not.toContain("FINAL_RESULT_PAYLOAD");

		manager.unwatchJobs([controlId, tailedId]);
		expect(manager.isDeliverySuppressed(tailedId)).toBe(false);
		expect(manager.isDeliverySuppressed(controlId)).toBe(false);
		await Bun.sleep(20);
		expect(delivered).toContain(controlId);
		expect(delivered).toContain(tailedId);
	});
});
