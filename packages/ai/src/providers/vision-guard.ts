import type { ImageContent, TextContent } from "../types";

export const NON_VISION_IMAGE_PLACEHOLDER = "[image omitted: model does not support vision]";

// Providers require image `data` to be standard (RFC 4648) base64: the standard
// alphabet only, correct quartet grouping, and padding (when present) confined to
// a trailing `=`/`==`. A resident image whose blob went missing bakes a
// human-readable placeholder into `data` (e.g. "[Session resident imageData blob
// missing: …]") or leaves an unresolved `blob:sha256:…` sentinel, and other
// callers can pass whitespace, data URLs, or URL-safe variants — all of which
// upstream APIs reject with 400 invalid-base64 errors that brick the entire
// session. Validate strictly in linear time and degrade non-base64 payloads to
// text.
const STANDARD_BASE64_IMAGE_DATA = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/;

export const MAX_DEGRADED_IMAGE_TEXT_CHARS = 512;

export function isValidBase64ImageData(data: string): boolean {
	return data.length > 0 && data.length % 4 !== 1 && STANDARD_BASE64_IMAGE_DATA.test(data);
}

/**
 * Convert a non-base64 image payload into bounded text so a missing-blob
 * placeholder is preserved without letting a multi-MB malformed image blob
 * explode into millions of text tokens.
 */
export function degradeInvalidImageDataToText(data: string): string {
	const text = data.toWellFormed().trim();
	if (text.length <= MAX_DEGRADED_IMAGE_TEXT_CHARS) {
		return text;
	}
	const omitted = text.length - MAX_DEGRADED_IMAGE_TEXT_CHARS;
	return `${text.slice(0, MAX_DEGRADED_IMAGE_TEXT_CHARS)}… [truncated ${omitted} chars]`;
}

export function partitionVisionContent(
	content: ReadonlyArray<TextContent | ImageContent>,
	supportsImages: boolean,
): {
	textBlocks: TextContent[];
	imageBlocks: ImageContent[];
	omittedImages: boolean;
} {
	const textBlocks: TextContent[] = [];
	const validImages: ImageContent[] = [];
	for (const block of content) {
		if (block.type === "text") {
			textBlocks.push(block);
			continue;
		}
		if (isValidBase64ImageData(block.data)) {
			validImages.push(block);
			continue;
		}
		const degraded = degradeInvalidImageDataToText(block.data);
		if (degraded.length > 0) {
			textBlocks.push({ type: "text", text: degraded });
		}
	}
	return {
		textBlocks,
		imageBlocks: supportsImages ? validImages : [],
		omittedImages: !supportsImages && validImages.length > 0,
	};
}

export function joinTextWithImagePlaceholder(text: string, omittedImages: boolean): string {
	const parts: string[] = [];
	if (text.length > 0) {
		parts.push(text);
	}
	if (omittedImages) {
		parts.push(NON_VISION_IMAGE_PLACEHOLDER);
	}
	return parts.join("\n");
}
