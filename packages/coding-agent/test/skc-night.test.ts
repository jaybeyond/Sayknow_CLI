import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@sayknow-cli/ai";
import {
	parseAntigravityUsageJson,
	summarizeAntigravityGeminiBudget,
} from "@sayknow-cli/coding-agent/antigravity/usage";
import { ModelRegistry } from "@sayknow-cli/coding-agent/config/model-registry";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { isNightQuotaError, NightBudgetTracker } from "@sayknow-cli/coding-agent/night/budget";
import {
	appendPinnedIdea,
	consumePinnedQueue,
	mineNightIdeas,
	recordNightHistory,
	redactNightSecrets,
} from "@sayknow-cli/coding-agent/night/miner";
import { extractGuessesFromGrill, replayNightEvents } from "@sayknow-cli/coding-agent/night/report";
import {
	formatNightTelegramSummary,
	parseDurationMs,
	parseWakeDeadline,
	runNightSession,
} from "@sayknow-cli/coding-agent/night/runner";
import { AuthStorage } from "@sayknow-cli/coding-agent/session/auth-storage";

function makeModel(provider: string, id: string): Model {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
	};
}

describe("Antigravity live usage parser", () => {
	test("parses agy usage --json into normalized UsageReport and summarizes Gemini budget", () => {
		const sample = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.8223,
									reset_time: "2026-12-17T09:47:37Z",
								},
								{
									id: "gemini-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									remaining_fraction: 0.9006,
									reset_time: "2026-12-14T17:45:40Z",
								},
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [
								{
									id: "3p-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0,
									reset_time: "2026-12-18T07:32:45Z",
								},
								{
									id: "3p-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									disabled: true,
									remaining_fraction: 1,
								},
							],
						},
					],
				},
			},
		});

		const report = parseAntigravityUsageJson(sample, 1_700_000_000_000);
		expect(report).not.toBeNull();
		expect(report?.provider).toBe("antigravity-acp");
		// Disabled 3p-5h bucket must be omitted
		expect(report?.limits.map(l => l.id)).toEqual(["gemini-weekly", "gemini-5h", "3p-weekly"]);
		expect(report?.limits[0]?.amount.remaining).toBe(82);
		expect(report?.limits[1]?.amount.remaining).toBe(90);
		expect(report?.limits[2]?.status).toBe("exhausted");

		const summary = summarizeAntigravityGeminiBudget(report!);
		expect(summary.remainingPercent).toBe(82);
		expect(summary.exhausted).toBe(false);
		expect(summary.earliestResetAt).toBe(Date.parse("2026-12-14T17:45:40Z"));
	});
});

