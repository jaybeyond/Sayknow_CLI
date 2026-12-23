import {
	Args,
	type CliConfig,
	CliParseError,
	Command,
	type CommandCtor,
	type CommandEntryContext,
	Flags,
	renderCommandHelp,
} from "@sayknow-cli/utils/cli";

export class SdkServeHelp extends Command {
	static description = "skc sdk serve --stdio | --socket <path> [--session <id>] [--pending-ceiling <bytes>]";
	static flags = {
		stdio: Flags.boolean({ description: "Serve SDK frames over standard input and output" }),
		socket: Flags.string({ description: "Serve SDK frames over a Unix socket path" }),
		session: Flags.string({ description: "Attach to a specific SDK session" }),
		"pending-ceiling": Flags.string({ description: "Maximum queued relay bytes per direction" }),
	};
	async run(): Promise<void> {}
}

export class SdkHelp extends Command {
	static description = SdkServeHelp.description;
	static hidden = false;
	static delegateHelp = true;
	static args = { action: Args.string({ required: false, options: ["serve"] }) };
	static flags = SdkServeHelp.flags;
	async run(): Promise<void> {}
}

export async function dispatchSdkCommand(
	argv: string[],
	context: CommandEntryContext,
	loadCommand: () => Promise<CommandCtor>,
): Promise<void> {
	if (argv[0] === "--help" || argv[0] === "-h") {
		renderCommandHelp(context.bin, context.command, SdkHelp);
		return;
	}
	const Cmd = await loadCommand();
	const config: CliConfig = {
		bin: context.bin,
		version: context.version,
		commands: new Map([[context.command, Cmd]]),
	};
	const instance = new Cmd(argv, config);
	try {
		await instance.run();
	} catch (err) {
		if (err instanceof CliParseError) {
			process.stderr.write(`${err.message}\n\n`);
			renderCommandHelp(context.bin, context.command, Cmd);
			process.exitCode = 2;
			return;
		}
		throw err;
	}
}
