import { createRequire } from "node:module";
import type { AsciiRenderOptions } from "beautiful-mermaid";

export type { AsciiRenderOptions as MermaidAsciiRenderOptions };

type RenderMermaidAsciiFn = (source: string, options?: AsciiRenderOptions) => string;
let cachedRenderMermaidAscii: RenderMermaidAsciiFn | undefined;

function getRenderMermaidAscii(): RenderMermaidAsciiFn {
	if (!cachedRenderMermaidAscii) {
		const req = createRequire(import.meta.url);
		const mod = req("beautiful-mermaid") as { renderMermaidASCII: RenderMermaidAsciiFn };
		cachedRenderMermaidAscii = mod.renderMermaidASCII;
	}
	return cachedRenderMermaidAscii;
}

export function renderMermaidAscii(source: string, options?: AsciiRenderOptions): string {
	return getRenderMermaidAscii()(source, options);
}

export function renderMermaidAsciiSafe(source: string, options?: AsciiRenderOptions): string | null {
	try {
		return getRenderMermaidAscii()(source, options);
	} catch {
		return null;
	}
}

/**
 * Extract mermaid code blocks from markdown text.
 */
export function extractMermaidBlocks(markdown: string): { source: string; hash: bigint | number }[] {
	const blocks: { source: string; hash: bigint | number }[] = [];
	const regex = /```mermaid\s*\n([\s\S]*?)```/g;

	for (let match = regex.exec(markdown); match !== null; match = regex.exec(markdown)) {
		const source = match[1].trim();
		const hash = Bun.hash(source);
		blocks.push({ source, hash });
	}

	return blocks;
}
