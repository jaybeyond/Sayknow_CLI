import { describe, expect, it } from "bun:test";
import { Settings } from "@sayknow-cli/coding-agent/config/settings";
import { reconcileSettingsSchema } from "@sayknow-cli/coding-agent/config/settings-schema";
import {
	dedupeRoutingCandidates,
	isTaskModelSpecialty,
	specialtiesForRole,
	specialtySelectorHead,
	specialtySelectorIdentity,
	specialtySupportsRole,
	TASK_MODEL_SPECIALTY_IDS,
	type TaskRoutingCandidate,
	toRoutingCandidates,
} from "@sayknow-cli/coding-agent/config/task-model-specialties";
import { createAgentSession } from "@sayknow-cli/coding-agent/sdk";
import { buildSystemPrompt } from "@sayknow-cli/coding-agent/system-prompt";
import { taskItemSchema } from "@sayknow-cli/coding-agent/task/types";
import { TempDir } from "@sayknow-cli/utils";

describe("task model specialty taxonomy", () => {
	it("exposes exactly the nine bounded ids", () => {
		expect(TASK_MODEL_SPECIALTY_IDS).toEqual([
			"backendArchitecture",
			"frontendDesign",
			"research",
			"implementation",
			"frontendImplementation",
			"debugging",
			"testing",
			"review",
			"security",
		]);
	});

	it("accepts only declared ids", () => {
		expect(isTaskModelSpecialty("frontendDesign")).toBe(true);
		expect(isTaskModelSpecialty("frontenddesign")).toBe(false);
		expect(isTaskModelSpecialty("none")).toBe(false);
		expect(isTaskModelSpecialty("executor")).toBe(false);
		expect(isTaskModelSpecialty(undefined)).toBe(false);
	});

	it("maps each canonical role to its compatible specialties and nothing else", () => {
		expect(specialtiesForRole("planner")).toEqual(["backendArchitecture", "frontendDesign", "research"]);
		expect(specialtiesForRole("architect")).toEqual([
			"backendArchitecture",
			"frontendDesign",
			"research",
			"debugging",
			"review",
			"security",
		]);
		expect(specialtiesForRole("executor")).toEqual([
			"implementation",
			"frontendImplementation",
			"debugging",
			"testing",
		]);
		expect(specialtiesForRole("critic")).toEqual(["review", "security"]);
		// `default` is the main-model assignment target, never a subagent routing role.
		expect(specialtiesForRole("default")).toEqual([]);
		expect(specialtiesForRole("nonexistent-agent")).toEqual([]);
	});

	it("refuses a design specialty on an implementation role while allowing frontendImplementation", () => {
		expect(specialtySupportsRole("frontendDesign", "planner")).toBe(true);
		expect(specialtySupportsRole("frontendDesign", "executor")).toBe(false);
		expect(specialtySupportsRole("frontendImplementation", "executor")).toBe(true);
		expect(specialtySupportsRole("frontendImplementation", "planner")).toBe(false);
		expect(specialtySupportsRole("implementation", "planner")).toBe(false);
		expect(specialtySupportsRole("debugging", "executor")).toBe(true);
		expect(specialtySupportsRole("debugging", "architect")).toBe(true);
		expect(specialtySupportsRole("review", "critic")).toBe(true);
		expect(specialtySupportsRole("review", "architect")).toBe(true);
		expect(specialtySupportsRole("review", "executor")).toBe(false);
		expect(specialtySupportsRole("security", "critic")).toBe(true);
		expect(specialtySupportsRole("security", "architect")).toBe(true);
		expect(specialtySupportsRole("security", "executor")).toBe(false);
		expect(specialtySupportsRole("research", "planner")).toBe(true);
		expect(specialtySupportsRole("research", "architect")).toBe(true);
		expect(specialtySupportsRole("research", "executor")).toBe(false);
	});
});

