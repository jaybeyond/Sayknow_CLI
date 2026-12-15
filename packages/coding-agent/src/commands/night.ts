import * as path from "node:path";
import { Command } from "@sayknow-cli/utils/cli";
import { getAgentDir } from "@sayknow-cli/utils/dirs";
import { hydrateAntigravityAcpProvider } from "../antigravity/acp-runtime";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { NightBudgetTracker } from "../night/budget";
import { appendPinnedIdea, getDefaultNightHome, mineNightIdeas, readPinnedQueue } from "../night/miner";
import { findLatestNightDir, replayNightEvents } from "../night/report";
import { runNightSession } from "../night/runner";
import { discoverAuthStorage } from "../sdk/session";

const NIGHT_HELP = `skc night — Autonomous overnight execution with quota failover and morning report

Usage:
  skc night status [--reserve <pct>] [--json]
  skc night ideas [--limit <n>] [--days <n>] [--json]
  skc night pin "<task description>"
  skc night run [prompt] [options]
  skc night report [night-dir] [--json]
  skc night replay [night-dir] [--seconds <n>]

Run options:
  --until <HH:MM>       Stop at local wake time (default: 07:30)
  --for <duration>      Run for a duration instead (e.g. 6h, 1h30m, 45m)
  --max-tasks <n>       Maximum tasks to run (default: 4)
  --run-minutes <n>     Max minutes per single model attempt (default: 60)
  --reserve <pct>       Keep this % of provider quota reserved (default: 20)
  --models <csv>        Explicit model rotation list (e.g. antigravity-acp/gemini-4-neon,anthropic/claude-opus-5-5)
  --days <n>            Days of local sessions to mine (default: 21)
  --out <dir>           Output folder for REPORT.md, events.jsonl, and task worktrees
  --notify-url <url>    Optional HTTP(S) webhook (e.g. https://ntfy.sh/...) for morning summary
  --no-caffeinate       Disable OS wake lock
  --dry-run             Mine and plan tasks without executing them
  --json                Emit machine-readable JSON output
`;

function parseFlagValue(argv: readonly string[], name: string): string | undefined {
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i]!;
		if (token === name) return argv[i + 1];
		if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
	}
	return undefined;
}

function collectPositionals(argv: readonly string[]): string[] {
	const valueFlags = new Set([
		"--until",
		"--for",
		"--max-tasks",
		"--run-minutes",
		"--reserve",
		"--models",
		"--days",
		"--out",
		"--notify-url",
		"--limit",
		"--seconds",
		"--cwd",
	]);
	const positionals: string[] = [];
	for (let i = 0; i < argv.length; i += 1) {
		const token = argv[i]!;
		if (valueFlags.has(token)) {
			i += 1;
			continue;
		}
		if (token.startsWith("--")) continue;
		positionals.push(token);
	}
	return positionals;
}

function formatProgressBar(percent: number | undefined): string {
	if (percent === undefined) return "············";
	const filled = Math.max(0, Math.min(12, Math.round((percent / 100) * 12)));
	return `${"█".repeat(filled)}${"░".repeat(12 - filled)}`;
}

export default class Night extends Command {
	static description = "Run unattended overnight tasks with multi-provider quota failover and morning reports";
	static strict = false;
	static delegateHelp = true;
	static examples = [
		"$ skc night status",
		"$ skc night ideas",
		'$ skc night pin "Add end-to-end test coverage for auth broker"',
		"$ skc night run --until 07:30 --reserve 20",
		"$ skc night report",
		"$ skc night replay --seconds 15",
	];

