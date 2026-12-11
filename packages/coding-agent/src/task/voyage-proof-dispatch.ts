import type { VoyageProofIntentV1, VoyageProofReservation } from "./voyage-proof-store";
import type { ExecutorExecutionMode } from "./voyage-redteam-activation";

/**
 * Host-private capability for a Voyage verification lane. This never enters the
 * task schema: only the Voyage runtime may attach it to a ToolSession.
 */
export interface VoyageVerificationDispatch {
	authorize(input: {
		cwd: string;
		workflow: { skill: string; sessionId?: string } | undefined;
		phase: string | undefined;
	}): Promise<VoyageVerificationAuthorization | undefined>;
	claim(input: {
		cwd: string;
		repositoryBinding: { worktreeRoot: string; commonDir: string };
		authorization: VoyageVerificationAuthorization;
		agent?: "critic" | "executor";
	}): Promise<VoyageVerificationClaim | undefined>;
}

export interface VoyageVerificationAuthorization {
	readonly kind: "voyage-terminal-verification";
}

export interface VoyageVerificationClaim {
	intent: VoyageProofIntentV1;
	agent: string;
	assignment: string;
	description?: string;
	executionMode?: ExecutorExecutionMode;
	outputSchema: unknown;
	/** Host-private reservation; it never enters task input, prompts, or JSONL. */
	reservation: VoyageProofReservation;
}