describe("routing candidate identity", () => {
	it("keeps an explicit thinking suffix as part of the identity", () => {
		expect(specialtySelectorIdentity("  Anthropic/Claude-Opus-5:High ")).toBe("anthropic/claude-opus-5:high");
		expect(specialtySelectorIdentity("anthropic/claude-opus-5:high")).not.toBe(
			specialtySelectorIdentity("anthropic/claude-opus-5:low"),
		);
	});

	it("exposes the provider/model head separately from the suffix", () => {
		expect(specialtySelectorHead("anthropic/claude-opus-5:high")).toBe("anthropic/claude-opus-5");
		expect(specialtySelectorHead("anthropic/claude-opus-5")).toBe("anthropic/claude-opus-5");
	});

	it("expands a configured chain in order and drops blanks", () => {
		expect(toRoutingCandidates(["a/one", "  ", "b/two:high"], "specialty", { specialty: "testing" })).toEqual([
			{ selector: "a/one", source: "specialty", specialty: "testing" },
			{ selector: "b/two:high", source: "specialty", specialty: "testing" },
		]);
		expect(toRoutingCandidates(undefined, "tier", { tier: "fast" })).toEqual([]);
		expect(toRoutingCandidates("", "baseline")).toEqual([]);
	});
});

describe("candidate composition", () => {
	const specialty: TaskRoutingCandidate[] = [
		{ selector: "design/model:high", source: "specialty", specialty: "frontendDesign" },
	];
	const tier: TaskRoutingCandidate[] = [{ selector: "deep/model", source: "tier", tier: "deep" }];
	const baseline: TaskRoutingCandidate[] = [
		{ selector: "role/model", source: "baseline" },
		{ selector: "role/fallback", source: "baseline" },
	];

	it("preserves specialty then tier then baseline order", () => {
		expect(dedupeRoutingCandidates([specialty, tier, baseline]).map(c => c.selector)).toEqual([
			"design/model:high",
			"deep/model",
			"role/model",
			"role/fallback",
		]);
	});

	it("keeps the first occurrence of a repeated identity", () => {
		const repeated = dedupeRoutingCandidates([specialty, specialty, tier]);
		expect(repeated.map(c => c.selector)).toEqual(["design/model:high", "deep/model"]);
	});

	it("attributes a baseline-overlapping selector to baseline even when a specialty listed it first", () => {
		const overlapping: TaskRoutingCandidate[] = [
			{ selector: "role/model", source: "specialty", specialty: "frontendDesign" },
		];
		const composed = dedupeRoutingCandidates([overlapping, baseline]);

		expect(composed).toEqual([
			{ selector: "role/model", source: "baseline" },
			{ selector: "role/fallback", source: "baseline" },
		]);
	});

	it("does not collapse selectors that differ only by thinking suffix", () => {
		const composed = dedupeRoutingCandidates([
			[{ selector: "role/model:high", source: "specialty", specialty: "testing" }],
			[{ selector: "role/model:low", source: "baseline" }],
		]);

		expect(composed.map(c => `${c.selector}:${c.source}`)).toEqual([
			"role/model:high:specialty",
			"role/model:low:baseline",
		]);
	});
});

describe("task.modelRouting.specialtyModels settings validation", () => {
	function reconcile(value: unknown) {
		return reconcileSettingsSchema({ task: { modelRouting: { specialtyModels: value } } });
	}

	it("defaults to an empty record", () => {
		const { report } = reconcile({});
		expect(report.valid).toBe(true);
		expect(report.issues).toEqual([]);
	});

	it("accepts every declared specialty key, as a selector or a chain", () => {
		const { report } = reconcile({
			backendArchitecture: "a/backend",
			frontendDesign: ["a/design:high", "b/design"],
			research: "a/research",
			implementation: "a/impl",
			frontendImplementation: "a/fe-impl:high",
			debugging: "a/debug:high",
			testing: "a/test",
			review: "a/review:xhigh",
			security: "a/sec:high",
		});
		expect(report.valid).toBe(true);
		expect(report.issues).toEqual([]);
	});

	it("rejects an unknown or misspelled key instead of silently keeping it", () => {
		const { report } = reconcile({ frontenddesign: "a/design" });
		const issue = report.issues.find(i => i.path === "task.modelRouting.specialtyModels.frontenddesign");

		expect(report.valid).toBe(false);
		expect(issue?.kind).toBe("invalid");
		expect(issue?.detail).toContain("Unknown key");
	});

	it("rejects a legacy-looking key that is not part of the taxonomy", () => {
		const { report } = reconcile({ frontend: "a/design" });
		expect(report.valid).toBe(false);
		expect(report.issues.some(i => i.path === "task.modelRouting.specialtyModels.frontend")).toBe(true);
	});

	it("rejects a malformed value under a valid key", () => {
		const { report } = reconcile({ testing: 42 });
		const issue = report.issues.find(i => i.path === "task.modelRouting.specialtyModels.testing");

		expect(report.valid).toBe(false);
		expect(issue?.detail).toBe("Expected model-selector-value.");
	});
});

