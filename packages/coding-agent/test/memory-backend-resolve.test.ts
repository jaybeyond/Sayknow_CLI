import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@sayknow-cli/coding-agent/config/settings";
import { resolveMemoryBackend } from "@sayknow-cli/coding-agent/memory-backend";

describe("resolveMemoryBackend", () => {
	beforeEach(() => {
		resetSettingsForTest();
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("returns the recall backend when memory.backend is recall, regardless of legacy memories.enabled", () => {
		const a = Settings.isolated({ "memory.backend": "recall", "memories.enabled": false });
		const b = Settings.isolated({ "memory.backend": "recall", "memories.enabled": true });
		expect(resolveMemoryBackend(a).id).toBe("recall");
		expect(resolveMemoryBackend(b).id).toBe("recall");
	});
});
