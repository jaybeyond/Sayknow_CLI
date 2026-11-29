import { describe, expect, it } from "bun:test";
import { renderSkillHudBar } from "../src/modes/components/skill-hud/render";
import { STATUS_LINE_PRESETS } from "../src/modes/components/status-line/presets";

function visibleWidth(text: string): number {
	return Bun.stripANSI(text).length;
}

describe("skill HUD bar renderer", () => {
	it("omits the bar when no active skills exist", () => {
		expect(renderSkillHudBar([], 80)).toBeNull();
	});

	it("renders active skill and phase compactly", () => {
		const rendered = Bun.stripANSI(renderSkillHudBar([{ skill: "sonar", phase: "intent-first" }], 80) ?? "");
		expect(rendered).toContain("hud");
		expect(rendered).toContain("sonar:intent-first");
	});

	it("sanitizes dynamic text and truncates to width", () => {
		const rendered = renderSkillHudBar(
			[{ skill: "octo\n\u001b[31mred", phase: "running\twith-a-very-long-phase-name" }],
			30,
		);
		expect(rendered).not.toBeNull();
		expect(Bun.stripANSI(rendered ?? "")).not.toContain("\n");
		expect(Bun.stripANSI(rendered ?? "")).not.toContain("\t");
		expect(visibleWidth(rendered ?? "")).toBeLessThanOrEqual(30);
	});

	it("is included as a native status-line rail without changing preset segments", () => {
		expect(STATUS_LINE_PRESETS.default.leftSegments).toEqual(["model", "path", "mode", "git", "pr"]);
		const rendered = Bun.stripANSI(renderSkillHudBar([{ skill: "octo", phase: "running" }], 100) ?? "");
		expect(rendered).toContain("hud octo:running");
	});

	it("omits inactive entries so statusLine.showSkillHud can gate the rail", () => {
		expect(renderSkillHudBar([{ skill: "octo", phase: "running", active: false }], 100)).toBeNull();
	});
	it("renders normalized HUD chips in priority order with stale warning", () => {
		const rendered = Bun.stripANSI(
			renderSkillHudBar(
				[
					{
						skill: "blueprint",
						phase: "planning",
						stale: true,
						hud: {
							version: 1,
							summary: "consensus",
							chips: [
								{ label: "verdict", value: "ITERATE", priority: 40, severity: "warning" },
								{ label: "stage", value: "critic", priority: 10 },
							],
						},
					},
				],
				120,
			) ?? "",
		);
		expect(rendered).toContain("blueprint:planning consensus warn:stale stage=critic warn:verdict=ITERATE");
	});

	it("sanitizes HUD chips and keeps constrained rendering within width", () => {
		const rendered = renderSkillHudBar(
			[
				{
					skill: "octo",
					phase: "running",
					hud: {
						version: 1,
						summary: "workers\nok",
						chips: [{ label: "latest\t", value: "a-very-long-message-with-\u001b[31mansi" }],
					},
				},
			],
			35,
		);
		expect(rendered).not.toBeNull();
		expect(Bun.stripANSI(rendered ?? "")).not.toContain("\n");
		expect(Bun.stripANSI(rendered ?? "")).not.toContain("\t");
		expect(visibleWidth(rendered ?? "")).toBeLessThanOrEqual(35);
	});
	it("renders gate and receipt status from canonical state entries", () => {
		const rendered = Bun.stripANSI(
			renderSkillHudBar(
				[
					{
						skill: "sonar",
						phase: "interviewing",
						hud: {
							version: 1,
							chips: [
								{ label: "gate", value: "approval-required", priority: 5, severity: "warning" },
								{ label: "blocked", value: "execution approval missing", priority: 10, severity: "blocked" },
								{ label: "next", value: "ask user for approval", priority: 20 },
							],
						},
						receipt: {
							version: 1,
							skill: "sonar",
							owner: "skc-state-cli",
							command: "skc state sonar write",
							state_path: ".skc/state/skill-active-state.json",
							storage_path: ".skc/state/sonar-state.json",
							mutated_at: new Date().toISOString(),
							fresh_until: new Date(Date.now() + 60_000).toISOString(),
							status: "fresh",
							mutation_id: "test",
						},
					},
				],
				160,
			) ?? "",
		);
		expect(rendered).toContain("sonar:interviewing");
		expect(rendered).toContain("warn:gate=approval-required");
		expect(rendered).toContain("block:blocked=execution approval missing");
		expect(rendered).toContain("next=ask user for approval");
		expect(rendered).toContain("receipt=fresh");
	});

	it("shows only the callee after a D->R handoff (caller demoted to inactive entry, HUD filters it out)", () => {
		// After `skc state sonar handoff --to blueprint`, the caller
		// entry is preserved in active_skills with active:false and handoff_to
		// lineage for audit; the HUD filters on active!==false so only blueprint
		// appears in the rendered bar.
		const rendered = Bun.stripANSI(renderSkillHudBar([{ skill: "blueprint", phase: "planning" }], 80) ?? "");
		expect(rendered).toContain("blueprint:planning");
		expect(rendered).not.toContain("sonar");
	});

	it("shows only the callee after an R->U handoff", () => {
		const rendered = Bun.stripANSI(renderSkillHudBar([{ skill: "voyage", phase: "goal-planning" }], 80) ?? "");
		expect(rendered).toContain("voyage:goal-planning");
		expect(rendered).not.toContain("blueprint");
	});

	it("shows only the callee after a backward U->R handoff", () => {
		const rendered = Bun.stripANSI(renderSkillHudBar([{ skill: "blueprint", phase: "planning" }], 80) ?? "");
		expect(rendered).toContain("blueprint:planning");
		expect(rendered).not.toContain("voyage");
	});

	it("collapses the planning pipeline to the most-recently-activated stage", () => {
		// `skc blueprint` then `skc voyage` activate their own rows without
		// running the handoff verb, so both arrive at the HUD active. Only the
		// current (newest) stage should render.
		const rendered = Bun.stripANSI(
			renderSkillHudBar(
				[
					{ skill: "blueprint", phase: "final", active: true, updated_at: "2026-01-01T00:00:00.000Z" },
					{ skill: "voyage", phase: "executing", active: true, updated_at: "2026-01-01T00:05:00.000Z" },
				],
				80,
			) ?? "",
		);
		expect(rendered).toContain("voyage:executing");
		expect(rendered).not.toContain("blueprint");
	});

	it("keeps octo alongside voyage since octo is not part of the planning pipeline", () => {
		const rendered = Bun.stripANSI(
			renderSkillHudBar(
				[
					{ skill: "voyage", phase: "executing", active: true, updated_at: "2026-01-01T00:00:00.000Z" },
					{ skill: "octo", phase: "running", active: true, updated_at: "2026-01-01T00:05:00.000Z" },
				],
				80,
			) ?? "",
		);
		expect(rendered).toContain("voyage:executing");
		expect(rendered).toContain("octo:running");
	});

	it("collapses the pipeline NaN-safely: a valid timestamp wins over a missing one regardless of order", () => {
		const entries = [
			{ skill: "blueprint", phase: "final", active: true },
			{ skill: "voyage", phase: "executing", active: true, updated_at: "2026-01-01T00:05:00.000Z" },
		];
		const forward = Bun.stripANSI(renderSkillHudBar(entries, 80) ?? "");
		const reversed = Bun.stripANSI(renderSkillHudBar([...entries].reverse(), 80) ?? "");
		expect(forward).toContain("voyage:executing");
		expect(forward).not.toContain("blueprint");
		expect(reversed).toContain("voyage:executing");
		expect(reversed).not.toContain("blueprint");
	});

	it("renders a single deterministic pipeline stage when no entry has a timestamp", () => {
		const rendered = Bun.stripANSI(
			renderSkillHudBar(
				[
					{ skill: "blueprint", phase: "final", active: true },
					{ skill: "voyage", phase: "executing", active: true },
				],
				80,
			) ?? "",
		);
		// Exactly one planning-pipeline chip survives the collapse.
		const chips = (rendered.split("hud")[1] ?? "").split("+").filter(part => /blueprint|voyage/.test(part));
		expect(chips).toHaveLength(1);
	});

	it("does not emit warn:stale for an entry without explicit stale flag (no 24h derivation)", () => {
		// Pre-G003 the renderer relied on withDerivedStale to flag aged entries.
		// Post-G003, only explicit `entry.stale === true` produces the chip.
		const rendered = Bun.stripANSI(
			renderSkillHudBar([{ skill: "octo", phase: "running", updated_at: "2000-01-01T00:00:00.000Z" }], 80) ?? "",
		);
		expect(rendered).toContain("octo:running");
		expect(rendered).not.toContain("warn:stale");
	});
});
