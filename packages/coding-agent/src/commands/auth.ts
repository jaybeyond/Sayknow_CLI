/**
 * `skc auth` — manage provider credentials directly (works in standalone binaries).
 */
import { runAiCli } from "@sayknow-cli/ai/cli";
import { Args, Command } from "@sayknow-cli/utils/cli";

export default class Auth extends Command {
	static description = "Manage provider authentication credentials (list, status, login, logout)";
	static delegateHelp = true;

	static args = {
		action: Args.string({
			description: "Auth action: list, status, login, logout",
			required: false,
		}),
		provider: Args.string({
			description: "Provider id for login or logout",
			required: false,
		}),
	};

	async run(): Promise<void> {
		try {
			await runAiCli(this.argv);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			process.stderr.write(`Error: ${message}\n`);
			process.exitCode = 1;
		}
	}
}
