import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	__markdownPerfCounters,
	__setMarkdownNowForTest,
	clearRenderCache,
	getRenderCacheRetainedBytes,
	Markdown,
} from "../src/components/markdown.js";
import { defaultMarkdownTheme } from "./test-themes.js";

function renderPlain(markdown: Markdown, width = 80): string {
	return Bun.stripANSI(markdown.render(width).join("\n"));
}

function freshRender(text: string, width = 80): string {
	return renderPlain(new Markdown(text, 0, 0, defaultMarkdownTheme), width);
}

describe("Markdown streaming throttle", () => {
	beforeEach(() => {
		clearRenderCache();
		__markdownPerfCounters.reset();
	});

	it("bounds lexer invocations during rapid streaming and finalizes to fresh full output", () => {
		const markdown = new Markdown("", 0, 0, defaultMarkdownTheme);
		markdown.setStreaming(true);

		let text = "";
		for (let i = 0; i < 80; i++) {
			text += `- streamed token ${i} with **bold** and [link](https://example.com/${i})\n`;
			markdown.setText(text);
			markdown.render(100);
		}

		expect(__markdownPerfCounters.lexerInvocations).toBeLessThan(10);

		markdown.setStreaming(false);
		const finalized = renderPlain(markdown, 100);
		expect(finalized).toBe(freshRender(text, 100));
	});

	it("preserves retroactive CommonMark constructs on final render", () => {
		const cases = [
			"A [late][ref] link\n\n[ref]: https://example.com\n",
			"late heading\n---\n",
			"> quoted\nlazy continuation\n",
			"1. item\n   lazy continuation\n",
			"```ts\nconst x = 1;\n",
		];

		for (const text of cases) {
			clearRenderCache();
			__markdownPerfCounters.reset();
			const markdown = new Markdown("", 0, 0, defaultMarkdownTheme);
			markdown.setStreaming(true);
			let partial = "";
			for (const chunk of text.match(/.{1,5}/gs) ?? []) {
				partial += chunk;
				markdown.setText(partial);
				markdown.render(100);
			}
			markdown.setStreaming(false);
			expect(renderPlain(markdown, 100)).toBe(freshRender(text, 100));
		}
	});

	it("forces an unthrottled parse after streaming is disabled", () => {
		const markdown = new Markdown("alpha", 0, 0, defaultMarkdownTheme);
		markdown.setStreaming(true);
		markdown.render(80);
		const afterInitial = __markdownPerfCounters.lexerInvocations;

		markdown.setText("alpha\n\nbeta");
		markdown.render(80);
		expect(__markdownPerfCounters.lexerInvocations).toBe(afterInitial);

		markdown.setStreaming(false);
		markdown.render(80);
		expect(__markdownPerfCounters.lexerInvocations).toBe(afterInitial + 1);
	});

	it("keeps non-streaming default behavior immediate", () => {
		const markdown = new Markdown("alpha", 0, 0, defaultMarkdownTheme);
		markdown.render(80);
		markdown.setText("alpha\n\nbeta");
		markdown.render(80);
		expect(__markdownPerfCounters.lexerInvocations).toBe(2);
	});
});

