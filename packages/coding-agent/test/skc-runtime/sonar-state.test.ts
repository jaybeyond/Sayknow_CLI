import { describe, expect, it } from "bun:test";
import { deriveSonarHud } from "@sayknow-cli/coding-agent/skill-state/workflow-hud";
import {
	assertSonarEnvelopeInputLimits,
	assertSonarInputWithinLimit,
	assertSonarIntentReview,
	assertSonarStructuredResponseWithinLimit,
	createSonarIntentManifest,
	deriveRoundKey,
	isSonarFreeTextField,
	MAX_INITIAL_CONTEXT_LENGTH,
	MAX_SONAR_STRUCTURED_RESPONSE_LENGTH,
	MAX_USER_RESPONSE_LENGTH,
	mergeSonarEnvelope,
	mergeSonarRounds,
	normalizeSonarEnvelope,
	reviewSonarIntent,
	SONAR_FREETEXT_FIELDS,
	sonarObservedIntentDigest,
} from "../../src/skc-runtime/sonar-state";

function inner(envelope: { state?: Record<string, unknown> }): Record<string, unknown> {
	return (envelope.state ?? {}) as Record<string, unknown>;
}

describe("sonar-state: normalizeSonarEnvelope", () => {
	it("hoists flattened legacy transcript fields into nested state and strips the top-level copy", () => {
		const normalized = normalizeSonarEnvelope({
			skill: "sonar",
			current_phase: "interviewing",
			rounds: [{ round_key: "k1", round: 1, lifecycle: "answered" }],
			current_ambiguity: 0.5,
			topology: { last_targeted_component_id: "api" },
			threshold: 0.05,
		});
		expect(inner(normalized).rounds).toEqual([{ round_key: "k1", round: 1, lifecycle: "answered" }]);
		expect(inner(normalized).current_ambiguity).toBe(0.5);
		expect((inner(normalized).topology as Record<string, unknown>).last_targeted_component_id).toBe("api");
		expect("rounds" in normalized).toBe(false);
		expect("current_ambiguity" in normalized).toBe(false);
		expect("topology" in normalized).toBe(false);
		// `threshold` is legitimately dual: kept at the top level and mirrored into state.
		expect(normalized.threshold).toBe(0.05);
		expect(inner(normalized).threshold).toBe(0.05);
	});

	it("is idempotent on an already-canonical envelope", () => {
		const once = normalizeSonarEnvelope({
			skill: "sonar",
			state: { rounds: [{ round_key: "k1", round: 1, lifecycle: "scored", ambiguity: 0.4 }], established_facts: [] },
		});
		const twice = normalizeSonarEnvelope(once);
		expect(twice).toEqual(once);
	});

	it("defaults rounds/established_facts and preserves unknown fields", () => {
		const normalized = normalizeSonarEnvelope({
			state: { initial_idea: "x" },
			custom_unknown: { keep: true },
		});
		expect(inner(normalized).rounds).toEqual([]);
		expect(inner(normalized).established_facts).toEqual([]);
		expect(inner(normalized).initial_idea).toBe("x");
		expect(normalized.custom_unknown).toEqual({ keep: true });
	});
});

describe("sonar-state: mergeSonarRounds", () => {
	it("merges scoring into the same durable key without appending", () => {
		const answered = { round_key: "iv::r:1::q:q1", round: 1, lifecycle: "answered", question_hash: "h" };
		const scored = { round_key: "iv::r:1::q:q1", round: 1, lifecycle: "scored", ambiguity: 0.4 };
		const merged = mergeSonarRounds([answered], [scored]);
		expect(merged).toHaveLength(1);
		expect(merged[0].lifecycle).toBe("scored");
		expect(merged[0].ambiguity).toBe(0.4);
		expect(merged[0].question_hash).toBe("h");
	});

	it("preserves distinct opaque legacy rounds verbatim and dedupes exact copies", () => {
		const a = { n: 1, transcript: "full" };
		const b = { n: 2, transcript: "full" };
		const merged = mergeSonarRounds([a], [a, b]);
		expect(merged).toEqual([a, b]);
	});

	it("never collapses distinct legacy rounds that share a round number", () => {
		const merged = mergeSonarRounds(
			[],
			[
				{ round: 1, note: "first" },
				{ round: 1, note: "second" },
			],
		);
		expect(merged).toHaveLength(2);
	});

	it("synthesizes a stable durable key from question_id when round_key is absent", () => {
		const answered = { round: 2, question_id: "q2", lifecycle: "answered" };
		const scored = { round: 2, question_id: "q2", lifecycle: "scored", ambiguity: 0.3 };
		const merged = mergeSonarRounds([answered], [scored]);
		expect(merged).toHaveLength(1);
		expect(merged[0].round_key).toBe(deriveRoundKey(undefined, { round: 2, questionId: "q2" }));
	});
});

