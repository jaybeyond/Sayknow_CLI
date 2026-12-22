import type { Skill } from "../extensibility/skills";

export interface HybridSkillSection {
	readonly id: string;
	readonly title: string;
	readonly kind: "appendix" | "heading";
	readonly byteLength: number;
	readonly summary: string;
	readonly content: string;
}

export interface ParsedHybridSkill {
	readonly name: string;
	readonly core: string;
	readonly fullBody: string;
	readonly coreByteLength: number;
	readonly fullByteLength: number;
	readonly appendices: readonly HybridSkillSection[];
	readonly coreHeadings: readonly HybridSkillSection[];
}

export interface HybridSkillSearchHit {
	readonly skill: string;
	readonly sectionId: string;
	readonly title: string;
	readonly kind: "appendix" | "heading";
	readonly uri: string;
	readonly byteLength: number;
	readonly score: number;
	readonly snippet: string;
}

const APPENDIX_HEADER_RE = /^## Appendix:\s+(.+?)\s*$/gm;
const H2_HEADER_RE = /^##\s+(.+?)\s*$/gm;
const MAX_SUMMARY_CHARS = 110;
const MAX_SNIPPET_CHARS = 220;

const parsedCache = new Map<string, ParsedHybridSkill>();

export function stripSkillFrontmatter(raw: string): string {
	return raw.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
}

function summarizeMarkdownSection(content: string): string {
	const lines = content.split("\n");
	let inFence = false;
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (trimmed.startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence || !trimmed) continue;
		if (trimmed.startsWith("#") || trimmed.startsWith("---") || trimmed.startsWith("|")) continue;
		if (trimmed.startsWith("<!--")) continue;
		const clean = trimmed
			.replace(/^[-*>]\s+/, "")
			.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
			.replace(/`([^`]+)`/g, "$1")
			.replace(/\*\*([^*]+)\*\*/g, "$1")
			.replace(/\s+/g, " ")
			.trim();
		if (!clean) continue;
		return clean.length <= MAX_SUMMARY_CHARS ? clean : `${clean.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
	}
	return "";
}

