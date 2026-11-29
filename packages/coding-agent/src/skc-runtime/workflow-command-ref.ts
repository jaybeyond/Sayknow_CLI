import type { CanonicalSkcWorkflowSkill } from "../skill-state/canonical-skills";

export type CommandRefVisibility = "public" | "hidden" | "planned";
export type CommandRefIncludeWhen = "implemented-only" | "planned";

export interface CommandRefCommand {
	tokens: string[];
	rendered: string;
	visibility: CommandRefVisibility;
	includeWhen: CommandRefIncludeWhen;
	note?: string;
}

export interface CommandRefExample {
	label?: string;
	bytes: string;
}

export interface CommandRefBridge {
	from: string;
	to: string;
	rendered: string;
}

export interface CommandRefBlock {
	skill: CanonicalSkcWorkflowSkill;
	blockId: string;
	sourcePath: string;
	renderOrder: number;
	markers: {
		start: string;
		end: string;
	};
	commands: CommandRefCommand[];
	examples: CommandRefExample[];
	aliasesAndBridges: CommandRefBridge[];
	notes: string[];
}

export interface RenderedCommandRefBlock {
	skill: CanonicalSkcWorkflowSkill;
	blockId: string;
	markers: CommandRefBlock["markers"];
	bytes: string;
}

const skillPath = (skill: CanonicalSkcWorkflowSkill): string =>
	`packages/coding-agent/src/defaults/skc/skills/${skill}/SKILL.md`;

const stateWrite = (skill: CanonicalSkcWorkflowSkill): CommandRefCommand => ({
	tokens: ["skc", "state", skill, "write", "--input", `'{"current_phase":"handoff"}'`, "--json"],
	rendered: `skc state ${skill} write --input '{"current_phase":"handoff"}' --json`,
	visibility: "public",
	includeWhen: "implemented-only",
	note: "Marks the workflow ready for the skill-tool chain guard.",
});

const stateHandoff = (
	skill: CanonicalSkcWorkflowSkill,
	targets: readonly CanonicalSkcWorkflowSkill[],
): CommandRefCommand => ({
	tokens: ["skc", "state", skill, "handoff", "--to", `<${targets.join("|")}>`, "--json"],
	rendered: `skc state ${skill} handoff --to <${targets.join("|")}> --json`,
	visibility: "public",
	includeWhen: "implemented-only",
	note: "Bridge command run in-process by the skill tool after slash-skill dispatch.",
});