describe("SKC Night miner, budget tracker, and runner", () => {
	test("redacts secrets from mined text and prioritizes pinned > markdown/source/sessions while deduplicating history", async () => {
		expect(
			redactNightSecrets(
				"Use key sk-abc123456789012345678 and Bearer eyJhbGciOiJIUzI1NiJ9.payload with admin@example.com and token=supersecret123",
			),
		).toBe("Use key [redacted] and Bearer [redacted] with [redacted-email] and token=[redacted]");

		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-night-miner-"));
		try {
			const repoDir = path.join(root, "repo");
			const agentDir = path.join(root, "agent");
			const nightHome = path.join(root, "night-home");
			await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
			await fs.mkdir(path.join(agentDir, "sessions"), { recursive: true });

			await Bun.write(
				path.join(repoDir, "TODO.md"),
				"- [ ] Add streaming retry telemetry for HTTP client\n- [ ] Already finished task\n",
			);
			await Bun.write(
				path.join(repoDir, "src", "client.ts"),
				"// TODO: Add streaming retry telemetry for HTTP client\n// FIXME: Handle empty SSE chunk cleanly\n",
			);
			await Bun.write(
				path.join(agentDir, "sessions", "recent.jsonl"),
				`${JSON.stringify({
					type: "message",
					message: { role: "user", content: "Later we should add dark mode contrast check for dashboard" },
				})}\n`,
			);

			await appendPinnedIdea("Build offline cache inspector", nightHome);
			await recordNightHistory(["Already finished task"], nightHome);

			const ideas = await mineNightIdeas({
				cwd: repoDir,
				agentDir,
				nightHome,
				includeGithub: false,
				limit: 10,
			});

			expect(ideas[0]?.source).toBe("pinned");
			expect(ideas[0]?.title).toBe("Build offline cache inspector");
			expect(ideas.some(i => i.title === "Already finished task")).toBe(false);
			expect(ideas.some(i => i.title.includes("streaming retry telemetry"))).toBe(true);
			expect(ideas.some(i => i.title.includes("Handle empty SSE chunk cleanly"))).toBe(true);
			expect(ideas.some(i => i.title.includes("dark mode contrast check"))).toBe(true);

			const consumed = await consumePinnedQueue(1, nightHome);
			expect(consumed).toEqual(["Build offline cache inspector"]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("parses durations, wake deadlines, quota errors, and handles failover + cooldown reset", () => {
		expect(parseDurationMs("1h30m")).toBe(90 * 60 * 1000);
		expect(parseDurationMs("45m")).toBe(45 * 60 * 1000);

		const now = new Date(2026, 11, 14, 23, 0, 0).getTime();
		const wake = parseWakeDeadline({ until: "07:30", now });
		expect(new Date(wake).getDate()).toBe(15);
		expect(new Date(wake).getHours()).toBe(7);
		expect(new Date(wake).getMinutes()).toBe(30);

		expect(isNightQuotaError("429 Too Many Requests: rate limit exceeded")).toBe(true);
		expect(isNightQuotaError("Weekly limit reached, resets at 03:00")).toBe(true);
		expect(isNightQuotaError("TypeError: cannot read property of undefined")).toBe(false);

		const tracker = new NightBudgetTracker(
			[
				{
					model: makeModel("antigravity-acp", "gemini-4-neon"),
					remainingPercent: 85,
					consecutiveFailures: 0,
					disabledForNight: false,
				},
				{
					model: makeModel("anthropic", "claude-opus-5-5"),
					remainingPercent: 60,
					consecutiveFailures: 0,
					disabledForNight: false,
				},
			],
			20,
		);

		const first = tracker.pickNext(now);
		expect(first?.model.id).toBe("gemini-4-neon");

		// Simulate limit hit on neon -> immediate failover to Claude
		const resetAt = tracker.recordLimitHit("antigravity-acp/gemini-4-neon", now, now + 60_000);
		expect(resetAt).toBe(now + 60_000);
		const second = tracker.pickNext(now + 1_000);
		expect(second?.model.id).toBe("claude-opus-5-5");

		// After reset timestamp passes, neon becomes eligible again
		const afterReset = tracker.pickNext(now + 61_000);
		expect(afterReset?.model.id).toBe("gemini-4-neon");

		// 3 consecutive non-quota failures trip circuit breaker
		expect(tracker.recordFailure("anthropic/claude-opus-5-5", "boom 1")).toBe(false);
		expect(tracker.recordFailure("anthropic/claude-opus-5-5", "boom 2")).toBe(false);
		expect(tracker.recordFailure("anthropic/claude-opus-5-5", "boom 3")).toBe(true);
		expect(tracker.getSnapshots(now + 61_000).find(s => s.provider === "anthropic")?.eligible).toBe(false);
	});

	test("runs end-to-end isolated worktree night cycle with Self-Grill guesses, quota failover handoff, checkpoints, report, and replay", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-night-e2e-"));
		try {
			const repoDir = path.join(root, "repo");
			const outDir = path.join(root, "out");
			const agentDir = path.join(root, "agent");
			const nightHome = path.join(root, "night-home");
			await fs.mkdir(repoDir, { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });

			// Initialize a clean git repository
			const git = async (args: string[]) => {
				const p = Bun.spawn(["git", ...args], { cwd: repoDir, stdout: "ignore", stderr: "ignore" });
				expect(await p.exited).toBe(0);
			};
			await git(["init", "-b", "main"]);
			await Bun.write(path.join(repoDir, "README.md"), "# Demo Repo\n");
			await git(["add", "-A"]);
			await git(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "initial"]);

			const authStorage = await AuthStorage.create(path.join(agentDir, "agent.db"));
			try {
				const modelRegistry = new ModelRegistry(authStorage);
				const settings = Settings.isolated();
				const tracker = new NightBudgetTracker(
					[
						{
							model: makeModel("antigravity-acp", "gemini-4-neon"),
							remainingPercent: 80,
							consecutiveFailures: 0,
							disabledForNight: false,
						},
						{
							model: makeModel("anthropic", "claude-opus-5-5"),
							remainingPercent: 55,
							consecutiveFailures: 0,
							disabledForNight: false,
						},
					],
					20,
				);

				let buildAttempts = 0;
				const summary = await runNightSession(
					{
						cwd: repoDir,
						agentDir,
						nightHome,
						outDir,
						prompt: "Add health check helper",
						forDuration: "10m",
						caffeinate: false,
					},
					{
						modelRegistry,
						settings,
						budgetTracker: tracker,
						checkpointIntervalMs: 60_000,
						executePhase: async ({ phase, task, model }) => {
							if (phase === "grill") {
								await Bun.write(
									path.join(task.artifactDir, "GRILL.md"),
									[
										"# Grill",
										"- Format: JSON response (Source: README.md)",
										"- Source: guess — default port 8080 (to settle: confirm preferred port)",
									].join("\n"),
								);
								await Bun.write(path.join(task.artifactDir, "SPEC.md"), "# Spec\nCreate src/health.ts\n");
								return { outputText: "grilled" };
							}
							buildAttempts += 1;
							if (buildAttempts === 1) {
								// First model writes partial progress then hits a 429 quota limit
								expect(model.id).toBe("gemini-4-neon");
								await Bun.write(path.join(task.workspaceDir, "partial.ts"), "export const wip = true;\n");
								throw new Error("429 quota limit reached; resets at 03:00");
							}
							// Second model seamlessly takes over from NOTES.md and finishes
							expect(model.id).toBe("claude-opus-5-5");
							const notes = await Bun.file(path.join(task.artifactDir, "NOTES.md")).text();
							expect(notes).toContain("429 quota limit reached");
							await Bun.write(path.join(task.workspaceDir, "health.ts"), "export const ok = () => true;\n");
							await Bun.write(path.join(task.artifactDir, "DONE.md"), "# Done\nVerified health.ts\n");
							return { outputText: "built" };
						},
					},
				);

				expect(summary.tasks).toHaveLength(1);
				expect(summary.tasks[0]?.status).toBe("done");
				expect(summary.limitsHit).toBe(1);
				expect(summary.handoffs).toBe(1);
				expect(summary.tasks[0]?.modelsUsed).toEqual([
					"antigravity-acp/gemini-4-neon",
					"anthropic/claude-opus-5-5",
				]);
				expect(summary.tasks[0]?.branchName).toMatch(/^skc-night\//);
				expect(summary.tasks[0]?.guesses).toEqual(["default port 8080 (to settle: confirm preferred port)"]);

				// Verify main branch was never polluted
				expect(await Bun.file(path.join(repoDir, "health.ts")).exists()).toBe(false);

				// Verify REPORT.md surfaces Source: guess items first
				const report = await Bun.file(summary.reportPath).text();
				expect(report).toContain("Decisions Marked `Source: guess` (Review First)");
				expect(report).toContain("default port 8080");
				expect(report).toContain("antigravity-acp/gemini-4-neon → anthropic/claude-opus-5-5");

				// Verify extractGuessesFromGrill and replayNightEvents
				expect(extractGuessesFromGrill("- Source: guess — use SQLite")).toEqual(["use SQLite"]);
				const replayed: string[] = [];
				const count = await replayNightEvents(outDir, { targetSeconds: 0, write: line => replayed.push(line) });
				expect(count).toBeGreaterThanOrEqual(6);
				expect(replayed.some(line => line.includes("limit_hit"))).toBe(true);
				expect(replayed.some(line => line.includes("handoff"))).toBe(true);
			} finally {
				authStorage.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("NightBudgetTracker respects configured default role and prefers newest flagship over older/image/mini variants", async () => {
		const fakeRegistry = {
			getAvailable: () => [
				makeModel("openai-codex", "gpt-5"),
				makeModel("openai-codex", "gpt-5.4"),
				makeModel("openai-codex", "gpt-5-mini"),
				makeModel("google", "gemini-3.1-flash-image"),
				makeModel("google", "gemini-4-neon"),
				makeModel("anthropic", "claude-opus-4-6"),
				makeModel("anthropic", "claude-opus-5-5"),
			],
			hasAuth: () => false,
			authStorage: { hasAuth: () => false },
		} as unknown as ModelRegistry;
		const settings = Settings.isolated({
			modelRoles: { default: "openai-codex/gpt-5.4:high" },
		});
		const tracker = await NightBudgetTracker.create({ modelRegistry: fakeRegistry, settings, reservePercent: 20 });
		const specs = tracker.getSnapshots().map(s => s.modelSpec);
		expect(specs).toContain("openai-codex/gpt-5.4");
		expect(specs).not.toContain("openai-codex/gpt-5");
		expect(specs).toContain("google/gemini-4-neon");
		expect(specs).toContain("anthropic/claude-opus-5-5");

		const telegramText = formatNightTelegramSummary({
			startedAt: 1_000,
			finishedAt: 2_000,
			deadlineAt: 3_000,
			dryRun: false,
			outDir: "/tmp/night",
			reportPath: "/tmp/night/REPORT.md",
			eventsPath: "/tmp/night/events.jsonl",
			totalRuns: 2,
			limitsHit: 1,
			handoffs: 1,
			tasks: [
				{
					id: "1",
					slug: "fix-auth",
					title: "Fix auth",
					idea: {
						id: "1",
						title: "Fix auth",
						summary: "Fix auth",
						source: "pinned",
						sources: ["pinned"],
						evidence: [],
						score: 100,
						timestamp: 1_000,
					},
					status: "done",
					branchName: "skc-night/fix-auth",
					workspaceDir: "/tmp/night/ws-fix-auth",
					modelsUsed: ["antigravity-acp/gemini-4-neon"],
					guesses: ["default ttl 300s"],
					attempts: 1,
					artifactDir: "/tmp/night/1-fix-auth",
				},
			],
		});
		expect(telegramText).toContain("1/1 done");
		expect(telegramText).toContain("skc-night/fix-auth");
		expect(telegramText).toContain("1 guess");
	});
});
