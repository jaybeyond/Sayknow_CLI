import { beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@sayknow-cli/coding-agent/config/settings";
import * as themeModule from "@sayknow-cli/coding-agent/modes/theme/theme";
import { renderSonarAssistantText } from "@sayknow-cli/coding-agent/sonar/render-middleware";
import { RETIRED_WORKFLOW_IDS } from "../fixtures/retired-workflow-ids";

let uiTheme: themeModule.Theme;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await themeModule.initTheme(false, undefined, undefined, "red-octopus", "blue-octopus");
	uiTheme = themeModule.theme;
});

function renderText(text: string): string | null {
	const component = renderSonarAssistantText(text, uiTheme);
	return component ? Bun.stripANSI(component.render(100).join("\n")) : null;
}

describe("Sonar threshold marker rendering", () => {
	it("renders the current Sonar marker as a started card", () => {
		const out = renderText("Sonar threshold: 20% (source: default)");
		expect(out).toContain("Sonar · Started");
		expect(out).toContain("20%");
	});

	it("does not render the retired pre-rename marker", () => {
		const retiredTitle = RETIRED_WORKFLOW_IDS.sonar
			.split("-")
			.map(word => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
			.join(" ");
		expect(renderText(`${retiredTitle} threshold: 15% (source: settings)`)).toBeNull();
	});

	it("leaves ordinary assistant text alone", () => {
		expect(renderText("Sonar results are in.")).toBeNull();
	});
});
