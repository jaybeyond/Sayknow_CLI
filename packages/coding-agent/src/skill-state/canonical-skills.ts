/** Native-free canonical SKC workflow skill identifiers. */
export const CANONICAL_SKC_WORKFLOW_SKILLS = ["sonar", "blueprint", "voyage", "octo"] as const;

export type CanonicalSkcWorkflowSkill = (typeof CANONICAL_SKC_WORKFLOW_SKILLS)[number];

export function isCanonicalSkcWorkflowSkill(name: string): name is CanonicalSkcWorkflowSkill {
	return (CANONICAL_SKC_WORKFLOW_SKILLS as readonly string[]).includes(name);
}

export function isReservedSkcWorkflowCommand(name: string): boolean {
	return name.startsWith("skill:") && isCanonicalSkcWorkflowSkill(name.slice(6));
}