describe("sonar-state: mergeSonarEnvelope", () => {
	it("accepts branded state fields while preserving the legacy disk shape", () => {
		const incoming = {
			research_rounds: [1],
			state: { autofill_rounds: [2], autofill_streak: 1, panel_reviews: [{ round: 2 }], panel_failures: 3 },
		};
		const merged = mergeSonarEnvelope({}, incoming);
		expect(merged.research_rounds).toBeUndefined();
		expect(inner(merged)).toEqual({
			rounds: [],
			established_facts: [],
			auto_researched_rounds: [1],
			auto_answered_rounds: [2],
			auto_answer_streak: 1,
			lateral_reviews: [{ round: 2 }],
			lateral_panel_failures: 3,
		});
		expect(incoming.state.autofill_rounds).toEqual([2]);
	});

	it("repairs duplicate stored aliases but rejects a mixed authored update", () => {
		const stored = {
			autofill_rounds: [2, 3],
			state: { auto_answered_rounds: [1, 2], auto_answer_streak: 1, autofill_streak: 2 },
		};
		const merged = inner(mergeSonarEnvelope(stored, { state: {} }));
		expect(merged.auto_answered_rounds).toEqual([1, 2, 3]);
		expect(merged.auto_answer_streak).toBe(2);
		expect(merged.autofill_streak).toBeUndefined();
		expect(() => mergeSonarEnvelope({}, stored)).toThrow(
			"Sonar state has both auto_answered_rounds and autofill_rounds; use autofill_rounds only",
		);
	});
	it("preserves existing rounds when an incoming partial state omits them", () => {
		const existing = {
			skill: "sonar",
			state: {
				rounds: [{ round_key: "k1", round: 1, lifecycle: "scored", ambiguity: 0.5 }],
				established_facts: [],
				interview_id: "iv",
			},
		};
		const merged = mergeSonarEnvelope(existing, {
			state: { current_ambiguity: 0.4, topology: { last_targeted_component_id: "api" } },
		});
		expect(inner(merged).rounds).toHaveLength(1);
		expect(inner(merged).current_ambiguity).toBe(0.4);
		expect(inner(merged).interview_id).toBe("iv");
		expect("rounds" in merged).toBe(false);
	});

	it("preserves established facts when incoming partial state omits them", () => {
		const facts = [{ id: "f1", statement: "confirmed fact", round: 1, disputed: false }];
		const existing = {
			skill: "sonar",
			state: {
				rounds: [{ round_key: "k1", round: 1, lifecycle: "scored", ambiguity: 0.5 }],
				established_facts: facts,
				topology: { status: "confirmed" },
			},
		};

		const nestedPartial = mergeSonarEnvelope(existing, { state: { current_ambiguity: 0.3 } });
		expect(inner(nestedPartial).established_facts).toEqual(facts);
		expect(inner(nestedPartial).current_ambiguity).toBe(0.3);
		expect(inner(nestedPartial).rounds).toHaveLength(1);

		const topLevelPartial = mergeSonarEnvelope(existing, { current_phase: "handoff" });
		expect(inner(topLevelPartial).established_facts).toEqual(facts);
		expect(topLevelPartial.current_phase).toBe("handoff");
	});

	it("allows explicit established facts replacement", () => {
		const existing = {
			state: {
				rounds: [],
				established_facts: [{ id: "f1", statement: "old fact", round: 1, disputed: false }],
			},
		};

		const merged = mergeSonarEnvelope(existing, { state: { established_facts: [] } });
		expect(inner(merged).established_facts).toEqual([]);
	});

	it("replace returns the normalized incoming envelope", () => {
		const merged = mergeSonarEnvelope(
			{ state: { rounds: [{ round_key: "k1" }] } },
			{ active: false },
			{ replace: true },
		);
		expect(inner(merged).rounds).toEqual([]);
		expect(merged.active).toBe(false);
	});
});

