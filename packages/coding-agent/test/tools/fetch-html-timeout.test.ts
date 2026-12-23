import { expect, it } from "bun:test";
import { renderHtmlToText } from "@sayknow-cli/coding-agent/tools/fetch";

// A few KB that keep the converter busy for more than a second.
const SLOW_PAGE = `${"<pre>a\n".repeat(600)}x`;

it("gives up on a page that takes too long to convert", async () => {
	const started = performance.now();
	expect(await renderHtmlToText(SLOW_PAGE, 0.05)).toEqual({ content: "", ok: false, method: "none" });
	expect(performance.now() - started).toBeLessThan(1_000);
});

it("stops waiting when the user cancels", async () => {
	const controller = new AbortController();
	const conversion = renderHtmlToText(SLOW_PAGE, 60, controller.signal);
	controller.abort();
	await expect(conversion).rejects.toThrow();
});
