import { describe, expect, it } from "bun:test";
import {
	ASIDE_MAX_ANSWER_UTF8_BYTES,
	ASIDE_MAX_CONTEXT_TURNS,
	ASIDE_MAX_CONTEXT_UTF8_BYTES,
	ASIDE_MAX_ERROR_UTF8_BYTES,
	boundAsideExchanges,
	exchangeUtf8Bytes,
	sanitizeAsideError,
	truncateUtf8,
	utf8ByteLength,
} from "@sayknow-cli/coding-agent/session/aside-contract";

describe("/aside bounded text contract", () => {
	it("keeps exact-boundary Unicode and truncates one byte over without splitting a scalar", () => {
		const exact = "a".repeat(ASIDE_MAX_ANSWER_UTF8_BYTES);
		expect(truncateUtf8(exact, ASIDE_MAX_ANSWER_UTF8_BYTES)).toBe(exact);
		const over = `${"a".repeat(ASIDE_MAX_ANSWER_UTF8_BYTES - 1)}한`;
		const bounded = truncateUtf8(over, ASIDE_MAX_ANSWER_UTF8_BYTES);
		expect(utf8ByteLength(bounded)).toBe(ASIDE_MAX_ANSWER_UTF8_BYTES - 1);
		expect(bounded.endsWith("�")).toBe(false);
	});

	it("evicts oldest exchanges deterministically by turn and aggregate byte limits", () => {
		const exchanges = Array.from({ length: ASIDE_MAX_CONTEXT_TURNS + 2 }, (_, index) => ({
			question: `q${index}`,
			answer: "a",
		}));
		const bounded = boundAsideExchanges(exchanges);
		expect(bounded).toHaveLength(ASIDE_MAX_CONTEXT_TURNS);
		expect(bounded[0]?.question).toBe("q2");
		expect(bounded.reduce((total, exchange) => total + exchangeUtf8Bytes(exchange), 0)).toBeLessThanOrEqual(
			ASIDE_MAX_CONTEXT_UTF8_BYTES,
		);
	});
	it("sanitizes controls and bounds provider errors by UTF-8 bytes", () => {
		const bounded = sanitizeAsideError(`provider\u0000\u202E${"한".repeat(ASIDE_MAX_ERROR_UTF8_BYTES)}`);
		expect(bounded).not.toContain("\u0000");
		expect(bounded).not.toContain("\u202E");
		expect(bounded.endsWith("�")).toBe(false);
		expect(utf8ByteLength(bounded)).toBeLessThanOrEqual(ASIDE_MAX_ERROR_UTF8_BYTES);
	});
});