describe("sonar-state: deriveSonarHud", () => {
	function chipMap(payload: Record<string, unknown>, options?: Parameters<typeof deriveSonarHud>[1]) {
		const hud = deriveSonarHud(payload, options);
		return Object.fromEntries((hud.chips ?? []).map(chip => [chip.label, chip.value]));
	}

	it("derives round/ambiguity/threshold and topology-aware target+weakest", () => {
		const chips = chipMap({
			current_phase: "interviewing",
			state: {
				rounds: [{ round_key: "k1" }, { round_key: "k2" }],
				current_ambiguity: 0.42,
				threshold: 0.05,
				topology: {
					last_targeted_component_id: "api",
					components: [
						{ id: "api", status: "active", weakest_dimension: "constraints" },
						{ id: "ui", status: "active", weakest_dimension: "goal" },
					],
				},
			},
		});
		expect(chips.round).toBe("2");
		expect(chips.ambiguity).toBe("42%/5%");
		expect(chips.target).toBe("api");
		expect(chips.weakest).toBe("constraints");
	});

	it("omits target and weakest chips for legacy_missing topology", () => {
		const chips = chipMap({
			current_phase: "interviewing",
			state: { rounds: [], current_ambiguity: 1, topology: { status: "legacy_missing" } },
		});
		expect(Object.keys(chips)).not.toContain("target");
		expect(Object.keys(chips)).not.toContain("weakest");
	});

	it("falls back to the latest scored round ambiguity when current_ambiguity is absent", () => {
		const chips = chipMap({
			state: {
				rounds: [
					{ round_key: "k1", lifecycle: "scored", ambiguity: 0.6 },
					{ round_key: "k2", lifecycle: "answered" },
				],
			},
		});
		expect(chips.ambiguity).toBe("60%");
	});
});

describe("sonar-state: deriveSonarHud legacy_missing topology", () => {
	it("omits target/weakest even when legacy_missing topology carries stale fields", () => {
		const hud = deriveSonarHud({
			current_phase: "interviewing",
			state: {
				rounds: [{ round_key: "k1" }],
				current_ambiguity: 0.7,
				topology: {
					status: "legacy_missing",
					last_targeted_component_id: "stale-api",
					components: [{ id: "stale-api", status: "active", weakest_dimension: "goal" }],
				},
			},
		});
		const labels = (hud.chips ?? []).map(chip => chip.label);
		expect(labels).not.toContain("target");
		expect(labels).not.toContain("weakest");
		expect(labels).toContain("round");
	});
});

