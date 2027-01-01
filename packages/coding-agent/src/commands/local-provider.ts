/**
 * Test configured local OpenAI-compatible providers.
 */
import { Args, Command, Flags } from "@sayknow-cli/utils/cli";
import {
	runLocalProviderDiscoverCommand,
	runLocalProviderSmokeCommand,
	runLocalProviderStatusCommand,
} from "../cli/local-provider-smoke";

export const LOCAL_PROVIDER_ACTIONS = ["status", "diagnose", "discover", "models", "smoke"] as const;
export const LOCAL_PROVIDER_DEFAULT_ACTION = "status";

export default class LocalProvider extends Command {
	static description = "Diagnose configured local OpenAI-compatible providers";

	static args = {
		action: Args.string({ description: "Action", required: false, options: LOCAL_PROVIDER_ACTIONS }),
	};

	static flags = {
		provider: Flags.string({
			char: "p",
			description:
				"Local provider target (local, ollama, lm-studio, llama.cpp, omlx, vllm, sglang, custom id, or all)",
		}),
		model: Flags.string({ description: "Model id to use for smoke (otherwise uses the first /models id)" }),
		"models-path": Flags.string({ description: "Override models config path" }),
		"timeout-ms": Flags.integer({ description: "Request timeout in milliseconds" }),
		smoke: Flags.boolean({ description: "Run optional streaming chat smoke during status/diagnose" }),
		json: Flags.boolean({ description: "Output JSON" }),
	};

	async run(): Promise<void> {
		const { args, flags } = await this.parse(LocalProvider);
		const action = args.action ?? LOCAL_PROVIDER_DEFAULT_ACTION;
		if (action === "status" || action === "diagnose") {
			await runLocalProviderStatusCommand({
				provider: flags.provider,
				model: flags.model,
				modelsPath: flags["models-path"],
				timeoutMs: flags["timeout-ms"],
				smoke: flags.smoke,
				json: flags.json,
			});
			return;
		}
		if (action === "discover" || action === "models") {
			await runLocalProviderDiscoverCommand({
				provider: flags.provider,
				modelsPath: flags["models-path"],
				timeoutMs: flags["timeout-ms"],
				json: flags.json,
			});
			return;
		}
		if (action === "smoke") {
			await runLocalProviderSmokeCommand({
				provider: flags.provider,
				model: flags.model,
				modelsPath: flags["models-path"],
				timeoutMs: flags["timeout-ms"],
				json: flags.json,
			});
			return;
		}
		process.stderr.write(`Unsupported local-provider action: ${action}\n`);
		process.exitCode = 1;
	}
}
