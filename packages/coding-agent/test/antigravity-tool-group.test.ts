import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Container, Text } from "@sayknow-cli/tui";
import type { AntigravityToolActivity } from "../src/antigravity/acp-runtime";
import { AntigravityToolGroupComponent } from "../src/modes/components/antigravity-tool-group";
import { InputController } from "../src/modes/controllers/input-controller";
import * as themeModule from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { insertChatChildBefore } from "../src/modes/utils/ui-helpers";
import { formatExpandHint } from "../src/tools/render-utils";

describe("AntigravityToolGroupComponent", () => {
	beforeEach(async () => {
		await themeModule.initTheme(false, undefined, undefined, "red-octopus", "blue-octopus");
	});

	afterEach(async () => {
		await themeModule.initTheme(false);
	});

	it("renders a single activity on one line while preserving its status icon on narrow widths", () => {
		const group = new AntigravityToolGroupComponent();
		group.addActivity({
			toolCallId: "tc-1",
			title: "File\tvery/deep/path/to/a/file-that-exceeds-narrow-width.ts\nignored",
			kind: "read",
			status: "failed",
		});

		const lines = group.render(48);
		expect(lines).toHaveLength(1);
		const plain = Bun.stripANSI(lines[0]!);
		expect(Bun.stringWidth(plain)).toBeLessThanOrEqual(48);
		expect(plain).toContain("Antigravity");
		expect(plain).not.toContain("\t");
		expect(plain).not.toContain("\n");
		expect(plain.endsWith(themeModule.theme.status.error)).toBe(true);
	});

	it("collapses multiple activities into one quiet summary line by default and expands via InputController", () => {
		const group = new AntigravityToolGroupComponent();
		const activities: AntigravityToolActivity[] = [
			{ toolCallId: "tc-1", title: "File README.md", kind: "read", status: "failed" },
			{ toolCallId: "tc-2", title: "File package.json", kind: "read", status: "completed" },
			{ toolCallId: "tc-3", title: "File CLAUDE.md", kind: "read", status: "failed" },
			{ toolCallId: "tc-4", title: "git status -sb", kind: "execute", status: "completed" },
			{ toolCallId: "tc-5", title: "File sayknowai-backend/package.json", kind: "read", status: "completed" },
		];
		for (const activity of activities) {
			group.addActivity(activity);
		}

		const expectedHint = Bun.stripANSI(formatExpandHint(themeModule.theme, false, true));
		const collapsedLines = group.render(120);
		expect(collapsedLines).toHaveLength(1);
		const collapsedPlain = Bun.stripANSI(collapsedLines[0]!);
		expect(collapsedPlain).toContain("5 tools");
		expect(collapsedPlain).toContain(`3 ${themeModule.theme.status.success}`);
		expect(collapsedPlain).toContain(`2 ${themeModule.theme.status.error}`);
		expect(collapsedPlain).toContain("File sayknowai-backend/package.json");
		expect(collapsedPlain).toContain(expectedHint);

		const chatContainer = new Container();
		chatContainer.addChild(group);
		const ctx = {
			chatContainer,
			toolOutputExpanded: false,
			ui: { requestRender: () => {} },
		} as unknown as InteractiveModeContext;
		const controller = new InputController(ctx);

		controller.setToolsExpanded(true);
		const expandedLines = group.render(100);
		expect(expandedLines).toHaveLength(1 + activities.length);
		for (const line of expandedLines) {
			expect(Bun.stringWidth(Bun.stripANSI(line))).toBeLessThanOrEqual(100);
		}
		const expandedPlain = expandedLines.map(line => Bun.stripANSI(line)).join("\n");
		expect(expandedPlain).toContain("File README.md");
		expect(expandedPlain).toContain("git status -sb");
		expect(expandedPlain).toContain(themeModule.theme.tree.branch);
		expect(expandedPlain).toContain(themeModule.theme.tree.last);

		// Automatic fold updates do not override an explicit manual pin.
		group.setExpanded(false);
		expect(group.render(100)).toHaveLength(1 + activities.length);

		// Explicit toggle collapses back to one line.
		controller.setToolsExpanded(false);
		expect(group.render(120)).toHaveLength(1);
	});

	it("drops the expand hint cleanly on narrow widths without overflowing", () => {
		const group = new AntigravityToolGroupComponent();
		group.addActivity({ toolCallId: "tc-1", title: "File a.ts", status: "completed" });
		group.addActivity({ toolCallId: "tc-2", title: "File b.ts", status: "completed" });

		const expectedHint = Bun.stripANSI(formatExpandHint(themeModule.theme, false, true));
		const narrowLines = group.render(34);
		expect(narrowLines).toHaveLength(1);
		const plain = Bun.stripANSI(narrowLines[0]!);
		expect(Bun.stringWidth(plain)).toBeLessThanOrEqual(34);
		expect(plain).toContain("2 tools");
		expect(plain).not.toContain(expectedHint);
	});

	it("inserts before the active streaming assistant component so tool summaries precede the reply", () => {
		const chatContainer = new Container();
		const userMsg = new Text("user prompt", 0, 0);
		const streamingAssistant = new Text("assistant reply", 0, 0);
		chatContainer.addChild(userMsg);
		chatContainer.addChild(streamingAssistant);

		const group = new AntigravityToolGroupComponent();
		const ctx = {
			chatContainer,
			pendingTools: new Map(),
			pendingBashComponents: [],
			pendingPythonComponents: [],
			streamingComponent: streamingAssistant,
		} as unknown as InteractiveModeContext;

		insertChatChildBefore(ctx, group, streamingAssistant);
		expect(chatContainer.children).toEqual([userMsg, group, streamingAssistant]);
	});
});
