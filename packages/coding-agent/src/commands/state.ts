import { Command } from "@sayknow-cli/utils/cli";
import { runNativeStateCommand } from "../skc-runtime/state-runtime";

export default class State extends Command {
	static description =
		"Read or update current-session SKC workflow state receipts under .skc/_session-{sessionid}/state";
	static strict = false;
	static examples = [
		'$ skc state read --input \'{"mode":"sonar"}\' --json',
		'$ skc state write --input \'{"state":{"interview_id":"abc"}}\' --mode sonar --json',
		"$ skc state clear --mode sonar",
		"$ skc state sonar read --json",
		'$ skc state blueprint write --input \'{"phase":"planner","active":true}\' --json',
		"$ skc state octo contract",
		"$ skc state sonar handoff --to blueprint --json",
		"$ skc state doctor --skill blueprint --json",
	];

	async run(): Promise<void> {
		const result = await runNativeStateCommand(this.argv);
		if (result.stdout) process.stdout.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		process.exitCode = result.status;
	}
}