function slugifyHeading(title: string): string {
	return title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function trimTrailingRule(text: string): string {
	return text.replace(/(?:\n+---)+\s*$/, "").trimEnd();
}

function parseH2Sections(body: string): HybridSkillSection[] {
	const matches: { title: string; start: number; bodyStart: number }[] = [];
	H2_HEADER_RE.lastIndex = 0;
	let match = H2_HEADER_RE.exec(body);
	while (match !== null) {
		matches.push({
			title: match[1].trim(),
			start: match.index,
			bodyStart: match.index + match[0].length,
		});
		match = H2_HEADER_RE.exec(body);
	}
	const sections: HybridSkillSection[] = [];
	const usedIds = new Set<string>();
	for (let i = 0; i < matches.length; i++) {
		const cur = matches[i];
		const end = i + 1 < matches.length ? matches[i + 1].start : body.length;
		const slice = trimTrailingRule(body.slice(cur.start, end));
		const inner = body.slice(cur.bodyStart, end).trim();
		const baseId = slugifyHeading(cur.title) || `section-${i + 1}`;
		let id = baseId;
		let suffix = 2;
		while (usedIds.has(id)) {
			id = `${baseId}-${suffix}`;
			suffix += 1;
		}
		usedIds.add(id);
		sections.push({
			id,
			title: cur.title,
			kind: "heading",
			byteLength: Buffer.byteLength(slice, "utf-8"),
			summary: summarizeMarkdownSection(inner),
			content: slice,
		});
	}
	return sections;
}

/**
 * Split a skill's markdown body into its mandatory core plus on-demand `## Appendix:` sections.
 * Results are cached per `(skillName, rawContent.length)` so repeated lookups are O(1).
 */
export function parseHybridSkillContent(name: string, rawContent: string): ParsedHybridSkill {
	const cacheKey = `${name}:${rawContent.length}:${rawContent.slice(0, 64)}`;
	const cached = parsedCache.get(cacheKey);
	if (cached) return cached;

	const fullBody = stripSkillFrontmatter(rawContent);
	const fullByteLength = Buffer.byteLength(fullBody, "utf-8");

	const appendixMatches: { id: string; start: number; bodyStart: number }[] = [];
	APPENDIX_HEADER_RE.lastIndex = 0;
	let match = APPENDIX_HEADER_RE.exec(fullBody);
	while (match !== null) {
		appendixMatches.push({
			id: match[1].trim(),
			start: match.index,
			bodyStart: match.index + match[0].length,
		});
		match = APPENDIX_HEADER_RE.exec(fullBody);
	}

	const core = appendixMatches.length > 0 ? trimTrailingRule(fullBody.slice(0, appendixMatches[0].start)) : fullBody;
	const coreByteLength = Buffer.byteLength(core, "utf-8");

	const appendices: HybridSkillSection[] = [];
	for (let i = 0; i < appendixMatches.length; i++) {
		const cur = appendixMatches[i];
		const end = i + 1 < appendixMatches.length ? appendixMatches[i + 1].start : fullBody.length;
		const slice = trimTrailingRule(fullBody.slice(cur.start, end));
		const inner = fullBody.slice(cur.bodyStart, end).trim();
		appendices.push({
			id: cur.id,
			title: cur.id,
			kind: "appendix",
			byteLength: Buffer.byteLength(slice, "utf-8"),
			summary: summarizeMarkdownSection(inner),
			content: slice,
		});
	}

	const coreHeadings = parseH2Sections(core);

	const parsed: ParsedHybridSkill = {
		name,
		core,
		fullBody,
		coreByteLength,
		fullByteLength,
		appendices,
		coreHeadings,
	};
	parsedCache.set(cacheKey, parsed);
	return parsed;
}

function normalizeSectionToken(raw: string): string {
	return raw
		.trim()
		.replace(/^#/, "")
		.replace(/^appendix[-:\s]+/i, "")
		.replace(/^(?:references|reference)\//i, "")
		.replace(/^\.?\//, "")
		.toLowerCase();
}

function stripMdExt(value: string): string {
	return value.endsWith(".md") ? value.slice(0, -3) : value;
}

/**
 * Find a single section (appendix first, then core `## ` heading) by name, filename, or slug.
 */
export function findHybridSkillSection(parsed: ParsedHybridSkill, query: string): HybridSkillSection | undefined {
	const normalized = normalizeSectionToken(query);
	if (!normalized) return undefined;
	const normalizedStem = stripMdExt(normalized);
	const basename = normalized.includes("/") ? normalized.slice(normalized.lastIndexOf("/") + 1) : normalized;
	const basenameStem = stripMdExt(basename);

	// 1. Exact appendix match (with or without `.md` / `references/` prefix).
	for (const appendix of parsed.appendices) {
		const idLower = appendix.id.toLowerCase();
		const idStem = stripMdExt(idLower);
		if (idLower === normalized || idLower === basename || idStem === normalizedStem || idStem === basenameStem) {
			return appendix;
		}
	}

	// 2. Exact core heading match by slug or title.
	for (const heading of parsed.coreHeadings) {
		if (heading.id === normalized || heading.id === normalizedStem || heading.title.toLowerCase() === normalized) {
			return heading;
		}
	}

	// 3. Substring fallback across appendices, then headings.
	for (const appendix of parsed.appendices) {
		if (appendix.id.toLowerCase().includes(basenameStem)) return appendix;
	}
	for (const heading of parsed.coreHeadings) {
		if (heading.id.includes(normalizedStem) || heading.title.toLowerCase().includes(normalized)) {
			return heading;
		}
	}

	return undefined;
}

function formatKb(bytes: number): string {
	return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Render a compact Markdown outline of a skill's core headings and on-demand appendices.
 */
export function renderHybridSkillOutline(parsed: ParsedHybridSkill): string {
	const lines: string[] = [
		`# ${parsed.name} — Hybrid Skill Outline`,
		"",
		`- Core size: ${formatKb(parsed.coreByteLength)} (full with appendices: ${formatKb(parsed.fullByteLength)})`,
	];
	if (parsed.coreHeadings.length > 0) {
		lines.push("", "## Core Sections");
		for (const heading of parsed.coreHeadings) {
			lines.push(
				`- \`${heading.id}\` (${formatKb(heading.byteLength)}): ${heading.title}${heading.summary ? ` — ${heading.summary}` : ""}`,
			);
		}
	}
	if (parsed.appendices.length > 0) {
		lines.push("", "## On-Demand Appendices");
		for (const appendix of parsed.appendices) {
			lines.push(
				`- \`skill://${parsed.name}/${appendix.id}\` (${formatKb(appendix.byteLength)})${appendix.summary ? ` — ${appendix.summary}` : ""}`,
			);
		}
		lines.push(
			"",
			`Load a specific section via \`read("skill://${parsed.name}/<appendix>")\` or \`skill({ name: "${parsed.name}", section: "<appendix>" })\`.`,
		);
	}
	return lines.join("\n");
}

/**
 * Render the hybrid core payload for bundled UI and security skills that carry large appendices.
 * Mandatory core rules stay verbatim; appendices are replaced by a compact index pointing at
 * `skill://<name>/<appendix>` and `skill({ name, section })`.
 */
export function renderHybridSkillCore(parsed: ParsedHybridSkill, source?: string): string {
	if (parsed.appendices.length === 0) {
		return parsed.core;
	}
	const savedBytes = parsed.fullByteLength - parsed.coreByteLength;
	const loadCall = `\`read("skill://${parsed.name}/<appendix>")\` or \`skill({ name: "${parsed.name}", section: "<appendix>" })\``;
	// Security appendices are workflow steps, not optional reference: skipping one skips a gate.
	const loadRule =
		source === "bundled:security"
			? `They are not inline in this copy. When a workflow step says to follow \`<name>.md\`, load that appendix via ${loadCall} before doing the step; never do the step from memory.`
			: `Read only the 1–2 sections you need via ${loadCall} (or search all UI skills via \`read("skill://ui-skills/search?q=<keywords>")\`).`;
	const rows = parsed.appendices.map(
		appendix =>
			`| \`${appendix.id}\` | ${formatKb(appendix.byteLength)} | \`skill://${parsed.name}/${appendix.id}\` | ${appendix.summary.replace(/\|/g, "\\|")} |`,
	);
	const indexBlock = [
		"## SKC Hybrid Appendices (On-Demand)",
		"",
		`${parsed.appendices.length} reference appendices (${formatKb(savedBytes)}) are omitted from initial load to save context and latency.`,
		loadRule,
		"",
		"| Appendix | Size | URI | Summary |",
		"| --- | --- | --- | --- |",
		...rows,
	].join("\n");

	return `${parsed.core}\n\n---\n\n${indexBlock}`;
}

export interface ResolveHybridSkillRenderOptions {
	/** Specific section(s) (comma-separated), `"outline"`, `"full"`, or omitted for hybrid core. */
	section?: string;
	/** Force full content (including all appendices). */
	full?: boolean;
	/** Whether hybrid progressive disclosure is active for this skill (defaults to bundled UI and security skills). */
	hybrid?: boolean;
}

export interface ResolvedHybridSkillBody {
	readonly body: string;
	readonly mode: "full" | "hybrid-core" | "outline" | "section";
	readonly matchedSections?: readonly string[];
}

/**
 * Resolve the body text to inject for a skill invocation under SKC's hybrid disclosure rules.
 */
export function resolveHybridSkillBody(
	skill: Pick<Skill, "name" | "source">,
	rawContent: string,
	options?: ResolveHybridSkillRenderOptions,
): ResolvedHybridSkillBody {
	const parsed = parseHybridSkillContent(skill.name, rawContent);
	const rawSection = options?.section?.trim() ?? "";

	if (options?.full || rawSection.toLowerCase() === "full") {
		return { body: parsed.fullBody, mode: "full" };
	}

	if (rawSection.toLowerCase() === "outline" || rawSection.toLowerCase() === "index") {
		return { body: renderHybridSkillOutline(parsed), mode: "outline" };
	}

	if (rawSection.length > 0) {
		const requestedParts = rawSection
			.split(",")
			.map(part => part.trim())
			.filter(Boolean);
		const matched: HybridSkillSection[] = [];
		const missing: string[] = [];
		const seen = new Set<string>();
		for (const part of requestedParts) {
			const hit = findHybridSkillSection(parsed, part);
			if (!hit) {
				missing.push(part);
				continue;
			}
			const key = `${hit.kind}:${hit.id}`;
			if (!seen.has(key)) {
				seen.add(key);
				matched.push(hit);
			}
		}
		if (matched.length === 0) {
			const available = [...parsed.appendices.map(a => a.id), ...parsed.coreHeadings.map(h => h.id)];
			throw new Error(
				`Skill "${skill.name}" has no section matching "${rawSection}". Available: ${available.join(", ") || "none"}`,
			);
		}
		const header = `# ${skill.name} — Requested Sections (${matched.map(item => item.id).join(", ")})`;
		const warning = missing.length > 0 ? `\n\n> Note: unmatched section(s): ${missing.join(", ")}` : "";
		return {
			body: `${header}${warning}\n\n${matched.map(item => item.content).join("\n\n---\n\n")}`,
			mode: "section",
			matchedSections: matched.map(item => item.id),
		};
	}

	const useHybrid = options?.hybrid ?? (skill.source === "bundled:ui" || skill.source === "bundled:security");
	if (useHybrid && parsed.appendices.length > 0) {
		return {
			body: renderHybridSkillCore(parsed, skill.source),
			mode: "hybrid-core",
		};
	}

	return {
		body: parsed.fullBody,
		mode: "full",
	};
}

function buildSnippet(content: string, tokens: readonly string[]): string {
	const lower = content.toLowerCase();
	let firstPos = -1;
	for (const token of tokens) {
		const idx = lower.indexOf(token);
		if (idx >= 0 && (firstPos < 0 || idx < firstPos)) {
			firstPos = idx;
		}
	}
	if (firstPos < 0) {
		const clean = content.replace(/\s+/g, " ").trim();
		return clean.length <= MAX_SNIPPET_CHARS ? clean : `${clean.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
	}
	const start = Math.max(0, firstPos - 60);
	const end = Math.min(content.length, start + MAX_SNIPPET_CHARS);
	const raw = content.slice(start, end).replace(/\s+/g, " ").trim();
	const prefix = start > 0 ? "…" : "";
	const suffix = end < content.length ? "…" : "";
	return `${prefix}${raw}${suffix}`;
}

/**
 * Fast lexical search across sections (appendices + core headings) of bundled UI skills.
 * Used by `skill://ui-skills/search?q=<query>` and `skill://<name>?q=<query>`.
 */
export function searchHybridSkillSections(
	skills: readonly Pick<Skill, "name" | "content" | "source">[],
	query: string,
	options?: { limit?: number },
): HybridSkillSearchHit[] {
	const tokens = query
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter(token => token.length > 0);
	const limit = Math.max(1, Math.min(30, options?.limit ?? 8));
	if (tokens.length === 0) return [];

	const hits: HybridSkillSearchHit[] = [];
	for (const skill of skills) {
		if (typeof skill.content !== "string") continue;
		const parsed = parseHybridSkillContent(skill.name, skill.content);
		const allSections = [...parsed.appendices, ...parsed.coreHeadings];
		for (const section of allSections) {
			const skillLower = skill.name.toLowerCase();
			const idLower = section.id.toLowerCase();
			const titleLower = section.title.toLowerCase();
			const bodyLower = section.content.toLowerCase();
			let matchedTokens = 0;
			let score = 0;
			for (const token of tokens) {
				let tokenHit = false;
				if (skillLower.includes(token)) {
					score += 4;
					tokenHit = true;
				}
				if (idLower.includes(token) || titleLower.includes(token)) {
					score += 6;
					tokenHit = true;
				}
				if (bodyLower.includes(token)) {
					score += 2;
					tokenHit = true;
				}
				if (tokenHit) matchedTokens += 1;
			}
			if (matchedTokens === 0) continue;
			// Prefer sections matching ALL query tokens, and appendices (concrete references) slightly on ties.
			if (matchedTokens === tokens.length) score += 10;
			if (section.kind === "appendix") score += 1;

			hits.push({
				skill: skill.name,
				sectionId: section.id,
				title: section.title,
				kind: section.kind,
				uri: `skill://${skill.name}/${section.id}`,
				byteLength: section.byteLength,
				score,
				snippet: buildSnippet(section.content, tokens),
			});
		}
	}

	hits.sort((a, b) => b.score - a.score || a.byteLength - b.byteLength || a.uri.localeCompare(b.uri));
	return hits.slice(0, limit);
}
