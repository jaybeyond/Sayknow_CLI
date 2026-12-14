/**
 * `skc lab` — opt-in Jupyter-style research session with a persistent Python kernel.
 */
import { Command } from "@sayknow-cli/utils/cli";
import { runLabCommand } from "../lab";

export default class Lab extends Command {
	static description = "Opt-in research session: persistent Python kernel, live notebook, synthesized report";
	static strict = false;
	static examples = [
		"# Start an interactive research session\n  skc lab",
		'# Seed the session with an initial question\n  skc lab "What drives the spike in the orders table?"',
		"# Point the session at a data description\n  skc lab --data ./datasets/DATA.md",
	];

	async run(): Promise<void> {
		await runLabCommand(this.argv);
	}
}