describe("Markdown incremental streaming prefix cache", () => {
	let now = 2_000_000;
	beforeEach(() => {
		now = 2_000_000;
		clearRenderCache();
		__markdownPerfCounters.reset();
		__setMarkdownNowForTest(() => now);
	});
	afterEach(() => {
		__setMarkdownNowForTest(undefined);
		clearRenderCache();
	});

	it("keeps streaming lexedBytes linear in document length while keeping L2 caches empty", () => {
		const sections: string[] = [];
		for (let i = 0; i < 24; i += 1) {
			sections.push(
				`## Section ${i}\n\nParagraph ${i} with **bold** and \`code_${i}\`.\n\n` +
					`- item ${i}a\n- item ${i}b\n\n` +
					"```ts\n" +
					`const n${i} = ${i};\n` +
					"```\n\n" +
					`| K | V |\n| --- | ---: |\n| s${i} | ${i} |\n\n`,
			);
		}
		const full = sections.join("");
		const md = new Markdown("", 1, 0, defaultMarkdownTheme);
		md.setStreaming(true);

		const ticks = 96;
		const step = Math.ceil(full.length / ticks);
		for (let k = 1; k <= ticks; k += 1) {
			now += 64;
			md.setText(full.slice(0, Math.min(full.length, k * step)));
			md.render(100);
			expect(getRenderCacheRetainedBytes()).toBe(0);
		}

		// Incremental lexing re-lexes only the mutable tail instead of O(ticks * full.length).
		expect(__markdownPerfCounters.lexedBytes).toBeLessThan(full.length * 3);

		md.setStreaming(false);
		const actual = md.renderWithViewportAnchorSource(100, { id: "doc" });
		clearRenderCache();
		const expected = new Markdown(full, 1, 0, defaultMarkdownTheme).renderWithViewportAnchorSource(100, {
			id: "doc",
		});
		expect(actual).toEqual(expected);
		md.dispose();
	});

	it("matches cold oracle lines and viewport anchors on every streaming tick across tricky block boundaries", () => {
		const documents = [
			"- first item\n\n- second item\n\nAfter list paragraph.\n\n## Done\n",
			"    code line 1\n\n    code line 2\n\nParagraph text.\n\nSetext Title\n---\n",
			"Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n> quoted line\n> second line\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n---\n\nTail.\n",
			"Read [the guide][ref] carefully.\n\n## Middle\n\nAnother paragraph.\n\n[ref]: https://example.com/guide\n",
		];

		for (const doc of documents) {
			clearRenderCache();
			const md = new Markdown("", 1, 0, defaultMarkdownTheme);
			md.setStreaming(true);

			for (let end = 7; end <= doc.length + 6; end += 7) {
				const slice = doc.slice(0, Math.min(doc.length, end));
				now += 64;
				md.setText(slice);
				const streamed = md.renderWithViewportAnchorSource(60, { id: "msg" });
				clearRenderCache();
				const oracle = new Markdown(slice, 1, 0, defaultMarkdownTheme).renderWithViewportAnchorSource(60, {
					id: "msg",
				});
				expect(streamed).toEqual(oracle);
			}

			md.setStreaming(false);
			const finalized = md.renderWithViewportAnchorSource(60, { id: "msg" });
			clearRenderCache();
			const finalOracle = new Markdown(doc, 1, 0, defaultMarkdownTheme).renderWithViewportAnchorSource(60, {
				id: "msg",
			});
			expect(finalized).toEqual(finalOracle);
			md.dispose();
		}
	});

	it("invalidates the streaming prefix cleanly on non-append edits and width reflow", () => {
		const initial = "## One\n\nAlpha paragraph.\n\n## Two\n\nBeta paragraph.\n";
		const md = new Markdown("", 0, 0, defaultMarkdownTheme);
		md.setStreaming(true);
		md.setText(initial);
		md.render(80);

		now += 64;
		const grown = `${initial}\n## Three\n\nGamma paragraph.\n`;
		md.setText(grown);
		const reflowed = md.render(40);
		clearRenderCache();
		expect(reflowed).toEqual(new Markdown(grown, 0, 0, defaultMarkdownTheme).render(40));

		now += 64;
		const replaced = "## Replaced\n\nFresh content only.\n";
		md.setText(replaced);
		const afterReplace = md.render(40);
		clearRenderCache();
		expect(afterReplace).toEqual(new Markdown(replaced, 0, 0, defaultMarkdownTheme).render(40));
		md.dispose();
	});

	it("does not reuse a frozen list prefix when streaming text replaces the tail instead of appending", () => {
		const initial = "- one\n\nparagraph\n\n# last";
		const replaced = "- one\n\n- two";
		const md = new Markdown("", 0, 0, defaultMarkdownTheme);
		md.setStreaming(true);
		md.setText(initial);
		md.render(80);

		now += 64;
		md.setText(replaced);
		const streamed = md.render(80);
		clearRenderCache();
		const oracle = new Markdown(replaced, 0, 0, defaultMarkdownTheme).render(80);
		expect(streamed).toEqual(oracle);
		md.dispose();
	});

	it("does not split the streaming prefix while an inline HTML link is open across the boundary", () => {
		const initial = 'See <a href="https://example.org">example\n\nhttps://example.net\n';
		const full = `${initial}More text.</a>\n`;
		const md = new Markdown("", 0, 0, defaultMarkdownTheme);
		md.setStreaming(true);
		md.setText(initial);
		md.render(80);

		now += 64;
		md.setText(full);
		const streamed = md.render(80);
		clearRenderCache();
		const oracle = new Markdown(full, 0, 0, defaultMarkdownTheme).render(80);
		expect(streamed).toEqual(oracle);
		md.dispose();
	});

	it("still splits after an inline HTML link closes inside the frozen prefix", () => {
		const initial = 'See <a href="https://example.org">example</a>\n\nhttps://example.net\n';
		const full = `${initial}More text.\n`;
		const md = new Markdown("", 0, 0, defaultMarkdownTheme);
		md.setStreaming(true);
		md.setText(initial);
		md.render(80);

		now += 64;
		__markdownPerfCounters.lexedBytes = 0;
		md.setText(full);
		const streamed = md.render(80);
		expect(__markdownPerfCounters.lexedBytes).toBeLessThan(full.length);
		clearRenderCache();
		const oracle = new Markdown(full, 0, 0, defaultMarkdownTheme).render(80);
		expect(streamed).toEqual(oracle);
		md.dispose();
	});
});
