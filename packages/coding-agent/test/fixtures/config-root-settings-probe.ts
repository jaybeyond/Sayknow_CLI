/**
 * Prints the workflow settings resolved for the current working directory.
 * `SKC_CONFIG_DIR` is read at module load, so this must be a child process.
 */
import { resolveBlueprintMaxIterations } from "../../src/skc-runtime/blueprint-runtime";
import { resolveVoyageNudgeBudget } from "../../src/skc-runtime/voyage-runtime";

const cwd = process.cwd();
console.log(
	JSON.stringify({
		blueprint: await resolveBlueprintMaxIterations(cwd),
		voyage: await resolveVoyageNudgeBudget(cwd),
	}),
);
