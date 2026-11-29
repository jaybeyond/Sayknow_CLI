import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@sayknow-cli/agent-core";
import {
	activeSnapshotPath,
	modeStatePath,
	sessionStateDir,
} from "@sayknow-cli/coding-agent/skc-runtime/session-layout";
import { runNativeStateCommand } from "@sayknow-cli/coding-agent/skc-runtime/state-runtime";
import {
	assertSonarMutationRawPathsAllowed,
	BLUEPRINT_MUTATION_BLOCK_MESSAGE,
	getSonarMutationDecision,
	SONAR_MUTATION_BLOCK_MESSAGE,
	VOYAGE_GOAL_PLANNING_MUTATION_BLOCK_MESSAGE,
} from "@sayknow-cli/coding-agent/skill-state/sonar-mutation-guard";
import { ToolError } from "@sayknow-cli/coding-agent/tools/tool-errors";
import { logger } from "@sayknow-cli/utils";

const tempRoots: string[] = [];

async function makeTempRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "skc-sonar-guard-"));
	tempRoots.push(root);
	return root;
}

async function writeActiveSonar(cwd: string, sessionId = "session-a", phase = "interviewing"): Promise<void> {
	const now = new Date().toISOString();
	const sessionDir = sessionStateDir(cwd, sessionId);
	await fs.mkdir(sessionDir, { recursive: true });
	const activeState = {
		version: 1,
		active: true,
		skill: "sonar",
		phase,
		updated_at: now,
		active_skills: [
			{
				skill: "sonar",
				phase,
				active: true,
				updated_at: now,
				session_id: sessionId,
			},
		],
	};
	await Bun.write(activeSnapshotPath(cwd, sessionId), `${JSON.stringify(activeState, null, 2)}\n`);
	await Bun.write(
		modeStatePath(cwd, sessionId, "sonar"),
		`${JSON.stringify({ active: true, current_phase: phase, session_id: sessionId }, null, 2)}\n`,
	);
}

async function writeActiveSkill(
	cwd: string,
	skill: "sonar" | "blueprint" | "voyage" | "octo",
	phase: string,
	sessionId = "session-a",
): Promise<void> {
	const now = new Date().toISOString();
	const sessionDir = sessionStateDir(cwd, sessionId);
	await fs.mkdir(sessionDir, { recursive: true });
	const activeState = {
		version: 1,
		active: true,
		skill,
		phase,
		updated_at: now,
		active_skills: [{ skill, phase, active: true, updated_at: now, session_id: sessionId }],
	};
	await Bun.write(activeSnapshotPath(cwd, sessionId), `${JSON.stringify(activeState, null, 2)}\n`);
	await Bun.write(
		modeStatePath(cwd, sessionId, skill),
		`${JSON.stringify({ active: true, current_phase: phase, session_id: sessionId }, null, 2)}\n`,
	);
}

function tool(name: string, extra: Record<string, unknown> = {}): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: {} as never,
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		...extra,
	} as AgentTool;
}

