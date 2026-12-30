import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@sayknow-cli/agent-core";
import type { ImageContent } from "@sayknow-cli/ai";
import { logger, postmortem, prompt } from "@sayknow-cli/utils";
import * as z from "zod/v4";
import computerDescription from "../prompts/tools/computer.md" with { type: "text" };
import { formatDimensionNote, resizeImage } from "../utils/image-resize";
import { getAppNote } from "./computer/app-notes";
import {
	ConditionWaitError,
	conditionSchema,
	diffSnapshots,
	evaluateCondition,
	waitForCondition,
} from "./computer/conditions";
import { chooseBranch } from "./computer/decider";
import { recordComputerStep, stopComputerRecordingForOwner } from "./computer/recording";
import {
	assertCurrent,
	type DisplayDescriptor,
	exclusions,
	fail,
	inspect,
	isComputerCallable,
	isComputerEnabled,
	isComputerLoadablePlatform,
	isComputerSupportedPlatform,
	observe,
	ownerFor,
	resolveDisplaySelector,
	resolveLive,
	serialized,
	setComputerArchForTests,
	setComputerPlatformForTests,
	syncComputerIndicatorConfig,
} from "./computer/runtime";
import { evaluateComputerSafetyGate, type SafetyAxElementContext, type SafetyVerdict } from "./computer/safety-gate";
import {
	ComputerSessionGuard,
	fingerprintFocused,
	fingerprintScreenshot,
	fingerprintSnapshot,
	verifyDriveTypeResult,
} from "./computer/stuck-guard";
import { markScreenshotFallbackDirCreatedForGc } from "./computer-gc";
import type { ToolSession } from "./index";
import type { OutputMeta } from "./output-meta";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";

const buttonSchema = z.enum(["left", "right", "middle"]);
const modeSchema = z.enum(["dry_run", "background", "drive"]);
const shared = {
	timeout: z.number().positive().optional().describe("Maximum time in seconds for this action."),
	include_screenshot: z.boolean().optional().describe("Capture a bounded post-action screenshot when supported."),
	mode: modeSchema
		.optional()
		.describe(
			"Execution mode (dry_run previews without posting input, background restricts to AX/background open without moving the cursor, drive allows real mouse/keyboard). Cannot escalate above a stricter computer.mode setting.",
		),
};

const reference = z.string().regex(/^r1_[a-zA-Z2-7]{16}$/);
const expectedTarget = z.union([
	z.strictObject({ ref: reference }),
	z
		.strictObject({ role: z.string().min(1).optional(), name: z.string().min(1).optional() })
		.refine(v => v.name || v.role),
]);
const pointer = { capture_id: z.number().int().positive().optional() };
const verifiedPointer = { ...pointer, expect: expectedTarget.optional() };
const screenshotSchema = z
	.object({
		action: z.literal("screenshot"),
		target: z.enum(["display", "window", "region"]).optional(),
		app: z.string().min(1).optional(),
		title_contains: z.string().min(1).optional(),
		x: z.number().optional(),
		y: z.number().optional(),
		width: z.number().positive().optional(),
		height: z.number().positive().optional(),
		exclude_apps: z.array(z.string().min(1)).optional(),
		...shared,
	})
	.strict()
	.refine(v => {
		const hasRegion = v.x !== undefined || v.y !== undefined || v.width !== undefined || v.height !== undefined;
		const allRegion = v.x !== undefined && v.y !== undefined && v.width !== undefined && v.height !== undefined;
		const hasWindow = v.app !== undefined || v.title_contains !== undefined;
		if (v.target === "region") return allRegion && !hasWindow;
		if (v.target === "window") return v.app !== undefined && !hasRegion;
		return !hasRegion && !hasWindow;
	});
const clickSchema = z
	.object({
		action: z.literal("click"),
		x: z.number().optional(),
		y: z.number().optional(),
		ref: reference.optional(),
		button: buttonSchema.optional(),
		...verifiedPointer,
		...shared,
	})
	.strict()
	.refine(v => (v.ref ? v.x === undefined && v.y === undefined : v.x !== undefined && v.y !== undefined));
const doubleClickSchema = z
	.object({
		action: z.literal("double_click"),
		...verifiedPointer,
		x: z.number(),
		y: z.number(),
		button: buttonSchema.optional(),
		...shared,
	})
	.strict();
const moveSchema = z
	.object({
		action: z.literal("move"),
		x: z.number(),
		y: z.number(),
		button: buttonSchema.optional(),
		...pointer,
		...shared,
	})
	.strict();
const dragSchema = z
	.object({
		action: z.literal("drag"),
		...verifiedPointer,
		x: z.number(),
		y: z.number(),
		to_x: z.number(),
		to_y: z.number(),
		button: buttonSchema.optional(),
		...shared,
	})
	.strict();
const scrollSchema = z
	.object({
		action: z.literal("scroll"),
		...pointer,
		x: z.number(),
		y: z.number(),
		scroll_x: z.number(),
		scroll_y: z.number(),
		...shared,
	})
	.strict();
const typeSchema = z.object({ action: z.literal("type"), text: z.string(), ...shared }).strict();
const keypressSchema = z
	.object({ action: z.literal("keypress"), keys: z.array(z.string()).min(1), ...shared })
	.strict();
const waitSchema = z.object({ action: z.literal("wait"), ms: z.number().int().nonnegative(), ...shared }).strict();
const inspectElementsSchema = z
	.object({
		action: z.literal("inspect_elements"),
		diff_from: z.union([z.literal("last"), z.number().int().positive()]).optional(),
		app: z
			.string()
			.min(1)
			.optional()
			.describe("Target app name, bundle identifier, or PID; defaults to the frontmost app."),
		limit: z
			.number()
			.int()
			.min(1)
			.max(200)
			.optional()
			.describe("Maximum number of Accessibility elements to return (default 80, max 200)."),
		...shared,
	})
	.strict();
const axTarget = {
	element_id: z.number().int().positive().optional(),
	snapshot_id: z.number().int().positive().optional(),
	ref: reference.optional(),
	...shared,
};
function validAxTarget(v: { ref?: string; element_id?: number; snapshot_id?: number }): boolean {
	return v.ref ? v.element_id === undefined && v.snapshot_id === undefined : v.element_id !== undefined;
}
const axPressSchema = z.strictObject({ action: z.literal("ax_press"), ...axTarget }).refine(validAxTarget);
const axFocusSchema = z.strictObject({ action: z.literal("ax_focus"), ...axTarget }).refine(validAxTarget);
const axTypeSchema = z
	.strictObject({ action: z.literal("ax_type"), text: z.string(), replace: z.boolean().optional(), ...axTarget })
	.refine(validAxTarget);
const waitForSchema = z.strictObject({
	action: z.literal("wait_for"),
	app: z.string().min(1).optional(),
	condition: conditionSchema,
	...shared,
});
const openSchema = z
	.object({
		action: z.literal("open"),
		target: z
			.string()
			.min(1)
			.describe("Installed macOS app name, plain folder path/name, or http(s)/mailto URL to open."),
		...shared,
	})
	.strict();

const singleActionSchemas = [
	screenshotSchema,
	clickSchema,
	doubleClickSchema,
	moveSchema,
	dragSchema,
	scrollSchema,
	typeSchema,
	keypressSchema,
	waitSchema,
	inspectElementsSchema,
	axPressSchema,
	axTypeSchema,
	axFocusSchema,
	openSchema,
	waitForSchema,
	z.strictObject({
		action: z.literal("claim"),
		app: z.string().min(1),
		window: z.number().int().positive().optional(),
		...shared,
	}),
	z.strictObject({ action: z.literal("release"), lease: z.string().min(1), ...shared }),
	z.strictObject({
		action: z.literal("list_displays"),
		include_identify: z.boolean().optional(),
		...shared,
	}),
	z.strictObject({
		action: z.literal("set_display_scope"),
		display: z.union([z.number().int().positive(), z.string().min(1)]),
		...shared,
	}),
	z.strictObject({
		action: z.literal("live_start"),
		target: z.enum(["display", "region"]).optional(),
		x: z.number().optional(),
		y: z.number().optional(),
		width: z.number().positive().optional(),
		height: z.number().positive().optional(),
		fps: z.number().int().min(1).max(5).optional(),
		max_duration: z.number().int().min(1).max(300).optional(),
		exclude_apps: z.array(z.string().min(1)).optional(),
		...shared,
	}),
	z.strictObject({
		action: z.literal("live_frame"),
		stream_id: z.string().min(1),
		since_seq: z.number().int().nonnegative().optional(),
		...shared,
	}),
	z.strictObject({
		action: z.literal("live_stop"),
		stream_id: z.string().min(1),
		...shared,
	}),
	z.strictObject({
		action: z.literal("isolate_start"),
		width: z.number().int().min(640).max(3840).optional(),
		height: z.number().int().min(480).max(2160).optional(),
		...shared,
	}),
	z.strictObject({
		action: z.literal("isolate_move"),
		app: z.string().min(1).optional(),
		window_id: z.number().int().positive().optional(),
		...shared,
	}),
	z.strictObject({ action: z.literal("isolate_stop"), ...shared }),
	z.strictObject({ action: z.literal("isolate_status"), ...shared }),
] as const;

export const singleComputerSchema = z.discriminatedUnion("action", singleActionSchemas);

const laneSchema = z.strictObject({
	app: z.string().min(1),
	actions: z
		.array(
			z.discriminatedUnion("action", [
				inspectElementsSchema,
				waitForSchema,
				axPressSchema,
				axFocusSchema,
				axTypeSchema,
			]),
		)
		.min(1)
		.max(100),
});
const parallelSchema = z.strictObject({
	action: z.literal("parallel"),
	lanes: z.array(laneSchema).min(1).max(4),
	...shared,
});
// Validate nested branch/batch actions strictly via safeParse so the wire JSON
// schema embeds the full `singleActionSchemas` grammar only once (at the root
// `computerSchema`) instead of repeating it inside `branch` and `batchStep`.
const nestedActionNames = z.enum(singleActionSchemas.map(schema => schema.shape.action.value));
const nestedActionSchema = z
	.looseObject({ action: nestedActionNames })
	.refine(action => singleComputerSchema.safeParse(action).success, "Invalid nested computer action");
const branch = z.strictObject({
	label: z.string().min(1).max(80),
	when: z.string().min(1).max(200),
	actions: z.array(nestedActionSchema).min(1).max(100),
});
const branches = z.array(branch).min(1).max(4);
const guardedStep = z
	.looseObject({
		action: nestedActionNames,
		expect_condition: conditionSchema.optional(),
		on_mismatch: z.enum(["stop", "decide"]).optional(),
		branches: branches.optional(),
	})
	.refine(({ expect_condition, on_mismatch, branches, ...action }) => {
		if (on_mismatch === "decide" && branches === undefined) return false;
		if (on_mismatch !== "decide" && branches !== undefined) return false;
		if (on_mismatch === "decide" && expect_condition === undefined && action.action !== "wait_for") return false;
		return singleComputerSchema.safeParse(action).success;
	});
const batchStep = guardedStep;
const batchSchema = z
	.object({
		action: z.literal("batch"),
		actions: z.array(batchStep).min(1).max(100).describe("Sequence of computer actions to execute in order."),
		...shared,
	})
	.strict();

export const computerSchema = z.union([singleComputerSchema, batchSchema, parallelSchema]);

export type SingleComputerParams = z.infer<typeof singleComputerSchema>;
export type ComputerParams = z.infer<typeof computerSchema>;
export type ComputerActionName = ComputerParams["action"];
export type ComputerExecutionMode = "dry_run" | "background" | "drive";
export type ComputerConfiguredMode = "auto" | ComputerExecutionMode;

export interface ComputerScreenshotDetails {
	widthPx: number;
	heightPx: number;
	scaleX?: number;
	scaleY?: number;
	originX?: number;
	originY?: number;
	displayEpoch?: number;
	captureId?: string;
	pngBytes?: number;
	path?: string;
}

