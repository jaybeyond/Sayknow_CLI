import { Command, Flags } from "@sayknow-cli/utils/cli";
import { runSkcGcCommand } from "../skc-runtime/gc-runtime";

export default class Gc extends Command {
	static description = "Garbage-collect stale SKC session/PID records (dry-run by default)";
	static strict = false;
	static flags = {
		json: Flags.boolean({ char: "j", description: "Emit machine-readable JSON", default: false }),
		prune: Flags.boolean({ description: "Remove stale records (default: report only)", default: false }),
		force: Flags.boolean({ description: "Alias for --prune (eligible records only)", default: false }),
		"dry-run": Flags.boolean({ description: "Force report-only mode", default: false }),
		"sessions-older-than": Flags.string({
			description:
				"Also list saved sessions unused for this many days (7 or more); --prune deletes them. Starred and open sessions are kept, but sessions opened with SKC_SDK_DISABLE=1 count as closed",
		}),
		"repair-session-index": Flags.boolean({
			description: "Quarantine a corrupt session-index suffix and retain its valid prefix",
			default: false,
		}),
	};

	static examples = [
		"skc gc",
		"skc gc --json",
		"skc gc --prune",
		"skc gc --prune --json",
		"skc gc --sessions-older-than 90",
		"skc gc --sessions-older-than 90 --prune",
		"skc gc --repair-session-index --json",
	];

	async run(): Promise<void> {
		const result = await runSkcGcCommand(this.argv, process.cwd(), process.env);
		if (result.stdout) process.stdout.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		process.exitCode = result.status;
	}
}
