/**
 * Computer trace recorder and strict parser (plan stage 9, format `skc-computer-trace/1`).
 *
 * A trace is JSONL: one header, numbered steps, one footer. Replayable steps carry the K4
 * selector (canonical JSON from the native side), the K3 token recorded at execution time,
 * and typed text only as a numbered parameter unless `--include-text` was given. Excluded
 * apps leave a content-free `excluded` marker. Screenshots are never stored.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir } from "@sayknow-cli/utils";
import * as z from "zod/v4";

export const COMPUTER_TRACE_FORMAT = "skc-computer-trace/1";
export const COMPUTER_TRACE_INVALID = "COMPUTER_TRACE_INVALID";
export const COMPUTER_TRACE_MAX_STEPS = 5_000;
export const COMPUTER_TRACE_MAX_BYTES = 5 * 1024 * 1024;
const TRACE_FILE_SUFFIX = ".trace.jsonl";
const TRACE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_CONDITIONS = 8;
const MAX_WAIT_MS = 60_000;

/** Actions replayed by resolving the recorded selector and calling the tool with `{ref}` only. */
export const COMPUTER_TRACE_TARGET_ACTIONS = ["ax_press", "ax_focus", "ax_type", "click"] as const;
export type ComputerTraceTargetAction = (typeof COMPUTER_TRACE_TARGET_ACTIONS)[number];

/** Read-only or observation actions: never trace steps (replay observes for itself). */
const UNRECORDED_ACTIONS = new Set([
	"screenshot",
	"inspect_elements",
	"wait_for",
	"batch",
	"parallel",
	"claim",
	"release",
	"live_start",
	"live_frame",
	"live_stop",
]);
const COORDINATE_ACTIONS = new Set(["click", "double_click", "move", "drag", "scroll"]);
const KEYBOARD_ACTIONS = new Set(["type", "keypress"]);

export class ComputerTraceError extends Error {
	readonly code = COMPUTER_TRACE_INVALID;
	constructor(message: string) {
		super(`${COMPUTER_TRACE_INVALID}: ${message}`);
		this.name = "ComputerTraceError";
	}
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const opaque = z
	.string()
	.min(1)
	.max(256)
	.regex(/^[\x21-\x7e]+$/, "must be printable ASCII without spaces");
const appId = z
	.string()
	.min(1)
	.max(1024)
	.refine(value => !/\p{Cc}/u.test(value), "must not contain control characters");
const selectorString = z
	.string()
	.min(1)
	.max(4096)
	.refine(isSelectorJson, "must be a K4 selector JSON object ({v:1, app, ...})");
const actionName = z.string().regex(/^[a-z][a-z_]{0,31}$/);

const conditionSchema = z.strictObject({
	type: z.enum(["element_exists", "element_gone", "element_enabled"]),
	selector: selectorString,
});
export type ComputerTraceCondition = z.infer<typeof conditionSchema>;

const resultSchema = z.strictObject({
	status: z.enum(["success", "error"]),
	code: z
		.string()
		.regex(/^[A-Z][A-Z0-9_]{0,63}$/)
		.optional(),
});
export type ComputerTraceResult = z.infer<typeof resultSchema>;

const textSchema = z.union([
	z.strictObject({ param: z.number().int().positive(), length: z.number().int().nonnegative() }),
	z.strictObject({ value: z.string().max(100_000) }),
]);
export type ComputerTraceText = z.infer<typeof textSchema>;

const headerSchema = z.strictObject({
	kind: z.literal("header"),
	format: z.literal(COMPUTER_TRACE_FORMAT),
	apps: z.array(appId).max(256),
	includeText: z.boolean(),
	createdAt: z.iso.datetime(),
});

const targetStepSchema = z.strictObject({
	kind: z.literal("step"),
	index: z.number().int().positive(),
	action: z.enum(COMPUTER_TRACE_TARGET_ACTIONS),
	app: appId,
	selector: selectorString,
	token: opaque,
	nameHash: opaque.optional(),
	text: textSchema.optional(),
	pre: z.array(conditionSchema).max(MAX_CONDITIONS).optional(),
	post: z.array(conditionSchema).max(MAX_CONDITIONS).optional(),
	result: resultSchema,
	durationMs: z.number().int().nonnegative(),
});

const waitStepSchema = z.strictObject({
	kind: z.literal("step"),
	index: z.number().int().positive(),
	action: z.literal("wait"),
	ms: z.number().int().nonnegative().max(MAX_WAIT_MS),
	result: resultSchema,
	durationMs: z.number().int().nonnegative(),
});

const markerStepSchema = z.strictObject({
	kind: z.literal("step"),
	index: z.number().int().positive(),
	marker: z.enum(["coordinate", "keyboard", "isolation", "unsupported"]),
	action: actionName,
	result: resultSchema,
	durationMs: z.number().int().nonnegative(),
});

/** Excluded-app steps keep nothing but their position. */
const excludedStepSchema = z.strictObject({
	kind: z.literal("step"),
	index: z.number().int().positive(),
	marker: z.literal("excluded"),
});

const footerSchema = z.strictObject({
	kind: z.literal("footer"),
	steps: z.number().int().nonnegative().max(COMPUTER_TRACE_MAX_STEPS),
	truncated: z.boolean(),
});

const stepSchema = z.union([targetStepSchema, waitStepSchema, markerStepSchema, excludedStepSchema]);

export type ComputerTraceHeader = z.infer<typeof headerSchema>;
export type ComputerTraceTargetStep = z.infer<typeof targetStepSchema>;
export type ComputerTraceWaitStep = z.infer<typeof waitStepSchema>;
export type ComputerTraceMarkerStep = z.infer<typeof markerStepSchema>;
export type ComputerTraceExcludedStep = z.infer<typeof excludedStepSchema>;
export type ComputerTraceStep = z.infer<typeof stepSchema>;
export type ComputerTraceFooter = z.infer<typeof footerSchema>;

export interface ComputerTrace {
	header: ComputerTraceHeader;
	steps: ComputerTraceStep[];
	footer: ComputerTraceFooter;
}

function isSelectorJson(value: string): boolean {
	try {
		const parsed: unknown = JSON.parse(value);
		return (
			typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed) &&
			(parsed as { v?: unknown }).v === 1 &&
			typeof (parsed as { app?: unknown }).app === "string" &&
			(parsed as { app: string }).app.length > 0
		);
	} catch {
		return false;
	}
}

