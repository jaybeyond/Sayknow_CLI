/**
 * Protocol handler for skill:// URLs.
 *
 * Resolves skill names to their SKILL.md files, on-demand hybrid appendix/sections
 * for embedded skills, cross-skill UI section search, or relative paths within
 * filesystem skill directories.
 *
 * URL forms:
 * - skill://<name> - Reads SKILL.md (or `?mode=core`, `?outline=1`, `?section=<sec>`, `?q=<query>`)
 * - skill://<name>/<path> - Reads relative file path on disk, or matching appendix/section for embedded skills
 * - skill://ui-skills - Compact index of bundled UI skills with core/appendix sizes
 * - skill://ui-skills/search?q=<query>&limit=<n> - Fast lexical search across bundled UI skill sections
 */
import * as path from "node:path";
import {
	parseHybridSkillContent,
	resolveHybridSkillBody,
	searchHybridSkillSections,
} from "../defaults/ui-skill-hybrid";
import { getActiveSkills } from "../extensibility/skills";
import { realSkillPath } from "./skill-path";
import type { InternalResource, InternalUrl, ProtocolHandler } from "./types";

function getContentType(filePath: string): InternalResource["contentType"] {
	const ext = path.extname(filePath).toLowerCase();
	if (ext === ".md") return "text/markdown";
	return "text/plain";
}

/**
 * Validate that a path is safe (no traversal, no absolute paths).
 */
export function validateRelativePath(relativePath: string): void {
	if (path.isAbsolute(relativePath)) {
		throw new Error("Absolute paths are not allowed in skill:// URLs");
	}

	const normalized = path.normalize(relativePath);
	if (normalized.startsWith("..") || normalized.includes("/../") || normalized.includes("/..")) {
		throw new Error("Path traversal (..) is not allowed in skill:// URLs");
	}
}

/**
 * Handler for skill:// URLs.
 */
export class SkillProtocolHandler implements ProtocolHandler {
	readonly scheme = "skill";
	readonly immutable = true;