export interface ComputerAxElement {
	id: number;
	ref?: string;
	token?: string;
	selector?: string;
	windowId?: number;
	surfaceOnly?: boolean;
	role: string;
	subrole?: string;
	title?: string;
	label?: string;
	placeholder?: string;
	identifier?: string;
	valuePreview?: string;
	enabled: boolean;
	actionable: boolean;
	inDialog: boolean;
	dialogText?: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface ComputerAxSnapshotDetails {
	snapshotId: number;
	appId?: string;
	elements?: ComputerAxElement[];
	windowTitles?: string[];
	appName: string;
	bundleId?: string;
	pid: number;
	truncated: boolean;
	elementCount: number;
}

export interface ComputerAxActionDetails {
	snapshotId: number;
	elementId: number;
	role: string;
	label: string;
	appName: string;
	pid: number;
}

export interface ComputerOpenTargetDetails {
	kind: string;
	resolved: string;
	background: boolean;
	dryRun: boolean;
}

export interface ComputerToolDetails {
	action: ComputerActionName;
	status: "success" | "disabled" | "error";
	code?: string;
	message?: string;
	mode?: ComputerConfiguredMode;
	dryRun?: boolean;
	x?: number;
	y?: number;
	toX?: number;
	toY?: number;
	scrollX?: number;
	scrollY?: number;
	button?: string;
	keys?: string[];
	ms?: number;
	app?: string;
	elementId?: number;
	snapshotId?: number;
	target?: string;
	safetyVerdict?: "allow" | "confirm" | "deny";
	safetyRule?: string;
	screenshot?: ComputerScreenshotDetails;
	axSnapshot?: ComputerAxSnapshotDetails;
	axAction?: ComputerAxActionDetails;
	openResult?: ComputerOpenTargetDetails;
	supervisor?: string;
	/** Canonical opaque AX ref (`r1_…`) the action targeted; never a selector or text. */
	ref?: string;
	/** Zero-based index of the `parallel` lane that produced this step. */
	lane?: number;
	/** Elapsed `wait_for` time in ms, including waits that timed out. */
	waitMs?: number;
	/** Number of apps in the exclusion policy the operation ran under. */
	excludedAppCount?: number;
	/** Decider (`chooseBranch`) invocations made by this batch. */
	deciderCalls?: number;
	steps?: ComputerToolDetails[];
	meta?: OutputMeta;
}

export interface NativeAxSnapshot {
	snapshotId: number;
	appId?: string;
	windowTitles?: string[];
	appName: string;
	bundleId?: string;
	pid: number;
	truncated: boolean;
	elements: ComputerAxElement[];
}

interface NativeAxActionResult {
	snapshotId: number;
	elementId: number;
	role: string;
	label: string;
	appName: string;
	pid: number;
}

interface NativeOpenTargetResult {
	kind: string;
	resolved: string;
	background: boolean;
	dryRun: boolean;
}

export interface ComputerSupervisorStatus {
	suspended: boolean;
	hotkeyLive: boolean;
	heartbeatFresh: boolean;
	userTakeover: boolean;
	stopReason: string;
}

interface ComputerGuard {
	owner: string;
	/** Omitted only for automatic acquisition inside the native commit. */
	leases?: string[];
	tokens: string[];
	excluded: string[];
	captureId?: number;
}
export type NativeController = {
	activeDisplay?: () => ComputerScreenshotDetails;
	primaryDisplay?: () => ComputerScreenshotDetails;
	previousSnapshot?: (id: number, excluded: string[]) => NativeAxSnapshot;
	streamStatus?: (
		owner: string,
		id: string,
		excluded: string[],
	) =>
		| { changeSeq: number; msSinceChange: number }
		| { streamId: string; frameSeq: number; changedAtMs: number; active: boolean; stoppedReason?: string | null };
	liveStart?: (opts: {
		owner: string;
		target?: string;
		x?: number;
		y?: number;
		width?: number;
		height?: number;
		fps?: number;
		maxDurationSecs?: number;
		excluded?: string[];
	}) => string;
	liveFrame?: (
		owner: string,
		streamId: string,
		sinceSeq?: number,
		excluded?: string[],
	) => {
		streamId: string;
		frameSeq: number;
		unchanged: boolean;
		active: boolean;
		stoppedReason?: string | null;
		png?: Uint8Array;
		widthPx?: number;
		heightPx?: number;
		scaleX?: number;
		scaleY?: number;
		originX?: number;
		originY?: number;
		displayEpoch?: number;
		captureId?: number;
	};
	liveStop?: (owner: string, streamId: string) => boolean;
	isolateStart?: (
		owner: string,
		journalDir?: string,
		width?: number,
		height?: number,
	) => {
		active: boolean;
		displayId?: number | null;
		isolatedWindows: number;
		journalId?: string | null;
		cleanupFailed: boolean;
	};
	isolateMove?: (
		owner: string,
		app: string | undefined,
		windowId: number | undefined,
		excluded: string[],
	) => {
		active: boolean;
		displayId?: number | null;
		isolatedWindows: number;
		journalId?: string | null;
		cleanupFailed: boolean;
	};
	isolateStop?: (owner?: string) => { restored: number; missing: number; failed: number };
	isolateStatus?: () => {
		active: boolean;
		displayId?: number | null;
		isolatedWindows: number;
		journalId?: string | null;
		cleanupFailed: boolean;
	};
	recoverIsolatedWindows?: (journalDir?: string) => { restored: number; missing: number; failed: number };
	listDisplays?: () => DisplayDescriptor[];
	displayScopeStatus?: () => {
		status: string;
		uuid?: string | null;
		displayId?: number | null;
		index?: number | null;
		generation: number;
	};
	setDisplayScope?: (
		uuid?: string | null,
		owner?: string,
	) => { status: string; uuid?: string | null; displayId?: number | null; index?: number | null; generation: number };
	configureIndicator?: (enabled: boolean, command?: string[]) => void;
	indicatorStatus?: () => { state: string; activeCount: number; browserPidCount: number; helperPid?: number | null };
	resolveTarget?: (
		snapshotId?: number,
		elementId?: number,
		ref?: string,
		x?: number,
		y?: number,
		excluded?: string[],
		captureId?: number,
	) => Promise<NativeAxSnapshot>;
	focusedElement?: (excluded?: string[]) => Promise<NativeAxSnapshot | null> | NativeAxSnapshot | null;
	commitAx?: (
		action: "ax_press" | "ax_focus" | "ax_type",
		snapshotId: number,
		elementId: number,
		text: string | undefined,
		replace: boolean,
		guard: ComputerGuard,
	) => Promise<NativeAxActionResult>;
	reserve?: (
		owner: string,
		targets: { pid: number; windowId?: number }[],
		drive: boolean,
		excluded: string[],
	) => { leases: string[]; acquired: string[] };
	claim?: (
		owner: string,
		app: string | undefined,
		windowId: number | undefined,
		drive: boolean,
		explicit: boolean,
		excluded: string[],
	) => string;
	release?: (owner: string, id: string) => boolean;
	shutdown?: (owner: string, dispose: boolean) => void;
	checkInputPermissions?: () => void;
	screenshot?: () => Promise<NativeScreenshot> | NativeScreenshot;
	capture?: (options: {
		target?: string;
		app?: string;
		titleContains?: string;
		x?: number;
		y?: number;
		width?: number;
		height?: number;
		excluded: string[];
	}) => Promise<NativeScreenshot> | NativeScreenshot;
	click?: (expectedEpoch: number | undefined, x: number, y: number, button?: string, guard?: ComputerGuard) => void;
	doubleClick?: (
		expectedEpoch: number | undefined,
		x: number,
		y: number,
		button?: string,
		guard?: ComputerGuard,
	) => void;
	move?: (expectedEpoch: number | undefined, x: number, y: number, guard?: ComputerGuard) => void;
	drag?: (
		expectedEpoch: number | undefined,
		x: number,
		y: number,
		toX: number,
		toY: number,
		button?: string,
		guard?: ComputerGuard,
	) => void;
	scroll?: (
		expectedEpoch: number | undefined,
		x: number,
		y: number,
		scrollX: number,
		scrollY: number,
		guard?: ComputerGuard,
	) => void;
	type?: (expectedEpoch: number | undefined, text: string, guard?: ComputerGuard) => void;
	keypress?: (expectedEpoch: number | undefined, keys: string[], guard?: ComputerGuard) => void;
	wait?: (expectedEpoch: number | undefined, ms: number, cancelId?: string) => void | Promise<void>;
	cancelWait?: (cancelId: string) => void;
	inspectElements?: (
		app?: string,
		limit?: number,
		excluded?: string[],
	) => Promise<NativeAxSnapshot> | NativeAxSnapshot;
	axPress?: (snapshotId: number, elementId: number) => Promise<NativeAxActionResult> | NativeAxActionResult;
	axFocus?: (snapshotId: number, elementId: number) => Promise<NativeAxActionResult> | NativeAxActionResult;
	axType?: (
		snapshotId: number,
		elementId: number,
		text: string,
		replace?: boolean,
	) => Promise<NativeAxActionResult> | NativeAxActionResult;
	openTarget?: (
		target: string,
		background?: boolean,
		dryRun?: boolean,
	) => Promise<NativeOpenTargetResult> | NativeOpenTargetResult;
	supervisorStatus?: () => ComputerSupervisorStatus;
	clearUserTakeover?: () => void;
	resetSupervisor?: () => ComputerSupervisorStatus;
	setPointerTolerance?: (tolerance: string) => void;
};

type NativeScreenshot = {
	png?: Uint8Array | Buffer | ArrayBuffer | string;
	widthPx?: number;
	heightPx?: number;
	scaleX?: number;
	scaleY?: number;
	originX?: number;
	originY?: number;
	displayEpoch?: number;
	captureId?: string;
};

export type ComputerControllerFactory = () => NativeController;

export const COMPUTER_DISABLED_CODE = "COMPUTER_DISABLED";

const NATIVE_ERROR_CODES = new Set([
	"COMPUTER_SUSPENDED",
	"COMPUTER_SUPERVISOR_NOT_LIVE",
	"COMPUTER_PERMISSION_REQUIRED",
	"COMPUTER_DISPLAY_STALE",
	"COMPUTER_COORD_INVALID",
	"COMPUTER_UNKNOWN_KEY",
	"COMPUTER_CANCELLED",
	"COMPUTER_USER_TAKEOVER",
	"COMPUTER_SAFETY_DENIED",
	"COMPUTER_CONFIRMATION_REQUIRED",
	"COMPUTER_CONFIRMATION_DENIED",
	"COMPUTER_SECURE_FIELD_BLOCKED",
	"COMPUTER_ELEMENT_STALE",
	"COMPUTER_ELEMENT_DISABLED",
	"COMPUTER_APP_NOT_FOUND",
	"COMPUTER_OPEN_NOT_FOUND",
	"COMPUTER_AX_FAILED",
	"COMPUTER_MODE_RESTRICTED",
	"COMPUTER_OUT_OF_SCOPE",
	"COMPUTER_DISPLAY_SCOPE_LOST",
	"COMPUTER_DISPLAY_NOT_FOUND",
	"COMPUTER_DISPLAY_AMBIGUOUS",
	"COMPUTER_CAPTURE_UNSUPPORTED_OS",
	"COMPUTER_CAPTURE_TARGET_NOT_FOUND",
	"COMPUTER_WINDOW_AMBIGUOUS",
	"COMPUTER_STREAM_LIMIT",
	"COMPUTER_STREAM_UNAVAILABLE",
	"COMPUTER_VIRTUAL_DISPLAY_UNAVAILABLE",
	"COMPUTER_VIRTUAL_DISPLAY_FAILED",
	"COMPUTER_FEATURE_DISABLED",
	"COMPUTER_VERIFY_FAILED",
	"COMPUTER_STUCK_RUN",
]);

export function getComputerControllerIfAvailable(): NativeController | undefined {
	try {
		return controllerFactory();
	} catch {
		return undefined;
	}
}

function createNativeComputerController(): NativeController {
	const natives = require("@sayknow-cli/natives") as { ComputerController?: new () => NativeController };
	if (!natives.ComputerController) {
		throw new ToolError("ComputerController is unavailable in @sayknow-cli/natives.", {
			code: "COMPUTER_UNAVAILABLE",
		});
	}
	const controller = new natives.ComputerController();
	if (
		typeof controller.checkInputPermissions !== "function" ||
		!controller.resolveTarget ||
		!controller.commitAx ||
		!controller.claim ||
		!controller.reserve ||
		!controller.release ||
		!controller.shutdown
	) {
		throw new ToolError("Computer permission preflight is unavailable. Rebuild or update the SKC native addon.", {
			code: "COMPUTER_UNAVAILABLE",
		});
	}
	return controller;
}

let controllerFactory: ComputerControllerFactory = createNativeComputerController;
let computerControllerActivated = false;
const screenshotFallbackDirs = new WeakMap<ToolSession, Promise<string>>();
const latestScreenshotContexts = new WeakMap<ToolSession, ScreenshotContext>();
const latestScreenshotKeys = new WeakMap<ToolSession, string>();
const snapshotIdsByApp = new WeakMap<ToolSession, Map<number, number>>();
const sessionGuards = new WeakMap<ToolSession, ComputerSessionGuard>();
const lastPolicies = new WeakMap<ToolSession, string>();

function sessionGuardFor(session: ToolSession): ComputerSessionGuard {
	let guard = sessionGuards.get(session);
	if (!guard) {
		guard = new ComputerSessionGuard();
		sessionGuards.set(session, guard);
	}
	return guard;
}

async function readFocusedElement(
	session: ToolSession,
	controller: NativeController,
	excluded: string[],
	deadline: ComputerDeadline | undefined,
	signal?: AbortSignal,
): Promise<NativeAxSnapshot | undefined> {
	if (!controller.focusedElement) return undefined;
	try {
		const snap = await runComputerOperation(() => controller.focusedElement!(excluded), deadline, signal);
		if (!snap) return undefined;
		assertCurrent(session, excluded, snap);
		return snap;
	} catch (error) {
		if (error instanceof ToolAbortError) throw error;
		const { code } = mapComputerError(error);
		if (
			code === "COMPUTER_APP_EXCLUDED" ||
			code === "COMPUTER_SECURE_FIELD_BLOCKED" ||
			code === "COMPUTER_OUT_OF_SCOPE" ||
			code === "COMPUTER_DISPLAY_SCOPE_LOST" ||
			code === "COMPUTER_SUSPENDED" ||
			code === "COMPUTER_CANCELLED"
		) {
			throw error;
		}
		return undefined;
	}
}
const activeControllers = new WeakMap<
	ToolSession["settings"],
	{
		controllers: Map<string, NativeController>;
		unregister: () => void;
	}
>();
function trackController(session: ToolSession, controller: NativeController): void {
	const { settings } = session;
	let group = activeControllers.get(settings);
	if (!group) {
		const unregister = postmortem.register("computer-native", async () => {
			shutdownComputerForSession(settings, true);
			await stopComputerRecordingForOwner(settings);
		});
		group = { controllers: new Map(), unregister };
		activeControllers.set(settings, group);
	}
	group.controllers.set(ownerFor(session), controller);
}
export function shutdownComputerForSession(settings: ToolSession["settings"], dispose: boolean): void {
	const group = activeControllers.get(settings);
	if (!group) return;
	if (dispose) {
		activeControllers.delete(settings);
		group.unregister();
	}
	for (const [owner, controller] of group.controllers) {
		try {
			controller.shutdown?.(owner, dispose);
		} catch {
			logger.warn("Computer native cleanup failed", { dispose });
		}
	}
}
const latestAxSnapshotIds = new WeakMap<ToolSession, number>();
let orphanedIsolationRecovered = false;
function refreshPolicy(session: ToolSession): void {
	const key = JSON.stringify(exclusions(session));
	const prev = lastPolicies.get(session);
	if (key !== prev) {
		latestAxSnapshotIds.delete(session);
		snapshotIdsByApp.delete(session);
		latestScreenshotContexts.delete(session);
		lastPolicies.set(session, key);
		if (prev !== undefined) {
			shutdownComputerForSession(session.settings, false);
		}
	}
}

const COMPUTER_INLINE_SCREENSHOT_MAX_WIDTH = 1568;
const COMPUTER_INLINE_SCREENSHOT_MAX_HEIGHT = 1568;
const COMPUTER_INLINE_SCREENSHOT_PROVIDER_MAX_BYTES = 5 * 1024 * 1024;
const COMPUTER_INLINE_SCREENSHOT_JPEG_QUALITY = 70;

export function setComputerControllerFactoryForTests(factory: ComputerControllerFactory | undefined): void {
	controllerFactory = factory ?? createNativeComputerController;
	computerControllerActivated = false;
}

/**
 * Clear transient Drive-mode user takeover when a genuine new user-authorized
 * turn begins. Never clears kill-switch suspension (`suspended`), and stays a
 * no-op when `computer` has not been used in this process so idle/disabled
 * sessions never touch the native addon.
 */
export function clearComputerUserTakeoverForNewUserTurn(): void {
	if (!computerControllerActivated) return;
	try {
		controllerFactory().clearUserTakeover?.();
	} catch {
		// Best-effort turn-boundary reset; never interrupt user prompt delivery.
	}
}

/**
 * Read-only native supervisor snapshot for local user commands (`/computer status`).
 */
export function getComputerSupervisorStatusForUser(): ComputerSupervisorStatus | undefined {
	if (!isComputerSupportedPlatform()) return undefined;
	const controller = controllerFactory();
	return controller.supervisorStatus?.();
}

/**
 * User-only reset of process-global computer kill-switch suspension and
 * transient takeover state (`/computer resume`). Never exposed to model tools.
 */
export function resetComputerSupervisorForUser(): ComputerSupervisorStatus {
	if (!isComputerSupportedPlatform()) {
		throw new Error("Computer control is only supported on Apple Silicon macOS.");
	}
	const controller = controllerFactory();
	if (typeof controller.resetSupervisor !== "function") {
		throw new Error("ComputerController.resetSupervisor is unavailable. Rebuild or update the SKC native addon.");
	}
	return controller.resetSupervisor();
}

export {
	isComputerCallable,
	isComputerEnabled,
	isComputerLoadablePlatform,
	isComputerSupportedPlatform,
	setComputerArchForTests,
	setComputerPlatformForTests,
};

export class ComputerTool implements AgentTool<typeof computerSchema, ComputerToolDetails> {
	readonly name = "computer";
	readonly label = "Computer";
	readonly loadMode = "discoverable";
	readonly summary =
		"Control the macOS desktop (Apple Silicon) via background Accessibility elements (inspect_elements, ax_press, ax_type, ax_focus), safe open, dry-run preview, or Drive screenshot/pointer/keyboard actions with safety gate and kill-switch";
	readonly parameters = computerSchema;
	readonly strict = true;
	#description?: string;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): ComputerTool | null {
		return isComputerCallable(session) ? new ComputerTool(session) : null;
	}