function parseStateCommandJson(stdout: string | undefined): Record<string, unknown> {
	if (!stdout) throw new Error("missing state command stdout");
	return JSON.parse(stdout) as Record<string, unknown>;
}

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe("sonar mutation guard", () => {
	it("blocks product write/edit/ast_edit targets while sonar is active", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);

		for (const [name, args, extra = {}] of [
			["write", { path: "packages/coding-agent/src/foo.ts", content: "x" }],
			["edit", { path: "src/foo.ts", edits: [{ old_text: "a", new_text: "b" }] }],
			[
				"edit",
				{ input: "*** Begin Patch\n*** Update File: src/foo.ts\n@@\n-a\n+b\n*** End Patch\n" },
				{ mode: "apply_patch", customWireName: "apply_patch" },
			],
			["ast_edit", { paths: ["packages/**"], ops: [{ pat: "foo", out: "bar" }] }],
		] as const) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool(name, extra),
				args,
			});
			expect(decision.blocked).toBe(true);
			expect(decision.reason).toBe("phase-boundary");
			expect(decision.message).toBe(SONAR_MUTATION_BLOCK_MESSAGE);
			expect(decision.message).toContain("handoff/spec before code edits");
		}
	});

	it("blocks direct planning artifact tools and canonical workflow state targets", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);

		for (const rawPath of [".skc/specs/sonar-x.md", ".skc/plans/plan.md"]) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.reason).toBe("skc-target");
			expect(decision.message).toContain("runtime-owned");
		}

		const blockedCases: Array<[string, AgentTool, unknown]> = [
			["write active", tool("write"), { path: ".skc/state/skill-active-state.json", content: "{}" }],
			[
				"write session active legacy",
				tool("write"),
				{ path: ".skc/state/sessions/session-a/skill-active-state.json", content: "{}" },
			],
			[
				"write session active generated",
				tool("write"),
				{ path: ".skc/_session-session-a/state/skill-active-state.json", content: "{}" },
			],
			...(["sonar", "blueprint", "voyage", "octo"] as const).map(
				skill =>
					[
						`write ${skill}`,
						tool("write"),
						{ path: `.skc/state/sessions/session-a/${skill}-state.json`, content: "{}" },
					] as [string, AgentTool, unknown],
			),
			...(["sonar", "blueprint", "voyage", "octo"] as const).map(
				skill =>
					[
						`write generated ${skill}`,
						tool("write"),
						{ path: `.skc/_session-session-a/state/${skill}-state.json`, content: "{}" },
					] as [string, AgentTool, unknown],
			),
			[
				"apply_patch state",
				tool("edit", { mode: "apply_patch", customWireName: "apply_patch" }),
				{
					input: "*** Begin Patch\n*** Update File: .skc/state/octo-state.json\n@@\n-a\n+b\n*** End Patch\n",
				},
			],
			[
				"vim state",
				tool("edit", { mode: "vim" }),
				{ file: "src/foo.ts", steps: [{ kbd: [":edit .skc/state/sessions/session-a/blueprint-state.json<CR>"] }] },
			],
			[
				"ast_edit state",
				tool("ast_edit"),
				{ paths: [".skc/state/**/octo-state.json"], ops: [{ pat: "foo", out: "bar" }] },
			],
		];

		for (const [, targetTool, args] of blockedCases) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: targetTool,
				args,
			});
			expect(decision.blocked).toBe(true);
			if (decision.reason === "workflow-state-target" || decision.reason === "skc-target") {
				expect(decision.message).toContain("runtime-owned");
			} else {
				expect(decision.message).toBe(SONAR_MUTATION_BLOCK_MESSAGE);
			}
		}
	});

	it("allows neutral temp scratch but blocks in-project / non-temp writes during active sonar", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);

		// Neutral temp scratch outside the project tree stays writable so specs can be
		// staged and fed to `skc sonar --write --spec <path>`.
		for (const rawPath of [path.join(os.tmpdir(), "sonar-scratch.md"), "/tmp/sonar-scratch.md"]) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect(decision.blocked).toBe(false);
		}

		// In-project and unresolvable targets remain blocked at the phase boundary.
		for (const rawPath of ["agent://123", "product/archive.zip:product.ts", "data.sqlite:rows:1", "src/product.ts"]) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toBe(SONAR_MUTATION_BLOCK_MESSAGE);
		}

		for (const rawPath of [".skc/specs-evil/plan.md", ".skc/stateful/data.json"]) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: rawPath, content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toContain("runtime-owned");
		}

		const mixed = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("ast_edit"),
			args: { paths: [".skc/state/sonar-state.json", "packages/**"], ops: [{ pat: "foo", out: "bar" }] },
		});
		expect(mixed.blocked).toBe(true);
	});

	it("allows read-only bash during active sonar when no mutation target is extracted", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);

		for (const command of [
			"git status --short",
			"rg sonar packages/coding-agent/src",
			"cat packages/coding-agent/package.json",
			"sed -n '1,80p' packages/coding-agent/src/skill-state/sonar-mutation-guard.ts",
			"bun test packages/coding-agent/test/sonar-mutation-guard.test.ts",
		]) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(false);
			expect(decision.targets).toEqual([]);
		}
	});

	it("blocks mutating bash targets during active sonar", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);

		for (const command of [
			"rm .skc/state/sonar-state.json",
			"tee src/product.ts",
			"cat <<EOF > src/product.ts\nx\nEOF",
		]) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.targets.length).toBeGreaterThan(0);
		}

		for (const command of [
			"mkdir -p .skc/specs",
			"cp source.md .skc/specs/sonar-x.md",
			"cat source.md > .skc/specs/sonar-x.md",
		]) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(false);
			expect(decision.targets.length).toBeGreaterThan(0);
		}
	});

	it("blocks vim file-switches into .skc", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);

		const decision = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("edit", { mode: "vim" }),
			args: {
				file: "packages/coding-agent/src/product.ts",
				steps: [{ kbd: [":edit .skc/specs/sonar-x.md<CR>", "iunsafe"] }],
			},
		});

		expect(decision.blocked).toBe(true);
		expect(decision.message).toContain("runtime-owned");
	});

	it("does not block after sonar reaches a terminal phase", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd, "session-a", "complete");

		const decision = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(decision.blocked).toBe(false);
	});

	it("allows direct work after the sonar suitability gate clears seeded state", async () => {
		const cwd = await makeTempRoot();
		const sessionId = "session-a";
		await writeActiveSonar(cwd, sessionId);

		const beforeClear = await getSonarMutationDecision({
			cwd,
			sessionId,
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(beforeClear.blocked).toBe(true);

		const clear = await runNativeStateCommand(
			["clear", "--mode", "sonar", "--session-id", sessionId, "--force", "--json"],
			cwd,
		);
		expect(clear.status).toBe(0);
		expect(parseStateCommandJson(clear.stdout)).toMatchObject({
			ok: true,
			skill: "sonar",
			active: false,
			current_phase: "complete",
		});

		const afterClear = await getSonarMutationDecision({
			cwd,
			sessionId,
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(afterClear.blocked).toBe(false);
	});

	it("allows writes and logs when sonar mode state is invalid", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);
		await Bun.write(
			modeStatePath(cwd, "session-a", "sonar"),
			JSON.stringify({ active: "yes", current_phase: "interviewing", session_id: "session-a" }),
		);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "src/product.ts", content: "x" },
			});
			expect(decision.blocked).toBe(false);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain("skc skill-state: invalid mode-state at");
		} finally {
			warn.mockRestore();
		}
	});

	it("allows writes and logs when sonar mode state is corrupt JSON", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);
		await Bun.write(modeStatePath(cwd, "session-a", "sonar"), "{");
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "src/product.ts", content: "x" },
			});
			expect(decision.blocked).toBe(false);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain("invalid JSON");
		} finally {
			warn.mockRestore();
		}
	});

	it("guards deferred ast_edit apply targets unless force override is explicit", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);

		for (const rawPaths of [["src/product.ts"], [".skc/specs/sonar-x.md"], []]) {
			await expect(
				assertSonarMutationRawPathsAllowed({
					cwd,
					sessionId: "session-a",
					rawPaths,
				}),
			).rejects.toBeInstanceOf(ToolError);
		}
		await expect(
			assertSonarMutationRawPathsAllowed({
				cwd,
				sessionId: "session-a",
				rawPaths: ["src/product.ts"],
				forceOverride: true,
			}),
		).resolves.toBeUndefined();
	});

	it("blocks product mutation during active blueprint and allows neutral temp scratch", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "blueprint", "planner");

		const blocked = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(blocked.blocked).toBe(true);
		expect(blocked.reason).toBe("phase-boundary");
		expect(blocked.message).toBe(BLUEPRINT_MUTATION_BLOCK_MESSAGE);

		const temp = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "/tmp/blueprint-scratch.md", content: "x" },
		});
		expect(temp.blocked).toBe(false);

		const skcBash = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("bash"),
			args: { command: "skc blueprint --write --stage planner --stage_n 1 --artifact /tmp/plan.md" },
		});
		expect(skcBash.blocked).toBe(false);
	});

	it("blocks product mutation only during the voyage goal-planning phase", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "voyage", "goal-planning");

		const planning = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(planning.blocked).toBe(true);
		expect(planning.reason).toBe("phase-boundary");
		expect(planning.message).toBe(VOYAGE_GOAL_PLANNING_MUTATION_BLOCK_MESSAGE);

		await writeActiveSkill(cwd, "voyage", "active");
		const executing = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(executing.blocked).toBe(false);
	});

	it("does not block product mutation while octo is active", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "octo", "running");

		const decision = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(decision.blocked).toBe(false);
	});

	it("keeps blocking blueprint at the pre-approval terminal phases (final, handoff)", async () => {
		const cwd = await makeTempRoot();
		for (const phase of ["final", "handoff"]) {
			await writeActiveSkill(cwd, "blueprint", phase);
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("write"),
				args: { path: "src/product.ts", content: "x" },
			});
			expect(decision.blocked).toBe(true);
			expect(decision.message).toBe(BLUEPRINT_MUTATION_BLOCK_MESSAGE);
		}
	});

	it("keeps blocking sonar through its handoff phase but releases on complete", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "sonar", "handoff");
		const handoff = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(handoff.blocked).toBe(true);

		await writeActiveSkill(cwd, "sonar", "complete");
		const complete = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(complete.blocked).toBe(false);
	});

	it("re-blocks when a planning skill is re-activated after an executor goal completes (skill return)", async () => {
		const cwd = await makeTempRoot();
		// voyage finished executing -> not blocked.
		await writeActiveSkill(cwd, "voyage", "complete");
		const afterComplete = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(afterComplete.blocked).toBe(false);

		// Returning to blueprint re-activates the planning posture.
		await writeActiveSkill(cwd, "blueprint", "planner");
		const afterReturn = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(afterReturn.blocked).toBe(true);
		expect(afterReturn.message).toBe(BLUEPRINT_MUTATION_BLOCK_MESSAGE);
	});

	it("follows the current skill after a handoff demotes the prior planning skill", async () => {
		const cwd = await makeTempRoot();
		const sessionId = "session-a";
		const now = new Date().toISOString();
		const sessionDir = sessionStateDir(cwd, sessionId);
		await fs.mkdir(sessionDir, { recursive: true });
		// A real handoff demotes the prior planning skill to active:false and promotes the
		// executor. The demoted sonar entry must not keep blocking the executor.
		await Bun.write(
			activeSnapshotPath(cwd, sessionId),
			`${JSON.stringify(
				{
					version: 1,
					active: true,
					skill: "voyage",
					phase: "active",
					updated_at: now,
					active_skills: [
						{ skill: "voyage", phase: "active", active: true, updated_at: now, session_id: sessionId },
						{
							skill: "sonar",
							phase: "handoff",
							active: false,
							updated_at: now,
							session_id: sessionId,
							handoff_to: "voyage",
						},
					],
				},
				null,
				2,
			)}\n`,
		);
		await Bun.write(
			modeStatePath(cwd, sessionId, "voyage"),
			`${JSON.stringify({ active: true, current_phase: "active", session_id: sessionId }, null, 2)}\n`,
		);
		await Bun.write(
			modeStatePath(cwd, sessionId, "sonar"),
			`${JSON.stringify({ active: false, current_phase: "handoff", session_id: sessionId }, null, 2)}\n`,
		);

		const decision = await getSonarMutationDecision({
			cwd,
			sessionId,
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(decision.blocked).toBe(false);
	});

	it("blocks product-mutating bash during a planning phase but allows sanctioned skc and artifact writes", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSkill(cwd, "blueprint", "planner");

		for (const command of [
			"skc blueprint --write --stage planner --artifact /tmp/p.md ; tee src/product.ts",
			"echo x > src/product.ts",
			"skc state read && echo x | tee src/product.ts",
			"skc state read && echo x > .skc/state/foo.json",
			"skc blueprint --write --stage planner --artifact /tmp/p.md\ntouch src/product.ts",
			"skc state read\nrm .skc/state/foo.json",
			"sed -i s/a/b/ src/product.ts",
			'python -c \'open("src/product.ts", "w").write("x")\'',
			"dd if=/dev/null of=src/product.ts",
			"truncate -s 0 src/product.ts",
			'python <<PY\nopen("src/product.ts", "w").write("x")\nPY',
		]) {
			const decision = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(decision.blocked).toBe(true);
		}

		for (const command of [
			"skc blueprint --write --stage planner --artifact /tmp/p.md",
			"cat sample.md > .skc/specs/sonar-sample.md",
		]) {
			const allowed = await getSonarMutationDecision({
				cwd,
				sessionId: "session-a",
				tool: tool("bash"),
				args: { command },
			});
			expect(allowed.blocked).toBe(false);
		}
	});

	it("selects the most-recently-updated workflow skill when several are momentarily active", async () => {
		const cwd = await makeTempRoot();
		const sessionId = "session-a";
		const sessionDir = sessionStateDir(cwd, sessionId);
		await fs.mkdir(sessionDir, { recursive: true });
		const older = new Date(Date.now() - 60_000).toISOString();
		const newer = new Date().toISOString();
		// Stale blueprint `final` (older) coexists with a newer voyage executor; the
		// newer executor must win so product mutation is allowed.
		await Bun.write(
			activeSnapshotPath(cwd, sessionId),
			`${JSON.stringify(
				{
					version: 1,
					active: true,
					skill: "blueprint",
					phase: "final",
					updated_at: older,
					active_skills: [
						{ skill: "blueprint", phase: "final", active: true, updated_at: older, session_id: sessionId },
						{ skill: "voyage", phase: "active", active: true, updated_at: newer, session_id: sessionId },
					],
				},
				null,
				2,
			)}\n`,
		);
		await Bun.write(
			modeStatePath(cwd, sessionId, "blueprint"),
			`${JSON.stringify({ active: true, current_phase: "final", session_id: sessionId }, null, 2)}\n`,
		);
		await Bun.write(
			modeStatePath(cwd, sessionId, "voyage"),
			`${JSON.stringify({ active: true, current_phase: "active", session_id: sessionId }, null, 2)}\n`,
		);

		const decision = await getSonarMutationDecision({
			cwd,
			sessionId,
			tool: tool("write"),
			args: { path: "src/product.ts", content: "x" },
		});
		expect(decision.blocked).toBe(false);
	});

	it("blocks a temp symlink whose real target is inside the project tree", async () => {
		const cwd = await makeTempRoot();
		await writeActiveSonar(cwd);
		await fs.mkdir(path.join(cwd, "src"), { recursive: true });
		const linkDir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-guard-symlink-"));
		tempRoots.push(linkDir);
		const link = path.join(linkDir, "into-repo");
		await fs.symlink(path.join(cwd, "src"), link);

		const decision = await getSonarMutationDecision({
			cwd,
			sessionId: "session-a",
			tool: tool("write"),
			args: { path: path.join(link, "product.ts"), content: "x" },
		});
		expect(decision.blocked).toBe(true);
	});

	it("blocks .skc raw paths in deferred ast_edit apply even with no planning skill or forceOverride", async () => {
		const cwd = await makeTempRoot();
		await expect(assertSonarMutationRawPathsAllowed({ cwd, rawPaths: [".skc/specs/x.md"] })).rejects.toBeInstanceOf(
			ToolError,
		);
		await expect(
			assertSonarMutationRawPathsAllowed({
				cwd,
				rawPaths: [".skc/state/blueprint-state.json"],
				forceOverride: true,
			}),
		).rejects.toBeInstanceOf(ToolError);
	});
});
