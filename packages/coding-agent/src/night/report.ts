import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { NightEvent, NightRunSummary, NightTaskRecord } from "./types";

export async function appendNightEvent(eventsPath: string, event: NightEvent): Promise<void> {
	await fs.mkdir(path.dirname(eventsPath), { recursive: true });
	await fs.appendFile(eventsPath, `${JSON.stringify(event)}\n`, "utf8");
}

/**
 * Extract explicit `Source: guess` assumptions from a `GRILL.md` document so the
 * morning report surfaces every unbacked assumption first for human review.
 */
export function extractGuessesFromGrill(markdown: string): string[] {
	const guesses: string[] = [];
	for (const line of markdown.split("\n")) {
		const match = line.match(/Source:\s*guess\b[\s—–:-]*(.*)$/i);
		if (!match) continue;
		const cleaned = match[1]?.trim() || line.trim();
		if (cleaned && !guesses.includes(cleaned)) {
			guesses.push(cleaned);
		}
	}
	return guesses;
}

function formatClock(timestamp: number): string {
	const date = new Date(timestamp);
	const hh = String(date.getHours()).padStart(2, "0");
	const mm = String(date.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

function formatStatusBadge(status: NightTaskRecord["status"]): string {
	switch (status) {
		case "done":
			return "DONE";
		case "in_progress":
			return "IN PROGRESS";
		case "failed":
			return "FAILED";
		case "grilling":
			return "GRILLING";
		case "building":
			return "BUILDING";
		default:
			return "PENDING";
	}
}

export function renderMorningReport(summary: NightRunSummary): string {
	const doneCount = summary.tasks.filter(t => t.status === "done").length;
	const inProgressCount = summary.tasks.filter(
		t => t.status === "in_progress" || t.status === "building" || t.status === "grilling",
	).length;
	const failedCount = summary.tasks.filter(t => t.status === "failed").length;

	const lines: string[] = [
		"# SKC Night — Morning Report",
		"",
		`- **Started**: ${new Date(summary.startedAt).toISOString()}`,
		`- **Updated**: ${new Date(summary.finishedAt).toISOString()}`,
		`- **Wake deadline**: ${new Date(summary.deadlineAt).toISOString()}`,
		`- **Summary**: ${doneCount} done · ${inProgressCount} in progress · ${failedCount} failed · ${summary.totalRuns} runs · ${summary.limitsHit} limit hits · ${summary.handoffs} handoffs`,
		`- **Output folder**: \`${summary.outDir}\``,
		"",
	];

	const allGuesses: Array<{ task: string; guess: string }> = [];
	for (const task of summary.tasks) {
		for (const guess of task.guesses) {
			allGuesses.push({ task: task.slug, guess });
		}
	}

	if (allGuesses.length > 0) {
		lines.push("## Decisions Marked `Source: guess` (Review First)", "");
		for (const item of allGuesses) {
			lines.push(`- **${item.task}**: ${item.guess}`);
		}
		lines.push("");
	}

	lines.push("## Tasks", "", "| Task | Status | Branch / Folder | Models | Diff |", "| --- | --- | --- | --- | --- |");
	for (const task of summary.tasks) {
		const loc = task.branchName ? `\`${task.branchName}\`` : `\`${task.workspaceDir}\``;
		const models = task.modelsUsed.length > 0 ? task.modelsUsed.join(" → ") : "-";
		const diff = task.lastDiffStat ?? "-";
		lines.push(
			`| ${task.title.replaceAll("|", "\\|")} | ${formatStatusBadge(task.status)} | ${loc} | ${models} | ${diff} |`,
		);
	}
	lines.push("");

	for (const task of summary.tasks) {
		lines.push(`### ${task.slug} — ${task.title}`, "");
		lines.push(`- **Status**: ${formatStatusBadge(task.status)}`);
		lines.push(`- **Source**: ${task.idea.sources.join(", ")}`);
		lines.push(`- **Workspace**: \`${task.workspaceDir}\``);
		if (task.branchName) {
			lines.push(`- **Local branch (never pushed)**: \`${task.branchName}\``);
			lines.push(
				`- **Inspect**: \`git diff main...${task.branchName}\` or \`git -C "${task.workspaceDir}" log --oneline\``,
			);
		}
		lines.push(
			`- **Artifacts**: \`${task.artifactDir}\` (\`TASK.md\`, \`GRILL.md\`, \`SPEC.md\`, \`NOTES.md\`, \`DONE.md\`)`,
		);
		if (task.lastError) {
			lines.push(`- **Last note/error**: ${task.lastError}`);
		}
		lines.push("");
	}

	return `${lines.join("\n").trimEnd()}\n`;
}

export async function writeMorningReport(summary: NightRunSummary): Promise<void> {
	await fs.mkdir(path.dirname(summary.reportPath), { recursive: true });
	await Bun.write(summary.reportPath, renderMorningReport(summary));
}

export async function findLatestNightDir(baseOutDir: string): Promise<string | undefined> {
	const directReport = path.join(baseOutDir, "REPORT.md");
	if (await Bun.file(directReport).exists()) return baseOutDir;
	let entries: Dirent[];
	try {
		entries = await fs.readdir(baseOutDir, { withFileTypes: true });
	} catch {
		return undefined;
	}
	const dirs = entries
		.filter(entry => entry.isDirectory())
		.map(entry => entry.name)
		.sort()
		.reverse();
	for (const dir of dirs) {
		const candidate = path.join(baseOutDir, dir);
		if (
			(await Bun.file(path.join(candidate, "REPORT.md")).exists()) ||
			(await Bun.file(path.join(candidate, "events.jsonl")).exists())
		) {
			return candidate;
		}
	}
	return undefined;
}

export async function replayNightEvents(
	nightDir: string,
	options?: { targetSeconds?: number; write?: (line: string) => void },
): Promise<number> {
	const eventsPath = path.join(nightDir, "events.jsonl");
	const file = Bun.file(eventsPath);
	if (!(await file.exists())) {
		throw new Error(`No events.jsonl found in ${nightDir}`);
	}
	const write = options?.write ?? (line => process.stdout.write(`${line}\n`));
	const rawLines = (await file.text()).split("\n").filter(line => line.trim().length > 0);
	const events: NightEvent[] = [];
	for (const line of rawLines) {
		try {
			events.push(JSON.parse(line) as NightEvent);
		} catch {
			// Skip malformed lines.
		}
	}
	if (events.length === 0) return 0;

	const targetMs = Math.max(0, (options?.targetSeconds ?? 10) * 1000);
	const delayPerStep =
		events.length > 1 && targetMs > 0 ? Math.min(800, Math.floor(targetMs / (events.length - 1))) : 0;

	for (let i = 0; i < events.length; i += 1) {
		const event = events[i]!;
		const clock = formatClock(event.timestamp);
		const modelTag = event.model ? `[${event.model}] ` : "";
		const taskTag = event.task ? `(${event.task}) ` : "";
		write(`${clock} ${modelTag}${taskTag}${event.type}: ${event.message}`);
		if (delayPerStep > 0 && i < events.length - 1) {
			await Bun.sleep(delayPerStep);
		}
	}
	return events.length;
}