	get description(): string {
		this.#description ??= prompt.render(computerDescription, {});
		return this.#description;
	}

	async execute(
		_toolCallId: string,
		params: ComputerParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<ComputerToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<ComputerToolDetails>> {
		const effectiveMode = resolveEffectiveMode(this.session, params.mode);
		const details = detailsFromParams(params, effectiveMode);
		const hotkey = this.session.settings.get("computer.killSwitchHotkey") as string | undefined;
		if (!isComputerCallable(this.session)) {
			details.status = "disabled";
			details.code = COMPUTER_DISABLED_CODE;
			details.message =
				"The computer tool is disabled or unsupported. It requires Apple Silicon macOS; set computer.alwaysOn=false to disable, or computer.enabled=true to manually enable on a supported host.";
			await writeComputerAuditLog(this.session, details);
			return { ...toolResult(details).text(`${COMPUTER_DISABLED_CODE}: ${details.message}`).done(), isError: true };
		}

		try {
			throwIfAborted(signal);
			const timeoutSeconds = clampTimeout("computer", params.timeout);
			const timeoutMs = timeoutSeconds > 0 ? timeoutSeconds * 1000 : undefined;
			const controller = controllerFactory();
			syncComputerIndicatorConfig(this.session, controller);
			refreshPolicy(this.session);
			const initialPolicy = exclusions(this.session);
			details.excludedAppCount = initialPolicy.length;
			if (
				initialPolicy.length &&
				!controller.capture &&
				controller.screenshot &&
				(params.action === "screenshot" ||
					(effectiveMode !== "dry_run" && shouldCapturePostActionScreenshot(params, this.session)))
			) {
				fail("COMPUTER_APP_EXCLUDED", "Unfiltered capture is unavailable under the current policy.");
			}
			trackController(this.session, controller);
			const deadline = createComputerDeadline(timeoutMs);

			if (effectiveMode !== "dry_run") {
				computerControllerActivated = true;
				const tolerance = getConfiguredPointerTolerance(this.session);
				if (tolerance) {
					controller.setPointerTolerance?.(tolerance);
				}
			}

			if (params.action === "parallel") {
				const excluded = exclusions(this.session);
				const lanes = await Promise.all(
					params.lanes.map(async (lane): Promise<BatchDispatchResult> => {
						try {
							const identity = await runComputerOperation(
								() => inspect(this.session, controller, lane.app, 1, excluded),
								deadline,
								signal,
							);
							return await serialized(identity.pid, async () => {
								throwIfAborted(signal);
								assertComputerDeadline(deadline);
								assertCurrent(this.session, excluded, identity);
								const scoped = lane.actions.map(step => {
									if (step.action === "inspect_elements" || step.action === "wait_for")
										return { ...step, app: String(identity.pid) };
									if (!step.ref) fail("COMPUTER_ELEMENT_STALE", "Parallel actions require a ref.");
									return step;
								});
								const owner = ownerFor(this.session);
								const lease =
									effectiveMode === "dry_run"
										? undefined
										: controller.claim?.(owner, String(identity.pid), undefined, false, false, excluded);
								if (effectiveMode !== "dry_run" && !lease)
									fail("COMPUTER_LEASE_UNAVAILABLE", "Lane requires an app lease.");
								try {
									return await dispatchBatchComputerActions(
										this.session,
										controller,
										scoped,
										effectiveMode,
										timeoutMs,
										hotkey,
										undefined,
										false,
										false,
										ctx,
										signal,
										deadline,
										identity.pid,
										lease,
									);
								} finally {
									if (lease) controller.release?.(owner, lease);
								}
							});
						} catch (error) {
							if (error instanceof ToolAbortError) throw error;
							const mapped = mapComputerError(error, hotkey);
							return { steps: [], failedStep: { code: mapped.code, message: mapped.code }, deciderCalls: 0 };
						}
					}),
				);
				assertCurrent(this.session, excluded);
				details.steps = lanes.flatMap((l, lane) => l.steps.map(step => ({ ...step, lane })));
				details.deciderCalls = lanes.reduce((sum, l) => sum + l.deciderCalls, 0);
				const failure = lanes.find(l => l.failedStep)?.failedStep;
				details.status = failure ? "error" : "success";
				details.code = failure?.code;
				details.message = lanes
					.map((l, i) => `Lane ${i + 1}: ${l.failedStep?.code ?? l.textAppend ?? "completed"}`)
					.join("\n");
				await writeComputerAuditLog(this.session, details);
				return { ...toolResult(details).text(details.message).done(), isError: Boolean(failure) };
			}
			if (params.action === "batch") {
				if (
					effectiveMode !== "dry_run" &&
					controller.checkInputPermissions &&
					params.actions.some(action => isDriveInputAction(action.action))
				) {
					// If every Drive action is disallowed by background mode, let mode enforcement report COMPUTER_MODE_RESTRICTED instead of permissions.
					if (effectiveMode !== "background") {
						await runComputerOperation(() => controller.checkInputPermissions?.(), deadline, signal);
					}
				}
				const batchResult = await dispatchBatchComputerActions(
					this.session,
					controller,
					params.actions,
					effectiveMode,
					timeoutMs,
					hotkey,
					latestScreenshotContexts.get(this.session),
					shouldCapturePostActionScreenshot(params, this.session),
					Boolean(this.session.settings.get("computer.autoScreenshot")),
					ctx,
					signal,
					deadline,
				);
				details.steps = batchResult.steps;
				details.deciderCalls = batchResult.deciderCalls;
				assertCurrent(this.session, initialPolicy);
				if (batchResult.screenshot) {
					details.screenshot = batchResult.screenshot;
					rememberLatestScreenshot(this.session, batchResult.screenshot);
				}
				details.status = batchResult.failedStep ? "error" : "success";
				if (batchResult.failedStep) {
					details.code = batchResult.failedStep.code;
					details.message = batchResult.failedStep.message;
					if (batchResult.screenshotSource !== undefined) {
						await persistScreenshotFallback(batchResult.screenshotSource, details.screenshot, this.session);
					}
					await writeComputerAuditLog(this.session, details);
					return {
						...toolResult(details).text(details.message).done(),
						isError: true,
					};
				}
				details.message = describeComputerSuccess(details, batchResult.textAppend);
				if (batchResult.screenshotSource !== undefined) {
					await persistScreenshotFallback(batchResult.screenshotSource, details.screenshot, this.session);
					details.message = describeComputerSuccess(details, batchResult.textAppend);
				}
				const image = await inlineImageContentFromNativeResult(batchResult.screenshotSource, details, this.session);
				await writeComputerAuditLog(this.session, details);
				assertCurrent(this.session, initialPolicy);
				return image
					? toolResult(details)
							.content([{ type: "text", text: details.message }, image])
							.done()
					: toolResult(details).text(details.message).done();
			}
			const dispatched = await executeSingleComputerAction(
				this.session,
				controller,
				params,
				effectiveMode,
				deadline,
				latestScreenshotContexts.get(this.session),
				ctx,
				signal,
			);
			applySingleResultToDetails(details, dispatched);
			let screenshotSource: unknown = dispatched.screenshotSource;
			if (shouldCapturePostActionScreenshot(params, this.session) && effectiveMode !== "dry_run") {
				screenshotSource = await captureScreenshot(this.session, controller, deadline, signal);
			}
			assertCurrent(this.session, initialPolicy);
			const screenshot = normalizeScreenshot(screenshotSource);
			if (screenshot) {
				details.screenshot = screenshot;
				rememberLatestScreenshot(this.session, screenshot);
				const beforeShotKey = latestScreenshotKeys.get(this.session);
				const afterShotKey = fingerprintScreenshot(screenshot, screenshotSource);
				latestScreenshotKeys.set(this.session, afterShotKey);
				if (effectiveMode !== "dry_run") {
					const shotStuck = sessionGuardFor(this.session).recordPostActionScreenshot(
						params,
						beforeShotKey,
						afterShotKey,
					);
					if (shotStuck.stuck) {
						fail("COMPUTER_STUCK_RUN", shotStuck.reason ?? "Repeated actions produced unchanged screenshots.");
					}
				}
			}
			details.status = "success";
			details.message = describeComputerSuccess(details, dispatched.textOutput);
			if (screenshot && params.action !== "live_frame") {
				await persistScreenshotFallback(screenshotSource, details.screenshot, this.session);
				details.message = describeComputerSuccess(details, dispatched.textOutput);
			}
			const image = await inlineImageContentFromNativeResult(screenshotSource, details, this.session);
			await writeComputerAuditLog(this.session, details);
			assertCurrent(this.session, initialPolicy);
			return image
				? toolResult(details)
						.content([{ type: "text", text: details.message }, image])
						.done()
				: toolResult(details).text(details.message).done();
		} catch (error) {
			if (error instanceof ToolAbortError) throw error;
			const mapped = mapComputerError(error, hotkey);
			if (error instanceof ConditionWaitError) details.waitMs = error.elapsedMs;
			if (mapped.code === "COMPUTER_APP_EXCLUDED") {
				delete details.app;
				delete details.target;
				delete details.ref;
				delete details.axSnapshot;
				delete details.steps;
				delete details.screenshot;
				delete details.axAction;
				mapped.message =
					error instanceof ToolError && error.message.includes("Exclusion policy changed")
						? "COMPUTER_APP_EXCLUDED: Exclusion policy changed; inspect again."
						: "COMPUTER_APP_EXCLUDED: Protected application.";
			}
			details.status = mapped.code === COMPUTER_DISABLED_CODE ? "disabled" : "error";
			details.code = mapped.code;
			details.message = mapped.message;
			await writeComputerAuditLog(this.session, details);
			return { ...toolResult(details).text(mapped.message).done(), isError: true };
		}
	}
}

interface CoordinateBounds {
	widthPx: number;
	heightPx: number;
	originX?: number;
	originY?: number;
}

interface ScreenshotContext extends CoordinateBounds {
	displayEpoch?: number;
}

function validatePointerCoordinates(action: string, x: number, y: number, bounds: CoordinateBounds | undefined): void {
	if (!bounds) return;
	const minX = 0;
	const minY = 0;
	const maxX = minX + bounds.widthPx;
	const maxY = minY + bounds.heightPx;
	if (x < minX || x >= maxX || y < minY || y >= maxY) {
		throw new Error(
			`COMPUTER_COORD_INVALID: ${action} coordinates (${x},${y}) are outside the latest screenshot bounds [${minX},${minY})..[${maxX},${maxY}). Capture a fresh screenshot and use coordinates within its frame.`,
		);
	}
}

function expectedEpochFromContext(context: ScreenshotContext | undefined): number | undefined {
	return typeof context?.displayEpoch === "number" &&
		Number.isFinite(context.displayEpoch) &&
		context.displayEpoch >= 0
		? context.displayEpoch
		: undefined;
}

function rememberLatestScreenshot(session: ToolSession, screenshot: ComputerScreenshotDetails): void {
	latestScreenshotContexts.set(session, {
		widthPx: screenshot.widthPx,
		heightPx: screenshot.heightPx,
		originX: screenshot.originX,
		originY: screenshot.originY,
		displayEpoch: screenshot.displayEpoch,
	});
}

async function captureScreenshot(
	session: ToolSession,
	controller: NativeController,
	deadline: ComputerDeadline | undefined,
	signal?: AbortSignal,
	params?: Extract<SingleComputerParams, { action: "screenshot" }>,
): Promise<unknown> {
	const basePolicy = exclusions(session);
	const extra = params?.exclude_apps ?? [];
	const policy = extra.length
		? [...new Set([...basePolicy, ...extra.map(s => s.trim().toLowerCase())])].sort()
		: basePolicy;
	const result = await runComputerOperation(
		() => {
			if (controller.capture) {
				return controller.capture({
					target: params?.target,
					app: params?.app,
					titleContains: params?.title_contains,
					x: params?.x,
					y: params?.y,
					width: params?.width,
					height: params?.height,
					excluded: [...policy],
				});
			}
			if (!controller.screenshot) missingNativeMethod("screenshot", "capture");
			if (policy.length)
				fail("COMPUTER_APP_EXCLUDED", "Unfiltered capture is unavailable under the current policy.");
			return controller.screenshot();
		},
		deadline,
		signal,
	);
	assertCurrent(session, basePolicy);
	return result;
}

function missingNativeMethod(action: string, method: string): never {
	throw new ToolError(`COMPUTER_UNAVAILABLE: Native ComputerController.${method} is unavailable for ${action}.`, {
		code: "COMPUTER_UNAVAILABLE",
	});
}

function shouldCapturePostActionScreenshot(
	params: Pick<ComputerParams, "action" | "include_screenshot">,
	session: Pick<ToolSession, "settings">,
): boolean {
	return (
		params.action !== "screenshot" &&
		(params.include_screenshot === true || Boolean(session.settings.get("computer.autoScreenshot")))
	);
}

interface ComputerDeadline {
	expiresAtMs: number;
}

class ComputerTimeoutError extends Error {
	constructor() {
		super("Computer action timed out.");
		this.name = "TimeoutError";
	}
}

function createComputerDeadline(
	timeoutMs: number | undefined,
	parent?: ComputerDeadline,
): ComputerDeadline | undefined {
	const localExpiresAt = timeoutMs && timeoutMs > 0 ? performance.now() + timeoutMs : undefined;
	const parentExpiresAt = parent?.expiresAtMs;
	const expiresAtMs =
		localExpiresAt === undefined
			? parentExpiresAt
			: parentExpiresAt === undefined
				? localExpiresAt
				: Math.min(localExpiresAt, parentExpiresAt);
	return expiresAtMs === undefined ? undefined : { expiresAtMs };
}

function remainingComputerTimeoutMs(deadline: ComputerDeadline | undefined): number | undefined {
	if (!deadline) return undefined;
	const remaining = Math.ceil(deadline.expiresAtMs - performance.now());
	if (remaining <= 0) throw new ComputerTimeoutError();
	return remaining;
}

function assertComputerDeadline(deadline: ComputerDeadline | undefined): void {
	remainingComputerTimeoutMs(deadline);
}

async function runComputerOperation<T>(
	operation: () => Promise<T> | T,
	deadline: ComputerDeadline | undefined,
	signal?: AbortSignal,
): Promise<T> {
	throwIfAborted(signal);
	const timeoutMs = remainingComputerTimeoutMs(deadline);
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let removeAbortListener: (() => void) | undefined;
	const operationPromise = Promise.resolve().then(operation);
	operationPromise.catch(() => undefined);
	const guards: Array<Promise<never>> = [];
	if (timeoutMs !== undefined) {
		guards.push(
			new Promise((_, reject) => {
				timeout = setTimeout(() => reject(new ComputerTimeoutError()), timeoutMs);
			}),
		);
	}
	if (signal) {
		guards.push(
			new Promise((_, reject) => {
				const onAbort = () => reject(new ToolAbortError());
				signal.addEventListener("abort", onAbort, { once: true });
				removeAbortListener = () => signal.removeEventListener("abort", onAbort);
			}),
		);
	}
	try {
		const result = await (guards.length > 0 ? Promise.race([operationPromise, ...guards]) : operationPromise);
		throwIfAborted(signal);
		assertComputerDeadline(deadline);
		return result;
	} finally {
		if (timeout) clearTimeout(timeout);
		removeAbortListener?.();
	}
}

function isDriveInputAction(action: SingleComputerParams["action"]): boolean {
	return (
		action === "click" ||
		action === "double_click" ||
		action === "move" ||
		action === "drag" ||
		action === "scroll" ||
		action === "type" ||
		action === "keypress" ||
		action === "wait"
	);
}

function isDriveOnlyAction(action: SingleComputerParams["action"]): boolean {
	return (
		action === "click" ||
		action === "double_click" ||
		action === "move" ||
		action === "drag" ||
		action === "scroll" ||
		action === "type" ||
		action === "keypress"
	);
}

function modeRestrictionRank(mode: ComputerConfiguredMode): number {
	switch (mode) {
		case "dry_run":
			return 0;
		case "background":
			return 1;
		case "auto":
			return 2;
		case "drive":
			return 3;
	}
}

export function resolveEffectiveMode(
	session: Pick<ToolSession, "settings">,
	callMode?: ComputerExecutionMode,
	parentMode?: ComputerConfiguredMode,
): ComputerConfiguredMode {
	const raw = session.settings.get("computer.mode");
	const configured: ComputerConfiguredMode =
		raw === "dry_run" || raw === "background" || raw === "drive" || raw === "auto" ? raw : "auto";
	let ceiling: ComputerConfiguredMode = configured;
	if (parentMode && modeRestrictionRank(parentMode) < modeRestrictionRank(ceiling)) {
		ceiling = parentMode;
	}
	if (!callMode) return ceiling;
	// Never allow a per-call mode to escalate past a stricter user setting or batch mode.
	if (ceiling === "dry_run") return "dry_run";
	if (ceiling === "background") return callMode === "dry_run" ? "dry_run" : "background";
	return callMode;
}

function isSafetyConfirmationsEnabled(session: Pick<ToolSession, "settings">): boolean {
	if (!session.settings.has("computer.safetyConfirmations")) return true;
	return Boolean(session.settings.get("computer.safetyConfirmations"));
}

function getConfiguredPointerTolerance(session: Pick<ToolSession, "settings">): string | undefined {
	const raw = session.settings.get("computer.pointerTolerance");
	if (raw === "standard" || raw === "sensitive" || raw === "assistive" || raw === "off") return raw;
	return undefined;
}

function rememberAxSnapshot(session: ToolSession, snapshot: NativeAxSnapshot): void {
	const ids = snapshotIdsByApp.get(session) ?? new Map<number, number>();
	ids.delete(snapshot.pid);
	ids.set(snapshot.pid, snapshot.snapshotId);
	if (ids.size > 8) ids.delete(ids.keys().next().value!);
	snapshotIdsByApp.set(session, ids);
	latestAxSnapshotIds.set(session, snapshot.snapshotId);
}

function resolveSnapshotIdForAxAction(session: ToolSession, requested?: number): number {
	if (requested !== undefined) return requested;
	const latest = latestAxSnapshotIds.get(session);
	if (latest === undefined) {
		throw new ToolError(
			"COMPUTER_ELEMENT_STALE: No Accessibility snapshot exists yet in this session. Call inspect_elements first.",
			{ code: "COMPUTER_ELEMENT_STALE" },
		);
	}
	return latest;
}

function formatAxSnapshotTable(snapshot: NativeAxSnapshot): string {
	const bundlePart = snapshot.bundleId ? `${snapshot.bundleId}, ` : "";
	const truncPart = snapshot.truncated ? " (truncated)" : "";
	const header = `AX snapshot #${snapshot.snapshotId} — ${snapshot.appName} (${bundlePart}pid ${snapshot.pid}), ${snapshot.elements.length} element${snapshot.elements.length === 1 ? "" : "s"}${truncPart}:`;
	if (snapshot.elements.length === 0) {
		return `${header}\n(no inspectable elements found; password fields are excluded)`;
	}
	const lines = snapshot.elements.map(el => {
		const names = [el.title, el.label, el.placeholder].filter((v): v is string => Boolean(v?.trim()));
		const primary = names[0] ? ` "${names[0]}"` : "";
		const valPart = el.valuePreview && el.valuePreview !== names[0] ? ` value="${el.valuePreview}"` : "";
		const statePart = el.enabled ? "" : " [disabled]";
		const dialogPart = el.inDialog ? ` [dialog${el.dialogText ? `: "${el.dialogText.slice(0, 80)}"` : ""}]` : "";
		const rect = `@(${Math.round(el.x)},${Math.round(el.y)} ${Math.round(el.width)}x${Math.round(el.height)})`;
		return `#${el.id} [${el.role}]${primary}${valPart}${statePart}${dialogPart} ${rect}${el.ref ? ` ref=${el.ref}` : ""}`;
	});
	return `${header}\n${lines.join("\n")}`;
}

interface SingleDispatchResult {
	screenshotSource?: unknown;
	axSnapshot?: ComputerAxSnapshotDetails;
	axAction?: ComputerAxActionDetails;
	openResult?: ComputerOpenTargetDetails;
	safetyVerdict?: SafetyVerdict;
	textOutput?: string;
	dryRun?: boolean;
	snapshotId?: number;
	waitMs?: number;
}

function applySingleResultToDetails(details: ComputerToolDetails, dispatched: SingleDispatchResult): void {
	if (dispatched.axSnapshot) {
		details.axSnapshot = dispatched.axSnapshot;
		details.snapshotId = dispatched.axSnapshot.snapshotId;
		details.app = dispatched.axSnapshot.appName;
	}
	if (dispatched.axAction) {
		details.axAction = dispatched.axAction;
		details.snapshotId = dispatched.axAction.snapshotId;
		details.elementId = dispatched.axAction.elementId;
		details.app = dispatched.axAction.appName;
	}
	if (dispatched.openResult) {
		details.openResult = dispatched.openResult;
	}
	if (dispatched.snapshotId !== undefined && details.snapshotId === undefined) {
		details.snapshotId = dispatched.snapshotId;
	}
	if (dispatched.waitMs !== undefined) details.waitMs = dispatched.waitMs;
	if (dispatched.safetyVerdict) {
		details.safetyVerdict = dispatched.safetyVerdict.action;
		if (dispatched.safetyVerdict.rule) details.safetyRule = dispatched.safetyVerdict.rule;
	}
	if (dispatched.dryRun) {
		details.dryRun = true;
	}
}

function describeActionForPrompt(params: SingleComputerParams, axElement?: SafetyAxElementContext): string {
	switch (params.action) {
		case "keypress":
			return `keypress [${params.keys.join("+")}]`;
		case "type":
			return `type (${params.text.length} chars)`;
		case "ax_press":
			return `ax_press #${params.element_id}${axElement?.title ? ` (${axElement.role} "${axElement.title}")` : ""}`;
		case "ax_type":
			return `ax_type #${params.element_id} (${params.text.length} chars)`;
		case "ax_focus":
			return `ax_focus #${params.element_id}`;
		case "open":
			return `open "${params.target}"`;
		case "click":
		case "double_click":
		case "move":
			return `${params.action} @ (${params.x}, ${params.y})`;
		case "drag":
			return `drag (${params.x}, ${params.y}) -> (${params.to_x}, ${params.to_y})`;
		case "scroll":
			return `scroll @ (${params.x}, ${params.y}) delta (${params.scroll_x}, ${params.scroll_y})`;
		case "wait":
			return `wait ${params.ms}ms`;
		case "screenshot":
			return "screenshot";
		case "inspect_elements":
			return `inspect_elements${params.app ? ` (${params.app})` : ""}`;
		default:
			return params.action;
	}
}

async function enforceSafetyGateForLive(
	params: SingleComputerParams,
	verdict: SafetyVerdict,
	axElement: SafetyAxElementContext | undefined,
	ctx: AgentToolContext | undefined,
	beforePrompt?: () => void,
): Promise<void> {
	if (verdict.action === "allow") return;
	if (verdict.action === "deny") {
		const code = verdict.rule === "secure_field" ? "COMPUTER_SECURE_FIELD_BLOCKED" : "COMPUTER_SAFETY_DENIED";
		throw new ToolError(`${code}: ${verdict.reason ?? "Action blocked by safety gate."}`, { code });
	}
	// verdict.action === "confirm"
	const summary = describeActionForPrompt(params, axElement);
	const reason = verdict.reason ?? "high-risk action";
	if (ctx?.hasUI && ctx.ui?.confirm) {
		beforePrompt?.();
		const accepted = await ctx.ui.confirm("Confirm computer action", `Allow ${summary}?\nReason: ${reason}`);
		if (!accepted) {
			throw new ToolError(`COMPUTER_CONFIRMATION_DENIED: User declined ${summary} (${reason}).`, {
				code: "COMPUTER_CONFIRMATION_DENIED",
			});
		}
		return;
	}
	throw new ToolError(
		`COMPUTER_CONFIRMATION_REQUIRED: ${summary} requires user confirmation (${reason}), and no interactive confirmation prompt is available.`,
		{ code: "COMPUTER_CONFIRMATION_REQUIRED" },
	);
}

async function executeSingleComputerAction(
	session: ToolSession,
	controller: NativeController,
	params: SingleComputerParams,
	effectiveMode: ComputerConfiguredMode,
	deadline: ComputerDeadline | undefined,
	context: ScreenshotContext | undefined,
	ctx: AgentToolContext | undefined,
	signal?: AbortSignal,
	lanePid?: number,
	laneLease?: string,
): Promise<SingleDispatchResult> {
	const started = performance.now();
	try {
		// Read-only actions always run (including in background and dry_run).
		if (params.action === "screenshot") {
			const screenshotSource = await captureScreenshot(session, controller, deadline, signal, params);
			return { screenshotSource };
		}
		if (params.action === "list_displays") {
			if (!controller.listDisplays) missingNativeMethod("list_displays", "listDisplays");
			const displays = controller.listDisplays();
			const scope = controller.displayScopeStatus?.() ?? { status: "none", generation: 0 };
			const lines = displays.map(
				d =>
					`#${d.index} ${d.position}${d.main ? " (main)" : ""}${d.builtin ? " [builtin]" : ""} ${d.widthPt}x${d.heightPt}pt @ (${d.originX},${d.originY}) scale ${d.scaleX}x uuid=${d.uuid}`,
			);
			lines.push(`Scope: ${scope.status}${scope.uuid ? ` (${scope.uuid})` : ""}`);
			return { textOutput: lines.join("\n") };
		}
		if (params.action === "set_display_scope") {
			if (!controller.listDisplays || !controller.setDisplayScope)
				missingNativeMethod("set_display_scope", "setDisplayScope");
			const isOff = typeof params.display === "string" && params.display.trim().toLowerCase() === "off";
			const targetDisplay = isOff ? undefined : resolveDisplaySelector(controller.listDisplays(), params.display);
			const verdict = evaluateComputerSafetyGate(
				{ action: "set_display_scope" },
				{ confirmations: isSafetyConfirmationsEnabled(session) },
			);
			if (effectiveMode === "dry_run") {
				return {
					dryRun: true,
					textOutput: isOff
						? "Would clear display scope."
						: `Would set display scope to #${targetDisplay!.index} (${targetDisplay!.position}, ${targetDisplay!.widthPt}x${targetDisplay!.heightPt}pt).`,
				};
			}
			await enforceSafetyGateForLive(params, verdict, undefined, ctx);
			const updated = controller.setDisplayScope(targetDisplay?.uuid ?? null, ownerFor(session));
			latestScreenshotContexts.delete(session);
			latestScreenshotKeys.delete(session);
			snapshotIdsByApp.delete(session);
			sessionGuards.delete(session);
			return {
				textOutput:
					updated.status === "none"
						? "Display scope cleared."
						: `Display scope set to #${targetDisplay!.index} (${targetDisplay!.position}, ${targetDisplay!.uuid}).`,
			};
		}
		if (params.action === "live_start" || params.action === "live_frame" || params.action === "live_stop") {
			if (!session.settings.get("computer.liveCapture.enabled")) {
				fail("COMPUTER_FEATURE_DISABLED", "Live capture is disabled (set computer.liveCapture.enabled=true).");
			}
			const owner = ownerFor(session);
			if (params.action === "live_start") {
				if (effectiveMode === "dry_run") return { dryRun: true, textOutput: "Would start live capture stream." };
				if (!controller.liveStart) missingNativeMethod("live_start", "liveStart");
				const basePolicy = exclusions(session);
				const extra = params.exclude_apps ?? [];
				const policy = extra.length
					? [...new Set([...basePolicy, ...extra.map(s => s.trim().toLowerCase())])].sort()
					: basePolicy;
				const streamId = controller.liveStart({
					owner,
					target: params.target,
					x: params.x,
					y: params.y,
					width: params.width,
					height: params.height,
					fps: params.fps,
					maxDurationSecs: params.max_duration,
					excluded: policy,
				});
				return { textOutput: `Live stream started: ${streamId}` };
			}
			if (params.action === "live_frame") {
				if (!controller.liveFrame) missingNativeMethod("live_frame", "liveFrame");
				const frame = controller.liveFrame(owner, params.stream_id, params.since_seq, exclusions(session));
				if (frame.unchanged || !frame.png) {
					return {
						textOutput: JSON.stringify({
							stream_id: frame.streamId,
							frame_seq: frame.frameSeq,
							unchanged: true,
							active: frame.active,
							stopped_reason: frame.stoppedReason ?? undefined,
						}),
					};
				}
				return {
					screenshotSource: {
						png: frame.png,
						widthPx: frame.widthPx,
						heightPx: frame.heightPx,
						scaleX: frame.scaleX,
						scaleY: frame.scaleY,
						originX: frame.originX,
						originY: frame.originY,
						displayEpoch: frame.displayEpoch,
						captureId: frame.captureId ? String(frame.captureId) : undefined,
					},
					textOutput: `Live frame #${frame.frameSeq} (${frame.streamId})`,
				};
			}
			if (!controller.liveStop) missingNativeMethod("live_stop", "liveStop");
			const stopped = controller.liveStop(owner, params.stream_id);
			return {
				textOutput: stopped
					? `Live stream stopped: ${params.stream_id}`
					: `Live stream not active: ${params.stream_id}`,
			};
		}
		if (
			params.action === "isolate_start" ||
			params.action === "isolate_move" ||
			params.action === "isolate_stop" ||
			params.action === "isolate_status"
		) {
			if (!session.settings.get("computer.virtualDisplay.enabled")) {
				fail(
					"COMPUTER_FEATURE_DISABLED",
					"Virtual display isolation is disabled (set computer.virtualDisplay.enabled=true).",
				);
			}
			if (!orphanedIsolationRecovered && controller.recoverIsolatedWindows) {
				orphanedIsolationRecovered = true;
				try {
					controller.recoverIsolatedWindows();
				} catch {
					logger.warn("Orphaned virtual display recovery failed");
				}
			}
			const owner = ownerFor(session);
			if (params.action === "isolate_status") {
				if (!controller.isolateStatus) missingNativeMethod("isolate_status", "isolateStatus");
				return { textOutput: JSON.stringify(controller.isolateStatus()) };
			}
			if (params.action === "isolate_move") {
				if (effectiveMode === "dry_run")
					return { dryRun: true, textOutput: "Would move window to virtual display." };
				if (!controller.isolateMove) missingNativeMethod("isolate_move", "isolateMove");
				const st = controller.isolateMove(owner, params.app, params.window_id, exclusions(session));
				return {
					textOutput: `Window isolated on virtual display (displayId=${st.displayId}, isolatedWindows=${st.isolatedWindows}).`,
				};
			}
			if (params.action === "isolate_start") {
				const verdict = evaluateComputerSafetyGate(
					{ action: "isolate_start" },
					{ confirmations: isSafetyConfirmationsEnabled(session) },
				);
				if (effectiveMode === "dry_run")
					return { dryRun: true, textOutput: "Would start virtual display isolation." };
				await enforceSafetyGateForLive(params, verdict, undefined, ctx);
				if (!controller.isolateStart) missingNativeMethod("isolate_start", "isolateStart");
				const st = controller.isolateStart(owner, undefined, params.width, params.height);
				return { textOutput: `Virtual display started (displayId=${st.displayId}, journal=${st.journalId}).` };
			}
			if (effectiveMode === "dry_run") return { dryRun: true, textOutput: "Would stop virtual display isolation." };
			if (!controller.isolateStop) missingNativeMethod("isolate_stop", "isolateStop");
			const rep = controller.isolateStop(owner);
			return {
				textOutput: `Virtual display stopped (restored=${rep.restored}, missing=${rep.missing}, failed=${rep.failed}).`,
			};
		}
		const excluded = exclusions(session);
		const owner = ownerFor(session);
		if (params.action === "inspect_elements") {
			const snapshot = await runComputerOperation(
				() => inspect(session, controller, params.app, params.limit, excluded),
				deadline,
				signal,
			);
			const axSnapshot = { ...snapshot, elementCount: snapshot.elements.length };
			let textOutput = formatAxSnapshotTable(snapshot);
			if (params.diff_from) {
				const id =
					params.diff_from === "last" ? snapshotIdsByApp.get(session)?.get(snapshot.pid) : params.diff_from;
				if (id) {
					const before = controller.previousSnapshot?.(id, excluded);
					if (!before || before.pid !== snapshot.pid || before.snapshotId !== id)
						fail("COMPUTER_ELEMENT_STALE", "Snapshot not available for this application.");
					assertCurrent(session, excluded, before);
					textOutput = `AX snapshot #${snapshot.snapshotId}: ${JSON.stringify(diffSnapshots({ ...before, elementCount: before.elements.length }, axSnapshot))}`;
				}
			} else {
				const appNote = await getAppNote(snapshot.bundleId, snapshot.appId);
				if (appNote) {
					textOutput = `${textOutput}\nApp note (${appNote.key}): ${appNote.note}`;
				}
			}
			rememberAxSnapshot(session, snapshot);
			sessionGuardFor(session).observeState(fingerprintSnapshot(snapshot));
			return { axSnapshot, snapshotId: snapshot.snapshotId, textOutput };
		}
		if (params.action === "wait_for") {
			const waitStarted = Date.now();
			const observed = await waitForCondition(
				params.condition,
				() => observe(session, controller, params.app, params.condition, excluded),
				Math.max(1, (remainingComputerTimeoutMs(deadline) ?? 30000) - 250),
				signal,
				() => {
					if (controller.supervisorStatus?.().suspended) fail("COMPUTER_SUSPENDED", "Supervisor stopped.");
					assertCurrent(session, excluded);
				},
			);
			assertCurrent(session, excluded);
			const guardState = sessionGuardFor(session);
			guardState.resetProgress();
			if (observed.snapshot) {
				guardState.observeState(
					fingerprintSnapshot({
						...observed.snapshot,
						elements: [...(observed.snapshot.elements ?? [])],
					}),
				);
			}
			return {
				textOutput: `Condition ${params.condition.type} satisfied.`,
				snapshotId: observed.snapshot?.snapshotId,
				waitMs: Date.now() - waitStarted,
			};
		}
		if (params.action === "claim" || params.action === "release") {
			if (effectiveMode === "dry_run") return { dryRun: true, textOutput: `Would ${params.action}.` };
			if (!controller.claim || !controller.release) fail("COMPUTER_LEASE_UNAVAILABLE", "Native leases unavailable.");
			if (params.action === "claim")
				return {
					textOutput: `Lease: ${controller.claim(owner, params.app, params.window, false, true, excluded)}`,
				};
			if (!controller.release(owner, params.lease)) fail("COMPUTER_LEASE_UNAVAILABLE", "Unknown lease.");
			return { textOutput: "Lease released." };
		}

		// Enforce strict background mode before safety/dispatch.
		if (effectiveMode === "background" && isDriveOnlyAction(params.action)) {
			throw new ToolError(
				`COMPUTER_MODE_RESTRICTED: Action '${params.action}' requires moving the real mouse/keyboard and is blocked in background mode. Use inspect_elements + ax_press/ax_type/ax_focus, or switch to drive mode.`,
				{ code: "COMPUTER_MODE_RESTRICTED" },
			);
		}

		// Coordinate validation applies in both live and dry-run modes.
		validateActionCoordinatesIfNeeded(params, context);

		let axSnapshotId: number | undefined;
		if (params.action === "ax_press" || params.action === "ax_type" || params.action === "ax_focus") {
			if (!validAxTarget(params)) fail("COMPUTER_ELEMENT_STALE", "Provide one target.");
			if (!params.ref) axSnapshotId = resolveSnapshotIdForAxAction(session, params.snapshot_id);
		}
		const live = await runComputerOperation(
			() => resolveLive(session, controller, params, axSnapshotId, excluded),
			deadline,
			signal,
		);
		const target = live.targets[0];
		if (lanePid !== undefined && target && target.pid !== lanePid)
			fail("COMPUTER_TARGET_MISMATCH", "Target outside lane.");
		const axElement = target?.elements[0];
		const sessionGuard = sessionGuardFor(session);
		const beforeFocus =
			params.action === "type" || params.action === "keypress"
				? await readFocusedElement(session, controller, excluded, deadline, signal)
				: undefined;
		const focusedElement = beforeFocus?.elements[0];
		const duplicateOfRecentSend = sessionGuard.isDuplicateSend(params, axElement ?? focusedElement);
		const recordSuccess = () => {
			recordComputerStep(session.settings, {
				action: params.action,
				status: "success",
				durationMs: performance.now() - started,
				app: target?.appId ?? target?.bundleId,
				target:
					axElement?.selector && axElement.token
						? { selector: axElement.selector, token: axElement.token }
						: undefined,
				text: params.action === "ax_type" ? params.text : undefined,
				ms: params.action === "wait" ? params.ms : undefined,
			});
		};
		const verdictFor = (element?: ComputerAxElement) =>
			evaluateComputerSafetyGate(
				{
					action: params.action,
					text: "text" in params ? params.text : undefined,
					keys: "keys" in params ? params.keys : undefined,
					target: "target" in params ? params.target : undefined,
					axElement: element,
					focusedElement,
					duplicateOfRecentSend,
				},
				{
					confirmations: isSafetyConfirmationsEnabled(session),
					displayScopeActive: controller.displayScopeStatus?.().status === "active",
				},
			);
		const verdicts = [verdictFor(axElement), ...live.targets.slice(1).map(t => verdictFor(t.elements[0]))];
		const safetyVerdict =
			verdicts.find(v => v.action === "deny") ?? verdicts.find(v => v.action === "confirm") ?? verdicts[0];

		// Dry-run mode: validate and report without posting OS input or launching apps.
		if (effectiveMode === "dry_run") {
			if (params.action === "open" && controller.openTarget) {
				const resolved = await runComputerOperation(
					() => controller.openTarget!(params.target, true, true),
					deadline,
					signal,
				);
				const verdictNote = formatDryRunVerdict(safetyVerdict);
				return {
					openResult: resolved,
					safetyVerdict,
					dryRun: true,
					textOutput: `Dry-run (no input posted): would open ${resolved.kind} '${resolved.resolved}' [safety: ${verdictNote}].`,
				};
			}
			const summary = describeActionForPrompt(params, axElement);
			const verdictNote = formatDryRunVerdict(safetyVerdict);
			return {
				safetyVerdict,
				dryRun: true,
				snapshotId: axSnapshotId,
				textOutput: `Dry-run (no input posted): would run ${summary} [safety: ${verdictNote}].`,
			};
		}

		// Stuck-run early stop before posting redundant live input.
		const preStuck = sessionGuard.checkBeforeAction(params);
		if (preStuck.stuck) {
			fail("COMPUTER_STUCK_RUN", preStuck.reason ?? "Repeated identical action with no observed UI progress.");
		}

		// Live execution: enforce safety gate (hard deny / interactive confirm).
		const drive = isDriveOnlyAction(params.action);
		const guard: ComputerGuard | undefined =
			drive || target
				? {
						owner,
						...(laneLease ? { leases: [laneLease] } : {}),
						tokens: live.targets.map(t => t.elements[0].token!),
						excluded,
						captureId: "capture_id" in params ? params.capture_id : undefined,
					}
				: undefined;
		let acquired: string[] = [];
		const reserveForPrompt = () => {
			if (!guard || laneLease) return;
			if (!controller.reserve || !controller.release)
				fail("COMPUTER_LEASE_UNAVAILABLE", "Native reservations unavailable.");
			const targets = live.targets.map(t => ({ pid: t.pid, windowId: t.elements[0].windowId }));
			const reservation = controller.reserve(owner, targets, drive, excluded);
			acquired = reservation.acquired;
			guard.leases = reservation.leases;
			if (!guard.leases?.length) fail("COMPUTER_LEASE_UNAVAILABLE", "No reserved target.");
		};
		try {
			const gate = async () => {
				throwIfAborted(signal);
				assertComputerDeadline(deadline);
				assertCurrent(session, excluded, target);
				await enforceSafetyGateForLive(params, safetyVerdict, axElement, ctx, reserveForPrompt);
			};
			if (safetyVerdict.action === "confirm") await serialized(-1, gate);
			else await gate();
			if (guard && !controller.claim) fail("COMPUTER_LEASE_UNAVAILABLE", "Native lease unavailable.");
			assertCurrent(session, excluded, target);
			throwIfAborted(signal);
			assertComputerDeadline(deadline);
			if (
				!isComputerCallable(session) ||
				resolveEffectiveMode(session, params.mode, effectiveMode) !== effectiveMode
			)
				fail("COMPUTER_MODE_RESTRICTED", "Computer policy changed.");
			switch (params.action) {
				case "ax_press":
				case "ax_focus":
				case "ax_type": {
					if (!controller.commitAx || !guard || !target)
						fail("COMPUTER_ELEMENT_STALE", "Missing verified target.");
					const res = await runComputerOperation(
						() =>
							controller.commitAx!(
								params.action,
								target.snapshotId,
								axElement.id,
								params.action === "ax_type" ? params.text : undefined,
								params.action === "ax_type" ? (params.replace ?? true) : true,
								guard,
							),
						deadline,
						signal,
					);
					acquired = [];
					assertCurrent(session, excluded, target);
					sessionGuard.recordTypedOrSent(params, axElement);
					sessionGuard.recordActionOutcome(params, undefined, undefined);
					recordSuccess();
					return {
						axAction: res,
						safetyVerdict,
						snapshotId: res.snapshotId,
						textOutput: `Computer ${params.action} completed in background on ${res.appName} #${res.elementId} (${res.label}; cursor untouched).`,
					};
				}
				case "open": {
					const background = effectiveMode !== "drive";
					const res = await runComputerOperation(
						() => {
							if (!controller.openTarget) missingNativeMethod("open", "openTarget");
							return controller.openTarget(params.target, background, false);
						},
						deadline,
						signal,
					);
					sessionGuard.resetProgress();
					recordSuccess();
					return {
						openResult: res,
						safetyVerdict,
						textOutput: `Computer open completed (${res.kind}: ${res.resolved}; ${res.background ? "background" : "foreground"}).`,
					};
				}
				case "wait": {
					if (!controller.wait) missingNativeMethod("wait", "wait");
					const id = `${owner}:${crypto.randomUUID()}`;
					try {
						await runComputerOperation(
							() => controller.wait!(undefined, capWaitMs(params.ms, remainingComputerTimeoutMs(deadline)), id),
							deadline,
							signal,
						);
						recordSuccess();
						return { safetyVerdict };
					} catch (error) {
						controller.cancelWait?.(id);
						throw error;
					}
				}
				default: {
					const screenshotSource = await dispatchComputerAction(
						controller,
						live.params,
						deadline,
						live.display ?? context,
						signal,
						guard,
					);
					acquired = [];
					assertCurrent(session, excluded, target);
					let afterFocus: NativeAxSnapshot | undefined;
					if (params.action === "type" && beforeFocus && controller.focusedElement) {
						afterFocus = await readFocusedElement(session, controller, excluded, deadline, signal);
						let verified = verifyDriveTypeResult(beforeFocus, afterFocus, params.text);
						if (!verified.ok) {
							await Bun.sleep(50);
							afterFocus = await readFocusedElement(session, controller, excluded, deadline, signal);
							verified = verifyDriveTypeResult(beforeFocus, afterFocus, params.text);
						}
						if (!verified.ok) {
							fail("COMPUTER_VERIFY_FAILED", verified.reason ?? "Post-type verification failed.");
						}
					}
					sessionGuard.recordTypedOrSent(params, axElement ?? focusedElement);
					const beforeFocusKey = fingerprintFocused(beforeFocus);
					const afterFocusKey = fingerprintFocused(afterFocus);
					const postStuck = sessionGuard.recordActionOutcome(params, beforeFocusKey, afterFocusKey);
					if (postStuck.stuck) {
						fail("COMPUTER_STUCK_RUN", postStuck.reason ?? "Consecutive actions produced no observed UI change.");
					}
					recordSuccess();
					return { screenshotSource, safetyVerdict };
				}
			}
		} catch (error) {
			for (const lease of acquired) controller.release?.(owner, lease);
			throw error;
		}
	} catch (error) {
		if (effectiveMode !== "dry_run") {
			const { code } = mapComputerError(error);
			recordComputerStep(session.settings, {
				action: params.action,
				status: "error",
				code,
				durationMs: performance.now() - started,
				excluded: code === "COMPUTER_APP_EXCLUDED",
			});
		}
		throw error;
	}
}

function formatDryRunVerdict(verdict: SafetyVerdict): string {
	if (verdict.action === "allow") return "allow";
	if (verdict.action === "confirm") return `would ask confirmation (${verdict.reason ?? verdict.rule ?? "risky"})`;
	return `would deny (${verdict.reason ?? verdict.rule ?? "blocked"})`;
}

function validateActionCoordinatesIfNeeded(params: SingleComputerParams, context?: ScreenshotContext): void {
	switch (params.action) {
		case "click":
		case "double_click":
		case "move":
		case "scroll":
			if (params.x !== undefined && params.y !== undefined)
				validatePointerCoordinates(params.action, params.x, params.y, context);
			break;
		case "drag":
			validatePointerCoordinates("drag start", params.x, params.y, context);
			validatePointerCoordinates("drag end", params.to_x, params.to_y, context);
			break;
		default:
			break;
	}
}

function dispatchComputerAction(
	controller: NativeController,
	params: SingleComputerParams,
	deadline: ComputerDeadline | undefined,
	context?: ScreenshotContext,
	signal?: AbortSignal,
	guard?: ComputerGuard,
): Promise<unknown> {
	const expectedEpoch = expectedEpochFromContext(context);
	return runComputerOperation(
		() => {
			switch (params.action) {
				case "click":
					if (params.x === undefined || params.y === undefined)
						fail("COMPUTER_COORD_INVALID", "Missing coordinates.");
					validatePointerCoordinates("click", params.x, params.y, context);
					if (!controller.click) missingNativeMethod("click", "click");
					return controller.click(expectedEpoch, params.x, params.y, params.button ?? "left", guard);
				case "double_click":
					validatePointerCoordinates("double_click", params.x, params.y, context);
					if (!controller.doubleClick) missingNativeMethod("double_click", "doubleClick");
					return controller.doubleClick(expectedEpoch, params.x, params.y, params.button ?? "left", guard);
				case "move":
					validatePointerCoordinates("move", params.x, params.y, context);
					if (!controller.move) missingNativeMethod("move", "move");
					return controller.move(expectedEpoch, params.x, params.y, guard);
				case "drag":
					validatePointerCoordinates("drag start", params.x, params.y, context);
					validatePointerCoordinates("drag end", params.to_x, params.to_y, context);
					if (!controller.drag) missingNativeMethod("drag", "drag");
					return controller.drag(
						expectedEpoch,
						params.x,
						params.y,
						params.to_x,
						params.to_y,
						params.button ?? "left",
						guard,
					);
				case "scroll":
					validatePointerCoordinates("scroll", params.x, params.y, context);
					if (!controller.scroll) missingNativeMethod("scroll", "scroll");
					return controller.scroll(expectedEpoch, params.x, params.y, params.scroll_x, params.scroll_y, guard);
				case "type":
					if (!controller.type) missingNativeMethod("type", "type");
					return controller.type(undefined, params.text, guard);
				case "keypress":
					if (!controller.keypress) missingNativeMethod("keypress", "keypress");
					return controller.keypress(undefined, params.keys, guard);
				default:
					missingNativeMethod(params.action, params.action);
			}
		},
		deadline,
		signal,
	);
}

interface BatchDispatchResult {
	steps: ComputerToolDetails[];
	screenshot?: ComputerScreenshotDetails;
	screenshotSource?: unknown;
	textAppend?: string;
	failedStep?: { code: string; message: string };
	deciderCalls: number;
}

async function dispatchBatchComputerActions(
	session: ToolSession,
	controller: NativeController,
	actions: readonly z.infer<typeof batchStep>[],
	batchMode: ComputerConfiguredMode,
	timeoutMs: number | undefined,
	hotkey?: string,
	initialContext?: ScreenshotContext,
	includeBatchScreenshot = false,
	autoScreenshot = false,
	ctx?: AgentToolContext,
	signal?: AbortSignal,
	deadline?: ComputerDeadline,
	lanePid?: number,
	laneLease?: string,
): Promise<BatchDispatchResult> {
	const steps: ComputerToolDetails[] = [];
	const stepNotes: string[] = [];
	let lastScreenshot: ComputerScreenshotDetails | undefined;
	let lastScreenshotSource: unknown;
	let context = initialContext;
	const excluded = exclusions(session);
	let decisions = 0;
	let deciderCalls = 0;
	const pending = [...actions];
	while (pending.length) {
		const step = pending.shift()!;
		const condition = "expect_condition" in step ? step.expect_condition : undefined;
		let single: SingleComputerParams;
		if (condition) {
			const {
				expect_condition: _condition,
				on_mismatch: _mismatch,
				branches: _branches,
				...action
			} = step as z.infer<typeof guardedStep>;
			single = singleComputerSchema.parse(action);
		} else single = step as SingleComputerParams;
		assertCurrent(session, excluded);
		const stepMode = resolveEffectiveMode(session, single.mode, batchMode);
		const stepDetails = detailsFromParams(single, stepMode);
		stepDetails.excludedAppCount = excluded.length;
		try {
			throwIfAborted(signal);
			assertComputerDeadline(deadline);
			const stepTimeoutMs = stepTimeoutFromParams(single, timeoutMs);
			const stepDeadline = createComputerDeadline(stepTimeoutMs, deadline);
			if (condition) {
				const observed = await runComputerOperation(
					() => observe(session, controller, "app" in single ? single.app : undefined, condition, excluded),
					stepDeadline,
					signal,
				);
				assertCurrent(session, excluded);
				if (!evaluateCondition(condition, observed, observed))
					fail("COMPUTER_NEEDS_PLANNER", "Batch precondition did not match.");
			}
			const dispatched = await executeSingleComputerAction(
				session,
				controller,
				single,
				stepMode,
				stepDeadline,
				context,
				ctx,
				signal,
				lanePid,
				laneLease,
			);
			applySingleResultToDetails(stepDetails, dispatched);
			let result: unknown = dispatched.screenshotSource;
			if (
				single.action !== "screenshot" &&
				stepMode !== "dry_run" &&
				(single.include_screenshot === true || autoScreenshot)
			) {
				result = await captureScreenshot(session, controller, stepDeadline, signal);
			}

			const screenshot = normalizeScreenshot(result);
			if (screenshot) {
				stepDetails.screenshot = screenshot;
				lastScreenshot = screenshot;
				lastScreenshotSource = result;
				context = screenshot;
				const beforeShotKey = latestScreenshotKeys.get(session);
				const afterShotKey = fingerprintScreenshot(screenshot, result);
				latestScreenshotKeys.set(session, afterShotKey);
				if (stepMode !== "dry_run") {
					const shotStuck = sessionGuardFor(session).recordPostActionScreenshot(
						single,
						beforeShotKey,
						afterShotKey,
					);
					if (shotStuck.stuck) {
						fail("COMPUTER_STUCK_RUN", shotStuck.reason ?? "Repeated actions produced unchanged screenshots.");
					}
				}
			}
			stepDetails.status = "success";
			stepDetails.message = describeComputerSuccess(stepDetails, dispatched.textOutput);
			if (dispatched.textOutput && (single.action === "inspect_elements" || dispatched.dryRun)) {
				stepNotes.push(dispatched.textOutput);
			}
		} catch (error) {
			if (error instanceof ToolAbortError) throw error;
			const mapped = mapComputerError(error, hotkey);
			if (error instanceof ConditionWaitError) stepDetails.waitMs = error.elapsedMs;
			if (mapped.code === "COMPUTER_APP_EXCLUDED") fail("COMPUTER_APP_EXCLUDED", "Protected application.");
			const mismatch = mapped.code === "COMPUTER_WAIT_TIMEOUT" || mapped.code === "COMPUTER_NEEDS_PLANNER";
			const alternatives = "on_mismatch" in step && step.on_mismatch === "decide" ? step.branches : undefined;
			if (
				mismatch &&
				alternatives &&
				stepMode !== "dry_run" &&
				session.settings.get("computer.decider.enabled") === true &&
				++decisions <= 8
			) {
				assertCurrent(session, excluded);
				const app = "app" in single ? single.app : condition?.type === "app_running" ? condition.app : undefined;
				const observation = await runComputerOperation(
					() => inspect(session, controller, app, 80, excluded),
					deadline,
					signal,
				);
				assertCurrent(session, excluded, observation);
				const selected = await runComputerOperation(
					() => {
						deciderCalls++;
						return chooseBranch(session, alternatives, observation.elements, signal);
					},
					deadline,
					signal,
				);
				assertCurrent(session, excluded, observation);
				if (
					selected !== undefined &&
					alternatives[selected] &&
					session.settings.get("computer.decider.enabled") === true
				) {
					const chosen = alternatives[selected];
					pending.unshift(
						...chosen.actions.map((rawAction: unknown) => {
							const action = rawAction as SingleComputerParams;
							return {
								...action,
								mode:
									stepMode === "auto"
										? action.mode
										: (resolveEffectiveMode(session, action.mode, stepMode) as ComputerExecutionMode),
							};
						}),
					);
					stepNotes.push(`Decider: branch ${selected + 1}`);
					continue;
				}
			}
			if ((mismatch && alternatives) || mapped.code === "COMPUTER_ELEMENT_AMBIGUOUS") {
				mapped.code = "COMPUTER_NEEDS_PLANNER";
				mapped.message = "needs_planner";
			}
			stepDetails.status = mapped.code === COMPUTER_DISABLED_CODE ? "disabled" : "error";
			stepDetails.code = mapped.code;
			stepDetails.message = mapped.message;
			steps.push(stepDetails);
			return {
				steps,
				screenshot: lastScreenshot,
				screenshotSource: lastScreenshotSource,
				failedStep: { code: mapped.code, message: mapped.message },
				deciderCalls,
			};
		}
		steps.push(stepDetails);
	}
	if (includeBatchScreenshot && batchMode !== "dry_run") {
		lastScreenshotSource = await captureScreenshot(session, controller, deadline, signal);
		lastScreenshot = normalizeScreenshot(lastScreenshotSource) ?? lastScreenshot;
	}
	return {
		steps,
		screenshot: lastScreenshot,
		screenshotSource: lastScreenshotSource,
		textAppend: stepNotes.length > 0 ? stepNotes.join("\n") : undefined,
		deciderCalls,
	};
}

function stepTimeoutFromParams(params: SingleComputerParams, batchTimeoutMs: number | undefined): number | undefined {
	if (params.timeout === undefined) return batchTimeoutMs;
	const timeoutSeconds = clampTimeout("computer", params.timeout);
	return timeoutSeconds > 0 ? timeoutSeconds * 1000 : undefined;
}

function detailsFromParams(params: ComputerParams, mode?: ComputerConfiguredMode): ComputerToolDetails {
	const details: ComputerToolDetails = { action: params.action, status: "success" };
	if (mode) details.mode = mode;
	if (mode === "dry_run") details.dryRun = true;
	if ("x" in params) details.x = params.x;
	if ("y" in params) details.y = params.y;
	if ("to_x" in params) details.toX = params.to_x;
	if ("to_y" in params) details.toY = params.to_y;
	if ("scroll_x" in params) details.scrollX = params.scroll_x;
	if ("scroll_y" in params) details.scrollY = params.scroll_y;
	if ("button" in params) details.button = params.button;
	if ("keys" in params) details.keys = params.keys;
	if ("ms" in params) details.ms = params.ms;
	if ("app" in params && params.app) details.app = params.app;
	if ("element_id" in params) details.elementId = params.element_id;
	if ("snapshot_id" in params && params.snapshot_id !== undefined) details.snapshotId = params.snapshot_id;
	if ("target" in params) details.target = params.target;
	if ("ref" in params && params.ref) details.ref = params.ref;
	return details;
}

const MAX_COMPUTER_WAIT_MS = 60_000;

function capWaitMs(ms: number, timeoutMs: number | undefined): number {
	const ceiling = timeoutMs && timeoutMs > 0 ? timeoutMs : MAX_COMPUTER_WAIT_MS;
	return Math.min(Math.max(0, ms), ceiling);
}

function normalizeScreenshot(value: unknown): ComputerScreenshotDetails | undefined {
	const candidate =
		value && typeof value === "object" && "screenshot" in value
			? (value as { screenshot?: unknown }).screenshot
			: value;
	if (!candidate || typeof candidate !== "object") return undefined;
	const shot = candidate as NativeScreenshot;
	if (typeof shot.widthPx !== "number" || typeof shot.heightPx !== "number") return undefined;
	return {
		widthPx: shot.widthPx,
		heightPx: shot.heightPx,
		scaleX: shot.scaleX,
		scaleY: shot.scaleY,
		originX: shot.originX,
		originY: shot.originY,
		displayEpoch: normalizeDisplayEpoch(shot.displayEpoch),
		captureId: shot.captureId,
		pngBytes: getPngByteLength(shot.png),
	};
}

function normalizeDisplayEpoch(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function fullResolutionImageContentFromNativeResult(value: unknown): ImageContent | undefined {
	const candidate =
		value && typeof value === "object" && "screenshot" in value
			? (value as { screenshot?: unknown }).screenshot
			: value;
	if (!candidate || typeof candidate !== "object") return undefined;
	const png = (candidate as NativeScreenshot).png;
	const data = pngToBase64(png);
	return data ? { type: "image", data, mimeType: "image/png" } : undefined;
}

async function inlineImageContentFromNativeResult(
	value: unknown,
	details: ComputerToolDetails,
	session: ToolSession,
): Promise<ImageContent | undefined> {
	// Anthropic rejects requests carrying more than 20 images when any image
	// exceeds 2000px per dimension ("many-image requests"), so gating on bytes
	// alone is not enough: an in-budget full-resolution capture can still brick
	// the session once enough screenshots accumulate in history. Always route
	// through resizeImage (its fast path returns already-small images
	// untouched) and tell the model how to map coordinates back to the native
	// screenshot frame when the inline image was scaled.
	const image = fullResolutionImageContentFromNativeResult(value);
	if (!image) return undefined;
	const maxBytes = getInlineScreenshotMaxBytes(session);

	try {
		const resized = await resizeImage(image, {
			maxWidth: COMPUTER_INLINE_SCREENSHOT_MAX_WIDTH,
			maxHeight: COMPUTER_INLINE_SCREENSHOT_MAX_HEIGHT,
			maxBytes,
			jpegQuality: COMPUTER_INLINE_SCREENSHOT_JPEG_QUALITY,
		});
		if (resized.buffer.length <= maxBytes) {
			const note = formatDimensionNote(resized);
			if (note) details.message = `${details.message} ${note}`;
			return { type: "image", data: resized.data, mimeType: resized.mimeType };
		}
	} catch {
		// Keep the action successful and rely on the full-resolution artifact path below.
	}

	details.message = `${details.message} Inline screenshot omitted because it could not be bounded below ${formatByteCount(maxBytes)}; use the saved screenshot artifact instead.`;
	return undefined;
}

async function persistScreenshotFallback(
	value: unknown,
	screenshot: ComputerScreenshotDetails | undefined,
	session: ToolSession,
): Promise<void> {
	if (!screenshot || screenshot.path) return;
	const image = fullResolutionImageContentFromNativeResult(value);
	if (!image) return;
	const dir = await getScreenshotFallbackDir(session);
	const filePath = path.join(dir, `computer-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
	await fs.writeFile(filePath, Buffer.from(image.data, "base64"), { mode: 0o600 });
	screenshot.path = filePath;
}

function getScreenshotFallbackDir(session: ToolSession): Promise<string> {
	let dir = screenshotFallbackDirs.get(session);
	if (!dir) {
		dir = createScreenshotFallbackDir();
		screenshotFallbackDirs.set(session, dir);
	}
	return dir;
}

async function createScreenshotFallbackDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skc-computer-screenshots-"));
	await fs.chmod(dir, 0o700);
	markScreenshotFallbackDirCreatedForGc();
	return dir;
}

function pngToBase64(png: NativeScreenshot["png"]): string | undefined {
	if (png === undefined) return undefined;
	if (typeof png === "string") return png;
	if (png instanceof ArrayBuffer) return Buffer.from(png).toString("base64");
	return Buffer.from(png).toString("base64");
}

function getPngByteLength(png: NativeScreenshot["png"]): number | undefined {
	if (png === undefined) return undefined;
	if (typeof png === "string") return Buffer.byteLength(png, "base64");
	if (png instanceof ArrayBuffer) return png.byteLength;
	return png.byteLength;
}

function getInlineScreenshotMaxBytes(session: Pick<ToolSession, "settings">): number {
	const configured = Number(session.settings.get("computer.screenshotMaxBytes"));
	const finiteConfigured =
		Number.isFinite(configured) && configured > 0
			? Math.floor(configured)
			: COMPUTER_INLINE_SCREENSHOT_PROVIDER_MAX_BYTES;
	return Math.min(finiteConfigured, COMPUTER_INLINE_SCREENSHOT_PROVIDER_MAX_BYTES);
}

function formatByteCount(bytes: number): string {
	if (bytes < 1024) return `${bytes} bytes`;
	const kib = bytes / 1024;
	if (kib < 1024) return `${Math.round(kib)} KiB`;
	return `${(kib / 1024).toFixed(1)} MiB`;
}

function mapComputerError(error: unknown, hotkey?: string): { code: string; message: string } {
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
		return {
			code: "COMPUTER_CANCELLED",
			message: `COMPUTER_CANCELLED: Computer action was cancelled. Stop and wait for the user${hotkey ? ` (kill-switch hotkey: ${hotkey})` : ""}.`,
		};
	}
	const maybe = error as { code?: unknown; message?: unknown };
	const rawMessage =
		typeof maybe?.message === "string" && maybe.message.length > 0 ? maybe.message : "Computer action failed.";
	const rawCode = typeof maybe?.code === "string" ? maybe.code : undefined;
	const isComputerCode = (value: string | undefined): value is string =>
		value !== undefined && (NATIVE_ERROR_CODES.has(value) || value.startsWith("COMPUTER_"));
	// Native NAPI errors carry the stable code in the message ("CODE: reason") with
	// error.code set to the NAPI status, so fall back to the message prefix.
	const messageCode = /^(COMPUTER_[A-Z_]+):/.exec(rawMessage)?.[1];
	const code = isComputerCode(rawCode) ? rawCode : (messageCode ?? "COMPUTER_ERROR");
	const reason = messageCode ? rawMessage.slice(messageCode.length + 1).trim() : rawMessage;
	if (
		code === "COMPUTER_ERROR" &&
		reason === "screen capture failed: Core Graphics returned no usable image" &&
		!Bun.semver.satisfies(Bun.version, ">=1.4.0")
	) {
		return {
			code,
			message: `${code}: Screen capture failed. With Screen Recording already allowed, use Bun 1.4.0 or later or an updated macOS ARM64 SKC binary, then restart SKC.`,
		};
	}
	const recoveryHints: Record<string, string> = {
		COMPUTER_COORD_INVALID: "Capture a fresh screenshot and use coordinates within its frame.",
		COMPUTER_DISPLAY_STALE:
			"Capture a fresh screenshot before acting; the display changed since the last screenshot.",
		COMPUTER_SUPERVISOR_NOT_LIVE: `Stop and wait for the user${hotkey ? ` (kill-switch hotkey: ${hotkey} or Esc twice)` : ""}.`,
		COMPUTER_SUSPENDED: `Stop and wait for the user (run /computer resume to re-enable computer control${hotkey ? `; kill-switch: ${hotkey} or Esc twice` : ""}).`,
		COMPUTER_CANCELLED: `Stop and wait for the user${hotkey ? ` (kill-switch hotkey: ${hotkey} or Esc twice)` : ""}.`,
		COMPUTER_USER_TAKEOVER:
			"The user moved the mouse or pressed a key during Drive mode. Stop immediately and wait for the user's next message (or /computer resume).",
		COMPUTER_SAFETY_DENIED: "Blocked by the computer safety gate. Do not attempt to bypass or obfuscate this action.",
		COMPUTER_CONFIRMATION_REQUIRED: "Ask the user for explicit approval before attempting this action.",
		COMPUTER_CONFIRMATION_DENIED: "The user declined this action. Do not retry.",
		COMPUTER_SECURE_FIELD_BLOCKED:
			"Password and secure text fields are strictly blocked. Ask the user to enter credentials themselves.",
		COMPUTER_ELEMENT_STALE: "Call inspect_elements again to refresh the Accessibility element table before acting.",
		COMPUTER_ELEMENT_DISABLED: "The target Accessibility element is currently disabled.",
		COMPUTER_APP_NOT_FOUND: "Verify the app is running or launch it first with action 'open'.",
		COMPUTER_OPEN_NOT_FOUND: "Verify the app name, plain folder path, or http(s)/mailto URL.",
		COMPUTER_AX_FAILED:
			"Accessibility could not perform this action on that control; consider Drive mode click/type fallback if permitted.",
		COMPUTER_MODE_RESTRICTED: "Use background Accessibility actions or ask the user to allow Drive mode.",
		COMPUTER_PERMISSION_REQUIRED: "Ask the user to grant the permissions listed above before retrying.",
		COMPUTER_DISABLED:
			"The computer tool is disabled or unsupported. Do not retry without enabling it on Apple Silicon macOS.",
	};
	const hint = recoveryHints[code];
	const message = hint ? `${code}: ${reason} ${hint}` : `${code}: ${reason}`;
	return { code, message };
}

interface ComputerAuditRecord {
	timestamp: string;
	action: ComputerActionName;
	status: "success" | "error" | "disabled";
	mode?: ComputerConfiguredMode;
	dryRun?: boolean;
	code?: string;
	x?: number;
	y?: number;
	toX?: number;
	toY?: number;
	scrollX?: number;
	scrollY?: number;
	button?: string;
	keys?: string[];
	ms?: number;
	app?: string;
	elementId?: number;
	snapshotId?: number;
	target?: string;
	safetyVerdict?: "allow" | "confirm" | "deny";
	safetyRule?: string;
	screenshotWidthPx?: number;
	screenshotHeightPx?: number;
	ref?: string;
	lane?: number;
	waitMs?: number;
	excludedAppCount?: number;
	deciderCalls?: number;
	message?: string;
}

/**
 * Actions whose result text can embed Accessibility content (element tables, labels,
 * titles, or aggregated step notes). Their messages never reach the audit log. Error
 * messages are dropped too (target-mismatch and confirmation text can quote AX titles);
 * the record's `code` and structured fields carry the outcome instead.
 */
const AUDIT_MESSAGE_FREE_ACTIONS: ReadonlySet<ComputerActionName> = new Set([
	"inspect_elements",
	"ax_press",
	"ax_type",
	"ax_focus",
	"batch",
	"parallel",
]);

function auditRecordFromDetails(details: ComputerToolDetails): ComputerAuditRecord {
	const record: ComputerAuditRecord = {
		timestamp: new Date().toISOString(),
		action: details.action,
		status: details.status,
	};
	if (details.mode) record.mode = details.mode;
	if (details.dryRun) record.dryRun = true;
	if (details.code) record.code = details.code;
	if (details.x !== undefined) record.x = details.x;
	if (details.y !== undefined) record.y = details.y;
	if (details.toX !== undefined) record.toX = details.toX;
	if (details.toY !== undefined) record.toY = details.toY;
	if (details.scrollX !== undefined) record.scrollX = details.scrollX;
	if (details.scrollY !== undefined) record.scrollY = details.scrollY;
	if (details.button) record.button = details.button;
	if (details.keys) record.keys = details.keys;
	if (details.ms !== undefined) record.ms = details.ms;
	if (details.app) record.app = details.app;
	if (details.elementId !== undefined) record.elementId = details.elementId;
	if (details.snapshotId !== undefined) record.snapshotId = details.snapshotId;
	if (details.target) record.target = details.target;
	if (details.safetyVerdict) record.safetyVerdict = details.safetyVerdict;
	if (details.safetyRule) record.safetyRule = details.safetyRule;
	if (details.screenshot) {
		record.screenshotWidthPx = details.screenshot.widthPx;
		record.screenshotHeightPx = details.screenshot.heightPx;
	}
	if (details.ref && reference.safeParse(details.ref).success) record.ref = details.ref;
	if (details.lane !== undefined) record.lane = details.lane;
	if (details.waitMs !== undefined) record.waitMs = details.waitMs;
	if (details.excludedAppCount !== undefined) record.excludedAppCount = details.excludedAppCount;
	if (details.deciderCalls !== undefined) record.deciderCalls = details.deciderCalls;
	if (details.message && details.status !== "error" && !AUDIT_MESSAGE_FREE_ACTIONS.has(details.action))
		record.message = details.message;
	return record;
}

async function writeComputerAuditLog(session: ToolSession, details: ComputerToolDetails): Promise<void> {
	if (!session.settings.get("computer.auditLog.enabled")) return;
	const sessionFile = session.getSessionFile();
	if (!sessionFile) return;
	const auditPath = path.join(path.dirname(sessionFile), ".computer-audit.jsonl");
	const record = auditRecordFromDetails(details);
	if (details.steps) {
		for (const step of details.steps) {
			await writeComputerAuditLog(session, step);
		}
	}
	try {
		await fs.appendFile(auditPath, `${JSON.stringify(record)}\n`, "utf8");
	} catch {
		// Audit logging is best-effort; do not let it fail the action.
	}
}

function describeComputerSuccess(details: ComputerToolDetails, extraText?: string): string {
	if (details.action === "batch" && details.steps) {
		const successCount = details.steps.filter(s => s.status === "success").length;
		const dryTag = details.dryRun ? " [dry-run]" : "";
		const summary = `${successCount}/${details.steps.length} batch steps completed${dryTag}`;
		const base = details.screenshot
			? `Computer batch completed (${summary}; final screenshot ${details.screenshot.widthPx}x${details.screenshot.heightPx}${details.screenshot.path ? `; saved ${details.screenshot.path}` : ""}).`
			: `Computer batch completed (${summary}).`;
		return extraText ? `${base}\n${extraText}` : base;
	}
	if (extraText) {
		if (details.screenshot) {
			const location = details.screenshot.path ? `; saved ${details.screenshot.path}` : "";
			return `${extraText}\nScreenshot ${details.screenshot.widthPx}x${details.screenshot.heightPx}${location}.`;
		}
		return extraText;
	}
	if (details.screenshot) {
		const location = details.screenshot.path ? `; saved ${details.screenshot.path}` : "";
		return `Computer ${details.action} completed (${details.screenshot.widthPx}x${details.screenshot.heightPx}${location}).`;
	}
	return `Computer ${details.action} completed.`;
}
