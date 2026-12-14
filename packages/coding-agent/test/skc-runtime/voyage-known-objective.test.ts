import { describe, expect, test } from "bun:test";
import { DEFAULT_VOYAGE_OBJECTIVE } from "../../src/skc-runtime/mission-mode-request";
import { isKnownVoyageObjective } from "../../src/skc-runtime/voyage-guard";

describe("isKnownVoyageObjective", () => {
	test("accepts only the exact default aggregate objective", () => {
		expect(isKnownVoyageObjective(DEFAULT_VOYAGE_OBJECTIVE)).toBe(true);
	});

	test("rejects objectives that merely mention voyage paths", () => {
		expect(isKnownVoyageObjective("Please inspect .skc/voyage/goals.json and .skc/voyage/ledger.jsonl for fun")).toBe(
			false,
		);
	});
});