export const WORKFLOW_COMMAND_REF_BLOCKS: readonly CommandRefBlock[] = [
	{
		skill: "sonar",
		blockId: "state",
		sourcePath: skillPath("sonar"),
		renderOrder: 10,
		markers: {
			start: "<!-- skc:cmdref:start state -->",
			end: "<!-- skc:cmdref:end state -->",
		},
		commands: [
			{
				tokens: [
					"skc",
					"sonar",
					"--write",
					"--stage",
					"final",
					"--slug",
					"{slug}",
					"--spec",
					"<markdown-or-path>",
					"--deliberate",
					"--json",
				],
				rendered: "skc sonar --write --stage final --slug {slug} --spec <markdown-or-path> --deliberate --json",
				visibility: "public",
				includeWhen: "implemented-only",
				note: "Persists the final spec and hands off directly to Blueprint.",
			},
		],
		examples: [
			{
				label: "check handoff readiness",
				bytes: "```\nskc sonar read --json\n```",
			},
		],
		aliasesAndBridges: [
			{
				from: "sonar",
				to: "blueprint",
				rendered: "skc sonar --write --stage final --slug {slug} --spec <markdown-or-path> --deliberate --json",
			},
		],
		notes: [
			"Persist the final spec before chaining to Blueprint, Octo, or Voyage. The final write marks Sonar ready for handoff.",
		],
	},
	{
		skill: "blueprint",
		blockId: "state",
		sourcePath: skillPath("blueprint"),
		renderOrder: 10,
		markers: { start: "<!-- skc:cmdref:start state -->", end: "<!-- skc:cmdref:end state -->" },
		commands: [stateHandoff("blueprint", ["octo", "voyage"])],
		examples: [
			{
				label: "check final plan state",
				bytes: "```\nskc state blueprint read --json\n```",
			},
		],
		aliasesAndBridges: [
			{ from: "blueprint", to: "octo|voyage", rendered: stateHandoff("blueprint", ["octo", "voyage"]).rendered },
		],
		notes: [
			"After explicit execution approval, a finalized Blueprint can hand off directly to Octo or Voyage. Do not rewrite the final phase first.",
		],
	},
	{
		skill: "voyage",
		blockId: "state",
		sourcePath: skillPath("voyage"),
		renderOrder: 10,
		markers: { start: "<!-- skc:cmdref:start state -->", end: "<!-- skc:cmdref:end state -->" },
		commands: [stateWrite("voyage"), stateHandoff("voyage", ["blueprint", "sonar"])],
		examples: [
			{
				label: "handoff state write",
				bytes: `\`\`\`\n${stateWrite("voyage").rendered}\n\`\`\``,
			},
		],
		aliasesAndBridges: [
			{
				from: "voyage",
				to: "blueprint|sonar",
				rendered: stateHandoff("voyage", ["blueprint", "sonar"]).rendered,
			},
		],
		notes: [
			"When the aggregate Voyage run is complete or the user requests planning or clarification, mark Voyage ready for handoff.",
		],
	},
	{
		skill: "octo",
		blockId: "state",
		sourcePath: skillPath("octo"),
		renderOrder: 10,
		markers: { start: "<!-- skc:cmdref:start state -->", end: "<!-- skc:cmdref:end state -->" },
		commands: [stateWrite("octo"), stateHandoff("octo", ["blueprint", "sonar", "voyage"])],
		examples: [
			{
				label: "handoff state write",
				bytes: `\`\`\`\n${stateWrite("octo").rendered}\n\`\`\``,
			},
		],
		aliasesAndBridges: [
			{
				from: "octo",
				to: "blueprint|sonar|voyage",
				rendered: stateHandoff("octo", ["blueprint", "sonar", "voyage"]).rendered,
			},
		],
		notes: [
			"When the Octo task set completes or the user requests planning or persistence, mark Octo ready for handoff.",
		],
	},
] as const;

export function listCommandRefBlocks(skill?: CanonicalSkcWorkflowSkill): CommandRefBlock[] {
	const blocks =
		skill === undefined
			? WORKFLOW_COMMAND_REF_BLOCKS
			: WORKFLOW_COMMAND_REF_BLOCKS.filter(block => block.skill === skill);
	return [...blocks].sort(
		(a, b) => a.skill.localeCompare(b.skill) || a.renderOrder - b.renderOrder || a.blockId.localeCompare(b.blockId),
	);
}

export function renderCommandRefBlock(skill: CanonicalSkcWorkflowSkill, blockId = "state"): RenderedCommandRefBlock {
	const block = WORKFLOW_COMMAND_REF_BLOCKS.find(item => item.skill === skill && item.blockId === blockId);
	if (block === undefined) throw new Error(`Unknown command-reference block: ${skill}/${blockId}`);

	const lines: string[] = [];
	lines.push(block.markers.start);
	lines.push(`### Generated command reference: ${block.blockId}`);
	lines.push("");
	for (const note of block.notes) lines.push(note);
	lines.push("");
	lines.push("Commands:");
	for (const command of block.commands.filter(
		item => item.visibility === "public" && item.includeWhen === "implemented-only",
	)) {
		lines.push(`- \`${command.rendered}\``);
		if (command.note !== undefined) lines.push(`  - ${command.note}`);
	}
	lines.push("");
	lines.push("Examples:");
	for (const example of block.examples) {
		if (example.label !== undefined) lines.push(`- ${example.label}:`);
		lines.push(example.bytes);
	}
	lines.push("");
	lines.push("Aliases and bridges:");
	for (const bridge of block.aliasesAndBridges) lines.push(`- ${bridge.from} -> ${bridge.to}: \`${bridge.rendered}\``);
	lines.push(block.markers.end);
	lines.push("");

	return { skill, blockId: block.blockId, markers: block.markers, bytes: lines.join("\n") };
}