	async run(): Promise<void> {
		const args = this.argv;
		if (args.length === 0 || args.includes("-h") || args.includes("--help") || args[0] === "help") {
			process.stdout.write(NIGHT_HELP);
			return;
		}

		const subcommand = args[0]!;
		const rest = args.slice(1);
		const json = rest.includes("--json");
		const cwd = path.resolve(parseFlagValue(rest, "--cwd") ?? process.cwd());
		const nightHome = getDefaultNightHome();

		switch (subcommand) {
			case "status": {
				const reserveRaw = parseFlagValue(rest, "--reserve");
				const reservePercent = reserveRaw ? Number(reserveRaw) : 20;
				const agentDir = getAgentDir();
				const settings = await Settings.init({ cwd, agentDir });
				const authStorage = await discoverAuthStorage(agentDir);
				try {
					const modelRegistry = new ModelRegistry(authStorage);
					modelRegistry.applyConfiguredModelBindings(settings);
					await hydrateAntigravityAcpProvider(modelRegistry, { cwd, agentDir });
					const tracker = await NightBudgetTracker.create({ modelRegistry, settings, agentDir, reservePercent });
					const budgets = tracker.getSnapshots();
					const pinned = await readPinnedQueue(nightHome);
					if (json) {
						process.stdout.write(
							`${JSON.stringify({ reservePercent, pinnedCount: pinned.length, budgets }, null, 2)}\n`,
						);
						return;
					}
					process.stdout.write(`SKC Night Status (reserve: ${reservePercent}%, pinned queue: ${pinned.length})\n`);
					if (budgets.length === 0) {
						process.stdout.write("  No authenticated providers found. Run /login first.\n");
						return;
					}
					for (const b of budgets) {
						const pctStr =
							b.remainingPercent !== undefined
								? `${String(b.remainingPercent).padStart(3)}% left`
								: "quota unknown";
						const resetStr = b.resetsAt ? ` · resets ${new Date(b.resetsAt).toLocaleTimeString()}` : "";
						const stateStr = b.eligible ? "ready" : (b.reason ?? "ineligible");
						process.stdout.write(
							`  ${b.modelSpec.padEnd(36)} ${formatProgressBar(b.remainingPercent)}  ${pctStr}${resetStr}  [${stateStr}]\n`,
						);
					}
				} finally {
					authStorage.close();
				}
				return;
			}

			case "ideas": {
				const limit = Number(parseFlagValue(rest, "--limit") ?? 15);
				const days = Number(parseFlagValue(rest, "--days") ?? 21);
				const ideas = await mineNightIdeas({ cwd, nightHome, days, limit });
				if (json) {
					process.stdout.write(`${JSON.stringify({ count: ideas.length, ideas }, null, 2)}\n`);
					return;
				}
				if (ideas.length === 0) {
					process.stdout.write('No ideas found. Use `skc night pin "..."` or add items to TODO.md.\n');
					return;
				}
				process.stdout.write(`SKC Night Ideas (${ideas.length} ranked):\n`);
				for (let i = 0; i < ideas.length; i += 1) {
					const idea = ideas[i]!;
					process.stdout.write(`  ${i + 1}. [${idea.sources.join(",")}] (score ${idea.score}) ${idea.title}\n`);
				}
				return;
			}

			case "pin": {
				const text = collectPositionals(rest).join(" ").trim();
				if (!text) {
					process.stderr.write('Usage: skc night pin "<task description>"\n');
					process.exitCode = 1;
					return;
				}
				const queuePath = await appendPinnedIdea(text, nightHome);
				if (json) {
					process.stdout.write(`${JSON.stringify({ pinned: text, queuePath }, null, 2)}\n`);
				} else {
					process.stdout.write(`Pinned for next SKC Night: ${text}\nQueue: ${queuePath}\n`);
				}
				return;
			}

			case "run": {
				const positionals = collectPositionals(rest);
				const prompt = positionals.length > 0 ? positionals.join(" ") : undefined;
				const until = parseFlagValue(rest, "--until");
				const forDuration = parseFlagValue(rest, "--for");
				const maxTasksRaw = parseFlagValue(rest, "--max-tasks");
				const runMinutesRaw = parseFlagValue(rest, "--run-minutes");
				const reserveRaw = parseFlagValue(rest, "--reserve");
				const daysRaw = parseFlagValue(rest, "--days");
				const modelsRaw = parseFlagValue(rest, "--models");
				const outDir = parseFlagValue(rest, "--out");
				const notifyUrl = parseFlagValue(rest, "--notify-url");
				const dryRun = rest.includes("--dry-run");
				const caffeinate = !rest.includes("--no-caffeinate");

				const summary = await runNightSession({
					cwd,
					nightHome,
					outDir,
					prompt,
					until,
					forDuration,
					maxTasks: maxTasksRaw ? Number(maxTasksRaw) : undefined,
					runMinutes: runMinutesRaw ? Number(runMinutesRaw) : undefined,
					reservePercent: reserveRaw ? Number(reserveRaw) : undefined,
					days: daysRaw ? Number(daysRaw) : undefined,
					models: modelsRaw
						? modelsRaw
								.split(",")
								.map(s => s.trim())
								.filter(Boolean)
						: undefined,
					dryRun,
					caffeinate,
					notifyUrl,
					onLog: json ? undefined : line => process.stdout.write(`${line}\n`),
				});
				if (json) {
					process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
				}
				return;
			}

			case "report": {
				const targetArg = collectPositionals(rest)[0];
				const runsBase = path.join(nightHome, "runs");
				const targetDir = targetArg ? path.resolve(targetArg) : await findLatestNightDir(runsBase);
				if (!targetDir) {
					process.stderr.write(`No SKC Night report found under ${runsBase}.\n`);
					process.exitCode = 1;
					return;
				}
				const reportFile = Bun.file(path.join(targetDir, "REPORT.md"));
				if (!(await reportFile.exists())) {
					process.stderr.write(`REPORT.md not found in ${targetDir}.\n`);
					process.exitCode = 1;
					return;
				}
				const content = await reportFile.text();
				if (json) {
					process.stdout.write(
						`${JSON.stringify({ dir: targetDir, reportPath: path.join(targetDir, "REPORT.md"), content }, null, 2)}\n`,
					);
				} else {
					process.stdout.write(content);
				}
				return;
			}

			case "replay": {
				const targetArg = collectPositionals(rest)[0];
				const seconds = Number(parseFlagValue(rest, "--seconds") ?? 10);
				const runsBase = path.join(nightHome, "runs");
				const targetDir = targetArg ? path.resolve(targetArg) : await findLatestNightDir(runsBase);
				if (!targetDir) {
					process.stderr.write(`No SKC Night run found under ${runsBase}.\n`);
					process.exitCode = 1;
					return;
				}
				await replayNightEvents(targetDir, { targetSeconds: seconds });
				return;
			}

			default:
				process.stderr.write(`Unknown skc night subcommand: ${subcommand}\n\n${NIGHT_HELP}`);
				process.exitCode = 1;
		}
	}
}