/** The `app` field of a K4 selector, or undefined when it is not a selector. */
export function selectorApp(selector: string): string | undefined {
	if (!isSelectorJson(selector)) return undefined;
	return (JSON.parse(selector) as { app: string }).app;
}

function describeIssues(error: z.ZodError): string {
	// Paths and messages only: issue inputs could echo trace content.
	return error.issues
		.slice(0, 3)
		.map(issue => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
		.join("; ");
}

/**
 * Strict parser. Rejects unknown fields/actions, a missing or misplaced header/footer,
 * non-sequential indexes, a footer count mismatch, and steps whose app is not declared.
 */
export function parseComputerTrace(text: string): ComputerTrace {
	if (Buffer.byteLength(text, "utf8") > COMPUTER_TRACE_MAX_BYTES + 64 * 1024) {
		throw new ComputerTraceError("trace exceeds the size limit");
	}
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	if (lines.length < 2) throw new ComputerTraceError("trace needs a header and a footer");

	const parseLine = <T>(schema: z.ZodType<T>, line: string, lineNo: number): T => {
		let raw: unknown;
		try {
			raw = JSON.parse(line);
		} catch {
			throw new ComputerTraceError(`line ${lineNo} is not valid JSON`);
		}
		const result = schema.safeParse(raw);
		if (!result.success) throw new ComputerTraceError(`line ${lineNo}: ${describeIssues(result.error)}`);
		return result.data;
	};

	const header = parseLine(headerSchema, lines[0]!, 1);
	const lastLine = lines.at(-1)!;
	if (!lastLine.includes('"footer"')) throw new ComputerTraceError("trace has no footer (recording was not stopped)");
	const footer = parseLine(footerSchema, lastLine, lines.length);
	const apps = new Set(header.apps);
	if (apps.size !== header.apps.length) throw new ComputerTraceError("header apps contain duplicates");

	const steps: ComputerTraceStep[] = [];
	for (let i = 1; i < lines.length - 1; i++) {
		const step = parseLine(stepSchema, lines[i]!, i + 1);
		if (step.index !== steps.length + 1) throw new ComputerTraceError(`line ${i + 1}: step index is out of order`);
		if ("selector" in step) {
			const owners = [step.selector, ...(step.pre ?? []), ...(step.post ?? [])].map(entry =>
				selectorApp(typeof entry === "string" ? entry : entry.selector),
			);
			if (owners.some(owner => owner !== step.app)) {
				throw new ComputerTraceError(`line ${i + 1}: selector app does not match the step app`);
			}
			if (!apps.has(step.app)) throw new ComputerTraceError(`line ${i + 1}: step app is not declared in the header`);
			if ((step.action === "ax_type") !== (step.text !== undefined)) {
				throw new ComputerTraceError(`line ${i + 1}: text is required for ax_type and forbidden otherwise`);
			}
			if (step.text && "value" in step.text && !header.includeText) {
				throw new ComputerTraceError(`line ${i + 1}: literal text in a trace recorded without --include-text`);
			}
		}
		steps.push(step);
	}
	if (footer.steps !== steps.length) throw new ComputerTraceError("footer step count does not match the steps");
	return { header, steps, footer };
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export function getComputerTraceDir(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, "computer", "traces");
}

export function validateComputerTraceName(name: string): string {
	if (!TRACE_NAME_PATTERN.test(name) || name.includes("..")) {
		throw new ComputerTraceError("trace name must be 1-64 characters of letters, digits, '.', '_' or '-'");
	}
	return name;
}

export function getComputerTracePath(name: string, agentDir?: string): string {
	return path.join(getComputerTraceDir(agentDir), `${validateComputerTraceName(name)}${TRACE_FILE_SUFFIX}`);
}

/** `<trace>` CLI argument: a bare name resolves under the trace dir, anything else is a path. */
export function resolveComputerTraceArgument(arg: string, agentDir?: string): string {
	if (TRACE_NAME_PATTERN.test(arg) && !arg.endsWith(".jsonl") && !arg.includes("..")) {
		return getComputerTracePath(arg, agentDir);
	}
	return path.resolve(arg);
}

export interface ComputerTraceListEntry {
	name: string;
	path: string;
	bytes: number;
	modifiedAt: string;
}

export async function listComputerTraces(agentDir?: string): Promise<ComputerTraceListEntry[]> {
	const dir = getComputerTraceDir(agentDir);
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const entries: ComputerTraceListEntry[] = [];
	for (const file of names.sort()) {
		if (!file.endsWith(TRACE_FILE_SUFFIX)) continue;
		const name = file.slice(0, -TRACE_FILE_SUFFIX.length);
		if (!TRACE_NAME_PATTERN.test(name)) continue;
		const filePath = path.join(dir, file);
		const stat = await fs.stat(filePath);
		entries.push({ name, path: filePath, bytes: stat.size, modifiedAt: stat.mtime.toISOString() });
	}
	return entries;
}

/** Returns false when the trace does not exist. */
export async function deleteComputerTrace(name: string, agentDir?: string): Promise<boolean> {
	try {
		await fs.unlink(getComputerTracePath(name, agentDir));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

/**
 * One executed computer action as the leader's `emitComputerRecord` sink sees it (success
 * and failure). Raw `text` is accepted only so the recorder can drop it; it is persisted
 * solely with `includeText` and never for secure or excluded targets.
 */
export interface ComputerRecordEvent {
	action: string;
	status: "success" | "error" | "disabled";
	code?: string;
	durationMs: number;
	/** Target app id (bundle id or `exe:<path>`); defaults to the selector's app. */
	app?: string;
	/** The target app is on the exclusion list: only a content-free marker is kept. */
	excluded?: boolean;
	/** The target is a secure field: text is never persisted. */
	secure?: boolean;
	/** Live K4/K3 identity, present for ref actions and hit-tested coordinate clicks. */
	target?: { selector: string; token: string; nameHash?: string };
	text?: string;
	ms?: number;
	pre?: readonly ComputerTraceCondition[];
	post?: readonly ComputerTraceCondition[];
}

export type ComputerTraceStopReason = "max_steps" | "max_bytes";

export interface ComputerTraceRecorderOptions {
	name: string;
	includeText?: boolean;
	agentDir?: string;
	/** Defense in depth on top of `event.excluded`. */
	isAppExcluded?: (app: string) => boolean;
	/** Called once when a limit is reached; later steps are dropped. */
	onLimit?: (reason: ComputerTraceStopReason) => void;
	now?: () => Date;
}

export interface ComputerTraceStopResult {
	path: string;
	steps: number;
	truncated: boolean;
}

export class ComputerTraceRecorder {
	readonly path: string;
	readonly includeText: boolean;
	readonly #isAppExcluded: (app: string) => boolean;
	readonly #onLimit?: (reason: ComputerTraceStopReason) => void;
	readonly #createdAt: string;
	readonly #lines: string[] = [];
	readonly #apps: string[] = [];
	#bytes = 0;
	#nextParam = 1;
	#truncated = false;
	#stopped = false;

	private constructor(filePath: string, options: ComputerTraceRecorderOptions) {
		this.path = filePath;
		this.includeText = options.includeText === true;
		this.#isAppExcluded = options.isAppExcluded ?? (() => false);
		this.#onLimit = options.onLimit;
		this.#createdAt = (options.now?.() ?? new Date()).toISOString();
	}

	/** Reserves `<agentDir>/computer/traces/<name>.trace.jsonl` (0600, fails if it exists). */
	static async start(options: ComputerTraceRecorderOptions): Promise<ComputerTraceRecorder> {
		const filePath = getComputerTracePath(options.name, options.agentDir);
		await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
		const recorder = new ComputerTraceRecorder(filePath, options);
		const handle = await fs.open(filePath, "wx", 0o600);
		try {
			// Placeholder without a footer: a crash leaves a trace that replay refuses.
			await handle.writeFile(`${JSON.stringify(recorder.#header())}\n`);
		} finally {
			await handle.close();
		}
		return recorder;
	}

	get active(): boolean {
		return !this.#stopped;
	}

	get stepCount(): number {
		return this.#lines.length;
	}

	get truncated(): boolean {
		return this.#truncated;
	}

	/** Appends one step. Returns false when the event is not recorded (read-only, stopped, over limit). */
	record(event: ComputerRecordEvent): boolean {
		if (this.#stopped || this.#truncated) return false;
		const step = this.#toStep(event, this.#lines.length + 1);
		if (!step) return false;
		const line = JSON.stringify(step);
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		const newApp = "app" in step && !this.#apps.includes(step.app) ? step.app : undefined;
		const headerBytes =
			Buffer.byteLength(JSON.stringify(this.#header(newApp ? [...this.#apps, newApp] : this.#apps)), "utf8") + 1;
		const footerBytes = 80;
		if (this.#lines.length >= COMPUTER_TRACE_MAX_STEPS) return this.#hitLimit("max_steps");
		if (headerBytes + this.#bytes + lineBytes + footerBytes > COMPUTER_TRACE_MAX_BYTES) {
			return this.#hitLimit("max_bytes");
		}
		if (newApp) this.#apps.push(newApp);
		if ("text" in step && step.text && "param" in step.text) this.#nextParam++;
		this.#lines.push(line);
		this.#bytes += lineBytes;
		return true;
	}

	/** Writes header, steps and footer atomically (0600). Idempotent. */
	async stop(): Promise<ComputerTraceStopResult> {
		if (!this.#stopped) {
			this.#stopped = true;
			const footer: ComputerTraceFooter = { kind: "footer", steps: this.#lines.length, truncated: this.#truncated };
			const body = [JSON.stringify(this.#header()), ...this.#lines, JSON.stringify(footer)].join("\n");
			const tmp = `${this.path}.${process.pid}.tmp`;
			await fs.writeFile(tmp, `${body}\n`, { mode: 0o600, flag: "w" });
			await fs.chmod(tmp, 0o600);
			await fs.rename(tmp, this.path);
		}
		return { path: this.path, steps: this.#lines.length, truncated: this.#truncated };
	}

	#hitLimit(reason: ComputerTraceStopReason): false {
		this.#truncated = true;
		this.#onLimit?.(reason);
		return false;
	}

	#header(apps: readonly string[] = this.#apps): ComputerTraceHeader {
		return {
			kind: "header",
			format: COMPUTER_TRACE_FORMAT,
			apps: [...apps],
			includeText: this.includeText,
			createdAt: this.#createdAt,
		};
	}

	#toStep(event: ComputerRecordEvent, index: number): ComputerTraceStep | undefined {
		if (UNRECORDED_ACTIONS.has(event.action)) return undefined;
		const app = event.app ?? (event.target ? selectorApp(event.target.selector) : undefined);
		if (event.excluded || (app !== undefined && this.#isAppExcluded(app))) {
			return { kind: "step", index, marker: "excluded" };
		}
		const result: ComputerTraceResult = {
			status: event.status === "success" ? "success" : "error",
		};
		if (event.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(event.code)) result.code = event.code;
		const durationMs = Math.max(0, Math.round(Number.isFinite(event.durationMs) ? event.durationMs : 0));
		const marker = (kind: ComputerTraceMarkerStep["marker"]): ComputerTraceStep => ({
			kind: "step",
			index,
			marker: kind,
			action: actionName.safeParse(event.action).success ? event.action : "unknown",
			result,
			durationMs,
		});

		if (event.action.startsWith("isolate_")) return marker("isolation");
		if (event.action === "wait") {
			const ms = event.ms;
			if (ms === undefined || !Number.isInteger(ms) || ms < 0 || ms > MAX_WAIT_MS) return marker("unsupported");
			return { kind: "step", index, action: "wait", ms, result, durationMs };
		}
		const targetAction = (COMPUTER_TRACE_TARGET_ACTIONS as readonly string[]).includes(event.action)
			? (event.action as ComputerTraceTargetAction)
			: undefined;
		const target = event.target;
		const usable =
			targetAction !== undefined &&
			target !== undefined &&
			app !== undefined &&
			selectorApp(target.selector) === app &&
			selectorString.safeParse(target.selector).success &&
			opaque.safeParse(target.token).success;
		if (!usable) {
			if (COORDINATE_ACTIONS.has(event.action)) return marker("coordinate");
			if (KEYBOARD_ACTIONS.has(event.action)) return marker("keyboard");
			return marker("unsupported");
		}
		const step: ComputerTraceTargetStep = {
			kind: "step",
			index,
			action: targetAction,
			app,
			selector: target.selector,
			token: target.token,
			result,
			durationMs,
		};
		if (target.nameHash && opaque.safeParse(target.nameHash).success) step.nameHash = target.nameHash;
		if (targetAction === "ax_type") {
			const text = event.text ?? "";
			step.text =
				this.includeText && !event.secure ? { value: text } : { param: this.#nextParam, length: text.length };
		}
		const pre = filterConditions(event.pre, app);
		const post = filterConditions(event.post, app);
		if (pre) step.pre = pre;
		if (post) step.post = post;
		return step;
	}
}

function filterConditions(
	conditions: readonly ComputerTraceCondition[] | undefined,
	app: string,
): ComputerTraceCondition[] | undefined {
	const kept = (conditions ?? [])
		.filter(condition => conditionSchema.safeParse(condition).success && selectorApp(condition.selector) === app)
		.slice(0, MAX_CONDITIONS)
		.map(condition => ({ type: condition.type, selector: condition.selector }));
	return kept.length > 0 ? kept : undefined;
}

// ---------------------------------------------------------------------------
// Process-wide active recording (one per process; leader wires slash + sink)
// ---------------------------------------------------------------------------

let activeRecorder: ComputerTraceRecorder | undefined;

export function getActiveComputerTraceRecorder(): ComputerTraceRecorder | undefined {
	return activeRecorder;
}

export async function startComputerTraceRecording(
	options: ComputerTraceRecorderOptions,
): Promise<ComputerTraceRecorder> {
	if (activeRecorder) throw new Error("A computer trace recording is already active; stop it first.");
	activeRecorder = await ComputerTraceRecorder.start(options);
	return activeRecorder;
}

/** Sink entry point; a no-op when nothing is recording. */
export function recordComputerTraceEvent(event: ComputerRecordEvent): boolean {
	return activeRecorder?.record(event) ?? false;
}

/** Flush and close the active recording (dispose, kill-switch notice, `/computer record stop`). */
export async function stopComputerTraceRecording(): Promise<ComputerTraceStopResult | undefined> {
	const recorder = activeRecorder;
	activeRecorder = undefined;
	return recorder?.stop();
}
