import { describe, expect, it } from "bun:test";
import { renderStateGraph } from "@sayknow-cli/coding-agent/skc-runtime/state-graph";
import { runNativeStateCommand } from "@sayknow-cli/coding-agent/skc-runtime/state-runtime";

describe("SKC state graph rendering", () => {
	it("renders one skill as ascii", () => {
		const output = renderStateGraph("sonar", "ascii");

		expect(output).toContain("sonar (Sonar)");
		expect(output).toContain("states:");
		expect(output).toContain("  - interviewing (initial)");
		expect(output).toContain("transitions:");
		expect(output).toContain("  - interviewing -> handoff [write-spec]");
	});

	it("renders one skill as mermaid", () => {
		const output = renderStateGraph("sonar", "mermaid");

		expect(output).toContain("stateDiagram-v2");
		expect(output).toContain('state "Sonar" as sonar {');
		expect(output).toContain("[*] --> interviewing");
		expect(output).toContain("interviewing --> handoff: write-spec");
	});

	it("renders one skill as dot", () => {
		const output = renderStateGraph("sonar", "dot");

		expect(output).toContain("digraph skc_state {");
		expect(output).toContain('subgraph "cluster_sonar"');
		expect(output).toContain('"sonar:interviewing" [label="interviewing", shape=circle];');
		expect(output).toContain('"sonar:interviewing" -> "sonar:handoff" [label="write-spec"];');
	});

	it("returns exit 2 for invalid CLI graph format", async () => {
		const result = await runNativeStateCommand(["graph", "--skill", "sonar", "--format", "svg"]);

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("Invalid graph format: svg");
	});
});
