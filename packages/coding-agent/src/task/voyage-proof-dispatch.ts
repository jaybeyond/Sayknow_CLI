import type { VoyageProofIntentV1 } from "./voyage-proof-store";
import type { ExecutorExecutionMode } from "./voyage-redteam-activation";

/**
 * Host-private capability for a Voyage verification lane. This never enters the
 * task schema: only the Voyage runtime may attach it to a ToolSession.
 */
export interface VoyageVerificationDispatch {
	isActive(input: { cwd: string }): Promise<boolean>;
	claim(input: {
		cwd: string;
		repositoryBinding: { worktreeRoot: string; commonDir: string };
	}): Promise<VoyageVerificationClaim | undefined>;
}

export interface VoyageVerificationClaim {
	intent: VoyageProofIntentV1;
	agent: string;
	assignment: string;
	description?: string;
	executionMode?: ExecutorExecutionMode;
	outputSchema: unknown;
}