describe("sonar-state: intent contract", () => {
	const lockedItems = [
		{ id: "artifact:report", category: "artifact" as const, statement: "Produce an audit report" },
		{ id: "surface:review", category: "surface" as const, statement: "Provide the reviewer UI" },
		{ id: "integration:export", category: "integration" as const, statement: "Export to the archive" },
		{ id: "constraint:retention", category: "constraint" as const, statement: "Retain records for seven years" },
	];

	it("creates a deterministic category-prefixed Round 0 manifest", () => {
		const confirmation = { round: 0 as const, answer_hash: "a".repeat(64) };
		const forward = createSonarIntentManifest(lockedItems, confirmation);
		const reverse = createSonarIntentManifest([...lockedItems].reverse(), confirmation);
		expect(reverse).toEqual(forward);
		expect(forward.digest).toMatch(/^[a-f0-9]{64}$/);
		expect(() =>
			createSonarIntentManifest(
				[{ id: "surface:wrong", category: "artifact", statement: "Mismatched prefix" }],
				confirmation,
			),
		).toThrow("invalid intent category");
	});

	it("validates redacted approval evidence, substitutions, and deterministic observed digests", () => {
		const answerHash = "a".repeat(64);
		const locked = createSonarIntentManifest(lockedItems, { round: 0, answer_hash: answerHash });
		const observed = lockedItems.filter(item => item.id !== "integration:export");
		const approved = reviewSonarIntent(locked, observed, {
			status: "approved",
			supporting_substitutions: [
				{
					removed_id: "integration:export",
					replacement_ids: ["artifact:report"],
					rationale: "The report is delivered directly to the archive",
				},
			],
			approval_round: 3,
			answer_hash: "b".repeat(64),
			user_answer_evidence: `answer_hash:${"b".repeat(64)}`,
		});
		expect(approved.removed_locked_ids).toEqual(["integration:export"]);
		expect(approved.locked_digest).toBe(locked.digest);
		expect(approved.observed_digest).toBe(sonarObservedIntentDigest(observed.map(item => item.id)));
		expect(approved.user_answer_evidence).not.toContain("archive");

		const recorded = [{ round: 3, answer_hash: "b".repeat(64) }];

		for (const input of [
			{ ...approved, status: "unknown" },
			{ ...approved, approval_round: Number.NaN },
			{ ...approved, approval_round: 0 },
			{ ...approved, approval_round: 1.5 },
			{ ...approved, answer_hash: "not-a-hash" },
			{ ...approved, user_answer_evidence: "Approved replacement" },
			{ ...approved, user_answer_evidence: `answer_hash:${"b".repeat(65)}` },
			{
				...approved,
				supporting_substitutions: [{ ...approved.supporting_substitutions[0], replacement_ids: ["missing:id"] }],
			},
			{
				...approved,
				supporting_substitutions: [approved.supporting_substitutions[0], approved.supporting_substitutions[0]],
			},
		]) {
			expect(() =>
				assertSonarIntentReview(
					input,
					locked,
					observed.map(item => item.id),
					recorded,
				),
			).toThrow();
		}

		expect(() =>
			assertSonarIntentReview(
				{ ...approved, unexpected: true },
				locked,
				observed.map(item => item.id),
				recorded,
			),
		).toThrow("invalid intent review");
		expect(() =>
			assertSonarIntentReview(
				{ ...approved, approval_round: 4 },
				locked,
				observed.map(item => item.id),
				recorded,
			),
		).toThrow("approval evidence is invalid");
	});

	it("does not require approval when the observed manifest preserves every locked intent", () => {
		const locked = createSonarIntentManifest(lockedItems, { round: 0, answer_hash: "a".repeat(64) });
		const review = reviewSonarIntent(
			locked,
			[
				...lockedItems,
				{
					id: "surface:admin",
					category: "surface",
					statement: "Add an administrator view",
				},
			],
			{
				status: "not_required",
				supporting_substitutions: [],
			},
		);
		expect(review.removed_locked_ids).toEqual([]);
	});
	it("rejects locked contract replacement and deletion through shared merges", () => {
		const locked = createSonarIntentManifest(lockedItems, { round: 0, answer_hash: "a".repeat(64) });
		const replacement = createSonarIntentManifest(
			[{ id: "artifact:other", category: "artifact", statement: "Produce another artifact" }],
			{ round: 0, answer_hash: "b".repeat(64) },
		);
		expect(() =>
			mergeSonarEnvelope({ state: { intent_contract: locked } }, { state: { intent_contract: replacement } }),
		).toThrow("cannot be replaced");
		expect(() =>
			mergeSonarEnvelope({ state: { intent_contract: locked } }, { state: { intent_contract: null } }),
		).toThrow("cannot be deleted");
		expect(() =>
			mergeSonarEnvelope(
				{ state: { intent_contract: locked } },
				{ state: { intent_contract: replacement } },
				{ replace: true },
			),
		).toThrow("cannot be replaced");
		const preserved = mergeSonarEnvelope(
			{ state: { intent_contract_required: true, intent_contract: locked, stale: true } },
			{ state: { rounds: [] } },
			{ replace: true },
		);
		expect(preserved.state).toMatchObject({ intent_contract_required: true, intent_contract: locked, rounds: [] });
	});
});