	async resolve(url: InternalUrl): Promise<InternalResource> {
		const skills = getActiveSkills();

		const skillName = url.rawHost || url.hostname;
		if (!skillName) {
			throw new Error("skill:// URL requires a skill name: skill://<name>");
		}

		// Virtual catalog/search route across bundled UI skills:
		// - skill://ui-skills -> compact catalog of bundled UI skills
		// - skill://ui-skills/search?q=<query>&limit=<n> -> section-level search
		if (skillName === "ui-skills") {
			const uiSkills = skills.filter(s => s.source === "bundled:ui");
			const subPath = (url.pathname || "").replace(/^\/+/, "").toLowerCase();
			const q = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim();
			if (subPath === "search" || q.length > 0) {
				const rawLimit = Number(url.searchParams.get("limit"));
				const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 8;
				const hits = searchHybridSkillSections(uiSkills, q, { limit });
				const payload = JSON.stringify({ query: q, count: hits.length, results: hits }, null, 2);
				return {
					url: url.href,
					content: payload,
					contentType: "application/json",
					size: Buffer.byteLength(payload, "utf-8"),
					sourcePath: "embedded:skc/ui-skills/search",
					notes: [],
				};
			}
			const catalog = uiSkills.map(s => {
				const parsed = typeof s.content === "string" ? parseHybridSkillContent(s.name, s.content) : null;
				return {
					name: s.name,
					description: s.description,
					coreBytes: parsed?.coreByteLength ?? 0,
					fullBytes: parsed?.fullByteLength ?? 0,
					appendices: parsed?.appendices.map(a => a.id) ?? [],
				};
			});
			const payload = JSON.stringify({ skillCount: catalog.length, skills: catalog }, null, 2);
			return {
				url: url.href,
				content: payload,
				contentType: "application/json",
				size: Buffer.byteLength(payload, "utf-8"),
				sourcePath: "embedded:skc/ui-skills",
				notes: [],
			};
		}

		const skill = skills.find(s => s.name === skillName);
		if (!skill) {
			const available = skills.filter(s => s.hide !== true).map(s => s.name);
			const availableStr = available.length > 0 ? available.join(", ") : "none";
			throw new Error(`Unknown skill: ${skillName}\nAvailable: ${availableStr}`);
		}

		let targetPath: string;
		const urlPath = url.pathname;
		const hasRelativePath = urlPath && urlPath !== "/" && urlPath !== "";
		const querySearch = (url.searchParams.get("q") ?? url.searchParams.get("query") ?? "").trim();
		const querySection = (url.searchParams.get("section") ?? "").trim();
		const queryOutline = url.searchParams.get("outline") === "1" || url.searchParams.get("outline") === "true";
		const queryMode = (url.searchParams.get("mode") ?? "").trim().toLowerCase();

		if (typeof skill.content === "string" && skill.baseDir.startsWith("embedded:")) {
			if (querySearch.length > 0) {
				const rawLimit = Number(url.searchParams.get("limit"));
				const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 8;
				const hits = searchHybridSkillSections([skill], querySearch, { limit });
				const payload = JSON.stringify(
					{ skill: skill.name, query: querySearch, count: hits.length, results: hits },
					null,
					2,
				);
				return {
					url: url.href,
					content: payload,
					contentType: "application/json",
					size: Buffer.byteLength(payload, "utf-8"),
					sourcePath: `${skill.filePath}?q=${encodeURIComponent(querySearch)}`,
					notes: [],
				};
			}

			if (hasRelativePath) {
				const relativePath = decodeURIComponent(urlPath.slice(1));
				validateRelativePath(relativePath);
				const resolved = resolveHybridSkillBody(skill, skill.content, { section: relativePath });
				return {
					url: url.href,
					content: resolved.body,
					contentType: "text/markdown",
					size: Buffer.byteLength(resolved.body, "utf-8"),
					sourcePath: `${skill.filePath}#${relativePath}`,
					notes: [],
				};
			}

			if (queryOutline || querySection.length > 0 || queryMode === "core" || queryMode === "full") {
				const resolved = resolveHybridSkillBody(skill, skill.content, {
					section: queryOutline ? "outline" : querySection || undefined,
					full: queryMode === "full",
					hybrid: queryMode === "core" ? true : undefined,
				});
				return {
					url: url.href,
					content: resolved.body,
					contentType: "text/markdown",
					size: Buffer.byteLength(resolved.body, "utf-8"),
					sourcePath: skill.filePath,
					notes: [],
				};
			}
		}

		if (hasRelativePath) {
			if (skill.baseDir.startsWith("embedded:")) {
				throw new Error(`Embedded skill ${skill.name} does not include relative file assets`);
			}
			const relativePath = decodeURIComponent(urlPath.slice(1));
			validateRelativePath(relativePath);
			targetPath = path.join(skill.baseDir, relativePath);

			const resolvedPath = path.resolve(targetPath);
			const resolvedBaseDir = path.resolve(skill.baseDir);
			if (!resolvedPath.startsWith(resolvedBaseDir + path.sep) && resolvedPath !== resolvedBaseDir) {
				throw new Error("Path traversal is not allowed");
			}
			targetPath = await realSkillPath(skill.baseDir, targetPath);
		} else {
			targetPath = skill.filePath;
		}

		if (typeof skill.content === "string" && !hasRelativePath) {
			return {
				url: url.href,
				content: skill.content,
				contentType: "text/markdown",
				size: Buffer.byteLength(skill.content, "utf-8"),
				sourcePath: targetPath,
				notes: [],
			};
		}

		const file = Bun.file(targetPath);
		if (!(await file.exists())) {
			throw new Error(`File not found: ${targetPath}`);
		}

		const content = await file.text();
		return {
			url: url.href,
			content,
			contentType: getContentType(targetPath),
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: targetPath,
			notes: [],
		};
	}
}