describe("task item `specialty`", () => {
	const base = { id: "FrontendBuild", description: "ui", assignment: "Build the settings screen per the spec." };

	it("accepts every bounded id and nothing else", () => {
		for (const specialty of TASK_MODEL_SPECIALTY_IDS) {
			expect(taskItemSchema.safeParse({ ...base, specialty }).success).toBe(true);
		}
		// A free-form label would silently route nowhere; the schema must refuse it
		// so the caller learns the id set instead of shipping an inert spawn.
		expect(taskItemSchema.safeParse({ ...base, specialty: "frontend" }).success).toBe(false);
		expect(taskItemSchema.safeParse({ ...base, specialty: "" }).success).toBe(false);
	});

	it("is optional", () => {
		expect(taskItemSchema.safeParse(base).success).toBe(true);
	});
});

describe("delegation prompt guidance for configured specialties", () => {
	it("includes configured specialties in the main system prompt and omits them for subagents", async () => {
		const main = await buildSystemPrompt({
			toolNames: ["read", "task"],
			eagerTasks: true,
			configuredSpecialties: ["frontendImplementation", "debugging", "security"],
		});
		const mainText = main.systemPrompt.join("\n");
		expect(mainText).toContain("<delegation>");
		expect(mainText).toContain("`frontendImplementation`");
		expect(mainText).toContain("`debugging`");
		expect(mainText).toContain("`security`");

		const child = await buildSystemPrompt({
			toolNames: ["read", "task"],
			eagerTasks: true,
			configuredSpecialties: ["frontendImplementation", "debugging", "security"],
			subagent: true,
		});
		expect(child.systemPrompt.join("\n")).not.toContain("`frontendImplementation`");
	});

	it("auto-enables delegation guidance when specialty models are set, while honoring explicit task.eager=false", async () => {
		using cwd = TempDir.createSync("@skc-specialty-delegation-cwd-");
		using agentDir = TempDir.createSync("@skc-specialty-delegation-agent-");

		const auto = await createAgentSession({
			cwd: cwd.path(),
			agentDir: agentDir.path(),
			settings: Settings.isolated({
				"task.modelRouting.specialtyModels": {
					frontendImplementation: "openai-codex/gpt-6.2-sol:high",
					security: "anthropic/claude-opus-5-5:high",
				},
			}),
		});
		try {
			const promptText = auto.session.systemPrompt.join("\n");
			expect(promptText).toContain("<delegation>");
			expect(promptText).toContain("`frontendImplementation`");
			expect(promptText).toContain("`security`");
		} finally {
			await auto.session.dispose();
		}

		const optedOut = await createAgentSession({
			cwd: cwd.path(),
			agentDir: agentDir.path(),
			settings: Settings.isolated({
				"task.eager": false,
				"task.modelRouting.specialtyModels": {
					frontendImplementation: "openai-codex/gpt-6.2-sol:high",
				},
			}),
		});
		try {
			expect(optedOut.session.systemPrompt.join("\n")).not.toContain("<delegation>");
		} finally {
			await optedOut.session.dispose();
		}
	});
});