describe("sonar-state: free-text field allowlist + input size limits", () => {
	it("marks prose fields as free-text and structural fields as not", () => {
		expect(isSonarFreeTextField("initial_context")).toBe(true);
		expect(isSonarFreeTextField("user_response")).toBe(true);
		expect(isSonarFreeTextField("goal")).toBe(true);
		expect(isSonarFreeTextField("id")).toBe(false);
		expect(isSonarFreeTextField("category")).toBe(false);
		expect(SONAR_FREETEXT_FIELDS.has("description")).toBe(true);
	});

	it("accepts shell metacharacters in free-text prose within the size cap", () => {
		const prose = "run `git status`; echo $(pwd) | grep x && true";
		expect(() => assertSonarInputWithinLimit(prose, MAX_USER_RESPONSE_LENGTH, "user_response")).not.toThrow();
	});

	it("enforces the size caps", () => {
		expect(() =>
			assertSonarInputWithinLimit(
				"x".repeat(MAX_INITIAL_CONTEXT_LENGTH + 1),
				MAX_INITIAL_CONTEXT_LENGTH,
				"initial_context",
			),
		).toThrow(/exceeds max length/);
		expect(() =>
			assertSonarInputWithinLimit("x".repeat(MAX_USER_RESPONSE_LENGTH), MAX_USER_RESPONSE_LENGTH),
		).not.toThrow();
	});

	it("bounds one serialized structured response using JavaScript Unicode string length", () => {
		const propertyOverhead = JSON.stringify({ response: "" }).length;
		const exact = { response: "한".repeat(MAX_SONAR_STRUCTURED_RESPONSE_LENGTH - propertyOverhead) };
		const oversized = { response: "한".repeat(MAX_SONAR_STRUCTURED_RESPONSE_LENGTH - propertyOverhead + 1) };

		expect(JSON.stringify(exact)).toHaveLength(MAX_SONAR_STRUCTURED_RESPONSE_LENGTH);
		expect(() => assertSonarStructuredResponseWithinLimit(exact)).not.toThrow();
		expect(JSON.stringify(oversized)).toHaveLength(MAX_SONAR_STRUCTURED_RESPONSE_LENGTH + 1);
		expect(() => assertSonarStructuredResponseWithinLimit(oversized)).toThrow(
			"structured Sonar response exceeds max length 100000",
		);
	});

	it("allows optional undefined object fields that JSON serialization omits", () => {
		expect(() =>
			assertSonarStructuredResponseWithinLimit({
				question: "What is the boundary?",
				round_id: undefined,
				customInput: undefined,
			}),
		).not.toThrow();
	});
	it("rejects non-serializable structured responses", () => {
		const cyclic: { self?: unknown } = {};
		cyclic.self = cyclic;
		expect(() => assertSonarStructuredResponseWithinLimit(cyclic)).toThrow("invalid structured Sonar response");
	});

	it("bounds legacy round answer aliases before persistence without constraining generated answer objects", () => {
		const exact = "😀".repeat(MAX_USER_RESPONSE_LENGTH);
		for (const field of ["custom_input", "customInput", "user_response", "answer"] as const) {
			expect(() => assertSonarEnvelopeInputLimits({ state: { rounds: [{ [field]: exact }] } })).not.toThrow();
			expect(() => assertSonarEnvelopeInputLimits({ state: { rounds: [{ [field]: `${exact}😀` }] } })).toThrow(
				`state.rounds[0].${field} exceeds max length 10000`,
			);
		}
		expect(() =>
			assertSonarEnvelopeInputLimits({ state: { rounds: [{ lifecycle: "scored", answer: { score: 1 } }] } }),
		).not.toThrow();
	});

	it("pins the documented cap values", () => {
		expect(MAX_INITIAL_CONTEXT_LENGTH).toBe(50_000);
		expect(MAX_USER_RESPONSE_LENGTH).toBe(10_000);
		expect(MAX_SONAR_STRUCTURED_RESPONSE_LENGTH).toBe(100_000);
	});
});
