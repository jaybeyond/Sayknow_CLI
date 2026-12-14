import { describe, expect, test } from "bun:test";
import { ModeGate } from "../../../src/modes/controllers/mode-gate";

describe("ModeGate", () => {
	test("permits re-entry to the active mode but rejects the competing mode", () => {
		const gate = new ModeGate();

		expect(gate.enter("mission")).toBe(true);
		expect(gate.enter("mission")).toBe(true);
		expect(gate.enter("plan")).toBe(false);
		expect(gate.activeMode).toBe("mission");
	});

	test("releases the active mode only", () => {
		const gate = new ModeGate();
		gate.enter("plan");

		gate.exit("mission");
		expect(gate.activeMode).toBe("plan");
		gate.exit("plan");
		expect(gate.activeMode).toBeUndefined();
		expect(gate.enter("mission")).toBe(true);
	});
});
