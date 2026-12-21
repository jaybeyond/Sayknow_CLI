/**
 * `skc computer replay <trace>` — deterministic, LLM-free replay of a recorded computer trace.
 * Exit codes: 0 success, 1 COMPUTER_REPLAY_MISMATCH (live UI differs), 2 validation/consent failure.
 */
import * as fs from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import type { AgentToolContext } from "@sayknow-cli/agent-core";
import { getProjectDir } from "@sayknow-cli/utils";
import { Args, Command, Flags } from "@sayknow-cli/utils/cli";
import { Settings } from "../config/settings";
import type { ToolSession } from "../tools";
import { ComputerTool, getComputerControllerIfAvailable } from "../tools/computer";
import {
	type ComputerReplayReport,
	formatComputerReplayPreview,
	formatComputerReplayReport,
	runComputerReplay,
} from "../tools/computer/replay";
import { resolveDisplaySelector } from "../tools/computer/runtime";
import { COMPUTER_TRACE_INVALID, resolveComputerTraceArgument } from "../tools/computer/trace";

async function askYesNo(question: string): Promise<boolean> {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		const answer = await rl.question(`${question} [y/N] `);
		return /^y(es)?$/i.test(answer.trim());
	} finally {
		rl.close();
	}
}

function invalid(message: string, dryRun: boolean): ComputerReplayReport {
	return {
		format: "",
		ok: false,
		exitCode: 2,
		code: COMPUTER_TRACE_INVALID,
		message,
		dryRun,
		apps: [],
		stepCount: 0,
		actionsExecuted: 0,
		steps: [],
	};
}

export default class Computer extends Command {
	static description = "Replay a recorded computer-use trace without an LLM";

	static args = {
		subcommand: Args.string({
			description: "Subcommand",
			options: ["replay", "__indicator"],
			required: true,
		}),
		trace: Args.string({
			description: "Trace name (under <agentDir>/computer/traces) or path",
			required: false,
		}),
	};

	static flags = {
		"dry-run": Flags.boolean({ description: "Resolve and gate every step without posting input", default: false }),
		"param-file": Flags.string({ description: "JSON object/array of text parameters ({{param:N}})" }),
		"allow-app": Flags.string({ description: "Pre-approve a target app bundle id (repeatable)", multiple: true }),
		display: Flags.string({ description: "Restrict replay to a single monitor (index, UUID, position, or name)" }),
		report: Flags.string({ description: "Report format", options: ["json"] }),
	};

	static examples = [
		"skc computer replay login-flow --dry-run --allow-app com.example.App",
		"SKC_COMPUTER_PARAM_1=alice skc computer replay login-flow --allow-app com.example.App --report json",
		"skc computer replay ./flow.trace.jsonl --param-file params.json",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Computer);
		if (args.subcommand === "__indicator") {
			const natives = require("@sayknow-cli/natives") as { runComputerIndicatorHelper?: () => number };
			process.exitCode = natives.runComputerIndicatorHelper?.() ?? 0;
			return;
		}
		if (!args.trace) {
			process.stderr.write("Missing required trace argument for `skc computer replay <trace>`.\n");
			process.exitCode = 2;
			return;
		}
		if (flags.display) {
			const ctrl = getComputerControllerIfAvailable();
			if (!ctrl?.listDisplays || !ctrl.setDisplayScope) {
				process.stderr.write("COMPUTER_UNAVAILABLE: Display scoping is unavailable on this platform.\n");
				process.exitCode = 2;
				return;
			}
			try {
				const target = resolveDisplaySelector(ctrl.listDisplays(), flags.display);
				ctrl.setDisplayScope(target.uuid, "cli-replay");
			} catch (err) {
				process.stderr.write(`${(err as Error).message}\n`);
				process.exitCode = 2;
				return;
			}
		}
		const dryRun = flags["dry-run"] === true;
		const json = flags.report === "json";
		const report = await this.#replay(args.trace, flags, dryRun, json);
		if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		else process.stdout.write(`${formatComputerReplayReport(report)}\n`);
		process.exitCode = report.exitCode;
	}

	async #replay(
		traceArg: string,
		flags: { "param-file"?: string; "allow-app"?: string[] },
		dryRun: boolean,
		json: boolean,
	): Promise<ComputerReplayReport> {
		let traceText: string;
		try {
			traceText = await fs.readFile(resolveComputerTraceArgument(traceArg), "utf8");
		} catch (error) {
			return invalid(`cannot read trace: ${(error as Error).message}`, dryRun);
		}
		let paramFile: unknown;
		if (flags["param-file"]) {
			try {
				paramFile = JSON.parse(await fs.readFile(flags["param-file"], "utf8"));
			} catch {
				return invalid("cannot read --param-file as JSON", dryRun);
			}
		}

		const cwd = getProjectDir();
		const settings = await Settings.init({ cwd });
		const session: ToolSession = {
			cwd,
			hasUI: false,
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		const interactive = process.stdin.isTTY === true && process.stderr.isTTY === true;
		// Per-action approvals stay inside ComputerTool; without a TTY they fail with COMPUTER_CONFIRMATION_REQUIRED.
		const ctx = interactive
			? ({
					hasUI: true,
					ui: { confirm: (title: string, message: string) => askYesNo(`${title}: ${message}`) },
				} as unknown as AgentToolContext)
			: undefined;
		const abort = new AbortController();
		const onSigint = () => abort.abort();
		process.once("SIGINT", onSigint);
		try {
			return await runComputerReplay({
				traceText,
				executor: new ComputerTool(session),
				paramFile,
				env: process.env,
				dryRun,
				settings,
				onPreview: summary => {
					if (!json || interactive) process.stderr.write(`${formatComputerReplayPreview(summary)}\n`);
				},
				consent: {
					allowApps: flags["allow-app"] ?? [],
					confirm: interactive ? () => askYesNo("Run this replay?") : undefined,
				},
				ctx,
				signal: abort.signal,
			});
		} finally {
			process.off("SIGINT", onSigint);
		}
	}
}
